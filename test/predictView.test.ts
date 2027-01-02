import { expect, it, vi } from "vitest";
import { observePredict } from "../src/core/read/deepbookPredict.js";
import { predictFixture } from "./fixtures/predict.js";
import { PREDICT_STREAM, type SpotFrame } from "../src/core/read/predictSpot.js";
import { Element } from "./fixtures/cardDom.js";
import { PREDICT_GAMES, PREDICT_POLL_MS, PREDICT_SELECTION } from "../src/core/read/predictObservation.js";

// Only the DOM, clock and transport are substitutes. The actual script owns
// scheduling, retained observations, graph marks and stale presentation.
class Node extends EventTarget {
  children: Node[] = [];
  textContent = "";
  value = "";
  clientWidth = 340;
  clientHeight = 180;
  left = 0;
  top = 0;
  getBoundingClientRect() {
    return { left: this.left, top: this.top, width: this.clientWidth, height: this.clientHeight,
      right: this.left + this.clientWidth, bottom: this.top + this.clientHeight };
  }
  open = false;
  hidden = false;
  disabled = false;
  innerHTML = "";
  hidePopover() {}
  showModal() { this.open = true; }
  close() { this.open = false; }
  getComputedTextLength() { return this.textContent.length * 7; }
  attributes = new Map<string, string>();
  setAttribute(name: string, value: string) { this.attributes.set(name, value); }
  private parent?: Node;
  append(node: Node) { this.children.push(node); node.parent = this; }
  remove() {
    if (this.parent) this.parent.children = this.parent.children.filter(child => child !== this);
    delete this.parent;
  }
  replaceChildren(...children: Node[]) { this.children = children; this.textContent = ""; }
}

it("keeps prior facts stale until confirmation and separates recovered samples across read gaps", async () => {
  const nodes = new Map<string, Node>();
  function node(id: string) {
    if (!nodes.has(id)) nodes.set(id, new Node());
    return nodes.get(id)!;
  }
  const root = new Element("dialog");
  const panel = Object.assign(root,{
    showModal() { root.open = true; }, close() { root.open = false; }
  });
  const doc = Object.assign(new EventTarget(), {
    hidden: false, getElementById: (id:string) => id === "games" ? panel : node(id), querySelector: () => node("plot"),
    createElement: (tag:string) => new Element(tag), createElementNS: () => new Node()
  });
  const { market, latest, sample, gates } = predictFixture();
  let age = 0, time = 61_001n, fail = false, delivery = 0, readDuration = 0, sampleLag = 0n;
  let stream:ReadableStream<Uint8Array>|undefined;
  const fetch = vi.fn(async (url:string,_input:RequestInit) => {
    if (new Headers(_input.headers).has(PREDICT_STREAM)) return stream
      ? new Response(stream,{headers:{"content-type":"application/x-ndjson"}})
      : new Response("",{status:503});
    if (fail) return new Response("", { status: 503 });
    const data = await observePredict(() => ({
      clock: async () => ({ time, checkpoint: time }),
      sample: async () => {
        time += BigInt(readDuration);
        age += readDuration;
        latest.source_timestamp_ms = String(time - sampleLag);
        latest.value.feed_update_timestamp_us = String((time - sampleLag) * 1000n);
        return sample;
      }
    }), { amount: new URLSearchParams(url.split("?")[1]).get("amount") ?? undefined });
    age += delivery;
    return Response.json(data);
  });
  // Drive the short countdown and the later network refresh independently.
  const timers = new Map<number, { run: () => void | Promise<void>; delay: number }>();
  let id = 0;
  const pending = () => [...timers.values()].sort((a, b) => a.delay - b.delay);
  const poll = () => pending().at(-1)!.run();
  const tick = () => pending()[0]!.run();
  const click = () => node("toggle").dispatchEvent(new Event("click"));
  const marks = (style: string) => [...node("marks").children,...node("scale").children].filter(n => n.attributes.get("class") === style);
  const runs = () => marks("trace")[0]?.attributes.get("d")?.match(/M/g) ?? [];
  let frame:(()=>void)|undefined;
  const motion = Object.assign(new EventTarget(), { matches: false });
  vi.stubGlobal("document", doc);
  vi.stubGlobal("window", {
    matchMedia: () => motion,
    requestAnimationFrame(run:()=>void) { frame = run; return 1; }, cancelAnimationFrame() { frame = undefined; },
    setTimeout(run: () => void | Promise<void>, delay: number) { timers.set(++id, { run, delay }); return id; },
    clearTimeout(key: number) { timers.delete(key); }
  });
  let resize!: () => void;
  vi.stubGlobal("ResizeObserver", class {
    constructor(draw: () => void) { resize = draw; }
    observe() {}
  });
  vi.stubGlobal("fetch", fetch);
  const wall = vi.spyOn(Date,"now").mockImplementation(() => Number(time));
  const clock = vi.spyOn(performance, "now").mockImplementation(() => age);
  try {
    await import("../src/predict/view.js");
    const markup = node("app").innerHTML;
    expect(markup).not.toContain('id="comet"');
    expect(markup.match(/<dialog id="[^"]+"/g)).toEqual(['<dialog id="fixed"','<dialog id="games"']);
    expect(markup).not.toMatch(/show-details|Sources and samples|id="prices"/);
    expect(markup).toContain('popovertarget="prior"');
    expect(markup).toContain('popovertarget="notes"');
    const edit = (value:string) => {
      node("amount").value = value;
      node("amount").dispatchEvent(new Event("input"));
    };
    edit("5");
    await poll();
    expect(marks("scale").map(mark => mark.textContent)).toEqual(["$45,010", "$45,000", "$44,990"]);
    expect(marks("point")).toHaveLength(1);
    expect(node("pulse").children).toHaveLength(0);
    expect(node("hint").textContent).toMatch(/Estimates.*fees.*Gas extra.*No orders.*filled and won/);
    expect(node("result").attributes.get("data-confirmed")).toBe("false");
    expect(node("up").children.map(row => row.children[0]?.textContent)).toEqual(["4.99585", "9.13"]);
    expect(node("terms").textContent).toContain("Min premium 1 · Order fee 0.02 · USDC");
    expect(node("prior").textContent).toContain("DOWN · Expiry 1970-01-01 00:01:00 UTC");
    expect(node("phase").disabled).toBe(true);
    node("select-up").dispatchEvent(new Event("click"));
    expect(node("fixed").open).toBe(true);
    node("back-fixed").dispatchEvent(new Event("click"));
    expect(node("fixed").open).toBe(false);
    const frozen = node("selection").textContent;
    expect(frozen).toContain('"side":"UP"');
    expect(frozen).toContain(market.id);
    expect(frozen).toContain('"budgetUsdc":"5"');
    // Controls can wrap even at a constant viewport size. Both the price
    // and the round markers use the same moving time scale.
    Object.assign(node("plot"), { clientWidth: 760, clientHeight: 360 });
    for (const [clientWidth,clientHeight,top] of [[168,54,80],[720,160,140]] as const) {
      Object.assign(node("field"), { left: 20, top, clientWidth, clientHeight });
      resize();
      expect(marks("point")).toHaveLength(1);
      expect(node("pulse").children).toHaveLength(0);
      const left = Number(marks("guide")[0]!.attributes.get("x1"));
      const right = Number(marks("expiryLine")[0]!.attributes.get("x1"));
      const x = Number(marks("point")[0]!.attributes.get("cx"));
      expect((x - left) / (right - left)).toBeCloseTo(1001 / 60000, 6);
      const bounds = node("bounds").attributes;
      expect((x-Number(bounds.get("x")))/(Number(bounds.get("width"))-12)).toBeCloseTo(.54);
      const cutoff = Number(marks("cutoffLine")[0]!.attributes.get("x1"));
      expect((right-cutoff)/(right-left)).toBeCloseTo(.25);
      const y = Number(marks("point")[0]!.attributes.get("cy"));
      expect(y).toBeGreaterThan(top);
      expect(y).toBeLessThan(Number(marks("guide")[0]!.attributes.get("y1")));
      expect(Number(marks("expiryLine")[0]!.attributes.get("y2"))).toBeLessThan(top + clientHeight);
      expect(Number(marks("below")[0]!.attributes.get("height"))).toBeGreaterThan(clientHeight / 2);
      expect(marks("scale").map(mark => mark.textContent)).toEqual(["$45,010", "$45,000", "$44,990"]);
    }
    expect(fetch.mock.calls.filter(([,init]) => !new Headers(init.headers).has(PREDICT_STREAM))).toHaveLength(1);
    const firstMark = marks("point")[0];
    age += 100;
    frame!();
    expect(node("timeline").attributes.get("transform")).toMatch(/^translate\(-[0-9.]+ 0\)$/);
    expect(marks("point")[0]).toBe(firstMark);
    time = 62_001n;
    sampleLag = 1000n;
    await poll();
    expect(node("freshness").textContent).toContain("fresh at read");
    expect(node("pulse").children).toHaveLength(0);
    time = 65_001n;
    sampleLag = 4000n;
    await poll();
    expect(node("freshness").textContent).toContain("stale at read");
    expect(marks("retained")).toHaveLength(1);
    expect(node("sample").textContent).toContain("00:01:01.001");
    expect(node("pulse").children).toHaveLength(0);
    sampleLag = 0n;
    motion.matches = true;
    motion.dispatchEvent(new Event("change"));
    // Consecutive reads close at 82.5 and 85.8 seconds. The fixed
    // pricing cutoff and expiry are at 105 and 120 seconds.
    const countdowns = () => [node("untilCutoff").textContent, node("untilExpiry").textContent];
    edit("1");
    time = 80_000n;
    readDuration = 2_500;
    await poll();
    expect(countdowns()).toEqual(["≈ 23s", "≈ 38s"]);
    expect(node("hint").textContent).toContain("Budget below minimum premium plus order fee");
    expect(node("up").textContent).toBe("Unavailable");
    edit("");
    expect(node("terms").textContent).toBe("");
    edit("5.1234567");
    expect(node("hint").textContent).toContain("6 decimals");
    expect(node("amount").attributes.get("aria-invalid")).toBe("true");
    edit("5");
    expect(marks("point")).toHaveLength(1);
    expect(marks("isolated")).toHaveLength(1);
    expect(frame).toBeUndefined();
    expect(node("pulse").children).toHaveLength(0);
    motion.matches = false;
    motion.dispatchEvent(new Event("change"));
    resize();
    expect(node("pulse").children).toHaveLength(0);
    age += 2_500;
    tick();
    expect(countdowns()).toEqual(["≈ 20s", "≈ 35s"]);
    age += 500;
    time += 3_000n;
    readDuration = 300;
    await poll();
    expect(countdowns()).toEqual(["≈ 20s", "≈ 35s"]);
    expect(node("pulse").children).toHaveLength(0);
    readDuration = 0;
    click();
    click();
    expect(node("pulse").children).toHaveLength(0);
    expect(node("hint").textContent).toContain("Stale estimate");
    time = 103_960n;
    await poll();
    expect(node("phase").textContent).toBe("Within pricing window");
    expect(pending()[0]!.delay).toBeLessThanOrEqual(240);
    age += 530;
    tick();
    expect(node("phase").textContent).toBe("At last read · Within pricing window");
    expect(node("untilCutoff").textContent).toBe("");
    expect(node("hint").textContent).toContain("Stale estimate");
    expect(node("up").children.map(row => row.children[0]?.textContent)).toEqual(["4.99585", "9.13"]);
    expect(node("result").textContent).toBe("DOWN");
    time += 530n;
    await poll();
    expect(node("phase").textContent).toBe("Pricing closed");
    click();
    age += 81_511;
    click();
    expect(node("notes").textContent).toContain("Stale");
    expect(node("hint").textContent).toContain("No estimate at last read");
    expect(node("untilExpiry").textContent).toBe("");
    fail = true;
    await poll();
    expect(node("toggle").textContent).toBe("Retry");
    const starts = () => fetch.mock.calls.filter(([,init]) => new Headers(init.headers).has(PREDICT_STREAM)).length;
    const controls = () => [node("toggle").textContent,!node("retrySpot").hidden,!node("retryMarket").hidden];
    expect(controls()).toEqual(["Retry",true,false]);
    node("retrySpot").dispatchEvent(new Event("click"));
    expect(controls()).toEqual(["Pause",false,true]);
    await vi.waitFor(() => expect(controls()).toEqual(["Retry",true,false]));
    const before = starts();
    click();
    expect(controls()).toEqual(["Pause",false,false]);
    expect(starts()).toBe(before+1);
    await vi.waitFor(() => expect(controls()).toEqual(["Pause",true,false]));
    expect(node("terms").textContent).toContain("Last read");
    expect(node("notes").textContent).toContain("Stale");
    fail = false;
    time = 186_001n;
    const next = { ...market, id: "0x" + "d".repeat(64), opens: 180_000n, expires: 240_000n };
    sample.current = next;
    const previous = { ...market, id: "0x" + "e".repeat(64), opens: 120_000n, expires: 180_000n };
    sample.previous = previous;
    await poll();
    expect(node("result").textContent).toBe("Pending");
    expect(node("result").attributes.get("data-confirmed")).toBe("false");
    expect(node("prior").textContent).toContain("Pending · Expiry 1970-01-01 00:03:00 UTC");
    expect(controls()).toEqual(["Pause",true,false]);
    node("show-selection").dispatchEvent(new Event("click"));
    expect(node("fixed").open).toBe(true);
    expect(node("selection").textContent).toBe(frozen);
    node("back-fixed").dispatchEvent(new Event("click"));
    expect(node("notes").textContent).toBe("");
    expect(marks("past")).toHaveLength(1);
    expect(marks("retained")).toHaveLength(0);
    expect(runs()).toHaveLength(1);
    latest.value.price_magnitude = "45000000";
    doc.hidden = true;
    doc.dispatchEvent(new Event("visibilitychange"));
    expect(frame).toBeUndefined();
    doc.hidden = false;
    doc.dispatchEvent(new Event("visibilitychange"));
    expect(node("notes").textContent).toContain("Stale");
    time += 4_000n;
    sample.previous = { ...previous, settlement: market.reference + 1n };
    await poll();
    expect(node("result").textContent).toBe("UP");
    expect(node("prior").textContent).toContain("Reference $45,000 · Settlement $45,000.000000001");
    expect(node("result").attributes.get("data-confirmed")).toBe("true");
    expect(runs()).toHaveLength(0);
    sample.current = "unavailable";
    sample.previous = "absent";
    time += 3_000n;
    await poll();
    expect(marks("guide")).toHaveLength(0);
    expect(marks("halo")).toHaveLength(1);
    expect(runs()).toHaveLength(1);
    expect(node("result").attributes.get("data-confirmed")).toBe("false");
    expect(node("prior").textContent).toContain("Earlier · stale as of");
    expect(node("previousTitle").textContent).toContain("stale");
    sample.previous = previous;
    sample.current = next;
    time += 3_000n;
    await poll();
    expect(marks("guide")).toHaveLength(1);
    expect(runs()).toHaveLength(1);
    time += 4_000n;
    await poll();
    expect(runs()).toHaveLength(1);
    expect(marks("halo")).toHaveLength(1);
    age += 7_000;
    tick();
    expect(node("notes").textContent).toContain("Stale");
    next.paused = gates.mintPaused = true;
    gates.refusal = "paused";
    time = 210_000n;
    await poll();
    expect(node("phase").textContent).toBe("Minting paused");
    expect(node("notes").textContent).toContain("Minting is paused for this market.");
    expect(node("phase").disabled).toBe(false);
    next.paused = gates.mintPaused = false;
    gates.refusal = null;
    // A newer policy can move the cutoff. Delivery consumes confirmation
    // time but does not change the timestamp of the returned observation.
    sample.noTrade = gates.noTrade = 16_000n;
    time = 219_500n;
    delivery = 600;
    await poll();
    expect(node("phase").textContent).toBe("Within pricing window");
    expect(countdowns()).toEqual(["≈ 5s", "≈ 21s"]);
    sample.noTrade = gates.noTrade = 15_000n;
    time = 224_000n;
    await poll();
    expect(node("phase").textContent).toContain("At last read");
    expect(node("pulse").children).toHaveLength(0);
    expect(node("hint").textContent).toContain("Stale estimate");
    expect(node("untilCutoff").textContent).toBe("");
    delivery = 0;
    time = 239_000n;
    await poll();
    expect(node("phase").textContent).toBe("Pricing closed");
    age += 1_100;
    tick();
    expect(node("notes").textContent).toContain("Stale");
    expect(node("selection").textContent).toBe(frozen);

    // Exercise the private chart through the actual dialog. Only the
    // unpaginated saved report can supply the current minute's fills.
    const publicPoll = pending().at(-1)!.run;
    const current = {...market,id:"0x"+"f".repeat(64),opens:240_000n,expires:300_000n};
    sample.current = current;
    time = 240_000n;
    const snapshot = async (value:string) => {
      time += 3_000n;
      latest.value.price_magnitude = value;
      await publicPoll();
    };
    await snapshot("44998000");
    const account = "0x"+"1".repeat(64), preparationId = crypto.randomUUID();
    const preparation = {account,preparationId,status:"open",revision:2,allowanceRaw:"30000000",
      principalRaw:"100000000",retainedRaw:"0"};
    const viewer = {account,expiresAt:new Date(Date.now()+60000).toISOString()};
    const expiresAt = new Date(Number(current.expires)).toISOString();
    const attempt = (side:string,status:string) => ({attemptId:crypto.randomUUID(),order:{status,evidence:{},
      terms:{selection:{side,preparationId,revision:1,marketId:current.id,expiresAt,referenceRaw:String(current.reference)}}}});
    const up = attempt("UP","queued");
    const round = {expiresAt,market:{kind:"market",marketId:current.id,referenceRaw:String(current.reference)},
      attemptCount:1,moreAttempts:false,attempts:[up]};
    const history = {preparation,intervals:[],capacityRaw:"30000000",confirmedNetRaw:"0",outstandingRiskRaw:"0",
      knownGasMist:"0",rounds:[],nextBefore:expiresAt};
    const readPublic = fetch.getMockImplementation()!;
    const pages:object[] = [];
    fetch.mockImplementation(async (url,input) => {
      if (url !== PREDICT_GAMES) return readPublic(url,input);
      const page = JSON.parse(new Headers(input.headers).get(PREDICT_SELECTION)!);
      pages.push(page);
      if ("gameOffset" in page) return Response.json({...viewer,games:[preparation],pageSize:10});
      return Response.json({...viewer,report:page.before || pages.length === 2 ? history : {...history,rounds:[round]}});
    });
    const control = (label:string) => panel.querySelectorAll("button").find(b => b.textContent.includes(label))!;
    const savedPoll = (delay = PREDICT_POLL_MS) => pending().find(t => t.delay === delay && t.run !== publicPoll)!.run();
    node("show-games").dispatchEvent(new Event("click"));
    await vi.waitFor(() => expect(panel.querySelectorAll("textarea")).toHaveLength(2));
    control("Reload saved results").click();
    await vi.waitFor(() => expect(control("USDC allowed loss")).toBeDefined());
    control("USDC allowed loss").click();
    await vi.waitFor(() => expect(control("Older rounds")).toBeDefined());
    await savedPoll();
    expect(node("position").textContent).toContain("queued");
    up.order.status = "filled";
    await savedPoll();
    expect(node("position").textContent).toContain("Saved UP fill");
    expect(node("pulse").children).toHaveLength(0);
    age += 1000;
    control("Older rounds").click();
    await vi.waitFor(() => expect(control("Latest rounds")).toBeDefined());
    expect(node("position").textContent).toContain("Saved UP fill");
    await savedPoll(PREDICT_POLL_MS-1000);
    expect(pages.at(-1)).toEqual({preparationId});
    expect(control("Latest rounds")).toBeDefined();
    node("back-games").dispatchEvent(new Event("click"));
    await snapshot("45001000");
    expect(node("freshness").textContent).toContain("Snapshot");
    expect(node("position").textContent).toBe("Saved UP fill");
    expect(node("plot").attributes.get("data-relation")).toBe("");
    expect(marks("chevron toward")).toHaveLength(0);

    // Exercise the actual stream parser, animation and saved-position path.
    const channel = new TransformStream<Uint8Array,Uint8Array>();
    stream = channel.readable;
    const writer = channel.writable.getWriter();
    node("retrySpot").dispatchEvent(new Event("click"));
    async function send(message:SpotFrame) {
      await writer.write(new TextEncoder().encode(JSON.stringify(message)+"\n"));
      await new Promise<void>(resolve => setImmediate(resolve));
    }
    const point = (at:number,raw:string) => ({time:at,recorded:at+20,raw,decimals:3,gap:false});
    async function price(value:string) {
      time += 200n;
      await send({kind:"live",point:point(Number(time),value)});
    }
    await send({kind:"clock",ledger:Number(time),limit:"2000",validFor:8000});
    time += 200n;
    const join = point(Number(time),"44998000");
    await send({kind:"history",points:[join],active:true,partial:true});
    expect(node("position").textContent).toBe("Saved UP fill · below ref");
    expect(node("pulse").children).toHaveLength(0);
    await price("44999000");
    expect(node("position").textContent).toMatch(/↑ toward.*below ref/);
    expect(node("plot").attributes.get("data-relation")).toBe("opposite");
    const burst = node("pulse").children[0]!;
    expect(burst.attributes.get("class")).toBe("toward");
    const tip = (attr:string) => Number(marks("point")[0]!.attributes.get(attr));
    const x0 = tip("cx"), y0 = tip("cy");
    age += 75;
    frame!();
    expect(tip("cx")).toBeGreaterThan(x0);
    expect(tip("cy")).toBeLessThan(y0);
    expect(tip("cx")).toBeCloseTo(Number(node("extent").attributes.get("width"))+Number(node("bounds").attributes.get("x")));
    const screenX = () => tip("cx")+Number(node("timeline").attributes.get("transform")!.slice(10,-3));
    const halfway = screenX();
    resize();
    expect(screenX()).toBeCloseTo(halfway);
    await savedPoll();
    expect(node("pulse").children[0]).toBe(burst);
    node("amount").value = "5.000000";
    node("amount").dispatchEvent(new Event("input"));
    await price("45001000");
    const priceMarker = tip("cx");
    age += 150;
    frame!();
    expect(tip("cx")).toBeGreaterThan(priceMarker);
    expect(tip("cy")).toBeLessThan(Number(marks("guide")[0]!.attributes.get("y1")));
    expect(node("pulse").children[0]!.attributes.get("class")).toContain("crossing");
    expect(node("amount").value).toBe("5.000000");
    expect(node("up").children).toHaveLength(0);
    await publicPoll();
    expect(node("up").children.map(row => row.children[0]?.textContent)).toEqual(["4.99585", "9.13"]);
    expect(node("selection").textContent).toBe(frozen);
    await price("45000500");
    expect(node("position").textContent).toMatch(/↓ against.*above ref/);
    expect(marks("chevron against")).toHaveLength(1);
    await send({kind:"interrupted"});
    expect(node("pulse").children).toHaveLength(0);
    expect(node("position").textContent).toBe("Saved UP fill");
    expect(marks("chevron against")).toHaveLength(0);
    // Supply only the unobstructed rectangle. A retained chart must not
    // reserve a second inset for its caption inside that rectangle.
    Object.assign(node("field"), {left:4, top:100, clientWidth:220, clientHeight:41});
    resize();
    expect(node("sample").textContent).toContain("00:04:06.800");
    expect(node("freshness").textContent).toContain("interrupted");
    expect(node("up").children).toHaveLength(2);
    expect(marks("retained")).toHaveLength(1);
    expect(marks("trace").at(-1)?.attributes.get("d")).toContain(" C");
    expect(marks("scale")).toHaveLength(2);
    expect(Number(marks("guide")[0]!.attributes.get("y1"))).toBeCloseTo(120.5);
    sampleLag = 0n;
    await price("44999999");
    await send({kind:"history",active:true,partial:false,points:[
      join,point(246400,"44999000"),point(246600,"45001000"),point(246800,"45000500"),point(247000,"44999999")
    ]});
    expect(node("pulse").children).toHaveLength(0);
    expect(node("sample").textContent).toBe("");
    expect(node("position").textContent).toBe("Saved UP fill · below ref");
    await price("45000100");
    expect(node("position").textContent).toContain("crossed above ref");
    round.attempts.unshift(attempt("DOWN","filled"),attempt("DOWN","queued"));
    round.attemptCount = round.attempts.length;
    await savedPoll();
    expect(node("position").textContent).toMatch(/UP\/DOWN.*pending/);
    expect(marks("chevron both")).toHaveLength(0);
    motion.matches = true;
    motion.dispatchEvent(new Event("change"));
    await price("45000000");
    expect(node("position").textContent).toMatch(/↓ for DOWN.*at ref/);
    expect(marks("chevron both")).toHaveLength(1);
    expect(node("pulse").children).toHaveLength(0);
    // Eight newer attempts push the original UP fill off the first page.
    round.moreAttempts = true;
    round.attemptCount = 11;
    round.attempts.pop();
    round.attempts.unshift(...Array.from({length:8},() => attempt("UP","not_submitted")));
    await savedPoll();
    expect(node("position").textContent).toMatch(/Partial.*DOWN.*pending/);
    expect(marks("chevron both")).toHaveLength(0);
    expect(node("plot").attributes.get("data-relation")).toBe("");
    node("select-up").dispatchEvent(new Event("click"));
    const tolerance = panel.querySelector("input")!;
    tolerance.value = "50";
    time = 284_500n;
    await publicPoll();
    expect(control("Prepare review request").disabled).toBe(true);
    expect(tolerance.value).toBe("50");
    expect(panel.textContent).toContain("Pricing for this selection");
    motion.matches = false;
    motion.dispatchEvent(new Event("change"));
    time = 300_100n;
    sample.current = "longer";
    await publicPoll();
    const gutter = node("bounds").attributes.get("x");
    await send({kind:"clock",ledger:Number(time),limit:"2000",validFor:8000});
    await price("44999789");
    expect(node("phase").textContent).toBe("No one-minute round");
    expect(node("notes").textContent).toContain("A longer market occupies this expiry.");
    expect(node("freshness").textContent).toBe("Live");
    expect(node("position").textContent).toBe("");
    expect(marks("guide")).toHaveLength(0);
    expect(marks("expiryLine")).toHaveLength(0);
    const initialScale = marks("scale")[0]!.textContent;
    await price("45099001");
    expect(node("spot").textContent).toBe("$45,099.001");
    expect(marks("scale")[0]!.textContent).toBe(initialScale);
    age += 75;
    frame!();
    const changingScale = marks("scale")[0]!.textContent;
    expect(changingScale).not.toBe(initialScale);
    age += 1200;
    frame!();
    expect(marks("scale")[0]!.textContent).not.toBe(changingScale);
    expect(node("bounds").attributes.get("x")).toBe(gutter);
    fail = true;
    await publicPoll();
    expect(node("updates").textContent).toBe("Market failed");
    expect(node("notes").textContent).toContain("Could not read the market");
    expect(node("freshness").textContent).toBe("Live");
    expect(controls()).toEqual(["Pause",false,true]);
    await price("45050000");
    expect(node("spot").textContent).toBe("$45,050");
    const origin = tip("cx");
    age += 75;
    frame!();
    const middle = tip("cx");
    age += 75;
    frame!();
    expect(middle).toBeGreaterThan(origin);
    expect(middle).toBeLessThan(tip("cx"));
    expect(node("position").textContent).toBe("");
    await writer.close();
    await vi.waitFor(() => expect(controls()).toEqual(["Retry",true,false]));
    const restart = new TransformStream<Uint8Array,Uint8Array>();
    stream = restart.readable;
    const resumed = restart.writable.getWriter();
    node("retrySpot").dispatchEvent(new Event("click"));
    expect(controls()).toEqual(["Pause",false,true]);
    await resumed.write(new TextEncoder().encode(
      JSON.stringify({kind:"clock",ledger:Number(time),limit:"2000",validFor:8000})+"\n"+
      JSON.stringify({kind:"live",point:point(Number(time)+200,"45051000")})+"\n"));
    await vi.waitFor(() => expect(node("spot").textContent).toBe("$45,051"));
    expect(controls()).toEqual(["Pause",false,true]);
    const subscriptions = starts();
    node("retryMarket").dispatchEvent(new Event("click"));
    expect(controls()).toEqual(["Pause",false,false]);
    fail = false;
    time += 3000n;
    await publicPoll();
    expect(node("updates").textContent).toBe("Auto-refresh");
    expect(starts()).toBe(subscriptions);
    expect(controls()).toEqual(["Pause",false,false]);
    doc.hidden = true;
    doc.dispatchEvent(new Event("visibilitychange"));
    expect(node("position").textContent).toBe("");
    expect(node("plot").attributes.get("data-relation")).toBe("");
    expect(panel.querySelector("input")).toBeUndefined();
    await resumed.close();
    await new Promise<void>(resolve => setImmediate(resolve));
  } finally {
    wall.mockRestore();
    clock.mockRestore();
    vi.unstubAllGlobals();
  }
});

it("watches only the selected virtual game and clears its position on loss of access", async () => {
  vi.resetModules();
  vi.useFakeTimers();
  vi.setSystemTime(61001);
  const gameId = "abcdef01-0123-4321-8123-0123456789ab";
  const nodes = new Map<string, Node>();
  function node(id:string) {
    if (!nodes.has(id)) nodes.set(id, new Node());
    return nodes.get(id)!;
  }
  const doc = Object.assign(new EventTarget(), {
    hidden:false, getElementById:node, querySelector:() => node("plot"), createElementNS:() => new Node()
  });
  vi.stubGlobal("document",doc);
  const motion = Object.assign(new EventTarget(), {matches:true});
  let frame:(()=>void)|undefined;
  vi.stubGlobal("window", Object.assign(new EventTarget(), {
    location:{pathname:"/predict/simulation/"+gameId}, matchMedia:() => motion,
    requestAnimationFrame(run:()=>void) { frame = run; return 1; }, cancelAnimationFrame() { frame = undefined; },
    setTimeout,clearTimeout
  }));
  vi.stubGlobal("ResizeObserver",class { observe() {} });
  const {market,sample} = predictFixture();
  const expiresAt = new Date(Number(market.expires)).toISOString();
  let writer:WritableStreamDefaultWriter<Uint8Array>;
  const point = (time:number,raw:string) => ({time,recorded:time+20,raw,decimals:3,gap:false});
  async function send(frame:SpotFrame) {
    await writer.write(new TextEncoder().encode(JSON.stringify(frame)+"\n"));
    await vi.advanceTimersByTimeAsync(0);
  }
  let available = true, ended = false;
  let held: ReturnType<typeof Promise.withResolvers<void>> | undefined;
  const fetch = vi.fn(async (url:string, init:RequestInit) => {
    const headers = new Headers(init.headers);
    if (headers.has(PREDICT_STREAM)) {
      const channel = new TransformStream<Uint8Array,Uint8Array>();
      const active = writer = channel.writable.getWriter();
      // Like fetch, reject a pending body read when the stream times out.
      init.signal!.addEventListener("abort",() => { void active.abort(); },{once:true});
      return new Response(channel.readable,{headers:{"content-type":"application/x-ndjson"}});
    }
    if (url === "/api/predict") return Response.json(await observePredict(() => ({
      clock:async () => ({time:BigInt(Date.now()),checkpoint:1n}), sample:async () => sample
    }),{}));
    if (held) await held.promise;
    if (!available) return new Response("",{status:404});
    const match = headers.get("x-sui-predict-expiry") === expiresAt;
    const fill = {marketId:market.id,referenceRaw:String(market.reference),expiresAt,side:"UP",
      costRaw:"2000000",winningPayoutRaw:"4000000"};
    return Response.json({gameId,status:ended ? "ended" : "open",availableRaw:ended ? "12000000" : "8000000",
      confirmedNetRaw:ended ? "2000000" : "0",outstandingRiskRaw:ended ? "0" : "2000000",
      pendingCount:ended ? 0 : 1,nextPendingExpiry:ended ? null : expiresAt,
      wins:ended ? 1 : 0, losses:0, winStreak:ended ? 1 : 0, winRateBps:ended ? 10000 : null,
      earliestPending:ended ? null : fill, pending:match && !ended ? fill : null,
      settled:ended ? {expiresAt,side:"UP",outcome:"UP",payoutRaw:"4000000",netRaw:"2000000"} : null});
  });
  vi.stubGlobal("fetch",fetch);
  try {
    await import("../src/predict/view.js");
    await vi.advanceTimersByTimeAsync(1);
    expect(node("app").innerHTML).toContain("Virtual USDC");
    expect(node("app").innerHTML).not.toMatch(/<dialog|id="amount"|show-games/);
    expect(node("result").textContent).toBe("DOWN");
    expect(node("settled").textContent).toBe("");
    expect(node("virtual-fill").textContent).toBe("Cost 2.00 · Win pays 4.00 USDC");
    expect(node("virtual-details").textContent).toContain("UP · Cost 2 · Gross if won 4");
    expect(node("chip-side").textContent).toBe("▲ UP");
    expect(node("chip-cost").textContent).toBe("2.00");
    expect(node("app").innerHTML).toMatch(/id="chip-cost".*USDC/);
    const mark = (name:string) => node("marks").children.find(child => child.attributes.get("class") === name)!;
    expect(mark("guide").attributes.get("x2")).toBe(mark("expiryLine").attributes.get("x1"));
    expect(node("available").textContent).toBe("8.00");
    expect(node("phase").textContent).toBe("Bets open");
    expect(node("remaining").textContent).toBe("≈ 00:44");
    expect(node("rate").textContent).toBe("—");
    await send({kind:"clock",ledger:61001,limit:"2000",validFor:8000});
    await send({kind:"history",points:[point(61201,"44998000")],active:true,partial:true});
    expect(node("position").textContent).toBe("Virtual UP fill · below ref");
    await send({kind:"live",point:point(61401,"44999000")});
    expect(node("position").textContent).toContain("↑ toward");
    expect(mark("comet")).toBeUndefined();
    motion.matches = false;
    motion.dispatchEvent(new Event("change"));
    await send({kind:"live",point:point(61601,"44999000")});
    expect(node("position").textContent).toContain("flat");
    expect(mark("recent").attributes.get("d")).toBe(mark("trace").attributes.get("d"));
    const wind = () => mark("wind").attributes.get("transform");
    const initial = wind();
    await vi.advanceTimersByTimeAsync(200);
    frame!();
    const settled = wind();
    expect(settled).not.toBe(initial);
    const tip = mark("point").attributes.get("cy");
    await vi.advanceTimersByTimeAsync(100);
    frame!();
    expect(wind()).not.toBe(settled);
    expect(mark("point").attributes.get("cy")).toBe(tip);
    expect(mark("wave")).toBeUndefined();
    // Backfill older prices. The highlight keeps the cubic entering the
    // last nine seconds, with the exact same controls as the full trace.
    const history = Array.from({length:13},(_,i) => point(49201+i*1000,"44998000"));
    await send({kind:"history",active:true,partial:false,points:[
      ...history,point(61401,"44999000"),point(61601,"44999000")
    ]});
    const trace = mark("trace").attributes.get("d")!.split(" C");
    const recent = mark("recent").attributes.get("d")!.split(" C");
    expect(trace).toHaveLength(15);
    expect(recent.slice(1)).toEqual(trace.slice(4));
    expect(recent[0]).toBe("M"+trace[3]!.split(" ").at(-1));
    await send({kind:"live",point:point(61801,"45001000")});
    expect(mark("wave").attributes.get("cy")).toBe(mark("guide").attributes.get("y1"));
    await send({kind:"live",point:{...point(62001,"44998000"),gap:true}});
    expect(mark("wave")).toBeUndefined();
    expect(mark("comet")).toBeUndefined();
    await send({kind:"live",point:point(62201,"44998000")});
    expect(mark("recent").attributes.get("d")?.match(/ C/g)).toHaveLength(1);
    expect(mark("comet")).toBeDefined();
    await vi.advanceTimersByTimeAsync(3100);
    expect(mark("comet")).toBeUndefined();
    expect(mark("wind")).toBeUndefined();
    await vi.advanceTimersByTimeAsync(35600);
    expect(node("retrySpot").hidden).toBe(false);
    expect(node("phase").textContent).toBe("Last bets");
    expect(node("remaining").textContent).toBe("≈ 00:05");
    await vi.advanceTimersByTimeAsync(4200);
    expect(node("phase").textContent).toBe("Stale");
    expect(node("remaining").textContent).toBe("—");
    await vi.advanceTimersByTimeAsync(1800);
    expect(node("phase").textContent).toBe("No more bets");
    expect(node("remaining").textContent).toBe("≈ 00:14");
    expect(node("deadline").textContent).toBe("Until expiry");
    available = false;
    await vi.advanceTimersByTimeAsync(PREDICT_POLL_MS);
    expect(node("position").textContent).toBe("");
    expect(node("available").textContent).toBe("");
    expect(node("retry-game").hidden).toBe(false);
    expect(node("result").textContent).toBe("DOWN");
    available = ended = true;
    node("retry-game").dispatchEvent(new Event("click"));
    await vi.advanceTimersByTimeAsync(0);
    expect(node("game-state").textContent).toBe("Ended");
    expect(node("settled").textContent).toContain("Won · UP");
    expect(node("returns").textContent).toBe("Payout 4.00 · Net +2.00");
    expect(node("virtual-details").textContent).toContain("Payout 4 · Net 2");
    expect(node("rate").textContent).toBe("100%");
    expect(node("chip").hidden).toBe(true);
    expect(node("available").textContent).toBe("12.00");
    held = Promise.withResolvers<void>();
    await vi.advanceTimersByTimeAsync(PREDICT_POLL_MS);
    const pending = fetch.mock.calls.filter(([url]) => url.endsWith(gameId)).at(-1)![1].signal!;
    expect(pending.aborted).toBe(false);
    node("retrySpot").dispatchEvent(new Event("click"));
    const now = Date.now();
    await send({kind:"clock",ledger:now,limit:"2000",validFor:8000});
    await send({kind:"live",point:point(now,"45001000")});
    await send({kind:"live",point:point(now+200,"44999000")});
    expect(mark("wind")).toBeDefined();
    expect(mark("wave")).toBeDefined();
    doc.hidden = true;
    doc.dispatchEvent(new Event("visibilitychange"));
    expect(pending.aborted).toBe(true);
    expect(frame).toBeUndefined();
    expect(mark("wind")).toBeUndefined();
    held.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(node("settled").textContent).toBe("");
    expect(node("virtual-details").textContent).not.toContain("Payout");
    for (const [url,init] of fetch.mock.calls) {
      expect(["/api/predict","/api/predict/simulation/"+gameId]).toContain(url);
      expect(init.credentials).toBe("omit");
    }
  } finally { vi.useRealTimers(); vi.unstubAllGlobals(); }
});

it("preserves small signed differences and rounds cents without floating-point conversion", async () => {
  const {tableAmount} = await import("../src/predict/simulation.js");
  expect(tableAmount("-1",9,true,"$")).toBe("−<$0.01");
  expect(tableAmount("9999",6,true)).toBe("+<0.01");
  expect(tableAmount("-1235000",6,true)).toBe("≈−1.24");
  expect(tableAmount("1234999",6,true)).toBe("≈+1.23");
  expect(tableAmount("18446744073709551615",6)).toBe("≈18,446,744,073,709.55");
  expect(tableAmount("120000",6)).toBe("0.12");
});

it("animates advancing results once and withholds combos across unresolved earlier fills", async () => {
  const {mountSimulation} = await import("../src/predict/simulation.js");
  const animated = () => {
    const effect = {frames:[] as Keyframe[],setKeyframes(next:Keyframe[]) { this.frames = next; }};
    return Object.assign(new Node(), {className:"",offsetWidth:120,offsetHeight:40,effect,
      animate:vi.fn((frames:Keyframe[]) => {
        effect.frames = frames;
        return {cancel:vi.fn(),effect};
      })});
  };
  const elements = new Map<string,ReturnType<typeof animated>>();
  function node(id:string) {
    if (!elements.has(id)) elements.set(id,animated());
    return elements.get(id)!;
  }
  const gameId = "abcdef01-0123-4321-8123-0123456789ab";
  const expiry = (round:number) => new Date(round*60000).toISOString();
  const {market} = predictFixture();
  const current = (await observePredict(() => ({
    clock:async () => ({time:61001n,checkpoint:1n}), sample:async () => predictFixture().sample
  }),{})).current!;
  const gap = {expiresAt:expiry(3),marketId:market.id,referenceRaw:String(market.reference),
    side:"UP",costRaw:"2000000",winningPayoutRaw:"4000000"};
  const win = (round:number) => ({expiresAt:expiry(round),side:"UP",outcome:"UP",payoutRaw:"4000000",netRaw:"2000000"});
  let snapshot = {gameId,status:"open",availableRaw:"12000000",confirmedNetRaw:"4000000",outstandingRiskRaw:"2000000",
    pendingCount:1,nextPendingExpiry:expiry(3) as string|null,earliestPending:gap as typeof gap|null,pending:null,
    settled:win(2),wins:2,losses:0,winStreak:2,winRateBps:10000};
  vi.useFakeTimers();
  vi.stubGlobal("document",{getElementById:node,createElement:animated});
  vi.stubGlobal("window",{setTimeout,clearTimeout});
  let entry:unknown;
  vi.stubGlobal("fetch",async () => Response.json(entry ?? snapshot));
  const motion = Object.assign(new EventTarget(), {matches:false}) as MediaQueryList;
  try {
    const show = (id:string,text:string) => { node(id).textContent = text; };
    const view = mountSimulation(gameId,show,() => view.render(null,""),motion);
    const banner = node("celebration").animate;
    view.update(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(banner).not.toHaveBeenCalled();
    snapshot = {...snapshot,settled:win(4),wins:3,availableRaw:"14000000",confirmedNetRaw:"6000000"};
    await vi.advanceTimersByTimeAsync(PREDICT_POLL_MS);
    expect(node("verdict").textContent).toBe("WIN");
    expect(node("won-round").textContent).toBe("UP · 00:04 UTC");
    const pieces = node("particles").children as ReturnType<typeof animated>[];
    const count = pieces.length;
    const coin = pieces.find(piece => piece.className === "return-chip")!;
    const flight = coin.effect;
    const oldEnd = flight.frames.at(-1)!.transform;
    Object.assign(node("field"),{clientWidth:1280,clientHeight:400,top:100});
    Object.assign(node("available"),{left:40,top:700,clientWidth:200,clientHeight:40});
    view.resize();
    // Center (640,300) to balance (140,720) on the same animation.
    expect(flight.frames.at(-1)!.transform).not.toBe(oldEnd);
    expect(flight.frames.at(-1)!.transform).toContain("translate(640px,300px)");
    expect(flight.frames.at(-1)!.transform).toContain("translate(-500px,420px)");
    expect(coin.animate).toHaveBeenCalledTimes(1);
    expect(node("particles").children).toHaveLength(count);
    expect(banner).toHaveBeenCalledTimes(1);
    snapshot = {...snapshot,nextPendingExpiry:null,earliestPending:null,pendingCount:0,outstandingRiskRaw:"0",
      wins:4,winStreak:4,availableRaw:"18000000",confirmedNetRaw:"8000000"};
    await vi.advanceTimersByTimeAsync(PREDICT_POLL_MS);
    expect(node("streak").textContent).toBe("4 wins in a row");
    expect(banner).toHaveBeenCalledTimes(1);
    snapshot = {...snapshot,settled:win(5),wins:5,winStreak:5,availableRaw:"20000000",confirmedNetRaw:"10000000"};
    await vi.advanceTimersByTimeAsync(PREDICT_POLL_MS);
    expect(node("verdict").textContent).toBe("WIN · 5× COMBO!");
    view.update(false);
    expect(node("celebration").hidden).toBe(true);
    view.update(true);
    await vi.advanceTimersByTimeAsync(PREDICT_POLL_MS);
    expect(banner).toHaveBeenCalledTimes(2);
    snapshot = {...snapshot,settled:{...win(6),outcome:"DOWN",payoutRaw:"0",netRaw:"-2000000"},
      losses:1,winStreak:0,winRateBps:8333,availableRaw:"18000000",confirmedNetRaw:"8000000"};
    await vi.advanceTimersByTimeAsync(PREDICT_POLL_MS);
    expect(node("verdict").textContent).toBe("LOSE");
    expect(banner).toHaveBeenCalledTimes(3);
    view.update(false);

    const initial = {...snapshot,availableRaw:"10000000",confirmedNetRaw:"0",wins:0,losses:0,
      settled:null,winRateBps:null};
    entry = initial;
    const first = mountSimulation(gameId,show,() => first.render(current,""),motion);
    first.update(true,current.expiresAt);
    await vi.advanceTimersByTimeAsync(0);
    const fill = {...gap,expiresAt:current.expiresAt};
    entry = {...initial,availableRaw:"8000000",outstandingRiskRaw:"2000000",pendingCount:1,
      nextPendingExpiry:current.expiresAt,earliestPending:fill,pending:fill};
    await vi.advanceTimersByTimeAsync(PREDICT_POLL_MS);
    expect(node("chip").animate).toHaveBeenCalledTimes(1);
    first.render(current,"");
    Object.assign(node("chip"),{left:230,top:100,clientWidth:80,clientHeight:20});
    Object.assign(node("available"),{left:0,top:220,clientWidth:80,clientHeight:20});
    first.resize();
    expect(node("chip").effect.frames[0]!.translate).toBe("-230px 120px");
    await vi.advanceTimersByTimeAsync(PREDICT_POLL_MS);
    expect(node("chip").animate).toHaveBeenCalledTimes(1);
    first.render(null,"");
    expect(node("chip").hidden).toBe(true);
    expect(node("pending").textContent).toContain("Awaiting UP");
    first.update(false);
  } finally { vi.useRealTimers(); vi.unstubAllGlobals(); }
});

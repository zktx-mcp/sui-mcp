import { expect, it, vi } from "vitest";
import { observePredict } from "../src/core/read/deepbookPredict.js";
import { predictFixture } from "./fixtures/predict.js";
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
  const fetch = vi.fn(async (url:string,_input:RequestInit) => {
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
  const marks = (style: string) => node("marks").children.filter(n => n.attributes.get("class") === style);
  const motion = Object.assign(new EventTarget(), { matches: false });
  vi.stubGlobal("document", doc);
  vi.stubGlobal("window", {
    matchMedia: () => motion,
    setTimeout(run: () => void | Promise<void>, delay: number) { timers.set(++id, { run, delay }); return id; },
    clearTimeout(key: number) { timers.delete(key); }
  });
  let resize!: () => void;
  vi.stubGlobal("ResizeObserver", class {
    constructor(draw: () => void) { resize = draw; }
    observe() {}
  });
  vi.stubGlobal("fetch", fetch);
  const clock = vi.spyOn(performance, "now").mockImplementation(() => age);
  try {
    await import("../src/predict/view.js");
    node("amount").value = "5";
    await poll();
    expect(marks("scale").map(mark => mark.textContent)).toEqual(["$45,010", "$45,000", "$44,990"]);
    expect(marks("point")).toHaveLength(1);
    const firstPulse = node("pulse").children[0];
    expect(firstPulse).toBeDefined();
    expect(node("hint").textContent).toMatch(/Estimates.*fees.*Gas extra.*No orders.*filled and won/);
    expect(node("result").attributes.get("data-confirmed")).toBe("false");
    expect(node("up").children.map(row => row.children[0]?.textContent)).toEqual(["4.99585", "9.13"]);
    expect(node("up-details").textContent).toContain("Trading fee 0.4565");
    node("select-up").dispatchEvent(new Event("click"));
    expect(node("fixed").open).toBe(true);
    node("back-fixed").dispatchEvent(new Event("click"));
    expect(node("fixed").open).toBe(false);
    const frozen = node("selection").textContent;
    expect(frozen).toContain('"side":"UP"');
    expect(frozen).toContain(market.id);
    expect(frozen).toContain('"budgetUsdc":"5"');
    // Controls can wrap even at a constant viewport size. The first sample
    // belongs 1.001 seconds into the minute, independent of the free space.
    Object.assign(node("plot"), { clientWidth: 760, clientHeight: 360 });
    for (const [clientWidth,clientHeight,top] of [[168,54,80],[720,160,140]] as const) {
      Object.assign(node("field"), { left: 20, top, clientWidth, clientHeight });
      resize();
      expect(marks("point")).toHaveLength(1);
      expect(node("pulse").children[0]).toBe(firstPulse);
      const left = Number(marks("guide")[0]!.attributes.get("x1"));
      const right = Number(marks("expiryLine")[0]!.attributes.get("x1"));
      const x = Number(marks("point")[0]!.attributes.get("cx"));
      expect((x - left) / (right - left)).toBeCloseTo(1001 / 60000, 6);
      const y = Number(marks("point")[0]!.attributes.get("cy"));
      expect(y).toBeGreaterThan(top);
      expect(y).toBeLessThan(Number(marks("guide")[0]!.attributes.get("y1")));
      expect(Number(marks("expiryLine")[0]!.attributes.get("y2"))).toBeLessThan(top + clientHeight);
      expect(Number(marks("below")[0]!.attributes.get("height"))).toBeGreaterThan(clientHeight / 2);
      expect(marks("scale").map(mark => mark.textContent)).toEqual(["$45,010", "$45,000", "$44,990"]);
    }
    expect(fetch).toHaveBeenCalledOnce();
    time = 62_001n;
    sampleLag = 1000n;
    await poll();
    expect(node("freshness").textContent).toContain("fresh at read");
    expect(node("pulse").children[0]).toBe(firstPulse);
    time = 65_001n;
    sampleLag = 4000n;
    await poll();
    expect(node("freshness").textContent).toContain("stale at read");
    expect(marks("retained")).toHaveLength(1);
    expect(node("sample").textContent).toBe("Retained chart sample");
    expect(node("sampleTime").textContent).toContain("00:01:01.001");
    expect(node("pulse").children).toHaveLength(0);
    sampleLag = 0n;
    motion.matches = true;
    motion.dispatchEvent(new Event("change"));
    node("show-details").dispatchEvent(new Event("click"));
    // Consecutive reads close at 82.5 and 85.8 seconds. The fixed
    // pricing cutoff and expiry are at 105 and 120 seconds.
    const countdowns = () => [node("untilCutoff").textContent, node("untilExpiry").textContent];
    time = 80_000n;
    readDuration = 2_500;
    await poll();
    expect(countdowns()).toEqual(["≈ 23s", "≈ 38s"]);
    expect(node("cutoff").textContent).toBe("00:01:45");
    expect(node("expiry").textContent).toBe("00:02:00");
    expect(marks("point")).toHaveLength(2);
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
    expect(node("pulse").children).toHaveLength(1);
    readDuration = 0;
    node("back-details").dispatchEvent(new Event("click"));
    expect(node("details").open).toBe(false);
    click();
    click();
    expect(node("pulse").children).toHaveLength(0);
    expect(node("hint").textContent).toContain("Stale estimate");
    time = 103_960n;
    await poll();
    expect(node("phase").textContent).toBe("Within pricing window");
    expect(node("preview").textContent).toBe("00:01:44.600");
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
    expect(node("preview").textContent).toBe("00:01:45.200");
    click();
    age += 125_000;
    click();
    expect(node("error").textContent).toContain("Stale");
    expect(node("hint").textContent).toContain("No estimate at last read");
    expect(node("untilExpiry").textContent).toBe("");
    fail = true;
    await poll();
    expect(node("toggle").textContent).toBe("Retry");
    click();
    node("show-details").dispatchEvent(new Event("click"));
    expect(node("source").textContent).toContain(market.id);
    expect(node("error").textContent).toContain("Stale");
    fail = false;
    time = 186_001n;
    const next = { ...market, id: "0x" + "d".repeat(64), opens: 180_000n, expires: 240_000n };
    sample.current = next;
    const previous = { ...market, id: "0x" + "e".repeat(64), opens: 120_000n, expires: 180_000n };
    sample.previous = previous;
    await poll();
    expect(node("result").textContent).toBe("Pending");
    expect(node("result").attributes.get("data-confirmed")).toBe("false");
    expect(node("details").open).toBe(true);
    expect(node("source").textContent).toContain(next.id);
    node("back-details").dispatchEvent(new Event("click"));
    node("show-selection").dispatchEvent(new Event("click"));
    expect(node("fixed").open).toBe(true);
    expect(node("selection").textContent).toBe(frozen);
    node("back-fixed").dispatchEvent(new Event("click"));
    expect(node("error").textContent).toBe("");
    expect(marks("point")).toHaveLength(1);
    latest.value.price_magnitude = "45000000";
    doc.hidden = true;
    doc.dispatchEvent(new Event("visibilitychange"));
    doc.hidden = false;
    doc.dispatchEvent(new Event("visibilitychange"));
    expect(node("error").textContent).toContain("Stale");
    time += 4_000n;
    sample.previous = { ...previous, settlement: market.reference + 1n };
    await poll();
    expect(node("result").textContent).toBe("UP");
    expect(node("result").attributes.get("data-confirmed")).toBe("true");
    expect(marks("point")).toHaveLength(2);
    sample.current = "unavailable";
    time += 3_000n;
    await poll();
    expect(marks("point")).toHaveLength(0);
    expect(node("result").attributes.get("data-confirmed")).toBe("false");
    sample.current = next;
    time += 3_000n;
    await poll();
    expect(marks("point")).toHaveLength(3);
    expect(marks("trace")).toHaveLength(0);
    time += 4_000n;
    await poll();
    expect(marks("trace")).toHaveLength(1);
    expect(marks("halo")).toHaveLength(1);
    age += 7_000;
    tick();
    expect(node("error").textContent).toContain("Stale");
    next.paused = gates.mintPaused = true;
    gates.refusal = "paused";
    time = 210_000n;
    await poll();
    expect(node("phase").textContent).toBe("Minting paused");
    expect(node("notes").textContent).toBe("Minting is paused for this market.");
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
    expect(node("error").textContent).toContain("Stale");
    expect(node("selection").textContent).toBe(frozen);

    // Exercise the private chart through the actual dialog. Only the
    // unpaginated saved report can supply the current minute's fills.
    const publicPoll = pending().at(-1)!.run;
    const current = {...market,id:"0x"+"f".repeat(64),opens:240_000n,expires:300_000n};
    sample.current = current;
    time = 240_000n;
    const price = async (value:string) => {
      time += 3_000n;
      latest.value.price_magnitude = value;
      await publicPoll();
    };
    await price("44998000");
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
    await price("44999000");
    expect(node("position").textContent).toMatch(/↑ toward.*below ref/);
    expect(node("plot").attributes.get("data-relation")).toBe("opposite");
    const burst = node("pulse").children[0]!;
    expect(burst.attributes.get("class")).toBe("toward");
    resize();
    await savedPoll();
    expect(node("pulse").children[0]).toBe(burst);
    node("amount").value = "5.000000";
    node("amount").dispatchEvent(new Event("input"));
    await price("45001000");
    expect(node("pulse").children[0]!.attributes.get("class")).toContain("crossing");
    expect(node("amount").value).toBe("5.000000");
    expect(node("up").children.map(row => row.children[0]?.textContent)).toEqual(["4.99585", "9.13"]);
    expect(node("selection").textContent).toBe(frozen);
    await price("45000500");
    expect(node("position").textContent).toMatch(/↓ against.*above ref/);
    expect(marks("chevron against")).toHaveLength(1);
    sampleLag = 4000n;
    await price("45000500");
    expect(node("position").textContent).toBe("Saved UP fill");
    expect(marks("chevron against")).toHaveLength(0);
    // Supply only the unobstructed rectangle. A retained chart must not
    // reserve a second inset for its caption inside that rectangle.
    Object.assign(node("field"), {left:4, top:100, clientWidth:220, clientHeight:41});
    resize();
    expect(node("sample").textContent).toBe("Retained chart sample");
    expect(node("sampleTime").textContent).toContain("00:04:12");
    expect(node("spotTime").textContent).toContain("00:04:11");
    expect(node("up").children).toHaveLength(2);
    expect(marks("retained")).toHaveLength(1);
    expect(marks("trace")).toHaveLength(1);
    expect(marks("scale")).toHaveLength(2);
    expect(Number(marks("guide")[0]!.attributes.get("y1"))).toBeCloseTo(120.5);
    sampleLag = 0n;
    await price("44999999");
    expect(node("sample").textContent).toBe("");
    expect(node("sampleTime").textContent).toBe("");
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
    doc.hidden = true;
    doc.dispatchEvent(new Event("visibilitychange"));
    expect(node("position").textContent).toBe("");
    expect(node("plot").attributes.get("data-relation")).toBe("");
    expect(panel.querySelector("input")).toBeUndefined();
  } finally {
    clock.mockRestore();
    vi.unstubAllGlobals();
  }
});

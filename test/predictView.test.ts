import { expect, it, vi } from "vitest";
import { observePredict } from "../src/core/read/deepbookPredict.js";
import { predictFixture } from "./fixtures/predict.js";

// Only the DOM, clock and transport are substitutes. The actual script owns
// scheduling, retained observations, graph marks and stale presentation.
class Node extends EventTarget {
  children: Node[] = [];
  textContent = "";
  value = "";
  clientWidth = 340;
  clientHeight = 180;
  attributes = new Map<string, string>();
  setAttribute(name: string, value: string) { this.attributes.set(name, value); }
  append(node: Node) { this.children.push(node); }
  replaceChildren() { this.children = []; this.textContent = ""; }
}

it("keeps prior facts stale until confirmation and separates recovered samples across read gaps", async () => {
  const nodes = new Map<string, Node>();
  function node(id: string) {
    if (!nodes.has(id)) nodes.set(id, new Node());
    return nodes.get(id)!;
  }
  const doc = Object.assign(new EventTarget(), {
    hidden: false, getElementById: node, querySelector: () => node("plot"),
    createElement: () => new Node(), createElementNS: () => new Node()
  });
  const { market, latest, sample, gates } = predictFixture();
  let age = 0, time = 61_001n, fail = false, delivery = 0, readDuration = 0;
  const fetch = vi.fn(async () => {
    if (fail) return new Response("", { status: 503 });
    const data = await observePredict(() => ({
      clock: async () => ({ time, checkpoint: time }),
      sample: async () => {
        time += BigInt(readDuration);
        age += readDuration;
        latest.source_timestamp_ms = String(time);
        latest.value.feed_update_timestamp_us = String(time * 1000n);
        return sample;
      }
    }), { amount: "5" });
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
  const marks = (style: string) => node("plot").children.filter(n => n.attributes.get("class") === style);
  vi.stubGlobal("document", doc);
  vi.stubGlobal("window", {
    setTimeout(run: () => void | Promise<void>, delay: number) { timers.set(++id, { run, delay }); return id; },
    clearTimeout(key: number) { timers.delete(key); }
  });
  vi.stubGlobal("ResizeObserver", class { observe() {} });
  vi.stubGlobal("fetch", fetch);
  const clock = vi.spyOn(performance, "now").mockImplementation(() => age);
  try {
    await import("../src/predict/view.js");
    node("amount").value = "5";
    await poll();
    expect(marks("scale").map(mark => mark.textContent)).toEqual(["$45,010", "$45,000", "$44,990"]);
    expect(marks("point")).toHaveLength(1);
    expect(node("hint").textContent).toContain("Comparing");
    node("select-up").dispatchEvent(new Event("click"));
    const frozen = node("selection").textContent;
    expect(frozen).toContain('"side":"UP"');
    expect(frozen).toContain(market.id);
    expect(frozen).toContain('"budgetUsdc":"5"');
    // Consecutive reads close at 82.5 and 85.8 seconds. The fixed
    // pricing cutoff and expiry are at 105 and 120 seconds.
    const countdowns = () => [node("untilCutoff").textContent, node("untilExpiry").textContent];
    time = 80_000n;
    readDuration = 2_500;
    await poll();
    expect(countdowns()).toEqual(["≈ 23s to cutoff", "≈ 38s left"]);
    age += 2_500;
    tick();
    expect(countdowns()).toEqual(["≈ 20s to cutoff", "≈ 35s left"]);
    age += 500;
    time += 3_000n;
    readDuration = 300;
    await poll();
    expect(countdowns()).toEqual(["≈ 20s to cutoff", "≈ 35s left"]);
    readDuration = 0;
    click();
    click();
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
    expect(node("up").children.length).toBeGreaterThan(0);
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
    expect(node("error").textContent).toContain("Stale");
    fail = false;
    time = 186_001n;
    const next = { ...market, id: "0x" + "d".repeat(64), opens: 180_000n, expires: 240_000n };
    sample.current = next;
    await poll();
    expect(node("error").textContent).toBe("");
    expect(marks("point")).toHaveLength(1);
    latest.value.price_magnitude = "45000000";
    doc.hidden = true;
    doc.dispatchEvent(new Event("visibilitychange"));
    doc.hidden = false;
    doc.dispatchEvent(new Event("visibilitychange"));
    expect(node("error").textContent).toContain("Stale");
    time += 4_000n;
    await poll();
    expect(marks("point")).toHaveLength(2);
    sample.current = "unavailable";
    time += 3_000n;
    await poll();
    expect(marks("point")).toHaveLength(0);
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
    expect(countdowns()).toEqual(["≈ 5s to cutoff", "≈ 21s left"]);
    sample.noTrade = gates.noTrade = 15_000n;
    time = 224_000n;
    await poll();
    expect(node("phase").textContent).toContain("At last read");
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
  } finally {
    clock.mockRestore();
    vi.unstubAllGlobals();
  }
});

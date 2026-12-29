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
  const { market, latest, sample } = predictFixture();
  let age = 0, time = 61_001n, fail = false;
  const fetch = vi.fn(async () => {
    if (fail) return new Response("", { status: 503 });
    latest.source_timestamp_ms = String(time);
    latest.value.feed_update_timestamp_us = String(time * 1000n);
    return Response.json(await observePredict(() => ({
      clock: async () => ({ time, checkpoint: time }), sample: async () => sample
    }), { amount: "5" }));
  });
  let poll!: () => Promise<void>, tick!: () => void;
  const click = () => node("toggle").dispatchEvent(new Event("click"));
  const marks = (style: string) => node("plot").children.filter(n => n.attributes.get("class") === style);
  vi.stubGlobal("document", doc);
  vi.stubGlobal("window", { setTimeout(fn: typeof poll) { poll = fn; }, clearTimeout() {}, setInterval(fn: typeof tick) { tick = fn; } });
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
    click();
    age += 125_000;
    click();
    expect(node("error").textContent).toContain("Stale");
    expect(node("hint").textContent).toContain("Stale estimate");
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
    time = 224_000n;
    await poll();
    expect(node("phase").textContent).toBe("Within pricing window");
    age += 1_100;
    tick();
    expect(node("phase").textContent).toContain("At last read");
    time = 239_000n;
    await poll();
    expect(node("phase").textContent).toBe("Pricing closed");
    age += 1_100;
    tick();
    expect(node("error").textContent).toContain("Stale");
  } finally {
    clock.mockRestore();
    vi.unstubAllGlobals();
  }
});

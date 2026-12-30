import "./view.css";
import { mountGames } from "./games.js";
import { signedRawToDisplay } from "../../review-app/src/format.js";
import {
  PREDICT_API, PREDICT_BUDGET_SYNTAX, PREDICT_HEADER, PREDICT_POLL_MS,
  predictObservationSchema, type PredictObservation
} from "../core/read/predictObservation.js";

const byId = (id: string) => document.getElementById(id)!;
function show(id: string, text: string) {
  const node = byId(id);
  if (node.textContent !== text) node.textContent = text;
}
const utc = (time?: string | null) => time ? time.slice(11, 23).replace(/\.000$/, "") : "—";
function usd(value?: { display: string } | null, signed = false) {
  if (!value) return "—";
  const [whole, fraction] = value.display.replace("-", "").split(".");
  const prefix = value.display.startsWith("-") ? "−" : signed && value.display !== "0" ? "+" : "";
  return prefix + "$" + BigInt(whole!).toLocaleString("en-US") + (fraction ? "." + fraction : "");
}
const directions = ["up", "down"] as const;
const statusLabels = {
  no_market: "No one-minute round", unavailable: "Conditions unavailable",
  reference_pending: "Waiting for reference", paused: "Minting paused",
  restricted: "Entry restricted", closed: "Pricing closed", within_window: "Within pricing window"
};

// Only static labels enter markup. All observed values are rendered as text.
byId("app").innerHTML = `
<header>
  <div class="brand"><span class="coin" aria-hidden="true">₿</span>
    <div><small>DeepBook Predict</small><h1>BTC / USD <span>1 min</span></h1></div>
  </div>
  <div class="controls"><button type="button" id="show-games">Show my games</button><span id="updates" role="status">Reading mainnet…</span>
    <button id="toggle" type="button">Pause</button>
  </div>
</header>
<div id="error" role="alert"></div>
<div class="table">
  <section class="board" aria-label="Current round">
    <div class="prices">
      <div><small>Pyth spot · USD</small><strong id="spot">—</strong><b id="difference"></b><span id="spotTime"></span></div>
      <div><small>Reference · USD</small><strong id="reference">—</strong><span id="phase" role="status"></span></div>
    </div>
    <figure>
      <svg id="plot" role="img" aria-label="Observed BTC spot prices in this round"></svg>
      <div id="empty">Waiting for market data</div>
      <figcaption><span>Pyth samples · UTC</span><span id="range">—</span></figcaption>
    </figure>
    <div class="times">
      <div><small>Pricing cutoff · UTC</small><b id="cutoff">—</b><span id="untilCutoff"></span></div>
      <div><small>Pricing preview</small><b id="preview">—</b><span>Must precede cutoff</span></div>
      <div><small>Expiry · UTC</small><b id="expiry">—</b><span id="untilExpiry"></span></div>
    </div>
    <p id="notes" role="status"></p>
  </section>
  <section class="compare">
    <h2>Compare outcomes</h2>
    <label for="amount">Total budget · USDC</label>
    <div class="budget"><input id="amount" inputmode="decimal" autocomplete="off" placeholder="Enter amount" aria-describedby="hint" />
      <button type="button" id="five" aria-label="Compare 5 USDC">5</button>
      <button type="button" id="ten" aria-label="Compare 10 USDC">10</button>
    </div>
    <p id="hint" role="status">Estimates only. No orders.</p>
    <div class="sides">${directions.map(side => `<section class="${side}">
      <h3>${side === "up" ? "↑ UP" : "↓ DOWN"}</h3>
      <span>${side === "up" ? "Above reference" : "At or below"}</span>
      <div id="${side}"></div>
      <button type="button" id="select-${side}" disabled>Select ${side.toUpperCase()}</button>
    </section>`).join("")}</div>
    <div id="selection" role="status" tabindex="0"></div>
    <p id="terms"></p>
    <p>USDC estimates include the order fee. Gross payout assumes a winning fill. Actual pricing can change. Gas excluded.</p>
  </section>
  <section class="previous">
    <div><small id="previousTitle">Previous round</small><b id="result">—</b></div>
    <div><small>Expiry · UTC</small><b id="priorTime">—</b></div>
    <div><small>Reference</small><b id="priorRef">—</b></div>
    <div><small>Settlement</small><b id="priorPrice">—</b></div>
  </section>
</div>
<section id="games" aria-label="My Predict games" hidden></section>
<footer><span>Sui mainnet · All times UTC</span><span id="observed"></span></footer>
<details><summary>Market and source details</summary><div id="source"></div></details>`;

const selectGameOrder = mountGames(byId("show-games"),byId("games"));
const input = byId("amount") as HTMLInputElement;
const plot = document.querySelector<SVGSVGElement>("#plot")!;
type Price = NonNullable<PredictObservation["spot"]>["priceUsd"];
const samples: { time: number; price: Price; gap: boolean }[] = [];
let gap = false;
let chartMarket: string | undefined;
let last: PredictObservation | undefined;
let requestStarted = 0;
let received = 0;
let requestedBudget = "";
let rejectedBudget = "";
let stale = false;
let priorRound: PredictObservation["previous"] = null;
let priorObserved = "";
let paused = false;
let failure = "";
let controller: AbortController | undefined;
let next = 0;
let timer: number | undefined;
let countdownTimer: number | undefined;

function collect({ current, spot }: PredictObservation) {
  if (!current) {
    // An unverified slot does not establish that the market changed.
    gap = true;
    return;
  }
  if (chartMarket !== current.marketId) {
    samples.length = 0;
    chartMarket = current.marketId;
  }
  const prior = samples.at(-1);
  const time = spot && Date.parse(spot.sourceTime);
  if (!spot || time == null || time < Date.parse(current.opensAt) ||
      time >= Date.parse(current.expiresAt) || spot.freshness !== "fresh") {
    gap = true;
  } else if (!prior || time > prior.time) {
    samples.push({ time, price: spot.priceUsd, gap: gap || !!prior && time - prior.time > 2 * PREDICT_POLL_MS });
    gap = false;
  }
}

function draw() {
  if (!last) return;
  const current = last?.current;
  plot.replaceChildren();
  show("empty", !current ? "No verified one-minute market" : !samples.length ? "Waiting for a fresh spot sample" : "");
  const at = last?.observation?.observedAt;
  if (!at || !current) {
    show("range", "—");
    return;
  }

  // A minute on each side of the observed second keeps the entire current
  // round visible. Future space marks expiry and never contains extrapolation.
  const center = Math.ceil(Date.parse(at) / 1000) * 1000;
  const end = Date.parse(current.expiresAt);
  const width = plot.clientWidth, height = plot.clientHeight;
  const reference = current.referencePriceUsd;
  const anchor = reference ?? samples[0]?.price;
  show("range", utc(current.opensAt) + " – " + utc(current.expiresAt));
  if (!anchor || !width || !height) return;

  function mark(tag: "line" | "circle" | "rect" | "text" | "path", attrs: Record<string, string | number>, style: string, text?: string) {
    const element = document.createElementNS("http://www.w3.org/2000/svg", tag);
    for (const [key, value] of Object.entries(attrs)) element.setAttribute(key, String(value));
    element.setAttribute("class", style);
    if (text) element.textContent = text;
    plot.append(element);
  }

  // Use integer price ticks for labels. Only the final pixel ratios use Number.
  const decimals = Math.max(anchor.decimals, ...samples.map(s => s.price.decimals));
  const scaled = (p: Price) => BigInt(p.raw) * 10n ** BigInt(decimals - p.decimals);
  const base = scaled(anchor);
  let span = 1n;
  for (const sample of samples) {
    const delta = scaled(sample.price) - base;
    const distance = delta < 0n ? -delta : delta;
    if (distance > span) span = distance;
  }
  // Keep a readable minimum scale for sparse and flat BTC prices.
  const minimum = 10n ** BigInt(Math.max(0, decimals - 2));
  if (span < minimum) span = minimum;
  const step = 10n ** BigInt(Math.max(0, String(span).length - 2));
  span = (span + step - 1n) / step * step;
  const tick = (level: bigint) => usd({ display: signedRawToDisplay(String(level), decimals) });
  const labels = [tick(base + span), tick(base), tick(base - span)];
  const left = Math.max(...labels.map(s => s.length)) * 7.1 + 12;
  const right = width - 8, top = 36, bottom = height - 28, mid = (top + bottom) / 2;
  if (right - left < 110) {
    show("empty", "Widen the view to see the price scale.");
    return;
  }
  const x = (ms: number) => left + (right - left) * (0.5 + (ms - center) / 120_000);
  const y = (p: Price) => mid - Number(scaled(p) - base) / Number(span) * (bottom - top) / 2;
  const start = x(Date.parse(current.opensAt)), finish = x(end);
  if (reference) {
    mark("rect", { x: start, y: top, width: finish - start, height: mid - top }, "above");
    mark("rect", { x: start, y: mid, width: finish - start, height: bottom - mid }, "below");
    mark("text", { x: left - 8, y: mid - 12 }, "refLabel", "REF");
  }
  [top, mid, bottom].forEach((level, i) => {
    mark("text", { x: left - 8, y: level + 4 }, "scale", labels[i]);
    mark("line", { x1: left, x2: right, y1: level, y2: level }, reference && i === 1 ? "guide" : "grid");
  });
  for (const offset of [-60, -30, 0, 30, 60]) {
    const ms = center + offset * 1000;
    const pos = x(ms);
    if (offset % 60 === 0 && (offset !== 0 || right - left >= 170))
      mark("text", { x: pos, y: height - 6, "text-anchor": offset < 0 ? "start" : offset > 0 ? "end" : "middle" },
        "axis", utc(new Date(ms).toISOString()));
    mark("line", { x1: pos, x2: pos, y1: top, y2: bottom }, "grid");
  }
  mark("line", { x1: finish, x2: finish, y1: 23, y2: bottom }, "expiryLine");
  const badge = Math.min(finish, width - 55);
  mark("rect", { x: badge - 53, y: 1, width: 106, height: 22, rx: 6 }, "badge");
  mark("text", { x: badge, y: 16 }, "expiryLabel", "Expiry " + utc(current.expiresAt));
  let prevX = 0, prevY = 0;
  samples.forEach((sample, i) => {
    const px = x(sample.time), py = y(sample.price);
    if (i && !sample.gap) {
      mark("path", { d: `M${prevX},${bottom} V${prevY} L${px},${py} V${bottom} Z` }, "wash");
      mark("line", { x1: prevX, y1: prevY, x2: px, y2: py }, "trace");
    }
    const latest = i === samples.length - 1;
    if (latest) mark("circle", { cx: px, cy: py, r: 9 }, "halo");
    mark("circle", { cx: px, cy: py, r: latest ? 4.5 : 2.5 }, "point");
    prevX = px;
    prevY = py;
  });
}

function countdown() {
  window.clearTimeout(countdownTimer);
  const at = last?.observation?.observedAt;
  if (!last || !at || document.hidden) return;
  // The closing ledger stamp already includes the observation interval.
  // Only the elapsed time since receipt advances the displayed estimate.
  const localNow = performance.now();
  const observed = Date.parse(at);
  const sinceReceipt = localNow - received;
  const { pricingCutoff, pricingDelayMs, status } = last.entry;
  const expiry = last.current?.expiresAt;
  const untilExpiry = expiry ? Date.parse(expiry) - observed : Infinity;
  const untilCutoff = pricingCutoff ? Date.parse(pricingCutoff) - observed : Infinity;
  // Delivery alone cannot be measured. Use the entire request as a
  // conservative allowance only for withdrawing confirmation.
  const untilStale = Math.min(PREDICT_POLL_MS * 2, untilExpiry,
    status !== "closed" && pricingDelayMs != null ? untilCutoff - Number(pricingDelayMs) : Infinity)
    - (localNow - requestStarted);
  if (untilStale <= 0) stale = true;
  const remaining = (ms: number, label: string) =>
    stale || !Number.isFinite(ms) ? "" : "≈ " + Math.ceil((ms - sinceReceipt) / 1000) + "s " + label;
  show("untilCutoff", status === "closed" && !stale ? "Pricing closed" : remaining(untilCutoff, "to cutoff"));
  show("untilExpiry", remaining(untilExpiry, "left"));
  if (!stale) countdownTimer = window.setTimeout(() => {
    countdown();
    if (stale) {
      updateStatus();
      comparison();
    }
  }, Math.min(500, untilStale));
}

function budget() {
  return input.value !== rejectedBudget && PREDICT_BUDGET_SYNTAX.test(input.value) ? input.value : "";
}

function selectable() {
  const round = last?.current, amount = budget();
  if (!amount || requestedBudget !== amount || !last?.comparison || !round?.referencePriceUsd ||
      last.entry.status !== "within_window" || stale || paused || failure || document.hidden) return;
  return { marketId: round.marketId, expiresAt: round.expiresAt, referenceRaw: round.referencePriceUsd.raw,
    budgetUsdc: last.comparison.budgetUsdc.display };
}
for (const side of directions) byId("select-" + side).addEventListener("click", () => {
  const choice = selectable();
  if (!choice) return;
  show("selection","Copy these fixed terms to chat for review. This selection stays on this round. " +
    JSON.stringify({ ...choice, side: side.toUpperCase() }));
  selectGameOrder({...choice,side:side.toUpperCase()});
});

function comparison() {
  const amount = budget();
  const results = amount && requestedBudget === amount ? last?.comparison : null;
  const estimated = results && directions.some(side => results[side].status === "estimated");
  const invalid = input.value && !amount;
  input.setAttribute("aria-invalid", String(!!invalid));
  show("hint", invalid ? "Use a positive USDC amount up to 18446744073709.551615 with at most six decimal places." :
    !amount ? "Estimates only. No orders." : results ?
      (!estimated ? "No estimate at last read · " : stale ? "Stale estimate · " : "Comparing ") + results.budgetUsdc.display + " USDC · No orders" :
    paused || failure ? "Resume updates for this amount." : "Waiting for the next observation…");
  for (const side of directions) {
    (byId("select-" + side) as HTMLButtonElement).disabled = !selectable();
    const box = byId(side), estimate = results?.[side];
    box.replaceChildren();
    if (estimate?.status === "unavailable") box.textContent = estimate.reason;
    if (estimate?.status !== "estimated") continue;
    for (const [label, value] of [
      ["Est. cost", estimate.estimatedCostUsdc], ["Gross payout", estimate.winningPayoutUsdc],
      ["Premium", estimate.premiumUsdc], ["Trading fee", estimate.tradingFeeUsdc], ["Subsidy", estimate.subsidyUsdc]
    ] as const) {
      const row = document.createElement("div");
      row.textContent = label;
      const figure = document.createElement("b");
      figure.textContent = value.display;
      row.append(figure);
      box.append(row);
    }
  }
}

function render(data: PredictObservation) {
  const { entry, current, previous, spot, observation, source } = data;
  show("spot", usd(spot?.priceUsd));
  const difference = spot?.differenceFromReferenceUsd;
  show("difference", difference ? usd(difference, true) + " vs reference" : "");
  show("spotTime", spot ? utc(spot.sourceTime) + " · " + spot.freshness + " at read" : "Spot unavailable");
  show("reference", usd(current?.referencePriceUsd));

  show("cutoff", utc(entry.pricingCutoff));
  show("preview", utc(entry.previewPricingTime));
  show("expiry", utc(current?.expiresAt));
  show("notes", data.notices.join(" "));
  show("terms", "Minimum premium " + entry.minimumPremiumUsdc.display + " USDC · Order fee " +
    (entry.orderFeeUsdc ? entry.orderFeeUsdc.display + " USDC" : "unavailable"));
  show("observed", "Observed " + observation!.observedAt.replace("T", " ").replace("Z", ""));
  if (previous) {
    priorRound = previous;
    priorObserved = observation!.observedAt;
  }
  show("previousTitle", previous || !priorRound ? "Previous round" : "Earlier · stale as of " + utc(priorObserved));
  show("result", priorRound?.outcome ?? (priorRound?.settlement === "pending" ? "Pending" : "Unavailable"));
  byId("result").className = priorRound?.outcome?.toLowerCase() ?? "";
  show("priorTime", utc(priorRound?.expiresAt));
  show("priorRef", usd(priorRound?.referencePriceUsd));
  show("priorPrice", usd(priorRound?.settlementPriceUsd));
  collect(data);
  draw();
  show("source", [
    "Separate public reads · checkpoints " + observation!.startCheckpoint + " to " + observation!.endCheckpoint,
    "Started " + observation!.startedAt, "Market " + (current?.marketId ?? "unavailable"),
    "Queue " + (entry.queueId ?? "unavailable"), "Displayed prior market " + (priorRound?.marketId ?? "unavailable"),
    "BTC/USD · Pyth " + source.pythFeed, "USDC " + source.quoteCoinType,
    source.estimateMethod, ...(current ? samples.map(s => utc(new Date(s.time).toISOString()) + "  " + usd(s.price)) : [])
  ].join("\n"));
}

function updateStatus() {
  if (last) show("phase", (stale ? "At last read · " : "") + statusLabels[last.entry.status]);
  show("updates", failure ? "Update failed" : paused ? "Paused" : stale && last ? "Waiting for update" : !last ? "Reading mainnet…" : "Auto-refresh");
  show("toggle", failure ? "Retry" : paused ? "Resume" : "Pause");
  show("error", failure + (last && stale ? " Stale observation from " + utc(last.observation?.observedAt) + " UTC." : ""));
}

function schedule() {
  window.clearTimeout(timer);
  countdown();
  updateStatus();
  comparison();
  if (!controller && !failure && !paused && !document.hidden)
    timer = window.setTimeout(refresh, Math.max(0, next - performance.now()));
}

async function refresh() {
  if (paused || failure || document.hidden || controller) return;
  controller = new AbortController();
  const signal = controller.signal;
  const amount = budget();
  const started = performance.now();
  next = started + PREDICT_POLL_MS;
  try {
    const response = await fetch(PREDICT_API + (amount ? "?amount=" + encodeURIComponent(amount) : ""), {
      headers: { [PREDICT_HEADER]: "1" }, credentials: "omit", cache: "no-store", redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(12_000)])
    });
    if (signal.aborted) return;
    if (response.status === 429) {
      stale = true;
      next = Math.max(next, performance.now() + Number(response.headers.get("retry-after")) * 1000);
      gap = true;
      return;
    }
    if (response.status === 400 && amount) {
      rejectedBudget = amount;
      next = performance.now();
      return;
    }
    if (!response.ok) throw new Error();
    const data = predictObservationSchema.parse(await response.json());
    if (signal.aborted) return;
    const stamp = data.observation;
    if (!stamp || data.status !== "observed") {
      failure = data.notices.join(" ") || "Observation unavailable.";
      return;
    }
    if (last?.observation && (stamp.observedAt < last.observation.observedAt ||
        BigInt(stamp.endCheckpoint) < BigInt(last.observation.endCheckpoint))) {
      failure = "The node returned an older observation.";
      return;
    }
    if (last?.observation?.observedAt === stamp.observedAt) {
      stale = true;
      gap = true;
      return;
    }
    requestStarted = started;
    received = performance.now();
    next = received + PREDICT_POLL_MS;
    stale = false;
    requestedBudget = amount;
    last = data;
    render(data);
  } catch {
    if (!signal.aborted) failure = "Could not read the market. Check the local server and retry.";
  } finally {
    controller = undefined;
    if (failure) stale = gap = true;
    schedule();
  }
}

input.addEventListener("input", () => {
  requestedBudget = "";
  comparison();
});
byId("toggle").addEventListener("click", () => {
  paused = !failure && !paused;
  failure = "";
  stale = gap = true;
  controller?.abort();
  schedule();
});
document.addEventListener("visibilitychange", () => {
  if (document.hidden) { stale = gap = true; controller?.abort(); }
  schedule();
});
for (const id of ["five", "ten"]) byId(id).addEventListener("click", () => {
  input.value = byId(id).textContent!;
  input.dispatchEvent(new Event("input"));
});
new ResizeObserver(draw).observe(plot);
schedule();

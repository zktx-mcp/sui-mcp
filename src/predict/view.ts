import "./view.css";
import { mountGames, recordedPosition } from "./games.js";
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
function dialog(id: string, title: string, content: string) {
  return `<dialog id="${id}" aria-labelledby="${id}-title">
    <header><h2 id="${id}-title">${title}</h2>
      <button type="button" id="back-${id}" autofocus>Back to round</button></header>
    ${content}
  </dialog>`;
}

byId("app").innerHTML = `
<svg id="plot" role="img" aria-label="Observed BTC spot prices in this round, USD and UTC">
  <defs>
    <linearGradient id="water" gradientUnits="userSpaceOnUse" x2="0">
      <stop stop-color="#26afff" stop-opacity=".45" />
      <stop offset=".6" stop-color="#169eff" stop-opacity=".16" />
      <stop offset="1" stop-color="#40caff" stop-opacity="0" />
    </linearGradient>
  </defs>
  <g id="marks"></g><g id="pulse"></g>
</svg>
<div class="chart">
<header id="round">
  <div class="toolbar">
    <h1><span class="coin" aria-hidden="true">₿</span> BTC/USD <small>1 min</small></h1>
    <div class="previous"><span id="previousTitle">Previous</span> <b id="result">—</b></div>
    <span id="updates" role="status">Reading mainnet…</span>
    <div class="actions">
      <button id="toggle" type="button">Pause</button>
      <button id="show-games" type="button" aria-haspopup="dialog">Show my games</button>
      <button id="show-selection" type="button" aria-haspopup="dialog" aria-label="Fixed terms" hidden>Fixed<span class="extra"> terms</span></button>
      <button id="show-details" type="button" aria-haspopup="dialog">Details<span id="noticeCount"></span></button>
    </div>
  </div>
  <div class="market">
    <div class="spot">
      <small><span class="extra">Pyth spot </span><span id="freshness"></span></small>
      <strong id="spot">—</strong>
      <div class="spot-status"><b id="difference"></b><span id="sample" role="status"></span></div>
    </div>
    <div class="reference">
      <div class="quote"><small>Ref<span class="extra">erence · USD</span></small><strong id="reference">—</strong></div>
      <span id="phase" role="status">Reading market…</span>
    </div>
    <div class="times">
      <div><small>Cutoff</small><b id="untilCutoff"></b></div>
      <div><small>Expiry</small><b id="untilExpiry"></b></div>
    </div>
  </div>
</header>
<div class="plot-area">
  <p id="position" role="status"></p>
  <div id="field"><span id="empty">Waiting for market data</span></div>
</div>
</div>
<section class="compare" aria-label="Compare outcomes">
  <div class="budget">
    <label for="amount">Budget <span>USDC</span></label>
    <input id="amount" inputmode="decimal" autocomplete="off" placeholder="Amount" aria-describedby="hint validation" />
    <button type="button" id="five" aria-label="Compare 5 USDC">5</button>
    <button type="button" id="ten" aria-label="Compare 10 USDC">10</button>
  </div>
  <div class="sides">${directions.map(side => `<section class="${side}">
    <button type="button" id="select-${side}" aria-haspopup="dialog" aria-label="Select ${side.toUpperCase()}"
      aria-describedby="${side}-rule ${side}" disabled>
      <span class="arrow" aria-hidden="true">${side === "up" ? "↑" : "↓"}</span> ${side.toUpperCase()}
      <span aria-hidden="true">${side === "up" ? "&gt;" : "≤"} ref</span>
    </button>
    <div id="${side}"></div>
  </section>`).join("")}</div>
  <p id="hint" role="status">Estimates only. No orders.</p>
</section>
${dialog("details", "Market and source details", `<div class="content" tabindex="0">
  <p>DeepBook Predict · Sui mainnet · All times UTC</p>
  <div id="error" role="alert"></div>
  <p id="observed"></p><p id="spotTime"></p><p id="sampleTime"></p>
  <p id="notes" role="status"></p>
  <p>Preview <b id="preview">—</b> · Cutoff <b id="cutoff">—</b> · Expiry <b id="expiry">—</b></p>
  <p>Preview pricing must precede the pricing cutoff. Countdown estimates can lag.</p>
  <h3>Compare outcomes · USDC</h3>
  <p><span id="up-rule">UP means settlement above the reference.</span>
    <span id="down-rule">DOWN means settlement at or below the reference.</span>
    Estimates can change.</p>
  <p id="validation"></p><p id="comparisonStatus"></p>
  <p id="terms"></p><p id="up-details"></p><p id="down-details"></p>
  <h3 id="priorLabel">Previous round</h3><p id="priorDetails"></p>
  <h3>Sources and samples</h3><div id="source"></div>
</div>`)}
${dialog("fixed", "Fixed terms", '<div class="content" id="selection" tabindex="0"></div>')}
${dialog("games", "My Predict games", "")}`;

function bindDialog(id: string, trigger: string) {
  const panel = byId(id) as HTMLDialogElement;
  byId("back-" + id).addEventListener("click", () => panel.close());
  // A direction button can become disabled before the user returns.
  panel.addEventListener("close", () => {
    if (!document.hidden && document.activeElement === document.body) byId(trigger).focus();
  });
  panel.addEventListener("keydown", event => {
    if (event.key !== "Tab") return;
    const stops = Array.from(panel.querySelectorAll<HTMLElement>("button:enabled,input,textarea:enabled,summary,[tabindex='0'],:focus"))
      .filter(node => node.getClientRects().length);
    const first = stops[0], last = stops.at(-1);
    if (first && last && document.activeElement === (event.shiftKey ? first : last)) {
      event.preventDefault();
      (event.shiftKey ? last : first).focus();
    }
  });
  return panel;
}
const details = bindDialog("details", "show-details");
const fixed = bindDialog("fixed", "show-selection");
byId("show-details").addEventListener("click", () => details.showModal());
byId("show-selection").addEventListener("click", () => fixed.showModal());
const games = mountGames(byId("show-games"), bindDialog("games", "show-games"), {
  changed: () => draw(),
  eligible: choice => {
    const round = opportunity();
    return round?.marketId === choice.marketId && round.expiresAt === choice.expiresAt &&
      round.referencePriceUsd?.raw === choice.referenceRaw;
  }
});
const input = byId("amount") as HTMLInputElement;
const plot = document.querySelector<SVGSVGElement>("#plot")!;
const field = byId("field");
const marks = byId("marks");
const pulse = byId("pulse");
const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
function stopMotion() {
  pulse.replaceChildren();
  byId("result").setAttribute("data-confirmed", "false");
}
reducedMotion.addEventListener("change", stopMotion);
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
    return false;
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
    return true;
  }
  return false;
}

function canPulse() {
  return !stale && !paused && last?.entry.status !== "paused" && !document.hidden && !reducedMotion.matches;
}

// A private read may discover a fill between price samples. Start there,
// so a refresh or a resize cannot attribute earlier movement to that fill.
let baseline: {key: string; time: number} | undefined;
function position(data: PredictObservation, matches: boolean, scaled: (price: Price) => bigint) {
  const saved = recordedPosition(games.current, data.current);
  const latest = samples.at(-1), prior = samples.at(-2);
  const difference = data.spot?.differenceFromReferenceUsd;
  const ready = matches && !stale && !paused && !document.hidden && !gap && !failure;
  let text = saved?.text ?? "", movement = "", relation = "", crossing = false, rising = false;
  if (!ready || !saved?.key || !difference || !latest) {
    if (baseline) pulse.replaceChildren();
    baseline = undefined;
  } else {
    if (baseline?.key !== saved.key) {
      pulse.replaceChildren();
      baseline = {key:saved.key,time:latest.time};
    }
    const delta = BigInt(difference.raw);
    const both = saved.side === "UP/DOWN";
    relation = both ? "both" : delta === 0n ? "equal" :
      (delta > 0n) === (saved.side === "UP") ? "aligned" : "opposite";
    if (prior && prior.time >= baseline.time && !latest.gap) {
      const priorPrice = scaled(prior.price);
      const change = scaled(latest.price) - priorPrice;
      const previous = priorPrice - scaled(data.current!.referencePriceUsd!);
      crossing = previous * delta < 0n;
      if (!change) text += " · flat";
      else {
        rising = change > 0n;
        movement = both ? "both" : rising === (saved.side === "UP") ? "toward" : "against";
        text += (rising ? " · ↑ " : " · ↓ ") + (both ? (rising ? "for UP" : "for DOWN") : movement);
      }
    }
    text += " · " + (crossing ? "crossed " : "") + (delta > 0n ? "above" : delta < 0n ? "below" : "at") + " ref";
  }
  show("position", text);
  byId("position").className = movement;
  plot.setAttribute("data-relation", relation);
  return {movement,crossing,rising};
}

function draw(added = false) {
  if (!last) return;
  const { current, spot } = last;
  marks.replaceChildren();
  const latest = current && samples.at(-1);
  const matches = latest && spot?.freshness === "fresh" && latest.time === Date.parse(spot.sourceTime)
    && latest.price.display === spot.priceUsd.display;
  if (!matches) pulse.replaceChildren();
  const reference = current?.referencePriceUsd;
  const anchor = reference ?? (current && samples[0]?.price);
  // Movement and plot geometry use the same exact USD scale.
  const decimals = Math.max(anchor?.decimals ?? 0, ...samples.map(s => s.price.decimals));
  const scaled = (p: Price) => BigInt(p.raw) * 10n ** BigInt(decimals - p.decimals);
  const {movement,crossing,rising} = position(last, !!matches, scaled);
  // The latest spot and the last accepted chart sample can differ. Qualify
  // them with the quote before measuring the unobstructed plot rectangle.
  const retained = !matches && latest;
  show("sample", retained ? "Retained chart sample" : anchor && !latest ? "Waiting for fresh spot" : "");
  show("sampleTime", retained ? "Last plotted sample · " + utc(new Date(retained.time).toISOString()) + " UTC" : "");
  show("empty", !current ? "No verified one-minute market" : !anchor ? "Waiting for a fresh spot sample" : "");
  if (!current || !anchor) return;

  // The grid and tint span the viewport. The data, labels and markers use
  // the actual space between the floating controls, including any wrapping.
  const surface = plot.getBoundingClientRect(), space = field.getBoundingClientRect();
  const inset = space.left - surface.left, limit = space.right - surface.left;
  const ceiling = space.top - surface.top, floor = space.bottom - surface.top;
  const start = Date.parse(current.opensAt), end = Date.parse(current.expiresAt);

  function mark(tag: "line" | "circle" | "rect" | "text" | "path", attrs: Record<string, string | number>, style: string, text?: string) {
    const element = document.createElementNS("http://www.w3.org/2000/svg", tag);
    for (const [key, value] of Object.entries(attrs)) element.setAttribute(key, String(value));
    element.setAttribute("class", style);
    if (text) element.textContent = text;
    marks.append(element);
    return element;
  }

  // Only pixel ratios use Number. Tick labels keep the full USD precision.
  const base = scaled(anchor);
  let span = 10n ** BigInt(Math.max(0, decimals - 2));
  for (const sample of samples) {
    const delta = scaled(sample.price) - base;
    const distance = delta < 0n ? -delta : delta;
    if (distance > span) span = distance;
  }
  const step = 10n ** BigInt(Math.max(0, String(span).length - 2));
  span = (span + step - 1n) / step * step;
  const ticks = [base + span, base, base - span].map(level =>
    mark("text", {}, "scale", usd({ display: signedRawToDisplay(String(level), decimals) })) as SVGTextElement);
  const left = inset + Math.ceil(Math.max(...ticks.map(t => t.getComputedTextLength()))) + 16;
  const right = limit - 14;
  const height = floor - ceiling;
  const badge = height >= 190 && right - left >= 122;
  const axis = height >= 128 && right - left >= 136;
  const top = ceiling + (badge ? 38 : 12), bottom = floor - (axis ? 32 : 12), mid = (top + bottom) / 2;
  if (right - left < 24 || bottom - top < 14) {
    marks.replaceChildren();
    pulse.replaceChildren();
    show("empty", "Enlarge chart · Samples in Details");
    return;
  }
  const x = (ms: number) => left + (right - left) * (ms - start) / (end - start);
  const y = (p: Price) => mid - Number(scaled(p) - base) / Number(span) * (bottom - top) / 2;
  if (reference) {
    mark("rect", { width: surface.width, height: mid }, "above");
    mark("rect", { y: mid, width: surface.width, height: surface.height - mid }, "below");
    if (mid - top >= 32) mark("text", { x: left - 14, y: mid - 11 }, "refLabel", "REF");
  }
  [top, mid, bottom].forEach((level, i) => {
    const label = ticks[i]!;
    if (i === 1 && mid - top < 14) label.remove();
    else {
      label.setAttribute("x", String(left - 14));
      label.setAttribute("y", String(level + 4));
    }
    mark("line", { x1: left, x2: right, y1: level, y2: level }, reference && i === 1 ? "guide" : "grid");
  });
  const divisions = right - left >= 480 ? 12 : 4;
  for (let i = 0; i <= divisions; i++) {
    const ms = start + (end - start) * i / divisions;
    const pos = x(ms);
    if (i < divisions) mark("line", { x1: pos, x2: pos, y1: 0, y2: surface.height }, "grid");
    if (axis && (i === 0 || i === divisions || (right - left >= 200 && i === divisions / 2) ||
        (right - left >= 400 && i % (divisions / 4) === 0))) {
      mark("text", { x: pos, y: floor - 5, "text-anchor": i === 0 ? "start" : i === divisions ? "end" : "middle" },
        "axis", utc(new Date(ms).toISOString()));
    }
  }
  mark("line", { x1: right, x2: right, y1: badge ? ceiling + 21 : top - 9, y2: bottom + 9 }, "expiryLine");
  if (badge) {
    mark("rect", { x: right - 106, y: ceiling, width: 116, height: 22, rx: 6 }, "badge");
    mark("text", { x: right - 48, y: ceiling + 15 }, "expiryLabel", utc(current.expiresAt) + " UTC");
  }
  byId("water").setAttribute("y1", String(top));
  byId("water").setAttribute("y2", String(bottom));
  // One continuous stroke and wash per uninterrupted run, beneath all points.
  const points = samples.map(sample => ({ sample, px: x(sample.time), py: y(sample.price) }));
  let first = 0, path = "";
  points.forEach(({ sample, px, py }, i) => {
    if (sample.gap) first = i;
    if (first === i) path = `M${px},${py}`;
    else path += ` L${px},${py}`;
    if (i > first && (i === points.length - 1 || points[i + 1]!.sample.gap)) {
      mark("path", { d: `${path} V${bottom} H${points[first]!.px} Z` }, "wash");
      mark("path", { d: path }, "trace");
    }
  });
  for (const { sample, px, py } of points) {
    if (sample === latest) {
      mark("circle", { cx: px, cy: py, r: 10 }, matches ? "halo" : "retained");
      // The pulse lives outside the redrawn marks. A resize moves it without
      // restarting it. Only a new sample surviving the request-age check starts it.
      const radius = movement ? Math.min(28, px-left+12, limit-px-2, py-ceiling-(badge ? 24 : 0), floor-py-(axis ? 18 : 0)) : 12;
      pulse.setAttribute("transform", `translate(${px} ${py}) scale(${Math.max(1,radius/12)})`);
      if (added && canPulse()) {
        const ring = document.createElementNS("http://www.w3.org/2000/svg", "circle");
        ring.setAttribute("r", "6");
        ring.setAttribute("class", movement + (crossing ? " crossing" : ""));
        pulse.replaceChildren(ring);
      }
    }
    mark("circle", { cx: px, cy: py, r: sample === latest ? 5 : 2.5 }, "point");
    if (sample === latest && movement) {
      mark("path", { d:"M-4 -2 L0 2 L4 -2", transform:`translate(${px} ${py}) scale(1 ${rising ? -1 : 1})` }, "chevron "+movement);
    }
  }
}

function timing(data: PredictObservation) {
  // The closing ledger stamp already includes the observation interval.
  // Only the elapsed time since receipt advances the displayed estimate.
  const localNow = performance.now();
  const observed = Date.parse(data.observation!.observedAt);
  const sinceReceipt = localNow - received;
  const { pricingCutoff, pricingDelayMs, status } = data.entry;
  const expiry = data.current?.expiresAt;
  const untilExpiry = expiry ? Date.parse(expiry) - observed : Infinity;
  const untilCutoff = pricingCutoff ? Date.parse(pricingCutoff) - observed : Infinity;
  // Delivery alone cannot be measured. Use the entire request as a
  // conservative allowance only for withdrawing confirmation.
  const untilStale = Math.min(PREDICT_POLL_MS * 2, untilExpiry,
    status !== "closed" && pricingDelayMs != null ? untilCutoff - Number(pricingDelayMs) : Infinity)
    - (localNow - requestStarted);
  return {untilStale,untilCutoff,untilExpiry,sinceReceipt,status};
}

function countdown() {
  window.clearTimeout(countdownTimer);
  if (!last || document.hidden) return;
  const {untilStale,untilCutoff,untilExpiry,sinceReceipt,status} = timing(last);
  if (untilStale <= 0) stale = true;
  const remaining = (ms: number) =>
    stale || !Number.isFinite(ms) ? "" : "≈ " + Math.ceil((ms - sinceReceipt) / 1000) + "s";
  show("untilCutoff", status === "closed" && !stale ? "Closed" : remaining(untilCutoff));
  show("untilExpiry", remaining(untilExpiry));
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

function opportunity() {
  if (last?.entry.status === "within_window" && !stale && !paused && !failure &&
      !document.hidden && timing(last).untilStale > 0) return last.current;
}

function selectable() {
  const round = opportunity(), amount = budget();
  if (!amount || requestedBudget !== amount || !last?.comparison || !round?.referencePriceUsd) return;
  return { marketId: round.marketId, expiresAt: round.expiresAt, referenceRaw: round.referencePriceUsd.raw,
    budgetUsdc: last.comparison.budgetUsdc.display };
}
for (const side of directions) byId("select-" + side).addEventListener("click", () => {
  const choice = selectable();
  if (!choice) return;
  const selection = { ...choice, side: side.toUpperCase() };
  show("selection", "Copy these fixed terms to chat for review. This selection stays on this round. " +
    JSON.stringify(selection));
  byId("show-selection").hidden = false;
  if (!games.select(selection)) fixed.showModal();
});

function comparison() {
  const amount = budget();
  const results = amount && requestedBudget === amount ? last?.comparison : null;
  const estimated = results && directions.some(side => results[side].status === "estimated");
  const invalid = input.value && !amount;
  input.setAttribute("aria-invalid", String(!!invalid));
  show("validation", invalid ? "Use a positive USDC amount up to 18446744073709.551615 with at most six decimal places." : "");
  const hint = invalid ? "Invalid budget · See Details" :
    !amount ? "Estimates only. No orders." : results ?
      !estimated ? "No estimate at last read · No orders" :
      (stale ? "Stale estimates" : "Estimates") + " incl. fees · Gas extra · No orders. Gross if filled and won." :
    failure ? "Retry to compare" : paused ? "Resume to compare" : "Waiting for the next observation…";
  show("hint", hint);
  byId("hint").className = invalid || results && (!estimated || stale) ? "attention" : "";
  show("comparisonStatus", results ? hint + " · " + results.budgetUsdc.display + " USDC" : hint);
  input.className = input.value.length > 12 ? "long" : input.value.length > 7 ? "wide" : "";
  for (const side of directions) {
    (byId("select-" + side) as HTMLButtonElement).disabled = !selectable();
    const box = byId(side), estimate = results?.[side];
    box.replaceChildren();
    const detail = side + "-details";
    if (estimate?.status === "unavailable") {
      box.textContent = "Unavailable";
      show(detail, side.toUpperCase() + " · " + estimate.reason);
      continue;
    }
    show(detail, estimate ? side.toUpperCase() + " · Premium " + estimate.premiumUsdc.display +
      " · Trading fee " + estimate.tradingFeeUsdc.display + " · Subsidy " + estimate.subsidyUsdc.display : "");
    if (!estimate) continue;
    for (const [label, value] of [["Cost", estimate.estimatedCostUsdc], ["Gross", estimate.winningPayoutUsdc]] as const) {
      const row = document.createElement("div");
      row.textContent = label;
      const figure = document.createElement("b");
      figure.textContent = value.display;
      if (figure.textContent.length > 12) figure.className = "long";
      row.append(figure);
      box.append(row);
    }
  }
}

function render(data: PredictObservation) {
  const { entry, current, previous, spot, observation, source } = data;
  const price = usd(spot?.priceUsd), reference = usd(current?.referencePriceUsd);
  show("spot", price);
  show("reference", reference);
  byId("spot").className = price.length > 11 ? "long" : "";
  byId("reference").className = reference.length > 11 ? "long" : "";
  const difference = spot?.differenceFromReferenceUsd;
  show("difference", difference ? usd(difference, true) + " vs ref" : "");
  const freshness = spot ? spot.freshness + " at read" : "unavailable";
  show("freshness", "· " + freshness);
  show("spotTime", spot ? "Pyth spot · " + utc(spot.sourceTime) + " · " + freshness : "Spot unavailable");

  show("cutoff", utc(entry.pricingCutoff));
  show("preview", utc(entry.previewPricingTime));
  show("expiry", utc(current?.expiresAt));
  show("notes", data.notices.join(" "));
  show("terms", "Minimum premium " + entry.minimumPremiumUsdc.display + " USDC · Order fee " +
    (entry.orderFeeUsdc ? entry.orderFeeUsdc.display + " USDC" : "unavailable"));
  show("observed", "Observed " + observation!.observedAt.replace("T", " ").replace("Z", ""));
  // Only a newly confirmed outcome after an earlier observation gets emphasis.
  const confirmed = !!(previous?.outcome && priorRound &&
    (previous.marketId !== priorRound.marketId || !priorRound.outcome));
  if (previous) {
    priorRound = previous;
    priorObserved = observation!.observedAt;
  }
  const earlier = !previous && !!priorRound;
  const result = priorRound?.outcome ?? (priorRound?.settlement === "pending" ? "Pending" : "Unavailable");
  show("previousTitle", earlier ? "Earlier · stale" : "Previous");
  show("result", result);
  byId("result").className = priorRound?.outcome?.toLowerCase() ?? "";
  const expiry = utc(priorRound?.expiresAt), ref = usd(priorRound?.referencePriceUsd), settlement = usd(priorRound?.settlementPriceUsd);
  show("priorLabel", earlier ? "Earlier · stale as of " + utc(priorObserved) : "Previous round");
  show("priorDetails", result + " · Expiry " + expiry + " · Reference " + ref + " · Settlement " + settlement);
  const added = collect(data);
  show("source", [
    "Separate public reads · checkpoints " + observation!.startCheckpoint + " to " + observation!.endCheckpoint,
    "Started " + observation!.startedAt, "Market " + (current?.marketId ?? "unavailable"),
    ...(current ? ["Round " + current.opensAt + " – " + current.expiresAt] : []),
    "Queue " + (entry.queueId ?? "unavailable"), "Displayed prior market " + (priorRound?.marketId ?? "unavailable"),
    "BTC/USD · Pyth " + source.pythFeed, "USDC " + source.quoteCoinType,
    source.estimateMethod, ...(current ? samples.map(s => utc(new Date(s.time).toISOString()) + "  " + usd(s.price)) : [])
  ].join("\n"));
  return { added, confirmed };
}

function updateStatus() {
  if (!canPulse()) stopMotion();
  games.checkDraft();
  if (stale && baseline) draw();
  plot.setAttribute("data-stale", String(stale));
  byId("updates").className = failure || stale || paused ? "attention" : "";
  if (last) {
    show("phase", (stale ? "At last read · " : "") + statusLabels[last.entry.status]);
    byId("phase").className = stale || last.entry.status !== "within_window" ? "attention" : "";
    byId("freshness").className = stale || last.spot?.freshness !== "fresh" ? "attention" : "";
  } else {
    show("phase", failure ? "Market unavailable" : paused ? "Not read" : "Reading market…");
    show("empty", failure ? "Read failed · See Details" : paused ? "Updates paused" : "Waiting for market data");
  }
  const state = failure ? "Update failed" : paused ? "Paused" : stale && last ? "Waiting" : !last ? "Reading mainnet…" : "Auto-refresh";
  show("updates", last && stale ? "Stale · " + state : state);
  const notices = (last?.notices.length ?? 0) + Number(!!failure);
  show("noticeCount", notices ? " (" + notices + ")" : "");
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
  let changes: ReturnType<typeof render> | undefined;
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
    changes = render(data);
  } catch {
    if (!signal.aborted) failure = "Could not read the market. Check the local server and retry.";
  } finally {
    controller = undefined;
    if (failure) stale = gap = true;
    schedule();
    if (changes) {
      byId("result").setAttribute("data-confirmed", String(changes.confirmed && canPulse()));
      draw(changes.added);
    }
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
const resize = new ResizeObserver(() => draw());
resize.observe(plot);
resize.observe(field);
resize.observe(byId("round"));
schedule();

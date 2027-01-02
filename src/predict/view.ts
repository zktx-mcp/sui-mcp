import "./view.css";
import { rushDefs, rushMotion } from "./rush.js";
import { mountSimulation, spectatorPanel, spectatorPlot, tableAmount } from "./simulation.js";
import { simulationId, simulationPage } from "../core/read/predictSimulationView.js";
import { SpotChart, type Price } from "./spot.js";
import { differenceUsd, scaledPrice } from "../core/read/predictSpot.js";
import { mountGames, recordedPosition } from "./games.js";
import { signedRawToDisplay } from "../../review-app/src/format.js";
import {
  PREDICT_PAGE, PREDICT_API, PREDICT_BUDGET_SYNTAX, PREDICT_HEADER, PREDICT_POLL_MS,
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

const gameId = simulationId(window.location?.pathname ?? "", simulationPage);
const rush = gameId ? rushMotion() : undefined;
if (gameId) byId("app").className = "spectating";
const phaseControl = `<button type="button" id="phase" popovertarget="notes" aria-describedby="notes" aria-live="polite" disabled>Reading market…</button>
      <p id="notes" popover></p>`;
byId("app").innerHTML = `
<svg id="plot" role="img" aria-label="Observed BTC spot prices across rounds, USD and UTC">
  <defs>
    ${rush ? rushDefs() : ""}
    <linearGradient id="water" gradientUnits="userSpaceOnUse" x2="0">
      <stop stop-color="#26afff" stop-opacity=".45" />
      <stop offset=".6" stop-color="#169eff" stop-opacity=".16" />
      <stop offset="1" stop-color="#40caff" stop-opacity="0" />
    </linearGradient>
    <clipPath id="reveal"><rect id="extent"/></clipPath>
    <clipPath id="window"><rect id="bounds"/></clipPath>
  </defs>
  <g id="scale"></g>
  <g clip-path="url(#window)"><g id="timeline"><g id="marks"></g><g id="pulse"></g></g></g>
</svg>
<div class="chart">
<header id="round">
  <div class="toolbar">
    <h1><span class="coin" aria-hidden="true">₿</span> BTC/USD <small>1 min</small></h1>
    ${gameId ? '<strong class="simulation-label">SIMULATION</strong>' : ""}
    <button class="previous" type="button" popovertarget="prior" aria-describedby="prior" aria-live="polite">
      <span id="previousTitle">Previous</span> <b id="result">—</b>
    </button>
    <p id="prior" popover>Waiting for the previous round.</p>
    <span id="updates" role="status">Reading mainnet…</span>
    <div class="actions">
      <button id="toggle" type="button">Pause</button>
      ${gameId ? `<a href="${PREDICT_PAGE}">Public view</a>` : `<button id="show-games" type="button" aria-haspopup="dialog">Show my games</button>
      <button id="show-selection" type="button" aria-haspopup="dialog" aria-label="Fixed terms" hidden>Fixed<span class="extra"> terms</span></button>`}
      <button id="retryMarket" type="button" hidden>Retry market</button>
      <button id="retrySpot" type="button" hidden>Retry prices</button>
    </div>
  </div>
  ${gameId ? `<div class="table-market">
    <div class="table-price">
      <small>Vs reference</small><strong id="difference"></strong><b id="spot"></b>
      <span id="freshness"></span><span id="sample" role="status"></span>
    </div>
    <div class="table-time">${phaseControl}<strong id="remaining"></strong><small id="deadline"></small></div>
    <div class="table-stats"><small>Confirmed streak</small><b id="streak"></b><span id="virtual-fill"></span></div>
  </div>` : `<div class="market">
    <div class="spot">
      <small>Pyth<span class="extra"> spot</span> <span id="freshness"></span></small>
      <strong id="spot">—</strong>
      <div class="spot-status"><b id="difference"></b><span id="sample" role="status"></span></div>
    </div>
    <div class="reference">
      <div class="quote"><small>Ref<span class="extra">erence · USD</span></small><strong id="reference">—</strong></div>
      ${phaseControl}
    </div>
    <div class="times">
      <div><small>Cutoff</small><b id="untilCutoff"></b></div>
      <div><small>Expiry</small><b id="untilExpiry"></b></div>
    </div>
  </div>`}
</header>
<div class="plot-area">
  <p id="position" role="status"></p>
  <div id="field"><span id="empty">Waiting for market data</span>${gameId ? spectatorPlot : ""}</div>
</div>
</div>
${gameId ? spectatorPanel : `<section class="compare" aria-label="Compare outcomes">
  <div class="budget">
    <label for="amount">Budget <span>USDC</span></label>
    <input id="amount" inputmode="decimal" autocomplete="off" placeholder="Amount" aria-describedby="hint terms" />
    <button type="button" id="five" aria-label="Compare 5 USDC">5</button>
    <button type="button" id="ten" aria-label="Compare 10 USDC">10</button>
  </div>
  <div class="sides">${directions.map(side => `<section class="${side}">
    <button type="button" id="select-${side}" aria-haspopup="dialog" aria-label="Select ${side.toUpperCase()} · settlement ${side === "up" ? "above" : "at or below"} reference"
      aria-describedby="${side}" disabled>
      <span class="arrow" aria-hidden="true">${side === "up" ? "↑" : "↓"}</span> ${side.toUpperCase()}
      <span aria-hidden="true">${side === "up" ? "&gt;" : "≤"} ref</span>
    </button>
    <div id="${side}"></div>
  </section>`).join("")}</div>
  <div class="guidance">
    <p id="terms"></p>
    <p id="hint" role="status">Estimates only. No orders.</p>
  </div>
</section>
${dialog("fixed", "Fixed terms", '<div class="content" id="selection" tabindex="0"></div>')}
${dialog("games", "My Predict games", "")}`}`;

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
const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
const spectator = gameId ? mountSimulation(gameId, show, () => draw(), reducedMotion) : undefined;
const fixed = spectator ? undefined : bindDialog("fixed", "show-selection");
if (fixed) byId("show-selection").addEventListener("click", () => fixed.showModal());
const games = spectator ? undefined : mountGames(byId("show-games"), bindDialog("games", "show-games"), {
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
function stopMotion() {
  rush?.reset();
  pulse.replaceChildren();
  byId("result").setAttribute("data-confirmed", "false");
}
const chart = new SpotChart((added,reset) => {
  if (reset) { baseline = undefined; stopMotion(); }
  draw(added && !reset);
}, spectator ? sourceTime => {
  // A point exactly on the boundary belongs in the comparison. A later
  // point can advance the clock but must not replace the expiring quote.
  if (last?.current && sourceTime > Date.parse(last.current.expiresAt)) crossExpiry(sourceTime);
} : undefined);
reducedMotion.addEventListener("change", () => { stopMotion(); draw(); });
let animation = 0;
let away = false;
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

function canPulse() {
  return !stale && !paused && last?.entry.status !== "paused" && !document.hidden && !reducedMotion.matches;
}

// A private read may discover a fill between price samples. Start there,
// so a refresh or a resize cannot attribute earlier movement to that fill.
let baseline: {key: string; time: number} | undefined;
function position(current:PredictObservation["current"], matches:boolean, scaled:(price:Price)=>bigint,
  difference:Price|null, prices:string) {
  const samples = chart.samples;
  const saved = spectator ? spectator.render(current,prices) : recordedPosition(games?.current,current);
  const latest = samples.at(-1), prior = samples.at(-2);
  const ready = chart.live && matches && !stale && !paused && !document.hidden && !failure && !away;
  const priorPrice = prior && latest && !latest.gap ? scaled(prior.price) : undefined;
  const change = priorPrice !== undefined && latest ? scaled(latest.price)-priorPrice : 0n;
  const crossed = !!(difference && priorPrice !== undefined &&
    (priorPrice-scaled(current!.referencePriceUsd!))*BigInt(difference.raw) < 0n);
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
      crossing = crossed;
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
  return {movement,crossing,rising,change,crossed};
}

// Preserve display progress across ticks and layout changes. These values
// never enter the price, market or saved-position decisions.
const pastMs = 84_000;
const cent = 10n ** 16n;
let axis: {center:bigint; span:bigint; time:number; stamp:number}|undefined;
let reveal: {from:number; to:number; began:number; cursor:number}|undefined;
function recovery() {
  const retrySpot = !paused && chart.failed;
  return {
    toggle: paused ? "Resume" : failure && retrySpot ? "Retry" : "Pause",
    retryMarket: !paused && !!failure && !retrySpot,
    retrySpot
  };
}

let expiryTimer: number | undefined;
function crossExpiry(now: number) {
  if (!spectator || paused || away || document.hidden) return;
  spectator.crossExpiry(now, (start,end) => chart.expiryPrice(start,end,now));
}

function draw(added = false) {
  if (animation) window.cancelAnimationFrame(animation);
  animation = 0;
  const samples = chart.samples, latest = samples.at(-1);
  const now = chart.now();
  crossExpiry(now);
  const current = last?.current && now < Date.parse(last.current.expiresAt) ? last.current : null;
  if (spectator) {
    window.clearTimeout(expiryTimer);
    if (current && !paused && !away && !document.hidden)
      expiryTimer = window.setTimeout(() => draw(), Math.ceil(Date.parse(current.expiresAt) - now));
  }
  const spot = last?.spot;
  const live = chart.live && latest;
  const retainedEvent = !live && latest?.event && (!spot || latest.time >= Date.parse(spot.sourceTime));
  const eventQuote = live || (retainedEvent ? latest : undefined);
  const fresh = live ? chart.freshness() : spot?.freshness;
  const matches = !!latest && fresh === "fresh" && (!!live || !retainedEvent && chart.snapshotCurrent && !stale && !!spot &&
    latest.time === Date.parse(spot.sourceTime) && latest.price.display === spot.priceUsd.display);
  const reference = current?.referencePriceUsd;
  const difference = matches && current && reference && latest && latest.time >= Date.parse(current.opensAt) &&
    !stale ? differenceUsd(latest.price,reference) : null;
  const priceText = (value?: Price | null, signed = false) => spectator && value ?
    tableAmount(value.raw,value.decimals,signed,"$") : usd(value,signed);
  const referenceText = priceText(reference);
  show("reference",referenceText);
  byId("reference").className = referenceText.length > 11 ? "long" : "";
  const quote = eventQuote?.price ?? spot?.priceUsd;
  const price = priceText(quote);
  show("spot",price);
  byId("spot").className = price.length > 11 ? "long" : "";
  show("difference", difference ? priceText(difference,true)+(spectator ? "" : " vs ref") : spectator ? "—" : "");
  if (spectator) {
    byId("difference").className = !difference || !BigInt(difference.raw) ? "" : BigInt(difference.raw) > 0n ? "Won" : "Lost";
    byId("reference").hidden = !reference;
    plot.setAttribute("data-round",String(!!reference));
  }
  const status = live ? fresh === "fresh" ? "Live" : "Last · "+fresh :
    retainedEvent ? "Last · interrupted" : spot ? "Snapshot · "+fresh+" at read" : "Unavailable";
  show("freshness",status);
  byId("freshness").className = matches ? "" : "attention";
  const actions = recovery();
  show("toggle",actions.toggle);
  byId("retrySpot").hidden = !actions.retrySpot;
  byId("retryMarket").hidden = !actions.retryMarket;
  const scale = byId("scale");
  scale.replaceChildren();
  marks.replaceChildren();
  plot.setAttribute("data-stale",String(!matches));
  if (!matches) pulse.replaceChildren();
  const anchor = reference ?? latest?.price;
  const decimals = 18;
  const scaled = (p:Price) => scaledPrice(p,decimals);
  const {movement,crossing,rising,change,crossed} = position(current,matches,scaled,difference,
    spectator ? ["BTC/USD · "+status, "Spot "+usd(quote)+" · Reference "+usd(reference)+" · Difference "+usd(difference,true),
      current && "Expiry "+current.expiresAt, current && last?.entry.pricingCutoff && "Pricing cutoff "+last.entry.pricingCutoff,
      "Countdown estimates can lag. Market status does not guarantee entry."].filter(Boolean).join("\n") : "");
  const retained = !matches && latest;
  show("sample",retained ? "Last point "+utc(new Date(retained.time).toISOString())+" UTC" :
    anchor && !latest ? "Waiting for fresh spot" : live && chart.partial ? "Partial history" : "");
  show("empty",anchor ? "" : "Waiting for a fresh spot sample");
  const rushing = rush && live && difference && current && canPulse() && !away && !failure;
  if (!rushing) rush?.reset();
  if (!anchor) return;

  // The grid and tint span the viewport. The data, labels and markers use
  // the actual space between the floating controls, including any wrapping.
  const surface = plot.getBoundingClientRect(), space = field.getBoundingClientRect();
  const inset = space.left - surface.left, limit = space.right - surface.left;
  const ceiling = space.top - surface.top, floor = space.bottom - surface.top;
  const start = current ? Date.parse(current.opensAt) : now;
  const end = current ? Date.parse(current.expiresAt) : now;

  function mark(tag: "use" | "line" | "circle" | "rect" | "text" | "path", attrs: Record<string, string | number>, style: string, text?: string) {
    const element = document.createElementNS("http://www.w3.org/2000/svg", tag);
    for (const [key, value] of Object.entries(attrs)) element.setAttribute(key, String(value));
    element.setAttribute("class", style);
    if (text) element.textContent = text;
    (style === "scale" ? scale : marks).append(element);
    return element;
  }

  // Use outward-rounded cents for the display scale only. Keep a stable
  // gutter even when the reference disappears or its precision changes.
  const ticks = [0,1,2].map(() => mark("text",{},"scale","$888,888.88") as SVGTextElement);
  const left = spectator ? inset : inset + Math.ceil(ticks[0]!.getComputedTextLength()) + 16;
  const right = spectator ? limit : limit - 14;
  const height = floor - ceiling;
  const badge = spectator ? height >= 104 : height >= 190 && right - left >= 300;
  const axisLabels = height >= 128 && right - left >= 136;
  const reserve = badge ? 32 : 10;
  const top = ceiling + (spectator ? reserve : badge ? 38 : 12);
  const bottom = floor - (spectator ? reserve : axisLabels ? 32 : 12), mid = (top + bottom) / 2;
  if (right - left < 24 || bottom - top < 14) {
    marks.replaceChildren();
    scale.replaceChildren();
    pulse.replaceChildren();
    rush?.reset();
    show("empty", "Enlarge chart");
    return;
  }
  const animate = !paused && !document.hidden && !away && !reducedMotion.matches;
  const began = performance.now();
  const width = right-left, speed = width*.54/pastMs;
  const x = (ms:number) => left+width*.54+(ms-now)*speed;
  const bounds = byId("bounds");
  for (const [key,value] of Object.entries({x:left,y:ceiling,width:spectator ? width : width+12,height}))
    bounds.setAttribute(key,String(value));
  const extent = byId("extent");
  extent.setAttribute("x",String(left));


  // Include one observation before the viewport to preserve the entering
  // curve. Older offscreen extrema must not flatten the current minute.
  const offset = samples.findIndex(p => p.time >= now-pastMs);
  const visible = samples.slice(offset < 0 ? -1 : Math.max(0,offset-(samples[offset]?.gap ? 0 : 1)));
  const points = visible.map(sample => ({sample,px:x(sample.time),value:scaled(sample.price)}));
  let low = scaled(anchor), high = low;
  for (const {value} of points) {
    if (value < low) low = value;
    if (value > high) high = value;
  }
  const center = spectator && reference ? scaled(reference) : ((reference ? 2n*scaled(reference) : high+low)+cent)/(2n*cent)*cent;
  const distance = high-center > center-low ? high-center : center-low;
  const span = distance ? ((distance+cent-1n)/cent)*cent : cent;
  const half = (bottom-top)/2;
  const y = (value:bigint) => mid-Number(value-center)/Number(span)*half;
  const priorAxis = animate ? axis : undefined;
  const previousTime = priorAxis ? priorAxis.time+began-priorAxis.stamp : now;
  const drift = now-previousTime;
  const lag = drift > 0 && drift < 1000 ? drift : 0;
  const above = reference && mark("rect",{x:x(start),width:x(end)-x(start)},"above");
  const below = reference && mark("rect",{x:x(start),width:x(end)-x(start)},"below");
  [top,mid,bottom].forEach((level,i) => {
    const label = ticks[i]!;
    if (i === 1 && (mid-top < 14 || spectator && height < 82)) label.remove();
    label.setAttribute("x",String(spectator ? left+5 : left-14));
    label.setAttribute("y",String(level+4));
    mark("line",{x1:left,x2:right+width,y1:level,y2:level},"grid");
  });
  const guide = reference && mark("line",{x1:x(start),x2:x(end)},"guide");
  const spacing = width >= 800 ? 15000 : width >= 420 ? 30000 : 60000;
  for (let ms = Math.ceil((now-pastMs)/spacing)*spacing; ms < now+pastMs; ms += spacing) {
    const pos = x(ms);
    mark("line",{x1:pos,x2:pos,y1:top,y2:bottom},"grid");
    if (axisLabels && pos > left+32 && pos < right-32)
      mark("text",{x:pos,y:floor-5,"text-anchor":"middle"},"axis",utc(new Date(ms).toISOString()));
  }
  if (current) {
    const cutoff = last?.entry.pricingCutoff;
    const vertical = (ms:number,style:string) => mark("line",{
      x1:x(ms),x2:x(ms),y1:top-9,y2:bottom+9},style);
    vertical(start,"opening");
    if (cutoff) vertical(Date.parse(cutoff),"cutoffLine");
    vertical(end,"expiryLine");
    if (badge) {
      mark("text",{x:x(end),y:ceiling+13},"expiryLabel","Expiry "+utc(current.expiresAt));
      if (cutoff) mark("text",{x:x(Date.parse(cutoff)),y:ceiling+26},"cutoffLabel","Cutoff");
    }
  }
  byId("water").setAttribute("y1", String(top));
  byId("water").setAttribute("y2", String(bottom));

  // Each cubic is linear in time and monotone in price. Horizontal
  // tangents meet at the actual sample without introducing an extremum.
  const recentStart = rushing ? latest.time-9000 : Infinity;
  let first = 0, path = "", trace = "", wash = "", isolated = "", recent = "";
  points.forEach(({sample,px,value},i) => {
    if (sample.gap) first = i;
    const py = y(value);
    if (first === i) {
      path = `M${px},${py}`;
      recent = "";
    } else {
      const prev = points[i-1]!, third = (px-prev.px)/3, prevY = y(prev.value);
      const cubic = ` C${prev.px+third},${prevY} ${px-third},${py} ${px},${py}`;
      path += cubic;
      // Keep the whole entering cubic so clipping preserves its tangents.
      if (sample.time > recentStart) {
        if (!recent) recent = `M${prev.px},${prevY}`;
        recent += cubic;
      }
    }
    if (i < points.length-1 && !points[i+1]!.sample.gap) return;
    if (i > first) {
      trace += path;
      wash += path+` V${bottom} H${points[first]!.px} Z`;
    } else if (sample !== latest) isolated += path+"h0";
  });
  const advanceRush = rushing ? rush.draw(mark,{
    key:current.marketId+"/"+current.expiresAt+"/"+reference!.raw, latest:latest.time, gap:latest.gap,
    prior:added ? samples.at(-2)?.time : undefined, change:Number(change)/10**decimals, crossing:crossed,
    stamp:began, closed:last!.entry.status === "closed", recentStart,left,width,top,bottom,x
  }) : undefined;
  const paths:SVGElement[] = [];
  if (trace) {
    paths.push(mark("path",{d:wash},"wash"),mark("path",{d:trace},"trace"));
    if (advanceRush && recent) paths.push(mark("path",{d:recent},"recent"));
    for (const node of paths) node.setAttribute("clip-path","url(#reveal)");
  }
  if (isolated) paths.push(mark("path",{d:isolated,"clip-path":"url(#reveal)"},"isolated"));
  if (current) mark("rect",{x:left,y:top,width:Math.max(0,x(start)-left),height:bottom-top},"past");
  const tip = points.at(-1);
  const moving:SVGElement[] = [];
  let arrow:SVGElement|undefined;
  if (tip) {
    moving.push(mark("circle",{r:10},matches ? "halo" : "retained"),mark("circle",{r:5},"point"));
    if (movement) arrow = mark("path",{d:"M-4 -2 L0 2 L4 -2"},"chevron "+movement);
    if (added && canPulse()) {
      const ring = document.createElementNS("http://www.w3.org/2000/svg","circle");
      ring.setAttribute("r","6");
      ring.setAttribute("class",movement+(crossing ? " crossing" : ""));
      pulse.replaceChildren(ring);
    }
  }
  if (!animate || !matches || !live || !tip || tip.sample.gap) reveal = undefined;
  else if (reveal?.to !== tip.sample.time) {
    const from = added ? reveal?.cursor ?? points.at(-2)?.sample.time ?? tip.sample.time : tip.sample.time;
    reveal = {from,to:tip.sample.time,began,cursor:from};
  }
  const timeline = byId("timeline");
  let segment = Math.max(0,points.length-2);
  while (segment > 0 && points[segment]!.sample.time > (reveal?.from ?? now) && !points[segment]!.sample.gap)
    segment--;
  const motion = reveal;
  let settled = false;
  function advance() {
    const stamp = performance.now(), elapsed = stamp-began;
    const time = now+elapsed-lag*Math.exp(-elapsed/500);
    timeline.setAttribute("transform",`translate(${(now-time)*speed} 0)`);
    if (animate && (elapsed >= 3000 || current && now+elapsed >= end)) { draw(); return; }
    if (animate) animation = window.requestAnimationFrame(advance);
    if (settled && axis) {
      advanceRush?.(stamp);
      axis.time = time;
      axis.stamp = stamp;
      return;
    }
    // Reveal the same curve used for the stroke and fill. Retarget from
    // the displayed time on a burst instead of queuing animations.
    let px = tip?.px ?? left, py = tip ? y(tip.value) : mid;
    if (motion && tip && motion.cursor < motion.to) {
      const progress = Math.min(1,(stamp-motion.began)/150);
      motion.cursor = motion.from+(motion.to-motion.from)*progress;
      while (segment+1 < points.length && points[segment+1]!.sample.time <= motion.cursor) segment++;
      const a = points[segment]!, b = points[segment+1];
      if (b && !b.sample.gap) {
        const t = Math.max(0,(motion.cursor-a.sample.time)/(b.sample.time-a.sample.time));
        px = a.px+(b.px-a.px)*t;
        py = y(a.value)+(y(b.value)-y(a.value))*t*t*(3-2*t);
      }
    }
    extent.setAttribute("width",String(Math.max(0,px-left)));
    // Transform the sampled geometry once per frame. Price labels track
    // the same interpolated range. Expand as needed to keep the tip visible.
    const weight = priorAxis && elapsed < 1200 ? BigInt(Math.round(10000*Math.exp(-elapsed/250))) : 0n;
    const blend = (target:bigint,prior:bigint) => target+(prior-target)*weight/10000n;
    const c = spectator && reference ? center : blend(center,priorAxis?.center ?? center);
    let range = blend(span,priorAxis?.span ?? span);
    const revealed = tip && (!motion || motion.cursor === motion.to) ? tip.value : center+BigInt(Math.round((mid-py)/half*Number(span)));
    for (const level of reference ? [revealed,scaled(reference)] : [revealed]) {
      const delta = level > c ? level-c : c-level;
      if (delta > range) range = delta;
    }
    axis = {center:c,span:range,time,stamp};
    const ratio = Number(span)/Number(range);
    const shift = mid*(1-ratio)+Number(c-center)/Number(range)*half;
    extent.setAttribute("y",String((top-shift)/ratio));
    extent.setAttribute("height",String((bottom-top)/ratio));
    for (const node of paths) node.setAttribute("transform",`matrix(1 0 0 ${ratio} 0 ${shift})`);
    [c+range,c,c-range].forEach((level,i) => {
      const label = ticks[i]!;
      const cents = (level+(level < 0n ? -cent : cent)/2n)/cent;
      const text = spectator ? tableAmount(String(level),decimals,false,"$") : usd({display:signedRawToDisplay(String(cents),2)});
      if (label.textContent !== text) label.textContent = text;
    });
    if (guide && reference && above && below) {
      const ref = y(scaled(reference))*ratio+shift;
      guide.setAttribute("y1",String(ref));
      guide.setAttribute("y2",String(ref));
      above.setAttribute("height",String(ref));
      below.setAttribute("y",String(ref));
      below.setAttribute("height",String(surface.height-ref));
    }
    if (tip) {
      py = py*ratio+shift;
      advanceRush?.(stamp,px,py);
      for (const node of moving) {
        node.setAttribute("cx",String(px));
        node.setAttribute("cy",String(py));
      }
      arrow?.setAttribute("transform",`translate(${px} ${py}) scale(1 ${rising ? -1 : 1})`);
      const radius = movement ? Math.min(28,px-left+12,limit-px-2,py-ceiling-(badge ? 24 : 0),floor-py-(axisLabels ? 18 : 0)) : 12;
      pulse.setAttribute("transform",`translate(${px} ${py}) scale(${Math.max(1,radius/12)})`);
    }
    settled = c === center && range === span && (!motion || motion.cursor === motion.to);
  }
  advance();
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
  if (spectator && (paused || !last || failure || stale)) {
    byId("phase").setAttribute("data-open","false");
    show("remaining","—");
    show("deadline","");
    show("phase",paused ? "View paused" : failure ? "Unavailable" : !last ? "Reading" : "Stale");
    return;
  }
  if (paused) { show("untilCutoff",""); show("untilExpiry",""); }
  if (!last || document.hidden || away || paused) return;
  const {untilStale,untilCutoff,untilExpiry,sinceReceipt,status} = timing(last);
  if (untilStale <= 0) stale = true;
  const remaining = (ms: number) =>
    stale || !Number.isFinite(ms) ? "" : "≈ " + Math.ceil((ms - sinceReceipt) / 1000) + "s";
  if (spectator) {
    const toCutoff = status === "within_window";
    const left = (toCutoff ? untilCutoff : untilExpiry) - sinceReceipt;
    const valid = !stale && Number.isFinite(left) && left > 0;
    const labels = {
      within_window: valid && left <= 5000 ? "Last bets" : "Bets open", closed:"No more bets",
      no_market:"No market", unavailable:"Unavailable", reference_pending:"No reference",
      paused:"Market paused", restricted:"Restricted"
    };
    show("phase",stale ? "Stale" : labels[status]);
    byId("phase").setAttribute("data-open",String(!stale && toCutoff && left > 5000));
    const seconds = Math.ceil(left/1000);
    const digits = (n:number) => String(n).padStart(2,"0");
    show("remaining",valid ? "≈ " + digits(Math.floor(seconds/60)) + ":" + digits(seconds%60) : "—");
    show("deadline",valid ? toCutoff ? "Until cutoff" : "Until expiry" : "");
  } else {
    show("untilCutoff", status === "closed" && !stale ? "Closed" : remaining(untilCutoff));
    show("untilExpiry", remaining(untilExpiry));
  }
  if (!stale) countdownTimer = window.setTimeout(() => {
    countdown();
    if (stale) {
      updateStatus();
      comparison();
    }
  }, Math.min(500, untilStale));
}

function budget() {
  return !spectator && input.value !== rejectedBudget && PREDICT_BUDGET_SYNTAX.test(input.value) ? input.value : "";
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
if (games && fixed) for (const side of directions) byId("select-" + side).addEventListener("click", () => {
  const choice = selectable();
  if (!choice) return;
  const selection = { ...choice, side: side.toUpperCase() };
  show("selection", "Copy these fixed terms to chat for review. This selection stays on this round. " +
    JSON.stringify(selection));
  byId("show-selection").hidden = false;
  if (!games.select(selection)) fixed.showModal();
});

function comparison() {
  if (spectator) return;
  const amount = budget();
  const results = amount && requestedBudget === amount ? last?.comparison : null;
  const estimated = results && directions.some(side => results[side].status === "estimated");
  const invalid = input.value && !amount;
  input.setAttribute("aria-invalid", String(!!invalid));
  const entry = last?.entry;
  show("terms",input.value && entry ? (stale ? "Last read · " : "") +
    "Min premium " + entry.minimumPremiumUsdc.display + " · Order fee " +
    (entry.orderFeeUsdc?.display ?? "unavailable") + " · USDC" : "");
  const sharedReason = entry?.status === "within_window" && results?.up.status === "unavailable" &&
    results.down.status === "unavailable" && results.up.reason === results.down.reason ? results.up.reason : "";
  const hint = invalid ? "Enter a positive USDC amount up to 18446744073709.551615 with at most 6 decimals." :
    !amount ? "Estimates only. No orders." : results ?
      !estimated ? sharedReason || "No estimate at last read · No orders" :
      (stale ? "Stale estimates" : "Estimates") + " incl. fees · Gas extra · No orders. Gross if filled and won." :
    failure ? "Retry to compare" : paused ? "Resume to compare" : "Waiting for the next observation…";
  show("hint", hint);
  byId("hint").className = invalid || results && (!estimated || stale) ? "attention" : "";
  input.className = input.value.length > 12 ? "long" : input.value.length > 7 ? "wide" : "";
  for (const side of directions) {
    (byId("select-" + side) as HTMLButtonElement).disabled = !selectable();
    const box = byId(side), estimate = results?.[side];
    box.replaceChildren();
    if (estimate?.status === "unavailable") {
      box.textContent = !sharedReason && entry?.status === "within_window" ? estimate.reason : "Unavailable";
      continue;
    }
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
  const { previous, observation } = data;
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
  show("prior", priorRound ? [
    earlier ? "Earlier · stale as of " + utc(priorObserved) + " UTC" : "Previous round",
    result, "Expiry " + priorRound.expiresAt.replace("T"," ").replace(".000Z"," UTC"),
    "Reference " + usd(priorRound.referencePriceUsd), "Settlement " + usd(priorRound.settlementPriceUsd)
  ].join(" · ") : "Previous round unavailable.");
  chart.snapshot(data);
  return { confirmed };
}

function updateStatus() {
  if (!canPulse()) stopMotion();
  games?.checkDraft();
  if (stale) draw();
  byId("updates").className = failure || stale || paused ? "attention" : "";
  if (last) {
    if (!spectator) show("phase", (stale ? "At last read · " : "") + statusLabels[last.entry.status]);
    byId("phase").className = stale || last.entry.status !== "within_window" ? "attention" : "";

  } else {
    if (!spectator) show("phase", failure ? "Market unavailable" : paused ? "Not read" : "Reading market…");
    if (!chart.samples.length) show("empty", failure ? "Market read failed" : paused ? "Updates paused" : "Waiting for market data");
  }
  show("updates",paused ? "Paused" : failure ? "Market failed" : last && stale ? "Market stale" :
    !last ? "Reading market…" : "Auto-refresh");
  const notes = [failure, last && (stale || last.notices.length) ? (stale ? "Stale market read" : "Market read") +
    " at " + utc(last.observation?.observedAt) + " UTC." : "",
    ...(last?.notices ?? [])].filter(Boolean).join(" ");
  const phase = byId("phase") as HTMLButtonElement;
  phase.disabled = !notes;
  if (!notes) byId("notes").hidePopover();
  show("notes",notes);
}

function schedule() {
  spectator?.update(!paused && !document.hidden && !away, last?.current?.expiresAt);
  window.clearTimeout(timer);
  countdown();
  updateStatus();
  comparison();
  if (!controller && !failure && !paused && !document.hidden && !away)
    timer = window.setTimeout(refresh, Math.max(0, next - performance.now()));
}

async function refresh() {
  if (away || paused || failure || document.hidden || controller) return;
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
      chart.miss();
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
      chart.miss();
      return;
    }
    requestStarted = started;
    received = performance.now();
    // Waiting for a shared observation already consumes part of the interval.
    if (amount) next = received + PREDICT_POLL_MS;
    stale = false;
    requestedBudget = amount;
    // A market read can advance the timeline across expiry before the
    // next animation frame, including when the next market is missing.
    crossExpiry(Math.max(chart.now(),Date.parse(stamp.observedAt)));
    last = data;
    changes = render(data);
  } catch {
    if (!signal.aborted) failure = "Could not read the market. Check the local server and retry.";
  } finally {
    controller = undefined;
    if (failure) { stale = true; chart.miss(); }
    schedule();
    if (changes) {
      byId("result").setAttribute("data-confirmed", String(changes.confirmed && canPulse()));
      draw();
    }
  }
}

if (!spectator) input.addEventListener("input", () => {
  requestedBudget = "";
  comparison();
});
byId("retrySpot").addEventListener("click",() => {
  if (away || document.hidden || !recovery().retrySpot) return;
  void chart.start();
  draw();
});
byId("retryMarket").addEventListener("click",() => {
  if (away || document.hidden || !recovery().retryMarket) return;
  failure = "";
  schedule();
});
byId("toggle").addEventListener("click", () => {
  const action = recovery().toggle;
  paused = action === "Pause";
  failure = "";
  stale = true; chart.miss();
  controller?.abort();
  if (paused) chart.stop(); else if (action === "Retry" || !chart.failed) void chart.start();
  schedule();
});
function visibility() {
  if (document.hidden || away) {
    stale = true;
    controller?.abort();
    chart.stop();
    stopMotion();
  } else if (!paused && !chart.failed) void chart.start();
  schedule();
}
document.addEventListener("visibilitychange",visibility);
window.addEventListener?.("pagehide",() => { away = true; visibility(); });
window.addEventListener?.("pageshow",() => { away = false; visibility(); });
if (!spectator) for (const id of ["five", "ten"]) byId(id).addEventListener("click", () => {
  input.value = byId(id).textContent!;
  input.dispatchEvent(new Event("input"));
});
const resize = new ResizeObserver(() => { draw(); spectator?.resize(); });
resize.observe(plot);
resize.observe(field);
resize.observe(byId("round"));
void chart.start();
schedule();

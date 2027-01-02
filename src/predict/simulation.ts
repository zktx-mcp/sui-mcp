import { signedRawToDisplay } from "../../review-app/src/format.js";
import { predictUsdcDecimals } from "../core/read/predictUnits.js";
import { PREDICT_HEADER, PREDICT_POLL_MS, type PredictObservation } from "../core/read/predictObservation.js";
import { predictOutcome, scaledPrice } from "../core/read/predictSpot.js";
import type { Price } from "./spot.js";
import { simulationApi, simulationExpiry, simulationFollow, followLimit, simulationView, type SimulationView } from "../core/read/predictSimulationView.js";

export const spectatorPlot = `
  <strong id="reference"></strong>
  <div id="chip" hidden aria-hidden="true"><b id="chip-side"></b><span id="chip-cost"></span><span class="chip-unit">USDC</span></div>
  <div id="celebration" aria-hidden="true" hidden><small id="estimated-round"></small>
    <b id="verdict"></b><span id="estimate-status"></span></div>`;

export const spectatorPanel = `
<div id="particles" aria-hidden="true"></div>
<section class="virtual" aria-label="Virtual game in USDC">
  <div class="virtual-title">
    <button type="button" popovertarget="virtual-details" aria-describedby="virtual-details">Virtual USDC ▾</button>
    <strong id="game-state" role="status">Reading game…</strong>
    <button type="button" id="retry-game" hidden>Retry game</button>
    <span id="risk"></span>
    <span id="pending"></span>
    <strong id="estimate" role="status"></strong>
    <span class="settlement" role="status"><strong id="settled"></strong> <time id="settled-at"></time> <span id="returns"></span></span>
  </div>
  <div id="confirmation" role="status"></div>
  <div id="virtual-facts" hidden aria-live="polite">
    <div><small>Available USDC</small><b id="available"></b></div>
    <div><small>Settled net USDC</small><b id="net"></b></div>
    <div><small>Record</small><b id="record"></b></div>
    <div class="win-rate"><svg viewBox="0 0 40 40" aria-hidden="true">
      <circle cx="20" cy="20" r="17"/><circle id="rate-fill" cx="20" cy="20" r="17" pathLength="10000"/>
    </svg><small>Win rate</small><b id="rate"></b></div>
  </div>
  <p id="virtual-details" popover tabindex="0"></p>
</section>`;

// Monetary rounding is confined to the spectator display. Keep the direction
// of a small difference even when both displayed BTC prices round alike.
export function tableAmount(raw: string, decimals: number, signed = false, symbol = "") {
  const value = BigInt(raw), base = 10n ** BigInt(decimals);
  const scaled = (value < 0n ? -value : value) * 100n;
  const sign = value < 0n ? "−" : signed && value > 0n ? "+" : "";
  if (scaled && scaled < base) return sign + "<" + symbol + "0.01";
  const cents = (scaled + base / 2n) / base;
  return (scaled % base ? "≈" : "") + sign + symbol + (cents / 100n).toLocaleString("en-US") +
    "." + String(cents % 100n).padStart(2,"0");
}
const cash = (raw: string, signed = false) => tableAmount(raw, predictUsdcDecimals, signed);
const amount = (raw: string) => signedRawToDisplay(raw, predictUsdcDecimals);
const expiry = (at: string) => at.slice(0,16).replace("T"," ") + " UTC";

export function mountSimulation(gameId: string, show: (id: string, text: string) => void, changed: () => void, motion: MediaQueryList) {
  const facts = document.getElementById("virtual-facts")!;
  const retry = document.getElementById("retry-game")!;
  let game: SimulationView | undefined;
  let reading: AbortController | undefined;
  let timer: number | undefined;
  let target: string | undefined;
  let failed = false;
  let visible = false;

  const node = (id: string) => document.getElementById(id)!;
  const chip = node("chip"), banner = node("celebration");
  type Path = (layout: ReturnType<typeof geometry>) => Keyframe[];
  const effects = new Map<Animation, { path: Path | undefined; verdict: boolean }>();
  type Fill = NonNullable<SimulationView["pending"]>;
  type Result = NonNullable<SimulationView["settled"]>;
  let watching: { fill: Fill; start: number; reference: Price } | undefined;
  const following = new Map<string, { side: Fill["side"]; win: boolean | undefined; label: string }>();
  const notices = new Map<string, { text: string; corrected: boolean }>();
  let seenFill = "", emphasis = "";
  let landing = "";

  function clearVerdict() {
    for (const [animation,effect] of effects) {
      if (!effect.verdict) continue;
      animation.cancel();
      effects.delete(animation);
    }
    emphasis = "";
    banner.hidden = true;
    show("verdict", "");
    show("estimate-status", "");
    show("estimated-round", "");
  }

  function stop() {
    clearVerdict();
    for (const animation of effects.keys()) animation.cancel();
    effects.clear();
    landing = "";
  }
  motion.addEventListener("change", stop);

  function play(element: HTMLElement, motion: Keyframe[] | { path: Path; layout: ReturnType<typeof geometry> },
    duration: number, delay = 0, cleanup?: () => void, verdict = false) {
    const frames = Array.isArray(motion) ? motion : motion.path(motion.layout);
    const animation = element.animate(frames, { duration, delay, easing:"ease-out", fill:"both" });
    effects.set(animation, {path:Array.isArray(motion) ? undefined : motion.path,verdict});
    const release = () => {
      effects.delete(animation);
      cleanup?.();
    };
    animation.oncancel = release;
    animation.onfinish = () => { release(); animation.oncancel = null; animation.cancel(); };
  }

  function geometry() {
    const bank = node("available").getBoundingClientRect(), field = node("field").getBoundingClientRect();
    return { bankX: bank.left + bank.width/2, bankY: bank.top + bank.height/2,
      centerX: field.left + field.width/2, centerY: field.top + field.height/2,
      spread: Math.min(banner.offsetWidth, banner.offsetHeight * 2) };
  }

  const landingPath: Path = ({bankX,bankY}) => {
    const rect = chip.getBoundingClientRect();
    const x = bankX - rect.left - rect.width/2, y = bankY - rect.top - rect.height/2;
    return [{translate:`${x}px ${y}px`,rotate:"-220deg",scale:".35"},
      {translate:`${x*.42}px ${y*.15}px`,rotate:"-60deg",scale:".88"},
      {translate:"0 0",rotate:"0deg",scale:"1"}];
  };

  function resize() {
    if (!effects.size) return;
    const layout = geometry();
    for (const [animation,{path}] of effects) {
      if (!path) continue;
      const effect = animation.effect as KeyframeEffect;
      // Measure the chip at its CSS destination, free of its in-flight transform.
      // Replacing frames keeps the animation's clock, delay and finish handler.
      if (path === landingPath) effect.setKeyframes([]);
      effect.setKeyframes(path(layout));
    }
  }

  function crossExpiry(now: number, priceAt: (start: number, end: number) => Price | undefined) {
    if (!watching) return;
    const { fill, start, reference } = watching;
    const end = Date.parse(fill.expiresAt);
    if (now < end) return;
    watching = undefined;
    const price = priceAt(start,end);
    const decimals = Math.max(price?.decimals ?? 0,reference.decimals);
    const win = price && predictOutcome(scaledPrice(price,decimals),scaledPrice(reference,decimals)) === fill.side;
    const status = win === undefined ? "Awaiting result" : win ? "Payout pending" : "Awaiting settlement";
    const verdict = win === undefined ? "" : win ? "Estimated win" : "Estimated loss";
    const label = [fill.side,expiry(fill.expiresAt),verdict,status].filter(Boolean).join(" · ");
    following.set(fill.expiresAt,{side:fill.side,win,label});
    if (win === undefined || motion.matches) return;
    emphasis = fill.expiresAt;
    banner.className = win ? "Won" : "Lost";
    show("estimated-round", fill.side + " · " + fill.expiresAt.slice(11,16) + " UTC");
    show("verdict", verdict);
    show("estimate-status", status);
    banner.hidden = false;
    play(banner, [{scale:".55",opacity:0},{scale:"1.06",opacity:1,offset:.12},
      {scale:"1",opacity:1,offset:.8},{opacity:0}], 2450, 0, () => {
        if (emphasis === fill.expiresAt) { banner.hidden = true; emphasis = ""; }
      }, true);
    particles(win ? "confetti" : "fragment");
  }

  function particles(kind: "return-chip" | "confetti" | "fragment") {
    const layout = geometry();
    const coin = kind === "return-chip";
    const count = coin ? 7 : kind === "confetti" ? 41 : 22;
    for (let i=0; i < count; i++) {
      const piece = document.createElement("i");
      piece.className = kind;
      node("particles").append(piece);
      const angle = i * 2.4, distance = .4 + Math.random();
      const path: Path = ({bankX,bankY,centerX,centerY,spread}) => {
        const origin = `translate(${centerX}px,${centerY}px) translate(-50%, -50%)`;
        const radius = spread * distance;
        const dx = coin ? bankX-centerX : Math.cos(angle)*radius;
        const dy = coin ? bankY-centerY : Math.sin(angle)*radius;
        return [
          {transform:origin + " scale(.3)",opacity:0},
          {opacity:1,offset:.08},
          {transform:origin + ` translate(${dx*.5}px,${dy*.5-radius*.35}px) rotate(160deg)`,offset:.48},
          {transform:origin + ` translate(${dx}px,${dy}px) rotate(420deg)`,opacity:coin ? 1 : 0}
        ];
      };
      play(piece, {path,layout}, coin ? 950 : 1100, coin ? 380+i*125 : (i%4)*75, () => piece.remove(), !coin);
    }
  }

  function confirm(result: SimulationView) {
    const received = new Map<string,Result>();
    for (const item of result.confirmations) received.set(item.expiresAt,item);
    const latest = result.settled;
    if (latest && (following.has(latest.expiresAt) ||
        game && latest.expiresAt > (game.settled?.expiresAt ?? ""))) received.set(latest.expiresAt,latest);
    if (!received.size) return false;
    notices.clear();
    let credit = false;
    // The scrollable batch can be the only place showing the latest settlement.
    node("confirmation").scrollTop = 0;
    for (const item of [...received.values()].sort((a,b) => b.expiresAt.localeCompare(a.expiresAt))) {
      const { expiresAt, side, outcome, payoutRaw, netRaw } = item;
      const estimate = following.get(expiresAt);
      following.delete(expiresAt);
      if (watching?.fill.expiresAt === expiresAt) watching = undefined;
      if (emphasis === expiresAt) clearVerdict();
      const win = side === outcome;
      const corrected = estimate?.win !== undefined && estimate.win !== win;
      const combo = win && latest?.expiresAt === expiresAt && result.winStreak >= 2 &&
        (!result.nextPendingExpiry || result.nextPendingExpiry > expiresAt);
      const text = [corrected && "Estimate corrected", latest?.expiresAt === expiresAt ? "Last settled" : "Confirmed",
        expiry(expiresAt), side,
        win ? "Won" : "Lost", "Payout " + amount(payoutRaw), "Net " + amount(netRaw) + " USDC",
        combo && result.winStreak + "× combo"].filter(Boolean).join(" · ");
      notices.set(expiresAt,{text,corrected});
      credit ||= win;
    }
    return credit && !!game && !motion.matches;
  }

  async function refresh() {
    if (!visible || failed || reading) return;
    window.clearTimeout(timer);
    const requested = target;
    const controller = reading = new AbortController();
    const follow: string[] = [];
    for (const at of following.keys()) {
      follow.push(at);
      if (follow.length === followLimit) break;
    }
    let credit = false;
    try {
      const response = await fetch(simulationApi + gameId, {
        credentials: "omit", cache: "no-store", redirect: "error",
        headers: { [PREDICT_HEADER]: "1", ...(requested ? { [simulationExpiry]: requested } : {}),
          ...(follow.length ? { [simulationFollow]: follow.join(",") } : {}) },
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(5000)])
      });
      if (reading !== controller) return;
      if (response.status === 404) following.clear();
      if (!response.ok) throw Error();
      const result = simulationView.parse(await response.json());
      if (result.gameId !== gameId || result.pending && result.pending.expiresAt !== requested) throw Error();
      if (reading !== controller) return;
      if (result.confirmations.some(item => !follow.includes(item.expiresAt) ||
          following.get(item.expiresAt)?.side !== item.side)) throw Error();
      credit = confirm(result);
      // Rotate only after an accepted read so a delayed fill cannot
      // monopolize a bounded request or disappear on a failed refresh.
      for (const at of follow) {
        const pending = following.get(at);
        if (pending) {
          following.delete(at);
          following.set(at,pending);
        }
      }
      const at = result.pending?.expiresAt;
      const added = game && result.wins + result.losses + result.pendingCount >
        game.wins + game.losses + game.pendingCount;
      landing = added && at && at > seenFill && !motion.matches ? at : "";
      if (at && at > seenFill) seenFill = at;
      game = result;
    } catch {
      if (reading !== controller) return;
      failed = true;
      notices.clear();
      watching = undefined;
      game = undefined;
      stop();
    }
    reading = undefined;
    changed();
    if (credit) particles("return-chip");
    if (!failed) timer = window.setTimeout(refresh, requested === target ? PREDICT_POLL_MS : 0);
  }

  retry.addEventListener("click", () => {
    failed = false;
    changed();
    void refresh();
  });

  return {
    resize,
    crossExpiry,
    update(active: boolean, expiresAt?: string) {
      if (active === visible && target === expiresAt) return;
      visible = active;
      target = expiresAt;
      if (visible) void refresh();
      else {
        window.clearTimeout(timer);
        reading?.abort();
        reading = undefined;
        watching = undefined;
        notices.clear();
        game = undefined;
        stop();
        changed();
      }
    },
    render(current: PredictObservation["current"], prices: string) {
      retry.hidden = !failed || !visible;
      show("game-state", failed ? "Game unavailable · Check chat" : !visible ? "Paused" : game ?
        game.status === "ended" ? "Ended" : "Open" : "Reading game…");
      const fill = game?.pending;
      const match = fill && current?.settlement === "unsettled" && fill.expiresAt === current.expiresAt &&
        fill.marketId === current.marketId && fill.referenceRaw === current.referencePriceUsd?.raw;
      watching = match && fill && current?.referencePriceUsd && !following.has(fill.expiresAt)
        ? {fill,start:Date.parse(current.opensAt),reference:current.referencePriceUsd} : undefined;
      const estimates = game ? [...following.keys()].sort().reverse().map(at => following.get(at)!.label) : [];
      show("estimate", estimates[0] ?? "");
      const result = game?.settled;
      const confirmations = [...notices.values()];
      node("confirmation").tabIndex = confirmations.length > 1 ? 0 : -1;
      node("confirmation").setAttribute("data-corrected",String(confirmations.some(item => item.corrected)));
      show("confirmation", confirmations.map(item => item.text).join("\n"));
      // An older confirmation can arrive while the latest result stays unchanged.
      const separate = result && !notices.has(result.expiresAt);
      const verdict = result && (result.outcome === result.side ? "Won" : "Lost");
      const earliest = game?.earliestPending;
      const bet = match ? fill.side + " · Cost " + amount(fill.costRaw) + " · Gross if won " + amount(fill.winningPayoutRaw) : "";
      const settled = result ? "Last settled · " + verdict + " · " + result.side : "";
      const returns = result ? "Payout " + amount(result.payoutRaw) + " · Net " + amount(result.netRaw) : "";
      facts.hidden = !game;
      show("available", game ? cash(game.availableRaw) : "");
      show("net", game ? cash(game.confirmedNetRaw,true) : "");
      node("net").className = game && BigInt(game.confirmedNetRaw) < 0n ? "Lost" : "Won";
      show("record", game ? game.wins + "W " + game.losses + "L" : "");
      show("rate", game?.winRateBps == null ? "—" : signedRawToDisplay(String(game.winRateBps),2) + "%");
      node("rate-fill").setAttribute("stroke-dasharray", (game?.winRateBps ?? 0) + " 10000");
      show("streak", game ? game.winStreak + (game.winStreak === 1 ? " win" : " wins") + " in a row" : "—");
      show("risk", game && earliest ? game.pendingCount + " pending · Risk " + cash(game.outstandingRiskRaw) : "");
      show("pending", earliest ? "Earliest pending · " + earliest.side + " · " + earliest.expiresAt.slice(11,16) +
        " UTC · Cost " + cash(earliest.costRaw) : "");
      show("virtual-fill", match ? "Cost " + cash(fill.costRaw) + " · Win pays " + cash(fill.winningPayoutRaw) + " USDC" : "");
      show("settled", separate ? settled : "");
      show("settled-at", separate ? expiry(result.expiresAt) : "");
      show("returns", separate ? "Payout " + cash(result.payoutRaw) + " · Net " + cash(result.netRaw,true) : "");
      node("settled").className = verdict ?? "";
      show("virtual-details", [
        "Virtual USDC only · No real orders or payments", prices,
        "≈ rounded to cents, ties away from zero. < indicates a magnitude below one cent.",
        game && "Available " + amount(game.availableRaw) + " · Settled net " + amount(game.confirmedNetRaw),
        game && "Outstanding risk " + amount(game.outstandingRiskRaw) + " · " + game.pendingCount + " pending",
        earliest && "Earliest pending · " + expiry(earliest.expiresAt) + " · " + earliest.side + " · Cost " +
          amount(earliest.costRaw) + " · Gross if won " + amount(earliest.winningPayoutRaw),
        ...estimates,
        ...Array.from(notices, ([at,item]) => item.text + (result?.expiresAt === at ? " · Market " + result.outcome : "")),
        bet && "Virtual fill · " + expiry(fill!.expiresAt) + " · " + bet,
        separate && settled + " · " + expiry(result.expiresAt) + " · Market " + result.outcome + " · " + returns,
        game && "Win rate rounded to 0.01% across settled fills. Streak stops before the first unresolved fill.",
        "The live session checks settlement automatically, even after game end. Closing this view leaves the game unchanged."
      ].filter(Boolean).join("\n"));
      chip.hidden = !match;
      show("chip-side", match ? (fill.side === "UP" ? "▲ UP" : "▼ DOWN") : "");
      const cost = match ? cash(fill.costRaw) : "";
      show("chip-cost", cost);
      if (match) {
        chip.className = fill.side + (cost.length > 7 ? " wide" : "");
        if (landing === fill.expiresAt) {
          landing = "";
          play(chip, {path:landingPath,layout:geometry()}, 560);
        }
        return { text: "Virtual " + fill.side + " fill", side: fill.side, key: gameId + "/" + fill.expiresAt };
      }
    }
  };
}

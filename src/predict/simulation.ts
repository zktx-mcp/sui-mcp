import { signedRawToDisplay } from "../../review-app/src/format.js";
import { predictUsdcDecimals } from "../core/read/predictUnits.js";
import { PREDICT_HEADER, PREDICT_POLL_MS, type PredictObservation } from "../core/read/predictObservation.js";
import { simulationApi, simulationExpiry, simulationView, type SimulationView } from "../core/read/predictSimulationView.js";

export const spectatorPanel = `
<section class="virtual" aria-label="Virtual game in USDC">
  <div class="virtual-title">
    <button type="button" popovertarget="virtual-details" aria-describedby="virtual-details">Virtual USDC ▾</button>
    <strong id="game-state" role="status">Reading game…</strong>
    <button type="button" id="retry-game" hidden>Retry game</button>
  </div>
  <div id="virtual-facts" hidden aria-live="polite">
    <div><small>Available</small><b id="available"></b></div>
    <div><small>Settled net</small><b id="net"></b></div>
    <div class="risk"><small id="pending"></small><b id="risk"></b></div>
    <div id="virtual-fill"></div>
    <div class="settlement"><strong id="settled"></strong> <time id="settled-at"></time> <span id="returns"></span></div>
  </div>
  <p id="virtual-details" popover></p>
</section>`;

const amount = (raw: string) => signedRawToDisplay(raw, predictUsdcDecimals);
const expiry = (at: string) => at.slice(0,16).replace("T"," ") + " UTC";

export function mountSimulation(gameId: string, show: (id: string, text: string) => void, changed: () => void) {
  const facts = document.getElementById("virtual-facts")!;
  const retry = document.getElementById("retry-game")!;
  let game: SimulationView | undefined;
  let reading: AbortController | undefined;
  let timer: number | undefined;
  let target: string | undefined;
  let failed = false;
  let visible = false;

  async function refresh() {
    if (!visible || failed || reading) return;
    window.clearTimeout(timer);
    const requested = target;
    const controller = reading = new AbortController();
    try {
      const response = await fetch(simulationApi + gameId, {
        credentials: "omit", cache: "no-store", redirect: "error",
        headers: { [PREDICT_HEADER]: "1", ...(requested ? { [simulationExpiry]: requested } : {}) },
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(5000)])
      });
      if (!response.ok) throw Error();
      const result = simulationView.parse(await response.json());
      if (result.gameId !== gameId || result.pending && result.pending.expiresAt !== requested) throw Error();
      if (reading !== controller) return;
      game = result;
    } catch {
      if (reading !== controller) return;
      failed = true;
      game = undefined;
    }
    reading = undefined;
    changed();
    if (!failed) timer = window.setTimeout(refresh, requested === target ? PREDICT_POLL_MS : 0);
  }

  retry.addEventListener("click", () => {
    failed = false;
    changed();
    void refresh();
  });

  return {
    update(active: boolean, expiresAt?: string) {
      if (active === visible && target === expiresAt) return;
      visible = active;
      target = expiresAt;
      if (visible) void refresh();
      else {
        window.clearTimeout(timer);
        reading?.abort();
        reading = undefined;
        game = undefined;
        changed();
      }
    },
    render(current: PredictObservation["current"]) {
      retry.hidden = !failed || !visible;
      show("game-state", failed ? "Game unavailable · Check chat" : !visible ? "Paused" : game ?
        game.status === "ended" ? "Ended" : "Open" : "Reading game…");
      const fill = game?.pending;
      const match = fill && current?.settlement === "unsettled" && fill.expiresAt === current.expiresAt &&
        fill.marketId === current.marketId && fill.referenceRaw === current.referencePriceUsd?.raw;
      const result = game?.settled;
      const verdict = result && (result.outcome === result.side ? "Won" : "Lost");
      const funds = game ? "Available " + amount(game.availableRaw) + " · Settled net " + amount(game.confirmedNetRaw) : "";
      const bet = match ? fill.side + " · Cost " + amount(fill.costRaw) + " · Gross if won " + amount(fill.winningPayoutRaw) : "";
      const pending = game?.nextPendingExpiry ? "Awaiting recorded settlement · " + game.pendingCount +
        " · Earliest " + expiry(game.nextPendingExpiry) : "";
      const settled = result ? "Last settled · " + verdict + " · " + result.side : "";
      const returns = result ? "Payout " + amount(result.payoutRaw) + " · Net " + amount(result.netRaw) : "";
      facts.hidden = !game;
      show("available", game ? amount(game.availableRaw) : "");
      show("net", game ? amount(game.confirmedNetRaw) : "");
      show("pending", game ? "At risk · " + game.pendingCount + " pending" : "");
      show("risk", game ? amount(game.outstandingRiskRaw) : "");
      show("virtual-fill", bet || (pending ? "Awaiting recorded settlement" : ""));
      show("settled", settled);
      show("settled-at", result ? expiry(result.expiresAt) : "");
      show("returns", returns);
      document.getElementById("settled")!.className = verdict ?? "";
      show("virtual-details", game ? [
        "Virtual USDC only · No real orders or payments", funds,
        "Outstanding risk " + amount(game.outstandingRiskRaw), pending,
        bet && "Virtual fill · " + expiry(fill!.expiresAt) + " · " + bet,
        result && settled + " · " + expiry(result.expiresAt) + " · Market " + result.outcome + " · " + returns,
        "Check settlement in chat. Closing this view leaves the game unchanged."
      ].filter(Boolean).join("\n") : "Virtual game · Check the original chat for results.");
      if (match) return { text: "Virtual " + fill.side + " fill", side: fill.side, key: gameId + "/" + fill.expiresAt };
    }
  };
}

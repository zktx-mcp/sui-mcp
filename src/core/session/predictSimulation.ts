import { money, simulationTarget, simulationTotals, simulationView, type SimulationView } from "../read/predictSimulationView.js";
import Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { orderSelectionSchema } from "../action/predictOrder.js";
import { predictOutcome } from "../read/deepbookPredict.js";
import { DEFAULT_WAIT_TIMEOUT_MS, sleepMs } from "./wait.js";
import { PREDICT_POLL_MS, ordered, predictObservationSchema, type PredictObservation } from "../read/predictObservation.js";
import { displayPredictUsdc } from "../read/predictUnits.js";
import { marketSchema, type MarketFact } from "./predictMarkets.js";
import { validPredictPrincipal, lossCapacity, predictPreparationSchema, withinRoundLimit } from "./predictPreparation.js";

const { principalRaw, allowanceRaw } = predictPreparationSchema.shape;
export const simulationTerms = z.strictObject({
  principalRaw, allowanceRaw, roundLimitRaw: principalRaw
}).refine(validPredictPrincipal,
  "Allowed loss must be within positive virtual principal.");

export const simulationChoice = simulationTarget.extend(orderSelectionSchema.pick({
  marketId: true, expiresAt: true, referenceRaw: true, side: true, budgetRaw: true
}).shape).refine(c => c.budgetRaw !== "0" && c.referenceRaw !== "0", "Use a positive reference and budget.");
type Choice = z.infer<typeof simulationChoice>;
type Terms = z.infer<typeof simulationTerms>;
const { observation, source, entry, comparison } = predictObservationSchema.shape;
const estimate = comparison.unwrap().shape.up.options[0];
const fill = simulationChoice.safeExtend({
  observation: observation.unwrap(), source, entry, estimate,
  settlement: marketSchema.nullable()
});
type Fill = z.infer<typeof fill>;
export const simulationReport = simulationTotals.extend({
  terms: simulationTerms, capacityRaw: money,
  round: fill.safeExtend({
    outcome: simulationChoice.shape.side.nullable(), payoutRaw: money.nullable(), netRaw: money.nullable()
  }).nullable()
});
type Report = z.infer<typeof simulationReport>;

function roundResult(row: Fill) {
  const price = row.settlement?.kind === "market" ? row.settlement.priceRaw : null;
  const outcome = price === null ? null : predictOutcome(BigInt(price), BigInt(row.referenceRaw));
  const payoutRaw = outcome === null ? null : outcome === row.side ? row.estimate.winningPayoutUsdc.raw : "0";
  return { ...row, outcome, payoutRaw,
    netRaw: payoutRaw === null ? null : String(BigInt(payoutRaw) - BigInt(row.estimate.estimatedCostUsdc.raw)) };
}

export const simulationWaitOutcome = z.enum(["status_reached", "timed_out", "unavailable", "game_ended"]);
export const simulationResult = z.enum(["started","read","ended","filled","already_filled","choice_conflict",
  "game_ended","round_limit","insufficient_funds","loss_limit","market_unavailable","market_changed",
  "entry_closed","entry_unavailable","estimate_unavailable","round_missing","settlement_unavailable","pending","settled","already_settled"]);
type Result = z.infer<typeof simulationResult>;
function reply(result: Result, game: Report, reason?: string, settlementCheck: MarketFact | null = null) {
  return { result, game, settlementCheck, reason: reason ?? null };
}

function refusal(game: Report, choice: Choice) {
  const prior = game.round;
  if (prior) return reply(prior.marketId === choice.marketId && prior.referenceRaw === choice.referenceRaw &&
    prior.side === choice.side && prior.budgetRaw === choice.budgetRaw ? "already_filled" : "choice_conflict", game);
  if (game.status === "ended") return reply("game_ended", game);
  const budget = BigInt(choice.budgetRaw);
  if (!withinRoundLimit(game.terms.roundLimitRaw, budget)) return reply("round_limit", game);
  if (budget > BigInt(game.availableRaw)) return reply("insufficient_funds", game);
  if (budget > BigInt(game.capacityRaw)) return reply("loss_limit", game);
}

// One private SQLite connection per live MCP session and data generation.
// Only accepted fills and their official settlement contribute to totals.
export class PredictSimulation {
  private readonly db = new Database(":memory:");
  constructor(private readonly views?: Map<string, PredictSimulation>) {
    this.db.exec(`
      CREATE TABLE games (gameId TEXT PRIMARY KEY, terms TEXT NOT NULL, ended INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE fills (gameId TEXT REFERENCES games, expiresAt TEXT, data TEXT NOT NULL,
        PRIMARY KEY (gameId, expiresAt));
    `);
  }

  close() {
    if (this.views) for (const [id, store] of this.views) if (store === this) this.views.delete(id);
    this.db.close();
  }

  ownsView(gameId: string) {
    return this.views?.get(gameId) === this;
  }

  view(gameId: string, expiresAt?: string): SimulationView | undefined {
    let settled: SimulationView["settled"] = null;
    const game = this.report(gameId, expiresAt, item => {
      const { expiresAt, side, outcome, payoutRaw, netRaw } = item;
      // The traversal is ordered by expiry, independent of settlement check order.
      if (outcome !== null && payoutRaw !== null && netRaw !== null)
        settled = { expiresAt, side, outcome, payoutRaw, netRaw };
    });
    if (!game) return;
    const { status, confirmedNetRaw, outstandingRiskRaw, availableRaw, pendingCount, nextPendingExpiry, round } = game;
    const pending = round && round.expiresAt === expiresAt && round.outcome === null ? {
      expiresAt, marketId: round.marketId, referenceRaw: round.referenceRaw, side: round.side,
      costRaw: round.estimate.estimatedCostUsdc.raw, winningPayoutRaw: round.estimate.winningPayoutUsdc.raw
    } : null;
    return simulationView.parse({ gameId, status, confirmedNetRaw, outstandingRiskRaw, availableRaw,
      pendingCount, nextPendingExpiry, pending, settled });
  }

  private game(gameId: string) {
    return this.db.prepare("SELECT terms, ended FROM games WHERE gameId=?").get(gameId) as
      { terms: string; ended: number } | undefined;
  }

  private report(gameId: string, expiresAt?: string, visit?: (item: ReturnType<typeof roundResult>) => void): Report | undefined {
    const game = this.game(gameId);
    if (!game) return;
    const terms: Terms = JSON.parse(game.terms);
    let confirmed = 0n, risk = 0n, pendingCount = 0;
    let nextPendingExpiry: string | null = null, round: Report["round"] = null;
    for (const data of this.db.prepare("SELECT data FROM fills WHERE gameId=? ORDER BY expiresAt").pluck().iterate(gameId)) {
      const item = roundResult(JSON.parse(String(data)));
      visit?.(item);
      if (item.netRaw === null) {
        risk += BigInt(item.estimate.estimatedCostUsdc.raw);
        nextPendingExpiry ??= item.expiresAt;
        pendingCount++;
      } else confirmed += BigInt(item.netRaw);
      if (!expiresAt || item.expiresAt === expiresAt) round = item;
    }
    return { gameId, terms, status: game.ended ? "ended" : "open", confirmedNetRaw: String(confirmed),
      outstandingRiskRaw: String(risk), availableRaw: String(BigInt(terms.principalRaw) + confirmed - risk),
      capacityRaw: String(lossCapacity(terms.allowanceRaw, confirmed, risk)), pendingCount, nextPendingExpiry, round };
  }

  start(terms: Terms) {
    const result = this.db.transaction(() => {
      const id = randomUUID();
      this.db.prepare("INSERT INTO games(gameId,terms) VALUES (?,?)").run(id, JSON.stringify(terms));
      return reply("started", this.report(id)!);
    })();
    this.views?.set(result.game.gameId, this);
    return result;
  }

  read(gameId: string, expiresAt?: string) {
    const game = this.report(gameId, expiresAt);
    if (game) return reply(expiresAt && !game.round ? "round_missing" : "read", game);
  }

  // Wake only this game's current requests after the end transaction commits.
  private readonly waits = new Map<AbortController, string>();

  end(gameId: string) {
    const result = this.db.transaction(() => {
      this.db.prepare("UPDATE games SET ended=1 WHERE gameId=?").run(gameId);
      const game = this.report(gameId);
      if (game) return reply("ended", game);
    })();
    if (result) {
      for (const [wake, id] of this.waits) if (id === gameId) wake.abort();
    }
    return result;
  }

  async wait({ gameId, afterExpiry, timeoutMs = DEFAULT_WAIT_TIMEOUT_MS }: {
    gameId: string; afterExpiry?: string | undefined; timeoutMs?: number | undefined
  }, observe: (signal: AbortSignal) => Promise<PredictObservation>, owner: AbortSignal, guard: () => void) {
    const game = this.game(gameId);
    if (!game) return;
    const result = (waitOutcome: z.infer<typeof simulationWaitOutcome>,
      market: PredictObservation | null = null) => ({ gameId, afterExpiry: afterExpiry ?? null, waitOutcome, market });
    if (game.ended) return result("game_ended");

    const wake = new AbortController();
    this.waits.set(wake, gameId);
    const signal = AbortSignal.any([owner, wake.signal]);
    const deadline = performance.now() + timeoutMs;
    const timer = setTimeout(() => wake.abort(), timeoutMs);
    const stopped = () => {
      guard();
      if (this.game(gameId)?.ended) return result("game_ended");
      if (wake.signal.aborted || performance.now() >= deadline) return result("timed_out");
    };
    // Wall time schedules the first lookup only. A later ledger market must still be observed.
    let delay = afterExpiry ? Date.parse(afterExpiry) - Date.now() : 0;
    try {
      for (;;) {
        if (delay > 0) await sleepMs(Math.min(delay, timeoutMs), signal);
        const before = stopped();
        if (before) return before;
        const market = await observe(signal);
        const after = stopped();
        if (after) return after;
        if (market.status !== "observed" || (!market.current && market.entry.status !== "no_market"))
          return result("unavailable", market);
        if (market.current && (!afterExpiry || market.current.expiresAt > afterExpiry))
          return result("status_reached", market);
        delay = PREDICT_POLL_MS;
      }
    } catch (error) {
      if (signal.aborted) {
        const stop = stopped();
        if (stop) return stop;
      }
      throw error;
    } finally {
      clearTimeout(timer);
      this.waits.delete(wake);
    }
  }

  async enter(choice: Choice, observe: (amount: string) => Promise<PredictObservation>, guard: () => void) {
    const { gameId, expiresAt, side, budgetRaw } = choice;
    const before = this.report(gameId, expiresAt);
    if (!before) return;
    const rejected = refusal(before, choice);
    if (rejected) return rejected;
    const snapshot = await observe(displayPredictUsdc(budgetRaw));
    guard();
    return this.db.transaction(() => {
      const game = this.report(gameId, expiresAt)!;
      const { current, observation, entry, comparison, source } = snapshot;
      const conflict = refusal(game, choice);
      if (conflict) return conflict;
      if (snapshot.status !== "observed" || !current || !observation || !current.referencePriceUsd)
        return reply("market_unavailable", game, snapshot.notices.join(" "));
      if (current.marketId !== choice.marketId || current.expiresAt !== expiresAt ||
          current.referencePriceUsd.raw !== choice.referenceRaw) return reply("market_changed", game);
      if (entry.status !== "within_window" || current.settlement !== "unsettled")
        return reply(entry.status === "closed" ? "entry_closed" : "entry_unavailable", game, [entry.status, ...snapshot.notices].join(" "));
      const estimate = side === "UP" ? comparison?.up : comparison?.down;
      if (estimate?.status !== "estimated" || comparison?.budgetUsdc.raw !== budgetRaw)
        return reply("estimate_unavailable", game, estimate?.status === "unavailable" ? estimate.reason : undefined);
      // A lagging provider can still report an open round after its outcome is known.
      // Local time can veto an estimate, never establish ledger eligibility.
      const now = Date.now();
      if (!entry.pricingCutoff || entry.pricingDelayMs === null || now >= Date.parse(expiresAt) ||
          now + Number(entry.pricingDelayMs) >= Date.parse(entry.pricingCutoff))
        return reply("entry_unavailable", game, "Cannot confirm timely entry against the backend clock and pricing deadline.");
      const row: Fill = { ...choice, observation, source, entry, estimate, settlement: null };
      this.db.prepare("INSERT INTO fills VALUES (?,?,?)").run(gameId, expiresAt, JSON.stringify(row));
      return reply("filled", this.report(gameId, expiresAt)!);
    })();
  }

  async check(gameId: string, expiresAt: string, lookup: () => Promise<MarketFact | null | undefined>, guard: () => void) {
    const before = this.report(gameId, expiresAt);
    if (!before) return;
    if (!before.round) return reply("round_missing", before);
    if (before.round.settlement) return reply("already_settled", before);
    const observed = await lookup().catch(() => null);
    guard();
    return this.db.transaction(() => {
      const game = this.report(gameId, expiresAt)!;
      const row = game.round!;
      const { data: fact } = marketSchema.safeParse(observed);
      if (row.settlement) return reply("already_settled", game);
      if (fact?.kind !== "market" || fact.expiresAt !== expiresAt || fact.marketId !== row.marketId ||
          fact.referenceRaw !== row.referenceRaw || !fact.registryRead ||
          !ordered({ checkpoint: row.observation.endCheckpoint, ledgerMs: String(Date.parse(row.observation.observedAt)) },
            fact.registryRead.start)) return reply("settlement_unavailable", game);
      if (fact.priceRaw === null) return reply("pending", game, undefined, fact);
      this.db.prepare("UPDATE fills SET data=json_set(data,'$.settlement',json(?)) WHERE gameId=? AND expiresAt=?")
        .run(JSON.stringify(fact), gameId, expiresAt);
      return reply("settled", this.report(gameId, expiresAt)!, undefined, fact);
    })();
  }
}

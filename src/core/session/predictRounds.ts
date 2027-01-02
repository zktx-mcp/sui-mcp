import { decisionReportSchema, PredictStrategy } from "./predictStrategy.js";
import { z } from "zod";
import type { SqliteDatabase } from "../activity/sqliteActivityStoreTypes.js";
import { predictMinuteExpiry } from "../read/deepbookPredict.js";
import { predictOutcome } from "../read/predictSpot.js";
import { receiptGasMist, receiptGasSchema } from "../action/suiChainReceiptEvidence.js";
import { orderCheckSchema } from "../action/predictOrderHistory.js";
import { orderAmounts } from "./predictOrderAccounting.js";
import { readStoredTransactionRequest } from "./sqliteTransactionRequest.js";
import { predictPreparationSchema } from "./predictPreparation.js";
import { gameAttempt, gameAttemptSchema, GAME_PAGE_SIZE, SqlitePredictPreparations } from "./sqlitePredictPreparations.js";
import { expirySchema } from "../read/predictObservation.js";
import { intervals, observedInterval, marketAt, marketSchema, mergeMarket, observeBoundary,
  type ClockRead, openSpans, type MarketFact } from "./predictMarkets.js";
import type { WalletWorkflow } from "./walletWorkflow.js";

export const roundInput = z.strictObject({ preparationId:z.uuid(), before:expirySchema.optional(), attemptOffset:z.int().nonnegative().optional() });
type Page = z.infer<typeof roundInput>;
export type HistorySource = { clock:ClockRead; read(expiries:string[]):Promise<(MarketFact|null)[]> };
const checkSchema = z.strictObject({ checkedAt:z.iso.datetime(), boundary:z.enum(["saved","unchanged","not_saved","unavailable","closed"]),
  source:z.enum(["observed","incomplete","unavailable","no_slots"]), persistence:z.enum(["saved","unchanged","not_saved"]),
  expiries:z.array(expirySchema), unavailable:z.array(expirySchema) });
type Check = z.infer<typeof checkSchema>;
const money = z.string().regex(/^(0|-?[1-9]\d*)$/);
const totals = { confirmedNetRaw:money, outstandingRiskRaw:money, knownGasMist:money, missingGas:z.int().nonnegative() };
export const roundReportSchema = z.strictObject({
  pageSize:z.int().positive(), preparation:predictPreparationSchema, imported:z.boolean(), observedAt:z.iso.datetime(), historyCheck:checkSchema.nullable(),
  intervals:z.array(observedInterval), nextBefore:expirySchema.nullable(), ...totals, capacityRaw:money,
  rounds:z.array(z.strictObject({ decision:decisionReportSchema.nullable(), expiresAt:expirySchema, market:marketSchema.nullable(), outcome:z.enum(["UP","DOWN"]).nullable(),
    coverage:z.enum(["whole","partial","unverified"]), participation:z.enum(["confirmed","none","unknown"]),
    ...totals, attemptCount:z.int(), moreAttempts:z.boolean(),
    attempts:z.array(gameAttemptSchema.extend({ totalCostRaw:money.nullable(), receivedRaw:money.nullable(),
      gasMist:money.nullable(), check:z.strictObject({checkedAt:z.iso.datetime(),receipt:z.string(), observation:orderCheckSchema.nullable()}).nullable()
    }))
  }))
});
export type RoundReport = z.infer<typeof roundReportSchema>;
type Round = RoundReport["rounds"][number];

// Never expand an unbounded time range. Every recorded attempt also supplies
// an independent slot, including outside the proven game intervals.
function slots(db:SqliteDatabase,page:Page,spans:ReturnType<typeof openSpans>) {
  const upper = page.before ? Date.parse(page.before) : Infinity;
  const limit = GAME_PAGE_SIZE+1;
  const rows = db.prepare(`SELECT DISTINCT json_extract(review_state_json,'$.humanReadableReview.order.selection.expiresAt') AS expiry
    FROM review_requests WHERE predict_order_json IS NOT NULL
    AND json_extract(review_state_json,'$.humanReadableReview.order.selection.preparationId')=? AND expiry < ?
    ORDER BY expiry DESC LIMIT ?`).all(page.preparationId,page.before ?? "Z",limit) as {expiry:string}[];
  const found = new Set(rows.map(row => row.expiry));
  const decisions = db.prepare("SELECT expiresAt FROM predict_decisions WHERE preparationId=? AND expiresAt<? ORDER BY expiresAt DESC LIMIT ?")
    .pluck().all(page.preparationId,page.before ?? "Z",limit) as string[];
  for (const expiry of decisions) found.add(expiry);
  const observed = new Set<string>();
  for (const {start,end} of spans.toReversed()) {
    for (let at = Math.min(upper-60000,Number(predictMinuteExpiry(BigInt(end)))); at > start && observed.size < limit; at -= 60000)
      observed.add(new Date(at).toISOString());
    if (observed.size === limit) break;
  }
  for (const value of observed) found.add(value);
  const expiries = [...found].sort().reverse();
  return { expiries:expiries.slice(0,GAME_PAGE_SIZE), nextBefore:expiries.length > GAME_PAGE_SIZE ? expiries[GAME_PAGE_SIZE-1]! : null };
}

export class PredictRounds {
  private readonly games:SqlitePredictPreparations;
  private readonly checks = new Map<string,Check>();
  readonly strategy:PredictStrategy;
  constructor(private readonly db:SqliteDatabase) {
    this.games = new SqlitePredictPreparations(db);
    this.strategy = new PredictStrategy(db);
  }
  private key(page:Page,origin:string) { return [origin,page.preparationId,page.before].join("/"); }

  async check(account:string,page:Page,source:HistorySource,ensureCurrent:()=>void) {
    const p = this.games.list(account,page)[0];
    if (!p || p.imported) return false;
    const origin = intervals(this.db,p.preparationId)[0]!.origin;
    const boundary = await observeBoundary(this.db,p,source.clock,ensureCurrent);
    ensureCurrent();
    const periods = intervals(this.db,p.preparationId);
    if (periods[0]?.origin !== origin) return false;
    const {expiries} = slots(this.db,page,openSpans(periods));
    const facts = expiries.length ? await source.read(expiries).catch(() => []) : [];
    ensureCurrent();
    const current = this.games.list(account,page)[0];
    if (!current || current.imported || current.revision !== p.revision || intervals(this.db,p.preparationId)[0]?.origin !== origin) return false;
    const unavailable = expiries.filter((expiry,i) => facts[i]?.expiresAt !== expiry);
    const check:Check = { checkedAt:new Date().toISOString(), expiries, unavailable,
      boundary,
      source:!expiries.length ? "no_slots" : !unavailable.length ? "observed" : unavailable.length === expiries.length ? "unavailable" : "incomplete",
      persistence:"unchanged" };
    try {
      const changed = this.db.transaction(() => {
        let saved = false;
        for (const [i,expiry] of expiries.entries()) {
          const data = facts[i];
          if (data?.expiresAt === expiry && mergeMarket(this.db,origin,data)) saved = true;
        }
        return saved;
      }).immediate();
      if (changed) check.persistence = "saved";
    } catch { check.persistence = "not_saved"; }
    const key = this.key(page,origin);
    this.checks.delete(key);
    this.checks.set(key,check);
    if (this.checks.size > 100) this.checks.delete(this.checks.keys().next().value!);
    return true;
  }

  readPrivate(proof:string,page:SavedPage,wallet:WalletWorkflow) {
    const viewer = wallet.predictViewer(proof);
    if (!viewer) return;
    const data = this.saved(viewer.account,page,wallet);
    const current = wallet.predictViewer(proof);
    if (current?.account === viewer.account && current.expiresAt === viewer.expiresAt) return {...viewer,...data};
  }

  private saved(account:string,page:SavedPage,wallet:WalletWorkflow) {
    if ("permission" in page) return {};
    if ("preparationId" in page) return { report:this.report(account,page,wallet) };
    return { games:this.games.list(account,page).map(({imported,...p}) => ({...p,imported:!!imported})),pageSize:GAME_PAGE_SIZE };
  }

  report(account:string,page:Page,wallet?:WalletWorkflow):RoundReport|undefined {
    return this.db.transaction(() => {
      const selected = this.games.list(account,page)[0];
      if (!selected) return;
      const { imported,...preparation } = selected;
      const observedAt = wallet?.requestWorkTime() ?? new Date();
      const periods = intervals(this.db,page.preparationId), origin = periods[0]!.origin;
      const spans = openSpans(periods), {expiries,nextBefore} = slots(this.db,page,spans);
      const rounds = expiries.map((expiresAt):Round => {
        const at = Date.parse(expiresAt);
        const whole = spans.some(s => s.start <= at-60000 && s.end >= at);
        const market = marketAt(this.db,origin,expiresAt) ?? null;
        const outcome = market?.kind === "market" && market.priceRaw !== null && market.referenceRaw !== null ?
          predictOutcome(BigInt(market.priceRaw),BigInt(market.referenceRaw)) : null;
        return { expiresAt, market, outcome, decision:this.strategy.report(page.preparationId,expiresAt,observedAt,!!imported), coverage:whole ? "whole" : spans.some(s => s.start < at && s.end >= at-60000) ? "partial" : "unverified",
          participation:whole && market?.kind === "market" ? "none" : "unknown",
          confirmedNetRaw:"0",outstandingRiskRaw:"0",knownGasMist:"0",missingGas:0,attemptCount:0,moreAttempts:false,attempts:[] };
      });
      const rows = this.db.prepare(`SELECT r.attempt_id,l.id AS live,
        json_extract(r.review_state_json,'$.humanReadableReview.order.selection.expiresAt') AS expiry,
        r.submission_admitted_at AS submitted, json_extract(e.result_json,'$.chainReceipt.gasUsed') AS gas
        FROM review_requests r LEFT JOIN live_review_sessions l ON l.id=r.review_session_id
        LEFT JOIN review_executions e ON e.attempt_id=r.attempt_id
        WHERE r.predict_order_json IS NOT NULL AND json_extract(r.review_state_json,'$.humanReadableReview.order.selection.preparationId')=?
        ORDER BY r.created_at DESC,r.attempt_id DESC`).iterate(page.preparationId) as Iterable<{attempt_id:string;live:string|null;expiry:string;submitted:string|null;gas:string|null}>;
      let gas = 0n, missingGas = 0;
      // Count digest-bound receipt gas across the game. Only orders in the
      // selected rounds require full review, queue and payout reconciliation.
      for (const {attempt_id,live,expiry,submitted,gas:components} of rows) {
        const gasMist = submitted && components ? receiptGasMist(receiptGasSchema.parse(JSON.parse(components))) : null;
        const missing = !!submitted && gasMist === null;
        gas += BigInt(gasMist ?? "0");
        if (missing) missingGas++;
        const round = rounds.find(r => r.expiresAt === expiry);
        if (!round) continue;
        const request = readStoredTransactionRequest(this.db,attempt_id)!, order = request.predictOrder!;
        if (request.account !== account || order.terms.selection.expiresAt !== expiry) throw Error("Inconsistent game order.");
        if (order.evidence.enqueue) round.participation = "confirmed";
        else if (round.participation !== "confirmed" && (request.requestStatus === "outcome_unknown" ||
            request.execution?.status === "success" ||
            !["not_submitted","execution_failed"].includes(order.status))) round.participation = "unknown";
        round.confirmedNetRaw = String(BigInt(round.confirmedNetRaw)+BigInt(order.confirmedNetRaw));
        round.outstandingRiskRaw = String(BigInt(round.outstandingRiskRaw)+BigInt(order.outstandingRiskRaw));
        round.knownGasMist = String(BigInt(round.knownGasMist)+BigInt(gasMist ?? "0"));
        if (missing) round.missingGas++;
        if (round.attemptCount++ < (page.attemptOffset ?? 0)) continue;
        if (round.attempts.length >= GAME_PAGE_SIZE) { round.moreAttempts=true; continue; }
        round.attempts.push({ ...gameAttempt(this.db,request,!imported && !!live,observedAt,wallet),
          gasMist,...orderAmounts(order),
          check:imported ? null : wallet?.orderCheckFor(attempt_id) ?? null });
      }
      return { pageSize:GAME_PAGE_SIZE, preparation, imported:!!imported, observedAt:observedAt.toISOString(), intervals:periods.map(({origin:_,...i}) => i),
        ...this.games.capacity(preparation), knownGasMist:String(gas),missingGas, rounds,nextBefore,
        historyCheck:imported ? null : this.checks.get(this.key(page,origin)) ?? null };
    }).deferred();
  }
}

export const savedPageSchema = z.union([z.strictObject({permission:z.literal(true)}), roundInput,
  z.strictObject({gameOffset:z.int().nonnegative()})]);
export type SavedPage = z.infer<typeof savedPageSchema>;
export type SavedGames = { account:string; expiresAt:string; report?:RoundReport; pageSize?:number;
  games?:(RoundReport["preparation"] & {imported:boolean})[] };

import { roundSpend } from "./predictOrderAccounting.js";
import { openInterval } from "./predictMarkets.js";
import type { OrderSelection } from "../action/predictOrder.js";
import { z } from "zod";
import { orderResultSchema, type OrderResult } from "../action/predictOrderHistory.js";
import { canCheckOrderResult, lookupFailureSchema, receiptObservationSchema, REQUEST_PROGRESS, requestProgress,
  transactionExecutionSummarySchema, transactionRequestStatusSchema, type TransactionRequest } from "./transactionRequest.js";
import type { WalletWorkflow } from "./walletWorkflow.js";
import { readStoredTransactionRequest, storedRequestWork } from "./sqliteTransactionRequest.js";
import type Database from "better-sqlite3";
import { validPredictPrincipal, lossCapacity, orderPreparation, withinOrderLimits, predictPreparationSchema, type PredictPreparation, type PredictPreparationTarget } from "./predictPreparation.js";
import { SettingsConflict } from "./settingsOperation.js";

export type GameWork = Pick<WalletWorkflow,"requestWork"|"requestWorkTime">;
export const gameAttemptSchema = z.strictObject({
  attemptId:z.string(), reviewSessionId:z.string(), transactionDigest:z.string(),
  requestStatus:transactionRequestStatusSchema, reason:z.string().nullable(), requestProgress:z.enum(REQUEST_PROGRESS).nullable(),
  lastObservation:receiptObservationSchema.nullable(), lookupFailure:lookupFailureSchema.nullable(), lookupIssue:z.string().nullable(),
  executionStatus:transactionExecutionSummarySchema.shape.status.nullable(), executionOrigin:transactionExecutionSummarySchema.shape.origin.nullable(),
  canCheckResult:z.boolean(), order:orderResultSchema
});

// The recorded request, current work, digest result and attributed order are independent.
export function gameAttempt(db:Database.Database, request:TransactionRequest, live:boolean, at:Date, wallet?:GameWork) {
  const {attemptId,reviewSessionId,transactionDigest,requestStatus,reason,lastObservation,lookupFailure,execution} = request;
  const owner = wallet?.requestWork(attemptId);
  return { attemptId,reviewSessionId,transactionDigest,requestStatus,reason:reason ?? null,
    requestProgress:requestProgress(requestStatus,owner ?? storedRequestWork(db,attemptId),at) ?? null,
    lastObservation:lastObservation ?? null, lookupFailure:lookupFailure ?? null, lookupIssue:owner?.lookupIssue ?? null,
    executionStatus:execution?.status ?? null,executionOrigin:execution?.origin ?? null,
    canCheckResult:live && canCheckOrderResult(request),order:request.predictOrder! };
}

export const GAME_PAGE_SIZE = 10;
export type GamePage = { preparationId?: string | undefined; gameOffset?: number | undefined; orderOffset?: number | undefined };
type StoredPreparation = PredictPreparation & { imported: number };
export function storedPreparation(row: unknown): StoredPreparation {
  const { rules, imported, ...base } = row as Record<string,unknown>;
  return { ...predictPreparationSchema.parse({ ...base, ...(rules ? {rules:JSON.parse(String(rules))} : {}) }), imported:Number(imported) };
}

export class SqlitePredictPreparations {
  constructor(private readonly db: Database.Database) {}

  list(account: string, page: GamePage = {}): StoredPreparation[] {
    if (page.preparationId) {
      const row = this.latest(account,page.preparationId);
      return row ? [row] : [];
    }
    return (this.db.prepare(`SELECT * FROM predict_preparations AS p WHERE account=?
      AND revision=(SELECT MAX(revision) FROM predict_preparations WHERE preparationId=p.preparationId)
      ORDER BY updatedAt DESC, preparationId LIMIT ? OFFSET ?`).all(account,GAME_PAGE_SIZE,page.gameOffset ?? 0) as unknown[]).map(storedPreparation);
  }

  private latest(account: string, id: string) {
    const row = this.db.prepare("SELECT * FROM predict_preparations WHERE preparationId=? AND account=? ORDER BY revision DESC LIMIT 1")
      .get(id,account);
    return row ? storedPreparation(row) : undefined;
  }

  current(p: Pick<PredictPreparation, "account" | "preparationId" | "revision">) {
    const row = this.latest(p.account, p.preparationId);
    if (!row || row.imported || row.status !== "open" || row.revision !== p.revision) return;
    const { imported: _, ...preparation } = row;
    return preparation;
  }

  // A local projection of reconciled attempts. Only changes in the same write
  // transaction as the request affect capacity. It is rebuilt on import.
  initialize(id: string) {
    this.db.prepare("INSERT INTO predict_game_totals VALUES (?,'0','0')").run(id);
  }

  private totals(id: string) {
    const row = this.db.prepare("SELECT confirmedNetRaw, outstandingRiskRaw FROM predict_game_totals WHERE preparationId=?")
      .get(id) as { confirmedNetRaw:string; outstandingRiskRaw:string } | undefined;
    if (!row) throw Error("Missing game accounting.");
    return row;
  }

  apply(order: OrderResult, prior?: OrderResult) {
    const id = order.terms.preparation.preparationId;
    if (!this.db.inTransaction || prior && prior.terms.preparation.preparationId !== id) throw Error("Invalid game update.");
    const net = BigInt(order.confirmedNetRaw) - BigInt(prior?.confirmedNetRaw ?? "0");
    const risk = BigInt(order.outstandingRiskRaw) - BigInt(prior?.outstandingRiskRaw ?? "0");
    if (!net && !risk) return;
    const totals = this.totals(id);
    const outstanding = BigInt(totals.outstandingRiskRaw) + risk;
    if (outstanding < 0n) throw Error("Inconsistent game exposure.");
    this.db.prepare("UPDATE predict_game_totals SET confirmedNetRaw=?, outstandingRiskRaw=? WHERE preparationId=?")
      .run(String(BigInt(totals.confirmedNetRaw) + net),String(outstanding),id);
  }

  restore(attemptId: string) {
    const order = readStoredTransactionRequest(this.db,attemptId)?.predictOrder;
    if (!order) throw Error("Missing imported order.");
    this.apply(order);
  }

  capacity(p: PredictPreparation) {
    const totals = this.totals(p.preparationId);
    const available = lossCapacity(p.allowanceRaw, BigInt(totals.confirmedNetRaw), BigInt(totals.outstandingRiskRaw));
    return { ...totals, capacityRaw: String(available) };
  }

  ledger(p: PredictPreparation, offset = 0, wallet?: GameWork, at = wallet?.requestWorkTime() ?? new Date()) {
    const rows = this.db.prepare(`SELECT r.attempt_id, l.id AS live FROM review_requests r
      LEFT JOIN live_review_sessions l ON l.id=r.review_session_id
      WHERE r.predict_order_json IS NOT NULL AND json_extract(r.review_state_json,'$.humanReadableReview.order.selection.preparationId')=?
      ORDER BY r.created_at DESC,r.attempt_id DESC LIMIT ? OFFSET ?`)
      .all(p.preparationId,GAME_PAGE_SIZE + 1,offset) as { attempt_id: string; live: string | null }[];
    const orders = rows.slice(0,GAME_PAGE_SIZE).map(({ attempt_id,live }) => {
      const request = readStoredTransactionRequest(this.db,attempt_id)!;
      const order = request.predictOrder!;
      if (order.terms.preparation.account !== p.account) throw Error("Inconsistent game account.");
      return gameAttempt(this.db,request,!!live,at,wallet);
    });
    return { ...this.capacity(p), orders, moreOrders: rows.length > GAME_PAGE_SIZE };
  }

  game(account: string, selection: OrderSelection) {
    const preparation = this.current({ ...selection, account });
    if (!preparation) return;
    const { capacityRaw } = this.capacity(preparation);
    const budget = BigInt(selection.budgetRaw), rules = preparation.rules;
    if (budget > BigInt(capacityRaw)) return;
    let priorSpend = 0n;
    if (rules?.roundLimitRaw != null) {
      // Expenditure is independent of game profit. Count all revisions and both
      // directions, replacing each reservation with its own evidenced cost.
      const attempts = this.db.prepare(`SELECT attempt_id FROM review_requests WHERE predict_order_json IS NOT NULL
        AND json_extract(review_state_json,'$.humanReadableReview.order.selection.preparationId')=?
        AND json_extract(review_state_json,'$.humanReadableReview.order.selection.marketId')=?`)
        .pluck().all(selection.preparationId,selection.marketId) as string[];
      for (const id of attempts) {
        const order = readStoredTransactionRequest(this.db,id)!.predictOrder!;
        priorSpend += roundSpend(order);
      }
    }
    if (!withinOrderLimits(preparation,budget,priorSpend)) return;
    return { preparation: orderPreparation(preparation), capacityRaw };
  }

  proposed(target: PredictPreparationTarget, operationId: string, now: Date) {
    const { change } = target;
    let previous: PredictPreparation | undefined;
    if (change.kind !== "start") {
      const row = this.latest(target.account,change.preparationId);
      if (!row || row.imported || row.status === "ended" || row.revision !== change.revision ||
          change.kind === "resume" && row.status !== "stopped" || change.kind === "stop" && row.status !== "open" ||
          row.wrapperId !== target.wrapperId || row.accountId !== target.accountId)
        throw new SettingsConflict("This game preparation changed or is historical. Read its current setting.");
      const { imported: _, ...prior } = row;
      previous = prior;
    }
    if ("allowanceRaw" in change && !validPredictPrincipal({
      principalRaw: change.kind === "start" ? change.principalRaw : previous!.principalRaw, allowanceRaw: change.allowanceRaw
    })) throw new SettingsConflict("Starting principal must be positive and allowed loss cannot exceed it.");
    const rules = ("rules" in change && change.rules) || previous?.rules;
    const next = predictPreparationSchema.parse({
      ...(rules ? {rules} : {}),
      preparationId: change.kind === "start" ? operationId : change.preparationId,
      account: target.account, wrapperId: target.wrapperId, accountId: target.accountId,
      principalRaw: change.kind === "start" ? change.principalRaw : previous!.principalRaw,
      retainedRaw: change.kind === "start" ? change.retainedRaw : (change.kind === "update" && change.retainedRaw) || previous!.retainedRaw,
      allowanceRaw: "allowanceRaw" in change ? change.allowanceRaw : previous!.allowanceRaw,
      revision: (previous?.revision ?? 0) + 1, status: change.kind === "end" ? "ended" :
        change.kind === "stop" ? "stopped" : change.kind === "update" ? previous!.status : "open",
      updatedAt: now.toISOString()
    });
    return { previous, next };
  }

  confirm(target: PredictPreparationTarget, operationId: string, now: Date) {
    return this.db.transaction(() => {
      const { next } = this.proposed(target, operationId, now);
      this.db.prepare(`INSERT INTO predict_preparations
        (preparationId,account,wrapperId,accountId,principalRaw,allowanceRaw,retainedRaw,revision,status,updatedAt,imported,rules)
        VALUES (@preparationId,@account,@wrapperId,@accountId,@principalRaw,@allowanceRaw,@retainedRaw,@revision,@status,@updatedAt,0,@rules)`).run({...next,rules:next.rules ? JSON.stringify(next.rules) : null});
      if (next.status === "open") openInterval(this.db,next);
      if (next.revision === 1) this.initialize(next.preparationId);
      return next;
    }).immediate();
  }
}

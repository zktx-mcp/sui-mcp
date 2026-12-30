import type { OrderResult } from "../action/predictOrderHistory.js";
import type { OrderSelection } from "../action/predictOrder.js";
import { canCheckOrderResult } from "./transactionRequest.js";
import { readStoredTransactionRequest } from "./sqliteTransactionRequest.js";
import type Database from "better-sqlite3";
import { predictPreparationSchema, type PredictPreparation, type PredictPreparationTarget } from "./predictPreparation.js";
import { SettingsConflict } from "./settingsOperation.js";

export const GAME_PAGE_SIZE = 10;
export type GamePage = { preparationId?: string | undefined; gameOffset?: number | undefined; orderOffset?: number | undefined };
type StoredPreparation = PredictPreparation & { imported: number };
export class SqlitePredictPreparations {
  constructor(private readonly db: Database.Database) {}

  list(account: string, page: GamePage = {}): StoredPreparation[] {
    if (page.preparationId) {
      const row = this.latest(account,page.preparationId);
      return row ? [row] : [];
    }
    return this.db.prepare(`SELECT * FROM predict_preparations AS p WHERE account=?
      AND revision=(SELECT MAX(revision) FROM predict_preparations WHERE preparationId=p.preparationId)
      ORDER BY updatedAt DESC, preparationId LIMIT ? OFFSET ?`).all(account,GAME_PAGE_SIZE,page.gameOffset ?? 0) as StoredPreparation[];
  }

  private latest(account: string, id: string) {
    return this.db.prepare("SELECT * FROM predict_preparations WHERE preparationId=? AND account=? ORDER BY revision DESC LIMIT 1")
      .get(id,account) as StoredPreparation | undefined;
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

  private capacity(p: PredictPreparation) {
    const totals = this.totals(p.preparationId);
    const available = BigInt(p.allowanceRaw) + BigInt(totals.confirmedNetRaw) - BigInt(totals.outstandingRiskRaw);
    return { ...totals, capacityRaw: String(available > 0n ? available : 0n) };
  }

  ledger(p: PredictPreparation, offset = 0) {
    const rows = this.db.prepare(`SELECT r.attempt_id, l.id AS live FROM review_requests r
      LEFT JOIN live_review_sessions l ON l.id=r.review_session_id
      WHERE r.predict_order_json IS NOT NULL AND json_extract(r.review_state_json,'$.humanReadableReview.order.selection.preparationId')=?
      ORDER BY r.created_at DESC,r.attempt_id DESC LIMIT ? OFFSET ?`)
      .all(p.preparationId,GAME_PAGE_SIZE + 1,offset) as { attempt_id: string; live: string | null }[];
    const orders = rows.slice(0,GAME_PAGE_SIZE).map(({ attempt_id,live }) => {
      const request = readStoredTransactionRequest(this.db,attempt_id)!;
      const order = request.predictOrder!;
      if (order.terms.preparation.account !== p.account) throw Error("Inconsistent game account.");
      return { attemptId: attempt_id, reviewSessionId: request.reviewSessionId, transactionDigest: request.transactionDigest,
        requestStatus: request.requestStatus, executionOrigin: request.execution?.origin ?? null,
        canCheckResult: !!live && canCheckOrderResult(request), order };
    });
    return { ...this.capacity(p), orders, moreOrders: rows.length > GAME_PAGE_SIZE };
  }

  game(account: string, selection: OrderSelection) {
    const preparation = this.current({ ...selection, account });
    if (!preparation) return;
    const { capacityRaw } = this.capacity(preparation);
    if (BigInt(selection.budgetRaw) > BigInt(capacityRaw)) return;
    return { preparation, capacityRaw };
  }

  proposed(target: PredictPreparationTarget, operationId: string, now: Date) {
    const { change } = target;
    let previous: PredictPreparation | undefined;
    if (change.kind !== "start") {
      previous = this.current({ account: target.account, preparationId: change.preparationId, revision: change.revision });
      if (!previous ||
          previous.wrapperId !== target.wrapperId || previous.accountId !== target.accountId) {
        throw new SettingsConflict("This game preparation changed or is historical. Read its current setting.");
      }
    }
    if (change.kind !== "end" && (BigInt(change.allowanceRaw) > BigInt(change.kind === "start" ? change.principalRaw : previous!.principalRaw) ||
        change.kind === "start" && change.principalRaw === "0")) throw new SettingsConflict("Starting principal must be positive and allowed loss cannot exceed it.");
    const next = predictPreparationSchema.parse({
      preparationId: change.kind === "start" ? operationId : change.preparationId,
      account: target.account, wrapperId: target.wrapperId, accountId: target.accountId,
      principalRaw: change.kind === "start" ? change.principalRaw : previous!.principalRaw,
      retainedRaw: change.kind === "start" ? change.retainedRaw : (change.kind === "update" && change.retainedRaw) || previous!.retainedRaw,
      allowanceRaw: change.kind === "end" ? previous!.allowanceRaw : change.allowanceRaw,
      revision: (previous?.revision ?? 0) + 1, status: change.kind === "end" ? "ended" : "open",
      updatedAt: now.toISOString()
    });
    return { previous, next };
  }

  confirm(target: PredictPreparationTarget, operationId: string, now: Date) {
    return this.db.transaction(() => {
      const { next } = this.proposed(target, operationId, now);
      this.db.prepare(`INSERT INTO predict_preparations
        (preparationId,account,wrapperId,accountId,principalRaw,allowanceRaw,retainedRaw,revision,status,updatedAt,imported)
        VALUES (@preparationId,@account,@wrapperId,@accountId,@principalRaw,@allowanceRaw,@retainedRaw,@revision,@status,@updatedAt,0)`).run(next);
      if (next.revision === 1) this.initialize(next.preparationId);
      return next;
    }).immediate();
  }
}

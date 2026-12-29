import type Database from "better-sqlite3";
import { predictPreparationSchema, type PredictPreparation, type PredictPreparationTarget } from "./predictPreparation.js";
import { SettingsConflict } from "./settingsOperation.js";

type StoredPreparation = PredictPreparation & { imported: number };
export class SqlitePredictPreparations {
  constructor(private readonly db: Database.Database) {}

  list(account: string): StoredPreparation[] {
    return this.db.prepare("SELECT * FROM predict_preparations WHERE account=? ORDER BY updatedAt DESC, preparationId").all(account) as StoredPreparation[];
  }

  proposed(target: PredictPreparationTarget, operationId: string, now: Date) {
    const { change } = target;
    let previous: StoredPreparation | undefined;
    if (change.kind !== "start") {
      previous = this.db.prepare("SELECT * FROM predict_preparations WHERE preparationId=? AND account=?").get(change.preparationId, target.account) as StoredPreparation | undefined;
      if (!previous || previous.imported || previous.status !== "open" || previous.revision !== change.revision ||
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
      allowanceRaw: change.kind === "end" ? previous!.allowanceRaw : change.allowanceRaw,
      revision: (previous?.revision ?? 0) + 1, status: change.kind === "end" ? "ended" : "open",
      updatedAt: now.toISOString()
    });
    return { previous, next };
  }

  confirm(target: PredictPreparationTarget, operationId: string, now: Date) {
    const { next } = this.proposed(target, operationId, now);
    if (target.change.kind === "start") {
      this.db.prepare(`INSERT INTO predict_preparations
        (preparationId,account,wrapperId,accountId,principalRaw,allowanceRaw,revision,status,updatedAt,imported)
        VALUES (@preparationId,@account,@wrapperId,@accountId,@principalRaw,@allowanceRaw,@revision,@status,@updatedAt,0)`).run(next);
    } else {
      this.db.prepare(`UPDATE predict_preparations SET allowanceRaw=?, revision=?, status=?,updatedAt=?
        WHERE preparationId=?`).run(next.allowanceRaw, next.revision, next.status, next.updatedAt, next.preparationId);
    }
    return next;
  }
}

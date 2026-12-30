import { expirySchema, ordered } from "../read/predictObservation.js";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { SqliteDatabase } from "../activity/sqliteActivityStoreTypes.js";
import type { PredictOrderTerms } from "../action/predictOrder.js";
import type { OrderEvidence } from "../action/predictOrderHistory.js";
import { makeCanonicalRawU64StringSchema } from "../numeric/rawU64.js";
import type { PredictPreparation } from "./predictPreparation.js";
import { readStoredTransactionRequest } from "./sqliteTransactionRequest.js";

const raw = makeCanonicalRawU64StringSchema("Predict observation");
const ledgerMs = raw.refine(v => Number(v) > 0 && Number(v) < 253402300740000);
const stamp = z.strictObject({ checkpoint: raw, ledgerMs });
export const observedInterval = z.strictObject({ preparationId: z.uuid(), revision: z.int().positive(),
  firstStamp: stamp.nullable(), lastStamp: stamp.nullable() });
export const intervalSchema = observedInterval.extend({origin:z.uuid()}).refine(i => i.firstStamp && i.lastStamp ?
    ordered(i.firstStamp,i.lastStamp) : i.firstStamp === i.lastStamp);
export type Interval = z.infer<typeof intervalSchema>;
const coordinate = { expiresAt: expirySchema, checkpoint: raw,
  registryRead: z.strictObject({ start:stamp, endLedgerMs:ledgerMs }).optional() };
export const marketSchema = z.discriminatedUnion("kind", [
  z.strictObject({ ...coordinate, kind: z.enum(["absent","longer"]) }),
  z.strictObject({ ...coordinate, kind: z.literal("market"), marketId: z.string().regex(/^0x[0-9a-f]{64}$/),
    referenceRaw: raw.nullable(), tickSize: raw.refine(v => v !== "0"), priceRaw: raw.nullable() })
]).refine(m => !m.registryRead || (ordered(m.registryRead.start,{checkpoint:m.checkpoint,ledgerMs:m.registryRead.endLedgerMs}) &&
  (m.kind !== "market" || m.priceRaw === null || Number(m.registryRead.endLedgerMs) >= Date.parse(m.expiresAt))))
  .refine(m => m.kind !== "market" || m.referenceRaw === null ||
  (/^\d+$/.test(m.referenceRaw) && /^[1-9]\d*$/.test(m.tickSize) && BigInt(m.referenceRaw) % BigInt(m.tickSize) === 0n));
export type MarketFact = z.infer<typeof marketSchema>;
export const marketRecordSchema = z.strictObject({ origin: z.uuid(), data: marketSchema });
export type MarketRecord = z.infer<typeof marketRecordSchema>;
export type ClockRead = () => Promise<{ time: bigint; checkpoint: bigint }>;
type DbInterval = Omit<Interval,"firstStamp"|"lastStamp"> & { firstStamp:string|null; lastStamp:string|null };

export function intervals(db: SqliteDatabase, id?: string) {
  const query = "SELECT * FROM predict_intervals" + (id ? " WHERE preparationId=?" : "") + " ORDER BY preparationId,revision";
  return (db.prepare(query).all(...(id ? [id] : [])) as DbInterval[]).map(i => intervalSchema.parse({ ...i,
    firstStamp: i.firstStamp && JSON.parse(i.firstStamp), lastStamp: i.lastStamp && JSON.parse(i.lastStamp) }));
}

export function insertInterval(db: SqliteDatabase, i: Interval) {
  db.prepare("INSERT INTO predict_intervals VALUES (?,?,?,?,?)").run(i.preparationId,i.revision,i.origin,
    i.firstStamp && JSON.stringify(i.firstStamp), i.lastStamp && JSON.stringify(i.lastStamp));
}

export function openInterval(db: SqliteDatabase, p: PredictPreparation) {
  const local = db.prepare(`SELECT origin FROM predict_intervals JOIN predict_preparations USING(preparationId,revision)
    WHERE imported=0 LIMIT 1`).get() as { origin: string } | undefined;
  insertInterval(db,{ preparationId:p.preparationId, revision:p.revision, origin:local?.origin ?? randomUUID(), firstStamp:null,lastStamp:null });
}

// Only a stamp bracketed by two reads of the same open revision can extend coverage.
export async function observeBoundary(db: SqliteDatabase, p: PredictPreparation, clock?: ClockRead, ensureCurrent?:()=>void):
  Promise<"closed"|"unavailable"|"not_saved"|"saved"|"unchanged"> {
  if (p.status !== "open") return "closed";
  if (!clock) return "unavailable";
  const current = () => db.prepare(`SELECT revision FROM predict_preparations WHERE preparationId=? AND account=? AND imported=0
    ORDER BY revision DESC LIMIT 1`).pluck().get(p.preparationId,p.account) === p.revision;
  if (!current()) return "closed";
  const observed = await clock().catch(() => undefined);
  if (!observed) return "unavailable";
  const next = stamp.parse({ ledgerMs:String(observed.time), checkpoint:String(observed.checkpoint) });
  ensureCurrent?.();
  try {
    return db.transaction(() => {
      if (!current()) return "closed" as const;
      const rows = intervals(db,p.preparationId);
      const last = rows.findLast(i => i.lastStamp)?.lastStamp;
      if (last && !ordered(last,next)) return "unavailable" as const;
      if (last?.checkpoint === next.checkpoint && rows.at(-1)?.lastStamp) return "unchanged" as const;
      db.prepare("UPDATE predict_intervals SET firstStamp=coalesce(firstStamp,?),lastStamp=? WHERE preparationId=? AND revision=?")
        .run(JSON.stringify(next),JSON.stringify(next),p.preparationId,p.revision);
      return "saved" as const;
    }).immediate();
  } catch { return "not_saved"; }
}

export function originFor(db: SqliteDatabase, t: PredictOrderTerms) {
  const origin = db.prepare("SELECT origin FROM predict_intervals WHERE preparationId=? AND revision=?").pluck()
    .get(t.preparation.preparationId,t.preparation.revision);
  if (typeof origin !== "string") throw Error("Missing game interval.");
  return origin;
}

export function marketAt(db: SqliteDatabase, origin:string, expiry:string) {
  const data = db.prepare("SELECT data FROM predict_markets WHERE origin=? AND expiresAt=?").pluck().get(origin,expiry);
  return data ? marketSchema.parse(JSON.parse(String(data))) : undefined;
}

export function admittedMarket(t: PredictOrderTerms): MarketFact {
  const { expiresAt, marketId, referenceRaw } = t.selection;
  return { kind:"market", expiresAt, marketId, referenceRaw, tickSize:t.tickSize, checkpoint:t.checkpoint, priceRaw:null };
}

export function projectOrder(t: PredictOrderTerms, evidence: OrderEvidence, market: MarketFact | undefined, success: boolean): OrderEvidence {
  if (evidence.settlement || market?.kind !== "market" || market.marketId !== t.selection.marketId ||
      market.expiresAt !== t.selection.expiresAt || market.tickSize !== t.tickSize || market.referenceRaw !== t.selection.referenceRaw ||
      BigInt(market.checkpoint) < BigInt(t.checkpoint)) throw Error("Invalid market binding.");
  if (!success || market.priceRaw === null) return evidence;
  const { kind: _, registryRead: _read, ...facts } = market;
  return { ...evidence, settlement:{ ...facts, referenceRaw:market.referenceRaw, priceRaw:market.priceRaw } };
}

export function insertMarket(db: SqliteDatabase, { origin,data }: MarketRecord) {
  db.prepare("INSERT INTO predict_markets VALUES (?,?,?)").run(origin,data.expiresAt,JSON.stringify(data));
}

export function matchesObservation(m:MarketFact,decision:{marketId:string|null;referenceRaw:string|null}) {
  return !decision.marketId || m.kind==="absent" || m.kind==="market" && m.marketId===decision.marketId &&
    (!m.referenceRaw || !decision.referenceRaw || m.referenceRaw===decision.referenceRaw);
}

// A settlement is immutable. A later observation may fill a missing reference
// or price. Check all existing event streams before the transaction can commit.
export function mergeMarket(db: SqliteDatabase, origin:string, input: MarketFact, admission = false) {
  if (!db.inTransaction) throw Error("Market update needs a transaction.");
  const data = marketSchema.parse(input);
  const decisions = db.prepare(`SELECT data FROM predict_decisions JOIN predict_intervals USING(preparationId,revision)
    WHERE origin=? AND expiresAt=?`).pluck().all(origin,data.expiresAt) as string[];
  if (decisions.some(d => !matchesObservation(data,JSON.parse(d)))) throw Error("Conflicting strategy market.");
  const old = marketAt(db,origin,data.expiresAt);
  if (!old) { insertMarket(db,{origin,data}); return true; }
  // Absence describes a registry read at its checkpoint. An expiry slot
  // can be registered after that read, but a verified identity cannot change.
  if (old.kind !== data.kind && (old.kind !== "absent" || BigInt(data.checkpoint) <= BigInt(old.checkpoint)))
    throw Error("Conflicting registry observation.");
  if (old.kind === "market" && data.kind === "market") {
    if (old.marketId !== data.marketId || old.tickSize !== data.tickSize ||
        old.referenceRaw !== null && old.referenceRaw !== data.referenceRaw ||
        old.priceRaw !== null && old.priceRaw !== data.priceRaw) throw Error("Conflicting market observation.");
    if (old.priceRaw !== null && old.referenceRaw !== null) return false;
  }
  if (BigInt(old.checkpoint) > BigInt(data.checkpoint)) {
    if (admission && old.kind === "market" && old.referenceRaw !== null) return false;
    throw Error("Stale market observation.");
  }
  if (JSON.stringify(old) === JSON.stringify(data)) return false;
  db.prepare("UPDATE predict_markets SET data=? WHERE origin=? AND expiresAt=?").run(JSON.stringify(data),origin,data.expiresAt);
  if (data.kind === "market" && data.priceRaw !== null) {
    const rows = db.prepare(`SELECT r.attempt_id FROM review_requests r JOIN predict_intervals i
      ON i.preparationId=json_extract(r.review_state_json,'$.humanReadableReview.order.selection.preparationId')
      AND i.revision=json_extract(r.review_state_json,'$.humanReadableReview.order.selection.revision')
      WHERE i.origin=? AND r.predict_order_json IS NOT NULL
      AND json_extract(r.review_state_json,'$.humanReadableReview.order.selection.marketId')=?`).all(origin,data.marketId) as {attempt_id:string}[];
    for (const row of rows) if (!readStoredTransactionRequest(db,row.attempt_id)?.predictOrder) throw Error("Missing game order.");
  }
  return true;
}

export function openSpans(periods:Interval[]) {
  const spans:{start:number;end:number}[] = [];
  let previous = 0, active:typeof spans[number]|undefined;
  for (const i of periods) {
    if (i.revision !== previous+1) active = undefined;
    previous = i.revision;
    if (!i.firstStamp || !i.lastStamp) continue;
    if (!active) {
      active = { start:Number(i.firstStamp.ledgerMs),end:0 };
      spans.push(active);
    }
    active.end = Number(i.lastStamp.ledgerMs);
  }
  return spans;
}

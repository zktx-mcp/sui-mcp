import { expirySchema } from "../read/predictObservation.js";
import { z } from "zod";
import { makeCanonicalRawU64StringSchema } from "../numeric/rawU64.js";
import { suiTransactionDigestSchema as digest } from "../suiAddress.js";
import { orderTermsSchema } from "./predictOrder.js";

const raw = makeCanonicalRawU64StringSchema("Predict record");
const id = z.string().regex(/^0x[0-9a-f]{64}$/);
const orderId = z.string().regex(/^[1-9]\d{0,77}$/).refine(v => /^\d{1,78}$/.test(v) && BigInt(v) < 1n << 256n);
const position = { digest, checkpoint: raw, transactionIndex: raw, eventIndex: z.int().nonnegative(),
  accountId: id, marketId: id, recordId: raw, timestampMs: raw };
export const orderEnqueueSchema = z.strictObject({ ...position, transactionIndex: raw.optional(), kind: z.literal("OrderEnqueued"), sender: id, withdrawalIndex: z.int().nonnegative(),
  withdrawnRaw: raw, budgetRaw: raw, feeRaw: raw, lowerTick: raw, higherTick: raw, maxCostRaw: raw, minQuantityRaw: raw,
  placedAtMs: raw, tauMs: raw, cutoffMs: raw });
export const queueFactSchema = z.discriminatedUnion("kind", [
  z.strictObject({ ...position, kind: z.literal("QueuedOrderFilled"), orderId, quantityRaw: raw, amountRaw: raw,
    feeRaw: raw, tradingFeeRaw: raw, referralFeeRaw: raw, builderFeeRaw: raw, impactRaw: raw, subsidyRaw: raw, tauMs: raw }),
  z.strictObject({ ...position, kind: z.literal("QueuedOrderRefunded"), reason: z.int().min(0).max(255), escrowReturnedRaw: raw, feeReturnedRaw: raw }),
  z.strictObject({ ...position, kind: z.enum(["RecordFundsParked","RecordFundsClaimed"]), receiveAddress: id, amountRaw: raw }),
  z.strictObject({ ...position, kind: z.enum(["OpenRecordSettled","OpenRecordPayoutSkipped"]), orderId, payoutRaw: raw }),
  z.strictObject({ ...position, kind: z.literal("position_moved"), sourceRecordId: raw, orderId })
]);
export type QueueFact = z.infer<typeof queueFactSchema>;
export const orderEvidenceSchema = z.strictObject({
  clientClickAt: z.iso.datetime().optional(), signingRequestedAt: z.iso.datetime().optional(), walletRespondedAt: z.iso.datetime().optional(),
  settlement: z.strictObject({ marketId: id, expiresAt: expirySchema, referenceRaw: raw, tickSize: raw, priceRaw: raw, checkpoint: raw }).optional(),
  balanceAfter: z.strictObject({ wrapperId: id, availableRaw: raw, ledgerMs: raw, checkpoint: raw }).optional(),
  enqueue: orderEnqueueSchema.optional(), observedTip: raw.optional(), throughCheckpoint: raw.optional(), events: z.array(queueFactSchema)
});
export type OrderEvidence = z.infer<typeof orderEvidenceSchema>;
// Observation outcomes belong to one explicit invocation. They never override saved evidence.
export const orderCheckSchema = z.strictObject({
  tip: z.enum(["unavailable","observed"]),
  placement: z.enum(["not_checked","stored","observed","unavailable"]),
  queue: z.enum(["not_checked","terminal","through_tip","more_available","incomplete"]),
  market: z.enum(["not_checked","stored","pending","observed","unavailable"]),
  balance: z.enum(["not_checked","observed","unavailable"]),
  persistence: z.enum(["unchanged","saved","not_saved"])
});
export type OrderCheck = z.infer<typeof orderCheckSchema>;
export function unavailableOrderCheck(): OrderCheck {
  return { tip:"unavailable", placement:"not_checked", queue:"not_checked", market:"not_checked",
    balance:"not_checked", persistence:"unchanged" };
}

export const orderResultSchema = z.strictObject({
  terms: orderTermsSchema, evidence: orderEvidenceSchema,
  status: z.enum(["approval_pending","not_submitted","execution_unknown","execution_failed","enqueue_unconfirmed",
    "queued","filled","refunded","payment_skipped","settled","position_moved"]),
  outcome: z.enum(["UP","DOWN"]).nullable(), won: z.boolean().nullable(),
  escrowDebitRaw: raw.nullable(), fillCostRaw: raw.nullable(), retainedFeeRaw: raw.nullable(),
  changeRaw: raw.nullable(), refundRaw: raw.nullable(), payoutRaw: raw.nullable(), parkedRaw: raw.nullable(),
  confirmedNetRaw: z.string().regex(/^(0|-?[1-9]\d*)$/), outstandingRiskRaw: raw
});
export type OrderResult = z.infer<typeof orderResultSchema>;

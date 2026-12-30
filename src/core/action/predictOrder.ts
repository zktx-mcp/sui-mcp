import { expirySchema } from "../read/predictObservation.js";
import { z } from "zod";
import { makeCanonicalRawU64StringSchema } from "../numeric/rawU64.js";
import { predictAccountIdentity } from "../read/predictAccountIdentity.js";
import { predictDeployment } from "../read/predictDeployment.js";
import { displayPredictUsdc, predictUsdc } from "../read/predictUnits.js";
import { orderPreparationSchema, withinOrderLimits } from "../session/predictPreparation.js";
import type { HumanReadableReviewSummary, ReviewState } from "./types.js";

export const PREDICT_ORDER = { adapterId: "deepbook_predict_order", actionKind: "predict_order", protocol: "deepbook" } as const;
const raw = makeCanonicalRawU64StringSchema("order amount");
const address = z.string().regex(/^0x[0-9a-f]{64}$/);
export const orderSelectionSchema = z.strictObject({
  preparationId: z.uuid(), revision: z.int().positive(), marketId: address, expiresAt: expirySchema,
  referenceRaw: raw, side: z.enum(["UP","DOWN"]), budgetRaw: raw, slippageBps: z.int().min(0).max(9999)
});
export type OrderSelection = z.infer<typeof orderSelectionSchema>;
const lot = BigInt(predictDeployment.positionLotSize);
export function minimumWinningQuantity(quantity: bigint, bps: number) {
  const denominator = lot * 10000n;
  return lot * ((quantity * BigInt(10000 - bps) + denominator - 1n) / denominator);
}
export const orderTermsSchema = z.strictObject({
  route: z.literal("wallet_connect"), selection: orderSelectionSchema, preparation: orderPreparationSchema,
  queueId: address, tickSize: raw, lowerTick: raw, higherTick: raw,
  balanceRaw: raw, capacityRaw: z.string().regex(/^(0|[1-9]\d*)$/), feeRaw: raw, maxCostRaw: raw, minQuantityRaw: raw,
  ledgerMs: raw, checkpoint: raw, cutoffMs: raw, delayMs: raw, tauMs: raw, approvalDeadline: z.iso.datetime(),
  quote: z.strictObject({ quantity: raw, premium: raw, tradingFee: raw, subsidy: raw, builderFee: raw, penalty: raw, impact: raw, cost: raw })
}).refine(t => {
  try {
    const p = t.preparation, s = t.selection, q = t.quote, identity = predictAccountIdentity(p.account);
    const budget = BigInt(s.budgetRaw), cost = BigInt(t.maxCostRaw), quantity = BigInt(q.quantity);
    return p.status === "open" && withinOrderLimits(p, budget) && p.wrapperId === identity.wrapperId && p.accountId === identity.accountId &&
      s.preparationId === p.preparationId && s.revision === p.revision && BigInt(s.referenceRaw) > 0n &&
      BigInt(t.tickSize) > 0n && budget <= BigInt(t.capacityRaw) && budget + BigInt(p.retainedRaw) <= BigInt(t.balanceRaw) &&
      cost > 0n && cost + BigInt(t.feeRaw) === budget && BigInt(q.cost) <= cost && BigInt(q.cost) > 0n &&
      BigInt(q.cost) === BigInt(q.premium) + BigInt(q.tradingFee) - BigInt(q.subsidy) + BigInt(q.builderFee) + BigInt(q.penalty) + BigInt(q.impact) &&
      quantity > 0n && quantity % lot === 0n && BigInt(t.minQuantityRaw) === minimumWinningQuantity(quantity,s.slippageBps) &&
      BigInt(t.ledgerMs) >= BigInt(Date.parse(s.expiresAt)) - 60000n &&
      BigInt(t.ledgerMs) + BigInt(t.delayMs) < BigInt(t.cutoffMs) && BigInt(t.tauMs) < BigInt(t.cutoffMs) &&
      BigInt(t.cutoffMs) <= BigInt(Date.parse(s.expiresAt));
  } catch { return false; }
}, "Order terms do not match the selected account, game, quote or limits.");
export type PredictOrderTerms = z.infer<typeof orderTermsSchema>;
export function orderHumanReview(order: PredictOrderTerms, digest: string, evaluatedAt: string): HumanReadableReviewSummary {
  const { preparation: p, selection: s } = order;
  return { kind: "predict_order_review", order,
    proposedAction: { ...PREDICT_ORDER, network: "sui:mainnet", title: "Queue BTC " + s.side + " · 1 minute",
      summary: "Spend up to " + displayPredictUsdc(s.budgetRaw) + " USDC including fees. Winning payout floor on fill " + displayPredictUsdc(order.minQuantityRaw) + " USDC." },
    recipients: [{ role: "connected_account", address: p.account }, { role: "output_recipient", address: p.wrapperId }],
    evidenceUsed: [{ id: "transaction_digest", label: "Reviewed transaction", source: "digest_commitment", summary: digest }],
    freshness: { status: "current", evaluatedAt, expiresAt: order.approvalDeadline, reason: "Ledger pricing window and review expiry" },
    blockingChecks: [], missingEvidence: [], requiredUserChoices: [{ id: "wallet_authorization", label: "Wallet signature", reason: "Approve this one order in your wallet." }],
    unsupportedClaims: [{ id: "payment", label: "Conditional payout", reason: "Enqueueing proves neither fill nor payment. A refund may retain the order fee." }] };
}
export function orderMinimum(t: PredictOrderTerms, digest: string) {
  return { status: "required_and_verified", quoteEvidenceId: digest, quoteEvidenceClaimId: "order_minimum",
    policyEvidenceClaimId: "order_tolerance", maxSlippageSource: "action_request", maxSlippageBps: t.selection.slippageBps,
    policySource: "adapter_policy_from_quote_evidence", minOutRaw: t.minQuantityRaw,
    enforcement: { method: "enqueue_exact_cost_min_quantity_on_win", transactionDigest: digest, commandIndex: 9,
      coinType: predictUsdc, recipient: t.preparation.wrapperId, raw: t.minQuantityRaw } } as const;
}
export function reviewedOrder(state: ReviewState | undefined) {
  const human = state?.humanReadableReview;
  return human?.kind === "predict_order_review" ? human.order : undefined;
}

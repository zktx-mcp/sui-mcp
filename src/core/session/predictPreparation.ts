import { displayPredictUsdc } from "../read/predictUnits.js";
import { z } from "zod";
import { makeCanonicalRawU64StringSchema } from "../numeric/rawU64.js";
const canonicalAddress = z.string().regex(/^0x[0-9a-f]{64}$/);

const raw = makeCanonicalRawU64StringSchema("USDC");
const instruction = z.string().min(1).max(1000).refine(text => text.trim().length > 0);
const limits = z.strictObject({ orderLimitRaw: raw.nullable(), roundLimitRaw: raw.nullable() });
const rules = limits.extend({
  strategy: z.strictObject({
    instructions: instruction, discretion: instruction,
    slippageBps: z.int().min(0).max(9999).nullable().describe("Null only when the person explicitly delegates payout tolerance.")
  }).nullable()
}).optional();
const preparation = z.strictObject({
  preparationId: z.uuid(),
  account: canonicalAddress,
  wrapperId: canonicalAddress,
  accountId: canonicalAddress,
  principalRaw: raw,
  allowanceRaw: raw,
  retainedRaw: raw,
  revision: z.int().positive().safe(),
  status: z.enum(["open", "stopped", "ended"]),
  updatedAt: z.iso.datetime()
}).refine(record => /^\d+$/.test(record.principalRaw) && /^\d+$/.test(record.allowanceRaw) && BigInt(record.principalRaw) > 0n && BigInt(record.allowanceRaw) <= BigInt(record.principalRaw),
  "Allowed loss must be within the selected starting principal.");
export const predictPreparationSchema = preparation.safeExtend({ rules });
export type PredictPreparation = z.infer<typeof predictPreparationSchema>;

// Transaction history carries the binding and enforceable limits. Strategy
// instructions and delegation belong to the confirmed game revision alone.
export const orderPreparationSchema = preparation.safeExtend({ rules: limits.optional() });
export type OrderPreparation = z.infer<typeof orderPreparationSchema>;
export function orderPreparation({ rules, ...game }: PredictPreparation): OrderPreparation {
  return rules ? { ...game, rules: { orderLimitRaw: rules.orderLimitRaw, roundLimitRaw: rules.roundLimitRaw } } : game;
}

export function withinOrderLimits({ rules }: OrderPreparation, budget: bigint, priorSpend = 0n) {
  return budget > 0n && (rules?.orderLimitRaw == null || budget <= BigInt(rules.orderLimitRaw)) &&
    (rules?.roundLimitRaw == null || priorSpend + budget <= BigInt(rules.roundLimitRaw));
}

export const predictPreparationChangeSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("start"), rules, principalRaw: raw, allowanceRaw: raw, retainedRaw: raw }),
  z.strictObject({ kind: z.literal("update"), rules, preparationId: z.uuid(), revision: z.int().positive(), allowanceRaw: raw, retainedRaw: raw.optional() }),
  z.strictObject({ kind: z.enum(["stop","resume","end"]), preparationId: z.uuid(), revision: z.int().positive() })
]);
export type PredictPreparationChange = z.infer<typeof predictPreparationChangeSchema>;

export const predictPreparationTargetSchema = z.strictObject({
  connectionId: z.string().min(1),
  account: canonicalAddress,
  wrapperId: canonicalAddress,
  accountId: canonicalAddress,
  change: predictPreparationChangeSchema
});
export type PredictPreparationTarget = z.infer<typeof predictPreparationTargetSchema>;

export function predictBudgetDisplay({ principalRaw, allowanceRaw, retainedRaw }: Pick<PredictPreparation, "retainedRaw" | "principalRaw" | "allowanceRaw">) {
  return { retainedUsdc: displayPredictUsdc(retainedRaw), startingPrincipalUsdc: displayPredictUsdc(principalRaw), allowedLossUsdc: displayPredictUsdc(allowanceRaw),
    remainingBaselineUsdc: displayPredictUsdc(String(BigInt(principalRaw) - BigInt(allowanceRaw))) };
}

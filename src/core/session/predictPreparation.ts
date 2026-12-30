import { displayPredictUsdc } from "../read/predictUnits.js";
import { z } from "zod";
import { makeCanonicalRawU64StringSchema } from "../numeric/rawU64.js";
const canonicalAddress = z.string().regex(/^0x[0-9a-f]{64}$/);

const raw = makeCanonicalRawU64StringSchema("USDC");
export const predictPreparationSchema = z.strictObject({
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
export type PredictPreparation = z.infer<typeof predictPreparationSchema>;

export const predictPreparationChangeSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("start"), principalRaw: raw, allowanceRaw: raw, retainedRaw: raw }),
  z.strictObject({ kind: z.literal("update"), preparationId: z.uuid(), revision: z.int().positive(), allowanceRaw: raw, retainedRaw: raw.optional() }),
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

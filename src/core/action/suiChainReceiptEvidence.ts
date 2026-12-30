import { fundingEventSchema, fundingReconciliationSchema } from "./predictFunding.js";
import { z } from "zod";
import { makeCanonicalRawU64StringSchema, makeSignedRawIntegerStringSchema, parseSignedRawInteger } from "../numeric/rawU64.js";
import { normalizeCoinType } from "../read/coinMetadata.js";
import { suiAddressStringSchema, suiTransactionDigestSchema } from "../suiAddress.js";

export const SUI_CHAIN_RECEIPT_REQUIRED_INCLUDE = [
  "transaction",
  "effects",
  "balanceChanges",
  "objectTypes"
] as const;

export type SuiChainReceiptIncludeField = (typeof SUI_CHAIN_RECEIPT_REQUIRED_INCLUDE)[number];

const isoUtcStringSchema = z.string().refine((value) => {
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString() === value;
}, "Expected ISO 8601 UTC timestamp");

const suiChainReceiptIncludeFieldSchema = z.enum(SUI_CHAIN_RECEIPT_REQUIRED_INCLUDE);

const suiChainReceiptIncludeSchema = z.array(suiChainReceiptIncludeFieldSchema)
  .length(SUI_CHAIN_RECEIPT_REQUIRED_INCLUDE.length)
  .superRefine((include, ctx) => {
    for (const field of SUI_CHAIN_RECEIPT_REQUIRED_INCLUDE) {
      if (!include.includes(field)) {
        ctx.addIssue({
          code: "custom",
          path: [],
          message: `chain receipt include is missing '${field}'`
        });
      }
    }
    if (new Set(include).size !== include.length) {
      ctx.addIssue({
        code: "custom",
        path: [],
        message: "chain receipt include fields must not be duplicated"
      });
    }
  });

const coinTypeSchema = z.string().min(1).max(512).refine((value) => {
  try {
    normalizeCoinType(value);
    return true;
  } catch {
    return false;
  }
}, "Expected a Sui struct tag coin type");

const suiChainReceiptPackageCallSchema = z.object({
  commandIndex: z.number().int().nonnegative(),
  packageId: suiAddressStringSchema,
  module: z.string().min(1).max(128),
  function: z.string().min(1).max(128),
  target: z.string().min(1).max(512)
}).strict().superRefine((call, ctx) => {
  const expectedTarget = `${call.packageId}::${call.module}::${call.function}`;
  if (call.target !== expectedTarget) {
    ctx.addIssue({
      code: "custom",
      path: ["target"],
      message: "package call target must match packageId::module::function"
    });
  }
});

const suiChainReceiptAccountBalanceChangeSchema = z.object({
  index: z.number().int().nonnegative(),
  coinType: coinTypeSchema,
  amountRaw: makeSignedRawIntegerStringSchema("accountBalanceChanges[].amountRaw"),
  direction: z.enum(["increase", "decrease", "zero"])
}).strict().superRefine((change, ctx) => {
  const amount = parseSignedRawInteger(change.amountRaw, "accountBalanceChanges[].amountRaw");
  const direction =
    amount > 0n ? "increase" :
    amount < 0n ? "decrease" :
    "zero";
  if (change.direction !== direction) {
    ctx.addIssue({
      code: "custom",
      path: ["direction"],
      message: "balance change direction must match amountRaw sign"
    });
  }
});

const failureFacts = {
  errorKind: z.string().min(1).max(200).optional(),
  failedCommand: z.number().int().nonnegative().optional()
};

// What was read from the verified transaction and its effects. This is the
// stored form. It names no cause: the reviewed minimum belongs to one reviewed
// attempt, so a cause is derived from these facts and that attempt's own frozen
// conditions whenever the record is read (see suiChainReceiptMapping.ts). The
// SDK's free-text error message is not a fact and is not stored.
const suiChainReceiptObservedStatusSchema = z.discriminatedUnion("success", [
  z.object({ success: z.literal(true) }).strict(),
  z.object({
    success: z.literal(false),
    ...failureFacts,
    // Where the Move abort was raised. The module can be defined by an earlier
    // version of the called package, or reached through a nested call.
    abort: z.object({
      packageId: suiAddressStringSchema,
      module: z.string().min(1).max(128),
      code: makeCanonicalRawU64StringSchema("effectsStatus.abort.code")
    }).strict().optional()
  }).strict().refine((status) => status.failedCommand !== undefined || status.abort === undefined,
    "Abort facts belong to a known failed command")
]);

// The public form. An abort location stays in the stored record; only the cause
// it supports is published.
export const suiChainReceiptEffectsStatusSchema = z.discriminatedUnion("success", [
  z.object({ success: z.literal(true), errorKind: z.never().optional() }).strict(),
  z.object({ success: z.literal(false), ...failureFacts, minimumReceiveFailure: z.literal(true).optional() }).strict()
]);

export const postFundingBalanceSchema = z.strictObject({ account: suiAddressStringSchema, wrapperId: suiAddressStringSchema, availableUsdcRaw: makeCanonicalRawU64StringSchema("balance"), observedAt: z.iso.datetime() });

const mist = makeCanonicalRawU64StringSchema("gas");
export const receiptGasSchema = z.strictObject({ computationCost: mist, storageCost: mist, storageRebate: mist, nonRefundableStorageFee: mist });
export function receiptGasMist(gas: z.infer<typeof receiptGasSchema>) {
  return String(BigInt(gas.computationCost) + BigInt(gas.storageCost) - BigInt(gas.storageRebate));
}

const receiptShape = z.object({
  gasUsed: receiptGasSchema.optional(),
  fundingEvents: z.array(fundingEventSchema).optional(),
  postFundingBalance: postFundingBalanceSchema.optional(),
  kind: z.literal("sui_chain_receipt_v1"),
  source: z.object({
    method: z.literal("client.core.getTransaction"),
    network: z.literal("sui:mainnet"),
    chainIdentifier: z.string().min(1),
    fetchedAt: isoUtcStringSchema,
    include: suiChainReceiptIncludeSchema
  }).strict(),
  txDigest: suiTransactionDigestSchema,
  sender: suiAddressStringSchema,
  packageCalls: z.array(suiChainReceiptPackageCallSchema),
  accountBalanceChanges: z.array(suiChainReceiptAccountBalanceChangeSchema),
  objectTypes: z.record(suiAddressStringSchema, z.string().min(1).max(512))
}).strict();

// A complete receipt keeps the full v1 contract. A verified outcome can also be
// recorded when optional on-chain detail was absent or malformed. The stored and
// public receipts have the same facts and differ only in their effects status.
function receiptKinds<Status extends z.ZodType, Extra extends z.ZodRawShape>(effectsStatus: Status, extra: Extra) {
  const receipt = receiptShape.extend({ ...extra, effectsStatus });
  return z.discriminatedUnion("kind", [
    receipt,
    receipt.extend({ kind: z.literal("sui_chain_receipt_outcome_v2"),
      packageCalls: receiptShape.shape.packageCalls.optional(),
      accountBalanceChanges: receiptShape.shape.accountBalanceChanges.optional(),
      objectTypes: receiptShape.shape.objectTypes.optional(),
      detailStatus: z.literal("incomplete")
    })
  ]);
}

export const suiChainReceiptObservationSchema = receiptKinds(suiChainReceiptObservedStatusSchema, {});
export const suiChainReceiptEvidenceSchema = receiptKinds(suiChainReceiptEffectsStatusSchema, { funding: fundingReconciliationSchema.optional() });

// Validates one fresh reading once, before its kind is known. Required fields
// throw. Optional detail that is absent or malformed becomes undefined, which
// decides between the two kinds above.
export const suiChainReceiptReadingSchema = receiptShape.omit({ kind: true }).extend({
  effectsStatus: suiChainReceiptObservedStatusSchema,
  packageCalls: receiptShape.shape.packageCalls.optional().catch(undefined),
  accountBalanceChanges: receiptShape.shape.accountBalanceChanges.optional().catch(undefined),
  objectTypes: receiptShape.shape.objectTypes.optional().catch(undefined)
});

export type SuiChainReceiptObservation = z.infer<typeof suiChainReceiptObservationSchema>;
export type SuiChainReceiptObservedStatus = SuiChainReceiptObservation["effectsStatus"];
export type SuiChainReceiptEvidence = z.infer<typeof suiChainReceiptEvidenceSchema>;
export type SuiChainReceiptSource = SuiChainReceiptEvidence["source"];
export type SuiChainReceiptEffectsStatus = SuiChainReceiptEvidence["effectsStatus"];
export type SuiChainReceiptPackageCall = z.infer<typeof suiChainReceiptPackageCallSchema>;
export type SuiChainReceiptAccountBalanceChange = z.infer<typeof suiChainReceiptAccountBalanceChangeSchema>;

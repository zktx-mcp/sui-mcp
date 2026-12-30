import { PREDICT_ORDER, orderHumanReview, orderSelectionSchema, type OrderSelection } from "../../core/action/predictOrder.js";
import type { OrderPreparation } from "../../core/session/predictPreparation.js";
import { orderPlanHeader } from "../../core/session/predictStrategy.js";
import { quotePredictOrder } from "../../core/read/predictOrder.js";
import { buildPredictOrder, verifyPredictOrder } from "./predictOrderCommands.js";
import { displayPredictUsdc, predictUsdcDecimals } from "../../core/read/predictUnits.js";
import { buildFailureOutcome } from "./deepbookTransactionMaterialProducer.js";
import { isDeepStrictEqual } from "node:util";
import type { VerifyPredictProjection } from "../../core/action/humanReadableReviewProjectionVerifier.js";
import { randomUUID } from "node:crypto";
import { PredictClient } from "@mysten/deepbook-v3/predict";
import type { SuiGrpcClient } from "@mysten/sui/grpc";
import { z } from "zod";
import { fundingHumanReview, requiredWrapperStatus, verifyPredictBalanceChanges, PREDICT_FUNDING, predictFundingLabels, predictFundingTermsSchema } from "../../core/action/predictFunding.js";
import { createHumanReadableReviewEvidence } from "../../core/action/humanReadableReviewEvidence.js";
import { producePtbVisualizationArtifact } from "../../core/action/ptbVisualizationProducer.js";
import { publicTransactionSimulationSummaryFromEvidence, type ReviewTimeSimulationProducer } from "../../core/action/reviewTimeSimulationEvidence.js";
import type { TransactionObjectOwnershipProducer } from "../../core/action/transactionObjectOwnershipProducer.js";
import { assembleTransactionReviewData } from "../../core/action/walletReviewContractAssembler.js";
import type { ActionPlan, AdapterLifecycle, BlockedReason } from "../../core/action/types.js";
import { predictAccountIdentity } from "../../core/read/predictAccountIdentity.js";
import { predictUsdc, readPredictExposure } from "../../core/read/predictFunds.js";
import { parseDisplayAmountToRaw } from "../../core/read/coinMetadata.js";
import { parseCanonicalRawU64 } from "../../core/numeric/rawU64.js";
import { DEFAULT_SESSION_TTL_MS } from "../../core/session/localSession.js";
import { commitLocalTransactionMaterial, type LocalTransactionMaterialStore } from "../../core/session/transactionMaterialStore.js";
import type { ReviewAdapterEvidenceComputer } from "../../core/review/reviewComputation.js";
import { blockedReviewResult, failReviewCheck, refreshRequiredReviewResult, walletReviewContractEmittedResult } from "../../core/review/reviewComputationResult.js";
import { withRpcDeadline } from "../../core/suiEndpoint.js";
import { verifyPredictFunding } from "./predictFundingCommands.js";

const units = z.string().regex(/^(?:0|[1-9]\d*)(?:\.\d+)?$/).refine(v => {
  try { return parseCanonicalRawU64(parseDisplayAmountToRaw(v, predictUsdcDecimals), "USDC", { positive: true }) > 0n; } catch { return false; }
}, `Specify a positive USDC amount with at most ${predictUsdcDecimals} decimals.`);
export const predictFundingIntent = z.discriminatedUnion("movement", [
  z.strictObject({ type: z.literal("predict_funding"), movement: z.literal("create") }),
  z.strictObject({ type: z.literal("predict_funding"), movement: z.enum(["create_and_deposit", "deposit", "withdraw"]), amountUsdc: units })
]);
export function predictFundingPlan(intent: z.infer<typeof predictFundingIntent>, now: Date): ActionPlan {
  const movement = intent.movement;
  const amount = "amountUsdc" in intent ? intent.amountUsdc : "0";
  const transfer = { symbol: "USDC", coinType: predictUsdc, amount, amountKind: "display_intent" as const };
  return { ...PREDICT_FUNDING, id: randomUUID(), title: predictFundingLabels[movement],
    summary: movement === "create" ? "Create the connected wallet's canonical Predict account." : predictFundingLabels[movement] + " · " + amount + " USDC",
    assetFlowPreview: { outgoing: movement === "deposit" || movement === "create_and_deposit" ? [transfer] : [], expectedIncoming: movement === "withdraw" ? [transfer] : [] },
    createdAt: now.toISOString(), expiresAt: new Date(now.getTime()+DEFAULT_SESSION_TTL_MS).toISOString(), adapterData: { movement, amountRaw: parseDisplayAmountToRaw(amount, predictUsdcDecimals) } };
}

// Normalize only user input. Every plan, stored selection and market key uses
// the exact UTC minute. Never round a nonzero fraction down to that minute.
const expiryInput = z.iso.datetime().overwrite(value =>
  value.replace(/(T\d\d:\d\d)(?::00(?:\.0+)?)?Z$/, "$1:00.000Z"))
  .refine(value => orderSelectionSchema.shape.expiresAt.safeParse(value).success, "Select an exact UTC minute.");
export const predictOrderIntent = orderSelectionSchema.omit({ budgetRaw: true }).extend({
  type: z.literal("predict_order"), budgetUsdc: units, expiresAt: expiryInput
});
export function predictOrderPlan({ type: _, budgetUsdc, ...selection }: z.infer<typeof predictOrderIntent>, now: Date): ActionPlan {
  return { ...PREDICT_ORDER, id: randomUUID(), ...orderPlanHeader(selection.side,now),
    summary: "Maximum spend including fees " + budgetUsdc + " USDC. Review the account quote and winning payout floor.",
    assetFlowPreview: { outgoing: [{ symbol: "USDC", coinType: predictUsdc, amount: budgetUsdc, amountKind: "display_intent" }], expectedIncoming: [] },
    createdAt: now.toISOString(),
    adapterData: orderSelectionSchema.parse({ ...selection, budgetRaw: parseDisplayAmountToRaw(budgetUsdc,predictUsdcDecimals) }) };
}

const stages = ["account_verified","transaction_material_build_or_verify","digest_commitment","object_ownership","human_readable_review","review_time_simulation"];
export const PREDICT_FUNDING_STAGE_CATALOG = "deepbook_predict_funding_v1";
export const PREDICT_ORDER_STAGE_CATALOG = "deepbook_predict_order_v1";
const fundingLifecycle = { ...PREDICT_FUNDING, stageCatalogId: PREDICT_FUNDING_STAGE_CATALOG, completedStages: stages, missingStages: [] };
const orderLifecycle = { ...PREDICT_ORDER, stageCatalogId: PREDICT_ORDER_STAGE_CATALOG, completedStages: [...stages,"order_terms_verified"], missingStages: [] };
export function validatePredictLifecycle(value: AdapterLifecycle) {
  const lifecycle = value.stageCatalogId === PREDICT_ORDER_STAGE_CATALOG ? orderLifecycle : fundingLifecycle;
  if (value.adapterId !== lifecycle.adapterId || value.actionKind !== lifecycle.actionKind || value.protocol !== lifecycle.protocol ||
      value.stageCatalogId !== lifecycle.stageCatalogId || value.missingStages.length || value.completedStages.length !== lifecycle.completedStages.length ||
      lifecycle.completedStages.some((s,i) => s !== value.completedStages[i])) throw new Error("Invalid Predict review stages.");
}
export type GameLookup = (account: string, selection: OrderSelection, reviewSessionId:string) => { preparation: OrderPreparation; capacityRaw: string; deadline?:string };
export function predictReviewComputer(options: { game?: GameLookup; clientForRead: (signal: AbortSignal) => SuiGrpcClient; materialStore: LocalTransactionMaterialStore;
  ownership: TransactionObjectOwnershipProducer; simulate: ReviewTimeSimulationProducer }): ReviewAdapterEvidenceComputer {
  return async input => {
    const clock = input.clock ?? (() => input.now ?? new Date());
    const now = clock(), { plan, account } = input;
    const lifecycle = options.game ? orderLifecycle : fundingLifecycle;
    const identity = options.game ? PREDICT_ORDER : PREDICT_FUNDING;
    const blocked = (reason: BlockedReason, message: string) => ({ result: blockedReviewResult(reason, [failReviewCheck(identity.actionKind + "_review", options.game ? "Order review" : "Funding review", message, "adapter")]) });
    let stored: ReturnType<LocalTransactionMaterialStore["recordTransactionMaterial"]> | undefined;
    let retained = false;
    try {
      if (plan.adapterId !== identity.adapterId || plan.protocol !== identity.protocol || plan.actionKind !== identity.actionKind) {
        return blocked("unsupported_action", "A matching Predict request is required.");
      }
      if (!plan.expiresAt || Date.parse(plan.expiresAt) <= now.getTime()) {
        return { result: refreshRequiredReviewResult("review_evidence_stale", [failReviewCheck(identity.actionKind + "_expired",
          "Predict review expired", options.game ? "Check the saved round in chat." : "Request a fresh review.", "adapter")]) };
      }
      const readSignal = AbortSignal.timeout(8_000);
      const client = options.clientForRead(readSignal);
      const selection = options.game && orderSelectionSchema.parse(plan.adapterData);
      const game = selection && options.game!(account,selection,input.reviewSessionId);
      const order = selection && game && await quotePredictOrder(client,readSignal,selection,game.preparation,game.capacityRaw,
        game.deadline && game.deadline < plan.expiresAt ? game.deadline : plan.expiresAt,clock);
      const funding = order ? undefined : predictFundingTermsSchema.parse({ ...plan.adapterData, ...predictAccountIdentity(account), coinType: predictUsdc });
      const required = funding && requiredWrapperStatus(funding.movement);
      const exposure = funding && await readPredictExposure(client, account, readSignal).catch(() => undefined);
      if (funding && (!exposure || exposure.wrapperStatus !== required)) return blocked("object_resolution_failed", "The canonical account state differs from the requested movement or could not be verified. Inspect funds again.");
      let transactionBytes: Uint8Array;
      let buildSignal: AbortSignal | undefined;
      try {
        transactionBytes = await withRpcDeadline(8_000, async signal => {
          buildSignal = signal;
          const client = options.clientForRead(signal);
          if (order) return buildPredictOrder(order).build({ client });
          const t = funding!;
          const sdk = new PredictClient({ client, network: "mainnet" });
          const amount = displayPredictUsdc(t.amountRaw);
          const tx = t.movement === "create" ? sdk.tx.createManager() : t.movement === "withdraw" ? sdk.tx.withdraw(account, amount) :
            sdk.tx.deposit(account, amount, { create: required === "absent" });
          tx.setSender(account);
          return tx.build({ client });
        });
      } catch (error) {
        if (buildSignal?.aborted) return { result: refreshRequiredReviewResult("review_update_failed", [
          failReviewCheck(identity.actionKind + "_build_deadline", "Predict review", "The transaction build exceeded its deadline. Update this review if still available.", "adapter")
        ]) };
        const failure = buildFailureOutcome(error);
        return { result: failure.status === "blocked" ? blockedReviewResult(failure.blockedReason, failure.checks) :
          refreshRequiredReviewResult(failure.refreshReason, failure.checks) };
      }
      stored = options.materialStore.recordTransactionMaterial({ preparationId: input.preparationId, reviewSessionId: input.reviewSessionId,
        planId: plan.id, account, transactionBytes, kind: order ? "deepbook_predict_order_transaction_data" : "deepbook_predict_funding_transaction_data", source: "sui_mcp_built", expiresAt: new Date(order?.approvalDeadline ?? plan.expiresAt) }, now);
      const verifiedMaterial = await commitLocalTransactionMaterial(options.materialStore, stored, clock());
      const own = await options.ownership({ verifiedMaterial, now: clock(), clock });
      if (own.status !== "completed") return { result: own.status === "blocked" ? blockedReviewResult(own.blockedReason, own.checks) : refreshRequiredReviewResult(own.refreshReason, own.checks) };
      if (order) verifyPredictOrder(verifiedMaterial.transactionData,order,own.evidence);
      else verifyPredictFunding(verifiedMaterial.transactionData, funding!, own.evidence);
      const derivedAt = clock(), digest = verifiedMaterial.transactionMaterialDigest.transactionDigest;
      const review = order ? orderHumanReview(order,digest,derivedAt.toISOString()) :
        fundingHumanReview(funding!, digest, derivedAt.toISOString(), stored.expiresAt, exposure!);
      const human = createHumanReadableReviewEvidence({ ...verifiedMaterial, ...identity, review, derivedAt });
      const sim = await options.simulate({ verifiedMaterial, now: clock(), clock });
      if (sim.status !== "completed") return { result: sim.status === "blocked" ? blockedReviewResult(sim.blockedReason, sim.checks) : refreshRequiredReviewResult(sim.refreshReason, sim.checks) };
      verifyPredictBalanceChanges(order ?? funding!, sim.evidence);
      const assembled = assembleTransactionReviewData({ ...identity, provenance: { kind: "mcp_action_request", sourceId: plan.id, capturedAt: plan.createdAt },
        humanReadableReview: human, objectOwnership: own.evidence, reviewTimeSimulation: sim.evidence, reviewedTransactionDigest: digest, now: clock() });
      const visual = await producePtbVisualizationArtifact({ materialStore: options.materialStore, verifiedMaterial, adapterId: plan.adapterId, now: clock() });
      if (assembled.status !== "emitted" || visual.status !== "rendered") {
        return { result: refreshRequiredReviewResult("review_update_failed", [failReviewCheck("predict_contract",
          "Predict review", "Could not verify the complete review and transaction diagram. Update this review if still available.", "adapter")]) };
      }
      const result = walletReviewContractEmittedResult([...own.checks, ...sim.checks], lifecycle, review,
        publicTransactionSimulationSummaryFromEvidence(sim.evidence), assembled.contract, visual.artifact);
      retained = true;
      return { result,
        privateArtifacts: { transactionMaterial: stored, transactionMaterialDigest: verifiedMaterial.transactionMaterialDigest, transactionObjectOwnership: own.evidence,
          humanReadableReview: human, reviewTimeSimulation: sim.evidence } };
    } catch {
      return blocked("object_resolution_failed", options.game ?
        "Check the game revision, remaining loss allowance, balance, selected market, quote, gas and pricing deadline. Update this review only while eligible." :
        "The account, amount, gas, objects or funding commands could not be verified. Inspect funds and request a fresh review.");
    } finally { if (stored && !retained) options.materialStore.deleteTransactionMaterial(stored); }
  };
}

export const verifyPredictProjection: VerifyPredictProjection = (data, evidence, ownership) => {
  if (evidence.review.kind === "predict_order_review") {
    const t = evidence.review.order;
    verifyPredictOrder(data,t,ownership);
    if (!isDeepStrictEqual(evidence.review, orderHumanReview(t,evidence.transactionDigest,evidence.derivedAt))) throw Error("Order projection mismatch.");
    return;
  }
  if (evidence.review.kind !== "predict_funding_review") throw Error("Funding projection required.");
  const terms = evidence.review.funding;
  verifyPredictFunding(data, terms, ownership);
  if (!isDeepStrictEqual(evidence.review, fundingHumanReview(terms, evidence.transactionDigest, evidence.derivedAt, evidence.expiresAt, evidence.review.exposure))) throw Error("Funding projection mismatch.");
};

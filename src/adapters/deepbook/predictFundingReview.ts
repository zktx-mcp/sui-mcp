import { displayPredictUsdc, predictUsdcDecimals } from "../../core/read/predictUnits.js";
import { buildFailureOutcome } from "./deepbookTransactionMaterialProducer.js";
import { isDeepStrictEqual } from "node:util";
import type { VerifyFundingProjection } from "../../core/action/humanReadableReviewProjectionVerifier.js";
import { randomUUID } from "node:crypto";
import { PredictClient } from "@mysten/deepbook-v3/predict";
import type { SuiGrpcClient } from "@mysten/sui/grpc";
import { z } from "zod";
import { fundingHumanReview, requiredWrapperStatus, verifyFundingBalanceChanges, PREDICT_FUNDING, predictFundingLabels, predictFundingTermsSchema } from "../../core/action/predictFunding.js";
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

const stages = ["account_verified","transaction_material_build_or_verify","digest_commitment","object_ownership","human_readable_review","review_time_simulation"];
export const PREDICT_FUNDING_STAGE_CATALOG = "deepbook_predict_funding_v1";
const lifecycle = { ...PREDICT_FUNDING, stageCatalogId: PREDICT_FUNDING_STAGE_CATALOG, completedStages: stages, missingStages: [] };
export function validatePredictFundingLifecycle(value: AdapterLifecycle) {
  if (value.adapterId !== lifecycle.adapterId || value.actionKind !== lifecycle.actionKind || value.protocol !== lifecycle.protocol ||
      value.stageCatalogId !== lifecycle.stageCatalogId || value.missingStages.length || value.completedStages.length !== stages.length ||
      stages.some((s,i) => s !== value.completedStages[i])) throw new Error("Invalid Predict funding review stages.");
}
export function predictFundingComputer(options: { clientForRead: (signal: AbortSignal) => SuiGrpcClient; materialStore: LocalTransactionMaterialStore;
  ownership: TransactionObjectOwnershipProducer; simulate: ReviewTimeSimulationProducer }): ReviewAdapterEvidenceComputer {
  return async input => {
    const clock = input.clock ?? (() => input.now ?? new Date());
    const now = clock(), { plan, account } = input;
    const blocked = (reason: BlockedReason, message: string) => ({ result: blockedReviewResult(reason, [failReviewCheck("predict_funding_review", "Funding review", message, "adapter")]) });
    let stored: ReturnType<LocalTransactionMaterialStore["recordTransactionMaterial"]> | undefined;
    let retained = false;
    try {
      if (plan.adapterId !== PREDICT_FUNDING.adapterId || plan.protocol !== PREDICT_FUNDING.protocol || plan.actionKind !== PREDICT_FUNDING.actionKind) {
        return blocked("unsupported_action", "A Predict funding request is required.");
      }
      if (!plan.expiresAt || Date.parse(plan.expiresAt) <= now.getTime()) {
        return { result: refreshRequiredReviewResult("review_evidence_stale", [failReviewCheck("predict_funding_expired",
          "Funding review expired", "Request a fresh review of the movement.", "adapter")]) };
      }
      const t = predictFundingTermsSchema.parse({ ...plan.adapterData, ...predictAccountIdentity(account), coinType: predictUsdc });
      const required = requiredWrapperStatus(t.movement);
      const readSignal = AbortSignal.timeout(8_000);
      const exposure = await readPredictExposure(options.clientForRead(readSignal), account, readSignal).catch(() => undefined);
      if (!exposure || exposure.wrapperStatus !== required) return blocked("object_resolution_failed", "The canonical account state differs from the requested movement or could not be verified. Inspect funds again.");
      let transactionBytes: Uint8Array;
      let buildSignal: AbortSignal | undefined;
      try {
        transactionBytes = await withRpcDeadline(8_000, async signal => {
          buildSignal = signal;
          const client = options.clientForRead(signal);
          const sdk = new PredictClient({ client, network: "mainnet" });
          const amount = displayPredictUsdc(t.amountRaw);
          const tx = t.movement === "create" ? sdk.tx.createManager() : t.movement === "withdraw" ? sdk.tx.withdraw(account, amount) :
            sdk.tx.deposit(account, amount, { create: required === "absent" });
          tx.setSender(account);
          return tx.build({ client });
        });
      } catch (error) {
        if (buildSignal?.aborted) return { result: refreshRequiredReviewResult("review_update_failed", [
          failReviewCheck("predict_funding_build_deadline", "Funding review", "The transaction build exceeded its deadline. Request a fresh review.", "adapter")
        ]) };
        const failure = buildFailureOutcome(error);
        return { result: failure.status === "blocked" ? blockedReviewResult(failure.blockedReason, failure.checks) :
          refreshRequiredReviewResult(failure.refreshReason, failure.checks) };
      }
      stored = options.materialStore.recordTransactionMaterial({ preparationId: input.preparationId, reviewSessionId: input.reviewSessionId,
        planId: plan.id, account, transactionBytes, kind: "deepbook_predict_funding_transaction_data", source: "sui_mcp_built", expiresAt: new Date(plan.expiresAt) }, now);
      const verifiedMaterial = await commitLocalTransactionMaterial(options.materialStore, stored, clock());
      const own = await options.ownership({ verifiedMaterial, now: clock(), clock });
      if (own.status !== "completed") return { result: own.status === "blocked" ? blockedReviewResult(own.blockedReason, own.checks) : refreshRequiredReviewResult(own.refreshReason, own.checks) };
      verifyPredictFunding(verifiedMaterial.transactionData, t, own.evidence);
      const derivedAt = clock(), digest = verifiedMaterial.transactionMaterialDigest.transactionDigest;
      const review = fundingHumanReview(t, digest, derivedAt.toISOString(), stored.expiresAt, exposure);
      const human = createHumanReadableReviewEvidence({ ...verifiedMaterial, ...PREDICT_FUNDING, review, derivedAt });
      const sim = await options.simulate({ verifiedMaterial, now: clock(), clock });
      if (sim.status !== "completed") return { result: sim.status === "blocked" ? blockedReviewResult(sim.blockedReason, sim.checks) : refreshRequiredReviewResult(sim.refreshReason, sim.checks) };
      verifyFundingBalanceChanges(t, sim.evidence);
      const assembled = assembleTransactionReviewData({ ...PREDICT_FUNDING, provenance: { kind: "mcp_action_request", sourceId: plan.id, capturedAt: plan.createdAt },
        humanReadableReview: human, objectOwnership: own.evidence, reviewTimeSimulation: sim.evidence, reviewedTransactionDigest: digest, now: clock() });
      const visual = await producePtbVisualizationArtifact({ materialStore: options.materialStore, verifiedMaterial, adapterId: plan.adapterId, now: clock() });
      if (assembled.status !== "emitted" || visual.status !== "rendered") return blocked("wallet_review_contract_emit_missing", "The complete funding review could not be assembled.");
      retained = true;
      return { result: walletReviewContractEmittedResult([...own.checks,...sim.checks], lifecycle, review, publicTransactionSimulationSummaryFromEvidence(sim.evidence), assembled.contract, visual.artifact),
        privateArtifacts: { transactionMaterial: stored, transactionMaterialDigest: verifiedMaterial.transactionMaterialDigest, transactionObjectOwnership: own.evidence,
          humanReadableReview: human, reviewTimeSimulation: sim.evidence } };
    } catch {
      return blocked("wallet_review_contract_emit_missing", "The account, amount, gas, objects or funding commands could not be verified. Inspect funds and request a fresh review.");
    } finally { if (stored && !retained) options.materialStore.deleteTransactionMaterial(stored); }
  };
}

export const verifyFundingProjection: VerifyFundingProjection = (data, evidence, ownership) => {
  if (evidence.review.kind !== "predict_funding_review") throw Error("Funding projection required.");
  const terms = evidence.review.funding;
  verifyPredictFunding(data, terms, ownership);
  if (!isDeepStrictEqual(evidence.review, fundingHumanReview(terms, evidence.transactionDigest, evidence.derivedAt, evidence.expiresAt, evidence.review.exposure))) throw Error("Funding projection mismatch.");
};

import { PREDICT_ORDER } from "./predictOrder.js";
import { isDeepStrictEqual } from "node:util";
import type { TransactionData } from "@mysten/sui/transactions";
import { PREDICT_FUNDING } from "./predictFunding.js";
import { verifyHumanReadableReviewEvidence, type HumanReadableReviewEvidence } from "./humanReadableReviewEvidence.js";
import { verifySwapProjection } from "./swapHumanReadableReviewProjection.js";
import type { SwapQuotePolicyEvidence } from "./swapQuotePolicyEvidence.js";
import type { TransactionObjectOwnershipEvidence } from "./transactionObjectOwnershipEvidence.js";
import type {
  LocalTransactionMaterialDigestCommitment,
  LocalTransactionMaterialHandle
} from "../session/transactionMaterialStore.js";

export type VerifyPredictProjection = (data: TransactionData, evidence: HumanReadableReviewEvidence, ownership: TransactionObjectOwnershipEvidence) => void;

export function verifySupportedHumanReadableReviewEvidence(input: {
  transactionMaterial: LocalTransactionMaterialHandle;
  transactionMaterialDigest: LocalTransactionMaterialDigestCommitment;
  verifyPredict?: VerifyPredictProjection | undefined;
  transactionData?: TransactionData;
  planData?: Record<string, unknown> | undefined;
  swapQuotePolicy?: SwapQuotePolicyEvidence | undefined;
  transactionObjectOwnership?: TransactionObjectOwnershipEvidence | undefined;
  evidence: HumanReadableReviewEvidence;
  now?: Date | undefined;
}): HumanReadableReviewEvidence {
  const evidence = verifyHumanReadableReviewEvidence(input);
  switch (evidence.review.kind) {
    case "predict_order_review": {
      const { order } = evidence.review;
      if (!input.transactionData || !input.transactionObjectOwnership || input.transactionMaterial.kind !== "deepbook_predict_order_transaction_data" ||
          input.swapQuotePolicy || !isDeepStrictEqual(input.planData,order.selection) || order.preparation.account !== input.transactionMaterial.account ||
          evidence.adapterId !== PREDICT_ORDER.adapterId || evidence.actionKind !== PREDICT_ORDER.actionKind ||
          evidence.protocol !== PREDICT_ORDER.protocol || !input.verifyPredict) throw Error("Unbound order review.");
      input.verifyPredict(input.transactionData,evidence,input.transactionObjectOwnership);
      return evidence;
    }
    case "predict_funding_review": {
      const { funding } = evidence.review;
      if (!input.transactionData || !input.transactionObjectOwnership || input.transactionMaterial.kind !== "deepbook_predict_funding_transaction_data" ||
          input.swapQuotePolicy || !isDeepStrictEqual(input.planData, { movement: funding.movement, amountRaw: funding.amountRaw }) ||
          funding.account !== input.transactionMaterial.account || evidence.adapterId !== PREDICT_FUNDING.adapterId ||
          evidence.protocol !== PREDICT_FUNDING.protocol || evidence.actionKind !== PREDICT_FUNDING.actionKind) throw Error("Unbound funding review.");
      if (!input.verifyPredict) throw Error("A funding projection verifier is required.");
      input.verifyPredict(input.transactionData, evidence, input.transactionObjectOwnership);
      return evidence;
    }
    case "swap_human_readable_review":
      if (input.transactionMaterial.kind !== "deepbook_swap_transaction_data") throw Error("Swap material required.");
      return verifySwapProjection({
        transactionMaterial: input.transactionMaterial,
        transactionMaterialDigest: input.transactionMaterialDigest,
        swapQuotePolicy: requireProjectionArtifact(
          input.swapQuotePolicy,
          "swap human-readable review evidence requires swap quote policy evidence"
        ),
        transactionObjectOwnership: requireProjectionArtifact(
          input.transactionObjectOwnership,
          "swap human-readable review evidence requires transaction object ownership evidence"
        ),
        evidence
      });
  }

  throw new Error("unsupported human-readable review projection kind");
}

function requireProjectionArtifact<T>(value: T | undefined, message: string): T {
  if (value === undefined) {
    throw new Error(message);
  }
  return value;
}

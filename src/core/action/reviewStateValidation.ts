import { isDeepStrictEqual } from "node:util";
import { fundingHumanReview, PREDICT_FUNDING } from "./predictFunding.js";
import { predictUsdcDecimals } from "../read/predictUnits.js";
import type { AdapterLifecycleValidator } from "./adapterLifecycleValidation.js";
import { reviewStateStructuralInvariantSchema } from "./schemas.js";
import type { ReviewState } from "./types.js";

export function parseReviewStateStructuralInvariants(input: unknown): ReviewState {
  const state = reviewStateStructuralInvariantSchema.parse(input) as ReviewState;
  const human = state.humanReadableReview, contract = state.transactionReviewData;
  if (human?.kind === "predict_funding_review" || contract?.adapterId === PREDICT_FUNDING.adapterId) {
    if (human?.kind !== "predict_funding_review" || !contract || !state.account) throw Error("Incomplete Predict funding review.");
    const terms = human.funding;
    const expected = terms.movement === "create" ? "gas_budget" : "funding_amount";
    const quantities = contract.rawQuantities;
    if (!human.freshness.expiresAt || !isDeepStrictEqual(human, fundingHumanReview(terms, contract.reviewedTransactionDigest, human.freshness.evaluatedAt, human.freshness.expiresAt, human.exposure)) ||
        state.adapterLifecycle?.adapterId !== PREDICT_FUNDING.adapterId || terms.account !== state.account ||
        contract.actionKind !== PREDICT_FUNDING.actionKind ||
        contract.protocol !== PREDICT_FUNDING.protocol || contract.adapterId !== PREDICT_FUNDING.adapterId ||
        !isDeepStrictEqual(contract.slippageOrMinOut, { status: "not_required_for_action" }) ||
        quantities.length !== 1 || quantities[0]!.role !== expected ||
        (expected === "funding_amount" && (quantities[0]!.rawAmount !== terms.amountRaw || quantities[0]!.asset.coinType !== terms.coinType ||
          quantities[0]!.unit.decimals !== predictUsdcDecimals)) ||
        (expected === "gas_budget" && quantities[0]!.rawAmount !== contract.gas.gasBudgetRaw))
      throw Error("Funding review evidence differs from the selected movement.");
  }
  return state;
}

export function parseLifecycleValidatedReviewState(
  input: unknown,
  validateAdapterLifecycle: AdapterLifecycleValidator,
  externalBackup = false
): ReviewState {
  // Bound diagnostics for external input before producing the canonical stored projection.
  if (externalBackup && !reviewStateStructuralInvariantSchema.validate(input)) throw new Error("Invalid backup review state");
  const parsed = parseReviewStateStructuralInvariants(input);
  if (parsed.adapterLifecycle) {
    validateAdapterLifecycle(parsed.adapterLifecycle);
  }
  return parsed;
}

import { orderMinimum, orderHumanReview, PREDICT_ORDER } from "./predictOrder.js";
import { verifyOrderCoordinates } from "../read/predictOrder.js";
import { predictUsdc } from "../read/predictUnits.js";
import { isDeepStrictEqual } from "node:util";
import { fundingHumanReview, PREDICT_FUNDING } from "./predictFunding.js";
import { predictUsdcDecimals } from "../read/predictUnits.js";
import type { AdapterLifecycleValidator } from "./adapterLifecycleValidation.js";
import { reviewStateStructuralInvariantSchema } from "./schemas.js";
import type { ReviewState } from "./types.js";

export function parseReviewStateStructuralInvariants(input: unknown): ReviewState {
  const state = reviewStateStructuralInvariantSchema.parse(input) as ReviewState;
  const human = state.humanReadableReview, contract = state.transactionReviewData;
  if (human?.kind === "predict_order_review" || contract?.adapterId === PREDICT_ORDER.adapterId) {
    if (!contract || human?.kind !== "predict_order_review") throw Error("Incomplete order review.");
    const t = human.order, digest = contract.reviewedTransactionDigest;
    verifyOrderCoordinates(t);
    const amounts = { input: t.selection.budgetRaw, expected_output: t.quote.quantity, minimum_output: t.minQuantityRaw };
    if (contract.inputProvenance.userSelectionSource !== undefined || contract.inputProvenance.kind !== "mcp_action_request" ||
        contract.inputProvenance.sourceId !== state.planId ||
        contract.sourceReferences.some(source => source.kind === "user_explicit_choice") ||
        t.preparation.account !== state.account || state.adapterLifecycle?.adapterId !== PREDICT_ORDER.adapterId ||
        contract.adapterId !== PREDICT_ORDER.adapterId || contract.actionKind !== PREDICT_ORDER.actionKind ||
        contract.protocol !== PREDICT_ORDER.protocol || contract.expiry.expiresAt !== t.approvalDeadline ||
        !isDeepStrictEqual(human,orderHumanReview(t,digest,human.freshness.evaluatedAt)) ||
        !isDeepStrictEqual(contract.slippageOrMinOut,orderMinimum(t,digest)) ||
        contract.rawQuantities.length !== 3 || Object.entries(amounts).some(([role,amount]) => !contract.rawQuantities.some(q =>
          q.role === role && q.rawAmount === amount && q.asset.coinType === predictUsdc && q.unit.decimals === predictUsdcDecimals)))
      throw Error("Order evidence differs from approved limits.");
  }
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

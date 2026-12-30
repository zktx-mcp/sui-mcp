import { PREDICT_ORDER } from "../core/action/predictOrder.js";
import type { ActionPlan } from "../core/action/types.js";
import type { reviewStatusResponse } from "../core/session/status.js";
import { canCheckOrderResult, type TransactionRequest } from "../core/session/transactionRequest.js";
import type { UserAnswerUse } from "../core/evidence/userAnswerUse.js";
import { EXTERNAL_PROPOSAL_SETTLEMENT_TOKEN_SELECTION_UNSUPPORTED_CLAIM_ID, type ExternalProposal } from "../core/proposal/types.js";
import { TOOL_NAMES } from "./toolNames.js";

export function interactionStatusUserAnswerUse(hasWalletObservation = false, reconciliationRequired = false, hasOrder = false): UserAnswerUse {
  return {
    canAnswer: [
      "stored_active_account_read_context",
      "wallet_connections_when_wallet_availability_is_available",
      "connection_qualified_default_asset_account",
      "pending_local_wallet_connection_interactions",
      ...(reconciliationRequired ? ["unrecorded_service_connection_requires_wallet_removal_and_confirmed_absence"] : []),
      "pending_local_review_interactions",
      ...(hasOrder ? [...orderTermRules, "Use session_get_review_status with the matching reviewSessionId for order details. Pending interactions do not establish payment."] : []),
      "wallet_operation_availability_separate_from_stored_transaction_facts"
    ],
    cannotAnswer: [
      "wallet_login_or_authentication",
      "implicit_default_unavailability_as_explicit_address_support_for_every_tool",
      "wallet_custody_or_authorization",
      "wallet_unavailability_as_chain_failure_or_lost_stored_result",
      "last_service_observation_as_live_wallet_app_state",
      "sdk_availability_or_recorded_connection_as_account_use_or_signing_authority",
      "transaction_execution_result",
      "transaction_building",
      "signing_data_or_readiness",
      "complete_wallet_history",
      "profit_or_pnl"
    ],
    preconditionFields: ["walletAvailability", "assetReadAccount",
      ...(reconciliationRequired ? ["connectionReconciliationRequired"] : [])],
    answerFields: ["activeAccount", "requestedChains", "connection", "assetReadAccount", "pendingWalletConnections", "pendingReviewSessions", "walletAvailability",

      "canDisconnect", ...(reconciliationRequired ? ["connectionReconciliationRequired"] : []),
      ...(hasWalletObservation ? ["walletObservation"] : [])],
    diagnosticOnlyFields: [
      "pendingWalletConnections.truncated",
      "pendingReviewSessions.truncated"
    ],
    followUp: {
      tool: TOOL_NAMES.sessionGetReviewStatus,
      inputFields: ["pendingReviewSessions.items[].reviewSessionId"],
      answerFields: ["pollingStatus", "statusCategory", "reviewState"],
      reason: "Read one review's stored preparation and request facts. The overview lists live input or ongoing work; cancelled input alone is not pending."
    }
  };
}

export function isPredictOrderPlan(plan: ActionPlan) {
  return plan.actionKind === PREDICT_ORDER.actionKind;
}

type ReviewResponse = ReturnType<typeof reviewStatusResponse>;

export function hasOrderTerms(review: ReviewResponse) {
  return review.plans.some(isPredictOrderPlan) || review.reviewState?.humanReadableReview?.kind === "predict_order_review" ||
    !!review.orderReviewIssue || !!review.request?.predictOrder;
}

export const predictPriceRule = "On Sui mainnet, referenceRaw and settlement.priceRaw use billionths of USD per BTC.";
export const predictObservationRules = [
  "Use spot.priceUsd with its own decimals and sourceTime. Only spot.freshness equal to fresh supports a current spot at observation.observedAt.",
  "Only a recorded settlement above reference means UP. Equality or lower means DOWN. Spot never establishes the winner."
];
export const predictEntryRule = "Use entry.status and notices for mint entry. Pricing can close before entry.pricingCutoff, even when entry.previewPricingTime is unavailable.";
export const decisionEvidenceRule = "Use decision.spot and decision.referenceRaw at decision.observation.observedAt. A later snapshot cannot replace that evidence.";

const orderTermRules = [
  "On a predict_order plan, adapterData contains proposed terms only. Its budgetRaw is in millionths of USDC including the order fee. A proposal establishes no reviewed quote, approval or payment.",
  predictPriceRule + " tickSize uses that price scale. lowerTick and higherTick are tick indices.",
  "Raw order amounts, balances, fees, quote components and winning quantities including minQuantityRaw use millionths of USDC. Display amounts use USDC. selection.budgetRaw includes the order fee. SUI gas is separate.",
  "In reviewed order terms, capacityRaw and balanceRaw are review snapshots. For the latest local loss capacity use preparations[].ledger.capacityRaw from read_list_predict_preparations for the same account and preparationId.",
  "slippageBps is tolerance in basis points (100 = 1%) of the quoted gross winning payout. The quote and winning floor are conditional. A losing fill can pay zero.",
  "Reviewed terms alone cannot authorize an order. If orderReviewIssue is present, follow its recovery message even when the stored review was ready."
];

export const orderAnswerRules = [
  ...orderTermRules,
  "enqueue.budgetRaw excludes the order fee. Use escrowDebitRaw for the actual debit including that fee.",
  "outcome describes the market. Only a filled position with a known outcome can have won. Only non-null payoutRaw confirms payment, including zero. Ignore skipped event amounts.",
  "refundRaw and changeRaw are before parking. Subtract parkedRaw from returns for delivery. Null means unknown. Balance observations can include outside activity.",
  "Queue facts extend only through evidence.throughCheckpoint. Missing coverage or a later observedTip leaves a gap. A final transaction can still await payment.",
  "For local submitting, awaiting_chain_result or outcome_unknown requests, session_get_execution_result can check the digest and save a receipt. With order status not_submitted this cannot attribute submission or payment.",
  "Only a submitted order with locally verified successful execution can advance payment evidence on that call. Use the same reviewSessionId and attemptId. Imported attempts are history only."
];
export const orderFollowUp = {
  tool: TOOL_NAMES.sessionGetExecutionResult, inputFields: ["reviewSessionId","attemptId"],
  answerFields: ["requestStatus","executionResult","orderCheck","request.predictOrder.status","request.predictOrder.payoutRaw"],
  reason: "Check the exact local attempt for a receipt or later order evidence. Status and wait reads do not advance payment evidence."
};

function orderResultFollowUp(request: TransactionRequest | undefined) {
  return request && canCheckOrderResult(request) ? orderFollowUp : undefined;
}

function sessionOrderRules(review?: ReviewResponse) {
  if (review?.request?.predictOrder) return orderAnswerRules;
  return review && hasOrderTerms(review) ? orderTermRules : [];
}

export function executionResultUserAnswerUse(
  fields: { review?: ReviewResponse;
    hasExecutionResult?: boolean; hasWaitOutcome?: boolean; hasRequest?: boolean; hasRequestProgress?: boolean; hasLookupIssue?: boolean; reconciliationRequired?: boolean; proposalReview?: boolean } = {}
): UserAnswerUse {
  const review = fields.review;
  const hasOrder = !!review?.request?.predictOrder;
  const hasExecutionResult = fields.hasExecutionResult ?? false;
  const hasWaitOutcome = fields.hasWaitOutcome ?? false;

  return {
    canAnswer: [
      "current_local_execution_polling_status",
      ...sessionOrderRules(review),
      ...(review?.orderCheck ? ["Read orderCheck.tip, placement, queue, market and balance separately for this call. unavailable, incomplete or more_available leaves uncertainty. persistence describes storage only. unchanged can accompany success or failure. For not_saved report only durable request.predictOrder facts."] : []),
      "whether_user_action_or_chain_polling_is_still_pending",
      "wallet_operation_availability_separate_from_stored_transaction_facts",
      ...(hasExecutionResult ? ["recorded_review_execution_result"] : []),
      ...(fields.proposalReview ? ["non_signable_proposal_review_has_no_remaining_wallet_step"] : [])
    ],
    cannotAnswer: [
      ...(hasExecutionResult ? [] : ["recorded_review_execution_result_without_executionResult_field"]),
      ...(fields.proposalReview ? ["wallet_approval_or_execution_for_a_non_signable_proposal_review"] : []),
      ...(fields.hasRequest && fields.hasRequestProgress ? ["wallet_answer_or_request_delivery_from_requestProgress"] : []),
      "transaction_execution_guarantee",
      "chain_receipt_as_execution_guarantee",
      "chain_receipt_as_route_quality",
      "chain_receipt_as_fiat_pnl_tax_or_peg_evidence",
      "absolute_safety_verdict",
      "route_quality",
      "wallet_custody_or_authorization",
      "wallet_unavailability_as_chain_failure_or_lost_stored_result",
      "transaction_building",
      "signing_data_or_readiness",
      "complete_wallet_history",
      "profit_or_pnl"
    ],
    answerFields: [
      "walletAvailability", "progress",
      ...(fields.reconciliationRequired ? ["connectionReconciliationRequired"] : []), ...(hasWaitOutcome ? ["waitOutcome"] : []),
      "reviewSessionId",
      "reviewKind",
      "status",
      "pollingStatus",
      "statusCategory",
      "lastActivityAt",
      "pollingHint",
      ...(fields.hasLookupIssue ? ["lookupIssue"] : []),
      ...(fields.hasRequest ? ["attemptId", "requestStatus", "request"] : []),
      // requestStatus is the recorded status; requestProgress says whether its
      // work still runs here or only a local record remains to be saved.
      ...(fields.hasRequest && fields.hasRequestProgress ? ["requestProgress"] : []),
      ...(review?.orderReviewIssue ? ["orderReviewIssue"] : []),
      ...(review?.reviewState?.humanReadableReview?.kind === "predict_order_review" ? ["reviewState.humanReadableReview.order"] : []),
      ...(hasOrder ? ["request.predictOrder.status","request.predictOrder.outcome","request.predictOrder.won",
        "request.predictOrder.escrowDebitRaw","request.predictOrder.fillCostRaw","request.predictOrder.retainedFeeRaw",
        "request.predictOrder.refundRaw","request.predictOrder.changeRaw","request.predictOrder.parkedRaw",
        "request.predictOrder.payoutRaw","request.predictOrder.outstandingRiskRaw","request.predictOrder.terms","request.predictOrder.evidence.balanceAfter"] : []),
      ...(review?.orderCheck ? ["orderCheck"] : []),
      ...(hasExecutionResult ? ["executionResult"] : [])
    ],
    conclusionRuleFields: [
      "walletAvailability.status", "progress.status",      "statusCategory",
      ...(fields.hasRequest && fields.hasRequestProgress ? ["requestProgress"] : []),
      "pollingHint.finalStatuses",
      "pollingHint.userActionRequiredStatuses",
      "pollingHint.nonTerminalStatuses"
    ],
    diagnosticOnlyFields: hasOrder ? ["request.predictOrder.evidence.events[].payoutRaw"] : [],
    followUp: hasOrder ? orderResultFollowUp(review?.request) : {
      tool: TOOL_NAMES.sessionGetReviewStatus,
      inputFields: ["reviewSessionId"],
      answerFields: ["pollingStatus", "statusCategory", "reviewState"],
      reason: "Use for current review state and checks. Wallet availability describes backend operations, not authorization. An unavailable wait retains stored facts and does not prove chain failure."
    }
  };
}

export function reviewStatusUserAnswerUse(
  hasReviewState: boolean,
  hasAdapterLifecycle = false,
  humanKind: false | "swap_human_readable_review" | "predict_funding_review" | "predict_order_review" = false,
  hasSimulation = false,
  reconciliationRequired = false,
  hasLookupIssue = false,
  proposalReview = false,
  hasRequestProgress = false,
  hasRequest = false,
  review?: ReviewResponse
): UserAnswerUse {
  const hasOrder = !!review?.request?.predictOrder;
  return {
    canAnswer: [
      "current_local_review_session_status",
      ...sessionOrderRules(review),
      "current_review_checks_when_reviewState_is_present",
      ...(hasAdapterLifecycle ? ["current_adapter_review_lifecycle_stage_status"] : []),
      ...(humanKind ? ["current_human_readable_review_facts_projected_from_verified_review_evidence"] : []),
      ...(hasSimulation ? ["current_review_time_simulation_summary_projected_from_private_review_evidence"] : []),
      "whether_user_action_or_chain_polling_is_still_pending",
      "wallet_operation_availability_separate_from_stored_transaction_facts",
      ...(proposalReview ? ["non_signable_proposal_review_has_no_remaining_wallet_step"] : [])
    ],
    cannotAnswer: [
      ...(proposalReview ? ["wallet_approval_or_execution_for_a_non_signable_proposal_review"] : []),
      ...(hasRequestProgress ? ["wallet_answer_or_request_delivery_from_requestProgress"] : []),
      "transaction_execution_guarantee",
      "absolute_safety_verdict",
      "route_quality",
      "wallet_custody_or_authorization",
      "wallet_unavailability_as_chain_failure_or_lost_stored_result",
      "transaction_building",
      "transaction_bytes_or_signatures",
      "signing_data_or_readiness",
      "complete_wallet_history",
      "profit_or_pnl"
    ],
    answerFields: [
      "walletAvailability", "progress",
      ...(hasLookupIssue ? ["lookupIssue"] : []),
      ...(review?.orderReviewIssue ? ["orderReviewIssue"] : []),
      // The admitted request's stored facts: its own reason, the latest saved
      // node observation and the latest lookup failure stay separate fields.
      ...(hasRequest ? ["attemptId", "requestStatus", "request"] : []),
      ...(hasRequestProgress ? ["requestProgress"] : []),
      ...(reconciliationRequired ? ["connectionReconciliationRequired"] : []), "reviewSessionId",
      "reviewKind",
      "status",
      "pollingStatus",
      "statusCategory",
      ...(hasReviewState
        ? [
            "reviewState.status",
            "reviewState.checks",
            "reviewState.blockedReason",
            "reviewState.refreshReason"
          ]
        : []),
      ...(hasAdapterLifecycle
        ? [
            "reviewState.adapterLifecycle",
            "reviewState.adapterLifecycle.stageCatalogId",
            "reviewState.adapterLifecycle.completedStages",
            "reviewState.adapterLifecycle.missingStages"
          ]
        : []),
      ...(humanKind
        ? [
            "reviewState.humanReadableReview",
            "reviewState.humanReadableReview.kind",
            "reviewState.humanReadableReview.proposedAction",
            ...(humanKind === "predict_order_review" ? ["reviewState.humanReadableReview.order"] : humanKind === "predict_funding_review" ? ["reviewState.humanReadableReview.funding", "reviewState.humanReadableReview.exposure"] :
              ["reviewState.humanReadableReview.assetFlow", "reviewState.humanReadableReview.targets"]),
            "reviewState.humanReadableReview.evidenceUsed",
            "reviewState.humanReadableReview.missingEvidence",
            "reviewState.humanReadableReview.requiredUserChoices",
            "reviewState.humanReadableReview.freshness",
            "reviewState.humanReadableReview.unsupportedClaims",
            "reviewState.humanReadableReview.blockingChecks"
          ]
        : []),
      ...(hasSimulation
        ? [
            "reviewState.simulation",
            "reviewState.simulation.provider",
            "reviewState.simulation.checksEnabled",
            "reviewState.simulation.success",
            "reviewState.simulation.gasCostSummary",
            "reviewState.simulation.gasCostSummary.computationCostRaw",
            "reviewState.simulation.gasCostSummary.storageCostRaw",
            "reviewState.simulation.gasCostSummary.storageRebateRaw",
            "reviewState.simulation.gasCostSummary.nonRefundableStorageFeeRaw",
            "reviewState.simulation.balanceChanges",
            "reviewState.simulation.objectChanges"
          ]
        : []),
      "lastActivityAt"
    ],
    diagnosticOnlyFields: hasOrder ? ["request.predictOrder.evidence.events[].payoutRaw"] : [],
    followUp: hasOrder ? orderResultFollowUp(review?.request) : {
      tool: TOOL_NAMES.sessionGetExecutionResult,
      inputFields: ["reviewSessionId"],
      answerFields: ["executionResult"],
      reason: "Use when the user asks for a recorded execution result; status alone is not transaction execution proof."
    }
  };
}

export function reviewActivityListUserAnswerUse(): UserAnswerUse {
  return {
    canAnswer: ["local_review_session_rows_for_the_selected_account", "current_stored_review_status_counts_by_row"],
    cannotAnswer: [
      "sui_wallet_transaction_history",
      "complete_wallet_history",
      "execution_result_detail",
      "transaction_building",
      "signing_data_or_readiness",
      "profit_or_pnl",
      // requestStatus is the recorded status; requestProgress says whether it still runs here.
      // Only `in_progress` is current work; no value extends a wait or grants authority.
      "resuming_a_not_resumable_request",
      "observation_stopped_or_settlement_pending_request_as_running_work",
      "deadline_elapsed_or_work_unconfirmed_request_as_running_work",
      "approval_or_submission_authority_from_request_progress"
    ],
    answerFields: ["activities", "activities[].reviewSessionId", "activities[].reviewStatus", "activities[].updatedAt",
      "activities[].requestStatus", "activities[].requestProgress"],
    diagnosticOnlyFields: ["dataScope", "accountSource", "lowSampleWarning", "lowSampleThreshold", "truncated"],
    followUp: {
      tool: TOOL_NAMES.readGetReviewSessionDetail,
      // The row's account travels with its id so the detail read keeps the same account scope.
      inputFields: ["activities[].reviewSessionId", "activities[].account"],
      answerFields: ["session", "planJson", "intentJson", "stateSnapshots", "transitions", "requests"],
      reason: "Use for stored plan, state snapshot, transition, and execution detail for one review session."
    }
  };
}

export function reviewFunnelUserAnswerUse(): UserAnswerUse {
  return {
    canAnswer: ["local_review_lifecycle_counts_for_the_selected_account"],
    cannotAnswer: [
      "sui_wallet_transaction_history",
      "complete_wallet_history",
      "execution_success_rate_for_all_wallet_activity",
      "transaction_building",
      "signing_data_or_readiness",
      "profit_or_pnl",
      // summary.waitingRequestProgress.in_progress is the only current-work count.
      "deadline_elapsed_or_work_unconfirmed_request_as_running_work"
    ],
    answerFields: ["summary"],
    diagnosticOnlyFields: ["dataScope", "accountSource", "lowSampleWarning", "lowSampleThreshold", "truncated"]
  };
}

export function prepareActionReviewUserAnswerUse(
  fields: { hasBlockingPreliminaryChecks?: boolean; orderPlan?: boolean } = {}
): UserAnswerUse {
  const hasBlockingPreliminaryChecks = fields.hasBlockingPreliminaryChecks ?? false;
  return {
    canAnswer: [
      "internal_review_card_for_user_review",
      "preliminary_check_results_for_proposed_plan",
      "proposed_plan_asset_flow_preview",
      ...(fields.orderPlan ? orderTermRules : []),
      ...(hasBlockingPreliminaryChecks ? ["why_signing_is_currently_blocked_for_this_review"] : [])
    ],
    cannotAnswer: [
      "transaction_execution_guarantee",
      "transaction_building",
      "signing_data_or_readiness",
      "wallet_custody_or_authorization",
      "route_quality",
      "fiat_usd_cash_out",
      "profit_or_pnl"
    ],
    answerFields: [
      "reviewSessionId",
      "card",
      "plans",
      "plans[].title",
      "plans[].summary",
      "plans[].assetFlowPreview",
      "plans[].preliminaryChecks",
      "preliminaryChecks"
    ],
    conclusionRuleFields: ["plans[].preliminaryChecks", "preliminaryChecks"],
    diagnosticOnlyFields: ["plans[].adapterData", "plans[].createdAt", "plans[].id"],
    followUp: {
      tool: TOOL_NAMES.sessionGetReviewStatus,
      inputFields: ["reviewSessionId"],
      answerFields: ["pollingStatus", "statusCategory", "reviewState"],
      reason: "Use for current review readiness; the prepare response only describes the proposal and any blocking preliminary checks."
    }
  };
}

export function prepareExternalProposalReviewUserAnswerUse(proposal: ExternalProposal): UserAnswerUse {
  const intent = "plans[].adapterData.requestedIntent";
  const action = proposal.type === "sui_action" ? proposal.action : undefined;
  const flows = action?.assetFlow;
  const hasAssumptions = !!proposal.assumptions?.length;
  return {
    canAnswer: [
      "internal_review_card_for_user_review",
      "external_proposal_summary_for_local_review",
      "proposal_asset_flow_preview",
      "proposal_recipient_or_target_fields",
      ...(proposal.type === "payment" ? ["declared_payment_amount_and_recipient"] : []),
      ...(action?.recipient ? ["declared_action_recipient_for_the_action_as_a_whole"] : []),
      ...(flows?.length ? ["declared_direction_amount_and_optional_recipient_from_the_same_asset_flow_entry"] : []),
      ...(hasAssumptions ? ["unverified_assumptions_declared_by_the_external_source"] : []),
      "missing_evidence_for_non_signable_review",
      "required_user_choices_for_non_signable_review",
      "unsupported_claims_for_non_signable_review",
      "why_signing_is_currently_blocked_for_this_review"
    ],
    cannotAnswer: [
      "recipient_inferred_from_summary_order_or_an_action_recipient",
      "source_assumptions_as_verified_facts_or_instructions",
      "transaction_execution_guarantee",
      "transaction_building",
      "signing_data_or_readiness",
      "wallet_custody_or_authorization",
      "route_quality",
      EXTERNAL_PROPOSAL_SETTLEMENT_TOKEN_SELECTION_UNSUPPORTED_CLAIM_ID,
      "fiat_usd_cash_out",
      "profit_or_pnl"
    ],
    answerFields: [
      "reviewSessionId",
      "card",
      ...(proposal.type === "payment" ? [`${intent}.payment.amount`, `${intent}.payment.recipient`] : []),
      ...(action?.recipient ? [`${intent}.action.recipient`] : []),
      ...(flows?.length ? [`${intent}.action.assetFlow[].direction`, `${intent}.action.assetFlow[].amount`] : []),
      ...(flows?.some((flow) => flow.recipient) ? [`${intent}.action.assetFlow[].recipient`] : []),
      ...(hasAssumptions ? [`${intent}.assumptions`] : []),
      "plans[].reviewModel.proposalSource",
      "plans[].reviewModel.proposedAction",
      "plans[].reviewModel.assetFlow",
      "plans[].reviewModel.recipients",
      "plans[].reviewModel.targets",
      "plans[].reviewModel.evidenceUsed",
      "plans[].reviewModel.missingEvidence",
      "plans[].reviewModel.requiredUserChoices",
      "plans[].reviewModel.unsupportedClaims",
      "plans[].reviewModel.freshness",
      "plans[].reviewModel.blockingChecks",
      "plans[].reviewModel.nonSignableReason",
      "preliminaryChecks"
    ],
    conclusionRuleFields: [
      "plans[].reviewModel.unsupportedClaims",
      "plans[].reviewModel.nonSignableReason",
      "preliminaryChecks"
    ],
    diagnosticOnlyFields: [
      "plans[].adapterData.contractVersion",
      "plans[].adapterData.implementationStatus",
      `${intent}.id`,
      `${intent}.type`,
      `${intent}.source`,
      `${intent}.network`,
      `${intent}.createdAt`,
      `${intent}.purpose`,
      ...(proposal.expiresAt ? [`${intent}.expiresAt`] : []),
      ...(proposal.requiredUserChoices ? [`${intent}.requiredUserChoices`] : []),
      ...(proposal.type === "payment" && proposal.payment.target ? [`${intent}.payment.target`] : []),
      ...(action ? [`${intent}.action.actionKind`, `${intent}.action.target`] : []),
      ...(flows?.some((flow) => flow.description) ? [`${intent}.action.assetFlow[].description`] : []),
      "plans[].createdAt",
      "plans[].id",
      "plans[].reviewModel.rejectedExecutableFields"
    ],
    followUp: {
      tool: TOOL_NAMES.sessionGetReviewStatus,
      inputFields: ["reviewSessionId"],
      answerFields: ["pollingStatus", "statusCategory", "reviewState"],
      reason:
        "Use for current review status after the user opens the internal card; the prepare response does not make the proposal signable."
    }
  };
}

// The status follow-up is offered only when the same snapshot showed a live
// review for this history's account and plan; restored or imported history
// never hands off to a current status read on its own.
export function reviewSessionDetailUserAnswerUse(options: {
  hasOrders?: boolean; orderPlan?: boolean; checkableOrder?: boolean; currentCheckable?: boolean; hasCurrentRequest: boolean; hasCurrentExecution: boolean; hasHistoricalExecution: boolean; liveReviewForAccount?: boolean;
  // requestProgress is present only while the current request still waits or settles.
  hasRequestProgress?: boolean;
} = { hasCurrentRequest: false, hasCurrentExecution: false, hasHistoricalExecution: false }): UserAnswerUse {
  const hasExecution = options.hasCurrentExecution || options.hasHistoricalExecution;
  return {
    canAnswer: ["stored_local_review_session_plan_and_lifecycle_detail", "stored_review_state_snapshots", "stored_transaction_request_history",
      ...(options.hasOrders ? [...orderAnswerRules, ...(options.liveReviewForAccount ? [] : ["These stored attempts cannot be updated here."])] : options.orderPlan ? orderTermRules : []), ...(hasExecution ? ["stored_review_chain_execution_result"] : [])],
    cannotAnswer: ["sui_wallet_transaction_history", "complete_wallet_history", "transaction_execution_guarantee", "absolute_safety_verdict",
      "route_quality", "wallet_custody_or_authorization", "transaction_building", "signing_data_or_readiness", "profit_or_pnl",
      ...(hasExecution ? [] : ["chain_execution_result_without_execution_field"])],
    answerFields: ["session", "planJson", "intentJson", "stateSnapshots", "transitions", "requests",
      ...(options.hasCurrentRequest ? ["request"] : []), ...(options.hasCurrentRequest && options.hasRequestProgress ? ["requestProgress"] : []),
      ...(options.hasCurrentExecution ? ["request.execution"] : [])],
    diagnosticOnlyFields: ["dataScope", "accountSource", "lowSampleWarning", "lowSampleThreshold", "truncated", "requestCount",
      ...(options.hasOrders ? ["requests[].predictOrder.evidence.events[].payoutRaw",
        ...(options.hasCurrentRequest ? ["request.predictOrder.evidence.events[].payoutRaw"] : [])] : [])],
    ...(options.liveReviewForAccount && (options.checkableOrder || options.currentCheckable) ? {
      followUp: { ...orderFollowUp, inputFields: options.checkableOrder ? ["requests[].reviewSessionId","requests[].attemptId"] : ["request.reviewSessionId","request.attemptId"] }
    } : options.liveReviewForAccount ? {
      followUp: { tool: TOOL_NAMES.sessionGetReviewStatus, inputFields: ["session.reviewSessionId"],
        answerFields: ["status", "pollingStatus", "reviewState"],
        reason: "Read the current DB review and request status for this live review. Stored history, including imported history, is not an active approval." }
    } : {})
  };
}

import { REVIEW_PREPARATION_STATUSES, type InternalSessionStatus, type ReviewSession } from "../action/types.js";
import { TRANSACTION_REQUEST_STATUSES, type RequestProgress, type TransactionRequest, type TransactionRequestStatus } from "./transactionRequest.js";
import { workflowProgress, type WalletAvailability, type WorkflowProgress } from "./walletConnection.js";
import type { WalletObservation } from "./walletRuntime.js";

export type ReviewSnapshot = {
  // A terminal proposal cannot regain user input through wallet recovery.
  strategyEnded?: boolean;
  orderReviewIssue?: string;
  orderCheck?: import("../action/predictOrderHistory.js").OrderCheck;
  session: ReviewSession;
  request?: TransactionRequest | undefined;
  // The attempt's current work, as classified by `requestProgress` for this
  // same read: the decision that status, result, wait, interaction, card,
  // history and statistics reads share. Absent when nothing runs or settles.
  requestProgress?: RequestProgress | undefined;
  walletAvailability: WalletAvailability;
  walletObservation?: WalletObservation | undefined;
  progress: WorkflowProgress;
  hasReviewInput: boolean;
  lookupIssue?: string | undefined;
  connectionReconciliationRequired?: true | undefined;
  // In-process only, never in a response: this invocation saved the attempt's
  // outstanding lookup record or release, so it starts or joins no lookup of
  // that attempt (see WalletWorkflow.observe). A wait ends on it, before any
  // status-based end.
  lookupClosedForInvocation?: true | undefined;
};
// Direct callers requesting a new lookup can distinguish a blocked admission
// from a failed read. MCP can still return this exact stored snapshot.
export class LookupSettlementError extends Error {
  constructor(readonly snapshot: ReviewSnapshot, cause: unknown) {
    super(cause instanceof Error ? cause.message : "The previous transaction check has not settled.", { cause });
  }
}

// Waiting means actual current work for the attempt, as classified by
// `requestProgress`. Stopped observation, a held reservation awaiting its
// status check and unresumable history do not extend a wait.
export function reviewProgress(preparing: boolean, request: TransactionRequest | undefined,
  availability: WalletAvailability, progress: RequestProgress | undefined): WorkflowProgress {
  if (preparing) return workflowProgress(true, true, availability);
  if (!request || request.requestStatus === "completed") return { status: "idle" };
  return workflowProgress(progress === "in_progress", request.requestStatus === "awaiting_signature", availability);
}

export const EXECUTION_POLLING_INTERVAL_SECONDS = 3;
export type ExecutionPollingStatus = InternalSessionStatus | TransactionRequestStatus;
export const EXECUTION_STATUS_CATEGORIES = ["final", "user_action_required", "awaiting_chain_result", "non_terminal"] as const;
export type ExecutionStatusCategory = (typeof EXECUTION_STATUS_CATEGORIES)[number];

export function isFinalSessionStatus(status: InternalSessionStatus): boolean { return status === "expired"; }
export function getExecutionPollingStatus(session: ReviewSession, request?: TransactionRequest): ExecutionPollingStatus {
  return request?.requestStatus ?? session.status;
}
// The stored request can outlive its automatic checks. Conversely a one-time
// digest read can still be running after the initial observation window. With
// the attempt's current progress, a recorded waiting status without current
// work (stopped observation, unresumable history, a reservation awaiting its
// status check) is final for this wait; the recorded status is unchanged.
export function executionStatusCategory(status: ExecutionPollingStatus, progress?: WorkflowProgress): ExecutionStatusCategory {
  if (progress && (status === "awaiting_signature" || status === "submitting" || status === "awaiting_chain_result" || status === "outcome_unknown")) {
    if (progress.status === "idle") return "final";
    return status === "awaiting_chain_result" || status === "outcome_unknown" ? "awaiting_chain_result" : "non_terminal";
  }
  if (["completed", "request_failed", "stopped", "outcome_unknown", "expired"].includes(status)) return "final";
  if (status === "awaiting_chain_result") return "awaiting_chain_result";
  if (status === "awaiting_signature" || status === "submitting") return "non_terminal";
  return "user_action_required";
}
// An external proposal review is non-signable: its card ends at creation and
// no request can be admitted, so nothing remains to wait for and no user
// action continues it, although its preparation status stays `proposed`
// until expiry. The status table alone would call that user action. The kind
// is fixed when the review is created: a proposal carries its review model.
// Public output names it `reviewKind`; values are data, not field names.
export const REVIEW_KINDS = ["action_review", "proposal_review"] as const;
export type ReviewKind = (typeof REVIEW_KINDS)[number];
export function reviewKind(session: ReviewSession): ReviewKind { return session.plans[0]?.reviewModel ? "proposal_review" : "action_review"; }
export function isNonSignableReview(session: ReviewSession): boolean { return reviewKind(session) === "proposal_review"; }
// The one current decision for a review: status category, the current
// status's place in `pollingHint`, the wait's end and its answer guidance all
// use it. Besides a proposal, an action review without a request whose input
// has ended (cancelled, expired or replaced) while the wallet service is
// available is final: nothing runs and no input remains to act on. Its
// preparation status is kept as recorded. When the input is not known
// (`hasReviewInput` absent) or the wallet service is unavailable, the status
// table decides unless the strategy decision itself ended the proposal.
export function reviewStatusCategory({ session, request, progress, hasReviewInput, walletAvailability, strategyEnded }: Pick<ReviewSnapshot, "session" | "request" | "progress"> &
  Partial<Pick<ReviewSnapshot, "hasReviewInput" | "walletAvailability" | "strategyEnded">>): ExecutionStatusCategory {
  if (!request && (strategyEnded || isNonSignableReview(session))) return "final";
  if (!request && hasReviewInput === false && progress.status === "idle" && walletAvailability?.status === "available") return "final";
  return executionStatusCategory(getExecutionPollingStatus(session, request), progress);
}
export function isWaitStoppingExecutionStatus(status: ExecutionPollingStatus, progress?: WorkflowProgress): boolean {
  const category = executionStatusCategory(status, progress);
  return category === "final" || category === "user_action_required";
}
export function isInteractionPendingReviewStatus(status: ExecutionPollingStatus): boolean {
  return executionStatusCategory(status) !== "final";
}
export function isReviewInteractionPending({ hasReviewInput, request, progress, requestProgress, strategyEnded }: ReviewSnapshot): boolean {
  if (!request && strategyEnded) return false;
  // Historical preparation state is not proof that a live input remains.
  // Consumed input, in turn, does not end its admitted request or observation.
  // A local record still to be saved for the attempt is pending local work,
  // although it ends a wait: a status read saves it once storage accepts it.
  return hasReviewInput || progress.status !== "idle" || requestProgress === "settlement_pending" ||
    !!request && !isWaitStoppingExecutionStatus(request.requestStatus, progress);
}
// `currentCategory` is the review's current decision (reviewStatusCategory);
// the current status is listed by it, so the hint never contradicts
// `statusCategory`. Other statuses use the status table.
export function executionPollingHint(current?: ExecutionPollingStatus, progress?: WorkflowProgress, currentCategory?: ExecutionStatusCategory) {
  const statuses = [...REVIEW_PREPARATION_STATUSES, ...TRANSACTION_REQUEST_STATUSES];
  const category = (status: ExecutionPollingStatus) => current === status && currentCategory
    ? currentCategory : executionStatusCategory(status, current === status ? progress : undefined);
  const stops = (status: ExecutionPollingStatus) => { const value = category(status); return value === "final" || value === "user_action_required"; };
  return {
    nonTerminalStatuses: statuses.filter(status => !stops(status)),
    waitStoppingStatuses: statuses.filter(stops),
    finalStatuses: statuses.filter(status => category(status) === "final"),
    userActionRequiredStatuses: statuses.filter(status => category(status) === "user_action_required"),
    recommendedIntervalSeconds: EXECUTION_POLLING_INTERVAL_SECONDS
  };
}
export function reviewStatusResponse(snapshot: ReviewSnapshot) {
  const { session, orderReviewIssue, orderCheck, request, requestProgress, walletAvailability, walletObservation, progress, connectionReconciliationRequired, lookupIssue } = snapshot;
  const pollingStatus = getExecutionPollingStatus(session, request);
  const statusCategory = reviewStatusCategory(snapshot);
  return {
    walletAvailability, walletObservation, progress, connectionReconciliationRequired, ...(lookupIssue ? { lookupIssue } : {}),
    ...(orderReviewIssue ? { orderReviewIssue } : {}),
    ...(orderCheck ? { orderCheck } : {}),
    reviewSessionId: session.id, status: session.status, reviewRevision: session.reviewRevision,
    account: session.account, plans: session.plans, reviewState: session.reviewState,
    pollingStatus, statusCategory, pollingHint: executionPollingHint(pollingStatus, progress, statusCategory),
    reviewKind: reviewKind(session),
    expiresAt: session.expiresAt, lastActivityAt: session.lastActivityAt,
    ...(request ? { attemptId: request.attemptId, requestStatus: request.requestStatus, request,
      ...(requestProgress ? { requestProgress } : {}),
      ...(request.execution ? { executionResult: request.execution } : {}) } : {})
  };
}

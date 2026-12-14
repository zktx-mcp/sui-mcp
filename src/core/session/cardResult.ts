import type { CardRecord, CardState } from "./cardSession.js";
import type { WalletConnection } from "./walletConnection.js";
import { lookupFailureMessages, receiptObservationMessages, type TransactionRequest } from "./transactionRequest.js";
import type { ReviewSession, ReviewState } from "../action/types.js";
import { assertNoForbiddenMcpFields } from "../action/forbiddenFields.js";
import { closedWalletCardSchema, closedReviewCardSchema, REVIEW_BOUNDARY } from "./workflowView.js";
import { cardObservationStopped, fixedReviewTarget, type CardStopEffect } from "./workflowState.js";
import { publicReviewState } from "../action/reviewStateValidation.js";
import { withPublicEffectsStatus } from "../action/suiChainReceiptMapping.js";
import { publicReceiptCardData } from "../read/readCardResult.js";

// Pure projections of facts supplied by the domain committing the outcome.
// No clock, current-wallet lookup, network read or subsequent cleanup is used.
export type WalletPendingWork = "approval_response" | "session_removal" | "session_status";
export function walletCardResult(record: CardRecord, at: Date, input: {
  message: string; connection?: WalletConnection | undefined; pendingWork?: WalletPendingWork | undefined;
}) {
  return closedWalletCardSchema.parse({ kind: record.state.kind, allowedActions: [], observe: false, actionRemainingMs: 0,
    result: { message: input.message, recordedAt: at.toISOString(), ...(input.pendingWork ? { pendingWork: input.pendingWork } : {}) },
    ...(input.connection?.walletName ? { walletName: input.connection.walletName } : {}),
    networks: (input.connection?.chainResults ?? []).map(({ chainId, status }) => ({ chainId, status })) });
}
export function reviewCardResult(record: CardRecord, at: Date, input: {
  session?: ReviewSession | undefined; request?: TransactionRequest | undefined;
  state?: ReviewState | undefined; receipt?: unknown; observationStopped: boolean;
  // The effect this card's own admitted stop committed, when the card closes by it.
  stopEffect?: CardStopEffect | undefined;
}) {
  const { session, request, state } = input;
  if (request && request.reviewSessionId !== record.state.input.reviewSessionId) throw new Error("The request does not belong to this card.");
  const target = session && !session.plans[0]?.reviewModel ? fixedReviewTarget(session, record.state.input) : undefined;
  const mode = record.scope === "review_manage" ? "review_manage" : "review";
  const stopped = !request?.execution && cardObservationStopped(record, input.observationStopped);
  // The latest lookup's saved failure is newer than the node observation it kept.
  const requestFact = request?.lookupFailure && !request.execution ? lookupFailureMessages[request.lookupFailure.reason]
    : request?.lastObservation ? receiptObservationMessages[request.lastObservation.kind]
    : request?.reason ?? "No chain execution result has been confirmed.";
  // A restart ends this card only. Only an accepted result check was cut off;
  // any other card reports the request's own saved stage.
  const message = record.state.error ?? (request?.execution ? request.execution.status === "success" ? "Transaction succeeded on Sui." : "Transaction failed on Sui."
    : request && record.state.reason === "server_restarted" ? mode === "review_manage" && record.acceptedInput?.action === "read_result"
      ? "The server restarted before this transaction check finished. This check did not record a chain result."
      : `This card ended when the server restarted. ${request.reason ?? requestFact}`
    : mode === "review_manage" && record.state.reason === "expired" ? "This result lookup expired. Ask in chat for a new result card for the same transaction."
    : input.stopEffect === "card_wait" && request && !request.execution
      ? "This card stopped waiting for its transaction check. Automatic result checks were already stopped. A check already sent may still record its result in this request's history. This does not cancel the transaction. Ask in chat for a new result card for the same transaction."
    : stopped && request && request.requestStatus !== "stopped" ? "Result checking was stopped. This does not cancel the transaction. Ask in chat for a new result card for the same transaction."
    : request ? requestFact
    : session?.plans[0]?.reviewModel ? "This proposal review has ended. It provided no wallet approval or execution."
    : record.state.reason === "cancelled" ? "This review was cancelled. No approval request was sent."
    : record.state.reason === "expired" ? "This review expired. Ask in chat for a new transaction review."
    : record.state.reason === "server_restarted" ? "This review ended when the server restarted. Ask in chat for a new transaction review."
    : "This review has ended.");
  const gas = state?.simulation?.gasCostSummary;
  const result = closedReviewCardSchema.parse({ kind: "review", mode, allowedActions: [], observe: false, actionRemainingMs: 0,
    result: { message, recordedAt: at.toISOString() }, boundary: REVIEW_BOUNDARY,
    ...(target ? { reviewTarget: target } : {}),
    ...(session?.plans[0] ? { review: { reviewSessionId: session.id, plan: session.plans[0], reviewRevision: request?.reviewRevision ?? session.reviewRevision,
      status: Date.parse(session.expiresAt) <= at.getTime() ? "expired" : session.status, account: state?.account ?? session.account, preparing: false,
      ...(state ? { state } : {}), ...(!request && session.preparationError ? { error: session.preparationError } : {}) } } : {}),
    ...(request ? { request } : {}), ...(stopped ? { observationStopped: true } : {}),
    ...(input.stopEffect && record.state.reason === "cancelled" ? { stopEffect: input.stopEffect } : {}),
    ...(input.receipt === undefined ? {} : { receipt: input.receipt }),
    ...(gas ? { netGasMist: (BigInt(gas.computationCostRaw) + BigInt(gas.storageCostRaw) - BigInt(gas.storageRebateRaw)).toString() } : {}) });
  assertNoForbiddenMcpFields(result); return result;
}
// Public form of a closed Review card saved by any version. The saved request
// and its execution are first validated against each other by the card schema
// (attempt, review, plan, digest and sender), and a saved receipt must be the
// request's transaction; only then are effects statuses and review checks
// converted. The saved record, its revision and times are not changed.
export function publicClosedReviewCard(data: unknown) {
  const card = closedReviewCardSchema.parse(data);
  const request = card.request?.execution ? { ...card.request, execution: withPublicEffectsStatus(card.request.execution) } : card.request;
  const state = card.review?.state ? publicReviewState(card.review.state) : undefined;
  const receipt = card.receipt === undefined ? undefined : publicReceiptCardData(card.receipt, card.request?.transactionDigest);
  return closedReviewCardSchema.parse({ ...card, ...(request ? { request } : {}),
    ...(card.review && state ? { review: { ...card.review, state } } : {}), ...(receipt === undefined ? {} : { receipt }) });
}
export function endedCardMessage(reason: CardState["reason"]): string {
  return reason === "cancelled" ? "This card was cancelled." : reason === "expired" ? "The input period ended."
    : reason === "server_restarted" ? "This card ended when the server restarted." : "This card has ended.";
}

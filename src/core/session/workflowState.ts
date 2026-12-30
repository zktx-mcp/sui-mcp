import type { ReviewSession, ReviewState } from "../action/types.js";
import type { CardRecord, ReceiptDisplay } from "./cardSession.js";
import { CONNECTION_RECONCILIATION_MESSAGE, walletConnectionEligibility, usableWalletConnection, connectionHasSuiSigningScope, projectWalletConnection, type WalletAvailability, type ConnectionView, type AssetReadAccount, type WalletConnectionPresence } from "./walletConnection.js";
import { canReadReceipt, userStopEffect, SIGN_DISPATCH_DECISION_GRACE_MS, type RequestWorkFacts, type TransactionRequest, type TransactionRequestStatus,
  type UserStopEffect } from "./transactionRequest.js";
import type { RequestAuthority } from "./sqliteWalletWorkflowStore.js";
import type { ReviewEvaluationCandidate } from "./reviewValidity.js";
import type { EventLogRecord } from "../eventlog/sink.js";
import type { WalletObservation } from "./walletRuntime.js";
import { SUI_MAINNET_WALLET_CHAIN, type WalletChainId } from "./chainAccounts.js";
import type { WalletConnectionOperation, PendingWalletConnectionOperation } from "./walletConnectionOperations.js";
import { parseSuiAddress } from "../suiAddress.js";

export const workflowActions = ["connect", "disconnect", "stop_connection", "prepare_review",
  "request_signature", "cancel", "stop_waiting", "read_result"] as const;
export type WorkflowAction = (typeof workflowActions)[number];

// A management card can wait for its one accepted lookup while automatic
// observation of the same attempt stays stopped for everyone else.
export function cardObservationStopped(record: CardRecord, stopped: boolean): boolean {
  return stopped && !(record.scope === "review_manage" && record.acceptedInput?.action === "read_result" &&
    record.state.reason !== "cancelled");
}
// Current work facts for one attempt, from its live record and the owner's
// in-process lookup. Every reader of progress uses this one projection.
export function attemptWorkFacts(authority: Pick<RequestAuthority, "owner_id" | "observation_stopped" | "lookup_pending" | "signature_deadline" | "lookup_deadline"> | undefined,
  ownerId: string, work: LookupWork | undefined): RequestWorkFacts {
  const owned = authority?.owner_id === ownerId;
  const lookup = owned && authority?.lookup_pending === 1 && work?.running
    ? work.explicit ? "explicit" as const : "automatic" as const : undefined;
  return { live: authority ? { observationStopped: authority.observation_stopped === 1, lookupReserved: authority.lookup_pending === 1, owned,
      signatureDeadline: authority.signature_deadline, lookupDeadline: authority.lookup_deadline } : undefined,
    ...(lookup ? { lookup } : {}), ...(owned && !work?.running && work?.repair ? { lookupFinished: true } : {}),
    ...(owned && work?.approvalEnd ? { signatureOutcomeUnsaved: true } : {}) };
}
// The one effect a stop selected on one card commits. `approval_wait` revokes
// the approval; `result_observation` stops automatic result checks of the
// attempt for every card; `card_wait` ends only this management card's wait for
// its accepted one-time lookup while automatic checks are already stopped. It
// cancels no issued lookup or transaction: that lookup may still settle, and
// its result stays in the request history.
export const CARD_STOP_EFFECTS = ["approval_wait", "result_observation", "card_wait"] as const;
export type CardStopEffect = (typeof CARD_STOP_EFFECTS)[number];
// The effects a card's business input can select for its bound attempt. A
// selection stays valid while these effects stay the same; publication asks
// only cards whose effects changed to select again.
export type CardSelectionEffects = { stop?: CardStopEffect | undefined; lookup: boolean };
export function cardSelectionEffects(record: CardRecord, status: TransactionRequestStatus, observationStopped: boolean): CardSelectionEffects {
  const effect: UserStopEffect | undefined = userStopEffect(status);
  const stop: CardStopEffect | undefined = effect === "approval_wait" ? effect
    : effect !== "result_observation" ? undefined
    : !observationStopped ? effect
    : !cardObservationStopped(record, observationStopped) ? "card_wait" : undefined;
  return { stop, lookup: record.scope === "review_manage" && canReadReceipt(status, true) };
}
export const workflowNextSteps = ["none", "wait", "check_status", "open_settings", "request_disconnect", "request_review"] as const;
export const STRATEGY_RECOVERY = "Check the saved round in chat. This strategy proposal cannot be replaced. A direct order requires a separate request and review.";
export const SIGNING_SCOPE_MISSING_MESSAGE = "This wallet connection can read the fixed address but did not approve transaction signing (the sui_signTransaction method with account and network change events). Ask in chat for a Disconnect card, connect again approving signing, then ask for a new transaction review.";
export type WorkflowNextStep = { kind: (typeof workflowNextSteps)[number]; message?: string; reason?: string };

// The first cause that ended an approval here while its status write is not
// saved: a signing outcome this owner observed (`outcome`), or a mandatory
// system revocation such as a service loss, connection change or disconnect
// (`revocation`). Both close the approval; only a revocation also cancels a
// sign command still with the SDK child.
export type ApprovalEndCause = "outcome" | "revocation";
// In-process facts about one attempt's result lookup, kept by the workflow
// owner. They describe local housekeeping only and grant no authority.
export type LookupWork = {
  running: boolean;
  // The running lookup was requested for the digest rather than for automatic
  // observation. Its result is used even after automatic checks stopped.
  explicit?: boolean | undefined;
  // A finished lookup whose failure record or reservation release is not saved.
  repair?: { failureUnrecorded: boolean; message?: string | undefined } | undefined;
  // The approval ended here by this unsaved first cause.
  approvalEnd?: ApprovalEndCause | undefined;
};
// The one decision whether an admitted approval can still be revoked: still
// awaiting approval, holding signing permission, before its signing deadline
// (the dispatch-decision grace after it extends nothing), and with no terminal
// outcome or mandatory revocation that this owner holds unsaved. A user stop,
// its card eligibility, Disconnect and restart impact and their final
// admission all use it, so a stop is never admitted for an approval that has
// already ended even when the stored revision has not changed yet.
export function approvalRevocable(row: { request_status: string; can_submit: number; signature_deadline: string }, at: number,
  owner: Pick<LookupWork, "approvalEnd"> | undefined): boolean {
  return row.request_status === "awaiting_signature" && row.can_submit === 1 && Date.parse(row.signature_deadline) > at &&
    !owner?.approvalEnd;
}
// One typed settlement decision for an attempt's lookup reservation. Callers
// branch on `kind`; messages are display text only and are never parsed.
export type LookupSettlement =
  | { kind: "running" }
  | { kind: "failure_record_outstanding"; message: string }
  | { kind: "release_outstanding"; message: string }
  | { kind: "settled" }
  | { kind: "unproven_reservation"; message: string };
export const LOOKUP_SETTLEMENT_REASONS = {
  failure_record_outstanding: "lookup_failure_unrecorded",
  release_outstanding: "lookup_release_pending",
  unproven_reservation: "lookup_unconfirmed"
} as const;
export type LookupSettlementReason = (typeof LOOKUP_SETTLEMENT_REASONS)[keyof typeof LOOKUP_SETTLEMENT_REASONS];
export const LOOKUP_SETTLEMENT_NEXT_STEP_MESSAGES: Record<LookupSettlementReason, string> = {
  lookup_failure_unrecorded: "The previous check ended, but its failure has not been saved yet. Check status to save it. No lookup, signature or submission is sent by that check.",
  lookup_release_pending: "The previous check finished. Its saved observation is shown. Check status to finish saving that check before requesting another lookup.",
  lookup_unconfirmed: "A previous check of this transaction has not been confirmed as finished, so no new lookup is started. Check status again later."
};
// A reservation is never cleared on a guess. Without proof that this owner
// finished the lookup, a held reservation stays unproven until recovery.
export function lookupSettlement(authority: Pick<RequestAuthority, "owner_id" | "lookup_pending"> | undefined, ownerId: string,
  work: LookupWork | undefined): LookupSettlement {
  if (!authority || authority.lookup_pending !== 1) return { kind: "settled" };
  if (work?.running && authority.owner_id === ownerId) return { kind: "running" };
  if (work?.repair) {
    // The message is the saved lookup error or the existing release notice.
    return work.repair.failureUnrecorded
      ? { kind: "failure_record_outstanding", message: work.repair.message ?? "The saved request could not be checked. Check the same digest again." }
      : { kind: "release_outstanding", message: work.repair.message ?? "The previous check finished. Its saved observation is shown. Check status before requesting another lookup." };
  }
  return { kind: "unproven_reservation", message: LOOKUP_SETTLEMENT_NEXT_STEP_MESSAGES.lookup_unconfirmed };
}
// The wallet's terminal answer (for example a decline) was observed by this
// owner but its status write is not saved. Its one remedy is the same status
// check: it saves the observed answer and sends nothing to the wallet or chain.
export const SIGNATURE_OUTCOME_UNSAVED_REASON = "signature_outcome_unsaved";
const SIGNATURE_OUTCOME_UNSAVED_STEP: WorkflowNextStep = { kind: "check_status", reason: SIGNATURE_OUTCOME_UNSAVED_REASON,
  // The outcome may be a wallet answer, a request that was never sent or one
  // whose answer was not confirmed; this step states none of them.
  message: "This approval request has ended here, but saving its outcome has not finished. Check status to save it. No signature or submission is sent by that check." };
// Every `check_status` reason whose remedy is a status-only read that saves a
// local record for the attempt (`requestProgress: "settlement_pending"`).
export const LOCAL_SETTLEMENT_REASONS: readonly string[] = [...Object.values(LOOKUP_SETTLEMENT_REASONS), SIGNATURE_OUTCOME_UNSAVED_REASON];
export function lookupSettlementNextStep(settlement: LookupSettlement): WorkflowNextStep | undefined {
  if (settlement.kind === "running" || settlement.kind === "settled") return undefined;
  const reason = LOOKUP_SETTLEMENT_REASONS[settlement.kind];
  return { kind: "check_status", reason, message: LOOKUP_SETTLEMENT_NEXT_STEP_MESSAGES[reason] };
}
export function walletServiceNextStep(status: Exclude<WalletAvailability["status"], "available">) {
  return { kind: status === "unavailable" ? "open_settings" : "wait", reason: "wallet_unavailable",
    message: status === "unavailable" ? "Open Settings, then Troubleshooting, to restart the connection service. No wallet request was sent."
      : "Wait for the connection service to finish starting, then check status." } as const;
}
export function walletActionDecision(facts: ConnectionFacts & { walletAvailability: Pick<WalletAvailability, "status"> },
  action: "connect" | "disconnect", targetId?: string): { allowed: boolean; nextStep: WorkflowNextStep } {
  const deny = (kind: WorkflowNextStep["kind"], reason: string, message: string) => ({ allowed: false, nextStep: { kind, reason, message } });
  if (facts.walletAvailability.status !== "available") return { allowed: false, nextStep: walletServiceNextStep(facts.walletAvailability.status) };
  if (facts.pendingOperation) return deny("check_status", "operation_busy", "Wait for the current wallet operation and its cleanup to finish, then check this request's status.");
  const selection = walletConnectionEligibility(facts.connection, Date.parse(facts.evaluatedAt), facts.connectionPresence, facts.activeAccount, facts.readAddressCleared);
  if (!facts.connectionPresence.confirmed || !facts.connectionPresence.managed || selection.connectionReconciliationRequired) return deny("check_status", "connection_state_unconfirmed",
    selection.connectionReconciliationRequired ? CONNECTION_RECONCILIATION_MESSAGE : "The wallet session has not been confirmed. Check its status before continuing.");
  if (action === "connect") {
    if (!facts.requestedChains.length) return deny("open_settings", "wallet_networks_required", "Choose networks in Settings before requesting a wallet connection.");
    return selection.pairingAllowed ? { allowed: true, nextStep: { kind: "none" } }
      : deny("request_disconnect", "connection_present", "Ask in chat for a Disconnect card before requesting a new wallet connection.");
  }
  if (targetId && facts.connection?.connectionId !== targetId) return deny("check_status", "connection_target_changed", "The wallet session for this card is no longer current. Ask in chat for current connection status.");
  return selection.manageable ? { allowed: true, nextStep: { kind: "none" } }
    : deny("none", "no_session_to_disconnect", "There is no current wallet session to disconnect. No request was sent.");
}

export type { ConnectionView } from "./walletConnection.js";
export type ReviewWalletTarget = { connectionId: string; account: string };
// A target comes from the original card or that same review's stored binding,
// never from the current wallet or the optional address used for public reads.
export function fixedReviewTarget(session: Pick<ReviewSession, "account" | "walletConnectionId">,
  input?: Record<string, unknown>): ReviewWalletTarget | undefined {
  const hasInputTarget = input?.connectionId !== undefined || input?.account !== undefined;
  const inputId = typeof input?.connectionId === "string" && input.connectionId.length ? input.connectionId : undefined;
  const inputAccount = typeof input?.account === "string" ? parseSuiAddress(input.account) : undefined;
  if (hasInputTarget && (!inputId || !inputAccount)) return undefined;
  if (inputId && session.walletConnectionId && inputId !== session.walletConnectionId ||
      inputAccount && session.account && inputAccount !== session.account) return undefined;
  const connectionId = inputId ?? session.walletConnectionId, account = inputAccount ?? session.account;
  return connectionId && account ? { connectionId, account } : undefined;
}
// Collected from one SQLite read snapshot. This is not a maintenance request
// or authority to apply an operation; only public projections leave the core.
export type ConnectionFacts = {
  evaluatedAt: string; activeAccount?: string | undefined;
  readAddressCleared: boolean; requestedChains: WalletChainId[];
  connection?: ConnectionView | undefined;
  pendingOperation?: PendingWalletConnectionOperation | undefined;
  connectionPresence: WalletConnectionPresence;
  walletObservation?: WalletObservation | undefined;
};
export type ConnectionContext = {
  connection?: ConnectionView | undefined; walletAvailability: WalletAvailability;
  pendingOperation?: PendingWalletConnectionOperation | undefined;
  walletObservation?: WalletObservation | undefined;
  requestedChains: WalletChainId[];
  assetReadAccount: AssetReadAccount; canDisconnect: boolean;
  connectionReconciliationRequired?: true | undefined;
};
export type WorkflowEligibilityFacts = ConnectionFacts & {
  ownerId: string; record?: CardRecord | undefined;
  walletAvailability: Pick<WalletAvailability, "status">;
  walletDependent?: boolean | undefined;
  connection?: ConnectionView | undefined;
  session?: ReviewSession | undefined; request?: TransactionRequest | undefined;
  authority?: RequestAuthority | undefined; busyForAccount: boolean;
  orderReviewIssue?: string | undefined;
  strategyWindow?: {deadline:string; ended:import("./predictStrategy.js").Decision["ended"]} | undefined;
  operation?: WalletConnectionOperation | undefined;
  // Without these facts a held reservation is treated as unproven.
  lookupWork?: LookupWork | undefined;
  // The running owner received the wallet's reply for the bound attempt. Lost on restart.
  walletReplyReceived?: boolean | undefined;
};
export type WorkflowFacts = WorkflowEligibilityFacts & {
  checkedGameCapacityRaw?: string;
  walletAvailability: WalletAvailability;
  walletObservation?: WalletObservation | undefined;
  hasReviewInput: boolean;
  lookupIssue?: string | undefined;
  boundReview?: ReviewState | undefined;
  receipt?: unknown; receiptDisplay?: ReceiptDisplay | undefined;
};
export type EvaluatedWorkflowState = WorkflowFacts & {
  allowedActions: WorkflowAction[]; actionRemainingMs: number; inputRemainingMs: number;
  // The effect the offered `stop_waiting` commits, present only when it is offered.
  stopEffect?: CardStopEffect | undefined;
  usableConnectionId?: string | undefined; assetReadAccount?: AssetReadAccount | undefined;
  canDisconnect: boolean; connectionReconciliationRequired?: true | undefined;
  nextStep: WorkflowNextStep; lookupSettlement: LookupSettlement;
  nextStateReadAfterMs?: number | undefined; events: EventLogRecord[];
  preparationIssue?: string | undefined;
  reviewTarget?: { connectionId: string; account: string } | undefined;
};
export type WorkflowEvaluationInput = {
  expectedCard?: CardRecord | undefined; walletAvailability: WalletAvailability;
  walletObservation?: WalletObservation | undefined;
  uiObservation?: boolean | undefined;
  // Read inside the same DB decision for the attempt the evaluation binds.
  lookupWork?: ((attemptId: string) => LookupWork) | undefined;
} & ({ purpose: "current_wallet" } | { purpose: "review"; reviewSessionId: string;
  fixedAttemptId?: string | undefined; readTarget: ReviewReadTarget; candidate: ReviewEvaluationCandidate });
// Bound before asynchronous inspection and checked again in the DB transaction.
// A live input needs current wallet eligibility even when an older attempt exists.
export type ReviewReadTarget = {
  reviewSessionId: string; attemptId?: string | undefined; walletDependent: boolean;
};

export function workflowConnectionEligibility(facts: ConnectionFacts & {
  walletAvailability: Pick<WalletAvailability, "status">; walletDependent?: boolean | undefined;
}) {
  const selection = walletConnectionEligibility(facts.connection, Date.parse(facts.evaluatedAt), facts.connectionPresence,
    facts.activeAccount, facts.readAddressCleared);
  const available = facts.walletAvailability.status === "available", dependent = facts.walletDependent !== false;
  return { selection, usableConnectionId: available && dependent ? selection.connection?.connectionId : undefined,
    assetReadAccount: !dependent ? undefined : available ? selection.assetReadAccount : { status: "address_required" as const },
    connection: projectWalletConnection(facts.connection, Date.parse(facts.evaluatedAt), facts.connectionPresence, available),
    pendingOperation: facts.pendingOperation,
    canDisconnect: available && selection.manageable,
    connectionReconciliationRequired: available && dependent ? selection.connectionReconciliationRequired : undefined };
}

// Whether `busyForAccount` is consumed for these facts: a review without an
// admitted request (its next step and account-pending projection), or an
// open review card whose input is unconsumed (preparation and signature
// eligibility, even beside an older request). Other reads, such as a stop or
// result read of an admitted attempt, do not depend on other requests for the
// account, so the guard is not computed for them.
export function accountBusyConsumed(facts: Pick<WorkflowEligibilityFacts, "record" | "session" | "request">): boolean {
  const { record, session, request } = facts;
  return !!session && !session.plans[0]?.reviewModel &&
    (!request || record?.scope === "review" && record.state.state === "ready" && record.acceptedInput === undefined);
}

// Shared domain eligibility. The DB supplies current facts at its decision
// boundary. Returned choices are advisory; admission still binds concrete input.
export function workflowEligibility(facts: WorkflowEligibilityFacts) {
  const { record, session, request, authority, walletAvailability } = facts;
  const at = Date.parse(facts.evaluatedAt);
  const cardRemaining = record?.ownerId === facts.ownerId && record.state.reason !== "cancelled"
    ? Math.max(0, Date.parse(record.state.expiresAt) - at) : 0;
  // A later-created input card cannot extend its review session. Admitted
  // requests and management cards retain their separate observation authority.
  const remaining = record?.scope === "review" && session && !request
    ? Math.min(cardRemaining, Math.max(0, Date.parse(session.expiresAt) - at)) : cardRemaining;
  const inputAvailable = remaining > 0 && record?.state.state === "ready" && record.acceptedInput === undefined &&
    (request !== undefined || !facts.strategyWindow?.ended);
  const allowedActions: WorkflowAction[] = [];
  const { selection, ...connectionEligibility } = workflowConnectionEligibility(facts);
  const reviewTarget = session && !session.plans[0]?.reviewModel ? fixedReviewTarget(session, record?.state.input) : undefined;
  const targetId = reviewTarget?.connectionId, targetAccount = reviewTarget?.account;
  const reviewConnection = walletAvailability.status === "available" && !facts.connectionPresence.unrecorded && facts.walletDependent !== false && targetId && targetAccount
    ? usableWalletConnection(facts.connection, at, facts.connectionPresence, targetId, SUI_MAINNET_WALLET_CHAIN, targetAccount) : undefined;
  const preparationIssue = session && record?.scope === "review" && !session.plans[0]?.reviewModel && !reviewTarget
    ? "This review has no matching fixed wallet target. Start a new review." : undefined;
  const scopedDisconnect = record?.scope === "disconnect";
  const walletDecision = walletActionDecision(facts, scopedDisconnect ? "disconnect" : "connect", scopedDisconnect ? String(record?.state.input.connectionId) : undefined);
  let nextStep: WorkflowNextStep = facts.operation?.status === "running" && facts.operation.cardId === record?.state.cardId
    ? { kind: "wait" } : walletDecision.nextStep;
  const disconnectTargetMatches = !scopedDisconnect || record.state.input.connectionId === facts.connection?.connectionId;
  if (record?.scope === "connect" || scopedDisconnect) {
    if (inputAvailable) {
      allowedActions.push("cancel");
      if (walletAvailability.status === "available") {
        if (record.scope === "connect" && walletDecision.allowed) allowedActions.push("connect");
        if (scopedDisconnect && walletDecision.allowed) allowedActions.push("disconnect");
      }
    }
    if (record.state.state !== "closed" && remaining > 0 && facts.operation?.action === "connect" && facts.operation.status === "running") allowedActions.push("stop_connection");
  }
  if (session && inputAvailable && record?.scope === "review" && session.status !== "expired" && Date.parse(session.expiresAt) > at && !session.preparationId) {
    allowedActions.push("cancel");
    if (!facts.orderReviewIssue && walletAvailability.status === "available" && reviewConnection && !session.plans[0]?.reviewModel) {
      if (!facts.busyForAccount && session.reviewState?.blockedReason !== "below_minimum_order") allowedActions.push("prepare_review");
      if (!facts.busyForAccount && connectionHasSuiSigningScope(reviewConnection, targetAccount!) && session.status === "ready_for_wallet_review" && session.reviewState?.transactionReviewData &&
          (!request || request.reviewRevision !== session.reviewRevision)) allowedActions.push("request_signature");
    }
  }
  const settlement = lookupSettlement(authority, facts.ownerId, facts.lookupWork);
  // An open card bound to this attempt. A running card with consumed input
  // still needs its status check after its own input period has ended.
  const bound = record && record.state.state !== "closed" && session && request && request.reviewSessionId === session.id &&
    authority && authority.owner_id === facts.ownerId &&
    (record.operationId === request.attemptId || record.scope === "review_manage" && record.state.input.attemptId === request.attemptId)
    ? { card: record, admitted: request, held: authority } : undefined;
  let stopEffect: CardStopEffect | undefined;
  if (bound && remaining > 0) {
    const { card, admitted, held } = bound;
    const effects = cardSelectionEffects(card, admitted.requestStatus, held.observation_stopped === 1);
    // An approval stop is offered only while the approval can still be revoked:
    // an observed terminal answer whose record is unsaved, a reached signing
    // deadline (also during the dispatch-decision grace) or a mandatory
    // revocation already ended the wait, so there is nothing left to stop.
    if (effects.stop && (effects.stop !== "approval_wait" ||
        approvalRevocable({ request_status: admitted.requestStatus, can_submit: held.can_submit, signature_deadline: held.signature_deadline }, at, facts.lookupWork))) {
      allowedActions.push("stop_waiting"); stopEffect = effects.stop;
    }
    // A new lookup is offered only when the previous one is settled; joining
    // a running lookup is the same read, not a second one.
    if (effects.lookup && card.state.state === "ready" && card.acceptedInput === undefined &&
        (settlement.kind === "settled" || settlement.kind === "running")) allowedActions.push("read_result");
  }
  const expiry = session && inputAvailable && record?.scope === "review" && !session.preparationId &&
    session.status === "ready_for_wallet_review" && (!request || request.reviewRevision !== session.reviewRevision)
      ? session.reviewState?.humanReadableReview?.freshness.expiresAt : undefined;
  const reviewRead = expiry && session ? Math.min(remaining, Date.parse(session.expiresAt) - at, Date.parse(expiry) - at) : undefined;
  const connectionDeadlines = inputAvailable && facts.walletDependent !== false && facts.connection?.status === "connected" &&
    (["connect", "disconnect"].includes(record?.scope ?? "") || facts.connection.connectionId === reviewTarget?.connectionId)
    ? [Date.parse(facts.connection.expiresAt) - at].filter((delay) => delay > 0) : [];
  // After the signing deadline the request no longer waits (`deadline_elapsed`),
  // but its stored outcome may wait up to the dispatch-decision grace for the
  // wallet service's reply. An open bound card reads once when that ends; this
  // read extends no approval, submission or observation.
  const graceEnd = bound?.admitted.requestStatus === "awaiting_signature" && Date.parse(bound.held.signature_deadline) <= at
    ? Date.parse(bound.held.signature_deadline) + SIGN_DISPATCH_DECISION_GRACE_MS - at : undefined;
  const proposalRead = inputAvailable && !request && facts.strategyWindow ? Date.parse(facts.strategyWindow.deadline) - at : undefined;
  const readDelays = [reviewRead, proposalRead, graceEnd, ...connectionDeadlines].filter((delay): delay is number => delay !== undefined && delay > 0);
  const nextRead = readDelays.length ? Math.min(...readDelays) : undefined;
  if (session) {
    nextStep = { kind: "none" };
    if (facts.orderReviewIssue) {
      nextStep = { kind: facts.strategyWindow ? "check_status" : "request_review", reason: "order_review_unavailable", message: facts.orderReviewIssue };
    } else if (!session.plans[0]?.reviewModel && !request) {
      if (walletAvailability.status !== "available") nextStep = walletServiceNextStep(walletAvailability.status);
      else if (facts.connectionPresence.unrecorded) nextStep = { kind: "check_status", reason: "connection_state_unconfirmed", message: CONNECTION_RECONCILIATION_MESSAGE };
      else if (facts.pendingOperation) nextStep = { kind: "check_status", reason: "operation_busy", message: "Wait for the current wallet operation and its cleanup to finish, then check this review's status." };
      else if (facts.strategyWindow && (!reviewConnection || !connectionHasSuiSigningScope(reviewConnection, targetAccount!))) {
        nextStep = { kind: "check_status", message: (reviewConnection
          ? "The original wallet connection lacks signing permission. "
          : "Check the original wallet connection in chat. ") + STRATEGY_RECOVERY };
      }
      else if (reviewTarget && connectionEligibility.connection?.connectionId === targetId && connectionEligibility.connection?.sessionPresence === "absent") nextStep = { kind: "request_review", message: "The original wallet session is no longer present. Reconnect a wallet and ask in chat for a new transaction review." };
      else if (reviewTarget && facts.connection && facts.connection.connectionId !== targetId) nextStep = { kind: "request_review", message: "This review belongs to the earlier wallet connection. Ask in chat for a new transaction review." };
      else if (!reviewConnection && connectionEligibility.canDisconnect && facts.connection?.connectionId === targetId) nextStep = { kind: "request_disconnect", message: "The original wallet connection is unavailable. Ask in chat for a Disconnect card, then start a new review after reconnecting." };
      else if (!reviewConnection) nextStep = { kind: "check_status", message: "This review keeps its original account and connection. Ask in chat to check that wallet connection's status before continuing." };
      else if (facts.busyForAccount) nextStep = { kind: "wait", message: "A previous transaction request for this Sui account is still pending. Wait for it to finish, then check this review's status." };
      // Reading the address and signing are separate grants. A connection that
      // can read the fixed address but lacks the signing method or the account
      // and network change events can still prepare a review, never request a
      // signature; only a new connection approving signing changes that.
      else if (!connectionHasSuiSigningScope(reviewConnection, targetAccount!)) nextStep = connectionEligibility.canDisconnect
        ? { kind: "request_disconnect", reason: "signing_scope_missing", message: SIGNING_SCOPE_MISSING_MESSAGE }
        : { kind: "check_status", reason: "signing_scope_missing", message: SIGNING_SCOPE_MISSING_MESSAGE };
    }
    // An unsettled lookup, or an observed wallet answer whose write is unsaved,
    // has one remedy on any open card for its attempt: a status check that may
    // settle local records but starts no new lookup, signature or submission.
    const settlementStep = !bound || bound.admitted.execution ? undefined
      : bound.admitted.requestStatus === "awaiting_signature" && facts.lookupWork?.approvalEnd ? SIGNATURE_OUTCOME_UNSAVED_STEP
      : lookupSettlementNextStep(settlement);
    if (settlementStep) nextStep = settlementStep;
  }
  return { allowedActions, ...(stopEffect ? { stopEffect } : {}), preparationIssue, nextStep, lookupSettlement: settlement, ...connectionEligibility, reviewTarget,
    canDisconnect: connectionEligibility.canDisconnect && disconnectTargetMatches,
    ...(session ? { usableConnectionId: reviewConnection?.connectionId } : {}),
    actionRemainingMs: remaining, inputRemainingMs: inputAvailable ? remaining : 0,
    ...(nextRead !== undefined && nextRead > 0 ? { nextStateReadAfterMs: nextRead } : {}) };
}

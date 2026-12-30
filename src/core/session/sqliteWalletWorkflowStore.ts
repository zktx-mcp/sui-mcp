import { PredictStrategy } from "./predictStrategy.js";
import { PredictViewing } from "./predictViewing.js";
import { admittedMarket, mergeMarket, originFor } from "./predictMarkets.js";
import type { OrderEvidence } from "../action/predictOrderHistory.js";
import { reconcileOrder } from "./predictOrderAccounting.js";
import { verifiedTransactionMinimum } from "./sessionStore.js";
import { reviewedOrder, orderSelectionSchema, PREDICT_ORDER } from "../action/predictOrder.js";
import { SqlitePredictPreparations } from "./sqlitePredictPreparations.js";
import { walletCardResult, reviewCardResult, endedCardMessage, type WalletPendingWork } from "./cardResult.js";
import { publicExecutionDetails, storedExecutionDetails } from "../read/readCardResult.js";
import { readStoredWalletConnectionOperation } from "./sqliteWalletConnectionOperation.js";
import { admittedReview, readStoredTransactionRequest } from "./sqliteTransactionRequest.js";
import type { EventLogRecord } from "../eventlog/sink.js";
import { type WalletSnapshot, type WalletRun } from "./walletRuntime.js";
import { withRpcDeadline } from "../suiEndpoint.js";
import { materialStillMatches, type ValidatedReviewMaterial } from "./reviewValidity.js";
import { interruptedReviewStatus } from "./reviewTransitions.js";
import type { InternalSessionStatus, ReviewSession } from "../action/types.js";
import type { LocalTransactionMaterialStore } from "./transactionMaterialStore.js";
import { SqliteSessionRecordStore, SqlitePrivateReviewArtifactStore } from "./sqliteSessionStore.js";
import { STRATEGY_RECOVERY, accountBusyConsumed, approvalRevocable as approvalRevocableAt, cardSelectionEffects, fixedReviewTarget, workflowEligibility, walletActionDecision, type ConnectionFacts, type ReviewReadTarget, type WorkflowEvaluationInput, type EvaluatedWorkflowState, type WorkflowAction, type LookupWork, type CardStopEffect, type ApprovalEndCause } from "./workflowState.js";
import { SessionStoreError } from "./sessionErrors.js";
import { createHash, randomUUID } from "node:crypto";
import { SqliteAccountStore } from "../activity/sqliteAccountStore.js";
import { SqlitePreferencesRepository } from "../preferences/sqlitePreferencesRepository.js";
import { pendingWalletConnectionOperationSchema, publicConnectionOperation, type WalletConnectionAction, type WalletConnectionOperationRecord } from "./walletConnectionOperations.js";
import { initialGrantRevisions, fixedChainAccount, approvedChainResults, walletGrantAccount, type WalletChainId } from "./chainAccounts.js";
import { isDeepStrictEqual } from "node:util";
import type { SqliteDatabase } from "../activity/sqliteActivityStoreTypes.js";
import { assertNoForbiddenMcpFields } from "../action/forbiddenFields.js";
import { LIVE_REVIEW_SESSION_WRITE_CONTRACT_VERSION } from "./liveReviewSessionContract.js";
import { SqliteCardRecordStore } from "./sqliteCardStore.js";
import { receiptDisplaySchema, type CardRecord, type ReceiptDisplay } from "./cardSession.js";
import { isManagedConnectedWallet, usableWalletConnection, connectionHasSuiSigningScope, walletConnectionEligibility, walletConnectionSchema, walletRecoveryImpactSchema, SUI_MAINNET_WALLET_CHAIN,
  type WalletConnection, type WalletConnectionRecord, type WalletSession, type WalletConnectionPresence, type WalletRecoveryImpact } from "./walletConnection.js";
import { SIGNATURE_WAIT_MS, SIGN_DISPATCH_DECISION_GRACE_MS, CHAIN_RECEIPT_LOOKUP_MAX_AGE_MS, INITIAL_CHAIN_OBSERVATION_STATUSES, isInitialChainObservation, canReadReceipt, canObserveOrder,
  userStopEffect, receiptObservationMessages, type ReceiptObservationKind, storedTransactionExecutionSchema, canTransitionRequest, type TransactionRequest,
  type TransactionRequestStatus, type StoredTransactionExecution, type LookupFailureReason, lookupFailureMessages } from "./transactionRequest.js";

export class WorkflowConflict extends Error {
  constructor(message: string, readonly events: EventLogRecord[] = [], readonly reason?: string) { super(message); }
}
export type ConnectionResponseOwner = { id: string; operationId: string; cardId: string; runId: string };
// How far a signing attempt got before its terminal outcome was observed by
// this owner. Only the stage the owner itself knows is named: a parent that
// never issued the command (`not_sent`), the SDK child's confirmed refusal
// (`not_dispatched`), an explicit wallet rejection (`wallet_declined`), a
// returned signature that will not be submitted (`reply_not_submitted`), or a
// dispatched command whose answer was not confirmed (`dispatch_unconfirmed`).
// A generic child failure or session change never proves non-dispatch or a
// wallet answer, so it is `dispatch_unconfirmed`.
export type SignatureOutcomeStage = "not_sent" | "not_dispatched" | "wallet_declined" | "reply_not_submitted" | "dispatch_unconfirmed";
export type RetainedSignatureOutcome = { stage: SignatureOutcomeStage; reason: string };
// Typed answers that confirm the approval request never reached the wallet.
// After the signing deadline has ended authority, only these can still
// clarify how the attempt ended; any other later failure leaves the deadline
// as its cause.
const NON_DISPATCH_STAGES: readonly SignatureOutcomeStage[] = ["not_sent", "not_dispatched"];
// The first known terminal cause of one approval held by this owner while its
// status write is uncommitted (see SqliteWalletWorkflowStore.endedApprovals).
// `outcome`: a signing outcome this owner observed; `revocation`: a mandatory
// system revocation. `at` is when it was observed.
// `interruption` names the retained external interruption that set a
// revocation, so its own walk records it as its write (and fails with it)
// while every other walk treats it as an earlier cause.
type ApprovalEnd = { cause: ApprovalEndCause; status: "stopped" | "request_failed"; reason: string; at: Date; interruption?: symbol };
// How far this owner's own signing call for an admitted attempt has got, one
// stage at a time; it grants no authority and only selects the outcome this
// owner can state. `before_dispatch`: admitted, not yet released to the run.
// `awaiting_dispatch_decision`: released with its deadline and handed to the
// run; the SDK child decides dispatch with that deadline and reports a refusal
// at once, so at the deadline the stored outcome waits up to
// SIGN_DISPATCH_DECISION_GRACE_MS for that decision (submission authority
// still ends at the deadline itself, see signingAuthority). `reply_returned`:
// the wallet returned a signature that is not verified yet; it is kept while
// the attempt still awaits approval. A reply without a signature ends the
// stage. In memory only: a restart ends the attempt through owner recovery.
type SigningStage = "before_dispatch" | "awaiting_dispatch_decision" | "reply_returned";
// An external interruption (service loss, connection change or disconnect
// request) whose affected attempts could not be read yet. It closes signing
// for every attempt in its scope until it is resolved into per-attempt ends;
// it is resolved before any new attempt can be admitted, so a later attempt
// never inherits it.
type UnresolvedInterruption = { cause: MandatoryInterruption; scope: InterruptionScope; at: Date; token: symbol };
// One observation waiting for its affected attempts to be read, kept in
// observation order: an interruption, or a signing outcome observed while an
// earlier interruption was still unresolved. Resolving them in this order
// keeps the first observed cause of every attempt, whatever arrives later.
type UnresolvedObservation = { kind: "interruption"; event: UnresolvedInterruption } |
  { kind: "outcome"; attemptId: string; outcome: RetainedSignatureOutcome; at: Date } |
  { kind: "session"; observation: SessionObservation };
// A wallet session snapshot as received, kept before the connection it may
// change is read: its run and sequence (its identity), whether it is a run's
// ready state, when it was first received, and per session only the topic,
// status and the revisions that decide a Sui change (no session contents).
// `changed` is decided once, by the first successful read of the current
// connection: the connection whose Sui approvals it ends, or null when it ends
// none (no change, or another owner, run or a newer record). A newer record
// never re-decides it.
type SessionObservation = { runId: string; sequence: number; ready: boolean; at: Date; token: symbol;
  sessions: { topic: string; status: "present" | "absent" | "unusable"; lifecycleRevision: number; suiGrantRevision: number }[];
  changed?: string | null };
type MandatoryInterruption = "wallet_change" | "disconnect_requested" | "wallet_service_lost";
// Both absent: every approval on this owner's connections.
type InterruptionScope = { connectionId?: string | undefined; runId?: string | undefined };
// What a retained Connect outcome's local record proved: written now, already
// written by an earlier commit, still held for a retry (storage or ownership
// unresolved), or positively superseded (another generation, operation or topic).
export type ConnectionSettlement = "committed" | "already_committed" | "held" | "superseded";
type ConnectionPublication = "published" | "already_published" | "cleanup_required" | "not_owned";
export type RequestAuthority = {
  attempt_id: string; owner_id: string; run_id: string | null; connection_id: string; grant_revision: number;
  can_submit: number; sdk_pending: number; submit_pending: number; lookup_pending: number;
  signature_deadline: string; lookup_deadline: string | null; observation_stopped: number;
};
type ReviewRow = { id: string; status: InternalSessionStatus; account: string | null; expires_at: string;
  review_revision: number; preparation_id: string | null; preparation_error: string | null;
  current_attempt_id: string | null; wallet_connection_id: string | null; wallet_grant_revision: number | null; review_state_json: string | null };
const interruptionReasons = {
  game_changed: "The game settings changed before submission. Nothing was submitted.",
  user_stop: "User stopped waiting before submission.",
  wallet_change: "The wallet connection changed or became unavailable before submission. Nothing was submitted.",
  disconnect_requested: "Wallet disconnection was requested before submission. Nothing was submitted.",
  wallet_service_restarted: "The wallet service was restarted before submission. Nothing was submitted.",
  wallet_service_lost: "The wallet service stopped before submission. Nothing was submitted."
} as const;
type RequestInterruptionCause = Exclude<keyof typeof interruptionReasons, "game_changed">;
// Owner recovery states only the stage the stored request had reached: an
// admitted submission, a stored signature verification without submission,
// or neither. It never infers that a vanished in-memory reply was pending.
const restartReasons = {
  before_submission: "The server restarted before submission. Sui MCP did not submit this transaction and will not send the request again.",
  verified_not_submitted: "The server restarted after the wallet's signature was verified and before submission was admitted. Sui MCP did not submit this transaction and will not send the request again.",
  submitted: "The server restarted after submission started. No chain result was confirmed, and Sui MCP will not submit this transaction again."
} as const;
const preparationInterruptionReasons = {
  wallet_change: "The original wallet connection's Sui authorization changed.",
  disconnect_requested: "Wallet disconnection was requested for the original connection. This review cannot use a replacement connection.",
  wallet_service_restarted: "The wallet service was restarted. Update this review before requesting approval.",
  wallet_service_lost: "The wallet service stopped. Restore the wallet connection and update this review before requesting approval."
} as const;

/** Purpose-specific mutations on the activity owner's connection. Each method
 * commits card, request and public history together; no network work runs here. */
// Both opening writers call this inside the transaction that appends the event.
// SQLite stores canonical UTC timestamps, so their lexical order is chronological.
export function claimFirstReviewOpening(db: SqliteDatabase, reviewId: string, observedAt: string) {
  return db.prepare(`UPDATE review_sessions SET opened_at=max(created_at, ?)
    WHERE id=? AND opened_at IS NULL RETURNING opened_at, current_status, account_id`)
    .get(observedAt, reviewId) as { opened_at: string; current_status: string; account_id: number | null } | undefined;
}

// Proof that this owner's current wallet run verified the returned transaction
// digest and signer for one admitted attempt, with the wallet session revisions
// that reply carried. Only `recordSignatureVerified` issues it, in memory; a
// stored row, restored data or public response cannot produce one, and a
// restart or another owner has none. It is not submission authority by itself.
export type VerifiedSignature = Readonly<{ attemptId: string; runId: string; transactionDigest: string; account: string;
  lifecycleRevision: number; grantRevision: number }>;

// The current checks the one submission procedure runs itself. They are
// supplied by runtime composition when the store is created, not by the
// caller of the procedure: the Sui mainnet identity check of the submission
// endpoint, and the wallet run that is current when the session is checked.
export type SubmissionChecks = Readonly<{
  verifyNetwork(signal: AbortSignal): Promise<void>;
  currentRun(): Pick<WalletRun, "runId" | "assertCurrent" | "checkSession">;
}>;

export class SqliteWalletWorkflowStore {
  readonly viewing = new PredictViewing();
  private readonly cards: SqliteCardRecordStore;
  // A validated stop/end is waiting only for its bounded ledger observation.
  // Block new approvals and both external handoffs until the final decision.
  private readonly closingGames = new Set<string>();
  holdGameApprovals(id:string) {
    if (this.closingGames.has(id)) return;
    this.closingGames.add(id);
    return () => { this.closingGames.delete(id); };
  }
  // Issued proofs of the current run's signature verification; each admits
  // at most one submission.
  private readonly verifiedSignatures = new WeakSet<VerifiedSignature>();
  // The current signing stage of each attempt this owner is signing (see
  // SigningStage). Only this owner can know it; it selects the deadline grace
  // and the deadline message.
  private readonly signingStages = new Map<string, SigningStage>();
  // The first known terminal cause of each bound approval that this owner holds
  // while its status write is not committed: an observed signing outcome (see
  // retainSignatureOutcome) or a mandatory system revocation (service loss,
  // connection change, disconnect request or restart) whose write was refused
  // or rolled back. One entry per attempt, set once in actual event order: a
  // later cause never replaces it, whatever the clock says, and a rollback or a
  // later interruption keeps it. It closes signing and submission in memory
  // regardless of that write, it is recorded with its own status, reason and
  // observation time once storage accepts it, and it is released only after
  // the outermost commit. It is never a user stop and grants nothing; owner
  // recovery revokes an earlier owner's authority after a restart.
  private readonly endedApprovals = new Map<string, ApprovalEnd>();
  private readonly unresolvedObservations: UnresolvedObservation[] = [];
  private runId: string | undefined;
  setWalletRunId(runId: string): void { this.runId = runId; }
  private assertWalletInputAllowed(): void {
    if ((this.db.prepare("SELECT wallet_input_blocked FROM settings_control WHERE id=1").get() as { wallet_input_blocked: number }).wallet_input_blocked) {
      throw new WorkflowConflict("Wallet input is blocked while the connection service is being recovered.");
    }
  }
  constructor(private readonly db: SqliteDatabase, private readonly ownerId: string,
    private readonly accounts: SqliteAccountStore,
    private readonly clock: () => Date, private readonly materialStore: LocalTransactionMaterialStore,
    private readonly evaluateState: (input: WorkflowEvaluationInput, at?: Date) => EvaluatedWorkflowState,
    private readonly readSdkSnapshot: () => WalletSnapshot | undefined,
    private readonly submissionChecks?: SubmissionChecks) {
    this.cards = new SqliteCardRecordStore(db);
  }

  private strategyWindow(session: ReviewSession | undefined, now:Date) {
    if (session?.plans[0]?.adapterId === PREDICT_ORDER.adapterId)
      return new PredictStrategy(this.db).reviewWindow(session.id,now);
  }

  cardResult(record: CardRecord, at: Date, pendingWork?: WalletPendingWork, stopEffect?: CardStopEffect): unknown {
    if (record.state.kind === "connect" || record.state.kind === "disconnect") {
      const operation = record.operationId ? this.cardOperation(record) : undefined;
      const id = operation?.connectionId ?? (record.state.kind === "disconnect" && typeof record.state.input.connectionId === "string" ? record.state.input.connectionId : undefined);
      return walletCardResult(record, at, { message: record.state.error ?? operation?.message ?? endedCardMessage(record.state.reason),
        connection: id ? this.connection(id)?.connection : undefined, pendingWork });
    }
    const session = new SqliteSessionRecordStore(this.db).get(String(record.state.input.reviewSessionId));
    const id = record.operationId ?? (typeof record.state.input.attemptId === "string" ? record.state.input.attemptId : undefined);
    const request = id ? this.request(id) : undefined;
    return reviewCardResult(record, at, { session, request, strategyProposal: !!this.strategyWindow(session,at), state: id ? this.requestReview(id) ?? session?.reviewState : session?.reviewState,
      receipt: id ? this.executionDetails(id)?.data : undefined, observationStopped: !!(id && this.authority(id)?.observation_stopped), stopEffect });
  }
  private replaceCard(expected: CardRecord, next: CardRecord, at = this.clock(), pendingWork?: WalletPendingWork, stopEffect?: CardStopEffect): boolean {
    if (next.state.state === "closed") next = { ...next, state: { ...next.state, data: this.cardResult(next, at, pendingWork, stopEffect) } };
    if (next.scope !== "review" || next.state.state !== "closed" || next.operationId) return this.cards.replace(expected, next, at);
    // The card and the first end of unanswered strategy input commit together.
    return this.db.transaction(() => {
      if (!this.cards.replace(expected, next, at)) return false;
      const reason = next.state.reason;
      new PredictStrategy(this.db).endPending(at, { review: String(next.state.input.reviewSessionId) },
        reason === "expired" || reason === "cancelled" ? reason : "interrupted");
      return true;
    }).immediate();
  }
  endCard(record: CardRecord, reason: NonNullable<CardRecord["state"]["reason"]>, at = this.clock(), error?: string): CardRecord {
    if (record.state.state === "closed") return record;
    if (!this.replaceCard(record, { ...record, state: { ...record.state, state: "closed", reason,
      ...(error ? { error } : {}), revision: record.state.revision + 1 } }, at)) throw new WorkflowConflict("The card changed before its result could be saved.");
    return this.cards.get(record.state.cardId)!;
  }
  expireCard(record: CardRecord, at = this.clock()): CardRecord {
    record = this.currentCard(record);
    return record.state.state === "ready" && Date.parse(record.state.expiresAt) <= at.getTime() ? this.endCard(record, "expired", at) : record;
  }

  reconcileAndEvaluate(input: WorkflowEvaluationInput): EvaluatedWorkflowState {
    const state = this.evaluateState(input);
    // Deadline reconciliation inside the evaluation ran under its transaction.
    this.releaseCommittedApprovals();
    return state;
  }

  currentCard(expected: CardRecord): CardRecord {
    const current = this.cards.get(expected.state.cardId);
    if (!current || current.tokenHash !== expected.tokenHash || current.scope !== expected.scope || current.ownerId !== expected.ownerId ||
        !isDeepStrictEqual(current.state.input, expected.state.input)) throw new SessionStoreError("input_invalid", "Card access is unavailable.");
    return current;
  }
  pendingReviewIds(now: Date): string[] {
    const rows = this.db.prepare(`SELECT id FROM live_review_sessions WHERE owner_id=? AND preparation_id IS NOT NULL
      UNION SELECT json_extract(input_json,'$.reviewSessionId') FROM live_read_cards
        WHERE owner_id=? AND scope='review' AND state='ready' AND accepted_input_json IS NULL AND expires_at>?
      UNION SELECT r.review_session_id FROM review_requests r JOIN live_request_authority a ON a.attempt_id=r.attempt_id
        JOIN review_sessions s ON s.id=r.review_session_id AND s.current_attempt_id=r.attempt_id
        WHERE r.request_status IN ('awaiting_signature','submitting','awaiting_chain_result') OR a.lookup_pending=1`)
      .all(this.ownerId, this.ownerId, now.toISOString()) as {id:string}[];
    return rows.map((r) => r.id);
  }
  // A read bound to one attempt (a wait or a one-time lookup) names it; it is
  // never replaced by a newer attempt of the same review.
  reviewReadTarget(reviewSessionId: string, expectedCard?: CardRecord, fixedAttemptId?: string): ReviewReadTarget {
    const card = expectedCard && this.currentCard(expectedCard);
    if (card && (card.state.kind !== "review" || card.state.input.reviewSessionId !== reviewSessionId)) {
      throw new SessionStoreError("session_mismatch", "The card does not match this review.");
    }
    const exactId = card?.scope === "review_manage" ? String(card.state.input.attemptId) : card?.operationId ?? fixedAttemptId;
    const request = exactId ? this.request(exactId) : this.currentRequest(reviewSessionId);
    if (exactId && !request || request && request.reviewSessionId !== reviewSessionId) {
      throw new SessionStoreError("session_mismatch", "The request identity does not match this review.");
    }
    const liveReview = this.db.prepare("SELECT status, expires_at AS expiresAt FROM live_review_sessions WHERE id=?").get(reviewSessionId) as { status:string; expiresAt:string } | undefined;
    const at = this.clock().getTime();
    return { reviewSessionId, attemptId: request?.attemptId, walletDependent: !request || request.requestStatus === "awaiting_signature" ||
      !!(card?.scope === "review" && card.state.state === "ready" && !card.operationId && Date.parse(card.state.expiresAt) > at &&
        liveReview && liveReview.status !== "expired" && Date.parse(liveReview.expiresAt) > at) };
  }

  recordWalletFailure(input: { observedAt: string; runId?: string }): void {
    // Retried by the workflow until revocation is durably recorded. The SDK
    // run is already fenced, so a failed write cannot preserve usable authority.
    this.invalidateWalletRun("wallet_service_lost", new Date(input.observedAt), input.runId);
  }
  // `heldOperations` are Connect operations whose received answer or removal
  // result the current owner still holds in memory: a new run's ready state
  // does not end their pending flag, which their own saved settlement clears.
  applyWalletObservation(snapshot: WalletSnapshot, _previous: WalletSnapshot | undefined, ready: boolean, recordReady?: () => void,
    heldOperations: readonly string[] = []): void {
    this.viewing.observe(snapshot,this.clock());
    // The snapshot is retained before any read: an observed disappearance or a
    // lifecycle/Sui grant change of the owned session then ends its affected
    // approvals in observation order, even when the connection, the attempts
    // or the first write below (the ready ownership update, connection update
    // or review invalidation) cannot be read or written now. Metadata, other
    // chains and unrelated sessions are not Sui revocations.
    // A snapshot replayed while its first receipt is still unresolved (the
    // runtime saves a ready state again after a failed save) is that same
    // observation: it keeps its first receipt time, token and place in order.
    const pending = this.unresolvedObservations.find((item) => item.kind === "session" &&
      item.observation.runId === snapshot.runId && item.observation.sequence === snapshot.sequence);
    const observation: SessionObservation = pending?.kind === "session" ? pending.observation : { runId: snapshot.runId, sequence: snapshot.sequence,
      ready, at: this.clock(), token: Symbol("wallet_change"),
      sessions: snapshot.sessions.map((item) => ({ topic: item.topic, status: item.status, lifecycleRevision: item.lifecycleRevision,
        suiGrantRevision: item.grantRevisions[SUI_MAINNET_WALLET_CHAIN] })) };
    if (!pending) this.unresolvedObservations.push({ kind: "session", observation });
    try { this.resolveObservations(); } catch { /* Kept in order; see unresolvedEnd. */ }
    // Only this snapshot's own resolved change is recorded as this walk's
    // write; anything else found below is retained behind it.
    const changed = observation.changed;
    this.db.transaction(() => {
      if (ready) this.db.prepare(`UPDATE wallet_connection_operations SET sdk_pending=0
        WHERE (owner_id!=? OR run_id IS NOT NULL AND run_id!=?) AND operation_id NOT IN (SELECT value FROM json_each(?))`)
        .run(this.ownerId, snapshot.runId, JSON.stringify(heldOperations));
      let record = this.currentConnection();
      if (record && ready) {
        // The exclusive SDK lease permits cleanup ownership, not old authority.
        this.db.prepare("UPDATE live_wallet_connections SET owner_id=?,run_id=? WHERE id=? AND current_slot=1")
          .run(this.ownerId, snapshot.runId, record.connection.connectionId);
        record = this.currentConnection();
      }
      const observed = record?.topic ? snapshot.sessions.find((item) => item.topic === record.topic) : undefined;
      if (record && record.ownerId === this.ownerId && record.runId === snapshot.runId && observed) {
        const id = record.connection.connectionId, retained = changed === id ? observation.token : undefined;
        if (observed.status !== "present") {
          if (record.connection.status === "connected") this.applyConnectionChange(id,
            { status: observed.status === "absent" ? "disconnected" : "failed",
              reason: observed.status === "absent" ? "The wallet session is no longer present." : "The retained wallet session cannot be used." }, this.clock(), retained);
          const pending = this.pendingDisconnect(id);
          if (pending?.status === "running" && observed.status === "absent") this.finishDisconnect(pending.operationId, id, true, this.clock());
        } else {
          const session = observed.session;
          if (record.connection.lifecycleRevision !== observed.lifecycleRevision ||
              record.connection.grantRevisions[SUI_MAINNET_WALLET_CHAIN] !== observed.grantRevisions[SUI_MAINNET_WALLET_CHAIN]) {
            this.invalidateConnectionRequests(id, this.clock(), "wallet_change", undefined, retained);
          }
          if (!isDeepStrictEqual(record.connection.grants, session.grants) || !isDeepStrictEqual(record.connection.grantRevisions, observed.grantRevisions) ||
              record.connection.lifecycleRevision !== observed.lifecycleRevision || record.connection.expiresAt !== session.expiresAt || record.connection.walletName !== session.walletName) {
            this.updateConnection(id, { grants: session.grants, grantRevisions: observed.grantRevisions, lifecycleRevision: observed.lifecycleRevision,
              expiresAt: session.expiresAt, walletName: session.walletName }, this.clock());
          }
        }
      }
      if (ready) { recordReady?.();  }
    }).immediate();
  }

  // Decides, from the first successful read of the current connection, which
  // connection a retained snapshot changes (see SessionObservation). It applies
  // only to the record it was observed for: this owner's record of the same
  // run, or, for the current run's ready state, the record that state takes
  // over. A ready state of a replaced run, a record of another run, and a
  // record already at or past the observed revisions are not changed by it.
  private decideSessionChange(observation: SessionObservation): string | null {
    const record = this.currentConnection();
    if (!record?.topic) return null;
    const sameRun = record.ownerId === this.ownerId && record.runId === observation.runId;
    const takeover = !sameRun && observation.ready && (this.runId === undefined || observation.runId === this.runId);
    if (!sameRun && !takeover) return null;
    const observed = observation.sessions.find((item) => item.topic === record.topic);
    if (!observed) return null;
    const stored = record.connection, storedSui = stored.grantRevisions[SUI_MAINNET_WALLET_CHAIN];
    const changed = observed.status !== "present" ? stored.status === "connected"
      : sameRun ? stored.lifecycleRevision < observed.lifecycleRevision || storedSui < observed.suiGrantRevision
        : stored.lifecycleRevision !== observed.lifecycleRevision || storedSui !== observed.suiGrantRevision;
    return changed ? stored.connectionId : null;
  }
  // Retains one external interruption for the approvals it affects, before
  // any write that applies it. Each affected attempt still awaiting approval
  // before its deadline gets this cause unless an earlier cause is already
  // retained (first cause in observation order; an ended deadline stays the
  // cause, see stopWaiting). When the affected attempts cannot be read, the
  // scoped event itself is kept and closes signing in that scope until it is
  // resolved, behind every earlier unresolved observation. Returns the token
  // that lets this interruption's own walk record it as its write. Memory
  // only; it grants nothing.
  private retainInterruption(cause: MandatoryInterruption, scope: InterruptionScope, at: Date): symbol {
    const token = Symbol(cause);
    this.unresolvedObservations.push({ kind: "interruption", event: { cause, scope, at, token } });
    try { this.resolveObservations(); } catch { /* Kept in order; see unresolvedEnd. */ }
    return token;
  }
  private applyInterruption(event: UnresolvedInterruption): void {
    const { scope } = event;
    const rows = this.db.prepare(`SELECT l.attempt_id,l.signature_deadline FROM live_request_authority l
      JOIN review_requests r ON r.attempt_id=l.attempt_id
      WHERE l.owner_id=@owner AND r.request_status='awaiting_signature'
        AND (@connection IS NULL OR l.connection_id=@connection) AND (@run IS NULL OR l.run_id=@run)
        AND (@connection IS NOT NULL OR @run IS NOT NULL OR l.connection_id IN (SELECT id FROM live_wallet_connections WHERE owner_id=@owner))`)
      .all({ owner: this.ownerId, connection: scope.connectionId ?? null, run: scope.runId ?? null }) as
      { attempt_id: string; signature_deadline: string }[];
    for (const row of rows) {
      if (this.endedApprovals.has(row.attempt_id) || Date.parse(row.signature_deadline) <= event.at.getTime()) continue;
      this.endedApprovals.set(row.attempt_id, { cause: "revocation", status: event.cause === "wallet_service_lost" ? "request_failed" : "stopped",
        reason: interruptionReasons[event.cause], at: event.at, interruption: event.token });
    }
  }
  // A signing outcome becomes the attempt's retained end unless an earlier
  // cause is retained, or the original signing deadline had already ended the
  // approval when it was observed (only a typed non-dispatch answer clarifies
  // that end; see retainSignatureOutcome).
  private applyOutcome(id: string, outcome: RetainedSignatureOutcome, at: Date): void {
    if (this.endedApprovals.has(id)) return;
    const request = this.request(id), deadline = this.authority(id)?.signature_deadline;
    // A recorded terminal status already ended the approval: nothing is kept.
    if (request?.requestStatus !== "awaiting_signature") return;
    if (deadline && Date.parse(deadline) <= at.getTime() && !NON_DISPATCH_STAGES.includes(outcome.stage)) return;
    this.endedApprovals.set(id, { cause: "outcome", status: "request_failed", reason: outcome.reason, at });
  }
  // Turns unresolved observations into per-attempt ends, in observation order.
  // Throws while the oldest one still cannot be read, so the dependent action
  // fails closed; nothing later is applied ahead of it.
  private resolveObservations(): void {
    while (this.unresolvedObservations.length) {
      const next = this.unresolvedObservations[0]!;
      if (next.kind === "interruption") this.applyInterruption(next.event);
      else if (next.kind === "outcome") this.applyOutcome(next.attemptId, next.outcome, next.at);
      else {
        const observation = next.observation;
        if (observation.changed === undefined) observation.changed = this.decideSessionChange(observation);
        if (observation.changed !== null) this.applyInterruption({ cause: "wallet_change", scope: { connectionId: observation.changed },
          at: observation.at, token: observation.token });
      }
      this.unresolvedObservations.shift();
    }
  }
  // The first unresolved observation that applies to this attempt, if any:
  // an interruption whose scope covers it, its own signing outcome, or a
  // session snapshot that may change it (until decided: every attempt of that
  // run, or of this owner for the current run's ready state; then its
  // connection's). A replaced run's ready state can no longer take over a
  // record (see decideSessionChange), so it never closes a newer run's attempts.
  private unresolvedEnd(authority: RequestAuthority): "revocation" | "outcome" | undefined {
    const found = this.unresolvedObservations.find((item) => {
      if (item.kind === "outcome") return item.attemptId === authority.attempt_id;
      if (item.kind === "session") {
        const { changed, ready, runId } = item.observation;
        return changed === undefined ? authority.run_id === runId || ready && (this.runId === undefined || runId === this.runId)
          : changed === authority.connection_id;
      }
      return (item.event.scope.connectionId === undefined || item.event.scope.connectionId === authority.connection_id) &&
        (item.event.scope.runId === undefined || item.event.scope.runId === authority.run_id);
    });
    return found === undefined ? undefined : found.kind === "outcome" ? "outcome" : "revocation";
  }
  invalidateWalletRun(cause: "wallet_service_lost" | "wallet_service_restarted", now = this.clock(), runId?: string): void {
    // A loss is a fact once the runtime fenced the run: it is retained for the
    // run's approvals before the first connection or review write. A restart
    // is applied only inside its own admitted Settings transaction; if that
    // rolls back, the run is fenced as a loss instead, so no restart cause is
    // retained that could outlive an uncommitted restart.
    const token = cause === "wallet_service_lost" ? this.retainInterruption(cause, { runId }, now) : undefined;
    this.db.transaction(() => {
      const targets = new Set<string>();
      if (runId !== undefined) {
        for (const row of this.db.prepare("SELECT connection_id FROM live_request_authority WHERE owner_id=? AND run_id=?")
          .all(this.ownerId, runId) as { connection_id: string }[]) targets.add(row.connection_id);
        for (const row of this.db.prepare("SELECT wallet_connection_id FROM live_review_sessions WHERE owner_id=? AND preparation_run_id=? AND wallet_connection_id IS NOT NULL")
          .all(this.ownerId, runId) as { wallet_connection_id: string }[]) targets.add(row.wallet_connection_id);
      }
      for (const record of this.connections()) {
        if (record.ownerId !== this.ownerId || runId !== undefined && record.runId !== runId) continue;
        targets.add(record.connection.connectionId);
        if (["connected", "awaiting_approval"].includes(record.connection.status)) this.updateConnection(record.connection.connectionId, {}, now);
      }
      for (const id of targets) this.invalidateConnectionRequests(id, now, cause, runId, token);

    }).immediate();
  }

  private connectionRows(id?: string, current = false): WalletConnectionRecord[] {
    const rows = this.db.prepare(`SELECT c.*,EXISTS(SELECT 1 FROM wallet_connection_operations o
      WHERE o.connection_id=c.id AND o.sdk_pending=1) AS sdk_pending,
      EXISTS(SELECT 1 FROM wallet_connection_operations o WHERE o.connection_id=c.id AND o.action='disconnect'
        AND (o.status='running' OR o.sdk_pending=1)) AS disconnect_pending,
      pending.operation_id AS pending_operation_id,pending.action AS pending_action,
      pending.status AS pending_status,pending.sdk_pending AS pending_settlement
      FROM live_wallet_connections c LEFT JOIN wallet_connection_operations pending ON pending.connection_id=c.id
        AND (pending.status='running' OR pending.sdk_pending=1)
      ${current ? "WHERE c.current_slot=1" : id === undefined ? "" : "WHERE c.id=?"} ORDER BY c.id`)
      .all(...(id === undefined ? [] : [id])) as Array<{ owner_id: string; run_id: string | null; topic: string | null;
        id: string; sdk_pending: number; disconnect_pending: number; current_slot: number | null; data_epoch: number; read_address_cleared: number; connection_json: string;
        pending_operation_id: string | null; pending_action: string | null; pending_status: string | null; pending_settlement: number | null }>;
    if (new Set(rows.map((row) => row.id)).size !== rows.length) throw new WorkflowConflict("A wallet connection has conflicting pending operations.");
    return rows.map((row) => ({ connection: walletConnectionSchema.parse(JSON.parse(row.connection_json)), ownerId: row.owner_id,
      sdkPending: row.sdk_pending === 1, disconnectPending: row.disconnect_pending === 1, current: row.current_slot === 1, dataEpoch: row.data_epoch, readAddressCleared: row.read_address_cleared === 1,
      ...(row.pending_operation_id ? { pendingOperation: pendingWalletConnectionOperationSchema.parse({ operationId: row.pending_operation_id,
        action: row.pending_action, status: row.pending_status, settlementPending: row.pending_settlement === 1 }) } : {}),
      ...(row.run_id === null ? {} : { runId: row.run_id }), ...(row.topic === null ? {} : { topic: row.topic }) }));
  }
  connection(id: string): WalletConnectionRecord | undefined { return this.connectionRows(id)[0]; }
  connections(): WalletConnectionRecord[] { return this.connectionRows(); }
  currentConnection(): WalletConnectionRecord | undefined { return this.connectionRows(undefined, true)[0]; }
  private connectionPresence(record: WalletConnectionRecord | undefined, snapshot: WalletSnapshot | undefined): WalletConnectionPresence {
    const currentRun = !!snapshot && snapshot.runId === this.runId;
    const observed = currentRun && record?.topic ? snapshot.sessions.find((item) => item.topic === record.topic) : undefined;
    const epoch = (this.db.prepare("SELECT data_epoch FROM settings_control WHERE id=1").get() as { data_epoch: number }).data_epoch;
    const pending = !!record?.pendingOperation;
    return { confirmed: currentRun && (!record?.topic || !!observed), managed: !record || record.ownerId === this.ownerId && record.runId === this.runId,
      dataCurrent: !record || record.dataEpoch === epoch, pending, hasRecordedSession: !!record?.topic,
      unrecorded: !!(currentRun && !(record?.sdkPending && !record.topic) && snapshot.sessions.some((item) => item.status !== "absent" && item.topic !== record?.topic)),
      ...(observed ? { observation: { status: observed.status, ...(observed.status === "present" ? { expiresAt: observed.session.expiresAt } : {}) } } : {}) };
  }
  readConnectionFacts(now: Date): ConnectionFacts {
    return this.db.transaction(() => {
      const record = this.currentConnection(), snapshot = this.readSdkSnapshot();
      const account = this.accounts.currentReadAccount(SUI_MAINNET_WALLET_CHAIN);
      return { evaluatedAt: now.toISOString(), activeAccount: account?.address,
        requestedChains: new SqlitePreferencesRepository(this.db).getWalletConnectionChainsSync(),
        readAddressCleared: !!record?.readAddressCleared,
        ...(record ? { connection: { ...record.connection, disconnectImpact: this.disconnectImpact(record.connection.connectionId) },
          pendingOperation: record.pendingOperation } : {}),
        connectionPresence: this.connectionPresence(record, snapshot),
        ...(snapshot ? { walletObservation: { runId: snapshot.runId, sequence: snapshot.sequence, observedAt: snapshot.observedAt } } : {}) };
    }).deferred();
  }
  connectionEligibility(now = this.clock()) {
    const facts = this.readConnectionFacts(now);
    return walletConnectionEligibility(facts.connection, now.getTime(), facts.connectionPresence, facts.activeAccount, facts.readAddressCleared);
  }
  isUsableConnection(id: string, now = this.clock(), chainId: WalletChainId = SUI_MAINNET_WALLET_CHAIN, account?: string): boolean {
    const record = this.currentConnection();
    return !!usableWalletConnection(record?.connection, now.getTime(), this.connectionPresence(record, this.readSdkSnapshot()), id, chainId, account);
  }

  operation(id: string): WalletConnectionOperationRecord | undefined { return readStoredWalletConnectionOperation(this.db, id); }
  cardOperation(card: CardRecord, id = card.operationId): WalletConnectionOperationRecord | undefined {
    const operation = id ? this.operation(id) : undefined;
    if (operation && operation.cardId !== card.state.cardId) throw new WorkflowConflict("This operation belongs to a different card.");
    return operation;
  }
  private requireConnectionCard(expected: CardRecord, now: Date): CardRecord {
    const card = this.currentCard(expected);
    if (!["connect", "disconnect"].includes(card.scope ?? "") || card.ownerId !== this.ownerId || card.state.state !== "ready" || card.acceptedInput !== undefined || card.state.revision !== expected.state.revision ||
      Date.parse(card.state.expiresAt) <= now.getTime()) throw new WorkflowConflict("This wallet request card no longer accepts actions.");
    return card;
  }
  recoverConnectionOperation(expected: CardRecord, input: WalletConnectionAction): WalletConnectionOperationRecord | undefined {
    const card = this.currentCard(expected);
    if (card.scope !== input.action || card.operationId !== input.operationId ||
        input.action === "disconnect" && card.state.input.connectionId !== input.connectionId) {
      throw new WorkflowConflict("This action does not match the card's fixed purpose, operation and target.");
    }
    const operation = this.operation(input.operationId);
    if (!operation) return undefined;
    if (operation.cardId !== expected.state.cardId || operation.ownerId !== this.ownerId || !isDeepStrictEqual(operation.input, input)) {
      throw new WorkflowConflict("This operation ID already belongs to a different request.");
    }
    return operation;
  }
  private admitConnectionOperation(card: CardRecord, input: WalletConnectionAction, now: Date, connectionId: string, pending = false): void {
    const epoch = (this.db.prepare("SELECT data_epoch FROM settings_control WHERE id=1").get() as { data_epoch: number }).data_epoch;
    this.db.prepare(`INSERT INTO wallet_connection_operations
      (operation_id,card_id,owner_id,run_id,data_epoch,action,connection_id,status,input_json,sdk_pending,created_at,updated_at,expires_at)
      VALUES (?,?,?,?,?,?,?,'running',?,?,?,?,?)`).run(input.operationId, card.state.cardId, this.ownerId,
        input.walletRunId, epoch, input.action, connectionId,
        JSON.stringify(input), Number(pending), now.toISOString(), now.toISOString(), card.state.expiresAt);
    // Admission consumes this card for exactly one effect.
    if (!this.replaceCard(card, { ...card, acceptedInput: input, operationId: input.operationId, state: { ...card.state, state: "running", revision: card.state.revision + 1 } })) {
      throw new WorkflowConflict("The connection details changed. Check the updated card and try again.");
    }
  }
  private finishConnectionOperation(id: string, status: "completed" | "failed" | "stopped", message: string, now: Date,
    endReason?: "user_stopped" | "expired" | "run_ended", pendingWork?: WalletPendingWork): void {
    const changed = this.db.prepare(`UPDATE wallet_connection_operations SET status=?,result_json=?,updated_at=?
      WHERE operation_id=? AND status='running' AND result_json IS NULL`).run(status, JSON.stringify({ message, ...(endReason ? { endReason } : {}) }), now.toISOString(), id);
    if (!changed.changes) return;
    const op = this.operation(id)!;
    const card = this.cards.get(op.cardId);
    if (card && card.state.state !== "closed") {
      const reason = endReason === "user_stopped" ? "cancelled" : endReason === "expired" ? "expired" : status === "completed" ? "completed" : "failed";
      if (!this.replaceCard(card, { ...card, state: { ...card.state, state: "closed", reason, revision: card.state.revision + 1 } }, now, pendingWork)) {
        throw new WorkflowConflict("The operation result could not be saved with its card.");
      }
    }
  }
  pendingDisconnect(connectionId: string, ownerId = this.ownerId): WalletConnectionOperationRecord | undefined {
    const row = this.db.prepare(`SELECT operation_id FROM wallet_connection_operations WHERE owner_id=? AND connection_id=? AND action='disconnect'
      AND (status='running' OR sdk_pending=1) ORDER BY created_at DESC,operation_id DESC LIMIT 1`).get(ownerId, connectionId) as { operation_id: string } | undefined;
    return row ? this.operation(row.operation_id) : undefined;
  }
  pendingConnectionOperations(): WalletConnectionOperationRecord[] {
    return (this.db.prepare(`SELECT operation_id FROM wallet_connection_operations
      WHERE owner_id=? AND (status='running' OR sdk_pending=1) ORDER BY created_at,operation_id`)
      .all(this.ownerId) as { operation_id: string }[]).map(({ operation_id }) => this.operation(operation_id)!);
  }
  settleConnection(id: string, source: { cardId: string; runId: string; operationId: string; action: "connect" | "disconnect";
    unrecordedOutcome?: "failed" | "stopped" | "rejected"; cleanup?: { topic: string; absent: boolean } }): ConnectionSettlement {
    return this.db.transaction((): ConnectionSettlement => {
      // The original journal row is the anchor: its immutable owner, data
      // generation, card, connection, action and originating run must all
      // match. A missing or different row is positive evidence of another
      // subject (replaced data or another operation), so the result is not
      // this operation's to record.
      const operation = this.operation(source.operationId);
      if (!operation || operation.cardId !== source.cardId || operation.connectionId !== id || operation.runId !== source.runId ||
        operation.action !== source.action || operation.ownerId !== this.ownerId) return "superseded";
      const epoch = (this.db.prepare("SELECT data_epoch FROM settings_control WHERE id=1").get() as { data_epoch: number }).data_epoch;
      if (operation.dataEpoch !== epoch) return "superseded";
      if (source.cleanup) {
        // The result of the removal this operation sent (or owed) for its exact
        // topic. Any later run of this owner may hold the retained record now
        // (reserved, initializing or ready, across any number of restarts); the
        // result still belongs to this operation and grants that run nothing.
        // While it is unsaved, the operation's pending flag keeps the record
        // from other connection work, and the result never reopens account use.
        const retained = this.connection(id);
        if (!retained || retained.topic !== source.cleanup.topic || operation.status === "completed") return "superseded";
        // Another owner holds the record: this owner cannot decide it now.
        if (retained.ownerId !== this.ownerId) return "held";
        const status = source.cleanup.absent ? "disconnected" : "failed";
        // Proof of the same, already committed result: nothing is written again.
        if (!operation.settlementPending && retained.connection.status === status) return "already_committed";
        this.updateConnection(id, { status,
          reason: source.cleanup.absent ? "The unaccepted wallet session was removed."
            : "This wallet connection was not accepted for account use, and its removal could not be confirmed. Disconnect it before connecting again." }, this.clock());
      } else if (!operation.settlementPending && operation.status !== "running") return "already_committed";
      if (operation.status === "running" && source.action === "connect") this.finishConnectionOperation(operation.operationId, source.unrecordedOutcome === "stopped" ? "stopped" : "failed",
        source.unrecordedOutcome === "rejected" ? "The connection request was declined in your wallet."
          : "The wallet operation could not be confirmed. Check the saved connection state.", this.clock());
      this.db.prepare("UPDATE wallet_connection_operations SET sdk_pending=0 WHERE operation_id=?").run(operation.operationId);
      const connection = this.connection(id);
      if (source.action === "connect" && connection?.connection.status === "awaiting_approval") this.updateConnection(id,
        { status: source.unrecordedOutcome ?? "failed", reason: "The connection was not recorded as approved." }, this.clock());
      return "committed";
    }).immediate();
  }
  request(id: string): TransactionRequest | undefined { return readStoredTransactionRequest(this.db, id); }
  requestForRevision(id: string, revision: number): TransactionRequest | undefined {
    const row = this.db.prepare("SELECT attempt_id FROM review_requests WHERE review_session_id=? AND review_revision=?")
      .get(id, revision) as { attempt_id: string } | undefined;
    return row ? this.request(row.attempt_id) : undefined;
  }

  currentRequest(reviewSessionId: string): TransactionRequest | undefined {
    const row = this.db.prepare("SELECT current_attempt_id FROM review_sessions WHERE id=?").get(reviewSessionId) as
      { current_attempt_id: string | null } | undefined;
    return row?.current_attempt_id ? this.request(row.current_attempt_id) : undefined;
  }
  private currentReceiptReviews(digest: string, sender: string) {
    const attempts = this.db.prepare(`SELECT r.attempt_id FROM review_requests r
      JOIN live_request_authority a ON a.attempt_id=r.attempt_id
      JOIN accounts w ON w.id=r.account_id AND w.chain_id='sui:mainnet'
      WHERE r.transaction_digest=? AND w.address=? AND a.owner_id=?`).all(digest, sender, this.ownerId) as { attempt_id: string }[];
    return attempts.map(row => this.requestReview(row.attempt_id));
  }
  verifiedOrderEnqueue(digest: string, sender: string) {
    const row = this.db.prepare(`SELECT r.attempt_id FROM review_requests r JOIN review_executions e ON e.attempt_id=r.attempt_id
      WHERE r.transaction_digest=? AND r.submission_admitted_at IS NOT NULL AND r.predict_order_json IS NOT NULL
      AND e.origin='verified_here'`).get(digest) as { attempt_id: string } | undefined;
    const request = row && this.request(row.attempt_id);
    return request?.account === sender ? request.predictOrder?.evidence.enqueue : undefined;
  }
  reviewedFunding(digest: string, sender: string) {
    const terms = this.currentReceiptReviews(digest, sender).map(state => state?.humanReadableReview)
      .map(review => review?.kind === "predict_funding_review" ? review.funding : undefined);
    return terms.every(value => isDeepStrictEqual(value, terms[0])) ? terms[0] : undefined;
  }
  reviewedOutputGuard(digest: string, sender: string) {
    const guards = this.currentReceiptReviews(digest, sender).map(state => reviewedOrder(state) ? undefined : state?.transactionReviewData?.slippageOrMinOut.enforcement);
    const guard = guards[0];
    return guard?.transactionDigest === digest && guards.every(item => isDeepStrictEqual(guard, item)) ? guard : undefined;
  }
  requestReview(id: string) {
    const row = this.db.prepare(`SELECT r.review_session_id,r.plan_id,r.transaction_digest,r.review_state_json,a.address AS account FROM review_requests r
      JOIN accounts a ON a.id=r.account_id AND a.chain_id='sui:mainnet' WHERE r.attempt_id=?`).get(id) as Parameters<typeof admittedReview>[0] | undefined;
    return row && admittedReview(row);
  }
  authority(id: string): RequestAuthority | undefined {
    return this.db.prepare("SELECT * FROM live_request_authority WHERE attempt_id=?").get(id) as RequestAuthority | undefined;
  }
  recordSigningTime(attemptId: string, runId: string, field: "signingRequestedAt" | "walletRespondedAt", at: string) {
    this.db.transaction(() => {
      const auth = this.authority(attemptId);
      if (auth?.owner_id !== this.ownerId || auth.run_id !== runId || auth.sdk_pending !== 1) return;
      const order = this.request(attemptId)?.predictOrder;
      if (!order || order.evidence[field] || field === "walletRespondedAt" && !order.evidence.signingRequestedAt) return;
      this.db.prepare("UPDATE review_requests SET predict_order_json=? WHERE attempt_id=?")
        .run(JSON.stringify({ ...order.evidence,settlement:undefined,[field]: at }),attemptId);
    }).immediate();
  }

  saveOrderObservation(request: TransactionRequest, evidence: OrderEvidence) {
    return this.db.transaction((): "saved" | "unchanged" | "not_saved" => {
      const current = this.request(request.attemptId);
      if (!current || !canObserveOrder(current) || !isDeepStrictEqual(request,current)) return "not_saved";
      if (isDeepStrictEqual(current.predictOrder.evidence,evidence)) return "unchanged";
      const { settlement, ...local } = evidence;
      if (settlement) mergeMarket(this.db,originFor(this.db,current.predictOrder.terms),{ kind:"market", ...settlement });
      else if (current.predictOrder.evidence.settlement) return "not_saved";
      const result = reconcileOrder(current.predictOrder.terms,evidence,current.transactionDigest,false,true,"success");
      this.db.prepare("UPDATE review_requests SET predict_order_json=? WHERE attempt_id=?")
        .run(JSON.stringify(local),current.attemptId);
      new SqlitePredictPreparations(this.db).apply(result,current.predictOrder);
      return "saved";
    }).immediate();
  }

  recordPostFundingBalance(id: string, digest: string,
    balance: NonNullable<import("../action/suiChainReceiptEvidence.js").SuiChainReceiptObservation["postFundingBalance"]>) {
    this.db.transaction(() => {
      const execution = this.request(id)?.execution;
      const funding = execution?.chainReceipt.funding;
      if (execution?.origin !== "verified_here" || execution.txDigest !== digest || execution.status !== "success" ||
          funding?.terms.account !== balance.account || funding.terms.wrapperId !== balance.wrapperId || execution.chainReceipt.postFundingBalance) return;
      const row = this.db.prepare("SELECT result_json FROM review_executions WHERE attempt_id=?").get(id) as {result_json: string};
      const stored = storedTransactionExecutionSchema.parse(JSON.parse(row.result_json));
      stored.chainReceipt.postFundingBalance = balance;
      this.db.prepare("UPDATE review_executions SET result_json=? WHERE attempt_id=? AND origin='verified_here'")
        .run(JSON.stringify(storedTransactionExecutionSchema.parse(stored)), id);
    }).immediate();
  }
  executionDetails(id: string): { data: unknown; receiptDisplay?: ReceiptDisplay } | undefined {
    const row = this.db.prepare(`SELECT d.model_json,d.display_json,r.transaction_digest FROM live_execution_details d
      JOIN review_requests r ON r.attempt_id=d.attempt_id WHERE d.attempt_id=?`).get(id) as
      { model_json: string; display_json: string | null; transaction_digest: string } | undefined;
    const execution = row && this.request(id)?.execution;
    if (!row || !execution) return undefined;
    // Bound to the attempt's digest, with the effects status of its own execution record.
    const data: unknown = publicExecutionDetails(JSON.parse(row.model_json), row.transaction_digest, execution.chainReceipt.effectsStatus, execution.chainReceipt.funding, execution.chainReceipt.postFundingBalance);
    assertNoForbiddenMcpFields(data);
    return { data, ...(row.display_json === null ? {} : { receiptDisplay: receiptDisplaySchema.parse(JSON.parse(row.display_json)) }) };
  }

  private requireInput(expected: CardRecord, now: Date): CardRecord {
    const current = this.cards.get(expected.state.cardId);
    if (!current || current.ownerId !== this.ownerId || current.tokenHash !== expected.tokenHash ||
        current.scope !== expected.scope || !isDeepStrictEqual(current.state.input, expected.state.input) ||
        current.state.revision !== expected.state.revision || current.state.state !== "ready" || current.acceptedInput !== undefined ||
        Date.parse(current.state.expiresAt) <= now.getTime()) throw new WorkflowConflict("This card input is no longer available.");
    return current;
  }
  // Both projections and input admission call this inside their SQLite decision.
  // An admitted order already reserved its budget and uses signingAuthority instead.
  reviewInputFacts(record: CardRecord | undefined, session: ReviewSession | undefined, request: TransactionRequest | undefined, now: Date): Pick<EvaluatedWorkflowState, "busyForAccount" | "orderReviewIssue" | "checkedGameCapacityRaw" | "strategyWindow"> {
    if (!session) return { busyForAccount: false };
    const strategyWindow = this.strategyWindow(session, now);
    if (!request && strategyWindow?.ended) {
      const reason = {expired:"The proposal window ended.", cancelled:"The proposal was cancelled.",
        game_changed:"The game changed.", interrupted:"The proposal was interrupted."}[strategyWindow.ended];
      return {busyForAccount:false, strategyWindow, orderReviewIssue:reason + " " + STRATEGY_RECOVERY};
    }
    const account = fixedReviewTarget(session, record?.state.input)?.account;
    if (!account || !accountBusyConsumed({ record, session, request })) return { busyForAccount: false, strategyWindow };
    const base = { busyForAccount: this.busyForAccount(account, now), strategyWindow };
    const plan = session.plans[0];
    const order = reviewedOrder(session.reviewState);
    if ((!order && plan?.adapterId !== PREDICT_ORDER.adapterId) || session.status === "expired" ||
        record && (record.scope !== "review" || record.state.state !== "ready" || record.acceptedInput !== undefined)) return base;
    const selection = order?.selection ?? orderSelectionSchema.safeParse(plan?.adapterData).data;
    const game = selection && new SqlitePredictPreparations(this.db).game(account, selection);
    if (!strategyWindow && plan?.expiresAt && Date.parse(plan.expiresAt)<=now.getTime())
      return { ...base,orderReviewIssue:"The proposal window ended. Read the saved round before making a new decision." };
    if (game && this.closingGames.has(game.preparation.preparationId)) {
      return { ...base, orderReviewIssue: "A stop or end is being confirmed. Check the game before requesting approval." };
    }
    if (!game || order && !isDeepStrictEqual(game.preparation, order.preparation)) {
      return { ...base, orderReviewIssue: "The game or its remaining loss allowance no longer permits this order. Check any order and round limits. " +
        (strategyWindow ? STRATEGY_RECOVERY : "Check the current game settings in chat and request a new review.") };
    }
    if (order) {
      const digest = session.reviewState?.transactionReviewData?.reviewedTransactionDigest;
      if (!strategyWindow && Date.parse(order.approvalDeadline) <= now.getTime()) {
        return { ...base, orderReviewIssue: "The order approval window ended. Check the selected market in chat and request a new review." };
      }
      if (digest && this.db.prepare("SELECT 1 FROM review_requests WHERE transaction_digest=? AND submission_admitted_at IS NOT NULL AND predict_order_json IS NOT NULL").get(digest)) {
        return { ...base, orderReviewIssue: "This order transaction was already admitted for submission. Check the earlier request in chat." };
      }
      return { ...base, checkedGameCapacityRaw: game.capacityRaw };
    }
    return base;
  }

  private requireAction(card: CardRecord, action: WorkflowAction, now: Date, lookupWork?: LookupWork) {
    const session = card.state.kind === "review" ? new SqliteSessionRecordStore(this.db).get(String(card.state.input.reviewSessionId)) : undefined;
    const target = session ? this.reviewReadTarget(session.id, card) : undefined;
    const request = target?.attemptId ? this.request(target.attemptId) : undefined;
    if (card.state.kind === "review" && !session) throw new WorkflowConflict("The saved review is unavailable.");
    // Wallet-dependent commands already passed the workflow availability guard.
    // This store checks DB eligibility; it does not measure SDK health.
    const connectionFacts = this.readConnectionFacts(now);
    const facts = { ...connectionFacts, ownerId: this.ownerId, record: card, session, request,
      authority: request ? this.authority(request.attemptId) : undefined,
      walletAvailability: { status: "available" as const }, lookupWork,
      ...this.reviewInputFacts(card, session, request, now) };
    const eligibility = workflowEligibility(facts);
    if (!eligibility.allowedActions.includes(action)) throw new WorkflowConflict(facts.orderReviewIssue ?? "That action is not available right now.");
    return eligibility;
  }
  stopFromCard(expected: CardRecord): void {
    this.db.transaction(() => {
      const now = this.clock(), card = this.currentCard(expected);
      if (card.ownerId !== this.ownerId || card.state.kind !== "review") throw new WorkflowConflict("This request does not match the card's current state.");
      const id = card.scope === "review_manage" ? String(card.state.input.attemptId) : card.operationId;
      const request = id ? this.request(id) : undefined;
      if (!id || !request || request.reviewSessionId !== card.state.input.reviewSessionId) throw new WorkflowConflict("This transaction request does not match the card.");
      // Only the exact replay of this card's own stop reads its ended card
      // (see stopReplay); it never stops a later result observation admitted
      // through a different management card, and an older selection conflicts.
      if (card.state.state === "closed") {
        if (this.stopReplay(card, { action: "stop_waiting" }, expected.state.revision)) return;
        throw new WorkflowConflict("This request does not match the card's current state.");
      }
      if (card.state.revision !== expected.state.revision) throw new WorkflowConflict("This request does not match the card's current state.");
      this.advanceRequestDeadlines(now, id);
      // An approval stop needs an approval this owner can still revoke now. An
      // observed answer whose record is unsaved, a reached signing deadline
      // (also during the dispatch-decision grace) or a mandatory revocation
      // already ended it: the earlier outcome stays, nothing is stopped and
      // the card is not cancelled, even though its revision is unchanged.
      const current = this.request(id)!, held = this.authority(id);
      if (userStopEffect(current.requestStatus) === "approval_wait" && (!held ||
          !this.approvalRevocable({ attempt_id: id, request_status: current.requestStatus, can_submit: held.can_submit, signature_deadline: held.signature_deadline }, now))) {
        throw new WorkflowConflict(this.endedApprovals.has(id)
          ? "This approval request has already ended, and saving its outcome has not finished. Check status to save it. Nothing was stopped."
          : "This approval request has already ended or reached its signing deadline. Its own outcome is kept. Nothing was stopped.", [], "approval_not_revocable");
      }
      // The card's offered effect, decided from the same current facts as its view.
      const effect = this.requireAction(card, "stop_waiting", now, { running: false, approvalEnd: this.approvalEnd(id) }).stopEffect;
      if (!effect) throw new WorkflowConflict("This request does not match the card's current state.");
      if (effect === "card_wait") {
        // Automatic checks are already stopped by an earlier, separate stop;
        // this card only stops waiting for its accepted check. Nothing about
        // the request, its observation or that check is written; the card's
        // own committed closure is the whole effect.
        this.closeCancelledCard(card, effect);
        return;
      }
      const stoppedBefore = held?.observation_stopped === 1;
      const stopped = this.stopWaiting(id, now, "user_stop", card.state.cardId);
      // Only the admitted stop's own committed change cancels the card: the
      // approval's transition to stopped, or the automatic-check flag this
      // stop set. A flag set earlier by another stop proves nothing here.
      const committed = effect === "approval_wait" ? current.requestStatus === "awaiting_signature" && stopped?.requestStatus === "stopped"
        : !stoppedBefore && this.authority(id)?.observation_stopped === 1;
      if (!committed) throw new WorkflowConflict("This request does not match the card's current state.");
      this.closeCancelledCard(this.cards.get(card.state.cardId)!, effect);
    }).immediate();
  }
  expireConnections(now: Date, operationId?: string): void {
    const connectionId = operationId ? this.operation(operationId)?.connectionId : undefined;
    const records = operationId ? connectionId ? this.connectionRows(connectionId) : [] :
      (this.db.prepare("SELECT id FROM live_wallet_connections WHERE owner_id=? AND status='awaiting_approval'")
        .all(this.ownerId) as {id:string}[]).flatMap((row) => this.connectionRows(row.id));
    for (const record of records) if (record.ownerId === this.ownerId && record.connection.status === "awaiting_approval" &&
      Date.parse(record.connection.expiresAt) <= now.getTime()) {
      this.updateConnection(record.connection.connectionId, { status: "expired", reason: "The time to approve this connection has ended." }, now);
      const rows = this.db.prepare("SELECT operation_id FROM wallet_connection_operations WHERE connection_id=? AND action='connect' AND status='running'")
        .all(record.connection.connectionId) as { operation_id: string }[];
      for (const row of rows) this.finishConnectionOperation(row.operation_id, "stopped", "The connection request expired.", now, "expired", this.operation(row.operation_id)?.settlementPending ? "approval_response" : undefined);
    }
  }
  // `explicit` is the purpose of the read that produced this observation: a
  // user-requested lookup of the digest keeps its result even after automatic
  // observation was stopped; an automatic read then records nothing.
  recordObservation(id: string, kind: ReceiptObservationKind, now: Date, explicit: boolean): void {
    this.db.transaction(() => {
      const request = this.request(id), authority = this.authority(id);
      if (!request || !authority || authority.owner_id !== this.ownerId || !authority.lookup_pending ||
          request.execution || authority.observation_stopped && !explicit) return;
      const observedAt = new Date(Math.max(now.getTime(), Date.parse(request.updatedAt))).toISOString();
      this.db.prepare("UPDATE review_requests SET observation_json=? WHERE attempt_id=?")
        .run(JSON.stringify({ kind, observedAt }), id);
      if (request.requestStatus !== "outcome_unknown" && (kind === "access_denied" || kind === "wrong_chain" || kind === "verification_failed")) {
        this.transitionRequest(id, "outcome_unknown", now, { reason: receiptObservationMessages[kind] });
      } else if (request.lastObservation?.kind !== kind || request.lookupFailure) {
        this.publish(id, request.requestStatus, undefined, undefined, { kind: "display" });
      }
      // Each accepted one-time lookup card receives the result of this read.
      this.closeLookupCards(id, now);
    }).immediate();
  }
  // A failed lookup ends its accepted cards as failed with the read's message.
  private closeLookupCards(id: string, now: Date, error?: string): void {
    const readers = this.db.prepare(`SELECT id FROM live_read_cards
      WHERE owner_id=? AND operation_id=? AND scope='review_manage' AND state='running'
        AND json_extract(accepted_input_json,'$.action')='read_result'`).all(this.ownerId, id) as { id: string }[];
    for (const row of readers) this.endCard(this.cards.get(row.id)!, error ? "failed" : "completed", now, error);
  }
  // A card-bound one-time lookup (`expected`) is admitted with its card in the
  // same transaction: the card is consumed only when its exact attempt either
  // gets a new lookup reservation or joins the read already running
  // (`joining`). It never reopens automatic observation.
  beginObservation(id: string, explicit: boolean, expected?: CardRecord, joining = false): TransactionRequest | undefined {
    return this.db.transaction(() => {
      const now = this.clock();
      this.advanceRequestDeadlines(now, id);
      const request = this.request(id), authority = this.authority(id);
      if (expected) {
        const card = this.requireInput(expected, now);
        if (!explicit || card.scope !== "review_manage" || card.state.kind !== "review" || card.operationId !== id ||
            card.state.input.attemptId !== id || !request || request.reviewSessionId !== card.state.input.reviewSessionId) {
          throw new WorkflowConflict("This transaction request does not match the card.");
        }
        if (!authority || authority.owner_id !== this.ownerId || !!authority.lookup_pending !== joining) {
          throw new WorkflowConflict("The previous transaction check has not settled. Check status before trying again.");
        }
        // The reservation check above proves the settlement this admission uses:
        // a held reservation joins the running read, a free one is settled.
        this.requireAction(card, "read_result", now, { running: joining });
        this.consume(card, { action: "read_result" }, id);
        if (joining) return request;
      }
      if (!request || !authority || authority.owner_id !== this.ownerId || authority.lookup_pending === 1 ||
          authority.observation_stopped && !explicit ||
          // An automatic lookup is bounded by its window even when the
          // window's status write has not been saved yet.
          !explicit && !!authority.lookup_deadline && Date.parse(authority.lookup_deadline) <= now.getTime() ||
          !canReadReceipt(request.requestStatus, explicit)) {
        // A card is never consumed without the lookup it asked for.
        if (expected) throw new WorkflowConflict("This transaction request does not match the card's current state.");
        return undefined;
      }
      if (isInitialChainObservation(request.requestStatus) && !authority.lookup_deadline) {
        throw new WorkflowConflict("The saved transaction observation deadline is unavailable.");
      }
      this.settle(id, "lookup_pending", true);
      return request;
    }).immediate();
  }
  private consume(card: CardRecord, input: Record<string, unknown>, operationId: string | undefined, terminal = false): void {
    const next: CardRecord = { ...card, acceptedInput: input, ...(operationId ? { operationId } : {}), state: {
      ...card.state, state: terminal ? "closed" : "running", revision: card.state.revision + 1,
      ...(terminal ? { reason: "completed" as const } : {}) } };
    if (!this.replaceCard(card, next, this.clock())) throw new WorkflowConflict("The card changed before this action was accepted.");
  }
  // Why cards of a request are published. A display change (a new receipt
  // observation) is projected by card reads without a new revision, so a
  // selection made on the same card stays valid. A status change, or a stop
  // accepted on another card, needs a new selection only on cards whose
  // selectable effects changed (see `cardSelectionEffects`).
  private publish(operationId: string, status: TransactionRequestStatus, excludedCardId?: string, error?: string,
    change: { kind: "display" } | { kind: "stop_effect" } | { kind: "status"; from: TransactionRequestStatus } = { kind: "display" },
    closeReason: "completed" | "server_restarted" = "completed"): void {
    const stoppedNow = this.authority(operationId)?.observation_stopped === 1;
    // A stop effect change is the 0 -> 1 observation stop; a status change
    // leaves the stop flag as it was.
    const before = change.kind === "status" ? { status: change.from, stopped: stoppedNow }
      : change.kind === "stop_effect" ? { status, stopped: false } : undefined;
    const rows = this.db.prepare("SELECT id FROM live_read_cards WHERE operation_id=? AND state!='closed'").all(operationId) as { id: string }[];
    for (const { id } of rows) {
      if (id === excludedCardId) continue;
      const card = this.cards.get(id)!;
      // An unknown outcome ends the original Review's observation window.
      // A management card owns its input and its accepted one-time lookup.
      const terminal = status === "completed" || status === "stopped" || status === "request_failed" ||
        status === "outcome_unknown" && card.scope !== "review_manage";
      const reselect = !!before && !isDeepStrictEqual(cardSelectionEffects(card, before.status, before.stopped),
        cardSelectionEffects(card, status, stoppedNow));
      if (!terminal && !reselect) continue;
      if (terminal && error) { this.endCard(card, "failed", this.clock(), error); continue; }
      // Owner recovery closes the original Review with the restart cause and
      // the stage the request had reached, not with its last receipt reading.
      const restarted = terminal && closeReason === "server_restarted";
      if (!this.replaceCard(card, { ...card, ...(restarted ? { ownerId: this.ownerId } : {}), state: { ...card.state, revision: card.state.revision + 1,
        ...(terminal ? { state: "closed" as const, reason: closeReason } : {}) } }, this.clock())) throw new WorkflowConflict("The request result could not be saved with its card.");
    }
  }
  closeConnectionCardsWithChangedNetworks(chains: readonly WalletChainId[]): void {
    for (const { id } of this.db.prepare("SELECT id FROM live_read_cards WHERE owner_id=? AND scope='connect' AND state='ready'").all(this.ownerId) as { id: string }[]) {
      const card = this.cards.get(id)!;
      if (!isDeepStrictEqual(card.state.input.requestedChains, chains)) this.invalidateConnectionCard(card);
    }
  }
  reconcileWalletCard(card: CardRecord, facts: ConnectionFacts): CardRecord {
    if (card.ownerId !== this.ownerId || card.state.state !== "ready") return card;
    let message: string | undefined;
    if (card.scope === "connect") {
      if (!isDeepStrictEqual(card.state.input.requestedChains, facts.requestedChains) ||
          (card.state.input.connectionId ?? null) !== (facts.connection?.connectionId ?? null)) return this.invalidateConnectionCard(card);
      if (facts.pendingOperation && facts.pendingOperation.operationId !== card.operationId) {
        message = "Another wallet request is still pending. No connection request was sent from this card. Ask in chat to check the existing request.";
      } else if (facts.connection && facts.connectionPresence.confirmed &&
          ["present", "unusable"].includes(facts.connectionPresence.observation?.status ?? "")) {
        message = "A wallet session is already present. No connection request was sent. To change the wallet or networks, ask in chat to disconnect and then request a new connection.";
      }
    } else if (card.scope === "disconnect") {
      const replaced = !!facts.connection && facts.connection.connectionId !== card.state.input.connectionId;
      const absent = facts.connection?.connectionId === card.state.input.connectionId && facts.connectionPresence.confirmed &&
        facts.connectionPresence.observation?.status === "absent";
      if (replaced || absent) message = "The wallet session for this card is no longer current. No disconnection request was sent from this card. Ask in chat for current connection status.";
    }
    return message ? this.invalidateConnectionCard(card, message) : card;
  }
  invalidateConnectionCard(card: CardRecord, message = "The networks or connection state for this request changed. Ask for a new wallet connection card. No connection request was sent."): CardRecord {
    if (card.state.state === "closed") return card;
    if (!this.replaceCard(card, { ...card, state: { ...card.state, state: "closed", reason: "failed", revision: card.state.revision + 1,
      error: message } }, this.clock())) throw new WorkflowConflict("The card changed before it could be closed.");
    return this.cards.get(card.state.cardId)!;
  }
  operationRead(expected: CardRecord, context: Pick<WorkflowEvaluationInput, "walletAvailability" | "walletObservation">) {
    return this.db.transaction(() => {
      let record = this.expireCard(this.currentCard(expected));
      if (!["connect", "disconnect"].includes(record.scope ?? "")) throw new WorkflowConflict("A wallet operation card is required.");
      const now = this.clock(), connectionFacts = record.state.state === "closed" ? undefined : this.readConnectionFacts(now);
      if (connectionFacts) record = this.reconcileWalletCard(record, connectionFacts);
      const operation = this.cardOperation(record);
      const facts = connectionFacts && record.state.state !== "closed" ? { ...connectionFacts, ...context,
        record, ownerId: this.ownerId, hasReviewInput: false, busyForAccount: false,
        operation: operation ? publicConnectionOperation(operation) : undefined } : undefined;
      const evaluated: EvaluatedWorkflowState | undefined = facts ? { ...facts, ...workflowEligibility(facts), events: [] } : undefined;
      if (record.acceptedInput && !operation) throw new WorkflowConflict("The admitted operation is unavailable.");
      return { record, operation: operation ? publicConnectionOperation(operation) : null, evaluated,
        evaluatedAt: evaluated?.evaluatedAt ?? this.clock().toISOString() };
    }).deferred();
  }
  // Whether a stop or cancellation sent to a closed card is an exact replay of
  // the stop that closed it. Side-effect free. Every stop path closes its card
  // with one atomic increment (other publications exclude the stopping card),
  // so the replay must name the revision directly before that closure, on the
  // same owner, with the same kind of stop: `stop_waiting` needs the frozen
  // stop effect that closure recorded; a plain `cancel` needs unused input
  // and no recorded stop; a running Connect accepts `cancel` and
  // `stop_connection` for its own operation only with that operation's own
  // user stop. Anything else, including an older selection, a different
  // action or an older saved result without that evidence, is not a replay.
  stopReplay(record: CardRecord, input: unknown, revision: number): boolean {
    if (record.ownerId !== this.ownerId || record.state.state !== "closed" || record.state.reason !== "cancelled" ||
        revision !== record.state.revision - 1) return false;
    const stopped = (record.state.data as { stopEffect?: unknown } | undefined)?.stopEffect;
    if (record.state.kind === "review") {
      if (isDeepStrictEqual(input, { action: "stop_waiting" })) return typeof stopped === "string";
      return isDeepStrictEqual(input, { action: "cancel" }) && stopped === undefined && record.acceptedInput === undefined;
    }
    if (record.state.kind === "disconnect") return isDeepStrictEqual(input, { action: "cancel" }) && record.acceptedInput === undefined;
    if (record.state.kind !== "connect") return false;
    const plainCancel = isDeepStrictEqual(input, { action: "cancel" });
    if (record.acceptedInput === undefined) return plainCancel;
    const operation = record.operationId ? this.operation(record.operationId) : undefined;
    return (plainCancel || isDeepStrictEqual(input, { action: "stop_connection", operationId: record.operationId })) &&
      operation?.cardId === record.state.cardId && operation.endReason === "user_stopped" && operation.ownerId === this.ownerId;
  }
  private closeCancelledCard(expected: CardRecord, stopEffect?: CardStopEffect): void {
    const card = this.currentCard(expected);
    if (card.ownerId !== this.ownerId) throw new WorkflowConflict("This card no longer accepts actions.");
    if (card.state.state === "closed" && card.state.reason === "cancelled") return;
    if (!this.replaceCard(card, { ...card, state: { ...card.state, state: "closed", reason: "cancelled", revision: card.state.revision + 1 } }, this.clock(), undefined, stopEffect)) {
      throw new WorkflowConflict("Card changed before cancellation.");
    }
  }
  recoveryImpact(runId: string): WalletRecoveryImpact {
    const now = this.clock();
    return walletRecoveryImpactSchema.parse({
      runId,
      connections: this.connections().filter((record) => record.ownerId === this.ownerId && record.runId === runId)
        .map((record) => ({ connectionId: record.connection.connectionId, revision: record.connection.revision,
          status: record.connection.status, chainResults: record.connection.chainResults, walletName: record.connection.walletName,
          sdkPending: record.sdkPending, disconnectPending: record.disconnectPending })),
      preparations: this.db.prepare(`SELECT id,revision,review_revision,preparation_id,wallet_connection_id FROM live_review_sessions
        WHERE owner_id=? AND preparation_run_id=? AND status!='expired' ORDER BY id`).all(this.ownerId, runId),
      // `approval_revocable` is the same decision the Disconnect impact uses;
      // the restart count and this preparation's fingerprint follow it.
      requests: (this.db.prepare(`SELECT r.attempt_id,r.revision,r.request_status,l.can_submit,l.sdk_pending,l.submit_pending,l.lookup_pending,l.signature_deadline
        FROM review_requests r JOIN live_request_authority l ON l.attempt_id=r.attempt_id
        WHERE l.owner_id=? AND (l.run_id=? OR r.request_status IN ('submitting','awaiting_chain_result','outcome_unknown'))
        ORDER BY r.attempt_id`).all(this.ownerId, runId) as { attempt_id: string; request_status: string; can_submit: number; signature_deadline: string }[])
        .map(({ signature_deadline: _deadline, ...row }) => ({ ...row,
          approval_revocable: this.approvalRevocable({ ...row, signature_deadline: _deadline }, now) }))
    });
  }
  // Child exit ends the run's SDK I/O. Work the parent still holds keeps its
  // pending flag: signature verification or submission (`parentProcessing`)
  // and Connect responses the parent received but has not recorded yet
  // (`parentConnections`). The latter's operation still ends, but its exact
  // session stays protected from data replacement until it is recorded.
  recordRunExit(runId: string, parentProcessing: readonly string[] = [], parentConnections: readonly string[] = []): void {
    this.db.transaction(() => {
      this.db.prepare(`UPDATE live_request_authority SET sdk_pending=0 WHERE owner_id=? AND run_id=? AND sdk_pending=1
        AND attempt_id NOT IN (SELECT value FROM json_each(?))`).run(this.ownerId, runId, JSON.stringify(parentProcessing));
      const rows = this.db.prepare("SELECT operation_id FROM wallet_connection_operations WHERE owner_id=? AND run_id=? AND sdk_pending=1")
        .all(this.ownerId, runId) as { operation_id: string }[];
      for (const row of rows) {
        const op = this.operation(row.operation_id)!;
        if (op.status === "running") {
          this.finishConnectionOperation(op.operationId, "stopped", "The wallet service ended before this operation was confirmed.", this.clock(), "run_ended");
          if (op.connectionId) this.updateConnection(op.connectionId, { status: op.action === "connect" ? "stopped" : "failed",
            reason: "The wallet service ended before this operation was confirmed." }, this.clock());
        }
      }
      this.db.prepare(`UPDATE wallet_connection_operations SET sdk_pending=0 WHERE owner_id=? AND run_id=?
        AND operation_id NOT IN (SELECT value FROM json_each(?))`).run(this.ownerId, runId, JSON.stringify(parentConnections));
    }).immediate();
  }
  private publishReview(id: string): void {
    this.db.prepare(`UPDATE live_read_cards SET revision=revision+1 WHERE owner_id=? AND scope='review' AND state='ready'
      AND json_extract(input_json,'$.reviewSessionId')=?`).run(this.ownerId, id);
  }

  admitConnection(expected: CardRecord, input: Extract<WalletConnectionAction, { action: "connect" }>): { connection: WalletConnectionRecord; operationId: string; created: boolean } {
    const admitted = this.db.transaction(() => {
      const recovered = this.recoverConnectionOperation(expected, input);
      if (recovered) return { connection: this.connection(recovered.connectionId!)!, operationId: recovered.operationId, created: false };
      const now = this.clock(); this.assertWalletInputAllowed(); this.expireConnections(now);
      const card = this.requireConnectionCard(expected, now);
      if (this.runId !== input.walletRunId) {
        throw new WorkflowConflict("This card cannot start that wallet connection.");
      }
      const facts = this.readConnectionFacts(now);
      if (this.reconcileWalletCard(card, facts).state.state === "closed") return undefined;
      if (!input.chains.length || !isDeepStrictEqual([...input.chains].sort(), [...facts.requestedChains].sort())) {
        throw new WorkflowConflict("The requested networks changed. Check the current networks before connecting.");
      }
      const decision = walletActionDecision({ ...facts, walletAvailability: { status: "available" } }, "connect");
      if (!decision.allowed) throw new WorkflowConflict(decision.nextStep.message!, [], decision.nextStep.reason);
      const connection = walletConnectionSchema.parse({ connectionId: randomUUID(), status: "awaiting_approval", revision: 0,
        requestedChains: input.chains, chainResults: [], grants: [], grantRevisions: initialGrantRevisions(), lifecycleRevision: 0,
        createdAt: now.toISOString(), updatedAt: now.toISOString(), expiresAt: card.state.expiresAt });
      const epoch = (this.db.prepare("SELECT data_epoch FROM settings_control WHERE id=1").get() as { data_epoch: number }).data_epoch;
      this.db.prepare("UPDATE live_wallet_connections SET current_slot=NULL WHERE current_slot=1").run();
      this.db.prepare("INSERT INTO live_wallet_connections (id,owner_id,status,revision,topic,connection_json,run_id,current_slot,data_epoch) VALUES (?,?,?,?,?,?,?,1,?)")
        .run(connection.connectionId, this.ownerId, connection.status, 0, null, JSON.stringify(connection), this.runId, epoch);
      this.admitConnectionOperation(card, input, now, connection.connectionId, true);

      return { connection: this.connection(connection.connectionId)!, operationId: input.operationId, created: true };
    }).immediate();
    if (!admitted) throw new WorkflowConflict("The networks or connection state for this request changed. Ask for a new wallet connection card. No connection request was sent.");
    return admitted;
  }
  updateConnection(id: string, update: Partial<Pick<WalletConnection, "status" | "grants" | "grantRevisions" | "lifecycleRevision" | "expiresAt" | "walletName" | "reason">>, now: Date, topic?: string): WalletConnectionRecord | undefined {
    const allowed = new Set(["status", "grants", "grantRevisions", "lifecycleRevision", "expiresAt", "walletName", "reason"]);
    if (Object.keys(update).some((key) => !allowed.has(key))) throw new WorkflowConflict("A fixed connection approval cannot be changed.");
    return this.db.transaction(() => {
      const old = this.connection(id);
      if (!old || old.ownerId !== this.ownerId) return undefined;
      const next = walletConnectionSchema.parse({ ...old.connection, ...update,
        connectionId: id, revision: old.connection.revision + 1, updatedAt: now.toISOString() });
      assertNoForbiddenMcpFields(next);
      this.db.prepare(`UPDATE live_wallet_connections SET status=?,revision=?,topic=?,connection_json=?
        WHERE id=? AND owner_id=? AND revision=?`).run(next.status, next.revision, topic ?? old.topic ?? null,
          JSON.stringify(next), id, this.ownerId, old.connection.revision);
      if (old.connection.status === "connected" && next.status !== "connected")
        new PredictStrategy(this.db).interruptBindings(now, id);
      return this.connection(id);
    }).immediate();
  }
  applyConnectionChange(id: string, update: Partial<Pick<WalletConnection, "status" | "grants" | "grantRevisions" | "lifecycleRevision" | "expiresAt" | "walletName" | "reason">>, now: Date, retained?: symbol): void {
    this.db.transaction(() => {
      this.invalidateConnectionRequests(id, now, "wallet_change", undefined, retained);
      this.updateConnection(id, update, now);
    }).immediate();
  }
  pairingExpiry(operationId: string, expiresAt: string): void {
    this.db.transaction(() => {
      const op = this.operation(operationId);
      if (!op || op.ownerId !== this.ownerId || op.runId !== this.runId || op.status !== "running" || op.action !== "connect") return;
      this.db.prepare("UPDATE wallet_connection_operations SET expires_at=?,updated_at=? WHERE operation_id=?")
        .run(expiresAt, this.clock().toISOString(), operationId);
      this.updateConnection(op.connectionId!, { expiresAt }, this.clock());
    }).immediate();
  }
  private responseOwner(source: ConnectionResponseOwner) {
    const operation = this.operation(source.operationId), record = this.connection(source.id);
    const epoch = (this.db.prepare("SELECT data_epoch FROM settings_control WHERE id=1").get() as { data_epoch: number }).data_epoch;
    if (!operation || operation.action !== "connect" || operation.cardId !== source.cardId || operation.connectionId !== source.id ||
        operation.ownerId !== this.ownerId || operation.runId !== source.runId || source.runId !== this.runId ||
        operation.dataEpoch !== epoch || !record || record.ownerId !== this.ownerId || record.runId !== source.runId || record.dataEpoch !== epoch) return undefined;
    return { operation, record };
  }
  captureConnectionSession(source: ConnectionResponseOwner, session: WalletSession): "captured" | "already_published" | "not_owned" {
    return this.db.transaction(() => {
      const owned = this.responseOwner(source);
      if (!owned) return "not_owned";
      const { operation, record } = owned;
      if (record.topic && record.topic !== session.topic) return "not_owned";
      if (operation.status === "completed") return record.topic === session.topic && record.connection.approvedAt ? "already_published" : "not_owned";
      // SDK exit may end I/O before the parent can persist its received
      // response. The original operation still owns cleanup, never approval.
      if (!record.current) return "not_owned";
      const existing = this.db.prepare("SELECT id FROM live_wallet_connections WHERE topic=?").get(session.topic) as { id: string } | undefined;
      if (existing && existing.id !== source.id) return "not_owned";
      // The SDK response is owned for cleanup before account use is published.
      // A later publication rollback must not erase this private association.
      this.db.prepare("UPDATE live_wallet_connections SET topic=? WHERE id=? AND current_slot=1").run(session.topic, source.id);
      return "captured";
    }).immediate();
  }
  prepareConnectionCleanup(source: ConnectionResponseOwner, session: WalletSession, now: Date): boolean {
    return this.db.transaction(() => {
      const owned = this.responseOwner(source);
      if (!owned || !owned.record.current || owned.record.topic !== session.topic || owned.operation.status === "completed") return false;
      const { operation } = owned;
      this.updateConnection(source.id, { status: operation.status === "stopped" ? "stopped" : "failed", grants: session.grants,
        expiresAt: session.expiresAt, walletName: session.walletName, reason: "This wallet connection was not accepted for account use." }, now);
      if (operation.status === "running") this.finishConnectionOperation(source.operationId, "failed",
        "The wallet connection could not be recorded as approved.", now, undefined, "session_removal");
      return true;
    }).immediate();
  }
  completeConnection(source: ConnectionResponseOwner, session: WalletSession, now: Date): ConnectionPublication {
    return this.db.transaction(() => {
      const owned = this.responseOwner(source);
      if (!owned || owned.record.topic !== session.topic) return "not_owned";
      const { operation: op, record } = owned;
      if (op.status === "completed") return record.connection.approvedAt ? "already_published" : "not_owned";
      const snapshot = this.readSdkSnapshot(), observed = snapshot?.sessions.find((item) => item.topic === session.topic);
      if (!record.current) return "not_owned";
      if (op.status !== "running" || record.connection.status !== "awaiting_approval" ||
          Date.parse(op.expiresAt) <= now.getTime() || snapshot?.runId !== op.runId || observed?.status !== "present") return "cleanup_required";
      const chainResults = approvedChainResults(record.connection.requestedChains, session.grants);
      const next = walletConnectionSchema.parse({ ...record.connection, status: "connected", chainResults, approvedAt: now.toISOString(),
        grants: observed.session.grants, grantRevisions: observed.grantRevisions, lifecycleRevision: observed.lifecycleRevision,
        expiresAt: observed.session.expiresAt, walletName: observed.session.walletName, revision: record.connection.revision + 1, updatedAt: now.toISOString() });
      this.db.prepare("UPDATE live_wallet_connections SET status=?,revision=?,topic=?,connection_json=? WHERE id=? AND current_slot=1")
        .run(next.status, next.revision, session.topic, JSON.stringify(next), next.connectionId);
      for (const result of chainResults) if (result.status === "bound") this.accounts.upsert(result.chainId, result.address, "wallet_connection", now.toISOString());
      this.finishConnectionOperation(source.operationId, "completed", chainResults.some((result) => result.status === "bound") ? "Wallet connection approved." : "The wallet returned no usable address. Disconnect before connecting again.", now);

      return "published";
    }).immediate();
  }
  stopConnection(expected: CardRecord, operationId: string): string {
    return this.db.transaction(() => {
      const current = this.currentCard(expected), op = this.cardOperation(current, operationId);
      // Only the exact replay of this card's own stop reads its ended state.
      if (current.state.state === "closed" && op && this.stopReplay(current, { action: "stop_connection", operationId }, expected.state.revision)) return op.connectionId!;
      if (current.scope !== "connect" || current.ownerId !== this.ownerId || current.state.state === "closed") throw new WorkflowConflict("This connection card has ended.");
      if (!op || op.action !== "connect" || op.status !== "running") throw new WorkflowConflict("This connection request can no longer be stopped.");
      this.finishConnectionOperation(operationId, "stopped", "Connecting was stopped here. A pending wallet approval will not be used.", this.clock(), "user_stopped", op.settlementPending ? "approval_response" : undefined);
      this.updateConnection(op.connectionId!, { status: "stopped", reason: "The connection request was stopped here." }, this.clock());
      this.closeCancelledCard(current);
      return op.connectionId!;
    }).immediate();
  }
  disconnectImpact(connectionId: string): { impactId: string; requestCount: number; chains: WalletChainId[] } {
    const record = this.connection(connectionId);
    if (!record) throw new WorkflowConflict("The wallet connection is unavailable.");
    // Only approvals this disconnection can still revoke (approvalRevocable):
    // the count, this identity and its recheck at admission change together,
    // also when an observed decline has not changed the stored revision.
    const now = this.clock();
    const requests = (this.db.prepare(`SELECT l.attempt_id,r.revision,r.request_status,l.can_submit,l.signature_deadline FROM live_request_authority l
      JOIN review_requests r ON r.attempt_id=l.attempt_id WHERE l.connection_id=? ORDER BY l.attempt_id`)
      .all(connectionId) as { attempt_id: string; revision: number; request_status: string; can_submit: number; signature_deadline: string }[])
      .filter((row) => this.approvalRevocable(row, now)).map(({ attempt_id, revision }) => ({ attempt_id, revision }));
    const impact = { connectionId, lifecycleRevision: record.connection.lifecycleRevision, grants: record.connection.grantRevisions,
      chainResults: record.connection.chainResults, requests };
    return { impactId: createHash("sha256").update(JSON.stringify(impact)).digest("hex"), requestCount: requests.length,
      chains: record.connection.requestedChains };
  }
  admitDisconnect(expected: CardRecord, input: Extract<WalletConnectionAction, { action: "disconnect" }>): { connection: WalletConnectionRecord; created: boolean } {
    return this.db.transaction(() => {
      const prior = this.recoverConnectionOperation(expected, input);
      if (prior) return { connection: this.connection(prior.connectionId!)!, created: false };
      const now = this.clock(); this.assertWalletInputAllowed();
      const card = this.requireConnectionCard(expected, now), connection = this.connection(input.connectionId);
      const decision = walletActionDecision({ ...this.readConnectionFacts(now), walletAvailability: { status: "available" } }, "disconnect", input.connectionId);
      if (!decision.allowed) throw new WorkflowConflict(decision.nextStep.message!, [], decision.nextStep.reason);
      if (!connection?.topic || !connection.current || connection.ownerId !== this.ownerId || connection.runId !== this.runId || input.walletRunId !== this.runId ||
          input.impactId !== this.disconnectImpact(input.connectionId).impactId) throw new WorkflowConflict("The connection or pending approvals changed. Review the updated disconnection details.");
      this.admitConnectionOperation(card, input, now, input.connectionId, true);
      this.invalidateConnectionRequests(input.connectionId, now, "disconnect_requested");

      return { connection, created: true };
    }).immediate();
  }
  finishDisconnect(operationId: string, connectionId: string, succeeded: boolean, now: Date): void {
    this.db.transaction(() => {
      const op = this.operation(operationId);
      if (!op || op.connectionId !== connectionId || op.status !== "running" || op.ownerId !== this.ownerId) return;
      this.updateConnection(connectionId, succeeded ? { status: "disconnected" } : {
        status: "failed", reason: "Wallet disconnection was not confirmed. Check the retained connection in your wallet app." }, now);
      this.finishConnectionOperation(operationId, succeeded ? "completed" : "failed", succeeded ? "Wallet disconnected." : "Wallet disconnection was not confirmed.", now, undefined, succeeded ? undefined : "session_status");
    }).immediate();
  }
  recoverDisconnect(operationId: string, connectionId: string, revision: number, sessionAbsent: boolean): void {
    const connection = this.connection(connectionId);
    if (connection?.connection.revision === revision && !connection.sdkPending) this.finishDisconnect(operationId, connectionId, sessionAbsent, this.clock());
  }
  private recoverRequestAt(expected: CardRecord, input: Record<string, unknown>, binding: {
    reviewSessionId: string; reviewRevision: number; account: string; connectionId: string;
  }, now: Date): { request: TransactionRequest; created: false } | undefined {
    const request = this.requestForRevision(binding.reviewSessionId, binding.reviewRevision);
    if (!request) return undefined;
    const card = this.requireInput(expected, now), authority = this.authority(request.attemptId);
    if (card.scope !== "review" || card.state.input.reviewSessionId !== binding.reviewSessionId ||
        request.account !== binding.account || !authority || authority.owner_id !== this.ownerId || authority.connection_id !== binding.connectionId) {
      throw new WorkflowConflict("This review already has a request for a different selection.");
    }
    const sameRun = typeof input.walletRunId === "string" && this.db.prepare(`SELECT 1 FROM live_read_cards
      WHERE owner_id=? AND scope='review' AND operation_id=?
      AND json_extract(accepted_input_json,'$.action')='request_signature'
      AND json_extract(accepted_input_json,'$.walletRunId')=? LIMIT 1`).get(this.ownerId, request.attemptId, input.walletRunId);
    if (!sameRun) throw new WorkflowConflict("This request belongs to an earlier wallet service run. Check its saved result instead.");
    this.consume(card, input, request.attemptId, !["awaiting_signature", "submitting", "awaiting_chain_result"].includes(request.requestStatus));
    return { request, created: false };
  }
  recoverRequest(expected: CardRecord, input: Record<string, unknown>, binding: {
    reviewSessionId: string; reviewRevision: number; account: string; connectionId: string;
  }): { request: TransactionRequest; created: false } | undefined {
    return this.db.transaction(() => this.recoverRequestAt(expected, input, binding, this.clock())).immediate();
  }
  admitRequest(expected: CardRecord, input: Record<string, unknown>, material: ValidatedReviewMaterial,
    reviewConnection: WalletConnection, walletRunId: string): { request: TransactionRequest; created: boolean } {
    const result = this.db.transaction(() => {
      const now = this.clock();
      if (!verifiedTransactionMinimum(material)) throw new WorkflowConflict("Refresh the review to verify the transaction minimum.");
      this.assertWalletInputAllowed();
      // An earlier interruption applies only to the attempts that existed when
      // it was observed: it is resolved before this attempt can exist.
      this.resolveObservations();
      const binding = { reviewSessionId: material.reviewSessionId, planId: material.planId, account: material.account,
        reviewRevision: material.reviewRevision, transactionDigest: material.reviewedTransactionDigest,
        connectionId: reviewConnection.connectionId, grantRevision: reviewConnection.grantRevisions[SUI_MAINNET_WALLET_CHAIN] };
      const recovered = this.recoverRequestAt(expected, input, binding, now);
      if (recovered) return recovered;
      const card = this.requireInput(expected, now);
      if (card.scope !== "review" || card.state.input.reviewSessionId !== material.reviewSessionId) throw new WorkflowConflict("The request does not belong to this review card.");
      const sessions = new SqliteSessionRecordStore(this.db), current = sessions.get(material.reviewSessionId);
      const artifacts = new SqlitePrivateReviewArtifactStore(this.db).get(material.reviewSessionId);
      const stored = this.materialStore.getTransactionMaterial(material.transactionMaterial, now);
      if (!current || !materialStillMatches(material, current, sessions.revision(current.id)!, artifacts, stored, now)) {
        // Expected expiry commits its normal cleanup, but no request authority.
        // A changed candidate is a conflict and must not invalidate newer data.
        const evaluated = this.evaluateState({ purpose: "review", reviewSessionId: material.reviewSessionId,
          readTarget: this.reviewReadTarget(material.reviewSessionId, card), expectedCard: card, candidate: { session: material.review, rowRevision: material.rowRevision,
          artifacts: material.artifacts, material }, walletAvailability: { status: "available", walletRunId } }, now);
        return new WorkflowConflict("The transaction details used by this review are no longer current.", evaluated.events);
      }
      const review = this.db.prepare("SELECT * FROM live_review_sessions WHERE id=?").get(binding.reviewSessionId) as ReviewRow | undefined;
      const state = review?.review_state_json ? JSON.parse(review.review_state_json) as Record<string, unknown> : undefined;
      const data = state?.transactionReviewData as { reviewedTransactionDigest?: string } | undefined;
      const connection = this.connection(binding.connectionId);
      if (!review || review.status !== "ready_for_wallet_review" || review.preparation_id !== null || review.account !== binding.account ||
          review.wallet_connection_id !== binding.connectionId || review.wallet_grant_revision !== binding.grantRevision ||
          review.review_revision !== binding.reviewRevision || state?.planId !== binding.planId ||
          data?.reviewedTransactionDigest !== binding.transactionDigest || Date.parse(review.expires_at) <= now.getTime() ||
          !this.isUsableConnection(binding.connectionId, now) || !isManagedConnectedWallet(connection, this.ownerId, !!this.pendingDisconnect(binding.connectionId)) ||
          connection.connection.grantRevisions[SUI_MAINNET_WALLET_CHAIN] !== binding.grantRevision || Date.parse(connection.connection.expiresAt) <= now.getTime() ||
          !connectionHasSuiSigningScope(connection.connection, binding.account)) {
        throw new WorkflowConflict("The account, wallet connection or transaction changed since this review was prepared.");
      }
      if (this.busyForAccount(binding.account, now)) throw new WorkflowConflict("Another wallet request or transaction result for this account is still pending.");
      const order = reviewedOrder(material.review.reviewState);
      if (!isDeepStrictEqual(order, reviewedOrder(current.reviewState))) {
        throw new WorkflowConflict("The order terms changed. Check the current review in chat.");
      }
      this.requireAction(card, "request_signature", now);
      const account = this.db.prepare("SELECT id FROM accounts WHERE chain_id='sui:mainnet' AND address=?").get(binding.account) as { id: number } | undefined;
      if (!account) throw new WorkflowConflict("The reviewed account is unavailable.");
      const id = randomUUID();
      if (order) mergeMarket(this.db,originFor(this.db,order),admittedMarket(order),true);
      this.db.prepare(`INSERT INTO review_requests
        (attempt_id,review_session_id,plan_id,review_revision,account_id,transaction_digest,review_state_json,request_status,revision,created_at,updated_at,predict_order_json)
        VALUES (?,?,?,?,?,?,?,'awaiting_signature',0,?,?,?)`).run(id, review.id, binding.planId, binding.reviewRevision,
          account.id, binding.transactionDigest, review.review_state_json, now.toISOString(), now.toISOString(),
          order ? JSON.stringify({ events: [], clientClickAt: input.clientClickAt }) : null);
      this.db.prepare(`INSERT INTO live_request_authority
        (attempt_id,owner_id,connection_id,grant_revision,can_submit,sdk_pending,submit_pending,lookup_pending,signature_deadline,run_id)
        VALUES (?,?,?,?,1,1,0,0,?,?)`).run(id, this.ownerId, binding.connectionId, binding.grantRevision,
          new Date(Math.min(now.getTime() + SIGNATURE_WAIT_MS, Date.parse(review.expires_at), order ? Date.parse(order.approvalDeadline) : Infinity)).toISOString(), walletRunId);
      this.db.prepare(`UPDATE live_review_sessions SET current_attempt_id=?, revision=revision+1, write_contract_version=? WHERE id=?`)
        .run(id, LIVE_REVIEW_SESSION_WRITE_CONTRACT_VERSION, review.id);
      this.db.prepare("UPDATE review_sessions SET current_attempt_id=?, updated_at=? WHERE id=?").run(id, now.toISOString(), review.id);
      this.consume(card, input, id);
      const request = this.request(id)!;
      if (request.predictOrder) new SqlitePredictPreparations(this.db).apply(request.predictOrder);
      this.recordRequestEvent(request, "request_admitted", undefined, now);
      return { request, created: true };
    }).immediate();
    if (result instanceof Error) throw result;
    if (result.created) this.signingStages.set(result.request.attemptId, "before_dispatch");
    return result;
  }

  // One account's same-account guard for a new request or review update. It
  // includes this owner's observed signing outcome, or mandatory revocation,
  // for that account that is not saved yet: the SDK's pending flag can clear
  // (callback release or child exit), but the attempt has not ended in storage.
  // Other accounts and saved records are unaffected. Retained observations are
  // resolved first, so an outcome or interruption whose attempt could not be
  // read yet counts here; while one still cannot be read this throws and the
  // dependent preparation or admission fails closed.
  busyForAccount(account: string, now: Date): boolean {
    this.resolveObservations();
    if (this.db.prepare(`SELECT 1 FROM live_request_authority l JOIN review_requests r ON r.attempt_id=l.attempt_id
      JOIN accounts a ON a.id=r.account_id AND a.chain_id='sui:mainnet' WHERE a.chain_id='sui:mainnet' AND a.address=? AND (l.sdk_pending=1 OR l.submit_pending=1 OR l.lookup_pending=1
        OR (r.request_status IN (SELECT value FROM json_each(?)) AND l.observation_stopped=0
          AND (l.lookup_deadline IS NULL OR l.lookup_deadline>?))) LIMIT 1`)
      .get(account, JSON.stringify(INITIAL_CHAIN_OBSERVATION_STATUSES), now.toISOString())) return true;
    for (const id of this.endedApprovals.keys()) {
      const request = this.request(id);
      if (request?.account === account && request.requestStatus === "awaiting_signature") return true;
    }
    return false;
  }
  assertDataReplacementAllowed(now = new Date()): void {
    this.db.transaction(() => {
      this.advanceRequestDeadlines(now);
      if (hasUnsettledWalletWork(this.db, now) || this.hasUnsavedSignatureOutcome()) throw new WorkflowConflict("Local data cannot be replaced while a wallet request or its initial chain observation is unsettled.");
    }).immediate();
  }
  advanceRequestDeadlines(now: Date, attemptId?: string): void {
    // Observations whose attempts could not be read are resolved first, in
    // order; while they still cannot be, they keep signing closed in their
    // scope, and no terminal status below is written ahead of them.
    try { this.resolveObservations(); } catch { /* Retained; see unresolvedEnd and transitionRequest. */ }
    this.db.transaction(() => {
      // A retained first cause (a mandatory revocation or an observed outcome)
      // whose write was refused is recorded here once storage accepts it, with
      // its own cause and observation time. While it is still refused, memory
      // keeps the approval closed and readers are not failed.
      for (const [id, ended] of this.endedApprovals) {
        if (attemptId !== undefined && attemptId !== id || this.request(id)?.requestStatus !== "awaiting_signature") continue;
        try { this.transitionRequest(id, ended.status, ended.at, { reason: ended.reason }); }
        catch { /* Retained: signing stays closed and a later read records it. */ }
      }
      const expired = this.db.prepare(`SELECT r.attempt_id,r.request_status,r.signature_verified_at,l.signature_deadline FROM review_requests r
        JOIN live_request_authority l ON l.attempt_id=r.attempt_id WHERE l.owner_id=@owner
        AND (@attempt IS NULL OR r.attempt_id=@attempt)
        AND ((r.request_status='awaiting_signature' AND l.signature_deadline<=@now)
          OR (r.request_status IN (SELECT value FROM json_each(@chainStates)) AND l.lookup_deadline<=@now))`)
        .all({ owner: this.ownerId, attempt: attemptId ?? null, now: now.toISOString(),
          chainStates: JSON.stringify(INITIAL_CHAIN_OBSERVATION_STATUSES) }) as
          { attempt_id: string; request_status: TransactionRequestStatus; signature_verified_at: string | null; signature_deadline: string }[];
      for (const row of expired) {
        // The child's refusal, if any, is still on its way. Its reply records
        // a confirmed not-sent outcome; otherwise the grace end records this one.
        const stage = this.signingStages.get(row.attempt_id);
        if (row.request_status === "awaiting_signature" && stage === "awaiting_dispatch_decision" &&
            now.getTime() < Date.parse(row.signature_deadline) + SIGN_DISPATCH_DECISION_GRACE_MS) continue;
        // Still awaiting after the loop above: its retained first cause is
        // still refused and stays the cause. The deadline stays binding through
        // memory (and the committed revocation when storage took it), and a
        // later read records that cause: one refused deferred write does not
        // make every reader fail.
        if (row.request_status === "awaiting_signature" && this.endedApprovals.has(row.attempt_id)) {
          try { this.revokeApproval(row.attempt_id); } catch { /* Memory keeps signing closed. */ }
          continue;
        }
        // How far this attempt got before its deadline: never sent, a stored
        // verification, a returned but unverified reply, or no known reply.
        // The deadline itself ended the approval, so it is recorded at the
        // original deadline (never before the stored request's last update).
        const at = row.request_status === "awaiting_signature" ? new Date(Math.min(now.getTime(), Date.parse(row.signature_deadline))) : now;
        this.transitionRequest(row.attempt_id, row.request_status === "awaiting_signature" ? "request_failed" : "outcome_unknown", at, {
          reason: row.request_status === "awaiting_signature"
            ? stage === "before_dispatch"
              ? "The signing deadline passed before the approval request was sent to the wallet. Nothing was submitted."
              : row.signature_verified_at !== null
                ? "The wallet's signature was verified, but the signing deadline passed before submission was admitted. Nothing was submitted."
                : stage === "reply_returned"
                  ? "The wallet returned a signature, but the signing deadline passed before it was verified. Nothing was submitted."
                  : "Local signing wait expired. The wallet request may still be open."
            : "No chain result was confirmed within the initial observation window."
        });
      }
    }).immediate();
    this.releaseCommittedApprovals();
  }
  // A callback may settle before its outcome is saved. A deadline can also
  // end a returned reply without a retained cause. Release both kinds of
  // evidence only once the outermost transaction has committed the end.
  private releaseCommittedApprovals(): void {
    if (this.db.inTransaction || (!this.endedApprovals.size && !this.signingStages.size)) return;
    const held = new Set(this.endedApprovals.keys());
    for (const [id, stage] of this.signingStages) if (stage === "reply_returned") held.add(id);
    if (!held.size) return;
    let ended: { attempt_id: string }[];
    try {
      ended = this.db.prepare(`SELECT attempt_id FROM review_requests
        WHERE attempt_id IN (SELECT value FROM json_each(?)) AND request_status != 'awaiting_signature'`)
        .all(JSON.stringify([...held])) as typeof ended;
    } catch {
      // Cleanup cannot invalidate a committed result. Keep the evidence until the next reconciliation.
      return;
    }
    for (const { attempt_id: id } of ended) {
      this.endedApprovals.delete(id);
      this.signingStages.delete(id);
    }
  }
  private recordRequestEvent(request: TransactionRequest, event: string, from: TransactionRequestStatus | undefined, now: Date): void {
    const account = this.db.prepare("SELECT id FROM accounts WHERE chain_id='sui:mainnet' AND address=?").get(request.account) as { id: number };
    this.db.prepare(`INSERT INTO review_status_transitions
      (review_session_id,event,attempt_id,domain,from_status,to_status,account_id,reason,transitioned_at)
      VALUES (?,?,?,'request',?,?,?,?,?)`).run(request.reviewSessionId, event, request.attemptId, from ?? null,
        request.requestStatus, account.id, request.reason ?? null, now.toISOString());
  }
  // A terminal signing outcome this owner observed (a wallet decline, a
  // confirmed not-sent reply or a failed check) whose business write has not
  // committed yet. It is kept in memory only until the attempt's status
  // commits, so a deadline, stop or connection change applied meanwhile keeps
  // the observed cause instead of reporting its own. It grants no authority.
  // The time it was observed is kept with it, so a deferred save records when
  // the outcome occurred rather than when storage accepted it.
  // The revocation of the attempt's signing approval is committed by itself,
  // before and apart from the business status write, so a refused status write
  // never leaves `can_submit` set. The retained outcome is checked by every
  // signing decision as well, so a refused revocation still grants nothing.
  // The first known cause wins in event order: an earlier retained cause stays.
  // When the original signing deadline has already ended the approval, only a
  // typed non-dispatch answer clarifies that end; any other later failure
  // (an ambiguous child failure, a reply checked too late, a run loss) is not a
  // new cause, and the deadline itself is recorded instead.
  // An outcome observed while an earlier interruption is unresolved, or whose
  // own attempt cannot be read, is kept behind it in observation order and
  // closes this attempt until it is resolved (see unresolvedEnd).
  retainSignatureOutcome(id: string, outcome: RetainedSignatureOutcome): void {
    const observedAt = this.clock();
    this.unresolvedObservations.push({ kind: "outcome", attemptId: id, outcome, at: observedAt });
    try { this.resolveObservations(); } catch { return; /* Kept in order; a later read resolves it. */ }
    if (!this.endedApprovals.has(id)) {
      // The deadline had already ended the approval: it stays the cause.
      if (!this.db.inTransaction) try { this.advanceRequestDeadlines(observedAt, id); } catch { /* The deadline still binds; a later read records it. */ }
      return;
    }
    if (this.db.inTransaction) return;
    try { this.revokeApproval(id); } catch { /* The retained cause keeps signing closed in memory. */ }
  }
  private revokeApproval(id: string): void {
    this.db.transaction(() => {
      this.db.prepare("UPDATE live_request_authority SET can_submit=0 WHERE attempt_id=? AND owner_id=? AND can_submit=1").run(id, this.ownerId);
    }).immediate();
  }
  // Saves the retained outcome. A storage failure throws and keeps it for the
  // owner's next repair; no wallet or chain operation is repeated. The memory
  // fact is released only after the outermost commit: a nested savepoint that
  // succeeds can still be rolled back by its caller.
  // A retained revocation does not depend on its callback: memory keeps it
  // until it is recorded, and every read and deadline pass retries it (see
  // advanceRequestDeadlines), so a refused write here does not hold the
  // callback's release.
  recordSignatureOutcome(id: string): void {
    const ended = this.endedApprovals.get(id);
    if (ended === undefined) return;
    if (this.request(id)?.requestStatus === "awaiting_signature") {
      try { this.transitionRequest(id, ended.status, ended.at, { reason: ended.reason }); }
      catch (error) { if (ended.cause === "outcome") throw error; }
    }
    this.releaseCommittedApprovals();
  }
  // The approval has ended here by its retained first cause (an observed
  // outcome or a mandatory revocation) and that end is not saved yet. Every
  // reader reports it as local settlement outstanding, never as a request
  // still waiting for the wallet.
  signatureOutcomeUnsaved(id: string): boolean {
    return this.endedApprovals.has(id) && this.request(id)?.requestStatus === "awaiting_signature";
  }
  // True while this owner keeps an approval's first cause for a stored request
  // that has not recorded it. Data replacement waits for it.
  hasUnsavedSignatureOutcome(): boolean {
    if (this.unresolvedObservations.length) return true;
    for (const id of this.endedApprovals.keys()) if (this.signatureOutcomeUnsaved(id)) return true;
    return false;
  }
  // The one decision of which local approvals an action can still revoke: an
  // attempt still awaiting approval, holding signing permission, before its
  // deadline, with no observed outcome retained. Disconnect and restart counts,
  // their impact fingerprints and their final admission all use it.
  approvalRevocable(row: { attempt_id: string; request_status: string; can_submit: number; signature_deadline: string }, now: Date): boolean {
    return approvalRevocableAt(row, now.getTime(), { approvalEnd: this.approvalEnd(row.attempt_id) });
  }
  // This owner's in-memory fact about how one attempt's approval ended while
  // that end is unsaved (see ApprovalEndCause): its retained first cause, or the
  // first unresolved observation that applies to it. Undefined: not ended
  // here. It only closes authority.
  approvalEnd(id: string): ApprovalEndCause | undefined {
    if (this.endedApprovals.has(id)) this.releaseCommittedApprovals();
    const ended = this.endedApprovals.get(id);
    if (ended) return ended.cause;
    if (!this.unresolvedObservations.length) return undefined;
    const authority = this.authority(id);
    return authority ? this.unresolvedEnd(authority) : undefined;
  }
  // Replaced data has new rows; no in-memory fact of the old data applies.
  dataReplaced(): void {
    this.endedApprovals.clear(); this.unresolvedObservations.length = 0; this.signingStages.clear();
  }
  transitionRequest(id: string, next: TransactionRequestStatus, now: Date, options: {
    reason?: string; execution?: Omit<StoredTransactionExecution, "recordedAt">; signatureVerified?: boolean; excludedCardId?: string;
    lookupStorageError?: string; closeReason?: "server_restarted";
    details?: { data: unknown; receiptDisplay?: ReceiptDisplay };
  } = {}): TransactionRequest | undefined {

    return this.db.transaction(() => {
      const old = this.request(id), authority = this.authority(id);
      if (!old || !authority || authority.owner_id !== this.ownerId) return undefined;
      // The retained first cause of this approval (an observed signing outcome
      // or a mandatory revocation, whichever was retained first) is the cause
      // of any terminal status this awaiting attempt reaches, recorded at the
      // time it was observed. No clock comparison decides between causes.
      const ending = old.requestStatus === "awaiting_signature" && (next === "request_failed" || next === "stopped");
      // An earlier observation that could not be resolved yet may be this
      // attempt's first cause: no terminal status is written ahead of it.
      if (ending && this.unresolvedObservations.length) this.resolveObservations();
      const first = ending ? this.endedApprovals.get(id) : undefined;
      if (first !== undefined) { next = first.status; options = { ...options, reason: first.reason }; now = first.at; }
      if (old.requestStatus === next && (!options.signatureVerified || old.signatureVerifiedAt !== undefined)) return old;
      if (old.requestStatus !== next && !canTransitionRequest(old.requestStatus, next)) return old;
      const recorded = new Date(Math.max(now.getTime(), Date.parse(old.updatedAt)));
      if (next === "completed") {
        this.db.prepare("UPDATE review_requests SET observation_json=NULL WHERE attempt_id=?").run(id);
        const execution = storedTransactionExecutionSchema.parse({ ...options.execution, recordedAt: recorded.toISOString() });
        if (execution.attemptId !== id || execution.reviewSessionId !== old.reviewSessionId || execution.planId !== old.planId ||
            execution.txDigest !== old.transactionDigest || execution.chainReceipt.sender !== old.account) {
          throw new WorkflowConflict("Chain result does not match the admitted transaction.");
        }
        const account = this.db.prepare("SELECT id FROM accounts WHERE chain_id='sui:mainnet' AND address=?").get(old.account) as { id: number };
        this.db.prepare(`INSERT INTO review_executions
          (attempt_id,review_session_id,plan_id,account_id,status,tx_digest,failure_reason,result_json,recorded_at,updated_at,origin)
          VALUES (?,?,?,?,?,?,?,?,?,?,'verified_here')`).run(id, old.reviewSessionId, old.planId, account.id, execution.status, execution.txDigest,
            execution.failureReason ?? null, JSON.stringify(execution), recorded.toISOString(), recorded.toISOString());
        if (options.details) {
          const data = storedExecutionDetails(options.details.data, old.transactionDigest);
          assertNoForbiddenMcpFields(data);
          const display = options.details.receiptDisplay ? receiptDisplaySchema.parse(options.details.receiptDisplay) : undefined;
          if (display && display.transactionDigest !== old.transactionDigest) throw new WorkflowConflict("Receipt display digest differs from the request.");
          this.db.prepare("INSERT INTO live_execution_details VALUES (?,?,?)")
            .run(id, JSON.stringify(data), display ? JSON.stringify(display) : null);
        }
      }
      this.db.prepare(`UPDATE review_requests SET request_status=?, reason=?, revision=revision+1, updated_at=?,
        signature_verified_at=COALESCE(signature_verified_at,?), submission_admitted_at=COALESCE(submission_admitted_at,?) WHERE attempt_id=? AND revision=?`)
        .run(next, next === "completed" ? null : options.lookupStorageError ?? options.reason ?? null, recorded.toISOString(), options.signatureVerified ? recorded.toISOString() : null,
          next === "submitting" ? recorded.toISOString() : null, id, old.revision);
      if (next !== "awaiting_signature") this.db.prepare("UPDATE live_request_authority SET can_submit=0 WHERE attempt_id=?").run(id);
      const result = this.request(id)!;
      if (result.predictOrder) new SqlitePredictPreparations(this.db).apply(result.predictOrder,old.predictOrder);
      this.recordRequestEvent(result, options.signatureVerified ? "signature_verified" : next === "completed" ? "chain_result_recorded" : "request_status_changed", old.requestStatus, recorded);
      this.db.prepare("UPDATE review_sessions SET updated_at=? WHERE id=?").run(recorded.toISOString(), old.reviewSessionId);
      this.publish(id, next, options.excludedCardId, options.lookupStorageError, { kind: "status", from: old.requestStatus }, options.closeReason);
      if (["stopped", "request_failed", "outcome_unknown", "completed"].includes(next)) {
        // A historical attempt may finish while a newer review is preparing.
        // Clean only the material still owned by this admitted revision.
        for (const table of ["live_transaction_materials", "live_private_review_artifacts"]) {
          this.db.prepare(`DELETE FROM ${table} WHERE review_session_id=? AND EXISTS
            (SELECT 1 FROM live_review_sessions WHERE id=? AND review_revision=? AND preparation_id IS NULL)`)
            .run(old.reviewSessionId, old.reviewSessionId, old.reviewRevision);
        }
      }
      return result;
    }).immediate();
  }
  // The same live authority is checked at both external handoffs: the sign
  // command to the wallet and the submission to the chain. No await may
  // separate either decision from its dispatch.
  stopGameApprovals(preparationId: string, now: Date): void {
    const rows = this.db.prepare(`SELECT attempt_id FROM review_requests
      WHERE request_status='awaiting_signature' AND predict_order_json IS NOT NULL
        AND json_extract(review_state_json,'$.humanReadableReview.order.selection.preparationId')=?`)
      .all(preparationId) as { attempt_id: string }[];
    for (const row of rows) this.stopWaiting(row.attempt_id, now, "game_changed");
  }

  private signingAuthority(id: string, now: Date) {
    this.advanceRequestDeadlines(now, id);
    const request = this.request(id), authority = this.authority(id);
    if (!request || !authority || authority.owner_id !== this.ownerId || authority.can_submit !== 1 ||
        authority.run_id !== (this.runId ?? null) || authority.sdk_pending !== 1 || request.requestStatus !== "awaiting_signature" ||
        this.endedApprovals.has(id) || this.unresolvedEnd(authority) !== undefined || Date.parse(authority.signature_deadline) <= now.getTime() ||
        (this.db.prepare("SELECT wallet_input_blocked FROM settings_control WHERE id=1").get() as { wallet_input_blocked: number }).wallet_input_blocked !== 0) return;
    const order = request.predictOrder?.terms;
    if (order && (this.closingGames.has(order.preparation.preparationId) ||
        !new SqlitePredictPreparations(this.db).current(order.preparation))) return;
    const connection = this.connection(authority.connection_id);
    if (!this.isUsableConnection(authority.connection_id, now, SUI_MAINNET_WALLET_CHAIN, request.account) ||
        !isManagedConnectedWallet(connection, this.ownerId, !!this.pendingDisconnect(authority.connection_id)) ||
        connection.connection.grantRevisions[SUI_MAINNET_WALLET_CHAIN] !== authority.grant_revision ||
        !connectionHasSuiSigningScope(connection.connection, request.account) || Date.parse(connection.connection.expiresAt) <= now.getTime()) return;
    return { request, connection, deadlineAt: authority.signature_deadline };
  }
  // The wallet topic and the original signing deadline for one admitted
  // attempt, released only when the attempt, its run, its connection and its
  // live authority (which checked that deadline) are still the ones admitted.
  // No other read follows the release: the caller hands the sign command to
  // the run with no await after this point.
  signatureDispatch(admitted: TransactionRequest, connectionId: string, runId: string): { topic: string; deadlineAt: string } {
    const current = this.db.transaction(() => this.signingAuthority(admitted.attemptId, this.clock())).immediate();
    if (!current || !current.connection.topic || current.connection.runId !== runId ||
        current.connection.connection.connectionId !== connectionId || !isDeepStrictEqual(current.request, admitted)) {
      throw new WorkflowConflict("The approval request is no longer current. Nothing was submitted.");
    }
    this.signingStages.set(admitted.attemptId, "awaiting_dispatch_decision");
    return { topic: current.connection.topic, deadlineAt: current.deadlineAt };
  }
  // Whether the attempt's live signing authority still holds for this run, as
  // decided at each handoff (see signingAuthority). The owner asks it right
  // before a still-preventable external step that follows an await. It only
  // applies deadlines and grants nothing by itself. True: still open. False:
  // closed with its own cause recorded or retained (a stop, a revocation or
  // the deadline). Throws a WorkflowConflict naming why it closed when the
  // approval is still stored as awaiting without a cause, so the caller records
  // that reason as the attempt's outcome.
  signingOpen(id: string, runId: string): boolean {
    const now = this.clock();
    const held = this.db.transaction(() => this.signingAuthority(id, now)).immediate();
    if (held && this.runId === runId && held.connection.runId === runId) return true;
    const request = this.request(id), authority = this.authority(id);
    if (!request || !authority || request.requestStatus !== "awaiting_signature" || this.endedApprovals.has(id) ||
        this.unresolvedEnd(authority) !== undefined || Date.parse(authority.signature_deadline) <= now.getTime()) return false;
    if (this.runId !== runId || authority.run_id !== runId) throw new WorkflowConflict("The wallet service changed before submission. Nothing was submitted.");
    const connection = this.connection(authority.connection_id);
    if (!this.isUsableConnection(authority.connection_id, now) || !isManagedConnectedWallet(connection, this.ownerId, !!this.pendingDisconnect(authority.connection_id)) ||
        fixedChainAccount(connection.connection, SUI_MAINNET_WALLET_CHAIN) !== request.account || Date.parse(connection.connection.expiresAt) <= now.getTime()) {
      throw new WorkflowConflict("The selected Sui wallet connection is unavailable.");
    }
    throw new WorkflowConflict("The approval request is no longer current. Nothing was submitted.");
  }
  // Any sign reply, including an interrupted run, ends the wait for the child's
  // decision. `returned` is true only for a reply that carried a signature.
  // Only a reply that carried a signature is a received answer here. An
  // unsaved terminal outcome is reported as local settlement by its own fact
  // and stage, never as a wallet answer that might not have happened.
  walletReplyReceived(id: string): boolean { return this.signingStages.get(id) === "reply_returned"; }
  signReplyReceived(id: string, returned: boolean): void {
    if (returned) this.signingStages.set(id, "reply_returned");
    else this.signingStages.delete(id);
  }
  // Records, once, that the current run verified the returned transaction's
  // digest and signer for this attempt. It is written in its own transaction
  // before the network and session rechecks, so their outcome, a stop or a
  // deadline keeps it. An attempt that already ended, belongs to another run or
  // owner, or reached its deadline records nothing and returns undefined. A
  // storage failure throws and records nothing.
  recordSignatureVerified(admitted: TransactionRequest, runId: string, wallet: { lifecycleRevision: number; grantRevision: number }): VerifiedSignature | undefined {
    return this.db.transaction(() => {
      const now = this.clock();
      this.advanceRequestDeadlines(now, admitted.attemptId);
      const request = this.request(admitted.attemptId), authority = this.authority(admitted.attemptId);
      if (!request || !authority || authority.owner_id !== this.ownerId || authority.run_id !== runId || this.runId !== runId ||
          authority.can_submit !== 1 || this.endedApprovals.has(admitted.attemptId) || this.unresolvedEnd(authority) !== undefined ||
          request.requestStatus !== "awaiting_signature" || Date.parse(authority.signature_deadline) <= now.getTime() ||
          request.transactionDigest !== admitted.transactionDigest || request.account !== admitted.account) return undefined;
      this.transitionRequest(admitted.attemptId, "awaiting_signature", now, { signatureVerified: true });
      const verified: VerifiedSignature = Object.freeze({ attemptId: request.attemptId, runId, transactionDigest: request.transactionDigest,
        account: request.account, lifecycleRevision: wallet.lifecycleRevision, grantRevision: wallet.grantRevision });
      this.verifiedSignatures.add(verified);
      return verified;
    }).immediate();
  }
  // The only entry that admits the submission of a verified attempt. It needs
  // this owner's proof of the current run's verification, and it runs the
  // current checks itself, in order and with no transaction open: the
  // injected Sui mainnet check within the attempt's remaining signing time,
  // then a lookup of the attempt's stored wallet session through the run that
  // is current now. Only the revisions that lookup returned are compared with
  // the proof; a caller cannot supply them. The final admission transaction
  // then applies the same deadline, owner, run, Settings block, connection and
  // unconsumed authority checks as the wallet handoff. The proof is used up on
  // admission. A failed check throws; a closed attempt returns false.
  async admitSubmission(verified: VerifiedSignature, ownerSignal?: AbortSignal): Promise<boolean> {
    const checks = this.submissionChecks;
    if (!checks || !this.verifiedSignatures.has(verified)) return false;
    const id = verified.attemptId;
    // An attempt whose signing authority already ended runs no check.
    const open = this.db.transaction(() => this.signingAuthority(id, this.clock())).immediate();
    const remaining = open ? Date.parse(open.deadlineAt) - this.clock().getTime() : 0;
    if (remaining <= 0) { this.advanceRequestDeadlines(this.clock(), id); return false; }
    await withRpcDeadline(remaining, signal => checks.verifyNetwork(signal), ownerSignal);
    // The network check awaited; a stop, deadline, revocation or connection
    // change may have ended the approval meanwhile. The session check is the
    // next external step, so live authority is required again before it.
    if (!this.signingOpen(id, verified.runId)) { this.advanceRequestDeadlines(this.clock(), id); return false; }
    const run = checks.currentRun();
    if (run.runId !== verified.runId || run.runId !== this.runId) {
      throw new WorkflowConflict("The wallet service changed before submission. Nothing was submitted.");
    }
    run.assertCurrent();
    const authority = this.authority(id), stored = authority ? this.connection(authority.connection_id) : undefined;
    if (!stored?.topic) throw new WorkflowConflict("The selected wallet connection is unavailable.");
    const observed = await run.checkSession(stored.topic, id, SUI_MAINNET_WALLET_CHAIN);
    run.assertCurrent();
    if (observed.status !== "present" || !walletGrantAccount(observed.session.grants, SUI_MAINNET_WALLET_CHAIN, verified.account)) {
      throw new WorkflowConflict("The selected Sui wallet account is unavailable.");
    }
    // The stored connection after those checks: an expiry, disconnect or
    // account change recorded meanwhile keeps its own reason.
    const now = this.clock(), current = this.connection(authority!.connection_id);
    if (!this.isUsableConnection(authority!.connection_id, now) || !isManagedConnectedWallet(current, this.ownerId, !!this.pendingDisconnect(authority!.connection_id)) ||
        fixedChainAccount(current.connection, SUI_MAINNET_WALLET_CHAIN) !== verified.account || Date.parse(current.connection.expiresAt) <= now.getTime()) {
      throw new WorkflowConflict("The selected Sui wallet connection is unavailable.");
    }
    return this.admitCheckedSubmission(verified, { lifecycleRevision: observed.lifecycleRevision,
      grantRevision: observed.grantRevisions[SUI_MAINNET_WALLET_CHAIN] });
  }
  private admitCheckedSubmission(verified: VerifiedSignature, current: { lifecycleRevision: number; grantRevision: number | undefined }): boolean {
    if (current.lifecycleRevision !== verified.lifecycleRevision || current.grantRevision !== verified.grantRevision) {
      throw new WorkflowConflict("The wallet session changed before submission. Nothing was submitted.");
    }
    return this.db.transaction(() => {
      const now = this.clock();
      const held = this.signingAuthority(verified.attemptId, now);
      if (!held || !this.verifiedSignatures.has(verified) || verified.runId !== this.runId || held.request.signatureVerifiedAt === undefined ||
          held.request.transactionDigest !== verified.transactionDigest || held.request.account !== verified.account ||
          current.lifecycleRevision !== verified.lifecycleRevision || current.grantRevision !== verified.grantRevision) return false;
      this.db.prepare("UPDATE live_request_authority SET can_submit=0, submit_pending=1, lookup_deadline=? WHERE attempt_id=?")
        .run(new Date(now.getTime() + CHAIN_RECEIPT_LOOKUP_MAX_AGE_MS).toISOString(), verified.attemptId);
      const admitted = this.transitionRequest(verified.attemptId, "submitting", now)?.requestStatus === "submitting";
      if (admitted) this.verifiedSignatures.delete(verified);
      return admitted;
    }).immediate();
  }
  finishSubmission(id: string): void {
    this.db.transaction(() => {
      const now = this.clock();
      this.advanceRequestDeadlines(now, id);
      // Observation may have finished, or its window may have closed, while
      // submit was pending. A late response cannot reopen either outcome.
      if (this.request(id)?.requestStatus === "submitting") this.transitionRequest(id, "awaiting_chain_result", now);
    }).immediate();
  }
  // A lookup that could not save its outcome is recorded on the attempt as the
  // latest lookup's failure, beside (not in place of) the earlier node
  // observation and the request's original reason, for both observation and
  // execution writes and also when the outcome was already unknown. An
  // unsaved execution moves a waiting attempt to an unknown outcome. Accepted
  // one-time lookup cards end as failed with the same message. Only this
  // owner's held lookup applies. A later saved observation or result
  // replaces the failure. `occurredAt` is when the lookup ended without
  // saving its outcome; a deferred record keeps that time, not the time
  // storage accepted it. The held reservation means no newer observation can
  // have been saved for the attempt in between.
  // Returns true only when this call committed the record; false when the
  // held reservation or the attempt no longer admits it (nothing written).
  recordLookupFailure(id: string, reason: LookupFailureReason, execution: boolean, occurredAt: Date): boolean {
    return this.db.transaction(() => {
      const authority = this.authority(id), request = this.request(id);
      if (!authority?.lookup_pending || authority.owner_id !== this.ownerId || !request || request.execution) return false;
      const now = this.clock(), message = lookupFailureMessages[reason];
      const failedAt = new Date(Math.max(occurredAt.getTime(), Date.parse(request.createdAt))).toISOString();
      this.db.prepare("UPDATE review_requests SET observation_json=? WHERE attempt_id=?").run(JSON.stringify({
        ...(request.lastObservation ?? {}), lookupFailure: { reason, failedAt } }), id);
      if (execution && request.requestStatus !== "outcome_unknown") {
        this.transitionRequest(id, "outcome_unknown", new Date(failedAt), { lookupStorageError: message });
      } else {
        this.publish(id, request.requestStatus, undefined, undefined, { kind: "display" });
      }
      this.closeLookupCards(id, now, message);
      return true;
    }).immediate();
  }

  // Sets or clears one pending flag of this owner's attempt. A release is the
  // conditional 1 -> 0 change of that flag; the result is true only when this
  // call changed it, so a no-op (already released) is never reported as one.
  settle(id: string, field: "sdk_pending" | "submit_pending" | "lookup_pending", pending: boolean): boolean {
    const changed = this.db.transaction(() =>
      this.db.prepare(`UPDATE live_request_authority SET ${field}=? WHERE attempt_id=? AND owner_id=? AND ${field}=?`)
        .run(Number(pending), id, this.ownerId, Number(!pending)).changes > 0).immediate();
    // The signing call's release ends its stage; a returned reply stays known
    // while the attempt still awaits approval.
    if (field === "sdk_pending" && !pending) {
      if (this.signingStages.get(id) === "reply_returned") this.releaseCommittedApprovals();
      else this.signingStages.delete(id);
    }
    return changed;
  }

  // `interruption` is the token of the retained mandatory interruption this
  // walk applies (see retainInterruption): an approval it retained is written
  // here as this action's own write, and a refused write fails the action.
  private stopWaiting(id: string, now: Date, cause: keyof typeof interruptionReasons, excludedCardId?: string, interruption?: symbol): TransactionRequest | undefined {
    return this.db.transaction(() => {
      const request = this.request(id), authority = this.authority(id);
      if (!request || !authority || authority.owner_id !== this.ownerId) return request;
      const retained = this.endedApprovals.get(id);
      if (request.requestStatus === "awaiting_signature" && retained && interruption !== undefined && retained.interruption === interruption) {
        return this.transitionRequest(id, retained.status, now, { reason: retained.reason, ...(excludedCardId ? { excludedCardId } : {}) });
      }
      // A cause retained earlier stays the cause: this stop only revokes what
      // is left. Its own repair records it, so a refused status write cannot
      // make this revocation, or the action that caused it, fail.
      if (request.requestStatus === "awaiting_signature" && retained) {
        // A user stop is never admitted for an ended approval (see stopFromCard).
        if (cause === "user_stop") throw new WorkflowConflict("This approval request has already ended. Nothing was stopped.");
        try { this.transitionRequest(id, "request_failed", now); } catch { this.revokeApproval(id); }
        return this.request(id);
      }
      // The original signing deadline already ended this approval. A later
      // Disconnect, service loss or restart is not a new cause: while the SDK
      // child may still confirm non-dispatch (the dispatch-decision grace),
      // that distinction is kept; otherwise the deadline itself is recorded.
      if (request.requestStatus === "awaiting_signature" && cause !== "user_stop" && Date.parse(authority.signature_deadline) <= now.getTime()) {
        try { this.revokeApproval(id); } catch { /* signingAuthority already refuses an attempt past its deadline. */ }
        this.advanceRequestDeadlines(now, id);
        return this.request(id);
      }
      if (request.requestStatus === "awaiting_signature") {
        const next = cause === "wallet_service_lost" ? "request_failed" : "stopped";
        if (cause === "user_stop") return this.transitionRequest(id, next, now, { reason: interruptionReasons[cause], ...(excludedCardId ? { excludedCardId } : {}) });
        // A mandatory interruption was retained before its first write (see
        // retainInterruption). A restart is applied only inside its admitted
        // Settings transaction: a refused write rolls the restart back and the
        // run is fenced as a loss, so the restart is never retained as a cause.
        return this.transitionRequest(id, next, now, { reason: interruptionReasons[cause], ...(excludedCardId ? { excludedCardId } : {}) });
      }
      // Once submitted, connection changes cannot revoke a transaction or the
      // independent lookup of its digest. Only explicit user stopping ends observation.
      if (cause === "user_stop" && authority.observation_stopped === 0 &&
          userStopEffect(request.requestStatus) === "result_observation") {
        this.db.prepare("UPDATE live_request_authority SET observation_stopped=1 WHERE attempt_id=?").run(id);
        // Stopping automatic checks does not consume a different card's input,
        // but it removes the stop those cards offered: they need a new selection.
        this.publish(id, request.requestStatus, excludedCardId, undefined, { kind: "stop_effect" });
      }
      return this.request(id);
    }).immediate();
  }
  // Applies one interruption to a connection's reviews and approvals. A
  // mandatory interruption is retained for its approvals before the first
  // write here (callers that observed it earlier retained it already; the
  // first cause stays). A restart is never retained (see invalidateWalletRun).
  private invalidateConnectionRequests(connectionId: string, now: Date, cause: Exclude<RequestInterruptionCause, "user_stop">, runId?: string,
    retained?: symbol): void {
    const token = cause === "wallet_service_restarted" ? undefined : retained ?? this.retainInterruption(cause, { connectionId, runId }, now);
    this.db.transaction(() => {
      const rows = this.db.prepare(`SELECT * FROM live_review_sessions v WHERE wallet_connection_id=? AND owner_id=? AND status!='expired'
        AND (? IS NULL OR v.preparation_run_id=?)
        AND NOT EXISTS (SELECT 1 FROM review_requests r WHERE r.review_session_id=v.id AND r.review_revision=v.review_revision)`)
        .all(connectionId, this.ownerId, runId ?? null, runId ?? null) as ReviewRow[];
      for (const row of rows) {
        const state = row.review_state_json ? JSON.parse(row.review_state_json) as Record<string, unknown> : undefined;
        // Later session observations cannot rewrite why an already interrupted
        // preparation ended. A new admitted preparation clears this error.
        if (!row.preparation_id && row.preparation_error && !state?.transactionReviewData) continue;
        if (state) {
          delete state.transactionReviewData; delete state.blockedReason;
          state.status = "refresh_required"; state.refreshReason = "wallet_connection_changed";
        }
        const status = interruptedReviewStatus(row.status, !!state);
        this.db.prepare(`UPDATE live_review_sessions SET status=?,preparation_id=NULL,preparation_error=?,review_state_json=?,
          revision=revision+1,write_contract_version=? WHERE id=?`).run(status,
          preparationInterruptionReasons[cause],
          state ? JSON.stringify(state) : null, LIVE_REVIEW_SESSION_WRITE_CONTRACT_VERSION, row.id);
        this.db.prepare("UPDATE review_sessions SET current_status=?,updated_at=? WHERE id=?").run(status, now.toISOString(), row.id);
        this.db.prepare(`INSERT INTO review_status_transitions(review_session_id,event,from_status,to_status,reason,transitioned_at)
          VALUES (?,'review_invalidated',?,?,?,?)`).run(row.id, row.status, status, preparationInterruptionReasons[cause], now.toISOString());
        this.publishReview(row.id);
      }
    }).immediate();
    for (const row of this.db.prepare("SELECT attempt_id FROM live_request_authority WHERE connection_id=? AND owner_id=? AND (? IS NULL OR run_id=?)")
      .all(connectionId, this.ownerId, runId ?? null, runId ?? null) as { attempt_id: string }[]) this.stopWaiting(row.attempt_id, now, cause, undefined, token);
  }
  cancelInput(expected: CardRecord): void {
    this.db.transaction(() => {
      const now = this.clock();
      const card = this.currentCard(expected);
      if (card.scope === "connect" && card.state.state === "running" && card.state.revision === expected.state.revision) {
        const operation = this.cardOperation(card);
        if (operation?.status === "running") { this.stopConnection(card, operation.operationId); return; }
      }
      this.requireInput(card, now);
      this.requireAction(card, "cancel", now);
      const pairing = card.scope === "connect" ? this.cardOperation(card) : undefined;
      if (pairing?.status === "running") this.stopConnection(card, pairing.operationId);
      this.closeCancelledCard(card);
    }).immediate();
  }
  beginReviewPreparation(expected: CardRecord, reviewRevision: number, connection: WalletConnection, account: string): string {
    return this.db.transaction(() => {
      const now = this.clock();
      this.assertWalletInputAllowed();
      const card = this.requireInput(expected, now);
      if (card.scope !== "review" || typeof card.state.input.reviewSessionId !== "string") throw new WorkflowConflict("This card cannot update the review.");
      const id = card.state.input.reviewSessionId;
      const review = this.db.prepare("SELECT * FROM live_review_sessions WHERE id=?").get(id) as ReviewRow | undefined;
      const currentConnection = this.connection(connection.connectionId);
      if (!review || review.preparation_id !== null || review.review_revision !== reviewRevision ||
          review.status === "expired" || Date.parse(review.expires_at) <= now.getTime() ||
          !this.isUsableConnection(connection.connectionId, now) || !isManagedConnectedWallet(currentConnection, this.ownerId, !!this.pendingDisconnect(connection.connectionId)) ||
          currentConnection.connection.grantRevisions[SUI_MAINNET_WALLET_CHAIN] !== connection.grantRevisions[SUI_MAINNET_WALLET_CHAIN] || Date.parse(currentConnection.connection.expiresAt) <= now.getTime()) throw new WorkflowConflict("The review could not be updated with the current wallet and account.");
      if (review.wallet_connection_id && review.wallet_connection_id !== connection.connectionId) {
        throw new WorkflowConflict("This review remains bound to its original wallet connection.");
      }
      const binding = fixedReviewTarget({ ...(review.account ? { account: review.account } : {}),
        ...(review.wallet_connection_id ? { walletConnectionId: review.wallet_connection_id } : {}) }, card.state.input);
      if (!binding || binding.connectionId !== connection.connectionId || binding.account !== account) throw new WorkflowConflict("The review target changed before preparation.");
      if (this.busyForAccount(binding.account, now)) throw new WorkflowConflict("Another wallet request or transaction result for this account is still pending.");
      const target = this.requireAction(card, "prepare_review", now).reviewTarget;
      if (target?.connectionId !== connection.connectionId || target.account !== account) throw new WorkflowConflict("The review target changed before preparation.");
      if (fixedChainAccount(currentConnection.connection, SUI_MAINNET_WALLET_CHAIN) !== binding.account) throw new WorkflowConflict("The review could not be updated with its fixed wallet account.");
      const preparation = randomUUID();
      this.db.prepare(`UPDATE live_review_sessions SET preparation_id=?,preparation_run_id=?,preparation_error=NULL,wallet_connection_id=?,wallet_grant_revision=?,revision=revision+1,write_contract_version=? WHERE id=?`)
        .run(preparation, this.runId ?? null, connection.connectionId, connection.grantRevisions[SUI_MAINNET_WALLET_CHAIN], LIVE_REVIEW_SESSION_WRITE_CONTRACT_VERSION, id);
      this.publishReview(id);
      return preparation;
    }).immediate();
  }
  isPreparing(id: string, preparationId: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM live_review_sessions WHERE id=? AND preparation_id=? AND owner_id=?")
      .get(id, preparationId, this.ownerId);
  }
  failPreparation(id: string, preparationId: string, now: Date): void {
    this.db.transaction(() => {
      const row = this.db.prepare("SELECT * FROM live_review_sessions WHERE id=? AND preparation_id=? AND owner_id=?")
        .get(id, preparationId, this.ownerId) as ReviewRow | undefined;
      if (!row) return;
      this.db.prepare("DELETE FROM live_transaction_materials WHERE review_session_id=? AND preparation_id=?")
        .run(id, preparationId);
      const prior = row.review_state_json ? JSON.parse(row.review_state_json) as Record<string, unknown> : undefined;
      if (prior && row.status !== "expired") {
        delete prior.transactionReviewData; delete prior.blockedReason;
        prior.status = "refresh_required"; prior.refreshReason = "review_update_failed";
      }
      const status = interruptedReviewStatus(row.status, !!prior);
      this.db.prepare(`UPDATE live_review_sessions SET preparation_id=NULL,preparation_error=?,status=?,review_state_json=?,revision=revision+1,write_contract_version=? WHERE id=?`)
        .run(row.status === "expired" ? "The review expired while it was being updated." : "The review update could not be completed.",
          status, prior ? JSON.stringify(prior) : null, LIVE_REVIEW_SESSION_WRITE_CONTRACT_VERSION, id);
      this.db.prepare("UPDATE review_sessions SET current_status=?,updated_at=? WHERE id=?").run(status, now.toISOString(), id);
      this.db.prepare(`INSERT INTO review_status_transitions(review_session_id,event,from_status,to_status,reason,transitioned_at)
        VALUES (?,'review_update_failed',?,?,?,?)`).run(id, row.status, status, "Review update could not be completed.", now.toISOString());
      this.publishReview(id);
    }).immediate();
  }
  markReviewOpened(reviewSessionId: string, now: Date): void {
    this.db.transaction(() => {
      const row = claimFirstReviewOpening(this.db, reviewSessionId, now.toISOString());
      if (!row) return;
      this.db.prepare(`INSERT INTO review_status_transitions(review_session_id,event,from_status,to_status,account_id,transitioned_at)
        VALUES (?,'opened',?,?,?,?)`).run(reviewSessionId, row.current_status, row.current_status, row.account_id, row.opened_at);
    }).immediate();
  }
  recover(now: Date): void {
    this.db.transaction(() => {
      const reviews = this.db.prepare("SELECT id,status,account FROM live_review_sessions WHERE owner_id!=?")
        .all(this.ownerId) as { id: string; status: string; account: string | null }[];
      for (const review of reviews) {
        this.db.prepare("DELETE FROM live_transaction_materials WHERE review_session_id=?").run(review.id);
        this.db.prepare("DELETE FROM live_private_review_artifacts WHERE review_session_id=?").run(review.id);
        if (review.status !== "expired") {
          const account = review.account ? this.db.prepare("SELECT id FROM accounts WHERE chain_id='sui:mainnet' AND address=?").get(review.account) as { id: number } | undefined : undefined;
          this.db.prepare(`INSERT INTO review_status_transitions(review_session_id,event,from_status,to_status,account_id,reason,transitioned_at)
            VALUES (?,'expired',?,'expired',?,'server_restarted',?)`).run(review.id, review.status, account?.id ?? null, now.toISOString());
          this.db.prepare("UPDATE review_sessions SET current_status='expired',updated_at=? WHERE id=?").run(now.toISOString(), review.id);
        }
      }
      this.db.prepare(`UPDATE live_review_sessions SET owner_id=?,status='expired',preparation_id=NULL,
        revision=revision+1,write_contract_version=? WHERE owner_id!=?`)
        .run(this.ownerId, LIVE_REVIEW_SESSION_WRITE_CONTRACT_VERSION, this.ownerId);
      for (const row of this.db.prepare("SELECT operation_id FROM wallet_connection_operations WHERE owner_id!=? AND status='running'")
        .all(this.ownerId) as { operation_id: string }[]) {
        const op = this.operation(row.operation_id)!;
        this.finishConnectionOperation(op.operationId, "stopped", "The server restarted before this operation was confirmed.", now, "run_ended");
        if (op.connectionId) {
          const record = this.connection(op.connectionId);
          if (record) {
            const next = { ...record.connection, status: op.action === "connect" ? "stopped" as const : "failed" as const,
              revision: record.connection.revision + 1, updatedAt: now.toISOString(), reason: "The server restarted before the wallet operation was confirmed." };
            this.db.prepare("UPDATE live_wallet_connections SET owner_id=?,status=?,revision=?,connection_json=? WHERE id=?")
              .run(this.ownerId, next.status, next.revision, JSON.stringify(next), next.connectionId);
          }
        }
      }
      const old = this.db.prepare("SELECT attempt_id FROM live_request_authority WHERE owner_id!=?").all(this.ownerId) as { attempt_id: string }[];
      for (const { attempt_id: id } of old) {
        this.db.prepare("UPDATE live_request_authority SET owner_id=?,can_submit=0,sdk_pending=0,submit_pending=0,lookup_pending=0 WHERE attempt_id=?").run(this.ownerId, id);
        const request = this.request(id)!;
        // The reason keeps only the stage the stored request had reached.
        if (["awaiting_signature", "submitting", "awaiting_chain_result"].includes(request.requestStatus)) {
          const stage = request.submissionAdmittedAt !== undefined || request.requestStatus !== "awaiting_signature" ? "submitted"
            : request.signatureVerifiedAt !== undefined ? "verified_not_submitted" : "before_submission";
          this.transitionRequest(id, "outcome_unknown", now, { reason: restartReasons[stage], closeReason: "server_restarted" });
        }
      }
      for (const { id } of this.db.prepare("SELECT id FROM live_read_cards WHERE kind IN ('connect','disconnect','review') AND state!='closed' AND owner_id!=?").all(this.ownerId) as { id: string }[]) {
        const card = this.cards.get(id)!;
        const next = { ...card, ownerId: this.ownerId, state: { ...card.state, state: "closed" as const,
          reason: card.state.state === "ready" && Date.parse(card.state.expiresAt) <= now.getTime() ? "expired" as const : "server_restarted" as const, revision: card.state.revision + 1 } };
        if (!this.replaceCard(card, next, now)) throw new WorkflowConflict("The interrupted wallet card could not be saved.");
      }
    }).immediate();
  }
}

// The stored part of the data replacement guard. A request still awaiting
// approval is unfinished local work even after the SDK child exited and its
// pending flag cleared: until its outcome is recorded (by its deadline or its
// observed answer) it is protected. Its own deadline bounds that, so a request
// left by an earlier owner never blocks after its approval window. The owner
// adds the outcomes it observed but could not save yet
// (SqliteWalletWorkflowStore.hasUnsavedSignatureOutcome).
export function hasUnsettledWalletWork(db: SqliteDatabase, now = new Date()): boolean {
  return !!db.prepare("SELECT 1 FROM wallet_connection_operations WHERE sdk_pending=1 OR status='running' LIMIT 1").get() ||
    !!db.prepare(`SELECT 1 FROM live_request_authority l JOIN review_requests r ON r.attempt_id=l.attempt_id
    WHERE l.sdk_pending=1 OR l.submit_pending=1 OR l.lookup_pending=1
      OR (r.request_status='awaiting_signature' AND l.signature_deadline>@now)
      OR ((r.request_status IN (SELECT value FROM json_each(@chainStates))
        OR (r.request_status='outcome_unknown' AND l.lookup_deadline IS NOT NULL))
        AND (l.lookup_deadline IS NULL OR l.lookup_deadline>@now)) LIMIT 1`)
    .get({ chainStates: JSON.stringify(INITIAL_CHAIN_OBSERVATION_STATUSES), now: now.toISOString() });
}

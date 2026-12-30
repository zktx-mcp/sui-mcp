import type { PredictOrderTerms } from "../action/predictOrder.js";
import { unavailableOrderCheck, type OrderCheck, type OrderResult, type OrderEvidence } from "../action/predictOrderHistory.js";
import { requiredWrapperStatus, type PredictFundingTerms } from "../action/predictFunding.js";
import { SUI_DECIMALS, SUI_TYPE_ARG } from "@mysten/sui/utils";
import { createHash, randomUUID } from "node:crypto";
import { attemptWorkFacts, lookupSettlement, lookupSettlementNextStep, fixedReviewTarget, workflowConnectionEligibility, walletActionDecision, type ConnectionContext, type EvaluatedWorkflowState, type LookupWork, type ReviewReadTarget } from "./workflowState.js";
import { SessionStoreError } from "./sessionErrors.js";
import { readWalletTransaction } from "./transactionMaterialStore.js";
import type { ClientWithCoreApi } from "@mysten/sui/client";
import { parseSerializedSignature } from "@mysten/sui/cryptography";
import { MultiSigPublicKey } from "@mysten/sui/multisig";
import { publicKeyFromRawBytes, verifyTransactionSignature } from "@mysten/sui/verify";
import type { ReviewComputationDeps } from "../review/reviewComputation.js";
import { computeReviewStateWithPrivateArtifacts } from "../review/reviewComputation.js";
import { assertNoForbiddenMcpFields } from "../action/forbiddenFields.js";
import { normalizeCoinType } from "../read/coinMetadata.js";
import { projectReadCardResult } from "../read/readCardResult.js";
import type { VerifySuiChainReceiptInput, SuiChainReceiptVerificationResult } from "../action/suiChainReceiptVerifier.js";
import type { SessionStore } from "./sessionStore.js";
import type { CardRecord, CardPreparation, ReceiptDisplay, WalletDisplay } from "./cardSession.js";
import { SqliteWalletWorkflowStore, WorkflowConflict, type ConnectionResponseOwner, type RetainedSignatureOutcome } from "./sqliteWalletWorkflowStore.js";
import { connectedAssetReadTarget, isManagedConnectedWallet, WalletUserRejectedError, WalletUnavailableError,
  type WalletAvailability, type WalletRecoveryImpact, type WalletSession } from "./walletConnection.js";
import { isInitialChainObservation, canReadReceipt, canObserveOrder, lookupFailureMessages, requestProgress, type LookupFailureReason, type RequestWorkFacts, type TransactionRequest } from "./transactionRequest.js";
import { projectConnectionView, projectReviewView, parseWorkflowAction, type WorkflowView } from "./workflowView.js";

import { WalletRunInterruptedError, WalletCommandNotSentError, WalletSignNotDispatchedError, type WalletRuntime, type WalletRun, type WalletRuntimeEvent,
  type WalletSessionObservation, type SuiWalletRevision } from "./walletRuntime.js";

import { SUI_MAINNET_WALLET_CHAIN, walletGrantAccount, fixedChainAccount, type WalletChainId } from "./chainAccounts.js";
import { walletConnectionCardInputSchema, walletConnectionActionSchema } from "./walletConnectionOperations.js";
import { LookupSettlementError, reviewProgress, type ReviewSnapshot } from "./status.js";
import type { WaitReadPurpose } from "./wait.js";

type CompletedCallback = { kind: "request"; id: string; field: "sdk_pending" | "submit_pending" | "lookup_pending"; lookupError?: LookupFailureReason | undefined;
  // When the lookup ended without saving its outcome; kept for a deferred record.
  lookupFailedAt?: Date | undefined; executionWriteFailed?: boolean; failureRecorded?: boolean } |
  { kind: "connection"; id: string; runId: string; cardId: string; operationId: string; action: "connect" | "disconnect";
    unrecordedOutcome?: "failed" | "stopped" | "rejected"; cleanup?: { topic: string; absent: boolean } };
type UnacceptedConnectionResponse = ConnectionResponseOwner & { kind: "connection_cleanup"; session: WalletSession };
// A run's exit record names no Connect operations: the ones this parent still
// holds are derived from the current obligations each time it is written.
type PendingWalletWrite = CompletedCallback | { kind: "runtime_failure"; runId: string; observedAt: string } |
  { kind: "runtime_exit"; runId: string; observedAt: string; parentProcessing: string[] } | UnacceptedConnectionResponse;
type SettingsRecovery = { synchronize(): void; runtimeEvent(event: WalletRuntimeEvent): void; readyPublished(runId: string): void };

// The admitted address itself must have signed. Passing a client to the
// general SDK verifier would send every signature to the node and accept
// aliases. SDK public keys only call the node for zkLogin, per member.
export async function verifyWalletSignature(bytes: Uint8Array, signature: string, address: string, client?: ClientWithCoreApi): Promise<void> {
  const parsed = parseSerializedSignature(signature);
  if (parsed.signatureScheme === "Secp384r1" || (parsed.signatureScheme === "MultiSig" &&
      (parsed.multisig.multisigPk.pkMap.some(({ pubKey }) => "Secp384r1" in pubKey) ||
       parsed.multisig.sigs.some(member => "Secp384r1" in member)))) {
    throw new Error("Unsupported wallet signature scheme.");
  }
  if (parsed.signatureScheme !== "ZkLogin" && parsed.signatureScheme !== "MultiSig") {
    await verifyTransactionSignature(bytes, signature, { offline: true, address });
    return;
  }
  const options = client ? { client } : {};
  const key = parsed.signatureScheme === "MultiSig"
    ? new MultiSigPublicKey(parsed.multisig.multisigPk, options)
    : publicKeyFromRawBytes(parsed.signatureScheme, parsed.publicKey, { ...options, address });
  if (!key.verifyAddress(address) || !await key.verifyTransaction(bytes, signature)) {
    throw new Error("Wallet signature verification failed.");
  }
}

// The stage and saved reason of a signing attempt that ended before its
// signature was verified. Each statement is limited to what this parent knows:
// the parent's own handoff, the SDK child's typed refusal or rejection, or a
// received reply. A generic child failure or session change proves neither
// non-dispatch nor a wallet answer.
export function signingFailureOutcome(error: unknown, handedToRun: boolean, replied: boolean, unavailable: boolean): RetainedSignatureOutcome {
  if (replied) return { stage: "reply_not_submitted", reason: unavailable
    ? "Wallet operations became unavailable before submission. The returned signature will not be submitted."
    : "The returned signature could not be checked. It will not be submitted. Nothing was submitted." };
  if (error instanceof WalletUserRejectedError) return { stage: "wallet_declined", reason: "The wallet approval request was declined. Nothing was submitted." };
  // Only the SDK child's confirmation supports a not-dispatched statement.
  if (error instanceof WalletSignNotDispatchedError) return { stage: "not_dispatched", reason: `${error.message} Nothing was submitted.` };
  if (!handedToRun || error instanceof WalletCommandNotSentError) return { stage: "not_sent", reason: unavailable
    ? "Wallet operations became unavailable before the approval request was sent to the wallet. Nothing was submitted."
    : "The approval request was not sent to the wallet. Nothing was submitted." };
  return { stage: "dispatch_unconfirmed", reason: unavailable
    ? "Wallet operations became unavailable before a wallet answer was confirmed. The wallet may still show this request; a later approval will not be submitted. Nothing was submitted."
    : "No wallet answer was confirmed for this approval request. The wallet may still show it; a later approval will not be submitted. Nothing was submitted." };
}

// Why a wallet card is read, chosen once at the trusted entry. "view": the
// authenticated card read, which may continue the card's own work (its
// Connect operation's recorded cleanup, the usual checks and automatic
// observation). "local": any other projection, which settles local records only.
export type CardReadPurpose = "view" | "local";
export type WalletOperationReadPurpose = "exact_operation" | "creation";
// Why a review's request state is read, chosen once at the trusted entry and
// always required; every evaluation of the read, including the one after its
// lookup, keeps it. "status": a registered status or interaction read; it may
// start or join the current automatic lookup and start the retained-session
// check its run's ready state owes. "explicit_result": a direct result
// request; it settles local records and starts or joins one lookup of the
// attempt's digest for the caller, nothing else. A wait read follows the
// wait's own schedule (see WaitReadPurpose): "wait_regular" as "status",
// "settle_only" settles local records only. No purpose starts signing,
// submission or Connect cleanup.
export type ReviewReadPurpose = { kind: "status" } | { kind: "explicit_result"; attemptId?: string | undefined; signal?: AbortSignal | undefined } | WaitReadPurpose;
// The retained-session scope of a review read (see synchronizeWalletState).
function reviewReadScope(purpose: ReviewReadPurpose): "checks" | "local" {
  return purpose.kind === "status" || purpose.kind === "wait_regular" ? "checks" : "local";
}

export const UNRECORDED_CONNECTION_RESPONSE_MESSAGE = "A wallet connection response received by Sui MCP has not been saved yet. Check the connection status again before restarting the service or replacing local data. Nothing was restarted or replaced.";

export class WalletWorkflow {
  private stopped = false;
  private readonly owner = new AbortController();
  private started = false;
  private retainedSessionCheck: { runId: string; connectionId: string; work: Promise<void> } | undefined;
  private readonly pairings = new Map<string, WalletDisplay>();
  // `explicit` is the purpose of the in-flight read; a direct request joining
  // an automatic read upgrades it so its result is kept after a stop.
  private readonly orderChecks = new Map<string,{ checkedAt:string; receipt:string; observation:OrderCheck|null }>();
  orderCheckFor(attemptId:string) { return this.orderChecks.get(attemptId) ?? null; }
  private readonly orderReads = new Map<string,Promise<OrderCheck>>();
  private readonly observing = new Map<string, { explicit: boolean; result: Promise<void> }>();
  // Sign commands still with the SDK child. A stop, deadline or connection
  // change that closes an attempt asks the child not to dispatch it.
  private readonly signatureDispatches = new Map<string, { run: WalletRun; cancelSent: boolean }>();
  private readonly preparing = new Set<string>();
  private readonly pendingWrites = new Map<string, PendingWalletWrite>();
  // Connect responses whose exact session and cleanup duty are recorded, by
  // their original operation, until the result of their one remote removal
  // reaches the retained records. `owed`: the removal has not started; only
  // the original Connect continuation, or a normal read or get/wait of that
  // same Connect operation in the same run, starts it, and any other reader
  // keeps it unchanged. `sending`: the removal has started; the entry becomes
  // its result record in the same step that removes it here, so the operation
  // is never unrepresented between a sent removal and its stored settlement.
  private readonly connectCleanups = new Map<string, { response: UnacceptedConnectionResponse; phase: "owed" | "sending" }>();
  // The run whose ready state still owes its one retained-session check (see
  // inspectRetainedSession). Set by every ready state this parent publishes;
  // the SDK child's own ready event starts the check at once, a replayed ready
  // state leaves it to the next read whose purpose allows it. It ends only when
  // that check was handed to the run or joined, when there was nothing to
  // check, or when the run or the data generation ended; a failure before the
  // handoff keeps it.
  private retainedCheckOwed: string | undefined;
  // Child exit ends child I/O, not verification or submit work already running
  // in this parent. The owning signature continuation alone ends that work.
  private readonly parentSignatureWork = new Set<string>();
  private eventListener: ((event: WalletRuntimeEvent) => void) | undefined;
  private settingsRecovery: SettingsRecovery | undefined;
  constructor(private readonly options: {
    records: SqliteWalletWorkflowStore;
    sessions: SessionStore; ownerId: string;
    runtime: WalletRuntime;
    computation: ReviewComputationDeps;
    confirmOrder?(terms: PredictOrderTerms, signal: AbortSignal): Promise<boolean>;
    observeOrder?(order: OrderResult, digest: string, signal: AbortSignal): Promise<{ evidence: OrderEvidence; check: OrderCheck }>;
    checkPredictWrapper?(account: string, signal: AbortSignal): Promise<"absent" | "existing" | "unavailable">;
    readPostFundingBalance?(account: string, signal: AbortSignal): Promise<NonNullable<import("../action/suiChainReceiptEvidence.js").SuiChainReceiptObservation["postFundingBalance"]> | undefined>;
    verifyReceipt(input: VerifySuiChainReceiptInput): Promise<SuiChainReceiptVerificationResult>;
    submitTransaction(bytes: Uint8Array, signature: string): Promise<unknown>;
    assertCurrent(): void;
    // Binds later work to the current data generation; the bound call refuses
    // stale access after a data replacement. Runtime events and lookup-end
    // decisions both use it.
    bindExternalEvent<T>(work: (event: T) => void): (event: T) => void;
    // Facts of the current invocation (one tool call, card request or event)
    // that follow it across awaits. A reader that repaired an attempt's
    // pending lookup record notes it here, so neither it nor a nested reader
    // of the same invocation starts or joins a lookup for that attempt. Outside
    // an invocation (undefined) no automatic lookup starts at all.
    invocationMarks: () => Set<string> | undefined;
    signatureClient?: ClientWithCoreApi;
    logger: { error(message: string, meta?: Record<string, unknown>): void };
    now?: (() => Date) | undefined;
  }) {}

  private now(): Date { return this.options.now?.() ?? new Date(); }
  private assertCurrent(): void {
    if (this.stopped) throw new Error("Wallet workflow owner stopped.");
    this.options.assertCurrent();
  }
  walletAvailability(): WalletAvailability {
    this.assertCurrent();
    return this.options.runtime.availability();
  }
  private assertWalletAvailable(run?: WalletRun): void {
    this.assertCurrent();
    run?.assertCurrent();
    const availability = this.walletAvailability();
    if (availability.status !== "available") throw new WalletUnavailableError(availability);
  }
  private report(stage: string): void { try { this.options.logger.error("Wallet operation failed", { stage }); } catch { /* SQLite owns outcomes. */ } }
  async start(): Promise<void> {
    this.assertCurrent();
    if (this.started) throw new WorkflowConflict("The wallet service has already started.");
    this.started = true;
    this.options.records.setWalletRunId(this.options.runtime.runId);
    this.options.records.recover(this.now());
    this.bindEvents();
    this.options.runtime.start((event) => this.eventListener?.(event));
  }
  private bindEvents(): void {
    this.eventListener = this.options.bindExternalEvent<WalletRuntimeEvent>((event) => this.runtimeEvent(event));
  }
  private runtimeEvent(event: WalletRuntimeEvent): void {
    this.assertCurrent();
    if (event.runId !== this.options.runtime.runId) return;
    const runtime = this.options.runtime;
    if (event.type === "lost" || event.type === "exit") this.clearPredictViews();
    if (event.type === "snapshot") {
      // A new run's ready state ends earlier runs' pending flags, except for the
      // Connect operations this parent still holds: their removal result must
      // still be saved under the operation that sent it.
      this.options.records.applyWalletObservation(event.snapshot, event.previous, event.ready,
        () => this.settingsRecovery?.runtimeEvent(event), event.ready ? this.heldConnectionOperations() : []);
      // A wallet change may have stopped an attempt whose sign command is in flight.
      this.cancelStaleSignatureDispatches();
      if (event.ready) { runtime.publishReady(event.runId); this.settingsRecovery?.readyPublished(event.runId);
        // Every published ready state owes its run one retained-session check.
        // The SDK child's own ready event starts it at once; a replay, saved by
        // a reader, leaves it to that reader's purpose (synchronizeWalletState).
        this.retainedCheckOwed = event.runId;
        if (!event.replay) this.startOwedRetainedCheck(); }
    } else if (event.type === "stage") {

    } else if (event.type === "lost") {
      // Each consumer keeps its own copy of the loss before any storage work,
      // and none of their failures skips another: Settings retains a restart's
      // startup result for its reserved run, the run's approvals retain the loss.
      try { this.settingsRecovery?.runtimeEvent(event); } catch { this.report("settings_runtime_event"); }
      this.pairings.clear();
      this.endRunScope(event.runId);
      this.retainWrite({ kind: "runtime_failure", runId: event.runId, observedAt: this.now().toISOString() });
    } else if (event.type === "exit") {
      this.endRunScope(event.runId);
      // Connect work this parent still holds for the run (see
      // heldConnectionOperations) keeps its pending flag until it is saved.
      this.retainWrite({ kind: "runtime_exit", runId: event.runId, observedAt: this.now().toISOString(),
        parentProcessing: [...this.parentSignatureWork] });
    }
  }
  // The Connect operations whose received answer this parent still holds, by
  // their current form: an answer whose exact session is not recorded yet, a
  // recorded removal that has not started, a removal in flight, or the known or
  // unconfirmed result of a removal that is not saved yet. Each operation keeps
  // its pending flag through child exit and a later run's ready state, and data
  // replacement waits for it. Derived again at every use, so an obligation that
  // changed form meanwhile (for example while an exit record is retried) is
  // still found. `runId` limits it to the run that received the answer.
  private heldConnectionOperations(runId?: string): string[] {
    const held = new Set<string>();
    for (const write of this.pendingWrites.values()) {
      if ((write.kind === "connection_cleanup" || write.kind === "connection" && write.cleanup) &&
          (runId === undefined || write.runId === runId)) held.add(write.operationId);
    }
    for (const { response } of this.connectCleanups.values()) {
      if (runId === undefined || response.runId === runId) held.add(response.operationId);
    }
    return [...held];
  }
  // True while a received Connect answer or its removal is not settled in
  // storage. Profile data replacement (reset or restore) waits for it.
  hasHeldConnectionWork(): boolean { return this.heldConnectionOperations().length > 0; }
  // The end (loss or exit) of one run: its owed retained-session check and its
  // owed cleanups end with it.
  private endRunScope(runId: string): void {
    if (this.retainedCheckOwed === runId) this.retainedCheckOwed = undefined;
    this.endOwedCleanups(runId);
  }
  // A run that ended can no longer remove a session. Each recorded cleanup it
  // still owed becomes a local record: the exact topic stays retained as
  // unconfirmed removal for an explicit Disconnect, without another removal.
  // A removal already sending settles under its own operation.
  private endOwedCleanups(runId: string): void {
    for (const [operationId, { response, phase }] of this.connectCleanups) {
      if (phase !== "owed" || response.runId !== runId) continue;
      this.connectCleanups.delete(operationId);
      this.completeCallback({ kind: "connection", id: response.id, cardId: response.cardId, operationId: response.operationId,
        runId: response.runId, action: "connect", cleanup: { topic: response.session.topic, absent: false } });
    }
  }
  attachSettingsRecovery(recovery: SettingsRecovery): void {
    if (this.settingsRecovery) throw new Error("Settings recovery is already attached.");
    this.settingsRecovery = recovery;
  }
  // Settings restart preparation, confirmation and reads. Owed local records
  // are saved first; no SDK check or removal starts here (a check a repaired
  // ready state owes stays with the next read that may start one). A received
  // Connect response that still cannot be recorded would be lost by the run
  // change, so the restart is refused with that reason; the save can be retried.
  // The recovery facts themselves are sampled by the caller's own decision
  // (currentRecoveryFacts), once per decision.
  recoveryContext(): void {
    try { this.synchronizeWalletState(undefined, "local"); }
    catch (error) {
      if (this.hasUnrecordedConnectionResponse()) throw new WorkflowConflict(UNRECORDED_CONNECTION_RESPONSE_MESSAGE, [], "connection_response_unsaved");
      throw error;
    }
    const blocker = this.restartBlocker();
    if (blocker) throw new WorkflowConflict(blocker, [], "connection_response_unsaved");
  }
  // The one restart (SDK replacement) decision over the obligations this
  // parent holds. Side-effect free. Only an answer whose exact session is not
  // recorded yet prevents it: a new run could not record that answer. A
  // recorded removal that has not started is ended as an unconfirmed local
  // record by the run's exit (never sent again), and a removal in flight or
  // its unsaved result stays writable under its own operation after the
  // transfer. Profile replacement instead waits for all of them
  // (hasHeldConnectionWork).
  restartBlocker(): string | undefined {
    return this.hasUnrecordedConnectionResponse() ? UNRECORDED_CONNECTION_RESPONSE_MESSAGE : undefined;
  }
  currentRecoveryFacts(): { availability: WalletAvailability; impact: WalletRecoveryImpact } {
    return { availability: this.walletAvailability(), impact: this.options.records.recoveryImpact(this.options.runtime.runId) };
  }
  // A restart admission that storage refused leaves the current run locally
  // unavailable. The block fences the run (its later child events are dropped
  // and it emits no loss of its own); the loss is then delivered once through
  // the same bound path as the child's own loss, so every run-scoped consumer
  // receives it. A run that was already unavailable has had its loss
  // delivered. The child process itself is left to the next committed restart.
  blockSettingsAdmissionFailure(): void {
    this.assertCurrent();
    const runId = this.options.runtime.runId, status = this.options.runtime.availability().status;
    this.options.runtime.block("wallet_state_unavailable");
    if (status === "unavailable" || status === "recovering") return;
    const deliver = this.eventListener ?? ((event: WalletRuntimeEvent) => this.runtimeEvent(event));
    deliver({ type: "lost", runId, reason: "wallet_state_unavailable" });
  }
  fenceForSettings(runId: string): void {
    this.clearPredictViews();
    this.assertCurrent();
    // The admitted restart has already stopped this run's requests. Ask the
    // child not to dispatch before the fence makes the run unreachable.
    this.cancelStaleSignatureDispatches();
    this.options.runtime.fence(runId);
  }
  replaceForSettings(runId: string, reserve: (nextRunId: string) => void): Promise<void> {
    this.assertCurrent();
    return this.options.runtime.replace(runId, (nextRunId) => {
      // Re-evaluated after the old run's termination and its exit, right
      // before ownership moves: owed local records are saved first, and an
      // answer that is still unrecorded refuses the transfer (the new run
      // could never record it). Other unsaved records stay retained and
      // writable; a failed housekeeping write does not block the recovery.
      this.settleLocalWork();
      const blocker = this.restartBlocker();
      if (blocker) throw new WorkflowConflict(blocker, [], "connection_response_unsaved");
      reserve(nextRunId);
      this.options.records.setWalletRunId(nextRunId);
    });
  }
  dataReplaced(): void {
    this.clearPredictViews();
    this.orderChecks.clear();
    this.pairings.clear(); this.pendingWrites.clear(); this.connectCleanups.clear(); this.retainedCheckOwed = undefined; this.options.records.dataReplaced();
    const status = this.options.runtime.availability().status;
    if (status === "initializing" || status === "recovering") this.options.runtime.dataReplaced();
    this.bindEvents();
  }
  private observed(topic: string): WalletSessionObservation | undefined {
    return this.options.runtime.snapshot()?.sessions.find((item) => item.topic === topic);
  }
  private observation() {
    const snapshot = this.options.runtime.snapshot();
    return snapshot && { runId: snapshot.runId, sequence: snapshot.sequence, observedAt: snapshot.observedAt };
  }
  private completeCallback(completion: CompletedCallback): void {
    this.retainWrite(completion);
  }
  // The callback's own first persistence of its outcome. It is not a repair:
  // it marks nothing for the invocation, and what it could not commit stays
  // retained for a later reader.
  private retainWrite(completion: PendingWalletWrite): void {
    // An old data generation cannot add repair work to the replacement data.
    try { this.assertCurrent(); } catch { return; }
    const key = completion.kind === "runtime_failure" || completion.kind === "runtime_exit" ? `${completion.kind}:${completion.runId}` :
      completion.kind === "request" ? `request:${completion.id}:${completion.field}` : `${completion.kind}:${completion.operationId}:${completion.runId}`;
    if (!this.pendingWrites.has(key)) this.pendingWrites.set(key, completion);
    try { this.settlePendingWrite(key, this.pendingWrites.get(key)!, "callback"); } catch { this.report("callback_record"); }
  }
  // Settles one retained local record; it never starts wallet, chain or
  // network work. Recording a received Connect response (its exact session
  // and cleanup duty) is local bookkeeping that any reader may finish; it
  // grants no connection or account use, and the one remote removal it leads
  // to is started only by that operation's own continuation (startOwedCleanup).
  // `origin` is the callback's first persistence or a later repair: a repair
  // reports each lookup record it commits to the current invocation at that
  // commit, so a later failure in the same settlement cannot hide it. The
  // entry leaves only after its last part committed or was proved settled.
  private settlePendingWrite(key: string, completion: PendingWalletWrite, origin: "callback" | "repair"): void {
    if (completion.kind === "connection_cleanup") {
      // A response from an earlier run is never adopted by a later run.
      if (completion.runId !== this.options.runtime.runId) { this.pendingWrites.delete(key); return; }
      const captured = this.options.records.captureConnectionSession(completion, completion.session);
      if (captured === "captured" && this.options.records.prepareConnectionCleanup(completion, completion.session, this.now())) {
        this.pendingWrites.delete(key);
        if (this.walletAvailability().status === "available") {
          // The operation keeps its pending flag until that removal settles,
          // so data replacement stays blocked while it is owed.
          if (!this.connectCleanups.has(completion.operationId)) this.connectCleanups.set(completion.operationId, { response: completion, phase: "owed" });
        } else {
          // The response was already received, so its callback I/O has ended.
          // Keep the exact topic for recovery without using a fenced SDK run.
          this.completeCallback({ kind: "connection", id: completion.id, cardId: completion.cardId,
            operationId: completion.operationId, runId: completion.runId, action: "connect",
            cleanup: { topic: completion.session.topic, absent: false } });
        }
      } else {
        this.pendingWrites.delete(key);
        this.completeCallback({ kind: "connection", id: completion.id, cardId: completion.cardId,
          operationId: completion.operationId, runId: completion.runId, action: "connect" });
      }
      return;
    }
    if (completion.kind === "request") {
      // A signing outcome whose write failed is saved before the callback's
      // pending flag clears, so the release never forgets it.
      if (completion.field === "sdk_pending") this.options.records.recordSignatureOutcome(completion.id);
      const lookup = completion.field === "lookup_pending";
      if (completion.lookupError && !completion.failureRecorded) {
        const recorded = this.options.records.recordLookupFailure(completion.id, completion.lookupError, !!completion.executionWriteFailed,
          completion.lookupFailedAt ?? this.now());
        // Committed (or no longer applicable): never written again.
        completion.failureRecorded = true;
        if (recorded && lookup && origin === "repair") this.markLookupRepaired(completion.id);
      }
      // The conditional release of this owner's held reservation. A release
      // already made (no change) proves the record settled but repairs nothing.
      const released = this.options.records.settle(completion.id, completion.field, false);
      if (released && lookup && origin === "repair") this.markLookupRepaired(completion.id);
    }
    // A Connect outcome leaves only when its local record committed, was
    // already committed, or is positively superseded; a held result stays
    // retained under its own operation for a later reader.
    else if (completion.kind === "connection") { if (this.options.records.settleConnection(completion.id, completion) === "held") return; }
    else if (completion.kind === "runtime_exit") this.options.records.recordRunExit(completion.runId, completion.parentProcessing,
      this.heldConnectionOperations(completion.runId));
    else this.options.records.recordWalletFailure(completion);
    this.pendingWrites.delete(key);
  }
  // Starts, at most once, the remote removal recorded for this exact Connect
  // operation while its own run is current and available. Only that
  // operation's own continuation calls it: the original Connect callback, or
  // a normal read or exact get/wait of the same Connect card. The entry leaves
  // before the removal starts, so a lost reply is resolved by observation of
  // the same topic and is never sent again. A run that is no longer available
  // keeps the topic as a local record instead (see endOwedCleanups).
  private startOwedCleanup(operationId: string): void {
    const cleanup = this.connectCleanups.get(operationId);
    if (cleanup?.phase !== "owed") return;
    const { response } = cleanup;
    if (response.runId !== this.options.runtime.runId || this.walletAvailability().status !== "available") {
      this.endOwedCleanups(response.runId); return;
    }
    const run = this.options.runtime.bind();
    cleanup.phase = "sending";
    void this.cleanupConnection(response, run).catch(() => this.report("connection_cleanup"));
  }
  // One wallet card's own operation: its retained records are settled, and for
  // the card's exact Connect operation a received response is recorded and its
  // owed removal may start. Other operations' records are settled by
  // `synchronizeWalletState`, locally only.
  private continueCardOperation(record: CardRecord): void {
    const operationId = record.operationId;
    if (!operationId) return;
    const exactConnect = record.scope === "connect" && record.ownerId === this.options.ownerId;
    for (const [key, write] of this.pendingWrites) if ((write.kind === "connection" || write.kind === "connection_cleanup") && write.operationId === operationId) {
      try { this.settlePendingWrite(key, write, "repair"); } catch { this.report("callback_record"); }
    }
    const owed = this.connectCleanups.get(operationId);
    if (exactConnect && owed?.phase === "owed" && owed.response.cardId === record.state.cardId) this.startOwedCleanup(operationId);
  }
  continueClosedConnection(record: CardRecord): void {
    this.assertCurrent();
    if (record.state.kind === "connect" && record.state.state === "closed") this.continueCardOperation(record);
  }
  // Whether an input sent to a closed wallet card is the exact replay of the
  // stop that closed it (see SqliteWalletWorkflowStore.stopReplay).
  isStopReplay(record: CardRecord, input: unknown, revision: number): boolean {
    this.assertCurrent();
    return this.options.records.stopReplay(record, input, revision);
  }
  // True while this owner holds a received Connect response whose exact
  // session is not recorded yet. A run change, reset or restore would lose it.
  hasUnrecordedConnectionResponse(): boolean {
    this.assertCurrent();
    return [...this.pendingWrites.values()].some((write) => write.kind === "connection_cleanup");
  }
  // Saves retained local records and repairs a ready state whose save failed.
  // `purpose`, decided by the caller's trusted entry, is "checks" only for a
  // read that may start the retained-session check owed by the current run's
  // ready state (a regular status, interaction, account or wait read, or a
  // normal card read). "local" (status-only, saved, response, cancellation,
  // conflict, wait-end, Settings and direct result reads) starts no SDK work:
  // the owed check stays with its run for a later read. A lookup record this
  // repair commits ends the invocation's regular lookups of that attempt (see
  // settlePendingWrite and observe).
  private synchronizeWalletState(target: ReviewReadTarget | undefined, purpose: "checks" | "local"): void {
    this.assertCurrent();
    const walletDependent = !target || target.walletDependent;
    let failure: unknown;
    for (const [key, completion] of this.pendingWrites) {
      if (!walletDependent && (completion.kind !== "request" || completion.id !== target?.attemptId)) continue;
      try {
        this.settlePendingWrite(key, completion, "repair");
      } catch (error) {
        // Every reader may defer the settlement of a finished lookup: the
        // release of a saved outcome, and also the record of a failure that
        // could not be saved. A lookup runs only for a submitted or
        // unknown-outcome attempt, whose signing authority is already closed,
        // so neither record changes wallet authority. The kept callback and reservation
        // still block another lookup, a same-account request and data
        // replacement, and reads report the unsaved settlement
        // (`settlement_pending`). Revocation and business writes still have
        // to commit.
        if (completion.kind === "request" && completion.field === "lookup_pending") continue;
        // An observed signing outcome that still cannot be saved stays with
        // its kept callback: the held sdk_pending flag blocks a new request
        // and data replacement, and reads report the unsaved settlement.
        if (completion.kind === "request" && completion.field === "sdk_pending" &&
            this.options.records.approvalEnd(completion.id) !== undefined) continue;
        // The unsaved result of a sent or owed removal grants nothing: the
        // record is not accepted for account use, and the operation's held
        // pending flag keeps its connection slot (Connect and Disconnect) and
        // data replacement blocked. Other reads and a restart stay available.
        if (completion.kind === "connection" && completion.cleanup) continue;
        failure = error;
      }
    }
    // A completed callback's pending flag is housekeeping, not authority to
    // read recorded facts. Retain failed repairs for the next applicable read.
    if (failure && walletDependent) throw failure;
    if (walletDependent) this.settingsRecovery?.synchronize();
    if (walletDependent) {
      this.options.runtime.synchronize();
      if (purpose === "checks") this.startOwedRetainedCheck();
    }
  }
  private markLookupRepaired(attemptId: string): void { this.options.invocationMarks()?.add(`lookup_repaired:${attemptId}`); }
  // True only when this invocation actually repaired the attempt's lookup record.
  private lookupRepairedHere(attemptId: string): boolean {
    return this.options.invocationMarks()?.has(`lookup_repaired:${attemptId}`) === true;
  }
  // Whether a regular or automatic read of this invocation may start or join
  // a lookup of the attempt. Without an invocation to hold a repair, none may:
  // the guard is never lost silently.
  private automaticLookupAllowed(attemptId: string): boolean {
    const marks = this.options.invocationMarks();
    return !!marks && !marks.has(`lookup_repaired:${attemptId}`);
  }
  // Settings preparation, re-read and data replacement first save local
  // records that are owed: observed signing outcomes, lookup failures and
  // releases, run ends, revocations and received Connect responses (their
  // exact session and cleanup duty). It starts no wallet, chain or network
  // work: a remote removal those responses still need stays owed to their own
  // Connect operation and keeps replacement blocked. Each record commits by
  // itself, outside the replacement transaction; a failure stays retained and
  // the replacement guard still sees the unfinished record.
  settleLocalWork(): void {
    this.assertCurrent();
    for (const [key, completion] of this.pendingWrites) {
      try { this.settlePendingWrite(key, completion, "repair"); } catch { this.report("callback_record"); }
    }
  }
  terminalCard(record: CardRecord): CardRecord {
    return { ...record, state: { ...record.state, data: this.options.records.cardResult(record, this.now()) } };
  }
  expireCard(record: CardRecord): CardRecord { return this.options.records.expireCard(record, this.now()); }
  async prepare(kind: "connect" | "disconnect" | "review", input: Record<string, unknown>): Promise<CardPreparation> {
    this.assertCurrent();
    if (kind === "connect" || kind === "disconnect") return { status: "ready" };
    if (typeof input.reviewSessionId !== "string") throw new WorkflowConflict("The requested review was not specified.");
    const session = await this.options.sessions.getReviewSession(input.reviewSessionId, () => this.now()); this.assertCurrent();
    if (!session) throw new WorkflowConflict("The review session is unavailable.");
    if (input.mode === "manage") {
      if (typeof input.attemptId !== "string") throw new WorkflowConflict("The transaction request to check was not specified.");
      const request = this.options.records.request(input.attemptId);
      if (!request || request.reviewSessionId !== session.id) throw new WorkflowConflict("This transaction request does not belong to the specified review.");
    } else if (!session.plans[0]?.reviewModel) {
      const target = fixedReviewTarget(session, input);
      const connection = target && this.options.records.connection(target.connectionId);
      if (!target || !connection || fixedChainAccount(connection.connection, SUI_MAINNET_WALLET_CHAIN) !== target.account ||
          !session.walletConnectionId && !connection.current) {
        throw new WorkflowConflict("A review requires its fixed wallet connection and account. Start a new review from the current connection.");
      }
    }
    return session.plans[0]?.reviewModel || input.mode === "manage" && ["completed", "stopped", "request_failed"].includes(this.options.records.request(String(input.attemptId))?.requestStatus ?? "") ? { status: "completed" } : { status: "ready" };
  }
  async connectionCardInput(kind: "connect" | "disconnect", input: Record<string, unknown>): Promise<Record<string, unknown>> {
    walletConnectionCardInputSchema.parse(input);
    await this.inspectRetainedSession();
    const facts = this.reconcileConnectionFacts();
    if (kind === "disconnect") {
      this.assertWalletAvailable();
      const decision = walletActionDecision(facts, "disconnect");
      if (!decision.allowed) throw new WorkflowConflict(decision.nextStep.message!, [], decision.nextStep.reason);
      return { connectionId: facts.connection!.connectionId, operationId: randomUUID() };
    }
    return { requestedChains: facts.requestedChains, connectionId: facts.connection?.connectionId ?? null, operationId: randomUUID() };
  }
  // The exact get/wait read of one wallet card ("exact_operation"): for its own
  // Connect operation (also after the card closed) it may finish that
  // operation's owed cleanup. The creation response of a new card
  // ("creation") only projects it.
  readOperation(record: CardRecord, purpose: WalletOperationReadPurpose) {
    const id = record.operationId;
    if (id) {
      this.assertCurrent();
      if (purpose === "exact_operation") this.continueCardOperation(record);
      this.recoverDisconnects(id); this.options.records.expireConnections(this.now(), id);
    }
    const walletAvailability = this.walletAvailability();
    const result = this.options.records.operationRead(record, { walletAvailability, walletObservation: this.observation() });
    this.cancelStaleSignatureDispatches();
    return { ...result, ...(result.record.state.state !== "closed" && result.evaluated ? { data: projectConnectionView(result.evaluated) } : {}), walletAvailability };
  }
  closedReceiptDisplay(record: CardRecord) {
    const data = record.state.data as { request?: TransactionRequest } | undefined;
    const request = data?.request;
    if (!request?.execution) return undefined;
    const receiptDisplay = this.options.records.executionDetails(request.attemptId)?.receiptDisplay;
    return receiptDisplay ? { receiptDisplay, displayAttemptId: request.attemptId } : undefined;
  }
  closeConnectionCardsWithChangedNetworks(chains: readonly WalletChainId[]): void {
    this.assertCurrent(); this.options.records.closeConnectionCardsWithChangedNetworks(chains);
  }
  bindFirstReviewTarget(target: { account: string; connectionId: string }): () => void {
    const run = this.options.runtime.bind(), connection = this.options.records.currentConnection();
    const revision = connection?.connection.grantRevisions[SUI_MAINNET_WALLET_CHAIN];
    return () => {
      this.assertCurrent();
      this.assertWalletAvailable(run);
      const current = this.options.records.currentConnection();
      if (!current || revision === undefined || current.connection.connectionId !== target.connectionId ||
          current.connection.grantRevisions[SUI_MAINNET_WALLET_CHAIN] !== revision ||
          !this.options.records.isUsableConnection(target.connectionId, this.now(), SUI_MAINNET_WALLET_CHAIN, target.account)) {
        throw new WorkflowConflict("The selected wallet changed before the Review card was created.");
      }
    };
  }
  resolveReviewTarget(requireSavedReadAddress = false): { status: "available"; connectionId: string; account: string } |
    { status: "unavailable"; reason: "wallet_unavailable"; walletAvailability: Exclude<WalletAvailability, { status: "available" }> } |
    { status: "unavailable"; reason: "connection_required" | "connection_state_unconfirmed" | "read_address_required" } {
    const context = this.reconcileConnectionContext(), record = this.options.records.currentConnection();
    if (context.walletAvailability.status !== "available") return { status: "unavailable", reason: "wallet_unavailable", walletAvailability: context.walletAvailability };
    if (context.connectionReconciliationRequired) return { status: "unavailable", reason: "connection_state_unconfirmed" };
    const account = record && fixedChainAccount(record.connection, SUI_MAINNET_WALLET_CHAIN);
    if (!account || !record || !this.options.records.isUsableConnection(record.connection.connectionId, this.now(), SUI_MAINNET_WALLET_CHAIN, account)) {
      return { status: "unavailable", reason: "connection_required" };
    }
    const connectionId = record.connection.connectionId;
    if (requireSavedReadAddress) {
      const read = connectedAssetReadTarget(context);
      if (read?.account !== account || read.connectionId !== connectionId) return { status: "unavailable", reason: "read_address_required" };
    }
    return { status: "available", connectionId, account };
  }
  private reconcileConnectionFacts() {
    this.assertCurrent(); this.synchronizeWalletState(undefined, "checks"); this.recoverDisconnects();
    const facts = this.options.records.reconcileAndEvaluate({ purpose: "current_wallet", walletAvailability: this.walletAvailability(), walletObservation: this.observation() });
    this.cancelStaleSignatureDispatches();
    return facts;
  }
  reconcileConnectionContext(): ConnectionContext {
    const state = this.reconcileConnectionFacts();
    return { connection: state.connection, pendingOperation: state.pendingOperation, requestedChains: state.requestedChains, walletAvailability: state.walletAvailability,
      walletObservation: state.walletObservation, canDisconnect: state.canDisconnect,
      connectionReconciliationRequired: state.connectionReconciliationRequired, assetReadAccount: state.assetReadAccount ?? { status: "address_required" } };
  }
  clearPredictViews() { this.options.records.viewing.clear(); }
  preparePredictView(id:string, account:string, deadline:string) {
    const record = this.options.records.currentConnection(), c = record?.connection;
    if (!record?.topic || !record.runId || !c) return;
    const expiresAt = new Date(Math.min(Date.parse(deadline),Date.parse(c.expiresAt))).toISOString();
    this.options.records.viewing.begin(id,{ account, expiresAt, connectionId:c.connectionId, topic:record.topic,
      ownerId:this.options.ownerId, runId:record.runId, epoch:record.dataEpoch, lifecycle:c.lifecycleRevision,
      revision:c.grantRevisions[SUI_MAINNET_WALLET_CHAIN] });
    if (this.predictView(id)) return { account, expiresAt };
  }
  predictView(id:string) {
    const { records, runtime, ownerId } = this.options;
    records.viewing.observe(runtime.snapshot(),this.now());
    const v = records.viewing.get(id);
    if (!v) return;
    const context = this.currentConnectionContext(), target = connectedAssetReadTarget(context), current = records.currentConnection();
    if (!this.stopped && context.walletAvailability.status === "available" && !context.connectionReconciliationRequired &&
        current?.topic === v.topic && current.runId === runtime.runId && current.runId === v.runId &&
        current.ownerId === ownerId && ownerId === v.ownerId && current.dataEpoch === v.epoch &&
        current.connection.lifecycleRevision === v.lifecycle && current.connection.grantRevisions[SUI_MAINNET_WALLET_CHAIN] === v.revision &&
        target?.account === v.account && target.connectionId === v.connectionId &&
        records.isUsableConnection(v.connectionId,this.now(),SUI_MAINNET_WALLET_CHAIN,v.account)) return v;
    this.clearPredictViews();
  }
  predictViewer(proof:string) {
    const id = this.options.records.viewing.find(proof);
    const v = id && this.predictView(id);
    return v ? { account:v.account, expiresAt:v.expiresAt } : undefined;
  }
  currentConnectionContext(): ConnectionContext {
    this.assertCurrent();
    const facts = this.options.records.readConnectionFacts(this.now()), availability = this.walletAvailability();
    const { selection: _selection, ...eligibility } = workflowConnectionEligibility({ ...facts, walletAvailability: availability });
    return { connection: eligibility.connection, pendingOperation: facts.pendingOperation, walletAvailability: availability, walletObservation: facts.walletObservation,
      requestedChains: facts.requestedChains, canDisconnect: eligibility.canDisconnect,
      connectionReconciliationRequired: eligibility.connectionReconciliationRequired, assetReadAccount: eligibility.assetReadAccount ?? { status: "address_required" } };
  }
  // Starts the retained-session check its run's ready state still owes, while
  // that run is current. A run that is no longer current has lost that scope.
  private startOwedRetainedCheck(): void {
    const owed = this.retainedCheckOwed;
    if (owed === undefined) return;
    if (owed !== this.options.runtime.runId) { this.retainedCheckOwed = undefined; return; }
    void this.inspectRetainedSession().catch(() => this.report("retained_session_check"));
  }
  // One exact check of the current connection's recorded session on the current
  // run when that run's snapshot does not show it. Everything up to the
  // handoff runs synchronously; the decision it reaches for the current run (no
  // recorded session, a session already observed, the check handed to the run,
  // or joined to the same check already running) settles that run's owed
  // check. A failure before that point (an unreadable connection or an
  // unavailable run) settles nothing, so the owed check stays for a later read.
  private async inspectRetainedSession(): Promise<void> {
    const record = this.options.records.currentConnection();
    if (this.walletAvailability().status !== "available") return;
    const runId = this.options.runtime.runId;
    if (!record?.topic || this.observed(record.topic)) { this.retainedCheckSettled(runId); return; }
    const run = this.options.runtime.bind(), connectionId = record.connection.connectionId;
    if (this.retainedSessionCheck?.runId === run.runId && this.retainedSessionCheck.connectionId === connectionId) {
      this.retainedCheckSettled(run.runId);
      return this.retainedSessionCheck.work;
    }
    const check = { runId: run.runId, connectionId, work: Promise.resolve() };
    this.retainedSessionCheck = check;
    check.work = (async () => {
      try { await run.checkSession(record.topic!, connectionId); this.assertWalletAvailable(run); }
      catch { this.report("retained_session_check"); }
      finally { if (this.retainedSessionCheck === check) this.retainedSessionCheck = undefined; }
    })();
    // The check was handed to the run above; it is never sent again for this ready state.
    this.retainedCheckSettled(run.runId);
    return check.work;
  }
  private retainedCheckSettled(runId: string): void {
    if (this.retainedCheckOwed === runId) this.retainedCheckOwed = undefined;
  }

  private recoverDisconnects(operationId?: string): void {
    const operation = operationId ? this.options.records.operation(operationId) : undefined;
    if (operationId && (!operation || operation.action !== "disconnect" || operation.status !== "running")) return;
    const target = operation?.connectionId ? this.options.records.connection(operation.connectionId) : undefined;
    const available = this.walletAvailability().status === "available";
    for (const record of operationId ? target ? [target] : [] : [this.options.records.currentConnection()].filter((item): item is NonNullable<typeof item> => !!item)) {
      if (record.ownerId !== this.options.ownerId || record.sdkPending || !record.disconnectPending) continue;
      const pending = operation ?? this.options.records.pendingDisconnect(record.connection.connectionId);
      if (!pending) continue;
      // Disabled transports also return undefined; that is not session absence.
      const absent = available && !!record.topic && this.observed(record.topic)?.status === "absent";
      this.options.records.recoverDisconnect(pending.operationId, record.connection.connectionId, record.connection.revision, absent);
    }
  }
  // `purpose`: "view" is the authenticated Review card read (it counts as the
  // review being opened); "checks" is a regular status or wait read; "local"
  // settles local records only (responses, status-only, saved, wait-end and
  // direct result reads).
  private async evaluateReview(id: string, purpose: CardReadPurpose | "checks", expectedCard?: CardRecord, expectedAttempt?: string): Promise<EvaluatedWorkflowState> {
    this.assertCurrent();
    // A read bound to one attempt names it; a newer attempt never replaces it.
    const readTarget = this.options.records.reviewReadTarget(id, expectedCard, expectedAttempt);
    this.synchronizeWalletState(readTarget, purpose === "local" ? "local" : "checks");
    const uiObservation = purpose === "view";
    const preparation = this.options.sessions.readReviewSession(id)?.preparationId;
    if (preparation && !this.preparing.has(preparation)) this.options.records.failPreparation(id, preparation, this.now());
    const candidate = await this.options.sessions.inspectReview(id, this.now());
    this.assertCurrent();
    if (!candidate) throw new SessionStoreError("session_not_found", "The saved review is unavailable.");
    const evaluated = this.options.records.reconcileAndEvaluate({ purpose: "review", reviewSessionId: id, candidate, expectedCard, readTarget, fixedAttemptId: expectedAttempt,
      walletAvailability: this.walletAvailability(), walletObservation: this.observation(), uiObservation,
      lookupWork: (attemptId) => this.lookupWork(attemptId) });
    // Evaluation applies deadlines and connection changes; a closed attempt's
    // sign command still with the SDK child is asked not to dispatch.
    this.cancelStaleSignatureDispatches();
    this.options.sessions.recordEvaluationEvents(evaluated.events);
    // The typed settlement decides; its message is display text only.
    const settlement = evaluated.lookupSettlement;
    // An unsaved settlement first, then the latest lookup's saved failure.
    const request = evaluated.request;
    const lookupIssue = request?.execution ? undefined : "message" in settlement ? settlement.message
      : request?.lookupFailure ? lookupFailureMessages[request.lookupFailure.reason] : undefined;
    return { ...evaluated, lookupIssue };
  }
  // In-process facts for one attempt. They never clear or grant a reservation.
  private lookupWork(attemptId: string): LookupWork {
    const repair = this.pendingWrites.get(`request:${attemptId}:lookup_pending`), flight = this.observing.get(attemptId);
    // One owner decision, also covering an observation whose attempts could not be read yet.
    const approvalEnd = this.options.records.approvalEnd(attemptId);
    return { running: !!flight, explicit: !!flight?.explicit, ...(approvalEnd ? { approvalEnd } : {}),
      ...(repair?.kind === "request" ? { repair: { failureUnrecorded: !!repair.lookupError && !repair.failureRecorded,
        message: repair.lookupError && lookupFailureMessages[repair.lookupError] } } : {}) };
  }
  // Current work facts for one attempt, for readers of stored history. The
  // same projection classifies status, wait, card and activity progress.
  requestWork(attemptId: string): RequestWorkFacts & { lookupIssue?: string | undefined } {
    this.assertCurrent();
    const authority = this.options.records.authority(attemptId), work = this.lookupWork(attemptId);
    const settlement = lookupSettlement(authority,this.options.ownerId,work);
    return { ...attemptWorkFacts(authority,this.options.ownerId,work), lookupIssue:lookupSettlementNextStep(settlement)?.message };
  }
  // Conversation routing is scoped to this live backend, wallet run and connection.
  // Only Settings can commit the binding. It conveys no signing permission.
  strategyBinding(thread:unknown, connectionId:string) {
    const run = this.options.runtime.runId;
    if (!run || typeof thread !== "string" || !thread.trim()) return;
    return { walletRunId: run, connectionId, key: createHash("sha256").update(JSON.stringify([this.options.ownerId,thread])).digest("hex") };
  }
  // The one server time at which a history read classifies its requests.
  requestWorkTime(): Date { this.assertCurrent(); return this.now(); }
  // When a lookup runs for the attempt, the end of that one read. It resolves
  // true when a status read right after it starts no new automatic lookup: the
  // read was explicit, the request left the initial observation, observation
  // stopped, or the window ended. It never starts, extends or settles work.
  lookupEnded(attemptId: string): Promise<boolean> | undefined {
    this.assertCurrent();
    const flight = this.observing.get(attemptId);
    if (!flight) return undefined;
    return new Promise<boolean>((resolve) => {
      // The decision reads SQLite after the call ends. It is bound to the data
      // generation of this caller, so a replacement in between refuses it and
      // the waiter keeps its regular interval instead.
      const decide = this.options.bindExternalEvent<void>(() => {
        this.assertCurrent();
        if (flight.explicit) { resolve(true); return; }
        // The lookup's own record or release is still owed: a read now either
        // cannot repair it (and starts nothing) or repairs it, which ends that
        // invocation's lookups for this attempt. Either way nothing starts.
        if (this.pendingWrites.has(`request:${attemptId}:lookup_pending`)) { resolve(true); return; }
        const request = this.options.records.request(attemptId), authority = this.options.records.authority(attemptId);
        if (!request || !authority || !isInitialChainObservation(request.requestStatus) || authority.observation_stopped) { resolve(true); return; }
        resolve(!authority.lookup_deadline || this.now().getTime() >= Date.parse(authority.lookup_deadline));
      });
      void flight.result.then(() => undefined, () => undefined).then(() => {
        try { decide(); } catch { resolve(false); }
      });
    });
  }
  // `purpose` (see ReviewReadPurpose) decides whether this read may start or
  // join a lookup. A bound `attemptId` binds every evaluation of this read to
  // that attempt. A regular wait read's limits are checked when the lookup
  // decision is made, after the evaluation's awaits: once they have passed,
  // the read only settles.
  private async checkOrder(terms: PredictOrderTerms) {
    if (!await this.options.confirmOrder?.(terms,this.owner.signal))
      throw new WorkflowConflict("The selected market, account balance or pricing window is no longer verified. Nothing was submitted.");
  }

  private async refreshOrder(request: TransactionRequest & { predictOrder: OrderResult }, signal?: AbortSignal) {
    const read = this.options.observeOrder, order = request.predictOrder;
    const id = request.attemptId;
    if (!read) return unavailableOrderCheck();
    const joined = this.orderReads.get(id);
    if (joined) return joined;
    const lifetime = signal ? AbortSignal.any([this.owner.signal,signal]) : this.owner.signal;
    const work = Promise.resolve().then(async () => {
      lifetime.throwIfAborted();
      const { evidence, check } = await read(order,request.transactionDigest,lifetime);
      lifetime.throwIfAborted();
      this.assertCurrent();
      try {
        check.persistence = this.options.records.saveOrderObservation(request,evidence);
      } catch {
        check.persistence = "not_saved";
        this.report("order_observation_save");
      }
      return check;
    }).catch(() => {
      if (!lifetime.aborted) this.report("order_observation");
      return unavailableOrderCheck();
    }).finally(() => this.orderReads.delete(id));
    this.orderReads.set(id,work);
    return work;
  }

  async readReview(id: string, purpose: ReviewReadPurpose): Promise<ReviewSnapshot | undefined> {
    const explicitResult = purpose.kind === "explicit_result", settleOnly = purpose.kind === "settle_only";
    const fixedAttemptId = purpose.kind === "status" ? undefined : purpose.attemptId;
    const limits = purpose.kind === "wait_regular" ? purpose.limits : undefined;
    const scope = reviewReadScope(purpose);
    if (!this.options.sessions.readReviewSession(id)) return undefined;
    if (fixedAttemptId && this.options.records.request(fixedAttemptId)?.reviewSessionId !== id) return undefined;
    let state = await this.evaluateReview(id, scope, undefined, fixedAttemptId);
    let blocked: unknown;
    // No await separates this decision from the lookup it may start or join.
    const ended = !!limits?.signal?.aborted || limits?.observeUntil !== undefined && Date.now() >= limits.observeUntil;
    if (state.request && !settleOnly && !ended) {
      const attempt = state.request.attemptId;
      let pending: Promise<void> | undefined;
      try { pending = this.observe(attempt, explicitResult); }
      catch (error) {
        const kind = state.lookupSettlement.kind;
        if (!explicitResult || kind === "settled" || kind === "running") throw error;
        blocked = error;
      }
      if (explicitResult && pending) {
        // A lookup that could not save its outcome is reported from the record
        // it left (or the settlement still owed), like every other reader's.
        await pending.catch(() => undefined);
        this.assertCurrent();
        state = await this.evaluateReview(id, scope, undefined, attempt);
      }
    }
    let orderCheck: OrderCheck | undefined;
    if (explicitResult && state.request && canObserveOrder(state.request)) {
      const attempt = state.request.attemptId;
      orderCheck = await this.refreshOrder(state.request,purpose.signal);
      purpose.signal?.throwIfAborted();
      this.assertCurrent();
      state = await this.evaluateReview(id,scope,undefined,attempt);
    }
    if (!state.session) return undefined;
    const { request, authority, boundReview, walletAvailability } = state;
    // The saved revision belongs to the attempt. Expiration is a live session
    // fact, even when the waiter has already pinned an earlier revision.
    const session = boundReview && request ? { ...state.session, reviewRevision: request.reviewRevision,
      reviewState: boundReview, account: request.account } : state.session;
    // The same time as the evaluation that read this request and its record.
    const progress = request ? requestProgress(request.requestStatus,
      attemptWorkFacts(authority, this.options.ownerId, this.lookupWork(request.attemptId)), new Date(state.evaluatedAt)) : undefined;
    const strategyEnded = !request && !!state.strategyWindow?.ended;
    const snapshot: ReviewSnapshot = { session, request, ...(strategyEnded ? {strategyEnded} : {}),
      ...(!request && (strategyEnded || state.hasReviewInput) && state.orderReviewIssue ? { orderReviewIssue: state.orderReviewIssue } : {}),
      ...(orderCheck ? { orderCheck } : {}), ...(progress ? { requestProgress: progress } : {}), hasReviewInput: !boundReview && state.hasReviewInput,
      walletAvailability, walletObservation: this.observation(), lookupIssue: state.lookupIssue,
      connectionReconciliationRequired: state.connectionReconciliationRequired,
      progress: reviewProgress(!boundReview && !!session.preparationId, request, walletAvailability, progress),
      ...(request && !explicitResult && this.lookupRepairedHere(request.attemptId) ? { lookupClosedForInvocation: true as const } : {}) };
    if (explicitResult && request?.predictOrder) {
      this.orderChecks.delete(request.attemptId);
      this.orderChecks.set(request.attemptId,{ checkedAt:this.now().toISOString(),
        receipt:request.lookupFailure?.reason ?? (blocked || state.lookupIssue ? "incomplete" :
          request.execution ? "recorded" : request.lastObservation?.kind ?? "unconfirmed"), observation:orderCheck ?? null });
      if (this.orderChecks.size > 100) this.orderChecks.delete(this.orderChecks.keys().next().value!);
    }
    if (blocked) throw new LookupSettlementError(snapshot, blocked);
    return snapshot;
  }

  // `purpose` is chosen once by the card store's trusted entry: "view" for the
  // authenticated card read, "local" for every other projection (creation,
  // action, cancellation, duplicate and conflict responses, status-only and
  // saved reads). Nothing nested here can widen it.
  async describe(record: CardRecord, purpose: CardReadPurpose): Promise<{
    evaluated: EvaluatedWorkflowState; data: WorkflowView; walletDisplay?: WalletDisplay; receiptDisplay?: ReceiptDisplay; displayAttemptId?: string;
  }> {
    this.assertCurrent();
    const view = purpose === "view";
    if (record.state.kind === "connect" || record.state.kind === "disconnect") {
      // A local read settles local records only: no retained-session check and
      // no remote removal. A normal read of this card continues its own
      // operation, including the one removal its Connect response owes.
      if (view) { await this.inspectRetainedSession(); this.assertCurrent(); this.continueCardOperation(record); }
      this.synchronizeWalletState(undefined, view ? "checks" : "local"); this.recoverDisconnects();
    }
    const evaluated = record.state.kind === "review"
      ? await this.evaluateReview(String(record.state.input.reviewSessionId), purpose, record)
      : this.options.records.reconcileAndEvaluate({ purpose: "current_wallet", expectedCard: record, walletAvailability: this.walletAvailability(), walletObservation: this.observation() });
    this.assertCurrent();
    if (record.state.kind === "connect" || record.state.kind === "disconnect") {
      const data = projectConnectionView(evaluated);
      const pairing = evaluated.operation?.action === "connect" && evaluated.operation.status === "running" && evaluated.walletAvailability.status === "available"
        ? this.pairings.get(evaluated.operation!.operationId) : undefined;
      return { evaluated, data, ...(pairing ? { walletDisplay: pairing } : {}) };
    }
    const data = projectReviewView(evaluated);
    assertNoForbiddenMcpFields(data);
    // A local read may settle local records above but never starts a lookup.
    // Stopped observation is never revived here.
    const settlement = evaluated.lookupSettlement.kind;
    if (view && evaluated.record?.state.state !== "closed" && (settlement === "settled" || settlement === "running") && evaluated.request &&
        isInitialChainObservation(evaluated.request.requestStatus) && !evaluated.authority?.observation_stopped) this.observe(evaluated.request.attemptId);
    return { evaluated, data, ...(evaluated.receiptDisplay && evaluated.request ? { receiptDisplay: evaluated.receiptDisplay, displayAttemptId: evaluated.request.attemptId } : {}) };
  }

  async act(record: CardRecord, action: ReturnType<typeof parseWorkflowAction>): Promise<void> {
    // Any accepted action may close signing authority: a stop, a disconnect
    // request, a cancelled card or a connection change found while admitting.
    try { await this.actOnCard(record, action); }
    finally { this.cancelStaleSignatureDispatches(); }
  }
  private async actOnCard(record: CardRecord, action: ReturnType<typeof parseWorkflowAction>): Promise<void> {
    this.assertCurrent();
    const runtime = this.options.runtime;
    const management = walletConnectionActionSchema.safeParse(action);
    if (management.success && this.options.records.recoverConnectionOperation(record, management.data)) return;
    const requiresWallet = ["connect", "disconnect", "prepare_review", "request_signature"].includes(action.action);
    if (requiresWallet && record.state.state === "closed") throw new WorkflowConflict("This card was cancelled. Open a new card to start another request.");
    if ("walletRunId" in action && action.walletRunId !== runtime.runId) throw new WorkflowConflict("The wallet service changed. Confirm the current selection again.");
    if (action.action === "request_signature" && record.scope === "review") {
      const recovered = this.options.records.recoverRequest(record, action, { reviewSessionId: String(record.state.input.reviewSessionId),
        reviewRevision: action.reviewRevision, account: action.account, connectionId: action.connectionId });
      if (recovered) return;
    }
    if (requiresWallet) this.assertWalletAvailable();
    switch (action.action) {
      case "cancel": this.options.records.cancelInput(record); return;
      case "connect": {
        const run = runtime.bind();
        const admitted = this.options.records.admitConnection(record, action);
        if (admitted.created) void this.connect(admitted.connection.connection.connectionId, admitted.operationId, run, record.state.cardId)
          .catch(() => this.report("connection"));
        return;
      }
      case "disconnect": {
        const run = runtime.bind(), selected = this.options.records.connection(action.connectionId);
        if (!selected?.topic) throw new WorkflowConflict("The selected wallet connection is unavailable.");
        await run.checkSession(selected.topic, action.operationId); this.assertWalletAvailable(run);
        const admitted = this.options.records.admitDisconnect(record, action);
        this.clearPredictViews();
        if (!admitted.created) return;
        const target = admitted.connection;
        void (async () => {
          try {
            await run.disconnect(target.topic!, action.operationId); this.assertWalletAvailable(run);
            this.options.records.finishDisconnect(action.operationId, action.connectionId, true, this.now());
          } catch { if (!this.stopped) this.options.records.finishDisconnect(action.operationId, action.connectionId, false, this.now()); }
          finally { this.completeCallback({ kind: "connection", id: action.connectionId, cardId: record.state.cardId,
            operationId: action.operationId, action: "disconnect", runId: run.runId }); }
        })().catch(() => this.report("disconnection")); return;
      }
      case "stop_connection": {
        this.options.records.stopConnection(record, action.operationId);
        this.pairings.delete(action.operationId); return;
      }
      case "prepare_review": {
        const id = String(record.state.input.reviewSessionId);
        const run = runtime.bind();
        const { connection } = await this.checkWallet(run, action.connectionId, action.account, record.state.cardId);
        this.assertWalletAvailable(run);
        const preparation = this.options.records.beginReviewPreparation(record, action.reviewRevision, connection, action.account);
        this.preparing.add(preparation);
        void this.compute(id, preparation, action.account, connection.connectionId, run)
          .finally(() => this.preparing.delete(preparation)).catch(() => this.report("review_computation"));
        return;
      }
      case "request_signature": {
        const run = runtime.bind();
        const id = String(record.state.input.reviewSessionId);
        const { connection } = await this.checkWallet(run, action.connectionId, action.account, record.state.cardId);
        this.assertWalletAvailable(run);
        const session = this.options.sessions.readReviewSession(id);
        if (!session || session.reviewRevision !== action.reviewRevision || !session.plans[0]) throw new WorkflowConflict("This request does not match the current review.");
        let material;
        try { material = await this.options.sessions.prepareReviewedTransaction(id, session.plans[0].id, action.account, this.now()); }
        catch (error) {
          if (!(error instanceof SessionStoreError)) throw error;
          if (this.options.records.recoverRequest(record, action, { reviewSessionId: id, reviewRevision: action.reviewRevision,
            account: action.account, connectionId: action.connectionId })) return;
          await this.evaluateReview(id, "local");
          throw new WorkflowConflict("The transaction details needed for this approval request are no longer available.");
        }
        const reviewed = material.review.reviewState?.humanReadableReview;
        const funding = reviewed?.kind === "predict_funding_review" ? reviewed.funding : undefined;
        if (funding) await this.assertFundingTarget(funding);
        if (reviewed?.kind === "predict_order_review") await this.checkOrder(reviewed.order);
        this.assertWalletAvailable(run);
        let admitted;
        try { admitted = this.options.records.admitRequest(record, action, material, connection, run.runId); }
        catch (error) {
          if (error instanceof WorkflowConflict) this.options.sessions.recordEvaluationEvents(error.events);
          throw error;
        }
        if (admitted.created) void this.sign(admitted.request, action.connectionId, material.transactionBytesBase64, run, funding).catch(() => this.report("signature_request"));
        return;
      }
      case "stop_waiting": this.options.records.stopFromCard(record); return;
      // The card's own attempt is admitted with the card in one transaction;
      // the lookup never reopens automatic observation.
      case "read_result": { this.observe(String(record.state.input.attemptId), true, record); return; }
    }
  }
  private requireWallet(id: string, account: string) {
    this.assertWalletAvailable();
    const current = this.options.records.connection(id);
    if (!this.options.records.isUsableConnection(id, this.now()) || !isManagedConnectedWallet(current, this.options.ownerId, !!this.options.records.pendingDisconnect(id)) ||
        fixedChainAccount(current.connection, SUI_MAINNET_WALLET_CHAIN) !== account || Date.parse(current.connection.expiresAt) <= this.now().getTime()) {
      throw new WorkflowConflict("The selected Sui wallet connection is unavailable.");
    }
    return current.connection;
  }
  private async checkWallet(run: WalletRun, id: string, account: string, operationId: string) {
    this.assertWalletAvailable(run);
    const stored = this.options.records.connection(id);
    if (!stored?.topic) throw new WorkflowConflict("The selected wallet connection is unavailable.");
    const observed = await run.checkSession(stored.topic, operationId, SUI_MAINNET_WALLET_CHAIN);
    this.assertWalletAvailable(run);
    if (observed.status !== "present" || !walletGrantAccount(observed.session.grants, SUI_MAINNET_WALLET_CHAIN, account)) throw new WorkflowConflict("The selected Sui wallet account is unavailable.");
    return { connection: this.requireWallet(id, account), observed };
  }
  private async connect(id: string, operationId: string, run: WalletRun, cardId: string): Promise<void> {
    let unrecordedOutcome: "failed" | "stopped" | "rejected" = "failed";
    let response: UnacceptedConnectionResponse | undefined, cleanupOwnsSettlement = false;
    const deferCleanup = () => {
      cleanupOwnsSettlement = true;
      // The original continuation owns the one removal of its own response:
      // once its exact session and cleanup duty are recorded, it starts it.
      this.retainWrite(response!);
      try { this.startOwedCleanup(response!.operationId); } catch { this.report("connection_cleanup"); }
    };
    try {
      const operation = this.options.records.operation(operationId);
      if (operation?.input.action !== "connect") throw new WorkflowConflict("The admitted connection scope is unavailable.");
      const result = await run.connect(operation.input.chains, operationId);
      let pairingPublicationFailed = false;
      try {
        this.assertWalletAvailable(run);
        if (this.options.records.operation(operationId)?.status === "running") {
          this.options.records.pairingExpiry(operationId, result.expiresAt);
          this.pairings.set(operationId, { connectionId: id, pairingUri: result.uri, expiresAt: result.expiresAt });
        }
      } catch { pairingPublicationFailed = true; }
      // A stopped display does not settle the original SDK approval or its cleanup.
      const session = await result.approval;
      response = { kind: "connection_cleanup", id, operationId, cardId, runId: run.runId, session };
      this.assertWalletAvailable(run);
      const captured = this.options.records.captureConnectionSession(response, session);
      if (captured !== "captured") return;
      const published = pairingPublicationFailed ? "cleanup_required" : this.options.records.completeConnection(response, session, this.now());
      if (published === "cleanup_required") deferCleanup();
    } catch (error) {
      unrecordedOutcome = error instanceof WalletRunInterruptedError ? "stopped" : error instanceof WalletUserRejectedError ? "rejected" : "failed";
      if (response) deferCleanup();
      else if (!this.stopped) {
        const current = this.options.records.connection(id);
        if (current?.connection.status === "awaiting_approval") this.options.records.updateConnection(id,
          { status: unrecordedOutcome, reason: error instanceof WalletUserRejectedError ? error.message : "Wallet connection could not be confirmed." }, this.now());
      }
    } finally {
      if (!cleanupOwnsSettlement) this.completeCallback({ kind: "connection", id, runId: run.runId, cardId, operationId, action: "connect", unrecordedOutcome });
      this.pairings.delete(operationId);
    }
  }
  private async cleanupConnection(response: UnacceptedConnectionResponse, run: WalletRun): Promise<void> {
    let absent = false;
    try {
      this.assertWalletAvailable(run);
      if (this.observed(response.session.topic)?.status !== "absent") {
        try { await run.disconnect(response.session.topic, response.operationId); }
        catch { /* A lost reply is resolved by exact observation, not another removal. */ }
      }
      this.assertWalletAvailable(run);
      const observed = this.observed(response.session.topic);
      // A received absent snapshot already identifies this topic and current
      // run. Missing/present/unusable evidence needs one exact confirmation.
      absent = (observed?.status === "absent" ? observed : await run.checkSession(response.session.topic, response.operationId)).status === "absent";
      this.assertWalletAvailable(run);
    } catch { /* Retain the exact topic for explicit cleanup when unconfirmed. */ }
    finally {
      // The sending entry becomes the retained result in one step.
      this.connectCleanups.delete(response.operationId);
      this.completeCallback({ kind: "connection", id: response.id, runId: response.runId, cardId: response.cardId,
        operationId: response.operationId, action: "connect", cleanup: { topic: response.session.topic, absent } });
    }
  }
  private async compute(id: string, preparation: string, account: string, connectionId: string, run: WalletRun): Promise<void> {
    try {
      await this.options.sessions.recordWalletConnected(id, account, this.now()); this.assertWalletAvailable(run);
      const session = await this.options.sessions.getReviewSession(id, () => this.now());
      if (!session?.plans[0]) throw new WorkflowConflict("Review session is unavailable.");
      const computed = await computeReviewStateWithPrivateArtifacts({ preparationId: preparation, reviewSessionId: id, plan: session.plans[0], account, clock: () => this.now() }, this.options.computation);
      const { connection: currentConnection } = await this.checkWallet(run, connectionId, account, preparation);
      this.assertWalletAvailable(run);
      if (!this.options.records.isPreparing(id, preparation) || session.walletGrantRevision !== currentConnection.grantRevisions[SUI_MAINNET_WALLET_CHAIN]) return;
      await this.options.sessions.recordReviewStateWithArtifacts(id, computed.state, computed.privateArtifacts, this.now(),
        { id: preparation, connectionId, grantRevision: currentConnection.grantRevisions[SUI_MAINNET_WALLET_CHAIN] });
    } catch { if (!this.stopped) this.options.records.failPreparation(id, preparation, this.now()); }
  }
  holdGameApprovals(preparationId:string) {
    this.assertCurrent();
    return this.options.records.holdGameApprovals(preparationId);
  }

  stopGameApprovals(preparationId: string, now: Date): void {
    this.options.records.stopGameApprovals(preparationId, now);
  }

  // Only committed stops cancel a dispatch. A transient hold grants no authority.
  cancelStaleSignatureDispatches(): void {
    for (const [attemptId, dispatch] of this.signatureDispatches) {
      if (dispatch.cancelSent) continue;
      let closed: boolean;
      try {
        closed = this.options.records.request(attemptId)?.requestStatus !== "awaiting_signature" ||
          this.options.records.authority(attemptId)?.can_submit !== 1 ||
          // A mandatory revocation whose write was refused still closes it.
          this.options.records.approvalEnd(attemptId) === "revocation";
      } catch { continue; /* Unreadable state is not a stop; the child still checks its deadline and session. */ }
      if (!closed) continue;
      dispatch.cancelSent = true;
      try { dispatch.run.cancelSign?.(attemptId); } catch { /* The pending reply still settles this attempt. */ }
    }
  }
  // The observed outcome is retained first, then saved. When the save fails,
  // the sdk_pending release below saves it again before clearing, and every
  // read until then reports unsaved settlement, not an open wallet request.
  private recordSignatureOutcome(id: string, outcome: RetainedSignatureOutcome): void {
    // Replaced data has no such attempt; an old generation keeps nothing.
    try { this.assertCurrent(); } catch { return; }
    this.options.records.retainSignatureOutcome(id, outcome);
    try { this.options.records.recordSignatureOutcome(id); } catch { this.report("signature_outcome_record"); }
  }
  // A returned signature whose approval is no longer open is never used. The
  // approval's own cause (a stop, a revocation or the deadline) is recorded
  // when one applies; an approval that is still stored as awaiting without one
  // (for example a connection that became unusable) ends here, so it is never
  // left waiting with a reply that will not be submitted. Verified facts
  // already stored stay.
  private endClosedReply(id: string): void {
    if (this.stopped) return;
    this.options.records.advanceRequestDeadlines(this.now(), id);
    if (this.options.records.request(id)?.requestStatus === "awaiting_signature") this.recordSignatureOutcome(id, { stage: "reply_not_submitted",
      reason: "The approval request was no longer current when its returned signature was checked. It will not be submitted. Nothing was submitted." });
  }
  private async assertFundingTarget(terms: PredictFundingTerms) {
    if (await this.options.checkPredictWrapper?.(terms.account, this.owner.signal) !== requiredWrapperStatus(terms.movement)) {
      throw new WorkflowConflict("The Predict account state changed or is unavailable. Inspect the account and request a new review.");
    }
  }

  private async sign(request: TransactionRequest, connectionId: string, bytesBase64: string, run: WalletRun, funding?: PredictFundingTerms): Promise<void> {
    try { await this.performSignature(request, connectionId, bytesBase64, run, funding); }
    finally { this.parentSignatureWork.delete(request.attemptId); this.completeCallback({ kind: "request", id: request.attemptId, field: "sdk_pending" }); }
  }
  private async performSignature(request: TransactionRequest, connectionId: string, bytesBase64: string, run: WalletRun, funding?: PredictFundingTerms): Promise<void> {
    let response: SuiWalletRevision & { transactionBytes: string; signature: string };
    // Set once the sign command was handed to the run. Before that, this
    // parent knows nothing was sent; after it, only the reply can say more.
    let handedToRun = false, replied = false;
    try {
      this.assertWalletAvailable(run);
      const checkedWallet = await this.checkWallet(run, connectionId, request.account, request.attemptId);
      this.assertWalletAvailable(run);
      // The topic is released only for this admitted attempt, run and
      // connection while its live signing authority still holds, with the
      // original deadline that same decision checked; it travels with the
      // command, and the child never restarts it.
      if (request.predictOrder) {
        await this.checkOrder(request.predictOrder.terms);
        this.assertWalletAvailable(run);
      }
      const { topic, deadlineAt } = this.options.records.signatureDispatch(request, connectionId, run.runId);
      handedToRun = true;
      const signing = run.sign({ topic, account: request.account, transactionBytesBase64: bytesBase64, deadlineAt,
        chainId: SUI_MAINNET_WALLET_CHAIN, lifecycleRevision: checkedWallet.observed.lifecycleRevision, grantRevision: checkedWallet.observed.grantRevisions[SUI_MAINNET_WALLET_CHAIN] }, request.attemptId,
        request.predictOrder ? (field,at) => {
          try {
            this.assertCurrent();
            this.options.records.recordSigningTime(request.attemptId,run.runId,field,at);
          } catch { this.report("order_signing_time"); }
        } : undefined);
      // No await separates the authority check, the IPC send and this record,
      // so every later stop finds the command here.
      this.signatureDispatches.set(request.attemptId, { run, cancelSent: false });
      try { response = await signing; replied = true; this.options.records.signReplyReceived(request.attemptId, true); }
      catch (error) { this.options.records.signReplyReceived(request.attemptId, false); throw error; }
      finally { this.signatureDispatches.delete(request.attemptId); }
      this.parentSignatureWork.add(request.attemptId);
      this.assertWalletAvailable(run);
    } catch (error) {
      if (!this.stopped) this.recordSignatureOutcome(request.attemptId, signingFailureOutcome(error, handedToRun, replied,
        this.walletAvailability().status !== "available"));
      return;
    }
    // From here this parent holds the wallet's reply. Every exit before
    // submission keeps an outcome for this attempt (or finds its terminal
    // record), including a failed read of the request or its deadline, so the
    // reply is never left looking like an approval still being checked. The
    // first stored read is the live-authority check below (deadline, request,
    // authority and connection together); only the local digest precedes it.
    let bytes: Uint8Array;
    try {
      this.assertCurrent();
      bytes = Buffer.from(response.transactionBytes, "base64");
      if ((await readWalletTransaction(bytes)).transactionDigest !== request.transactionDigest) {
        throw new WorkflowConflict("The returned transaction does not match the reviewed transaction. Nothing was submitted.");
      }
      // Digest processing awaited, and the signature verifier may read a remote
      // source. Live signing authority is required again right before it.
      if (!this.options.records.signingOpen(request.attemptId, run.runId)) { this.endClosedReply(request.attemptId); return; }
      // The stored authority alone does not prove the run: a fenced or lost
      // run whose rows could not be changed ends here too (its retained
      // interruption stays the recorded cause).
      this.assertWalletAvailable(run);
      await verifyWalletSignature(bytes, response.signature, request.account, this.options.signatureClient);
      // The verified fact is stored now, before the network and session
      // checks, so their outcome cannot remove it. An attempt that already
      // ended, or reached its deadline during verification, records nothing.
      const verified = this.options.records.recordSignatureVerified(request, run.runId, response);
      if (!verified) { this.endClosedReply(request.attemptId); return; }
      this.assertWalletAvailable(run);
      // The one admission procedure runs the current network and session
      // checks itself, then applies the deadline, stop, owner, run, Settings
      // and connection checks in one transaction with this run's proof.
      if (funding) await this.assertFundingTarget(funding);
      if (request.predictOrder) await this.checkOrder(request.predictOrder.terms);
      if (!await this.options.records.admitSubmission(verified, this.owner.signal)) { this.endClosedReply(request.attemptId); return; }
    } catch (error) {
      // SDK verification can itself depend on a remote source. An exception is
      // not proof of a mismatched transaction or signer.
      if (!this.stopped) this.recordSignatureOutcome(request.attemptId, { stage: "reply_not_submitted", reason:
        this.walletAvailability().status !== "available" ? "Wallet operations became unavailable before submission. The returned signature will not be submitted."
          : error instanceof WorkflowConflict ? error.message : "Submission checks could not be completed. Nothing was submitted." });
      return;
    }
    try { await this.options.submitTransaction(bytes, response.signature); }
    catch { /* A lost submit response is not proof of failure. Observe the same digest. */ }
    finally { this.completeCallback({ kind: "request", id: request.attemptId, field: "submit_pending" }); }
    this.assertCurrent();
    try { this.options.records.finishSubmission(request.attemptId); }
    catch { this.report("submission_record"); return; }
    this.observe(request.attemptId);
  }
  // `card` binds a one-time lookup to the management card that requested it;
  // that card is admitted, or joins the read already running, in the same
  // transaction as the lookup reservation.
  observe(id: string, explicit = false, card?: CardRecord): Promise<void> | undefined {
    this.assertCurrent();
    // A regular or automatic read that repaired this attempt's previous lookup
    // record ends with that repair: it neither starts nor joins a lookup in
    // the same invocation. Only an explicit lookup continues to a fresh one.
    if (!explicit && !this.automaticLookupAllowed(id)) return undefined;
    const pending = this.observing.get(id);
    if (pending) {
      if (card) this.options.records.beginObservation(id, explicit, card, true);
      // A direct request for the same digest keeps this read's result even
      // if automatic observation is stopped while it runs.
      if (explicit) pending.explicit = true;
      return pending.result;
    }
    if (!card) {
      const current = this.options.records.request(id);
      if (!current || !canReadReceipt(current.requestStatus, explicit)) return;
    }
    // Starting another lookup needs its own previous callback to be settled.
    // Stored terminal facts above never depend on this write succeeding.
    for (const [key, write] of this.pendingWrites) if (write.kind === "request" && write.id === id && write.field === "lookup_pending") {
      // Only a direct lookup request repairs an unsettled earlier lookup.
      if (!explicit) return;
      try { this.settlePendingWrite(key, write, "repair"); }
      catch (error) {
        if (card) throw new WorkflowConflict("The previous transaction check has not settled. Check status before trying again.");
        throw error;
      }
    }
    const request = this.options.records.beginObservation(id, explicit, card);
    if (!request) return;
    // Claim the in-flight slot before the first SQLite read can fail synchronously.
    const reading = Promise.resolve().then(async () => {
      let result: SuiChainReceiptVerificationResult | undefined;
      let lookupError: LookupFailureReason | undefined, lookupFailedAt: Date | undefined;
      try {
        this.assertCurrent();
        const admitted = this.options.records.requestReview(id);
        const deadline = this.options.records.authority(id)?.lookup_deadline;
        const remainingMs = deadline && !explicit ? Math.max(0, Date.parse(deadline) - this.now().getTime()) : undefined;
        const funding = admitted?.humanReadableReview?.kind === "predict_funding_review" ? admitted.humanReadableReview.funding : undefined;
        result = await this.options.verifyReceipt({ ...(funding ? { funding } : {}), signal: this.owner.signal, remainingMs, txDigest: request.transactionDigest, reviewedTransactionDigest: request.transactionDigest, account: request.account, now: this.now() });
        this.assertCurrent();
        if (result.status === "verified_success" || result.status === "verified_failure") {
          let details: ReturnType<typeof projectReadCardResult> | undefined;
          if (result.display) {
            try {
              const receipt = result.display.receipt;
              const quantities = admitted?.transactionReviewData?.rawQuantities ?? [];
              const units = new Map(quantities.map(q => [normalizeCoinType(q.asset.coinType), { decimals: q.unit.decimals, symbol: q.asset.symbol }]));
              units.set(normalizeCoinType(SUI_TYPE_ARG), { decimals: SUI_DECIMALS, symbol: "SUI" });
              const human = admitted?.humanReadableReview;
              const flow = human?.kind === "swap_human_readable_review" ? human.assetFlow : undefined;
              if (flow) for (const amount of [...flow.outgoing, ...flow.expectedIncoming, ...flow.minimumIncoming, ...flow.fees]) {
                units.set(normalizeCoinType(amount.coinType), { decimals: amount.decimals, symbol: amount.symbol });
              }
              const balanceChanges = receipt.balanceChanges.map(change => ({ ...change, ...units.get(normalizeCoinType(change.coinType)) }));
              details = projectReadCardResult("receipt", { digest: request.transactionDigest }, { status: "found", receipt: { ...receipt, balanceChanges } });
            }
            catch { /* Optional presentation cannot invalidate verified effects. */ }
          }
          this.options.records.transitionRequest(id, "completed", this.now(), { execution: {
            reviewSessionId: request.reviewSessionId, attemptId: id, planId: request.planId,
            status: result.status === "verified_success" ? "success" : "failure", txDigest: request.transactionDigest,
            chainReceipt: result.receipt,
            ...(result.status === "verified_failure" ? { failureReason: "chain_execution_failed" as const } : {})
          }, ...(details ? { details } : {}) });
          if (funding && result.status === "verified_success" && this.options.readPostFundingBalance) {
            // Completion is durable before enrichment. A lost enrichment cannot reopen submission or receipt lookup.
            const readBalance = this.options.readPostFundingBalance;
            void Promise.resolve().then(() => readBalance(request.account, this.owner.signal)).then(observed => {
              if (!observed || this.stopped) return;
              this.assertCurrent();
              this.options.records.recordPostFundingBalance(id, request.transactionDigest, observed);
            }).catch(() => { if (!this.stopped) this.report("post_funding_balance"); });
          }
        } else {
          this.options.records.recordObservation(id, result.status, this.now(), flight.explicit);
        }
      } catch {
        if (this.stopped) return;
        // The verifier returns node failures as observations. A local failure
        // must reach every caller of this read, even for an already unknown
        // request: the release records it on the attempt and on accepted
        // lookup cards before the reservation is freed.
        lookupError = result ? "result_not_saved" : "request_not_checked"; lookupFailedAt = this.now();
        throw new Error(lookupFailureMessages[lookupError]);
      } finally {
        this.completeCallback({ kind: "request", id, field: "lookup_pending", lookupError, lookupFailedAt,
          executionWriteFailed: result?.status === "verified_success" || result?.status === "verified_failure" });
        this.observing.delete(id);
      }
    });
    const flight = { explicit, result: reading };
    this.observing.set(id, flight);
    void reading.catch(() => this.report("chain_observation"));
    return reading;
  }
  pendingReviewIds() { this.assertCurrent(); return this.options.records.pendingReviewIds(this.now()); }
  pendingConnections(alreadyReconciled = false) {
    this.assertCurrent();
    if (!alreadyReconciled) { this.synchronizeWalletState(undefined, "checks"); this.recoverDisconnects(); }
    if (!alreadyReconciled) this.options.records.expireConnections(this.now());
    return this.options.records.pendingConnectionOperations().map((operation) => ({
      cardId: operation.cardId, operationId: operation.operationId,
      ...(operation.connectionId ? { connectionId: operation.connectionId } : {}),
      status: operation.status === "running" ? operation.action === "disconnect" ? "disconnect_pending" as const : "awaiting_approval" as const : "cleanup_pending" as const,
      lastActivityAt: operation.updatedAt,
      progress: { status: "waiting" as const }
    }));
  }

  stop(): void {
    this.owner.abort();
    if (this.stopped) return;
    this.stopped = true; this.pairings.clear(); this.pendingWrites.clear(); this.connectCleanups.clear(); this.retainedCheckOwed = undefined;
  }
}

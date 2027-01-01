import type { ExecutionPollingStatus, ReviewSnapshot } from "./status.js";
import {
  EXECUTION_POLLING_INTERVAL_SECONDS,
  getExecutionPollingStatus,
  reviewStatusCategory
} from "./status.js";
import { SessionStoreError } from "./sessionStore.js";
import type { CardStore } from "./cardSessionStore.js";
import { WALLET_CONNECTION_POLL_SECONDS } from "./walletConnection.js";

export const DEFAULT_WAIT_TIMEOUT_MS = 45_000;
export const MAX_WAIT_TIMEOUT_MS = 55_000;

// `local_record_saved`: this wait saved the outstanding record of the request's
// previous result check and ended without starting another check. It takes
// precedence over a final status. The returned request status is the stored
// result of that save, which can itself be `outcome_unknown` when that check
// observed a result it could not save; a later call may check again.
export const WAIT_OUTCOMES = ["status_reached", "timed_out", "unavailable", "local_record_saved"] as const;
// A wallet connection wait saves no lookup record and has only these outcomes.
export const CONNECTION_WAIT_OUTCOMES = ["status_reached", "timed_out", "unavailable"] as const;
export type WaitOutcome = (typeof WAIT_OUTCOMES)[number];
export type WalletStatusCategory = "terminal" | "non_terminal";
export type WaitSessionMissingReason = "missing" | "session_removed_during_wait";
export type WaitAbortReason = "host_abort";

export class WaitRequestAbortedError extends Error {
  constructor(readonly reason: WaitAbortReason = "host_abort") {
    super("Wait request aborted");
  }
}

export type ExecutionWaitResult = ReviewSnapshot & { waitOutcome: WaitOutcome; status: ExecutionPollingStatus };
// A regular wait read carries the limits of the caller's own wait: it starts
// or joins no lookup once `observeUntil` (a `Date.now()` time) has passed or
// `signal` was aborted, checked by the reader immediately before the lookup
// decision, after its own awaits.
export type ReviewReadLimits = { observeUntil?: number | undefined; signal?: AbortSignal | undefined };
// Why a wait reads, decided by the wait's own schedule. "wait_regular" (the
// first or a periodic read) may start or join the current automatic lookup
// within its limits; "settle_only" (after a lookup-end notification or at the
// wait's end) reads the latest stored state and applies local settlement only;
// it never starts or joins a lookup. `attemptId` binds the read to the attempt
// the wait fixed.
export type WaitReadPurpose =
  | { kind: "wait_regular"; attemptId?: string | undefined; limits: ReviewReadLimits }
  | { kind: "settle_only"; attemptId?: string | undefined };
export type ReviewStateReader = (reviewSessionId: string, now: Date | undefined, purpose: WaitReadPurpose) => Promise<ReviewSnapshot | undefined>;
type WaitOptions = {
  timeoutMs?: number | undefined;
  signal?: AbortSignal;
  now?: () => Date;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  // The end of the attempt's running lookup, when one runs. It resolves true
  // when a read right after that end starts no new automatic lookup, so the
  // wait reads again at once instead of sleeping past finished work.
  lookupEnded?: (attemptId: string) => Promise<boolean> | undefined;
};

export async function waitForWalletConnection(cards: CardStore, cardId: string, options: WaitOptions = {}) {
  const timeout = options.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS;
  const started = Date.now(), sleep = options.sleep ?? sleepMs;
  while (true) {
    assertNotAborted(options.signal);
    const state = await cards.readWalletOperation(cardId), operation = state.operation;
    if (!operation || operation.status !== "running" && !operation.settlementPending) return { ...state, waitOutcome: "status_reached" as const };
    if (state.walletAvailability.status !== "available") return { ...state, waitOutcome: "unavailable" as const };
    const remaining = timeout - (Date.now() - started);
    if (remaining <= 0) return { ...state, waitOutcome: "timed_out" as const };
    await sleep(Math.min(remaining, WALLET_CONNECTION_POLL_SECONDS * 1000), options.signal);
  }
}

export async function waitForExecutionResult(
  readState: ReviewStateReader,
  reviewSessionId: string,
  options: WaitOptions = {}
): Promise<ExecutionWaitResult> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS;
  const sleep = options.sleep ?? sleepMs, startedAt = Date.now();
  let reason: WaitSessionMissingReason = "missing";
  // The first read fixes the whole request identity, not only its attempt id:
  // every later read must report the same attempt for the same review
  // revision, plan, account and reviewed digest.
  let fixed: { attemptId: string; reviewRevision: number; planId: string; account: string; transactionDigest: string } | undefined;
  // The wait's own schedule: a regular read (first or periodic) may start or
  // join the automatic lookup; a read after a lookup-end notification, or the
  // last read at the wait's own timeout, only settles. Termination wins over a
  // periodic lookup. The notification never restarts the interval, so the
  // next regular read stays at the time the last regular read set.
  let settleOnly = false, nextRegularAt = 0;
  while (true) {
    assertNotAborted(options.signal);
    const readAt = Date.now();
    const state = await readState(reviewSessionId, options.now?.(), settleOnly ? { kind: "settle_only", attemptId: fixed?.attemptId }
      : { kind: "wait_regular", attemptId: fixed?.attemptId, limits: { observeUntil: startedAt + timeoutMs, signal: options.signal } });
    if (!settleOnly) nextRegularAt = readAt + EXECUTION_POLLING_INTERVAL_SECONDS * 1000;
    if (!state) throw new SessionStoreError("session_not_found", `Review session not found: ${reviewSessionId}`, { reason });
    const request = state.request;
    if (state.session.id !== reviewSessionId || request && request.reviewSessionId !== reviewSessionId ||
        fixed && (!request || request.attemptId !== fixed.attemptId || request.reviewRevision !== fixed.reviewRevision ||
          request.planId !== fixed.planId || request.account !== fixed.account || request.transactionDigest !== fixed.transactionDigest)) {
      throw new SessionStoreError("session_mismatch", "The requested transaction attempt changed.");
    }
    if (!fixed && request) fixed = { attemptId: request.attemptId, reviewRevision: request.reviewRevision, planId: request.planId,
      account: request.account, transactionDigest: request.transactionDigest };
    const status = getExecutionPollingStatus(state.session, state.request);
    // This invocation actually saved the attempt's outstanding lookup record,
    // which ends its lookups of that attempt. That effect of this call is
    // reported first, also when the saved record made the status final (an
    // observed result that could not be saved moves the request to
    // `outcome_unknown`); the returned status and its category are the stored
    // result of that save. A read that repaired nothing never reports it.
    if (state.lookupClosedForInvocation) return { ...state, status, waitOutcome: "local_record_saved" };
    // One classification decides the end: a non-signable proposal is final,
    // and user-action-required stops the wait.
    const category = reviewStatusCategory(state);
    if (category === "final") return { ...state, status, waitOutcome: "status_reached" };
    if (state.progress.status === "unavailable") return { ...state, status, waitOutcome: "unavailable" };
    if (category === "user_action_required") return { ...state, status, waitOutcome: "status_reached" };
    const remaining = timeoutMs - (Date.now() - startedAt);
    if (remaining <= 0) return { ...state, status, waitOutcome: "timed_out" };
    // Wait only while work is still current: once the running lookup ends and
    // nothing new would start, settle its outcome without sleeping on. Only
    // the time left until the original regular read is slept.
    const ended = request ? options.lookupEnded?.(request.attemptId) : undefined;
    // The last read at the wait's own timeout is not a regular read either,
    // including when the timeout and the regular read fall at the same time
    // and when the wait resumes after its timeout. That is decided again after
    // the sleep, from the time the wait actually resumed.
    const untilRegular = Math.max(0, nextRegularAt - Date.now()), endsAtTimeout = untilRegular > 0 && remaining <= untilRegular;
    const woke = untilRegular > 0 ? await sleepUntilLookupEnds(sleep, Math.min(remaining, untilRegular), options.signal, ended) : "slept";
    settleOnly = woke === "notified" || endsAtTimeout || Date.now() - startedAt >= timeoutMs;
    reason = "session_removed_during_wait";
  }
}

// Resolves "notified" when the lookup's end woke the wait before `ms` elapsed.
async function sleepUntilLookupEnds(sleep: (ms: number, signal?: AbortSignal) => Promise<void>, ms: number,
  signal: AbortSignal | undefined, ended: Promise<boolean> | undefined): Promise<"slept" | "notified"> {
  if (!ended) { await sleep(ms, signal); return "slept"; }
  const woken = new AbortController();
  const slept = sleep(ms, signal ? AbortSignal.any([signal, woken.signal]) : woken.signal).then(() => "slept" as const, (error: unknown) => {
    // Only an abort by the host ends the wait; waking for the lookup does not.
    if (woken.signal.aborted && !signal?.aborted) return "notified" as const;
    throw error;
  });
  const wake = ended.then(ready => ready ? "notified" as const : slept, () => slept);
  try { return await Promise.race([slept, wake]); }
  finally { woken.abort(); }
}

export function sleepMs(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new WaitRequestAbortedError());
      return;
    }

    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);

    function onAbort() {
      clearTimeout(timer);
      reject(new WaitRequestAbortedError());
    }

    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function assertNotAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new WaitRequestAbortedError();
  }
}

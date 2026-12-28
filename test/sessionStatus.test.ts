import { describe, expect, it } from "vitest";
import type { ReviewSession } from "../src/core/action/types.js";
import { requestProgress, storedObservationParts, storedObservationSchema, transactionRequestSchema, type TransactionRequest } from "../src/core/session/transactionRequest.js";
import { getExecutionPollingStatus, isFinalSessionStatus, executionStatusCategory,
  isWaitStoppingExecutionStatus, isInteractionPendingReviewStatus, reviewStatusResponse, reviewProgress } from "../src/core/session/status.js";
import { chainReceiptDigest, chainReceiptFixture } from "./fixtures/chainReceipt.js";

const review: ReviewSession = { id: "review", ownerId: "owner", reviewRevision: 1, tokenHash: "private",
  status: "ready_for_wallet_review", plans: [], createdAt: new Date(0).toISOString(), expiresAt: new Date(1000).toISOString(), lastActivityAt: new Date(0).toISOString() };
const request: TransactionRequest = { attemptId: "attempt", reviewSessionId: "review", planId: "plan", reviewRevision: 1,
  account: `0x${"a".repeat(64)}`, transactionDigest: chainReceiptDigest, requestStatus: "awaiting_signature", revision: 0,
  createdAt: new Date(0).toISOString(), updatedAt: new Date(0).toISOString() };

describe("separate preparation, request and chain status", () => {
  it.each(["proposed", "awaiting_wallet", "wallet_connected", "ready_for_wallet_review", "blocked", "refresh_required"] as const)("never calls %s a signing request", (status) => {
    expect(getExecutionPollingStatus({ ...review, status })).toBe(status);
    expect(executionStatusCategory(status)).toBe("user_action_required");
    expect(isFinalSessionStatus(status)).toBe(false);
    expect(isWaitStoppingExecutionStatus(status)).toBe(true);
    expect(isInteractionPendingReviewStatus(status)).toBe(true);
  });
  it.each(["awaiting_signature", "submitting", "awaiting_chain_result", "stopped", "request_failed", "outcome_unknown"] as const)("exposes %s without fabricating execution", (status) => {
    const response = reviewStatusResponse({ session: review, hasReviewInput: false, request: { ...request, requestStatus: status }, walletAvailability: { status: "available", walletRunId: "00000000-0000-4000-8000-000000000001" }, progress: { status: "idle" } });
    expect(response.status).toBe("ready_for_wallet_review"); expect(response.requestStatus).toBe(status);
    expect(response.pollingStatus).toBe(status); expect(response.executionResult).toBeUndefined();
    expect(response).not.toHaveProperty("tokenHash"); expect(response).not.toHaveProperty("ownerId");
  });
  it("preserves completed chain facts independently of later review expiry", () => {
    const execution = { reviewSessionId: "review", attemptId: "attempt", planId: "plan", status: "success" as const, origin: "verified_here" as const,
      txDigest: chainReceiptDigest, chainReceipt: chainReceiptFixture(), recordedAt: new Date(1).toISOString() };
    const response = reviewStatusResponse({ session: { ...review, status: "expired" }, hasReviewInput: false, request: { ...request, requestStatus: "completed", execution }, walletAvailability: { status: "available", walletRunId: "00000000-0000-4000-8000-000000000001" }, progress: { status: "idle" } });
    expect(response.status).toBe("expired"); expect(response.pollingStatus).toBe("completed");
    expect(response.executionResult).toEqual(execution); expect(isWaitStoppingExecutionStatus("completed")).toBe(true);
    expect(isInteractionPendingReviewStatus("completed")).toBe(false);
  });
  it("observes a new review preparation even when a previous request already completed", () => {
    const completed = { ...request, requestStatus: "completed" as const };
    expect(reviewProgress(true, completed, { status: "available", walletRunId: "00000000-0000-4000-8000-000000000001" }, undefined)).toEqual({ status: "waiting" });
    expect(reviewProgress(false, completed, { status: "available", walletRunId: "00000000-0000-4000-8000-000000000001" }, undefined)).toEqual({ status: "idle" });
  });
});

describe("stored observation compatibility", () => {
  const observedAt = new Date(1).toISOString(), failedAt = new Date(2).toISOString();
  it("reads earlier observations unchanged and keeps a lookup failure separate from them", () => {
    // Earlier rows and backups hold the node observation alone.
    expect(storedObservationParts(storedObservationSchema.parse({ kind: "not_found", observedAt }))).toEqual({ observation: { kind: "not_found", observedAt } });
    expect(storedObservationParts(storedObservationSchema.parse({ kind: "not_found", observedAt, lookupFailure: { reason: "result_not_saved", failedAt } })))
      .toEqual({ observation: { kind: "not_found", observedAt }, lookupFailure: { reason: "result_not_saved", failedAt } });
    // A failure without any node observation is not turned into one.
    expect(storedObservationParts(storedObservationSchema.parse({ lookupFailure: { reason: "request_not_checked", failedAt } })))
      .toEqual({ lookupFailure: { reason: "request_not_checked", failedAt } });
    for (const invalid of [{}, { kind: "not_found" }, { observedAt }, { lookupFailure: { reason: "other", failedAt } }, { kind: "not_found", observedAt, extra: 1 }]) {
      expect(storedObservationSchema.safeParse(invalid).success).toBe(false);
    }
    // A failure belongs only to a submitted, unresolved digest.
    const unresolved = { ...request, requestStatus: "outcome_unknown" as const, lookupFailure: { reason: "result_not_saved" as const, failedAt } };
    expect(transactionRequestSchema.safeParse(unresolved).success).toBe(true);
    expect(transactionRequestSchema.safeParse({ ...unresolved, requestStatus: "request_failed" }).success).toBe(false);
  });
});

describe("one attempt-progress classification for status, wait, card and activity reads", () => {
  // One read time; the signing deadline and the initial observation window
  // both end 60 seconds later unless a case moves them.
  const at = new Date("2026-05-11T00:00:00.000Z");
  const later = new Date(at.getTime() + 60_000).toISOString();
  const live = (observationStopped: boolean, lookupReserved: boolean, extra: Record<string, unknown> = {}) =>
    ({ live: { observationStopped, lookupReserved, owned: true, signatureDeadline: later, lookupDeadline: later, ...extra } });
  const available = { status: "available" as const, walletRunId: "00000000-0000-4000-8000-000000000001" };
  it("keeps the recorded status while separating actual work, stopped observation, settlement and unresumable history", () => {
    // Automatic observation continues inside the initial window.
    expect(requestProgress("awaiting_chain_result", live(false, false), at)).toBe("in_progress");
    // Stopped observation with no lookup: a one-time lookup is still possible, nothing runs.
    expect(requestProgress("awaiting_chain_result", live(true, false), at)).toBe("observation_stopped");
    // An explicit lookup after the stop is real current work; an automatic one is not used.
    expect(requestProgress("awaiting_chain_result", { ...live(true, true), lookup: "explicit" }, at)).toBe("in_progress");
    expect(requestProgress("awaiting_chain_result", { ...live(true, true), lookup: "automatic" }, at)).toBe("observation_stopped");
    // A held reservation is settlement only when this owner's lookup is known
    // to have finished; otherwise it is unconfirmed, never running work.
    expect(requestProgress("awaiting_chain_result", { ...live(false, true), lookupFinished: true }, at)).toBe("settlement_pending");
    expect(requestProgress("outcome_unknown", { ...live(true, true), lookupFinished: true }, at)).toBe("settlement_pending");
    expect(requestProgress("awaiting_chain_result", live(false, true), at)).toBe("work_unconfirmed");
    expect(requestProgress("outcome_unknown", live(true, true), at)).toBe("work_unconfirmed");
    // An unknown outcome without a reservation or lookup has no current work to report.
    expect(requestProgress("outcome_unknown", live(true, false), at)).toBeUndefined();
    expect(requestProgress("outcome_unknown", { ...live(true, true), lookup: "explicit" }, at)).toBe("in_progress");
    // An automatic lookup admitted inside the window stays current until it ends.
    expect(requestProgress("outcome_unknown", { ...live(false, true, { lookupDeadline: at.toISOString() }), lookup: "automatic" }, at)).toBe("in_progress");
    // Restored history without a live record does not resume.
    expect(requestProgress("awaiting_signature", {}, at)).toBe("not_resumable");
    expect(requestProgress("awaiting_chain_result", {}, at)).toBe("not_resumable");
    // A stop on approval ends the request itself; the flag is not consulted there.
    expect(requestProgress("awaiting_signature", live(true, false), at)).toBe("in_progress");
    expect(requestProgress("completed", live(false, false), at)).toBeUndefined();
  });
  it("ends waiting at the stage deadline with the stored transition's condition (now >= deadline)", () => {
    const before = new Date(at.getTime() - 1).toISOString(), exact = at.toISOString();
    // Approval: one millisecond before the deadline still waits; at the deadline it does not.
    expect(requestProgress("awaiting_signature", live(false, false, { signatureDeadline: new Date(at.getTime() + 1).toISOString() }), at)).toBe("in_progress");
    expect(requestProgress("awaiting_signature", live(false, false, { signatureDeadline: exact }), at)).toBe("deadline_elapsed");
    expect(requestProgress("awaiting_signature", live(false, false, { signatureDeadline: before }), at)).toBe("deadline_elapsed");
    // The initial observation window uses the lookup deadline, not the signing one.
    expect(requestProgress("awaiting_chain_result", live(false, false, { signatureDeadline: before }), at)).toBe("in_progress");
    expect(requestProgress("awaiting_chain_result", live(false, false, { lookupDeadline: exact }), at)).toBe("deadline_elapsed");
    expect(requestProgress("submitting", live(false, false, { lookupDeadline: before }), at)).toBe("deadline_elapsed");
    // A stopped observation stays stopped after the window; the one-time lookup remains possible.
    expect(requestProgress("awaiting_chain_result", live(true, false, { lookupDeadline: before }), at)).toBe("observation_stopped");
  });
  it("does not report current work that this read cannot confirm", () => {
    // Another owner's record, or a stored-record read without owner facts.
    expect(requestProgress("awaiting_chain_result", live(false, false, { owned: false }), at)).toBe("work_unconfirmed");
    expect(requestProgress("awaiting_signature", live(false, false, { owned: undefined }), at)).toBe("work_unconfirmed");
    // A stored deadline still decides elapsed waiting without owner facts.
    expect(requestProgress("awaiting_signature", live(false, false, { owned: undefined, signatureDeadline: at.toISOString() }), at)).toBe("deadline_elapsed");
    // A recorded chain wait without its observation deadline.
    expect(requestProgress("awaiting_chain_result", live(false, false, { lookupDeadline: null }), at)).toBe("work_unconfirmed");
    // Another owner's finished lookup is not this owner's settlement.
    expect(requestProgress("awaiting_chain_result", { ...live(false, true, { owned: false }), lookupFinished: true }, at)).toBe("work_unconfirmed");
  });
  it.each([
    ["in_progress", "awaiting_chain_result", { status: "waiting" }, "awaiting_chain_result"],
    ["observation_stopped", "awaiting_chain_result", { status: "idle" }, "final"],
    ["settlement_pending", "awaiting_chain_result", { status: "idle" }, "final"],
    ["deadline_elapsed", "awaiting_chain_result", { status: "idle" }, "final"],
    ["deadline_elapsed", "awaiting_signature", { status: "idle" }, "final"],
    ["work_unconfirmed", "awaiting_chain_result", { status: "idle" }, "final"],
    ["not_resumable", "awaiting_signature", { status: "idle" }, "final"],
    ["in_progress", "awaiting_signature", { status: "waiting" }, "non_terminal"]
  ] as const)("a %s %s attempt reports %o and ends a wait only without current work", (progress, status, expected, category) => {
    const current = { ...request, requestStatus: status };
    const workflow = reviewProgress(false, current, available, progress);
    expect(workflow).toEqual(expected);
    expect(executionStatusCategory(status, workflow)).toBe(category);
  });
  it("reports an observed signing outcome whose write is unsaved as settlement, not as an open approval", () => {
    expect(requestProgress("awaiting_signature", { ...live(false, false), signatureOutcomeUnsaved: true }, at)).toBe("settlement_pending");
    expect(requestProgress("awaiting_signature", { ...live(false, false, { owned: false }), signatureOutcomeUnsaved: true }, at)).toBe("work_unconfirmed");
  });
  it.each([
    ["an ended action review input", review, true],
    ["a proposal review", { ...review, status: "proposed" as const, plans: [{ reviewModel: {} }] as unknown as ReviewSession["plans"] }, true],
    ["an open action review input", review, false]
  ] as const)("lists the current status of %s in pollingHint by the same decision as statusCategory", (_name, session, ended) => {
    const response = reviewStatusResponse({ session, hasReviewInput: !ended && session === review, walletAvailability: available, progress: { status: "idle" } });
    const category = ended ? "final" : "user_action_required";
    expect(response.statusCategory).toBe(category);
    expect(response.pollingHint.finalStatuses.includes(session.status)).toBe(ended);
    expect(response.pollingHint.userActionRequiredStatuses.includes(session.status)).toBe(!ended);
    expect(response.pollingHint.waitStoppingStatuses).toContain(session.status);
  });
});

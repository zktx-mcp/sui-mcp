import { connectViewSchema } from "../src/core/session/workflowView.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReviewSession } from "../src/core/action/types.js";
import { reviewProgress, type ReviewSnapshot } from "../src/core/session/status.js";
import type { CardStore } from "../src/core/session/cardSessionStore.js";
import { CardError } from "../src/core/session/cardSessionStore.js";
import type { CardSnapshot } from "../src/core/session/cardSession.js";
import { requestProgress, type TransactionRequest } from "../src/core/session/transactionRequest.js";
import { WaitRequestAbortedError, waitForExecutionResult, waitForWalletConnection, type ReviewStateReader } from "../src/core/session/wait.js";
import { CONNECT_BOUNDARY } from "../src/core/session/workflowView.js";
import { chainReceiptDigest } from "./fixtures/chainReceipt.js";

const review: ReviewSession = { id: "review", ownerId: "owner", reviewRevision: 1, tokenHash: "private",
  status: "ready_for_wallet_review", plans: [], createdAt: new Date(0).toISOString(), expiresAt: new Date(1000).toISOString(), lastActivityAt: new Date(0).toISOString() };
const request: TransactionRequest = { attemptId: "attempt", reviewSessionId: "review", planId: "plan", reviewRevision: 1,
  account: `0x${"a".repeat(64)}`, transactionDigest: chainReceiptDigest, requestStatus: "awaiting_signature", revision: 0,
  createdAt: new Date(0).toISOString(), updatedAt: new Date(0).toISOString() };
const connection: CardSnapshot = { cardId: "card", kind: "connect", state: "ready", revision: 1,
  createdAt: new Date(0).toISOString(), expiresAt: new Date(1000).toISOString(), input: {}, pollAfterMs: 5000, inputRemainingMs: 0,
  data: { kind: "connect", mode: "connect", allowedActions: [], nextStep: { kind: "none" }, actionRemainingMs: 1000, observe: true,
    requestedChains: ["sui:mainnet"],
    operation: { operationId: "00000000-0000-4000-8000-000000000002", cardId: "card", connectionId: "connection", action: "connect", status: "running",
      createdAt: new Date(0).toISOString(), updatedAt: new Date(0).toISOString(), expiresAt: new Date(1000).toISOString(), settlementPending: true },
    walletAvailability: { status: "available", walletRunId: "00000000-0000-4000-8000-000000000001" }, progress: { status: "waiting" }, boundary: CONNECT_BOUNDARY,  } };
const stateReader = (read: () => Promise<ReviewSession | undefined>, readRequest?: () => TransactionRequest) => async (): Promise<ReviewSnapshot | undefined> => {
  const request = readRequest?.(), session = await read();
  const walletAvailability = { status: "available" as const, walletRunId: "00000000-0000-4000-8000-000000000001" };
  return session ? { session, hasReviewInput: false, request, walletAvailability,
    progress: reviewProgress(false, request, walletAvailability,
      // The current owner still waits before the stage deadline.
      request ? requestProgress(request.requestStatus, { live: { observationStopped: false, lookupReserved: false, owned: true,
        signatureDeadline: "9999-12-31T00:00:00.000Z", lookupDeadline: "9999-12-31T00:00:00.000Z" } }, new Date()) : undefined) } : undefined;
};
const cardStore = (read: () => Promise<CardSnapshot>) => ({ readWalletOperation: async () => {
  const card = await read(), data = connectViewSchema.parse(card.data);
  return { card, operation: data.operation ?? null, walletAvailability: data.walletAvailability, evaluatedAt: card.createdAt };
} }) as unknown as CardStore;
afterEach(() => vi.useRealTimers());

describe("bounded stored-state waits", () => {
  it("does not wait for user preparation or claim that it is already signing", async () => {
    await expect(waitForExecutionResult(stateReader(async () => review), "review")).resolves.toMatchObject({ waitOutcome: "status_reached", status: "ready_for_wallet_review", request: undefined });
  });
  it("reads the same attempt until its local request ends, without inventing a chain result", async () => {
    vi.useFakeTimers(); let current = request;
    const wait = waitForExecutionResult(stateReader(async () => review, () => current), "review", { timeoutMs: 4000 });
    current = { ...request, requestStatus: "request_failed" };
    await vi.advanceTimersByTimeAsync(3000);
    await expect(wait).resolves.toMatchObject({ waitOutcome: "status_reached", status: "request_failed", request: { attemptId: "attempt" } });
    expect(vi.getTimerCount()).toBe(0);
  });
  it("keeps the original attempt after a later revision becomes current", async () => {
    let current = request, original = request;
    const ids: Array<string | undefined> = [];
    const result = await waitForExecutionResult(async (_id, _now, purpose) => {
      const fixed = purpose.attemptId;
      ids.push(fixed);
      return stateReader(async () => review, () => fixed === request.attemptId ? original : current)();
    }, review.id, { sleep: async () => {
      original = { ...request, requestStatus: "stopped" };
      current = { ...request, attemptId: "replacement", reviewRevision: 2, requestStatus: "request_failed" };
    } });
    expect(ids).toEqual([undefined, request.attemptId]);
    expect(result.request).toEqual(original);
  });
  it("resolves concurrent observers from the same stored request", async () => {
    vi.useFakeTimers(); let current = request;
    const options = { timeoutMs: 4000 };
    const first = waitForExecutionResult(stateReader(async () => review, () => current), "review", options);
    const second = waitForExecutionResult(stateReader(async () => review, () => current), "review", options);
    current = { ...request, requestStatus: "outcome_unknown" };
    await vi.advanceTimersByTimeAsync(3000);
    for (const wait of [first, second]) await expect(wait).resolves.toMatchObject({ status: "outcome_unknown" });
    expect(vi.getTimerCount()).toBe(0);
  });
  it("rejects a changed binding even with the same attempt ID", async () => {
    let current = request;
    await expect(waitForExecutionResult(stateReader(async () => review, () => current), review.id, {
      sleep: async () => { current = { ...request, account: `0x${"b".repeat(64)}`, requestStatus: "stopped" }; }
    })).rejects.toMatchObject({ code: "session_mismatch" });
  });
  // The end of a running lookup, with nothing new to start, wakes the wait
  // for one settle-only read; that read never starts or joins a lookup.
  it("settles once after the running lookup ends instead of starting another lookup", async () => {
    vi.useFakeTimers(); let current: TransactionRequest = { ...request, requestStatus: "awaiting_chain_result" };
    let finish!: (value: boolean) => void;
    const ended = new Promise<boolean>(resolve => { finish = resolve; });
    const read = vi.fn<ReviewStateReader>(stateReader(async () => review, () => current)), lookupEnded = vi.fn(() => ended);
    const wait = waitForExecutionResult(read, "review", { timeoutMs: 10_000, lookupEnded });
    await vi.advanceTimersByTimeAsync(0);
    expect(read).toHaveBeenCalledOnce(); expect(lookupEnded).toHaveBeenCalledWith("attempt");
    current = { ...request, requestStatus: "outcome_unknown" };
    finish(true); await vi.advanceTimersByTimeAsync(0);
    await expect(wait).resolves.toMatchObject({ waitOutcome: "status_reached", status: "outcome_unknown" });
    expect(read.mock.calls.map(call => call[2].kind)).toEqual(["wait_regular", "settle_only"]); expect(vi.getTimerCount()).toBe(0);
  });
  // The read at the wait's own end only settles, also when the end and the
  // regular read fall together and when the wait resumes after its end.
  it.each([
    ["the timeout equals the interval", 3000, undefined],
    ["the wait resumes after its timeout", 10_000, async () => { vi.setSystemTime(Date.now() + 10_500); }]
  ] as const)("only settles when %s", async (_case, timeoutMs, sleep) => {
    vi.useFakeTimers();
    const read = vi.fn<ReviewStateReader>(stateReader(async () => review, () => ({ ...request, requestStatus: "awaiting_chain_result" })));
    const wait = waitForExecutionResult(read, "review", { timeoutMs, ...(sleep ? { sleep } : {}) });
    await vi.advanceTimersByTimeAsync(timeoutMs);
    await expect(wait).resolves.toMatchObject({ waitOutcome: "timed_out" });
    // The regular read carries the wait's end; the settle-only read has none to apply.
    expect(read.mock.calls.map(call => call[2])).toEqual([
      { kind: "wait_regular", attemptId: undefined, limits: { observeUntil: expect.any(Number), signal: undefined } },
      { kind: "settle_only", attemptId: "attempt" }]);
  });
  it("ends a wait on host abort while a running lookup has not ended", async () => {
    vi.useFakeTimers(); const controller = new AbortController();
    const wait = waitForExecutionResult(stateReader(async () => review, () => ({ ...request, requestStatus: "awaiting_chain_result" })), "review",
      { signal: controller.signal, lookupEnded: () => new Promise<boolean>(() => {}) });
    const rejection = expect(wait).rejects.toBeInstanceOf(WaitRequestAbortedError);
    await vi.advanceTimersByTimeAsync(0); controller.abort(); await rejection;
    expect(vi.getTimerCount()).toBe(0);
  });
  it("times out wallet observation without cancelling or reconnecting", async () => {
    vi.useFakeTimers(); const read = vi.fn(async () => connection);
    const wait = waitForWalletConnection(cardStore(read), "card", { timeoutMs: 100 });
    await vi.advanceTimersByTimeAsync(100);
    await expect(wait).resolves.toMatchObject({ waitOutcome: "timed_out", card: { state: "ready", data: { operation: { status: "running" } } } });
    expect(read).toHaveBeenCalledTimes(2); expect(vi.getTimerCount()).toBe(0);
  });
  it("returns immediately for an unsubmitted connection card", async () => {
    await expect(waitForWalletConnection(cardStore(async () => ({ ...connection, state: "ready", data: { ...connection.data as object, operation: undefined, observe: false } })), "card"))
      .resolves.toMatchObject({ waitOutcome: "status_reached", card: { state: "ready" } });
  });
  it.each(["connection", "request"] as const)("cleans the %s wait on host abort", async (kind) => {
    vi.useFakeTimers(); const controller = new AbortController();
    const wait = kind === "connection" ? waitForWalletConnection(cardStore(async () => connection), "card", { signal: controller.signal }) :
      waitForExecutionResult(stateReader(async () => review, () => request), "review", { signal: controller.signal });
    const rejection = expect(wait).rejects.toBeInstanceOf(WaitRequestAbortedError);
    await vi.advanceTimersByTimeAsync(0); controller.abort(); await rejection;
    expect(vi.getTimerCount()).toBe(0);
  });
  it("does not read after an already aborted host request", async () => {
    const controller = new AbortController(); controller.abort(); const read = vi.fn(async () => connection);
    await expect(waitForWalletConnection(cardStore(read), "card", { signal: controller.signal })).rejects.toBeInstanceOf(WaitRequestAbortedError);
    expect(read).not.toHaveBeenCalled();
  });
  it("reports a removed review instead of endlessly polling", async () => {
    vi.useFakeTimers(); let current: ReviewSession | undefined = review;
    const wait = waitForExecutionResult(stateReader(async () => current, () => request), "review");
    const rejection = expect(wait).rejects.toMatchObject({ code: "session_not_found", details: { reason: "session_removed_during_wait" } });
    await vi.advanceTimersByTimeAsync(0); current = undefined; await vi.advanceTimersByTimeAsync(3000); await rejection;
    expect(vi.getTimerCount()).toBe(0);
  });
  it("stops wallet waits if the card is removed", async () => {
    vi.useFakeTimers(); const read = vi.fn(async () => connection);
    const wait = waitForWalletConnection(cardStore(read), "card"); const rejection = expect(wait).rejects.toBeInstanceOf(CardError);
    await vi.advanceTimersByTimeAsync(0); read.mockRejectedValueOnce(new CardError("Saved card data is unavailable."));
    await vi.advanceTimersByTimeAsync(5000); await rejection; expect(vi.getTimerCount()).toBe(0);
  });
  it("cleans up a request wait if a later store read fails", async () => {
    vi.useFakeTimers(); const read = vi.fn(async () => review);
    const wait = waitForExecutionResult(stateReader(read, () => request), "review"); const rejection = expect(wait).rejects.toThrow("read failed");
    await vi.advanceTimersByTimeAsync(0); read.mockRejectedValueOnce(new Error("read failed")); await vi.advanceTimersByTimeAsync(3000);
    await rejection; expect(vi.getTimerCount()).toBe(0);
  });
});

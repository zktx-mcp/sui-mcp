import { toBase58 } from "@mysten/sui/utils";
import { afterEach, expect, it, vi } from "vitest";
import { computeSmokeReview, smokeReviewFailure, SmokeReviewConfigError, SmokeReviewVerificationError } from "../src/runtime/smokeReview.js";
import { walletWorkflowFixture } from "./fixtures/walletWorkflow.js";
import { BUILD_CHAIN, validityExpiration } from "./fixtures/deepbookBuildClient.js";
import { deepbookDisplayQuote } from "./fixtures/deepbookQuote.js";
import { findForbiddenMcpFields } from "../src/core/action/forbiddenFields.js";
import { verifyInstalledMinimum } from "../src/adapters/reviewAdapters.js";
import { validateSupportedAdapterLifecycle } from "../src/adapters/adapterLifecycleValidators.js";
import { DEEPBOOK_REVIEW_QUOTE_STALE_AFTER_MS } from "../src/adapters/deepbook/deepbookQuotePolicy.js";
import { LocalSessionStore, type SessionStore } from "../src/core/session/sessionStore.js";

// Passes through to the real review computation. It only lets a test move the
// fixture clock after the computation returns and before the review is stored.
const hooks = vi.hoisted(() => ({ afterComputation: undefined as (() => void) | undefined }));
vi.mock("../src/core/review/reviewComputation.js", async (original) => {
  const actual = await original<typeof import("../src/core/review/reviewComputation.js")>();
  return { ...actual, computeReviewStateWithPrivateArtifacts: async (...args: Parameters<typeof actual.computeReviewStateWithPrivateArtifacts>) => {
    const computed = await actual.computeReviewStateWithPrivateArtifacts(...args);
    hooks.afterComputation?.();
    return computed;
  } };
});
afterEach(() => { hooks.afterComputation = undefined; });

const swapEnv = { SUI_MCP_SMOKE_SWAP_PROTOCOL: "deep", SUI_MCP_SMOKE_SWAP_FROM_SYMBOL: "SUI", SUI_MCP_SMOKE_SWAP_TO_SYMBOL: "USDC", SUI_MCP_SMOKE_SWAP_AMOUNT_DISPLAY: "1" };
type Fixture = Awaited<ReturnType<typeof walletWorkflowFixture>>;

async function smokeFixture(options?: Parameters<typeof walletWorkflowFixture>[0]): Promise<Fixture> {
  const f = await walletWorkflowFixture(options);
  await f.run(() => f.activity.upsertAccount(f.account, "review_record", f.now()));
  return f;
}
function smokeReview(f: Fixture, sessions: SessionStore = f.sessions) {
  return f.run(() => computeSmokeReview({ env: swapEnv, account: f.account, sessions, computation: f.computation, clock: f.now }));
}
// Runs `action` immediately before the smoke's one read-back through the real store.
function beforeReadBack(f: Fixture, action: (reviewSessionId: string) => void): void {
  const read = f.sessions.getReviewSession.bind(f.sessions);
  vi.spyOn(f.sessions, "getReviewSession").mockImplementationOnce(async (id, clock) => { action(id); return read(id, clock); });
}
async function verificationFailure(f: Fixture, run: Promise<unknown>) {
  const error = await run.then(() => undefined, (caught: unknown) => caught);
  expect(error).toBeInstanceOf(SmokeReviewVerificationError);
  const summary = smokeReviewFailure(error, "review_verification_failed");
  expect(JSON.stringify(summary)).not.toContain(f.account);
  expect(f.sign).not.toHaveBeenCalled(); expect(f.submit).not.toHaveBeenCalled();
  return summary;
}
const deleteMaterial = (f: Fixture) => (reviewSessionId: string) =>
  f.activity.createTransactionMaterialStore().deleteReviewSessionTransactionMaterials(reviewSessionId);

it("runs optional review with actual core/storage while using an explicit temporary read context", async () => {
  const f = await smokeFixture();
  try {
    const result = await smokeReview(f);
    expect(result).toMatchObject({ status: "completed", reviewReady: true, reviewStatus: "ready_for_wallet_review", reviewDataEmitted: true,
      persistedReview: "read_back_unchanged", readBackAt: f.now().toISOString(), missingStages: [], failedCheckIds: [],
      funding: { gasMode: "coin_objects", expirationKind: "none" } });
    expect(findForbiddenMcpFields(result)).toEqual([]);
    expect(f.connect).not.toHaveBeenCalled(); expect(f.sign).not.toHaveBeenCalled(); expect(f.submit).not.toHaveBeenCalled();
    const [listed] = await f.run(() => f.sessions.listReviewSessions(f.now));
    expect(listed).toMatchObject({ status: "ready_for_wallet_review", account: f.account });
  } finally { f.close(); }
});

it("reports a node-resolved Validity expiration by shape only after the stored review reads back", async () => {
  const f = await smokeFixture({ addressBalance: true,
    nodeExpiration: validityExpiration({ chain: BUILD_CHAIN, nonce: 4_000_000_000, allowedProposers: { epoch: 1n, proposers: [0, 3] } }) });
  try {
    const result = await smokeReview(f);
    expect(result).toMatchObject({ status: "completed", reviewReady: true, persistedReview: "read_back_unchanged", failedCheckIds: [],
      funding: { gasMode: "address_balance", expirationKind: "validity", allowedProposers: "present" } });
    // Only the expiration shape is reported, never its window, nonce or proposer indices.
    const text = JSON.stringify(result);
    for (const privateValue of ["4000000000", BUILD_CHAIN, "minEpoch", "[0,3]"]) expect(text).not.toContain(privateValue);
    expect(f.sign).not.toHaveBeenCalled(); expect(f.submit).not.toHaveBeenCalled();
  } finally { f.close(); }
});

it("separates a completed smoke run from review readiness when the review is blocked", async () => {
  const f = await smokeFixture({ addressBalance: true, nodeExpiration: validityExpiration({ chain: toBase58(new Uint8Array(32).fill(1)) }) });
  try {
    const result = await smokeReview(f);
    expect(result).toMatchObject({ status: "completed", reviewReady: false, reviewStatus: "blocked", blockedReason: "network_mismatch",
      reviewDataEmitted: false, persistedReview: "read_back_unchanged" });
    expect(result.status === "completed" && result.failedCheckIds).toContain("transaction_funding_chain_mismatch");
    expect(f.sign).not.toHaveBeenCalled(); expect(f.submit).not.toHaveBeenCalled();
  } finally { f.close(); }
});

it("fails the store stage when the session store cannot keep the review's transaction material", async () => {
  const f = await smokeFixture();
  try {
    // The composition defect this smoke check exists to catch: a session store
    // built without the material store the review computation writes to.
    const detached = new LocalSessionStore({ verifySwapMinimum: verifyInstalledMinimum, now: f.now, activityStore: f.activity,
      sessions: f.activity.createSessionRecordStore(), artifacts: f.activity.createPrivateReviewArtifactStore(),
      logger: { error() {} }, validateAdapterLifecycle: validateSupportedAdapterLifecycle });
    const run = smokeReview(f, detached);
    await expect(run).rejects.toHaveProperty("cause");
    expect(await verificationFailure(f, run)).toEqual({ status: "failed", errorCategory: "review_verification_failed",
      verificationStage: "store", materialDeadlineReached: false });
  } finally { f.close(); }
});

it.each(["revision", "session", "plan"] as const)("fails the compare stage when the stored review returns a different %s", async (mismatch) => {
  const f = await smokeFixture();
  try {
    const read = f.sessions.getReviewSession.bind(f.sessions);
    vi.spyOn(f.sessions, "getReviewSession").mockImplementation(async (...args: Parameters<typeof read>) => {
      const session = await read(...args);
      if (!session) return undefined;
      if (mismatch === "session") return { ...session, id: "other-session" };
      if (mismatch === "plan") return { ...session, plans: session.plans.map(plan => ({ ...plan, id: "other-plan" })) };
      return { ...session, reviewRevision: session.reviewRevision + 1 };
    });
    expect(await verificationFailure(f, smokeReview(f))).toMatchObject({ verificationStage: "compare", materialDeadlineReached: false });
  } finally { f.close(); }
});

it("reports a failed store read without inventing a material deadline for a review with no quote", async () => {
  const f = await smokeFixture();
  try {
    f.quote.mockRejectedValueOnce(new Error("Quote source unavailable"));
    vi.spyOn(f.sessions, "inspectReview").mockRejectedValueOnce(new Error("Database read failed"));
    expect(await verificationFailure(f, smokeReview(f))).toEqual({ status: "failed", errorCategory: "review_verification_failed", verificationStage: "read" });
  } finally { f.close(); }
});

it("stores and re-reads a quote that had already expired when the review was computed as refresh-required", async () => {
  const f = await smokeFixture();
  try {
    f.quote.mockImplementation(async () => deepbookDisplayQuote({
      fetchedAt: new Date(f.now().getTime() - DEEPBOOK_REVIEW_QUOTE_STALE_AFTER_MS).toISOString() }));
    const result = await smokeReview(f);
    expect(result).toMatchObject({ status: "completed", reviewReady: false, reviewStatus: "refresh_required", refreshReason: "quote_stale",
      reviewDataEmitted: false, persistedReview: "read_back_unchanged" });
    expect(result).not.toHaveProperty("funding");
    expect(f.sign).not.toHaveBeenCalled(); expect(f.submit).not.toHaveBeenCalled();
  } finally { f.close(); }
});

it("fails the store stage when the material deadline passes after computation and before storage", async () => {
  const f = await smokeFixture();
  try {
    hooks.afterComputation = () => f.advance(DEEPBOOK_REVIEW_QUOTE_STALE_AFTER_MS);
    expect(await verificationFailure(f, smokeReview(f))).toEqual({ status: "failed", errorCategory: "review_verification_failed",
      verificationStage: "store", materialDeadlineReached: true });
  } finally { f.close(); }
});

it("is ready when read back 1 ms before the material deadline", async () => {
  const f = await smokeFixture();
  try {
    const deadline = f.now().getTime() + DEEPBOOK_REVIEW_QUOTE_STALE_AFTER_MS;
    beforeReadBack(f, () => f.advance(DEEPBOOK_REVIEW_QUOTE_STALE_AFTER_MS - 1));
    expect(await smokeReview(f)).toMatchObject({ status: "completed", reviewReady: true, reviewStatus: "ready_for_wallet_review",
      persistedReview: "read_back_unchanged", readBackAt: new Date(deadline - 1).toISOString() });
  } finally { f.close(); }
});

it("uses the SQLite decision time when the deadline falls between inspection and finalization", async () => {
  const f = await smokeFixture();
  try {
    beforeReadBack(f, () => f.advance(DEEPBOOK_REVIEW_QUOTE_STALE_AFTER_MS - 1));
    const inspect = f.sessions.inspectReview.bind(f.sessions);
    vi.spyOn(f.sessions, "inspectReview").mockImplementationOnce(async (...args) => {
      const candidate = await inspect(...args);
      f.advance(1);
      return candidate;
    });
    expect(await verificationFailure(f, smokeReview(f))).toEqual({ status: "failed", errorCategory: "review_verification_failed",
      verificationStage: "compare", materialDeadlineReached: true });
    const [session] = await f.run(() => f.sessions.listReviewSessions(f.now));
    expect(session).toMatchObject({ status: "refresh_required", reviewState: { refreshReason: "review_evidence_stale" } });
  } finally { f.close(); }
});

it.each([
  ["before", 0, false],
  ["after", DEEPBOOK_REVIEW_QUOTE_STALE_AFTER_MS, true]
] as const)("fails verification when stored transaction material is lost %s the material deadline", async (_when, elapsed, reached) => {
  const f = await smokeFixture();
  try {
    // Loss is never excused by the deadline, and the deadline observation does
    // not claim the loss was caused by expiry.
    beforeReadBack(f, (id) => { deleteMaterial(f)(id); f.advance(elapsed); });
    expect(await verificationFailure(f, smokeReview(f))).toEqual({ status: "failed", errorCategory: "review_verification_failed",
      verificationStage: "compare", materialDeadlineReached: reached });
  } finally { f.close(); }
});

it("skips absent optional inputs and rejects partial or unsupported protocol choices before session creation", async () => {
  const f = await walletWorkflowFixture();
  try {
    const run = (env: NodeJS.ProcessEnv) => f.run(() => computeSmokeReview({ env, account: f.account, sessions: f.sessions, computation: f.computation, clock: f.now }));
    expect(await run({})).toMatchObject({ status: "not_run", notRunReason: "missing_env" });
    for (const env of [{ SUI_MCP_SMOKE_SWAP_AMOUNT_DISPLAY: "1" }, { ...swapEnv, SUI_MCP_SMOKE_SWAP_PROTOCOL: "unknown" }]) {
      const error = await run(env).then(() => undefined, (caught: unknown) => caught);
      expect(error).toBeInstanceOf(SmokeReviewConfigError);
      expect(smokeReviewFailure(error, "config_error")).toEqual({ status: "failed", errorCategory: "config_error" });
    }
    expect(await f.run(() => f.sessions.listReviewSessions(f.now))).toEqual([]);
    expect(f.connect).not.toHaveBeenCalled(); expect(f.sign).not.toHaveBeenCalled();
  } finally { f.close(); }
});

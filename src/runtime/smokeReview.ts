import { isDeepStrictEqual } from "node:util";
import { INTENT_PLAN_FACTORIES, resolveIntentPlanFactory, swapIntentInputSchema } from "../adapters/intentPlanFactories.js";
import type { TransactionFundingEvidence } from "../core/action/transactionFunding.js";
import type { BlockedReason, RefreshReason, ReviewSession, ReviewState } from "../core/action/types.js";
import { computeReviewStateWithPrivateArtifacts, type ReviewComputationDeps } from "../core/review/reviewComputation.js";
import type { SessionStore } from "../core/session/sessionStore.js";

export class SmokeReviewConfigError extends Error {}

/** The session-store step that failed: storing the computed review, reading it
 * back, or comparing the read-back review with the stored one. */
export type SmokeReviewVerificationStage = "store" | "read" | "compare";

/** The computed review could not be stored, or did not read back unchanged
 * through the session store's verified read. This is a check failure, not a
 * transaction condition such as insufficient balance.
 * `materialDeadlineReached` is set only when both the quote deadline bound to the
 * transaction material and the time the failed step actually received are known.
 * It is an observation, not a cause: missing material and an elapsed deadline
 * can coexist and produce the same stored outcome. */
export class SmokeReviewVerificationError extends Error {
  constructor(
    readonly stage: SmokeReviewVerificationStage,
    readonly materialDeadlineReached: boolean | undefined,
    message: string,
    options?: ErrorOptions
  ) {
    super(message, options);
    this.name = "SmokeReviewVerificationError";
  }
}

const requiredSwapInputs = ["SUI_MCP_SMOKE_SWAP_PROTOCOL", "SUI_MCP_SMOKE_SWAP_FROM_SYMBOL", "SUI_MCP_SMOKE_SWAP_TO_SYMBOL", "SUI_MCP_SMOKE_SWAP_AMOUNT_DISPLAY"] as const;

export type SmokeReviewNotRun = { status: "not_run"; notRunReason: "missing_env"; requiredEnv: string[] };
export type SmokeReviewCompleted = {
  status: "completed";
  reviewReady: boolean;
  reviewStatus: ReviewState["status"];
  blockedReason?: BlockedReason | undefined;
  refreshReason?: RefreshReason | undefined;
  completedStageCount: number;
  missingStages: string[];
  reviewDataEmitted: boolean;
  persistedReview: "read_back_unchanged";
  // The decision time the session store used for the read-back. Readiness is
  // a fact at this time only, not current approval authority.
  readBackAt?: string;
  funding?: {
    gasMode: TransactionFundingEvidence["gasMode"];
    expirationKind: TransactionFundingEvidence["expiration"]["kind"];
    allowedProposers?: "present" | "absent";
  };
  failedCheckIds: string[];
};
export type SmokeReviewResult = SmokeReviewNotRun | SmokeReviewCompleted;
/** The review step was attempted and threw. Never carries the error object,
 * its message or cause. */
export type SmokeReviewFailure = {
  status: "failed";
  errorCategory: string;
  verificationStage?: SmokeReviewVerificationStage;
  materialDeadlineReached?: boolean;
};

export function smokeReviewFailure(error: unknown, errorCategory: string): SmokeReviewFailure {
  if (!(error instanceof SmokeReviewVerificationError)) return { status: "failed", errorCategory };
  return { status: "failed", errorCategory, verificationStage: error.stage,
    ...(error.materialDeadlineReached === undefined ? {} : { materialDeadlineReached: error.materialDeadlineReached }) };
}

/** Optional read-only review computation. This never establishes a wallet
 * connection; the caller supplies known-account history in a temporary database.
 * `status: "completed"` means the computation ran and its stored result read back
 * unchanged; only `reviewReady: true` means the review reached
 * `ready_for_wallet_review` with transaction review data. */
export async function computeSmokeReview(options: {
  env: NodeJS.ProcessEnv; account: string; sessions: SessionStore; computation: ReviewComputationDeps; clock?: () => Date;
}): Promise<SmokeReviewResult> {
  const { env, sessions, computation, account } = options;
  const rawSlippage = env.SUI_MCP_SMOKE_SWAP_MAX_SLIPPAGE_BPS;
  if (rawSlippage !== undefined && (!Number.isInteger(Number(rawSlippage)) || Number(rawSlippage) < 1)) {
    throw new SmokeReviewConfigError("SUI_MCP_SMOKE_SWAP_MAX_SLIPPAGE_BPS must be a positive integer.");
  }
  const missing = requiredSwapInputs.filter((name) => env[name] === undefined);
  if (missing.length === requiredSwapInputs.length) return { status: "not_run", notRunReason: "missing_env", requiredEnv: [...requiredSwapInputs] };
  if (missing.length) throw new SmokeReviewConfigError(`Partial account-bound swap smoke configuration; missing: ${missing.join(", ")}`);
  // Preserve the utility's existing 50 bps CLI default; it is not a product
  // recommendation or a silently selected protocol/settlement asset.
  const parsed = swapIntentInputSchema.safeParse({ type: "swap", protocol: env.SUI_MCP_SMOKE_SWAP_PROTOCOL,
    from: { symbol: env.SUI_MCP_SMOKE_SWAP_FROM_SYMBOL, amount: env.SUI_MCP_SMOKE_SWAP_AMOUNT_DISPLAY },
    to: { symbol: env.SUI_MCP_SMOKE_SWAP_TO_SYMBOL }, maxSlippageBps: Number(env.SUI_MCP_SMOKE_SWAP_MAX_SLIPPAGE_BPS ?? "50") });
  if (!parsed.success) throw new SmokeReviewConfigError("The optional swap smoke inputs are invalid.");
  const { protocol, ...intent } = parsed.data;
  const resolution = resolveIntentPlanFactory(INTENT_PLAN_FACTORIES, "swap", protocol);
  if (resolution.status !== "resolved") throw new SmokeReviewConfigError("SUI_MCP_SMOKE_SWAP_PROTOCOL must select a supported swap adapter.");
  const clock = options.clock ?? (() => new Date());
  const now = clock(), plan = resolution.factory.createPlan(intent, now);
  const created = await sessions.createReviewSession([plan], now);
  await sessions.recordWalletConnected(created.session.id, account, now);
  const computed = await computeReviewStateWithPrivateArtifacts({ reviewSessionId: created.session.id, plan, account, clock }, computation);

  // Only the material's own quote deadline and the times actually supplied to the
  // session store are compared; no clock is read to explain a failure.
  const materialDeadline = computed.privateArtifacts?.transactionMaterial?.expiresAt;
  const deadlineReached = (at: Date | undefined) =>
    materialDeadline === undefined || at === undefined ? undefined : at.getTime() >= Date.parse(materialDeadline);
  const storedAt = clock();
  let stored: ReviewSession;
  try {
    stored = await sessions.recordReviewStateWithArtifacts(created.session.id, computed.state, computed.privateArtifacts, storedAt);
  } catch (error) {
    throw new SmokeReviewVerificationError("store", deadlineReached(storedAt),
      "The computed review could not be stored through the session store.", { cause: error });
  }
  // The store may read the clock more than once; its last reading is the decision time.
  const readBack: { at?: Date } = {};
  const readClock = () => (readBack.at = clock());
  let reread: ReviewSession | undefined;
  try {
    // The product's ordinary read path re-verifies stored private evidence
    // against the stored transaction material before returning the review.
    reread = await sessions.getReviewSession(created.session.id, readClock);
  } catch (error) {
    throw new SmokeReviewVerificationError("read", deadlineReached(readBack.at),
      "The stored review could not be read back through the session store.", { cause: error });
  }
  if (!reread) {
    throw new SmokeReviewVerificationError("read", deadlineReached(readBack.at),
      "The stored review was not found when read back through the session store.");
  }
  const reviewData = reread.reviewState?.transactionReviewData;
  const materialDigest = computed.privateArtifacts?.transactionMaterialDigest?.transactionDigest;
  if (stored.id !== created.session.id || reread.id !== stored.id || reread.status !== stored.status ||
      reread.reviewRevision !== stored.reviewRevision || reread.account !== account || !isDeepStrictEqual(reread.plans, stored.plans) ||
      reread.reviewState?.reviewSessionId !== reread.id || reread.reviewState.planId !== plan.id ||
      reread.reviewState.status !== reread.status || !isDeepStrictEqual(reread.reviewState, stored.reviewState) ||
      (reviewData !== undefined && reviewData.reviewedTransactionDigest !== materialDigest)) {
    throw new SmokeReviewVerificationError("compare", deadlineReached(readBack.at),
      "The stored review did not read back with the same review state, account and transaction digest.");
  }
  const state = reread.reviewState;
  const funding = computed.privateArtifacts?.transactionObjectOwnership?.funding;
  return { status: "completed", reviewReady: reread.status === "ready_for_wallet_review" && reviewData !== undefined,
    reviewStatus: state.status, blockedReason: state.blockedReason, refreshReason: state.refreshReason,
    completedStageCount: state.adapterLifecycle?.completedStages.length ?? 0,
    missingStages: state.adapterLifecycle?.missingStages ?? [],
    reviewDataEmitted: reviewData !== undefined,
    persistedReview: "read_back_unchanged",
    ...(readBack.at ? { readBackAt: readBack.at.toISOString() } : {}),
    // Transaction shape only: no bytes, object references, balances or nonce.
    ...(funding ? { funding: { gasMode: funding.gasMode, expirationKind: funding.expiration.kind,
      ...(funding.expiration.kind === "validity" ? { allowedProposers: funding.expiration.allowedProposers ? "present" as const : "absent" as const } : {}) } } : {}),
    failedCheckIds: state.checks.filter((check) => check.status === "fail").map((check) => check.id) };
}

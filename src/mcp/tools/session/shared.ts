import { orderCheckSchema } from "../../../core/action/predictOrderHistory.js";
import type { McpServerDeps } from "../../server.js";
import type { ReviewSnapshot } from "../../../core/session/status.js";
import { walletObservationSchema } from "../../../core/session/walletRuntime.js";
import { walletAvailabilitySchema, workflowProgressSchema, walletUnavailable } from "../../../core/session/walletConnection.js";
import { z } from "zod";
import { actionPlanSchema, executionPollingStatusSchema, internalSessionStatusSchema, reviewStateOutputSchema } from "../../../core/action/schemas.js";
import { EXECUTION_STATUS_CATEGORIES, LookupSettlementError, REVIEW_KINDS } from "../../../core/session/status.js";
import { REQUEST_PROGRESS, transactionExecutionSummarySchema, transactionRequestSchema, transactionRequestStatusSchema } from "../../../core/session/transactionRequest.js";
import { DEFAULT_WAIT_TIMEOUT_MS, MAX_WAIT_TIMEOUT_MS } from "../../../core/session/wait.js";
import type { ReviewReadPurpose } from "../../../core/session/walletWorkflow.js";

export const INTERACTION_STATUS_LIMIT = 5;
export function executionPollingHintSchema() {
  return z.object({ nonTerminalStatuses: z.array(executionPollingStatusSchema), waitStoppingStatuses: z.array(executionPollingStatusSchema),
    finalStatuses: z.array(executionPollingStatusSchema), userActionRequiredStatuses: z.array(executionPollingStatusSchema),
    recommendedIntervalSeconds: z.number().int().positive() });
}
export function executionStatusCategorySchema() { return z.enum(EXECUTION_STATUS_CATEGORIES); }
export const timeoutInputSchema = z.number().int().min(1).max(MAX_WAIT_TIMEOUT_MS).default(DEFAULT_WAIT_TIMEOUT_MS).optional();
export function waitExecutionInputSchema() { return { reviewSessionId: z.string().min(1), timeoutMs: timeoutInputSchema }; }
export const reviewStatusResponseShape = {
  orderReviewIssue: z.string().optional(), orderCheck: orderCheckSchema.optional(),
  connectionReconciliationRequired: z.literal(true).optional(), lookupIssue: z.string().optional(),
  walletAvailability: walletAvailabilitySchema, walletObservation: walletObservationSchema.optional(), progress: workflowProgressSchema,
  reviewSessionId: z.string(), status: internalSessionStatusSchema, reviewRevision: z.number().int().nonnegative(),
  account: z.string().optional(), plans: z.array(actionPlanSchema), reviewState: reviewStateOutputSchema.optional(),
  pollingStatus: executionPollingStatusSchema, statusCategory: executionStatusCategorySchema(), pollingHint: executionPollingHintSchema(),
  reviewKind: z.enum(REVIEW_KINDS),
  expiresAt: z.string(), lastActivityAt: z.string(), attemptId: z.string().optional(), requestStatus: transactionRequestStatusSchema.optional(),
  // Whether work for the recorded status still continues here; see REQUEST_PROGRESS.
  requestProgress: z.enum(REQUEST_PROGRESS).optional(),
  request: transactionRequestSchema.optional(), executionResult: transactionExecutionSummarySchema.optional()
};
export function latest<T extends { lastActivityAt: string }>(items: T[]) {
  const sorted = [...items].sort((left, right) => right.lastActivityAt.localeCompare(left.lastActivityAt));
  return { limit: INTERACTION_STATUS_LIMIT, items: sorted.slice(0, INTERACTION_STATUS_LIMIT), truncated: sorted.length > INTERACTION_STATUS_LIMIT };
}

// Runtime workflows own reconciliation/observation. A server without a wallet
// workflow can still expose ordinary preparation facts, with explicit absence.
// `purpose` is fixed by the registered tool that calls this (see ReviewReadPurpose).
export async function readCurrentReview(deps: Pick<McpServerDeps, "workflow" | "sessions">, id: string,
  purpose: ReviewReadPurpose): Promise<ReviewSnapshot | undefined> {
  if (deps.workflow) {
    try { return await deps.workflow.readReview(id, purpose); }
    catch (error) {
      if (error instanceof LookupSettlementError) return error.snapshot;
      throw error;
    }
  }
  const session = await deps.sessions.getReviewSession(id);
  return session ? { session, hasReviewInput: false, walletAvailability: walletUnavailable("initialization_failed"), progress: { status: "idle" } } : undefined;
}

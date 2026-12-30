import { walletChainsSchema } from "../../../core/session/chainAccounts.js";
import { walletAvailabilitySchema, workflowProgressSchema, walletUnavailable } from "../../../core/session/walletConnection.js";
import { walletObservationSchema } from "../../../core/session/walletRuntime.js";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { activeAccountResponse, activeAccountResponseSchema } from "../../activeAccountResponse.js";
import type { McpServerDeps } from "../../server.js";
import { errorToolResult, okToolResult } from "../../result.js";
import { noParamsInputSchema, successOutputSchema } from "../../schemas.js";
import { activityStoreToolError, sessionStoreToolError } from "../../toolErrors.js";
import { TOOL_NAMES } from "../../toolNames.js";
import { hasOrderTerms, interactionStatusUserAnswerUse, reviewStatusUserAnswerUse } from "../../responseGuidance.js";
import { userAnswerUseSchema } from "../read/commonSchemas.js";
import { isNonSignableReview, isReviewInteractionPending, reviewStatusResponse } from "../../../core/session/status.js";
import { latest, reviewStatusResponseShape, readCurrentReview } from "./shared.js";
import { pendingConnectionStatusSchema, connectionViewSchema, assetReadAccountSchema } from "../../../core/session/workflowView.js";
import { pendingWalletConnectionOperationSchema } from "../../../core/session/walletConnectionOperations.js";

export function registerSessionStatusTools(server: McpServer, deps: Pick<McpServerDeps, "workflow" | "sessions" | "activityStore" | "logger">): void {
  server.registerTool(TOOL_NAMES.sessionGetInteractionStatus, {
    title: "Get local interaction status", description: "Read the current wallet connection, asset read account, and pending interactions.",
    inputSchema: noParamsInputSchema,
    outputSchema: successOutputSchema({ walletAvailability: walletAvailabilitySchema, walletObservation: walletObservationSchema.optional(), activeAccount: activeAccountResponseSchema,
      requestedChains: walletChainsSchema,
      connection: connectionViewSchema.nullable(), pendingOperation: pendingWalletConnectionOperationSchema.optional(), assetReadAccount: assetReadAccountSchema,
      canDisconnect: z.boolean(), connectionReconciliationRequired: z.literal(true).optional(),
      pendingWalletConnections: z.object({ limit: z.number().int().positive(), truncated: z.boolean(),
        items: z.array(z.object({ cardId: z.string(), connectionId: z.string().optional(),
          operationId: z.string().uuid(), status: pendingConnectionStatusSchema, progress: workflowProgressSchema, lastActivityAt: z.string() })) }),
      pendingReviewSessions: z.object({ limit: z.number().int().positive(), truncated: z.boolean(), items: z.array(z.object(reviewStatusResponseShape)) }),
      userAnswerUse: userAnswerUseSchema }),
    annotations: { readOnlyHint: false, openWorldHint: true, destructiveHint: false }
  }, async () => {
    let active;
    try { active = await deps.activityStore.getActiveAccount(); }
    catch (error) { return activityStoreToolError(error, deps.logger); }
    try {
      // Connection reconciliation can invalidate reviews and interrupt requests.
      // Complete that maintenance before projecting its dependent review facts.
      const context = deps.workflow?.reconcileConnectionContext() ?? { requestedChains: [], canDisconnect: false,
        assetReadAccount: { status: "address_required" as const }, walletAvailability: walletUnavailable("initialization_failed") };
      const connections = deps.workflow?.pendingConnections(true) ?? [];
      const states = await Promise.all((deps.workflow?.pendingReviewIds() ?? deps.sessions.reviewSessionIds()).map((id) => readCurrentReview(deps, id, { kind: "status" })));
      const pendingReviewSessions = latest(states.flatMap((state) => state && isReviewInteractionPending(state) ? [reviewStatusResponse(state)] : []));
      return okToolResult({ activeAccount: activeAccountResponse(active), pendingWalletConnections: latest(connections),
        pendingReviewSessions, ...context, connection: "connection" in context ? context.connection ?? null : null,
        userAnswerUse: interactionStatusUserAnswerUse("walletObservation" in context && context.walletObservation !== undefined,
          "connectionReconciliationRequired" in context && !!context.connectionReconciliationRequired,
          pendingReviewSessions.items.some(hasOrderTerms)) });
    } catch (error) { return sessionStoreToolError(error, deps.logger); }
  });
  server.registerTool(TOOL_NAMES.sessionGetReviewStatus, {
    title: "Get review status", description: "Read one review session, its admitted request and any observed chain result.",
    inputSchema: z.object({ reviewSessionId: z.string().min(1) }),
    outputSchema: successOutputSchema({ ...reviewStatusResponseShape, userAnswerUse: userAnswerUseSchema }),
    annotations: { readOnlyHint: false, openWorldHint: true, destructiveHint: false }
  }, async ({ reviewSessionId }) => {
    try {
      const state = await readCurrentReview(deps, reviewSessionId, { kind: "status" });
      if (!state) return errorToolResult({ kind: "session_not_found", details: { reviewSessionId } });
      const session = state.session, review = reviewStatusResponse(state);
      return okToolResult({ ...review,
        userAnswerUse: reviewStatusUserAnswerUse(!!session.reviewState, !!session.reviewState?.adapterLifecycle,
          session.reviewState?.humanReadableReview?.kind ?? false, !!session.reviewState?.simulation, !!state.connectionReconciliationRequired, !!state.lookupIssue,
          isNonSignableReview(session), !!state.request && !!state.requestProgress, !!state.request, review) });
    } catch (error) { return sessionStoreToolError(error, deps.logger); }
  });
}

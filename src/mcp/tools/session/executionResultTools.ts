import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { waitForExecutionResult, WAIT_OUTCOMES } from "../../../core/session/wait.js";
import { reviewStatusResponse, type ReviewSnapshot } from "../../../core/session/status.js";
import type { McpServerDeps } from "../../server.js";
import { errorToolResult, okToolResult } from "../../result.js";
import { successOutputSchema } from "../../schemas.js";
import { sessionStoreToolError } from "../../toolErrors.js";
import { TOOL_NAMES } from "../../toolNames.js";
import { executionResultUserAnswerUse } from "../../responseGuidance.js";
import { userAnswerUseSchema } from "../read/commonSchemas.js";
import { reviewStatusResponseShape, waitExecutionInputSchema, readCurrentReview } from "./shared.js";

function resultResponse(state: ReviewSnapshot, hasWaitOutcome = false) {
  const review = reviewStatusResponse(state);
  return { ...review, userAnswerUse: executionResultUserAnswerUse({
    review, reconciliationRequired: !!review.connectionReconciliationRequired, hasLookupIssue: !!review.lookupIssue,
    hasRequest: !!review.request, hasRequestProgress: !!review.requestProgress,
    hasExecutionResult: !!review.executionResult, proposalReview: review.reviewKind === "proposal_review", hasWaitOutcome
  }) };
}

export function registerExecutionResultTools(server: McpServer, deps: Pick<McpServerDeps, "sessions" | "workflow" | "logger">): void {
  server.registerTool(TOOL_NAMES.sessionGetExecutionResult, {
    title: "Get transaction request result", description: "Read a request and chain result by reviewSessionId and optional attemptId. Can check the market and queue for payment after locally verified Predict order execution succeeds.",
    inputSchema: z.object({ reviewSessionId: z.string().min(1), attemptId: z.string().min(1).optional() }),
    outputSchema: successOutputSchema({ ...reviewStatusResponseShape, userAnswerUse: userAnswerUseSchema }),
    annotations: { readOnlyHint: false, openWorldHint: true, destructiveHint: false }
  }, async ({ reviewSessionId, attemptId }, extra) => {
    try {
      const state = await readCurrentReview(deps, reviewSessionId, { kind: "explicit_result", attemptId, signal: extra.mcpReq.signal });
      if (!state) return errorToolResult({ kind: "session_not_found", details: { reviewSessionId } });
      return okToolResult(resultResponse(state));
    } catch (error) { return sessionStoreToolError(error, deps.logger); }
  });
  server.registerTool(TOOL_NAMES.sessionWaitExecutionResult, {
    title: "Wait for transaction request result", description: "Wait briefly for one admitted request or required user action.",
    inputSchema: waitExecutionInputSchema(),
    outputSchema: successOutputSchema({ waitOutcome: z.enum(WAIT_OUTCOMES), ...reviewStatusResponseShape, userAnswerUse: userAnswerUseSchema }),
    annotations: { readOnlyHint: false, openWorldHint: true, destructiveHint: false }
  }, async ({ reviewSessionId, timeoutMs }, extra) => {
    try {
      const result = await waitForExecutionResult((id, _now, purpose) => readCurrentReview(deps, id, purpose), reviewSessionId, { timeoutMs, signal: extra.mcpReq.signal,
        ...(deps.workflow ? { lookupEnded: (attemptId: string) => deps.workflow!.lookupEnded(attemptId) } : {}) });
      return okToolResult({ waitOutcome: result.waitOutcome, ...resultResponse(result, true) });
    } catch (error) { return sessionStoreToolError(error, deps.logger); }
  });
}

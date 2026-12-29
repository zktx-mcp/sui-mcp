import { predictFundsObservationSchema } from "../../../core/read/predictFundsObservation.js";
import { resolveExplicitOrActiveAccount } from "./readToolHelpers.js";
import type { McpServer } from "@modelcontextprotocol/server";
import { userAnswerUseSchema } from "./commonSchemas.js";
import { z } from "zod";
import { predictBudgetDisplay, predictPreparationSchema } from "../../../core/session/predictPreparation.js";
import { registerSuiMcpTool } from "../../registerTool.js";
import { errorToolResult, okToolResult } from "../../result.js";
import { successOutputSchema } from "../../schemas.js";
import type { McpServerDeps } from "../../server.js";
import { TOOL_NAMES } from "../../toolNames.js";

export function registerPredictFundsTools(server: McpServer, deps: Pick<McpServerDeps, "workflow" | "activityStore" | "predictFunds" | "assertCurrent" | "logger">) {
  registerSuiMcpTool(server, TOOL_NAMES.readGetPredictFunds, {
    title: "Inspect Predict funds", description: "Inspect the connected mainnet wallet, its Predict account and covered queue records. Null means unavailable.",
    inputSchema: z.strictObject({}), outputSchema: successOutputSchema({ observation: predictFundsObservationSchema, userAnswerUse: userAnswerUseSchema }),
    annotations: { readOnlyHint: true, openWorldHint: true }
  }, async (_input, ctx) => {
    const selected = await resolveExplicitOrActiveAccount({ mode: "connected_only" }, deps);
    if (selected.status !== "ok") return selected.result;
    if (!deps.predictFunds) return errorToolResult({ kind: "internal_error", details: { reason: "predict_reader_unavailable" } });
    deps.assertCurrent?.();
    const observation = await deps.predictFunds(selected.account, ctx.mcpReq.signal).catch(() => undefined);
    ctx.mcpReq.signal.throwIfAborted();
    deps.assertCurrent?.();
    if (!observation || observation.account !== selected.account) return errorToolResult({ kind: "internal_error", details: { reason: "predict_funds_source_unavailable",
      message: "The mainnet funds observation could not be completed." } });
    const current = await resolveExplicitOrActiveAccount({ mode: "connected_only" }, deps);
    if (current.status !== "ok") return current.result;
    if (current.account !== selected.account || current.connectionId !== selected.connectionId)
      return errorToolResult({ kind: "active_account_not_set", details: { reason: "wallet_changed" } });
    return okToolResult({ observation, userAnswerUse: {
      canAnswer: ["Wallet USDC and SUI, available Predict USDC, and positions and parked or escrowed USDC within the named market and record ranges."],
      cannotAnswer: ["Account-wide tied-up funds, game profits or a guaranteed protected amount. Null fields were unavailable."],
      answerFields: ["observation"], preconditionFields: ["observation.wrapperStatus", "observation.sessionsAppAuthorized", "observation.ledgerTimeAtEndMs"] } });
  });

  registerSuiMcpTool(server, TOOL_NAMES.readListPredictPreparations, {
    title: "Read game preparations", description: "Read confirmed game budgets for the connected wallet. An explicit historicalAccount selects historical records. Preparation IDs distinguish games.",
    inputSchema: z.strictObject({ preparationId: z.uuid().optional(), historicalAccount: z.string().regex(/^0x[0-9a-f]{64}$/).optional() }),
    outputSchema: successOutputSchema({ userAnswerUse: userAnswerUseSchema, preparations: z.array(z.strictObject({ preparation: predictPreparationSchema,
      historical: z.boolean(), startingPrincipalUsdc: z.string(), allowedLossUsdc: z.string(), remainingBaselineUsdc: z.string() })) }),
    annotations: { readOnlyHint: true }
  }, async ({ preparationId, historicalAccount }) => {
    const selected = historicalAccount ? { status: "ok" as const, account: historicalAccount } :
      await resolveExplicitOrActiveAccount({ mode: "connected_only" }, deps);
    if (selected.status !== "ok") return selected.result;
    const account = selected.account;
    if (!deps.activityStore.listPredictPreparations) return errorToolResult({ kind: "internal_error", details: { reason: "preparation_store_unavailable" } });
    const preparations = deps.activityStore.listPredictPreparations(account)
      .filter(p => !preparationId || p.preparationId === preparationId)
      .map(({ imported, ...preparation }) => ({ preparation, historical: Boolean(historicalAccount || imported || preparation.status === "ended"),
        ...predictBudgetDisplay(preparation) }));
    return okToolResult({ preparations, userAnswerUse: {
      canAnswer: ["Confirmed principal, allowed loss, remaining baseline and status for each stored preparation."],
      cannotAnswer: ["Trade performance, current wallet balances or whether outside funds are protected."],
      answerFields: ["preparations"], preconditionFields: ["preparations[].historical", "preparations[].preparation.preparationId"] } });
  });
}

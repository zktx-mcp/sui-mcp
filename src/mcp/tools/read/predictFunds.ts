import { orderAnswerRules, orderFollowUp } from "../../responseGuidance.js";
import { EXECUTION_ORIGINS, transactionRequestStatusSchema } from "../../../core/session/transactionRequest.js";
import { GAME_PAGE_SIZE } from "../../../core/session/sqlitePredictPreparations.js";
import { orderResultSchema } from "../../../core/action/predictOrderHistory.js";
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
    title: "Read game preparations", description: "List confirmed game budgets and order attempts for the connected wallet or historicalAccount. An optional preparationId selects one game.",
    inputSchema: z.strictObject({ preparationId: z.uuid().optional(), historicalAccount: z.string().regex(/^0x[0-9a-f]{64}$/).optional(),
      gameOffset: z.int().nonnegative().optional(), orderOffset: z.int().nonnegative().optional() })
      .refine(v => v.preparationId ? v.gameOffset === undefined : v.orderOffset === undefined, "Use orderOffset only with one game and gameOffset only for the game list."),
    outputSchema: successOutputSchema({ userAnswerUse: userAnswerUseSchema, historicalAccountQuery: z.boolean(),
      gameOffset:z.int().nonnegative(), orderOffset:z.int().nonnegative(), pageSize:z.int().positive(), preparations: z.array(z.strictObject({ preparation: predictPreparationSchema,
      ledger: z.strictObject({ confirmedNetRaw: z.string(), outstandingRiskRaw: z.string(), capacityRaw: z.string(),
        moreOrders: z.boolean(), orders: z.array(z.strictObject({ attemptId: z.string(), reviewSessionId: z.string(),
          transactionDigest: z.string(), requestStatus: transactionRequestStatusSchema, executionOrigin: z.enum(EXECUTION_ORIGINS).nullable(),
          canCheckResult: z.boolean(), order: orderResultSchema })) }),
      imported: z.boolean(), historical: z.boolean(), startingPrincipalUsdc: z.string(), allowedLossUsdc: z.string(), retainedUsdc: z.string(), remainingBaselineUsdc: z.string() })) }),
    annotations: { readOnlyHint: true }
  }, async ({ preparationId, historicalAccount, gameOffset = 0, orderOffset = 0 }) => {
    const selected = historicalAccount ? { status: "ok" as const, account: historicalAccount } :
      await resolveExplicitOrActiveAccount({ mode: "connected_only" }, deps);
    if (selected.status !== "ok") return selected.result;
    const account = selected.account;
    if (!deps.activityStore.listPredictPreparations) return errorToolResult({ kind: "internal_error", details: { reason: "preparation_store_unavailable" } });
    const preparations = deps.activityStore.listPredictPreparations(account,{ preparationId,gameOffset,orderOffset })
      .map(({ imported, ledger, ...preparation }) => ({ preparation, ledger, imported: Boolean(imported),
        historical: Boolean(historicalAccount || imported || preparation.status === "ended"), ...predictBudgetDisplay(preparation) }));
    const checkable = preparations.some(p => p.ledger.orders.some(row => row.canCheckResult));
    return okToolResult({ preparations, historicalAccountQuery: !!historicalAccount, gameOffset, orderOffset, pageSize: GAME_PAGE_SIZE,
      userAnswerUse: {
        canAnswer: ["Local game settings and loss capacity across all revisions and attempts, including those outside this newest-first page. Ledger units are millionths of USDC. confirmedNetRaw includes terminal returns before parking. capacityRaw subtracts outstandingRiskRaw including parked funds.",
          "For another full page add pageSize to gameOffset. For moreOrders pass preparationId and add pageSize to orderOffset. Keep the same account.",
          "historicalAccountQuery selects stored facts. preparation.status marks ended games. imported records cannot advance. executionOrigin is null until execution is known. Only rows with canCheckResult allow a new lookup. For outcome_unknown with order.status not_submitted this is a receipt check only.",
          ...orderAnswerRules],
        cannotAnswer: ["Unobserved payments, current wallet balances or whether outside funds are protected."],
        answerFields: ["preparations","historicalAccountQuery","pageSize","gameOffset","orderOffset"],
        diagnosticOnlyFields: ["preparations[].ledger.orders[].order.evidence.events[].payoutRaw"],
        preconditionFields: ["preparations[].historical","preparations[].imported","preparations[].ledger.orders[].canCheckResult"],
        ...(checkable ? { followUp: { ...orderFollowUp, inputFields:["preparations[].ledger.orders[].reviewSessionId","preparations[].ledger.orders[].attemptId"] } } : {})
      } });
  });
}

import { roundInput, roundReportSchema } from "../../../core/session/predictRounds.js";
import { orderAnswerRules, orderFollowUp } from "../../responseGuidance.js";
import { GAME_PAGE_SIZE, gameAttemptSchema } from "../../../core/session/sqlitePredictPreparations.js";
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

const gameAnswerRules = [
  "For the selected game, confirmedNetRaw includes terminal returns before parking. outstandingRiskRaw includes parked funds. capacityRaw is allowed loss plus confirmed net less outstanding risk, floored at zero. Raw USDC uses millionths.",
  "requestStatus and order.status are recorded facts. Use requestProgress for current work. not_resumable means no live attempt. For settlement_pending or lookupIssue check session_get_review_status first.",
  "Report the original reason, lastObservation from the node and saved lookupFailure separately. executionStatus is the digest outcome. executionOrigin identifies local verification or imported history. Neither attributes payment.",
  "Only canCheckResult allows an explicit session_get_execution_result with reviewSessionId and attemptId.",
  ...orderAnswerRules
];

export function registerPredictFundsTools(server: McpServer, deps: Pick<McpServerDeps, "workflow" | "activityStore" | "predictFunds" | "predictHistory" | "assertCurrent" | "logger">) {
  for (const check of [false,true]) {
    registerSuiMcpTool(server,check ? TOOL_NAMES.sessionCheckPredictRounds : TOOL_NAMES.readListPredictRounds,{
      title:check ? "Check Predict round history" : "Read saved Predict rounds",
      description:check ? "Checks up to ten BTC minute slots for a local game on explicit request. Saves market evidence without checking payment or placing orders."
        : "Reads saved rounds for the connected account or historicalAccount. The before cursor selects older rounds.",
      inputSchema:roundInput.extend({historicalAccount:z.string().regex(/^0x[0-9a-f]{64}$/).optional()})
        .refine(v => !check || !v.historicalAccount,"Checking requires the connected account."),
      outputSchema:successOutputSchema({report:roundReportSchema,userAnswerUse:userAnswerUseSchema}),
      annotations:{readOnlyHint:!check,openWorldHint:check}
    },async ({historicalAccount,...page},ctx) => {
      const selected = historicalAccount ? {status:"ok" as const,account:historicalAccount,connectionId:undefined} :
        await resolveExplicitOrActiveAccount({mode:"connected_only"},deps);
      if (selected.status !== "ok") return selected.result;
      const history = deps.activityStore.predictRounds;
      const unavailable = () => errorToolResult({kind:"input_invalid",details:{reason:"game_unavailable",
        message:"Read the current game and connected account. Imported games only support stored reads."}});
      if (!history) return unavailable();
      if (check) {
        if (!deps.predictHistory || !deps.workflow || !selected.connectionId) return unavailable();
        const verify = deps.workflow.bindFirstReviewTarget({account:selected.account,connectionId:selected.connectionId});
        const guard = () => {
          ctx.mcpReq.signal.throwIfAborted();
          deps.assertCurrent?.();
          verify();
          const current = deps.workflow!.currentConnectionContext().assetReadAccount;
          if (current.status !== "available" || current.account !== selected.account) throw Error("Read account changed.");
        };
        try {
          guard();
          if (!await history.check(selected.account,page,deps.predictHistory(ctx.mcpReq.signal),guard)) return unavailable();
          guard();
        } catch { return unavailable(); }
      }
      const report = history.report(selected.account,page,deps.workflow);
      if (!report) return unavailable();
      return okToolResult({report,userAnswerUse:{
        canAnswer:["Saved game and round totals include all attempts. Gas is separate in MIST. receivedRaw includes verified change, refunds and payout less parked funds.",
          "Only participation none establishes nonparticipation. A null check means no confirmed fresh check. Check boundary, source and persistence separately. Keep the same preparationId and marketId for later payments.",
          "Pass nextBefore as before for older rounds. For moreAttempts add ten to attemptOffset on this page.",...gameAnswerRules],
        cannotAnswer:["Chat delivery, current funds, unobserved rounds or payment from settlement alone."],
        answerFields:["report"],preconditionFields:["report.imported","report.historyCheck","report.rounds[].coverage","report.rounds[].attempts[].check","report.rounds[].attempts[].requestProgress","report.rounds[].attempts[].canCheckResult"],
        diagnosticOnlyFields:["report.rounds[].attempts[].order.evidence.events[].payoutRaw"]
      }});
    });
  }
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
        moreOrders: z.boolean(), orders: z.array(gameAttemptSchema) }),
      imported: z.boolean(), historical: z.boolean(), startingPrincipalUsdc: z.string(), allowedLossUsdc: z.string(), retainedUsdc: z.string(), remainingBaselineUsdc: z.string() })) }),
    annotations: { readOnlyHint: true }
  }, async ({ preparationId, historicalAccount, gameOffset = 0, orderOffset = 0 }) => {
    const selected = historicalAccount ? { status: "ok" as const, account: historicalAccount } :
      await resolveExplicitOrActiveAccount({ mode: "connected_only" }, deps);
    if (selected.status !== "ok") return selected.result;
    const account = selected.account;
    if (!deps.activityStore.listPredictPreparations) return errorToolResult({ kind: "internal_error", details: { reason: "preparation_store_unavailable" } });
    const preparations = deps.activityStore.listPredictPreparations(account,{ preparationId,gameOffset,orderOffset },deps.workflow)
      .map(({ imported, ledger, ...preparation }) => ({ preparation, ledger, imported: Boolean(imported),
        historical: Boolean(historicalAccount || imported || preparation.status === "ended"), ...predictBudgetDisplay(preparation) }));
    const checkable = preparations.some(p => p.ledger.orders.some(row => row.canCheckResult));
    return okToolResult({ preparations, historicalAccountQuery: !!historicalAccount, gameOffset, orderOffset, pageSize: GAME_PAGE_SIZE,
      userAnswerUse: {
        canAnswer: ["Local game settings and loss capacity across all revisions and attempts, including those outside this newest-first page.",
          "For another full page add pageSize to gameOffset. For moreOrders pass preparationId and add pageSize to orderOffset. Keep the same account.",
          "historicalAccountQuery selects stored facts. preparation.status marks ended games. imported records cannot advance. For outcome_unknown with order.status not_submitted this is a receipt check only.",
          ...gameAnswerRules],
        cannotAnswer: ["Unobserved payments, current wallet balances or whether outside funds are protected."],
        answerFields: ["preparations","historicalAccountQuery","pageSize","gameOffset","orderOffset"],
        diagnosticOnlyFields: ["preparations[].ledger.orders[].order.evidence.events[].payoutRaw"],
        preconditionFields: ["preparations[].historical","preparations[].imported","preparations[].ledger.orders[].requestProgress","preparations[].ledger.orders[].canCheckResult"],
        ...(checkable ? { followUp: { ...orderFollowUp, inputFields:["preparations[].ledger.orders[].reviewSessionId","preparations[].ledger.orders[].attemptId"] } } : {})
      } });
  });
}

import { simulationPage, simulationTarget } from "../../../core/read/predictSimulationView.js";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { PredictSimulation, simulationChoice, simulationReport, simulationResult,
  simulationTerms, simulationWaitOutcome } from "../../../core/session/predictSimulation.js";
import { marketSchema } from "../../../core/session/predictMarkets.js";
import { timeoutInputSchema } from "./shared.js";
import { WaitRequestAbortedError } from "../../../core/session/wait.js";
import { sessionDomainToolError } from "../../toolErrors.js";
import { expirySchema, predictObservationSchema } from "../../../core/read/predictObservation.js";
import { registerSuiMcpTool } from "../../registerTool.js";
import { predictEntryRule, predictObservationRules, predictPriceRule } from "../../responseGuidance.js";
import { errorToolResult, okToolResult } from "../../result.js";
import { successOutputSchema } from "../../schemas.js";
import type { McpServerDeps } from "../../server.js";
import { virtualResultReporting } from "../../serverInfo.js";
import { TOOL_NAMES } from "../../toolNames.js";
import { userAnswerUseSchema } from "../read/commonSchemas.js";

const outputSchema = successOutputSchema({
  mode: z.literal("virtual"), result: simulationResult, game: simulationReport, settlementCheck: marketSchema.nullable(), reason: z.string().nullable(),
  userAnswerUse: userAnswerUseSchema
});

function missingGame() {
  return errorToolResult({ kind: "input_invalid", details: {
    reason: "simulation_unavailable", message: "No such virtual game in this MCP session. Check the game ID. Reconnecting loses previous games."
  } });
}

const participation = [
  "For requested virtual repetition, the current chat AI follows the person's strategy, delegated discretion and stop conditions. No schedule. Apply delivered changes before deciding. Stop on request, interruption or a stop condition. Never backfill.",
  "Report each observed round and reason in chat. SKIP is observation only. A skip or rejected entry permits reconsideration before cutoff. Only one fill per game and round.",
  "For an open game call session_wait_predict_simulation with gameId for the current round. For a later market set afterExpiry to the last observed market.current.expiresAt. Only status_reached identifies a target."
];

const gameFacts = [
  "Virtual BTC/USD one-minute game only. The MCP session can end before chat. Reconnection, backend shutdown or local data replacement loses all simulation results.",
  "Virtual USDC amounts ending in Raw use millionths. " + predictPriceRule,
  "confirmedNetRaw includes settled rounds only. availableRaw and loss capacityRaw already exclude outstandingRiskRaw. The fee-inclusive budget must fit both and terms.roundLimitRaw.",
  "The live session checks pending fills automatically after expiry, even after game end. No extra AI wake. Read stored results with read_get_predict_simulation and gameId, optionally expiresAt. nextPendingExpiry identifies the earliest unresolved fill.",
  virtualResultReporting,
  "game.settled is the latest recorded result by expiry. Older results can change totals without changing game.settled. wins and losses count all settled fills. winRateBps is wins divided by wins plus losses, rounded to basis points, null without results. winStreak stops before the earliest unresolved fill and updates in expiry order."
];

function respond(response: ReturnType<PredictSimulation["read"]>) {
  if (!response) return missingGame();
  return okToolResult({ mode: "virtual", ...response, userAnswerUse: {
    canAnswer: [
      ...gameFacts,
      "Only filled adds a virtual entry. already_filled and choice_conflict show the original round. A null round means no matching fill. No replacement or rollover. The backend clock can veto late entries even when the ledger estimate still looks open. Keep the clock synchronized.",
      "round.estimate is the selected side at round.observation.observedAt. Use estimatedCostUsdc once. Recorded settlement above reference gives UP, equality or lower gives DOWN. Null outcome is unresolved.",
      "settlementCheck is this call's verified mainnet market read. Use registryRead.start through checkpoint and registryRead.endLedgerMs (Unix milliseconds), distinct from entry. Pending means no price at that read. A null check gives no new evidence. game.round.settlement is stored.",
      "For an explicit check use session_check_predict_simulation with gameId and expiresAt. already_settled uses stored evidence only, with null settlementCheck.",
      ...participation,
      "For an open game use read_get_deepbook_predict, then session_enter_predict_simulation with gameId, current.marketId, current.expiresAt, current.referencePriceUsd.raw as referenceRaw, side and budgetRaw. End with session_end_predict_simulation."
    ],
    cannotAnswer: ["Real funds, trading authority, execution, payment, odds or advice. Virtual fills omit queue execution, own market impact and gas."],
    answerFields: ["result","reason","game","settlementCheck"], preconditionFields: ["game.status","game.round","game.pendingCount"],
    conclusionRuleFields: ["settlementCheck","game.round.source","game.round.observation","game.round.settlement","game.round.outcome"]
  } });
}

export function registerPredictSimulation(server: McpServer, deps: McpServerDeps) {
  let active: { store: PredictSimulation; lifetime: AbortSignal } | undefined;
  const connection = new AbortController();
  const close = server.server.onclose;
  server.server.onclose = () => {
    connection.abort();
    close?.();
  };
  function session(request: AbortSignal) {
    request.throwIfAborted();
    connection.signal.throwIfAborted();
    deps.assertCurrent?.();
    if (!active) {
      const generation = deps.marketReadLifetime?.();
      const lifetime = generation ? AbortSignal.any([connection.signal, generation]) : connection.signal;
      lifetime.throwIfAborted();
      const store = new PredictSimulation(deps.simulationViews, deps.predictHistory, lifetime, deps.assertCurrent);
      active = { store, lifetime };
      lifetime.addEventListener("abort", () => {
        active = undefined;
        store.close();
      }, { once: true });
    }
    const signal = AbortSignal.any([request, active.lifetime]);
    return { store: active.store, signal, guard() { signal.throwIfAborted(); deps.assertCurrent?.(); } };
  }

  server.registerTool(
    TOOL_NAMES.readGetPredictUrl,
    {
      title: "Locate the DeepBook Predict view",
      description: "Locates the public BTC chart or, with gameId, a locally viewable virtual game in this MCP session.",
      inputSchema: simulationTarget.partial(),
      outputSchema: successOutputSchema({ url: z.url(), display: z.string() }),
      annotations: { readOnlyHint: true, openWorldHint: false }
    },
    async ({ gameId }) => {
      deps.assertCurrent?.();
      if (gameId && !active?.store.ownsView(gameId)) return missingGame();
      if (!deps.predictUrl) throw new Error("Predict view unavailable.");
      return okToolResult({
        url: gameId ? new URL(simulationPage + gameId, deps.predictUrl).href : deps.predictUrl,
        display: (gameId ? "Virtual game only. Anyone local with this URL can watch until the backend session ends or data is replaced. Abrupt app exit may leave access active. Closing the view does not end play. " : "") +
          "Location only. For an explicit Predict screen request, open this local URL in the Host's right-hand built-in browser and inspect the rendered BTC view. If unsupported or unconfirmed, report that and give verified " + (gameId ? "read_get_predict_simulation" : "read_get_deepbook_predict") + " results. Never substitute a chat link, live card or external browser."
      });
    }
  );

  registerSuiMcpTool(server, TOOL_NAMES.sessionStartPredictSimulation, {
    title: "Start a virtual Predict game",
    description: "Starts a wallet-free game for this MCP session. Principal, allowed principal loss and per-round maximum are in millionths of virtual USDC.",
    inputSchema: simulationTerms, outputSchema, annotations: { readOnlyHint: false }
  }, (terms, ctx) => respond(session(ctx.mcpReq.signal).store.start(terms)));

  registerSuiMcpTool(server, TOOL_NAMES.sessionWaitPredictSimulation, {
    title: "Wait for a virtual Predict round",
    description: "Returns stored virtual game results alongside the current BTC minute market or one after afterExpiry (UTC minute). timeoutMs defaults to 45000 and allows up to 55000.",
    inputSchema: simulationTarget.extend({ afterExpiry: expirySchema.optional(), timeoutMs: timeoutInputSchema }),
    outputSchema: successOutputSchema({
      mode: z.literal("virtual"), ...simulationTarget.shape, afterExpiry: expirySchema.nullable(),
      waitOutcome: simulationWaitOutcome, game: simulationReport,
      market: predictObservationSchema.nullable(), userAnswerUse: userAnswerUseSchema
    }),
    annotations: { readOnlyHint: true, openWorldHint: true }
  }, async (input, ctx) => {
    const request = ctx.mcpReq.signal;
    try {
      const { store, signal, guard } = session(request);
      // An observation may follow a rollover. Only entry locks the selected minute.
      const response = await store.wait(input, poll => deps.readService.readDeepbookPredict({}, poll), signal, guard);
      guard();
      if (!response) return missingGame();
      return okToolResult({ mode: "virtual", ...response, userAnswerUse: {
        canAnswer: [
          ...participation, ...gameFacts,
          "game.round is the latest fill by expiry, independent of market. Its stored settlement alone determines outcome (above reference UP, else DOWN). Null outcome is unresolved. The wait returns without delaying for settlement. Apply the per-expiry reporting rule on every wait outcome, including when market is null.",
          "This MCP session only. Reconnection loses the game. Waiting changes no game state. Host interruptions may prevent a reply.",
          "status_reached identifies market.current at market.observation.observedAt, even if entry is closed. The following fields are relative to market.",
          ...predictObservationRules, predictEntryRule,
          "For an eligible virtual entry use session_enter_predict_simulation with gameId, market.current.marketId as marketId, market.current.expiresAt as expiresAt and market.current.referencePriceUsd.raw as referenceRaw, side and fee-inclusive budgetRaw in virtual USDC millionths. Entry checks a fresh estimate.",
          "timed_out supplies no market. unavailable means the lookup failed to verify a market. Check market.notices if present. Repeat with the same boundary only while authorized.",
          "game_ended stops participation. For a requested fresh settlement check use session_check_predict_simulation with gameId and expiresAt. already_settled supplies stored results only."
        ],
        cannotAnswer: ["A new round from elapsed time, an entry guarantee, a new fill, odds, advice, real orders or payment."],
        answerFields: ["gameId", "afterExpiry", "waitOutcome", "market", "game"], preconditionFields: ["waitOutcome","game.status","game.pendingCount"],
        conclusionRuleFields: ["game.round.settlement","game.settled","game.nextPendingExpiry"]
      } });
    } catch (error) {
      if (request.aborted) return sessionDomainToolError(new WaitRequestAbortedError())!;
      throw error;
    }
  });

  registerSuiMcpTool(server, TOOL_NAMES.sessionEnterPredictSimulation, {
    title: "Simulate a Predict entry",
    description: "Uses a fresh BTC minute estimate for one virtual fill per game and round. budgetRaw includes fees in USDC millionths. referenceRaw is billionths of USD per BTC.",
    inputSchema: simulationChoice, outputSchema, annotations: { readOnlyHint: false, openWorldHint: true }
  }, async (choice, ctx) => {
    const { store, signal, guard } = session(ctx.mcpReq.signal);
    return respond(await store.enter(choice, amount => deps.readService.readDeepbookPredict({ amount }, signal, true), guard));
  });

  registerSuiMcpTool(server, TOOL_NAMES.sessionCheckPredictSimulation, {
    title: "Check virtual Predict settlement",
    description: "Checks the original mainnet BTC market for a virtual round and records its settlement once, including after game end.",
    inputSchema: simulationTarget.extend({ expiresAt: expirySchema }), outputSchema,
    annotations: { readOnlyHint: false, openWorldHint: true }
  }, async ({ gameId, expiresAt }, ctx) => {
    const { store, signal, guard } = session(ctx.mcpReq.signal);
    return respond(await store.check(gameId, expiresAt, async () =>
      (await deps.predictHistory?.(signal).read([expiresAt]))?.[0], guard));
  });

  registerSuiMcpTool(server, TOOL_NAMES.readGetPredictSimulation, {
    title: "Read a virtual Predict game",
    description: "Reads session-local virtual totals and the specified or latest filled round without checking mainnet.",
    inputSchema: simulationTarget.extend({ expiresAt: expirySchema.optional() }), outputSchema, annotations: { readOnlyHint: true }
  }, ({ gameId, expiresAt }, ctx) => respond(session(ctx.mcpReq.signal).store.read(gameId, expiresAt)));

  registerSuiMcpTool(server, TOOL_NAMES.sessionEndPredictSimulation, {
    title: "End a virtual Predict game",
    description: "Permanently stops new virtual entries in this game. Settlement checks remain available in this MCP session.",
    inputSchema: simulationTarget, outputSchema, annotations: { readOnlyHint: false }
  }, ({ gameId }, ctx) => respond(session(ctx.mcpReq.signal).store.end(gameId)));
}

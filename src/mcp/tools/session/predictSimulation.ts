import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { PredictSimulation, simulationChoice, simulationReport, simulationResult,
  simulationTarget, simulationTerms } from "../../../core/session/predictSimulation.js";
import { marketSchema } from "../../../core/session/predictMarkets.js";
import { expirySchema } from "../../../core/read/predictObservation.js";
import { registerSuiMcpTool } from "../../registerTool.js";
import { predictPriceRule } from "../../responseGuidance.js";
import { errorToolResult, okToolResult } from "../../result.js";
import { successOutputSchema } from "../../schemas.js";
import type { McpServerDeps } from "../../server.js";
import { TOOL_NAMES } from "../../toolNames.js";
import { userAnswerUseSchema } from "../read/commonSchemas.js";

const outputSchema = successOutputSchema({
  mode: z.literal("virtual"), result: simulationResult, game: simulationReport, settlementCheck: marketSchema.nullable(), reason: z.string().nullable(),
  userAnswerUse: userAnswerUseSchema
});

function respond(response: ReturnType<PredictSimulation["read"]>) {
  if (!response) return errorToolResult({ kind: "input_invalid", details: {
    reason: "simulation_unavailable", message: "No such virtual game in this MCP session. Check the game ID. Reconnecting loses previous games."
  } });
  return okToolResult({ mode: "virtual", ...response, userAnswerUse: {
    canAnswer: [
      "Virtual BTC/USD one-minute game only. The MCP session can end before chat. Reconnection, backend shutdown or local data replacement loses all simulation results.",
      "Virtual USDC amounts ending in Raw use millionths. " + predictPriceRule,
      "confirmedNetRaw includes settled rounds only. availableRaw and loss capacityRaw already exclude outstandingRiskRaw. The fee-inclusive budget must fit both and terms.roundLimitRaw.",
      "Only filled adds a virtual entry. already_filled and choice_conflict show the original round. A null round means no matching fill. No replacement or rollover. The backend clock can veto late entries even when the ledger estimate still looks open. Keep the clock synchronized.",
      "round.estimate is the selected side at round.observation.observedAt. Use estimatedCostUsdc once. Recorded settlement above reference gives UP, equality or lower gives DOWN. Null outcome is unresolved.",
      "settlementCheck is this call's verified mainnet market read. Use registryRead.start through checkpoint and registryRead.endLedgerMs (Unix milliseconds), distinct from entry. Pending means no price at that read. A null check gives no new evidence. game.round.settlement is stored.",
      "Check pending rounds even after ending with session_check_predict_simulation using gameId and expiresAt. nextPendingExpiry identifies the earliest. Use read_get_predict_simulation with gameId and optional expiresAt for stored results.",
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
      const store = new PredictSimulation();
      active = { store, lifetime };
      lifetime.addEventListener("abort", () => {
        active = undefined;
        store.close();
      }, { once: true });
    }
    const signal = AbortSignal.any([request, active.lifetime]);
    return { store: active.store, signal, guard() { signal.throwIfAborted(); deps.assertCurrent?.(); } };
  }

  registerSuiMcpTool(server, TOOL_NAMES.sessionStartPredictSimulation, {
    title: "Start a virtual Predict game",
    description: "Starts a wallet-free game for this MCP session. Principal, allowed principal loss and per-round maximum are in millionths of virtual USDC.",
    inputSchema: simulationTerms, outputSchema, annotations: { readOnlyHint: false }
  }, (terms, ctx) => respond(session(ctx.mcpReq.signal).store.start(terms)));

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

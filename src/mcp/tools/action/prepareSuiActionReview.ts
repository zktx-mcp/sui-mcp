import { orderPlanHeader, strategyReason } from "../../../core/session/predictStrategy.js";
import { orderSelectionSchema } from "../../../core/action/predictOrder.js";
import { predictOrderIntent, predictOrderPlan, predictFundingIntent, predictFundingPlan } from "../../../adapters/deepbook/predictFundingReview.js";
import { cardMetadata, cardUnavailableResult, createdWorkflowCardResult, supportsCards } from "../../../mcp-ui/tools.js";
import { cardSnapshotSchema } from "../../../mcp-ui/contracts.js";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  INTENT_PLAN_FACTORIES,
  resolveIntentPlanFactory,
  swapIntentInputSchema
} from "../../../adapters/intentPlanFactories.js";
import { actionPlanSchema, reviewCheckSchema } from "../../../core/action/schemas.js";
import type { ActionPlan, McpActionResponse, ReviewCheck } from "../../../core/action/types.js";
import { externalProposalToActionPlan } from "../../../core/proposal/externalProposalReview.js";
import { externalProposalSchema } from "../../../core/proposal/schemas.js";
import {
  decisionEvidenceRule, predictObservationRules, predictPriceRule,
  isPredictOrderPlan,
  prepareActionReviewUserAnswerUse,
  prepareExternalProposalReviewUserAnswerUse
} from "../../responseGuidance.js";
import { registerSuiMcpTool } from "../../registerTool.js";
import type { McpServerDeps } from "../../server.js";
import { successOutputSchema } from "../../schemas.js";
import { errorToolResult } from "../../result.js";
import { sessionStoreToolError } from "../../toolErrors.js";
import { TOOL_NAMES } from "../../toolNames.js";
import { userAnswerUseSchema } from "../read/commonSchemas.js";

export function registerActionTools(server: McpServer, deps: Pick<McpServerDeps, "sessions" | "activityStore" | "cards" | "logger" | "workflow">): void {
  server.registerTool(
    TOOL_NAMES.actionStartReview,
    {
      title: "Start transaction review",
      description: "Open a Review card for a supported swap or a Predict BTC one-minute order, account creation, USDC deposit or withdrawal. Creation requires confirmed account absence.",
      inputSchema: z.object({
        intent: z.union([swapIntentInputSchema, predictFundingIntent, predictOrderIntent.extend({strategyReason:strategyReason.optional().describe("AI rationale for the observed strategy round. Absent for an independently requested direct order.")})])
      }).strict(),
      outputSchema: successOutputSchema({
        reviewSessionId: z.string(),
        card: cardSnapshotSchema,
        plans: z.array(actionPlanSchema),
        preliminaryChecks: z.array(reviewCheckSchema),
        userAnswerUse: userAnswerUseSchema
      }),
      _meta: cardMetadata("review"),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false }
    },
    async ({ intent }, ctx) => {
      if (!supportsCards(server)) return cardUnavailableResult();
      const now = new Date();
      let plan: ActionPlan;
      if (intent.type === "predict_funding") plan = predictFundingPlan(intent, now);
      else if (intent.type === "predict_order") {
        const {strategyReason:_,...terms} = intent;
        plan = predictOrderPlan(terms,now);
      }
      else {
        const { protocol: protocolSlug, ...swapIntent } = intent;
        const resolution = resolveIntentPlanFactory(INTENT_PLAN_FACTORIES, swapIntent.type, protocolSlug);
        if (resolution.status !== "resolved") {
          return errorToolResult({
            kind: resolution.status === "unsupported_action" ? "unsupported_action" : "input_invalid",
            details:
              resolution.status === "unsupported_action"
                ? { reason: "unsupported_action", actionKind: resolution.actionKind }
                : resolution.status === "unknown_protocol"
                  ? {
                      reason: "unknown_protocol",
                      protocol: resolution.protocolSlug,
                      availableProtocols: resolution.available
                    }
                  : {
                      reason: "protocol_choice_required",
                      availableProtocols: resolution.available,
                      guidance: "Several protocols support this action; set intent.protocol to one of availableProtocols. Ask the user - do not pick a protocol silently."
                    }
          });
        }
        plan = resolution.factory.createPlan(swapIntent, now);
      }

      try {
        const target = deps.workflow?.resolveReviewTarget();
        if (!target || target.status !== "available") return errorToolResult({ kind: target?.reason === "wallet_unavailable" || !target ? "wallet_unavailable"
          : target.reason === "connection_required" ? "active_account_not_set" : "input_invalid",
          details: { reason: target?.reason ?? "wallet_unavailable", action: "check_exact_wallet_account",
            message: "A fixed, currently usable Sui account and its exact connection are required for this review." } });
        if (!deps.cards) return errorToolResult({ kind: "internal_error", details: { reason: "Card service unavailable." } });
        let bindDecision:((id:string)=>void)|undefined;
        if (intent.type==="predict_order" && intent.strategyReason) {
          const strategy = deps.activityStore.predictRounds?.strategy, wallet = deps.workflow;
          if (!strategy || !wallet) return errorToolResult({kind:"input_invalid",details:{reason:"strategy_unavailable"}});
          const selection = orderSelectionSchema.parse(plan.adapterData), reason = intent.strategyReason;
          const propose = (id?:string) => strategy.proposal({preparationId:selection.preparationId,revision:selection.revision,
            account:target.account,binding:wallet.strategyBinding(ctx.mcpReq._meta?.threadId,target.connectionId)},
            selection,reason,wallet.requestWorkTime(),id);
          const prior = propose();
          if (prior.saved) return errorToolResult({kind:"input_invalid",details:{reason:"existing_strategy_review",decision:prior.saved,
            message:["Check the saved round and any existing request. Only the original Review can accept input while eligible. No new card or permission was issued.",
              decisionEvidenceRule, predictPriceRule,...predictObservationRules].join(" ")}});
          plan = {...plan,...orderPlanHeader(selection.side,now,prior.deadline)};
          bindDecision = id => { propose(id); };
        }
        const { session, card } = await deps.cards.store.createFirstReview(deps.sessions, plan, target, bindDecision);
        const preliminaryChecks: ReviewCheck[] = plan.preliminaryChecks ?? [];
        const hasBlockingPreliminaryChecks = preliminaryChecks.some((check) => check.status === "fail");
        const payload: Omit<McpActionResponse, "card"> = {
          reviewSessionId: session.id,
          plans: session.plans,
          preliminaryChecks,
          userAnswerUse: prepareActionReviewUserAnswerUse({ hasBlockingPreliminaryChecks, orderPlan: session.plans.some(isPredictOrderPlan) })
        };
        return createdWorkflowCardResult(card, payload);
      } catch (error) {
        return sessionStoreToolError(error, deps.logger);
      }
    }
  );

  registerSuiMcpTool(
    server,
    TOOL_NAMES.actionCreateProposalReview,
    {
      title: "Create external proposal review",
      description: "Create a local non-signable review session from an untrusted external Sui proposal.",
      inputSchema: z.object({
        proposal: externalProposalSchema
      }),
      outputSchema: successOutputSchema({
        reviewSessionId: z.string(),
        card: cardSnapshotSchema,
        plans: z.array(actionPlanSchema),
        preliminaryChecks: z.array(reviewCheckSchema),
        userAnswerUse: userAnswerUseSchema
      }),
      _meta: cardMetadata("review"),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false }
    },
    async ({ proposal }) => {
      if (!supportsCards(server)) return cardUnavailableResult();
      const now = new Date();
      const plan = externalProposalToActionPlan(proposal, now);

      try {
        if (!deps.cards) return errorToolResult({ kind: "internal_error", details: { reason: "Card service unavailable." } });
        const { session, card } = await deps.cards.store.createFirstReview(deps.sessions, plan);
        const preliminaryChecks: ReviewCheck[] = plan.preliminaryChecks ?? [];
        const payload: Omit<McpActionResponse, "card"> = {
          reviewSessionId: session.id,
          plans: session.plans,
          preliminaryChecks,
          userAnswerUse: prepareExternalProposalReviewUserAnswerUse(plan.adapterData.requestedIntent)
        };
        return createdWorkflowCardResult(card, payload);
      } catch (error) {
        return sessionStoreToolError(error, deps.logger);
      }
    }
  );
}

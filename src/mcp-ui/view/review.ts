import { predictDeployment } from "../../core/read/predictDeployment.js";
import { predictExposureRows } from "../../../review-app/src/ui/predictExposureView.js";
import { displayPredictUsdc } from "../../core/read/predictUnits.js";
import { isInitialChainObservation, lookupFailureMessages, receiptObservationMessages } from "../../core/session/transactionRequest.js";
import { LOCAL_SETTLEMENT_REASONS, STRATEGY_RECOVERY } from "../../core/session/workflowState.js";
import type { TransactionRequest } from "../../core/session/transactionRequest.js";
import { reviewViewSchema, closedReviewCardSchema, type ReviewView, type ClosedReviewCard } from "../../core/session/workflowView.js";
import { section, element, row, accordion, button, mono, monoShort, timeValue } from "../../../review-app/src/ui/ui.js";
import { rawToDisplay, signedRawToDisplay, suiAmount } from "../../../review-app/src/format.js";
import { fundingRows, failureFactRows, gasRows } from "../../../review-app/src/ui/chainReceiptView.js";
import { failureReasonRows } from "../../../review-app/src/ui/receiptSummary.js";
import { receiptView } from "../../../review-app/src/ui/receiptView.js";
import { transactionGraph, createTransactionGraph, disposePtbGraphs } from "../../../review-app/src/ui/ptbDiagram.js";
import { receiptForCard } from "./receiptData.js";
import type { CardSnapshot, CardReceiptDisplay } from "../contracts.js";
import { sameJson, walletCommandGuidance, type CardRenderer, type CardContent, type CardViewContext } from "./lifecycle.js";
import { SOURCE_ASSUMPTIONS_UNVERIFIED, SOURCE_REQUIRED_CHOICE_PREFIX, type ExternalProposal, type ExternalProposalAssetFlowItem,
  type ExternalProposalParty, type ProposalReviewModel } from "../../core/proposal/types.js";
import { externalProposalActionPlanDataSchema } from "../../core/proposal/schemas.js";
import { proposalDeclarations, proposalFlows } from "../../core/proposal/proposalDeclarations.js";
import { t } from "../../../review-app/src/i18n/i18n.js";
import { REVIEW_UI_LABELS } from "../../core/action/types.js";
import "./workflow.css";

// Labels describe backend facts; they never grant an action or infer an outcome.
const reviewSessionLabels: Record<NonNullable<ReviewView["review"]>["status"], string> = {
  ...REVIEW_UI_LABELS,
  proposed: "Review not prepared", awaiting_wallet: "Wallet connection needed",
  wallet_connected: "Review not prepared", expired: "Review expired"
};
const transactionRequestLabels: Record<NonNullable<ReviewView["request"]>["requestStatus"], string> = {
  awaiting_signature: "Waiting for approval in your wallet", submitting: "Submitting transaction",
  awaiting_chain_result: "Waiting for transaction result", stopped: "Approval request stopped",
  request_failed: "Approval request ended", outcome_unknown: "Transaction result not confirmed", completed: "Transaction result confirmed"
};
type Review = NonNullable<ReviewView["review"]>;

function matchingProposal(plan: Review["plan"], model: ProposalReviewModel): ExternalProposal | undefined {
  if (plan.adapterId !== "external-proposal-review" || plan.actionKind !== model.proposalType) return;
  const parsed = externalProposalActionPlanDataSchema.safeParse(plan.adapterData);
  if (!parsed.success || parsed.data.contractVersion !== model.contractVersion) return;
  const source = parsed.data.requestedIntent;
  if (source.createdAt !== model.freshness.proposalCreatedAt || source.expiresAt !== model.freshness.proposalExpiresAt) return;
  const choices = model.requiredUserChoices.filter((choice) => choice.id.startsWith(SOURCE_REQUIRED_CHOICE_PREFIX));
  if (!sameJson(source.requiredUserChoices ?? [], choices.map((choice) => choice.reason))) return;
  const declared = proposalDeclarations(source);
  for (const key of Object.keys(declared) as Array<keyof typeof declared>) {
    if (!sameJson(declared[key], model[key])) return;
  }
  return source;
}

function proposalRecipient(recipient: ExternalProposalParty): HTMLElement {
  const value = element("span");
  if (recipient.label) value.append(element("bdi", undefined, recipient.label));
  if (recipient.label && recipient.address) value.append(" · ");
  if (recipient.address) value.append(mono(recipient.address));
  return value;
}

function proposalFlow({ direction, amount, recipient }: ExternalProposalAssetFlowItem, recipientUnavailable = false): HTMLElement {
  const label = { outgoing: "Proposed send", expected_incoming: "Proposed receive", fee: "Proposed fee" }[direction];
  const item = element("div", "proposal-flow");
  item.setAttribute("role", "group");
  item.setAttribute("aria-label", label);
  const value = element("strong", undefined, amount.amountDisplay);
  if (amount.symbol) value.append(" ", element("bdi", undefined, amount.symbol));
  if (amount.denomination) value.append(" (denomination: ", element("bdi", undefined, amount.denomination), ")");
  item.append(row(label, value));
  if (!recipientUnavailable) item.append(row("Proposed recipient", recipient ? proposalRecipient(recipient) : "Not specified"));
  if (amount.coinType) item.append(row("Declared coin type", mono(amount.coinType)));
  return item;
}

function appendProposalFlows(node: HTMLElement, model: ProposalReviewModel, source?: ExternalProposal): void {
  const { recipient } = model.proposedAction;
  if (model.proposalType === "sui_action" && recipient) node.append(row("Action recipient", proposalRecipient(recipient)));
  if (source) {
    for (const flow of proposalFlows(source)) node.append(proposalFlow(flow));
    return;
  }

  // A single payment names its recipient directly. A party list cannot
  // establish which of the direction-grouped amounts belongs to whom.
  const { outgoing, expectedIncoming, fees } = model.assetFlow;
  if (model.proposalType === "payment" && recipient && outgoing.length === 1 && !expectedIncoming.length && !fees.length) {
    node.append(proposalFlow({ direction: "outgoing", amount: outgoing[0]!, recipient }));
    return;
  }
  if (outgoing.length || expectedIncoming.length || fees.length) {
    node.append(element("p", "ui-note", "Recipient details for individual amounts are unavailable."));
    for (const [direction, amounts] of [["outgoing", outgoing], ["expected_incoming", expectedIncoming], ["fee", fees]] as const) {
      for (const amount of amounts) node.append(proposalFlow({ direction, amount }, true));
    }
  }
  for (const party of model.recipients) node.append(row("Listed recipient", proposalRecipient(party)));
}

function proposalFacts(plan: Review["plan"], checks: NonNullable<Review["plan"]["preliminaryChecks"]>): HTMLElement {
  const proposal = plan.reviewModel!;
  const recordsAssumptions = proposal.unsupportedClaims.some((claim) => claim.id === SOURCE_ASSUMPTIONS_UNVERIFIED);
  const original = matchingProposal(plan, proposal);
  const source = !!original?.assumptions?.length === recordsAssumptions ? original : undefined;
  const node = section("External proposal — view only");
  node.append(element("p", undefined, proposal.proposedAction.title));
  const detail = accordion("Details");
  const sourceKinds: Record<ProposalReviewModel["proposalSource"]["kind"], string> = {
    mcp_server: "MCP server", ai_client: "AI client", user: "User", other: "Other"
  };
  const timingLabels: Record<ProposalReviewModel["freshness"]["status"], string> = {
    current: "Current at evaluation", expired: "Expired at evaluation",
    created_in_future: "Created after evaluation time", expiry_not_provided: "Expiry not provided"
  };
  node.append(element("p", "ui-note", proposal.nonSignableReason.message),
    row("Source", proposal.proposalSource.name), row("Source kind", sourceKinds[proposal.proposalSource.kind]),
    row("Action", proposal.proposedAction.kind === "payment" ? "Payment" : "Sui action"),
    row("Purpose", proposal.proposedAction.purpose), row("Declared network", proposal.proposedAction.network));
  for (const target of proposal.targets) {
    if (typeof target === "string") { node.append(row("Proposed target", target)); continue; }
    node.append(row("Proposed target", target.label ?? "Sui action target"));
    detail.body.append(element("h3", "ui-section-title", "Target details"));
    for (const [key, label] of [["packageId", "Package"], ["module", "Module"], ["function", "Function"], ["objectId", "Object"]] as const) {
      if (target[key]) detail.body.append(row(label, mono(target[key])));
    }
  }
  appendProposalFlows(node, proposal, source);
  if (source?.assumptions?.length) {
    for (const assumption of source.assumptions) {
      node.append(row("Unverified source assumption", element("bdi", "proposal-assumption", assumption)));
    }
  } else if (recordsAssumptions) {
    node.append(row("Unverified source assumptions", "The original text is unavailable."));
  }
  node.append(row("Declared timing", timingLabels[proposal.freshness.status]), element("p", "ui-note", proposal.freshness.reason));
  // Older wording may claim that the source text is displayed even when unavailable.
  const otherClaims = proposal.unsupportedClaims.filter((claim) => claim.id !== SOURCE_ASSUMPTIONS_UNVERIFIED);
  for (const group of [proposal.missingEvidence, proposal.requiredUserChoices, otherClaims]) {
    for (const item of group) node.append(row(item.label, item.reason));
  }
  if (proposal.proposalSource.reference) detail.body.append(row("Source reference", proposal.proposalSource.reference));
  detail.body.append(row("Proposal created", timeValue(proposal.freshness.proposalCreatedAt)),
    row("Proposal expires", proposal.freshness.proposalExpiresAt ? timeValue(proposal.freshness.proposalExpiresAt) : "Not provided"),
    row("Evaluated at", timeValue(proposal.freshness.evaluatedAt)));
  const evidence = element("div"); evidence.append(element("h3", "ui-section-title", "Proposal information"));
  for (const fact of proposal.evidenceUsed) evidence.append(row(fact.label, fact.summary));
  const passed = element("div"); passed.append(element("h3", "ui-section-title", "Passed proposal checks"));
  for (const check of checks.filter((item) => item.status === "pass")) passed.append(row(check.label, check.message));
  detail.body.append(evidence);
  if (passed.children.length > 1) detail.body.append(passed);
  node.append(detail.details);
  return node;
}

type ReviewFacts = Pick<ClosedReviewCard, "review" | "reviewTarget" | "netGasMist">;
function displayedReviewAccount(data: ReviewFacts): string | undefined {
  return data.review?.account ?? data.reviewTarget?.account;
}

function reviewedConditions(data: ReviewFacts): HTMLElement {
  const review = data.review!, human = review.state?.humanReadableReview, plan = review.plan;
  const node = section(human?.kind==="predict_order_review" ? plan.title : human?.proposedAction.title ?? plan.title);

  const address = displayedReviewAccount(data);
  const receivesHere = human?.recipients.some((item) => item.role === "output_recipient" && item.address === address);
  node.append(row(review.account ? receivesHere ? "Send and receive account" : "Reviewed account" : "Account to review", address ? monoShort(address) : "Not selected"), row("Network", t.common.mainnet));
  if (human?.kind === "predict_order_review") {
    const order = human.order, s = order.selection, p = order.preparation, q = order.quote;
    const usdc = (value: string) => displayPredictUsdc(value) + " USDC";
    const instant = (value: string) => new Date(Number(value)).toISOString();
    node.append(row("Direct approval","WalletConnect · this order only"),
      row("BTC " + s.side, (s.side === "UP" ? "Above " : "At or below ") + rawToDisplay(s.referenceRaw,predictDeployment.referenceDecimals) + " USD"),
      row("Expiry",timeValue(s.expiresAt)), row("Maximum total debit",usdc(s.budgetRaw)),
      row("Estimated total cost",usdc(String(BigInt(q.cost) + BigInt(order.feeRaw)))),
      row("Quoted gross payout on win",usdc(q.quantity)), row("Payout slippage",rawToDisplay(String(s.slippageBps),2) + "%"),
      row("Minimum gross payout on a winning fill",usdc(order.minQuantityRaw)),
      element("p","ui-note","A losing fill can pay zero. A refund can retain the order fee. Slippage applies to payout size. It does not measure the chance of winning. SUI gas is separate."),
      row("Order fee cap",usdc(order.feeRaw)), row("Maximum fill cost",usdc(order.maxCostRaw)),
      row("Estimated premium",usdc(q.premium)), row("Trading fee",usdc(q.tradingFee)), row("Subsidy",usdc(q.subsidy)),
      row("Inventory impact",usdc(q.impact)), row("Penalty",usdc(q.penalty)), row("Builder fee",usdc(q.builderFee)),
      row("Available at review",usdc(order.balanceRaw)), row("Retained at placement",usdc(p.retainedRaw)),
      ...(p.rules?.orderLimitRaw != null ? [row("Order limit",usdc(p.rules.orderLimitRaw))] : []),
      ...(p.rules?.roundLimitRaw != null ? [row("Round limit",usdc(p.rules.roundLimitRaw))] : []),
      row("Game loss capacity at review",usdc(order.capacityRaw)), row("Game",p.preparationId + " · revision " + p.revision),
      row("Pricing must precede",instant(order.cutoffMs)), row("Pricing preview",instant(order.tauMs)),
      row("Reference ticks",order.lowerTick + " – " + order.higherTick), row("Market",mono(s.marketId)),
      row("Queue",mono(order.queueId)), row("Predict wrapper",mono(p.wrapperId)),row("Predict account",mono(p.accountId)));
  } else if (human?.kind === "predict_funding_review") {
    const t = human.funding;
    node.append(row("Predict wrapper", mono(t.wrapperId)), row("Predict account", mono(t.accountId)), ...predictExposureRows(human.exposure));
    if (t.movement !== "create") node.append(row("Amount", displayPredictUsdc(t.amountRaw) + " USDC"),
      row("From", mono(t.movement === "withdraw" ? t.wrapperId : t.account)), row("To", mono(t.movement === "withdraw" ? t.account : t.wrapperId)));
  } else if (human) {
    for (const amount of human.assetFlow.outgoing) node.append(row("You send, up to", `${rawToDisplay(amount.rawAmount, amount.decimals)} ${amount.symbol}`));
    const flow = human.assetFlow.inputFlow, input = human.assetFlow.outgoing[0];
    if (flow && input) {
      node.append(row("Expected input spend", `${rawToDisplay(flow.expectedSpendRaw, input.decimals)} ${input.symbol}`),
        row("Expected input returned", `${rawToDisplay(flow.expectedReturnRaw, input.decimals)} ${input.symbol}`));
      if (flow.fee.kind === "base_fee_waived") node.append(row("Quoted base trading fee", "0 · pool fee exemption"));
      if (flow.fee.kind === "included_in_input") {
        node.append(row("Trading fee", `Included in ${input.symbol} spend. The quote does not itemize the fee.`));
      }
    }
    for (const amount of human.assetFlow.expectedIncoming) node.append(row("Expected to receive", `${rawToDisplay(amount.rawAmount, amount.decimals)} ${amount.symbol}`));
    for (const amount of human.assetFlow.minimumIncoming) node.append(row(review.state?.transactionReviewData?.slippageOrMinOut.enforcement ? "Minimum received on success" : "Minimum receive in this review", `${rawToDisplay(amount.rawAmount, amount.decimals)} ${amount.symbol}`));
    for (const amount of human.assetFlow.fees) node.append(row("Estimated trading fee", `${rawToDisplay(amount.rawAmount, amount.decimals)} ${amount.symbol}`));
    if (flow?.fee.kind === "separate_coin" && human.assetFlow.separateFeeBudgetRaw != null) {
      const asset = flow.fee.amount.asset;
      const supplied = BigInt(human.assetFlow.separateFeeBudgetRaw);
      const target = human.assetFlow.feeTargetRaw;
      if (target !== undefined) {
        node.append(row("Target fee allocation", `${rawToDisplay(target, asset.decimals)} ${asset.symbol}`),
          row("Extra available above the quoted fee", `${rawToDisplay((supplied - BigInt(flow.fee.amount.raw)).toString(), asset.decimals)} ${asset.symbol}`));
        if (supplied < BigInt(target)) node.append(element("p", "ui-note", "Your balance limits the fee allowance. A change in price or filled quantity could make this transaction fail and use gas."));
      }
      node.append(row("Allocated for trading fees", `${rawToDisplay(human.assetFlow.separateFeeBudgetRaw, asset.decimals)} ${asset.symbol}`));
    }
    for (const recipient of human.recipients.filter((item) => item.address !== address)) node.append(row("Receiving account", mono(recipient.address)));
  } else {
    for (const amount of plan.assetFlowPreview.outgoing) node.append(row("Requested send", `${amount.amount} ${amount.symbol}`));
    for (const amount of plan.assetFlowPreview.expectedIncoming) node.append(amount.amountKind === "display_intent" && amount.amount === "unknown"
      ? row("Receive asset", `${amount.symbol} · amount not estimated yet`)
      : row("Proposed receive", `${amount.amount} ${amount.symbol}`));
  }
  const budget = review.state?.transactionReviewData?.gas.gasBudgetRaw;
  if (data.netGasMist !== undefined || budget !== undefined) node.append(row("Estimated network fee",
    `${data.netGasMist !== undefined ? suiAmount(data.netGasMist) : "Estimate unavailable"}${budget !== undefined ? ` · Network fee limit (gas budget): ${suiAmount(budget)}` : ""}`));
  return node;
}

function reviewDetails(review: Review, historical = false): HTMLElement {
  const node = section(), state = review.state, human = state?.humanReadableReview;
  node.append(row("Summary", human?.proposedAction.summary ?? review.plan.summary), row("Protocol", review.plan.protocol));
  if (human?.freshness.quotedAt) node.append(row("Quote received", timeValue(human.freshness.quotedAt)));
  if (human) node.append(row("Estimates checked at", timeValue(human.freshness.evaluatedAt)), row("Estimates expire", timeValue(human.freshness.expiresAt)));
  if (!state) { node.append(element("p", "ui-note", "This proposal has not been checked for a wallet account yet.")); return node; }
  if (state.evidenceValidity === "invalidated") node.append(element("p", "ui-note",
    "Details from the earlier, unsuccessful review. They are no longer current; the reason that review failed is kept below."));
  const gas = state.simulation?.gasCostSummary;
  if (gas) node.append(element("h3", "ui-section-title", "Estimated network fee breakdown"), element("p", "ui-note", t.receipt.estimatedNetFeeExplanation),
    ...gasRows({ computationMist: gas.computationCostRaw, storageMist: gas.storageCostRaw, storageRebateMist: gas.storageRebateRaw }));
  if (state.transactionReviewData?.gas.gasBudgetRaw !== undefined) node.append(element("p", "ui-note", t.receipt.gasLimitExplanation));
  const policy = state.transactionReviewData?.slippageOrMinOut;
  if (policy?.minOutRaw !== undefined) node.append(row("Minimum receive (raw units)", policy.minOutRaw));
  if (policy?.maxSlippageBps !== undefined) node.append(row(policy.maxSlippageSource === "action_request" ? "Requested maximum slippage (basis points)" : "Maximum slippage (basis points)", String(policy.maxSlippageBps)));
  if (policy?.policySource) node.append(row("Minimum receive calculation", policy.policySource === "user_explicit" ? "Based on your explicit slippage choice" : "Calculated from the quote and requested slippage limit"));
  for (const change of state.simulation?.balanceChanges ?? []) {
    const amount = human?.kind === "swap_human_readable_review" && [...human.assetFlow.outgoing, ...human.assetFlow.expectedIncoming, ...human.assetFlow.fees].find((item) => item.coinType === change.coinType);
    node.append(row(`Estimated balance change · ${change.address}`, amount ? `${signedRawToDisplay(change.amount, amount.decimals)} ${amount.symbol}` : `${change.amount} raw units · ${change.coinType}`));
  }
  for (const change of state.simulation?.objectChanges ?? []) node.append(row(`Simulated object · ${change.objectId}`,
    `${change.inputState} → ${change.outputState} · ${change.idOperation}${change.objectType ? ` · ${change.objectType}` : ""}`));
  if (human) {
    const preparation = section("Notes from the initial review checks");
    preparation.append(element("p", "ui-note", "Recorded before the final checks. These notes describe that earlier step, not the transaction result."));
    for (const fact of human.evidenceUsed) preparation.append(row(fact.label, fact.summary));
    for (const gap of [...human.missingEvidence, ...human.unsupportedClaims, ...human.requiredUserChoices.filter((item) => item.id === "wallet_authorization_later")]) preparation.append(row(gap.label, gap.reason));
    node.append(preparation);
  }
  if (historical) for (const gap of (human?.requiredUserChoices ?? []).filter((item) => item.id !== "wallet_authorization_later")) node.append(row(gap.label, gap.reason));
  for (const check of state.checks.filter((item) => historical || item.status === "pass")) node.append(row(check.label, check.message));
  for (const source of state.transactionReviewData?.sourceReferences ?? []) node.append(row(source.source, timeValue(source.verifiedAt)));
  return node;
}

function pendingReviewDecision(snapshot: CardSnapshot, data: ReviewView, act?: (input: Record<string, unknown>) => void, context?: CardViewContext, approvalVisible = true): HTMLDivElement {
  const review = data.review!, proposal = review.plan.reviewModel;
  const checks = review.state?.checks ?? review.plan.preliminaryChecks ?? [];
  const decision = element("div", "workflow-decision");
  const obsolete = data.nextStep.reason === "order_review_unavailable";
  if (data.checkedGameCapacityRaw !== undefined) {
    decision.append(row("Game loss capacity at last check", displayPredictUsdc(data.checkedGameCapacityRaw) + " USDC"));
  }
  const status = row("Status", obsolete ? "Order unavailable" : review.preparing ? "Updating review…" : reviewSessionLabels[review.status]);
  if (!proposal) status.classList.add("review-status");
  status.setAttribute("role", "status"); decision.append(status);
  if (!proposal && data.walletAvailability.status !== "available") decision.append(element("p", "ui-note", data.walletAvailability.message));
  if (review.accountRequestPending) decision.append(element("p", "ui-note", "An earlier transaction request for this account is still being processed. This review can continue when that work finishes."));
  const feedback = element("div", "review-action-feedback");
  if (!proposal && act && data.mode === "review" && snapshot.state === "ready") {
    appendReviewActions(decision, feedback, data, act, context?.automaticPaused, approvalVisible);
  } else decision.append(feedback);
  if (review.error) feedback.append(element("p", "ui-note", review.error));
  for (const check of checks.filter((item) => item.status !== "pass")) {
    // This check is the backend's renewal prerequisite, not a failed
    // computation. The lifecycle displays its progress beside the button.
    if (!proposal && act && data.mode === "review" && snapshot.state === "ready" && review.state?.refreshReason === "review_evidence_stale" && check.id === "private_review_artifacts_refresh_required") continue;
    feedback.append(element("p", proposal && check.status === "fail" ? "ui-error" : "ui-note", `${check.label}: ${check.message}`));
  }
  if (!obsolete) for (const gap of (review.state?.humanReadableReview?.requiredUserChoices ?? []).filter((item) => item.id !== "wallet_authorization_later")) decision.append(row(gap.label, gap.reason));
  if (!review.plan.reviewModel && data.mode !== "review_manage") {
    if (context?.automaticPaused && snapshot.state === "ready") decision.append(element("p", "ui-note", "Automatic review updates are paused in this card."));
  }

  return decision;
}

// A live review owns its displayed material separately from the latest action
// projection. Renewal never turns retained display facts into current authority.
function liveReviewView(initial: CardSnapshot, initialData: ReviewView, act: (input: Record<string, unknown>) => void, initialContext?: CardViewContext) {
  const node = element("div", "workflow-card"), graphSlot = element("div"), primary = section();
  const materialStatus = element("p", "ui-note review-material-status"), facts = element("div", "review-material-facts"), controls = element("div");
  const detail = accordion("Details");
  let snapshot = initial, data = initialData, context = initialContext, shown = initialData;
  let disposed = false, drawing = false, drawSerial = 0, detailsRendered = false;
  let graph: ReturnType<typeof createTransactionGraph> | undefined;
  const dispose = () => { if (!disposed) { disposed = true; drawSerial += 1; graph?.dispose(); } };
  try {
    const materialKey = (value: ReviewView) => JSON.stringify(value.review?.state);
    let shownKey = materialKey(shown), pendingKey: string | undefined;
    const graphData = initialData.review!.state?.ptbVisualization?.mermaid;
    if (graphData) { graph = createTransactionGraph({ source: "review", mermaid: graphData }); graphSlot.append(graph.node); }
    else graphSlot.append(element("p", "ui-note", "The transaction graph appears when reviewed material is available."));
    const action = (input: Record<string, unknown>) => {
      if (disposed || !data.allowedActions.includes(input.action as ReviewView["allowedActions"][number])) return;
      if (input.action === "request_signature" && (drawing || materialKey(data) !== shownKey || input.reviewRevision !== data.review!.reviewRevision)) return;
      act(input);
    };
    const renderDetails = () => {
      const body = reviewDetails(shown.review!);
      body.append(element("p", "ui-note", shown.review.strategyProposal ? STRATEGY_RECOVERY : "To change the transaction, ask for a new review in chat."), element("p", "ui-note", data.boundary));
      detail.body.replaceChildren(body); detailsRendered = true;
    };
    const renderControls = () => {
      materialStatus.dataset.previous = String(data.nextStep.reason === "order_review_unavailable" || drawing || data.review!.preparing || materialKey(data) !== shownKey || data.review!.status !== "ready_for_wallet_review");
      materialStatus.dataset.currentLabel = shown.review!.state?.humanReadableReview?.kind === "predict_order_review"
        ? "Estimates at review" : "Current estimates";
      materialStatus.dataset.previousLabel = shown.review!.state?.humanReadableReview ? "Previous estimates · not current" : "Amounts not checked yet";
      materialStatus.textContent = materialStatus.dataset.previous === "true" ? materialStatus.dataset.previousLabel : materialStatus.dataset.currentLabel;
      controls.replaceChildren(pendingReviewDecision(snapshot, data, action, context, !drawing));
    };
    facts.append(reviewedConditions(shown));
    primary.append(materialStatus, facts, controls); node.append(graphSlot, primary, detail.details);
    renderControls();
    detail.details.addEventListener("toggle", () => {
      if (disposed || detailsRendered || !detail.details.open || !detail.details.isConnected) return;
      try { renderDetails(); }
      catch { detail.body.replaceChildren(element("p", "ui-error", "These details could not be displayed. Close and reopen the details to try again.")); }
    });
    const commit = (next: ReviewView, key: string, notify = false) => {
      shown = next; shownKey = key; drawing = false; pendingKey = undefined;
      facts.replaceChildren(reviewedConditions(shown));
      if (detail.details.open) renderDetails(); else { detail.body.replaceChildren(); detailsRendered = false; }
      renderControls(); if (notify) context?.onDisplayChange?.();
    };
    return { node, pending: () => drawing, update(next: CardSnapshot, nextContext: CardViewContext): boolean {
      if (disposed || next.state !== "ready") return false;
      const parsed = reviewViewSchema.parse(next.data), review = parsed.review;
      if (parsed.mode !== "review" || parsed.request || !review || review.plan.reviewModel ||
        review.reviewSessionId !== data.review!.reviewSessionId || review.plan.id !== data.review!.plan.id || review.account !== data.review!.account ||
        displayedReviewAccount(parsed) !== displayedReviewAccount(data)) return false;
      snapshot = next; data = parsed; context = nextContext;
      const key = materialKey(data);
      if (!review.preparing && review.status === "ready_for_wallet_review" && review.state?.humanReadableReview) {
        if ((key !== shownKey || drawing) && key !== pendingKey) {
          const serial = ++drawSerial;
          const mermaid = review.state.ptbVisualization?.mermaid;
          if (!mermaid) {
            graph?.dispose(); graph = undefined; graphSlot.replaceChildren(element("p", "ui-note", "The transaction graph is unavailable."));
            commit(data, key);
          } else {
            drawing = true; pendingKey = key;
            let completion;
            if (!graph) { graph = createTransactionGraph({ source: "review", mermaid }); graphSlot.replaceChildren(graph.node); completion = graph.ready; }
            else completion = graph.update(mermaid);
            void completion.then((outcome) => {
              if (disposed || serial !== drawSerial || outcome === "discarded") return;
              // The graph and facts commit together. A later stale projection may
              // keep them as explicitly historical facts, never as action input.
              commit(parsed, key, true);
            });
          }
        }
      }
      renderControls(); return true;
    }, dispose };
  } catch (error) { dispose(); throw error; }
}

function orderFacts(request: TransactionRequest) {
  const order = request.predictOrder;
  if (!order) return [];
  const e = order.evidence, unavailable = "Unavailable";
  const show = (raw: string | null | undefined) => raw == null ? unavailable : displayPredictUsdc(raw) + " USDC";
  return [row("Order at last check",order.status.replaceAll("_"," ")), row("Record",e.enqueue?.recordId ?? unavailable),
    row("Queue checked through checkpoint",e.throughCheckpoint ?? unavailable),
    row("Latest observed checkpoint",e.observedTip ?? unavailable),
    row("Market result",order.outcome ?? "Unconfirmed"),
    row("Filled position result",order.won === null ? unavailable : order.won ? "Won" : "Lost"),
    row("Escrow debit",show(order.escrowDebitRaw)),
    row("Fill cost",show(order.fillCostRaw)), row("Order fee retained",show(order.retainedFeeRaw)),
    row("Change before parking",show(order.changeRaw)), row("Refund before parking",show(order.refundRaw)),
    row("Parked at last covered checkpoint",show(order.parkedRaw)), row("Verified payout",show(order.payoutRaw)),
    row("Outstanding risk",show(order.outstandingRiskRaw)), row("Observed balance before",show(order.terms.balanceRaw)),
    row("Observed balance after",show(e.balanceAfter?.availableRaw)), row("Balance checkpoint",e.balanceAfter?.checkpoint ?? unavailable),
    row("Click reported by card",e.clientClickAt ?? unavailable), row("Request admitted",request.createdAt),
    row("Signing requested",e.signingRequestedAt ?? unavailable),row("Wallet response",e.walletRespondedAt ?? unavailable),
    row("Signature verified",request.signatureVerifiedAt ?? unavailable),row("Submission admitted",request.submissionAdmittedAt ?? unavailable),
    row("Placed on Sui",e.enqueue ? new Date(Number(e.enqueue.placedAtMs)).toISOString() : unavailable),
    ...e.events.map(event => row(event.kind,mono(event.digest + " · event " + event.eventIndex))),
    element("p","ui-note","Transaction success alone does not establish a fill or payment. Ask in chat to check this attempt again.")];
}

function transactionFacts(request: TransactionRequest, recordedMessage?: string): HTMLElement {
  const facts = section();
  facts.append(row("Transaction hash", mono(request.transactionDigest)), ...orderFacts(request));
  if (request.lastObservation) {
    const message = receiptObservationMessages[request.lastObservation.kind];
    if (message !== recordedMessage) facts.append(row("Last saved observation", message));
    facts.append(row("Observed at", timeValue(request.lastObservation.observedAt)));
  }
  if (request.lookupFailure && !request.execution) {
    const message = lookupFailureMessages[request.lookupFailure.reason];
    if (message !== recordedMessage) facts.append(row("Latest check", message));
    facts.append(row("Check ended at", timeValue(request.lookupFailure.failedAt)));
  }
  // The request's own cause stays beside a later observation or check, which
  // never replaces it.
  if (request.reason && request.reason !== recordedMessage &&
      (!request.lastObservation || request.reason !== receiptObservationMessages[request.lastObservation.kind])) {
    facts.append(row("Request reason", request.reason));
  }
  if (request.execution) {
    const receipt = request.execution.chainReceipt;
    const outcome = row("Result", request.execution.status === "success" ? "Transaction succeeded on Sui" : "Transaction failed on Sui");
    outcome.setAttribute("role", "status");
    facts.append(outcome, ...fundingRows(receipt), ...failureReasonRows(receipt.effectsStatus), ...failureFactRows(receipt.effectsStatus),
      row("Sender", mono(receipt.sender)), row(t.common.retrievedAt, timeValue(receipt.source.fetchedAt)),
      element("p", "ui-note", "Additional amount and fee details are unavailable. The verified result is retained."));
  }
  return facts;
}

function reviewView(snapshot: CardSnapshot, display?: CardReceiptDisplay, act?: (input: Record<string, unknown>) => void, context?: CardViewContext): CardContent {
  if (snapshot.state === "closed") {
    const data = closedReviewCardSchema.parse(snapshot.data), node = element("div", "workflow-card"), review = data.review;
    if (data.request?.execution && data.receipt && typeof data.receipt === "object" && "status" in data.receipt && data.receipt.status === "found") {
      const history = section("Reviewed conditions");
      history.append(...orderFacts(data.request));
      if (review) history.append(reviewedConditions(data), reviewDetails(review, true));
      return receiptView(receiptForCard(snapshot, display), history);
    }
    if (review?.plan.reviewModel) node.append(proposalFacts(review.plan, review.plan.preliminaryChecks ?? []));
    else if (review) {
      if (review.state?.ptbVisualization) node.append(transactionGraph({ source: "review", mermaid: review.state.ptbVisualization.mermaid }));
      node.append(reviewedConditions(data));
      const detail = accordion("Details"); detail.body.append(reviewDetails(review, !!data.request)); node.append(detail.details);
    }
    const label = data.observationStopped ? "Result checking stopped"
      : data.mode === "review_manage" && data.request && isInitialChainObservation(data.request.requestStatus) ? "Transaction result not confirmed"
      : data.request ? transactionRequestLabels[data.request.requestStatus] : snapshot.reason === "cancelled" ? "Review cancelled" : snapshot.reason === "expired" ? "Review expired" : "Review ended";
    node.append(row("Status", label), element("p", "ui-note", data.result.message), row("Recorded at", timeValue(data.result.recordedAt)));
    if (data.request) node.append(transactionFacts(data.request, data.result.message));
    return { node, dispose: () => disposePtbGraphs(node) };
  }
  const data = reviewViewSchema.parse(snapshot.data), review = data.review;
  if (!review) throw new Error("Review data is unavailable.");
  if (act && snapshot.state === "ready" && data.mode === "review" && !data.request && !review.plan.reviewModel) return liveReviewView(snapshot, data, act, context);
  const node = element("div", "workflow-card");
  let disposed = false;
  const action = (input: Record<string, unknown>) => { if (!disposed) act?.(input); };
  const actionButton = (label: string, input: Record<string, unknown>, primary = false) => {
    const control = button(label, () => action(input), primary ? "primary" : "secondary");
    control.dataset.cardAction = String(input.action); control.disabled = !act; return control;
  };
  // A disclosure owns only its DOM. Opening it never calls a service or action.
  const details = (label: string, render: (body: HTMLElement) => void) => {
    const section = accordion(label); let rendered = false;
    section.details.addEventListener("toggle", () => {
      if (disposed || rendered || !section.details.open || !section.details.isConnected) return;
      try { render(section.body); rendered = true; }
      catch { disposePtbGraphs(section.body); section.body.replaceChildren(element("p", "ui-error", "These details could not be displayed. Close and reopen the details to try again.")); }
    });
    return section.details;
  };
  try {
    const request = data.request, execution = request?.execution;
    if (execution) {
      const historical = section("Reviewed conditions");
      historical.append(reviewedConditions(data), reviewDetails(review, true), element("p", "ui-note", data.boundary));
      if (data.receipt && typeof data.receipt === "object" && "status" in data.receipt && data.receipt.status === "found") {
        historical.append(...orderFacts(request));
        const rendered = receiptView(receiptForCard(snapshot, display), historical);
        return { ...rendered, dispose: () => { disposed = true; rendered.dispose(); } };
      } else {
        const facts = transactionFacts(request), receipt = execution.chainReceipt;
        node.append(facts, details("Details", (body) => {
          for (const change of receipt.accountBalanceChanges ?? []) body.append(row(change.coinType, `${change.amountRaw} raw units`));
          for (const call of receipt.packageCalls ?? []) body.append(row("Package call", call.target));
          body.append(historical);
        }));
      }

    } else {
      const proposal = review.plan.reviewModel;
      const checks = review.state?.checks ?? review.plan.preliminaryChecks ?? [];
      if (!proposal) node.append(review.state?.ptbVisualization
        ? transactionGraph({ source: "review", mermaid: review.state.ptbVisualization.mermaid })
        : element("p", "ui-note", "The transaction graph appears when reviewed material is available."));
      const primary = proposal ? proposalFacts(review.plan, checks) : reviewedConditions(data);
      let decision = element("div", "workflow-decision");
      // A known outcome whose local record is not saved yet is neither an open
      // approval nor current chain work; the server's own decision says so.
      const status = row("Status", request && data.requestProgress === "settlement_pending"
        // Settlement is progress only: it says nothing about whether the
        // wallet answered or whether the request reached it.
        ? request.requestStatus === "awaiting_signature" ? "This approval request has ended here. Saving its outcome has not finished. A later approval will not be submitted. Nothing was submitted."
          : "The last result check ended. Saving its outcome here has not finished."
        : data.observationStopped && request && isInitialChainObservation(request.requestStatus)
        ? "Result checking stopped"
        : request?.requestStatus === "awaiting_signature" && data.approvalWindowClosed ? "Approval time ended. A later approval will not be submitted."
        : request?.requestStatus === "awaiting_signature" && data.walletReplyChecking ? "Checking the wallet's reply. Nothing has been submitted yet."
        : request ? transactionRequestLabels[request.requestStatus]
          : review.preparing ? "Updating review…" : reviewSessionLabels[review.status]);
      if (!request && !proposal) status.classList.add("review-status");
      status.setAttribute("role", "status"); decision.append(status);
      if (!proposal && (!request || request.requestStatus === "awaiting_signature") && data.walletAvailability.status !== "available") decision.append(element("p", "ui-note", data.walletAvailability.message));
      if (request) {
        if (data.lookupIssue) decision.append(element("p", "ui-error", data.lookupIssue));
        if (request.lastObservation && !request.execution) decision.append(row("Last saved observation", receiptObservationMessages[request.lastObservation.kind]),
          row("Observed at", timeValue(request.lastObservation.observedAt)));
        if (request.reason && (!request.lastObservation || request.reason !== receiptObservationMessages[request.lastObservation.kind])) decision.append(element("p", "ui-note", request.reason));
        if (["stopped", "request_failed"].includes(request.requestStatus)) decision.append(element("p", "ui-note", "No chain execution result has been confirmed."));
        if (data.observe && request.requestStatus === "outcome_unknown") decision.append(element("p", "ui-note", "Checking this transaction on Sui…"));
        // The label names the one effect the server offers for this card's stop.
        const stopEffect = data.stopEffect;
        if (act && stopEffect && data.allowedActions.includes("stop_waiting")) {
          decision.append(actionButton(stopEffect === "approval_wait" ? "Stop approval request"
            : stopEffect === "card_wait" ? "Stop waiting on this card" : "Stop checking result", { action: "stop_waiting" }));
          decision.append(element("p", "ui-note", stopEffect === "approval_wait"
            ? "This ends this approval request here. A late wallet approval will not be submitted."
            : stopEffect === "card_wait"
            ? "Automatic result checks are already stopped. This only ends this card's wait; a check already sent may still record its result. It does not cancel the transaction."
            : "Stopping result checks does not cancel the transaction."));
        }
        if (act && !data.observe && data.allowedActions.includes("read_result")) decision.append(actionButton("Check transaction result", { action: "read_result" }));
        if (data.observationStopped) decision.append(element("p", "ui-note", "Automatic result checks are stopped. Checking this transaction cannot sign or resubmit it."));
      } else {
        decision = pendingReviewDecision(snapshot, data, act ? action : undefined, context);
      }
      primary.append(decision); node.append(primary);
      if (!proposal) node.append(details("Details", (body) => {
        if (request) body.append(row("Transaction hash", mono(request.transactionDigest)), row("Request updated", timeValue(request.updatedAt)));
        body.append(reviewDetails(review, !!request), element("p", "ui-note", review.strategyProposal ? STRATEGY_RECOVERY : "To change the transaction, ask for a new review in chat."), element("p", "ui-note", data.boundary));
      }));
    }
    return { node, dispose: () => { disposed = true; disposePtbGraphs(node); } };
  } catch (error) { disposed = true; disposePtbGraphs(node); throw error; }
}

function appendReviewActions(node: HTMLElement, feedback: HTMLElement, data: ReviewView, act?: (input: Record<string, unknown>) => void, automaticPaused = false, approvalVisible = true): void {
  if (!act) return;
  const review = data.review!;
  const slot = element("div", "review-primary-slot");
  const actions = element("div", "review-action-row");
  actions.append(slot);
  if (data.allowedActions.includes("cancel")) {
    const cancel = button("Cancel", () => act({ action: "cancel" }), "danger");
    cancel.setAttribute("aria-label", "Cancel review");
    cancel.dataset.cardAction = "cancel";
    actions.append(cancel);
  }
  const target = data.reviewTarget;
  if (target && data.walletName) node.append(row("Wallet", data.walletName));
  const canApprove = approvalVisible && target && data.allowedActions.includes("request_signature") && review.account === target.account;
  const canPrepare = approvalVisible && target && data.allowedActions.includes("prepare_review") && (!data.automaticAction || automaticPaused);
  if (canApprove || canPrepare) {
    const action = canApprove ? "request_signature" : "prepare_review";
    const label = canApprove ? "Request wallet approval" : automaticPaused ? "Continue review" : review.state || review.error ? "Retry review" : "Update review";
    const control = button(label, () => act({ action,
      ...(canApprove && review.state?.humanReadableReview?.kind === "predict_order_review" ? { clientClickAt: new Date().toISOString() } : {}), connectionId: target!.connectionId, account: target!.account,
      walletRunId: data.walletAvailability.walletRunId, reviewRevision: review.reviewRevision }), "primary");
    control.dataset.cardAction = action; control.classList.add("review-primary-action"); slot.append(control);
  }
  // The action position remains available for current-state recovery without
  // retaining an unavailable approval control.
  const lifetime = element("div", "review-lifetime");
  const remaining = element("span", "review-time-remaining", "Review time remaining");
  remaining.setAttribute("role", "timer");
  lifetime.append(remaining); node.append(actions, lifetime, feedback);

}

export const reviewRenderer = {
  title: "Review transaction",
  guidance(snapshot, context) {
    if (snapshot?.state === "closed") {
      const result = closedReviewCardSchema.safeParse(snapshot.data);
      if (result.success && (result.data.review?.plan.reviewModel || result.data.request?.execution)) return undefined;
      if (result.success && result.data.review?.strategyProposal &&
          (!result.data.request || ["stopped", "request_failed"].includes(result.data.request.requestStatus))) return STRATEGY_RECOVERY;
      if (result.success && !result.data.request && snapshot.reason === "failed") return result.data.result.message;
      return result.success && result.data.request && !["stopped", "request_failed"].includes(result.data.request.requestStatus)
        ? "This card is closed. To check this transaction later, ask in chat for a new result card."
        : "Ask in chat for a new transaction review.";
    }
    const command = walletCommandGuidance(context);
    if (command) return command;
    const parsed = reviewViewSchema.safeParse(snapshot?.data);
    if (context.approvalUnresolved) return "Ask in chat to check the status of this same transaction request.";
    if (!context.confirmed || !parsed.success) return context.recoveryNeeded
      ? "Ask in chat to check this review's status before starting another review." : undefined;
    const data = parsed.data, review = data.review;
    if (review?.strategyProposal && !data.request && (snapshot?.reason === "cancelled" || review.status === "expired" || context.readOnly))
      return STRATEGY_RECOVERY;
    if (snapshot?.reason === "cancelled") return data.request
      ? "This card is closed. To check this transaction later, ask in chat for a new result card."
      : "This card is closed. Ask in chat for a new transaction review.";
    if (!data.request && !snapshot?.input.attemptId && review && !review.plan.reviewModel &&
        (review.status === "expired")) {
      return "Ask in chat for a new transaction review.";
    }
    // An unsettled earlier lookup or an unsaved wallet answer: this card's Check status saves it.
    if ((data.request || snapshot?.input.attemptId) && data.nextStep.kind === "check_status" && data.nextStep.message &&
        LOCAL_SETTLEMENT_REASONS.includes(data.nextStep.reason ?? "")) return data.nextStep.message;
    if (data.request || snapshot?.input.attemptId) return context.recoveryNeeded
      ? "Ask in chat to check the status of this same transaction request." : undefined;
    if (!review || review.plan.reviewModel) return undefined;
    if (data.nextStep.message) return data.nextStep.message;
    if (context.readOnly) return "Ask in chat for a new transaction review.";
    return context.recoveryNeeded && !data.allowedActions.length ? "Ask in chat to check this review's status." : undefined;
  },
  titleFor: (snapshot) => {
    const view = snapshot.state === "closed" ? closedReviewCardSchema.safeParse(snapshot.data) : reviewViewSchema.safeParse(snapshot.data);
    return view.success && view.data.request?.execution ? "Transaction result" : "Review transaction";
  },
  controls: (snapshot, act, display, _wallet = undefined, context = undefined) => reviewView(snapshot, display, act, context),
  result: (snapshot, display, act, _wallet = undefined, context = undefined) => reviewView(snapshot, display, act, context)
} satisfies CardRenderer;

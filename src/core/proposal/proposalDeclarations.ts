import type {
  ExternalProposal,
  ExternalProposalAssetAmount,
  ExternalProposalAssetFlowItem,
  ExternalProposalParty,
  ProposalReviewModel
} from "./types.js";

export function proposalFlows(proposal: ExternalProposal): ExternalProposalAssetFlowItem[] {
  return proposal.type === "payment"
    ? [{ direction: "outgoing", amount: proposal.payment.amount, recipient: proposal.payment.recipient }]
    : proposal.action.assetFlow ?? [];
}

// The existing summaries group amounts by direction and list distinct parties.
// Only the original flow entries preserve item recipients and declaration order.
export function proposalDeclarations(proposal: ExternalProposal): Pick<ProposalReviewModel,
  "proposalId" | "proposalType" | "proposalSource" | "proposedAction" | "assetFlow" | "recipients" | "targets"
> {
  const flows = proposalFlows(proposal);
  const amounts = (direction: ExternalProposalAssetFlowItem["direction"]) =>
    flows.filter((flow) => flow.direction === direction).map((flow) => flow.amount);
  const { recipient, target } = proposal.type === "payment" ? proposal.payment : proposal.action;
  const recipients = flows.flatMap((flow) => flow.recipient ? [flow.recipient] : []);
  if (proposal.type === "sui_action" && recipient) recipients.unshift(recipient);
  return {
    proposalId: proposal.id,
    proposalType: proposal.type,
    proposalSource: proposal.source,
    proposedAction: {
      kind: proposal.type,
      title: proposal.type === "payment"
        ? `Review payment proposal: ${amountLabel(proposal.payment.amount)} to ${partyLabel(proposal.payment.recipient)}`
        : `Review Sui action proposal: ${proposal.action.actionKind}`,
      purpose: proposal.purpose,
      network: proposal.network,
      ...(recipient ? { recipient } : {}),
      ...(target ? { target } : {})
    },
    assetFlow: {
      outgoing: amounts("outgoing"),
      expectedIncoming: amounts("expected_incoming"),
      fees: amounts("fee")
    },
    recipients: dedupeParties(recipients),
    targets: target ? [target] : []
  };
}

function dedupeParties(parties: ExternalProposalParty[]): ExternalProposalParty[] {
  const seen = new Set<string>();
  return parties.filter((party) => {
    const key = `${party.address ?? ""}|${party.label ?? ""}`;
    if (seen.has(key)) {
      return false;
    }
    seen.add(key);
    return true;
  });
}

function partyLabel(party: ExternalProposalParty): string {
  return party.label ?? party.address ?? "unspecified recipient";
}

function amountLabel(amount: ExternalProposalAssetAmount): string {
  return `${amount.amountDisplay} ${amount.symbol ?? amount.denomination ?? "unspecified asset"}`;
}

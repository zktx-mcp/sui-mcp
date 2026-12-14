import type { ReviewCheck } from "../action/types.js";

export function adapterNotImplementedCheck(): ReviewCheck {
  return {
    id: "adapter_not_implemented",
    label: "Supported transaction type",
    status: "fail",
    message: "No installed protocol adapter can review this transaction type. Wallet approval is unavailable.",
    source: "adapter"
  };
}

export function accountBoundReviewRequiredCheck(): ReviewCheck {
  return {
    id: "account_bound_review_required",
    label: "Review for your account",
    status: "warning",
    message:
      "This transaction has not been checked for a connected wallet account. Wallet approval and submission are unavailable.",
    source: "adapter"
  };
}

export function signingViaLocalReviewOnlyCheck(): ReviewCheck {
  return {
    id: "signing_via_local_review_only",
    label: "Wallet signing",
    status: "warning",
    message:
      "Wallet signing requires completed review evidence, an explicit user action in the internal Review card and approval in the wallet; the backend verifies the returned transaction digest and signer. MCP responses never contain signing data, transaction bytes, or signing readiness.",
    source: "adapter"
  };
}

export function unsupportedDeepbookSwapPlanIdentityCheck(): ReviewCheck {
  return {
    id: "deepbook_swap_plan_identity_invalid",
    label: "DeepBook plan identity",
    status: "fail",
    message:
      "The proposed transaction does not match the supported DeepBook swap format.",
    source: "adapter"
  };
}

// A quote-source failure check carries only the fixed product message.
// Product-authored input rejections use DEEPBOOK_QUOTE_INPUT_REJECTED_CHECK_ID,
// so their own text keeps a check ID whose author is known.
export const DEEPBOOK_QUOTE_SOURCE_FAILED_CHECK_ID = "deepbook_quote_source_failed";
export const DEEPBOOK_QUOTE_INPUT_REJECTED_CHECK_ID = "deepbook_quote_input_rejected";
export const QUOTE_SOURCE_UNCONFIRMED_MESSAGE =
  "The DeepBook quote source did not return a usable quote. The cause was not confirmed, and no quote was used.";

// Public form of a stored review check, applied at every exit that returns a
// saved review state. Earlier versions placed source exception text in
// quote-source failure messages; whoever wrote such a stored message cannot be
// confirmed, so only the fixed product text is kept. The projection is
// idempotent and leaves the check ID, label, status and source.
export function publicReviewCheck(check: ReviewCheck): ReviewCheck {
  if (check.id !== DEEPBOOK_QUOTE_SOURCE_FAILED_CHECK_ID || check.message === QUOTE_SOURCE_UNCONFIRMED_MESSAGE) return check;
  return { ...check, message: QUOTE_SOURCE_UNCONFIRMED_MESSAGE };
}

export function externalProposalReviewOnlyCheck(): ReviewCheck {
  return {
    id: "external_proposal_review_only",
    label: "View-only proposal",
    status: "fail",
    message:
      "This external proposal is for viewing only. It does not prepare a transaction, request a signature or allow wallet actions.",
    source: "adapter"
  };
}

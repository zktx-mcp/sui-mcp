import type { ReviewCheck, ReviewCheckSource } from "./types.js";

export function passReviewCheck(
  id: string,
  label: string,
  message: string,
  source: ReviewCheckSource
): ReviewCheck {
  return { id, label, status: "pass", message, source };
}

export function failReviewCheck(
  id: string,
  label: string,
  message: string,
  source: ReviewCheckSource
): ReviewCheck {
  return { id, label, status: "fail", message, source };
}

export function staleTransactionMaterial(stage: "object_ownership" | "review_time_simulation"): {
  status: "refresh_required"; refreshReason: "quote_stale"; checks: [ReviewCheck];
} {
  const ownership = stage === "object_ownership";
  return {
    status: "refresh_required", refreshReason: "quote_stale",
    checks: [failReviewCheck(
      ownership ? "transaction_object_ownership_material_unavailable" : "review_time_simulation_material_unavailable",
      ownership ? "Object ownership material" : "Review-time simulation material",
      "The prepared transaction changed, expired or became unavailable. Refresh the review before continuing.", "adapter")]
  };
}

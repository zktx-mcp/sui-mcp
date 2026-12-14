import type { AdapterLifecycleValidator } from "./adapterLifecycleValidation.js";
import { publicReviewCheck } from "../review/reviewChecks.js";
import { reviewStateStructuralInvariantSchema } from "./schemas.js";
import type { ReviewCheck, ReviewState } from "./types.js";

// Public form of a validated review state. Callers validate the stored state and
// its bindings first, then convert; the same input always yields the same output,
// and a state with nothing to convert is returned unchanged (same object).
export function publicReviewState<T extends { checks: ReviewCheck[] }>(state: T): T {
  const checks = state.checks.map(publicReviewCheck);
  return checks.every((check, index) => check === state.checks[index]) ? state : { ...state, checks };
}

export function parseReviewStateStructuralInvariants(input: unknown): ReviewState {
  return reviewStateStructuralInvariantSchema.parse(input) as ReviewState;
}

export function parseLifecycleValidatedReviewState(
  input: unknown,
  validateAdapterLifecycle: AdapterLifecycleValidator,
  externalBackup = false
): ReviewState {
  // Bound diagnostics for external input before producing the canonical stored projection.
  if (externalBackup && !reviewStateStructuralInvariantSchema.validate(input)) throw new Error("Invalid backup review state");
  const parsed = parseReviewStateStructuralInvariants(input);
  if (parsed.adapterLifecycle) {
    validateAdapterLifecycle(parsed.adapterLifecycle);
  }
  return parsed;
}

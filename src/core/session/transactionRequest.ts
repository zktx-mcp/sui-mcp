import { orderResultSchema } from "../action/predictOrderHistory.js";
import { z } from "zod";
import { suiAddressStringSchema, suiTransactionDigestSchema } from "../suiAddress.js";
import { suiChainReceiptEvidenceSchema, suiChainReceiptObservationSchema } from "../action/suiChainReceiptEvidence.js";

export const TRANSACTION_REQUEST_STATUSES = [
  "awaiting_signature", "submitting", "awaiting_chain_result", "stopped",
  "request_failed", "outcome_unknown", "completed"
] as const;
export const transactionRequestStatusSchema = z.enum(TRANSACTION_REQUEST_STATUSES);
export type TransactionRequestStatus = z.infer<typeof transactionRequestStatusSchema>;

// The submission was admitted durably before external I/O. A failed follow-up
// write must not remove its initial observation window or replacement guard.
export const INITIAL_CHAIN_OBSERVATION_STATUSES = ["submitting", "awaiting_chain_result"] as const;
export function isInitialChainObservation(status: TransactionRequestStatus): boolean {
  return INITIAL_CHAIN_OBSERVATION_STATUSES.some((value) => value === status);
}

// This is the existing signing surface's local wait, independent of protocol
// request expiry, card input expiry and the chain observation window.
export const SIGNATURE_WAIT_MS = 90_000;
// How long after the signing deadline a handed-off sign command may wait for
// the SDK child's own dispatch decision before the deadline outcome is stored
// as unconfirmed. It never extends approval or submission authority.
export const SIGN_DISPATCH_DECISION_GRACE_MS = 5_000;
export const CHAIN_RECEIPT_LOOKUP_MAX_AGE_MS = 10 * 60 * 1000;

// Where this installation got a recorded result. `verified_here`: its own node
// read verified the receipt. `imported`: the record came from a backup file and
// is history that this installation did not verify. The local writer sets it;
// a backup never carries it.
export const EXECUTION_ORIGINS = ["verified_here", "imported"] as const;
export type ExecutionOrigin = (typeof EXECUTION_ORIGINS)[number];

const executionShape = z.object({
  reviewSessionId: z.string().min(1),
  attemptId: z.string().min(1),
  planId: z.string().min(1),
  status: z.enum(["success", "failure"]),
  txDigest: suiTransactionDigestSchema,
  failureReason: z.literal("chain_execution_failed").optional(),
  recordedAt: z.string().datetime()
}).strict();
type ExecutionFacts = z.infer<typeof executionShape> & { chainReceipt: { txDigest: string; effectsStatus: { success: boolean } } };
const checkExecution = (result: ExecutionFacts, context: z.RefinementCtx) => {
  if (result.txDigest !== result.chainReceipt.txDigest || (result.status === "success") !== result.chainReceipt.effectsStatus.success) {
    context.addIssue({ code: "custom", message: "Execution must match the observed chain receipt." });
  }
  if ((result.status === "failure") !== (result.failureReason !== undefined)) {
    context.addIssue({ code: "custom", message: "Only a chain failure has a chain execution failure reason." });
  }
};
// The stored record: observed facts only, without a cause or an origin claim.
export const storedTransactionExecutionSchema = executionShape.extend({ chainReceipt: suiChainReceiptObservationSchema }).superRefine(checkExecution);
export type StoredTransactionExecution = z.infer<typeof storedTransactionExecutionSchema>;
export const transactionExecutionSummarySchema = executionShape.extend({
  chainReceipt: suiChainReceiptEvidenceSchema, origin: z.enum(EXECUTION_ORIGINS)
}).superRefine(checkExecution);
export type TransactionExecutionSummary = z.infer<typeof transactionExecutionSummarySchema>;

export const receiptObservationKind = z.enum(["not_found", "wait_timed_out", "access_denied", "wrong_chain", "source_unavailable", "verification_failed"]);
export type ReceiptObservationKind = z.infer<typeof receiptObservationKind>;
export const receiptObservationSchema = z.object({ kind: receiptObservationKind, observedAt: z.iso.datetime() }).strict();
export const receiptObservationMessages: Record<ReceiptObservationKind, string> = {
  not_found: "This node has not returned the transaction. Check the same digest again.",
  wait_timed_out: "The node did not respond in time. Check the same digest again.",
  access_denied: "The node denied access. Restore endpoint access, then check the same digest.",
  wrong_chain: "The endpoint is on a different chain. Restore a Sui mainnet endpoint before checking again.",
  source_unavailable: "The node is unavailable. Check the same digest when access returns.",
  verification_failed: "The observed material did not verify for this request. Check the same digest on a verified mainnet endpoint."
};

// The latest result lookup for the attempt ended without its outcome being
// saved: either the node's answer was read but could not be stored
// (`result_not_saved`), or the saved request could not be checked
// (`request_not_checked`). It is a local storage fact, separate from the node
// observation above and from the request's original reason. A later saved
// observation or result replaces it.
export const LOOKUP_FAILURE_REASONS = ["result_not_saved", "request_not_checked"] as const;
export type LookupFailureReason = (typeof LOOKUP_FAILURE_REASONS)[number];
export const lookupFailureMessages: Record<LookupFailureReason, string> = {
  result_not_saved: "The observed result could not be saved. Check the same digest again.",
  request_not_checked: "The saved request could not be checked. Check the same digest again."
};
export const lookupFailureSchema = z.object({ reason: z.enum(LOOKUP_FAILURE_REASONS), failedAt: z.iso.datetime() }).strict();
export type LookupFailure = z.infer<typeof lookupFailureSchema>;
// The stored `observation_json` column: a node observation, a lookup failure,
// or both. Either fact can stand alone.
export const storedObservationSchema = z.object({
  kind: receiptObservationKind.optional(), observedAt: z.iso.datetime().optional(), lookupFailure: lookupFailureSchema.optional()
}).strict().refine((value) => (value.kind === undefined) === (value.observedAt === undefined) &&
  (value.kind !== undefined || value.lookupFailure !== undefined), "A stored observation needs a node observation or a lookup failure.");
export function storedObservationParts(value: z.infer<typeof storedObservationSchema>): {
  observation?: z.infer<typeof receiptObservationSchema>; lookupFailure?: LookupFailure;
} {
  return { ...(value.kind && value.observedAt ? { observation: { kind: value.kind, observedAt: value.observedAt } } : {}),
    ...(value.lookupFailure ? { lookupFailure: value.lookupFailure } : {}) };
}

export const transactionRequestSchema = z.object({
  attemptId: z.string().min(1),
  reviewSessionId: z.string().min(1),
  planId: z.string().min(1),
  reviewRevision: z.number().int().nonnegative(),
  account: suiAddressStringSchema,
  transactionDigest: suiTransactionDigestSchema,
  requestStatus: transactionRequestStatusSchema,
  revision: z.number().int().nonnegative(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
  lastObservation: receiptObservationSchema.optional(),
  lookupFailure: lookupFailureSchema.optional(),
  signatureVerifiedAt: z.string().datetime().optional(),
  submissionAdmittedAt: z.string().datetime().optional(),
  reason: z.string().optional(),
  predictOrder: orderResultSchema.optional(),
  execution: transactionExecutionSummarySchema.optional()
}).strict().superRefine((request, context) => {
  if (request.lastObservation && (["awaiting_signature","stopped","request_failed","completed"].includes(request.requestStatus) ||
      Date.parse(request.lastObservation.observedAt) < Date.parse(request.createdAt))) {
    context.addIssue({ code: "custom", message: "Receipt observation must belong to an admitted, unresolved digest." });
  }
  if (request.lookupFailure && (!["submitting", "awaiting_chain_result", "outcome_unknown"].includes(request.requestStatus) ||
      Date.parse(request.lookupFailure.failedAt) < Date.parse(request.createdAt))) {
    context.addIssue({ code: "custom", message: "A lookup failure must belong to an admitted, unresolved digest." });
  }
  const execution = request.execution;
  if ((request.requestStatus === "completed") !== (execution !== undefined)) {
    context.addIssue({ code: "custom", message: "Completed requests require an observed execution result." });
  }
  if (execution && (execution.attemptId !== request.attemptId || execution.reviewSessionId !== request.reviewSessionId ||
      execution.planId !== request.planId || execution.txDigest !== request.transactionDigest || execution.chainReceipt.sender !== request.account)) {
    context.addIssue({ code: "custom", message: "Execution identity differs from the admitted request." });
  }
});
export type TransactionRequest = z.infer<typeof transactionRequestSchema>;

export function canReadReceipt(status: TransactionRequestStatus, explicit: boolean): boolean {
  return isInitialChainObservation(status) || explicit && status === "outcome_unknown";
}

// A digest lookup after interruption can establish execution without proving
// this attempt submitted the order. Only the submitting attempt owns payment.
export function canObserveOrder(request: TransactionRequest): request is TransactionRequest & { predictOrder: NonNullable<TransactionRequest["predictOrder"]> } {
  return !!request.predictOrder && !!request.submissionAdmittedAt &&
    request.execution?.origin === "verified_here" && request.execution.status === "success";
}

export function canCheckOrderResult(request: TransactionRequest): boolean {
  return !!request.predictOrder && (canReadReceipt(request.requestStatus, true) || canObserveOrder(request));
}

export function isRequestWaiting(status: TransactionRequestStatus): boolean {
  return status === "awaiting_signature" || isInitialChainObservation(status);
}

// The recorded status is history. Whether work for that attempt actually
// continues is a separate, current fact, decided once per read at one server
// time from the attempt's live record and its owner's in-process facts:
// - `in_progress`: the owner still waits for approval or observes the chain
//   before the stage deadline, or a lookup whose result is used is running in
//   the current owner process;
// - `observation_stopped`: automatic result checks were stopped and no lookup
//   runs; one explicit lookup of the same digest can still be requested;
// - `settlement_pending`: the owner's lookup finished and its failure record
//   or reservation release is still to be saved; a status check saves it
//   before another lookup starts. Also used while the wallet's terminal answer
//   to an approval request (for example a decline) is observed but its status
//   write is unsaved; a status check saves that observed cause;
// - `deadline_elapsed`: the recorded status still waits, but the signing
//   deadline or the initial observation window has ended; nothing new starts
//   and the recorded status changes when the deadline is applied;
// - `work_unconfirmed`: the recorded status needs current work, but this read
//   cannot confirm it (no owner facts, another owner, a reservation without a
//   known running or finished lookup, or no stage deadline); history is kept;
// - `not_resumable`: this database has no live record for the attempt (for
//   example after a backup restore); nothing resumes it.
// A held reservation alone never proves running work. None of these values is
// signing or submission authority; admission checks those again, and none of
// them extends a wait.
export const REQUEST_PROGRESS = ["in_progress", "observation_stopped", "settlement_pending", "deadline_elapsed", "work_unconfirmed", "not_resumable"] as const;
export type RequestProgress = (typeof REQUEST_PROGRESS)[number];
// A lookup running in the current owner process for an attempt. `explicit`
// lookups were requested for the digest; automatic ones serve observation.
export type RequestLookup = "automatic" | "explicit";
export type RequestWorkFacts = {
  // The live request record of this database, when one exists.
  live?: {
    observationStopped: boolean; lookupReserved: boolean;
    // Whether the record belongs to the process reading it. Undefined when
    // the reader has no owner facts (a stored-record read without the owner).
    owned?: boolean | undefined;
    // The stored stage deadlines of the attempt.
    signatureDeadline?: string | undefined; lookupDeadline?: string | null | undefined;
  } | undefined;
  lookup?: RequestLookup | undefined;
  // The owner's lookup ended and its failure record or release is unsaved.
  lookupFinished?: boolean | undefined;
  // The owner observed this attempt's terminal signing outcome (for example a
  // wallet decline) and its status write is unsaved.
  signatureOutcomeUnsaved?: boolean | undefined;
};
// The deadline that ends waiting for this recorded status, when it has one.
function stageDeadline(status: TransactionRequestStatus, live: NonNullable<RequestWorkFacts["live"]>): string | null | undefined {
  return status === "awaiting_signature" ? live.signatureDeadline : isInitialChainObservation(status) ? live.lookupDeadline : undefined;
}
// `at` is the one server time of the read. It uses the same expiry condition
// as the stored deadline transition: a deadline is reached when now >= deadline.
export function requestProgress(status: TransactionRequestStatus, work: RequestWorkFacts, at: Date): RequestProgress | undefined {
  const reserved = !!work.live?.lookupReserved;
  if (!isRequestWaiting(status) && !(status === "outcome_unknown" && (reserved || work.lookup !== undefined))) return undefined;
  const live = work.live;
  if (!live) return "not_resumable";
  // The wallet's answer already ended the wait; only its record is pending.
  if (status === "awaiting_signature" && work.signatureOutcomeUnsaved && live.owned === true) return "settlement_pending";
  const stopped = status !== "awaiting_signature" && live.observationStopped;
  // A lookup whose result is still adopted, by the same owner. An automatic
  // lookup admitted before the window ended stays current until it ends.
  if (work.lookup === "explicit" || work.lookup === "automatic" && !stopped) return "in_progress";
  if (reserved && !work.lookup) return work.lookupFinished && live.owned === true ? "settlement_pending" : "work_unconfirmed";
  if (stopped) return "observation_stopped";
  if (status === "outcome_unknown") return undefined;
  const deadline = stageDeadline(status, live);
  if (!deadline || !Number.isFinite(Date.parse(deadline))) return "work_unconfirmed";
  if (at.getTime() >= Date.parse(deadline)) return "deadline_elapsed";
  return live.owned === true ? "in_progress" : "work_unconfirmed";
}

// The one effect a new user stop can have for a request status. Waiting for
// approval stops the wallet request; submitting and the initial chain wait stop
// only result observation. Every other status cannot start a new user stop.
// Labels, eligibility, retry decisions and stop admission all use this map.
export const USER_STOP_EFFECTS = ["approval_wait", "result_observation"] as const;
export type UserStopEffect = (typeof USER_STOP_EFFECTS)[number];
export function userStopEffect(status: TransactionRequestStatus): UserStopEffect | undefined {
  if (status === "awaiting_signature") return "approval_wait";
  return isInitialChainObservation(status) ? "result_observation" : undefined;
}

export const requestTransitions: Readonly<Record<TransactionRequestStatus, readonly TransactionRequestStatus[]>> = {
  awaiting_signature: ["submitting", "stopped", "request_failed", "outcome_unknown"],
  submitting: ["awaiting_chain_result", "outcome_unknown", "completed"],
  awaiting_chain_result: ["outcome_unknown", "completed"],
  stopped: [],
  request_failed: [],
  outcome_unknown: ["awaiting_chain_result", "completed"],
  completed: []
};

export function canTransitionRequest(from: TransactionRequestStatus, to: TransactionRequestStatus): boolean {
  return requestTransitions[from].includes(to);
}

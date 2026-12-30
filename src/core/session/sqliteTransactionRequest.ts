import { marketAt, originFor, projectOrder } from "./predictMarkets.js";
import { reviewedOrder } from "../action/predictOrder.js";
import { reconcileOrder } from "./predictOrderAccounting.js";
import { reconcileFunding } from "../action/predictFunding.js";
import type { SqliteDatabase } from "../activity/sqliteActivityStoreTypes.js";
import { assertNoForbiddenMcpFields } from "../action/forbiddenFields.js";
import { parseReviewStateStructuralInvariants } from "../action/reviewStateValidation.js";
import { publicReceiptEvidence } from "../action/suiChainReceiptMapping.js";
import type { ReviewState } from "../action/types.js";
import { SessionStoreError } from "./sessionErrors.js";
import { storedObservationParts, storedObservationSchema, storedTransactionExecutionSchema, transactionRequestSchema, type ExecutionOrigin,
  type StoredTransactionExecution, type TransactionExecutionSummary, type TransactionRequest, type TransactionRequestStatus, type RequestWorkFacts } from "./transactionRequest.js";

// Facts from the stored live record alone: they never prove a running lookup
// or an owner still working on the attempt, only the stored deadlines.
export function storedRequestWork(db: SqliteDatabase, attemptId: string): RequestWorkFacts {
  const live = db.prepare(`SELECT observation_stopped,lookup_pending,signature_deadline,lookup_deadline
    FROM live_request_authority WHERE attempt_id=?`).get(attemptId) as { observation_stopped: number; lookup_pending: number;
      signature_deadline: string; lookup_deadline: string | null } | undefined;
  return { live: live ? { observationStopped: live.observation_stopped === 1, lookupReserved: live.lookup_pending === 1,
    signatureDeadline: live.signature_deadline, lookupDeadline: live.lookup_deadline } : undefined };
}

type RequestRow = {
  attempt_id: string; review_session_id: string; plan_id: string; review_revision: number;
  account: string; transaction_digest: string; review_state_json: string; request_status: TransactionRequestStatus;
  revision: number; created_at: string; updated_at: string; reason: string | null;
  predict_order_json: string | null; observation_json: string | null; signature_verified_at: string | null; submission_admitted_at: string | null;
  result_json: string | null; origin: ExecutionOrigin | null;
};

// The admitted review is the evidence the user approved. It is returned only
// when it names the same review, plan, account and transaction as its request.
export function admittedReview(row: Pick<RequestRow, "review_session_id" | "plan_id" | "account" | "transaction_digest" | "review_state_json">): ReviewState {
  const state = parseReviewStateStructuralInvariants(JSON.parse(row.review_state_json));
  if (state.reviewSessionId !== row.review_session_id || state.planId !== row.plan_id || state.account !== row.account ||
      state.transactionReviewData?.reviewedTransactionDigest !== row.transaction_digest) {
    throw new SessionStoreError("session_mismatch", "The saved transaction review does not match its request.");
  }
  return state;
}

// The public form of a stored execution. Its cause is derived on every read from
// the attempt's own approved review and the stored observation, so a restored
// record explains a failure by the same rule and never by a saved conclusion.
export function publicTransactionExecution(stored: StoredTransactionExecution, origin: ExecutionOrigin, admitted: ReviewState | undefined): TransactionExecutionSummary {
  const chainReceipt = publicReceiptEvidence(stored.chainReceipt, admitted?.humanReadableReview?.kind === "predict_order_review" ? undefined : admitted?.transactionReviewData?.slippageOrMinOut.enforcement);
  const review = admitted?.humanReadableReview;
  if (review?.kind === "predict_funding_review" && chainReceipt.effectsStatus.success) {
    chainReceipt.funding = reconcileFunding(review.funding, stored.chainReceipt.fundingEvents, stored.chainReceipt.accountBalanceChanges);
  }
  return { ...stored, origin, chainReceipt };
}

export function readStoredTransactionRequest(db: SqliteDatabase, id: string): TransactionRequest | undefined {
  const row = db.prepare(`SELECT r.*, a.address AS account, e.result_json, e.origin FROM review_requests r
    JOIN accounts a ON a.id=r.account_id AND a.chain_id='sui:mainnet' LEFT JOIN review_executions e ON e.attempt_id=r.attempt_id
    WHERE r.attempt_id=?`).get(id) as RequestRow | undefined;
  if (!row) return undefined;
  const { observation, lookupFailure } = row.observation_json === null ? {}
    : storedObservationParts(storedObservationSchema.parse(JSON.parse(row.observation_json)));
  // The stored reason is the request's own cause, recorded when its status
  // changed. A later node observation is a separate fact and never rewrites
  // that cause on read.
  const reason = row.request_status === "completed" ? undefined : row.reason;
  const stored = row.result_json === null ? undefined : storedTransactionExecutionSchema.parse(JSON.parse(row.result_json));
  const review = admittedReview(row);
  const execution = stored && publicTransactionExecution(stored, row.origin!, review);
  const terms = reviewedOrder(review);
  if (!!terms !== !!row.predict_order_json) throw Error("Missing or misplaced order observations.");
  const result = transactionRequestSchema.parse({ attemptId: row.attempt_id, reviewSessionId: row.review_session_id,
    planId: row.plan_id, reviewRevision: row.review_revision, account: row.account, transactionDigest: row.transaction_digest,
    requestStatus: row.request_status, revision: row.revision, createdAt: row.created_at, updatedAt: row.updated_at,
    ...(observation ? {lastObservation:observation} : {}),
    ...(lookupFailure ? { lookupFailure } : {}),
    ...(reason ? { reason } : {}),
    ...(row.signature_verified_at === null ? {} : { signatureVerifiedAt: row.signature_verified_at }),
    ...(row.submission_admitted_at === null ? {} : { submissionAdmittedAt: row.submission_admitted_at }),
    ...(terms ? { predictOrder: reconcileOrder(terms,projectOrder(terms, JSON.parse(row.predict_order_json!),
      marketAt(db,originFor(db,terms),terms.selection.expiresAt),execution?.status === "success" && !!row.submission_admitted_at),row.transaction_digest,
      row.request_status === "awaiting_signature",!!row.submission_admitted_at,execution?.status) } : {}),
    ...(execution ? { execution } : {}) });
  assertNoForbiddenMcpFields(result);
  return result;
}

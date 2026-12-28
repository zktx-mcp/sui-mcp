import type {
  ExternalActivityCoverageLimitation,
  ExternalActivityCoverageResult,
  ExternalActivityScanRecord,
  ReviewActivityAccountSource
} from "./activityStore.js";

export type ExternalActivityCoverageScope = {
  account: string;
  accountId?: number | undefined;
  accountSource: ReviewActivityAccountSource;
};

export function buildExternalActivityCoverageResult(input: {
  scope: ExternalActivityCoverageScope;
  from: string;
  to: string;
  scans: ExternalActivityScanRecord[];
  scanCount: number;
  storedTransactionCount: number;
  transactionsWithoutTime?: number;
  storedTransactionRange?: ExternalActivityCoverageResult["storedTransactionRange"] | undefined;
  scansTruncated?: boolean | undefined;
  proofIds?: string[];
  // Facts over every relevant stored scan, read with the count before the
  // returned list is capped. When absent, the returned scans are all the
  // relevant scans.
  allScanFacts?: ExternalActivityScanFacts | undefined;
}): ExternalActivityCoverageResult {
  const completeAffectedAccountScanIds = input.proofIds ?? input.scans
    .filter((scan) => scanCompletesAffectedAccountRange(scan, input.from, input.to))
    .map((scan) => scan.scanId);
  const facts = input.allScanFacts ?? externalActivityScanFacts(input.scans.map(scanFlowRow));
  const incompleteScanIds = input.scans
    .filter((scan) => facts.incompleteScanIds.has(scan.scanId))
    .map((scan) => scan.scanId);
  const sentOnlyScanIds = input.scans
    .filter((scan) => scan.kind === "account_scan" && scan.relationship === "sent")
    .map((scan) => scan.scanId);
  const limitations = new Set<ExternalActivityCoverageLimitation>();
  const scansTruncated = input.scansTruncated === true;

  if (input.scanCount === 0) {
    limitations.add("no_stored_activity_scans");
  }
  if (completeAffectedAccountScanIds.length === 0) {
    limitations.add("no_complete_affected_account_scan");
  }
  if (sentOnlyScanIds.length > 0 || facts.sentOnly) {
    limitations.add("sent_only_scan_not_full_account_coverage");
  }
  if (facts.incompleteScanIds.size > 0) {
    limitations.add("scan_window_incomplete");
  }
  if (facts.unbounded || input.scans.some((scan) => scan.fromTimestamp === undefined || scan.toTimestamp === undefined)) {
    limitations.add("scan_window_unbounded");
  }
  if (scansTruncated) {
    limitations.add("scan_records_truncated");
  }
  // Rows a scan counted but did not store because their relation to the
  // account was not confirmed. Only the fact is carried; how many distinct
  // transactions they were, their amounts and times are not known here.
  if (facts.unconfirmedRelation) {
    limitations.add("unconfirmed_relation_rows_not_stored");
  }

  return {
    dataScope: {
      account: input.scope.account,
      from: input.from,
      to: input.to,
      recordCount: input.storedTransactionCount
    },
    accountSource: input.scope.accountSource,
    accountKnown: input.scope.accountId !== undefined,
    requestedRange: {
      from: input.from,
      to: input.to
    },
    coverageStatus: input.scanCount === 0
      ? "no_stored_scans"
      : completeAffectedAccountScanIds.length > 0
        ? "complete"
        : "partial",
    scanCount: input.scanCount,
    returnedScanCount: input.scans.length,
    scansTruncated,
    storedTransactionCount: input.storedTransactionCount,
    transactionsWithoutTime: input.transactionsWithoutTime ?? 0,
    ...(input.storedTransactionRange === undefined ? {} : { storedTransactionRange: input.storedTransactionRange }),
    coverageEvidence: {
      completeAffectedAccountScanIds,
      incompleteScanIds,
      sentOnlyScanIds
    },
    limitations: [...limitations].sort(),
    scans: input.scans
  };
}

export type ExternalActivityScanFacts = {
  // Incomplete scans that are not an earlier page of a flow whose later page
  // completed its window. An independent incomplete query, or a continuation
  // that never completed, stays incomplete.
  incompleteScanIds: ReadonlySet<string>;
  sentOnly: boolean;
  unbounded: boolean;
  // A relevant scan counted rows whose relation to the account was not confirmed.
  unconfirmedRelation: boolean;
};

// One stored scan as the flow facts need it. `predecessorScanId` is the
// lineage the scan recorded when it continued an earlier page.
export type ExternalActivityScanFlowRow = {
  scanId: string;
  predecessorScanId?: string | undefined;
  incomplete: boolean;
  complete: boolean;
  sentOnly: boolean;
  unbounded: boolean;
  unconfirmedRelation: boolean;
};

// Follows each completed page back through its recorded predecessors; those
// earlier pages were continued to completion, so they are not counted as
// incomplete queries. Other branches from the same page are not followed.
export function externalActivityScanFacts(rows: Iterable<ExternalActivityScanFlowRow>): ExternalActivityScanFacts {
  const predecessor = new Map<string, string>(), complete: string[] = [], incomplete: string[] = [];
  let sentOnly = false, unbounded = false, unconfirmedRelation = false;
  for (const row of rows) {
    if (row.predecessorScanId) predecessor.set(row.scanId, row.predecessorScanId);
    if (row.complete) complete.push(row.scanId);
    if (row.incomplete) incomplete.push(row.scanId);
    sentOnly ||= row.sentOnly; unbounded ||= row.unbounded; unconfirmedRelation ||= row.unconfirmedRelation;
  }
  const continued = new Set<string>();
  for (const id of complete) {
    for (let page = predecessor.get(id); page !== undefined && !continued.has(page); page = predecessor.get(page)) continued.add(page);
  }
  return { incompleteScanIds: new Set(incomplete.filter((id) => !continued.has(id))), sentOnly, unbounded, unconfirmedRelation };
}

export function scanFlowRow(scan: ExternalActivityScanRecord): ExternalActivityScanFlowRow {
  const incomplete = scan.windowComplete === false || scan.incompleteReason !== undefined;
  return { scanId: scan.scanId, predecessorScanId: scan.continuity?.predecessorScanId, incomplete,
    complete: scan.windowComplete === true && !incomplete,
    sentOnly: scan.kind === "account_scan" && scan.relationship === "sent",
    unbounded: scan.fromTimestamp === undefined || scan.toTimestamp === undefined,
    unconfirmedRelation: (scan.skippedReasons?.unconfirmedRelation ?? 0) > 0 };
}

// A coverage range excludes its end, while a scan includes both of its ends.
// This is the last instant inside the range: the end to scan for that range, and
// the earliest scan end that covers it.
export function lastIncludedTimestamp(rangeEnd: string): string {
  return new Date(Date.parse(rangeEnd) - 1).toISOString();
}

export function scanCompletesAffectedAccountRange(scan: ExternalActivityScanRecord, from: string, to: string): boolean {
  return scan.kind === "account_scan" &&
    scan.relationship === "affected" &&
    scan.windowComplete === true && scan.fromCheckpoint === undefined && scan.toCheckpoint === undefined &&
    scan.incompleteReason === undefined &&
    scan.fromTimestamp !== undefined &&
    scan.toTimestamp !== undefined &&
    scan.fromTimestamp <= from &&
    scan.toTimestamp >= lastIncludedTimestamp(to);
}

import { Buffer } from "node:buffer";
import { MIST_PER_SUI, SUI_DECIMALS } from "@mysten/sui/utils";
import { z } from "zod";
import { parseSuiAddress } from "../suiAddress.js";
import {
  classifySuiDeFiActivity,
  protocolActivityClassifierMatchSchema
} from "./transactionActivityClassifier.js";

export const EXTERNAL_ACTIVITY_TRANSACTION_DETAIL_JSON_MAX_BYTES = 64 * 1024;
export const SUI_GAS_UNIT_SOURCE = "@mysten/sui MIST_PER_SUI" as const;

export const externalActivityGasCostFactSchema = z.object({
  netCostRaw: z.string().regex(/^-?\d+$/),
  rawUnit: z.literal("MIST"),
  display: z.string().regex(/^-?\d+(?:\.\d+)?$/),
  displayUnit: z.literal("SUI"),
  decimals: z.literal(SUI_DECIMALS),
  unitSource: z.literal(SUI_GAS_UNIT_SOURCE)
}).strict();

export const detailFieldNames = ["moveCalls","balanceChanges","objectChanges","events"] as const;
type DetailField = typeof detailFieldNames[number];
export type PartialFieldReason = "not_returned" | "source_truncated" | "unreadable_rows" | "truncated_and_unreadable";
const fieldReason = z.enum(["not_returned","source_truncated","unreadable_rows","truncated_and_unreadable"]);
export const externalActivityTransactionDetailSchema = z.object({
  transactionKind: z.string().optional(),
  moveCalls: z.array(z.object({
    commandIndex: z.number().int().nonnegative(),
    package: z.string(),
    module: z.string(),
    function: z.string(),
    target: z.string()
  }).strict()),
  balanceChanges: z.array(z.object({
    index: z.number().int().nonnegative(),
    owner: z.string().optional(),
    coinType: z.string(),
    amountRaw: z.string().regex(/^-?\d+$/),
    direction: z.enum(["increase", "decrease", "zero"])
  }).strict()),
  objectChanges: z.array(z.object({
    index: z.number().int().nonnegative(),
    objectId: z.string(),
    changeKind: z.enum(["created", "mutated", "deleted"]),
    inputType: z.string().optional(),
    outputType: z.string().optional()
  }).strict()),
  events: z.array(z.object({
    sequenceNumber: z.string().regex(/^\d+$/),
    sender: z.string().optional(),
    package: z.string().optional(),
    module: z.string().optional(),
    eventType: z.string().optional()
  }).strict()),
  gas: z.object({
    gasObjectId: z.string().optional(),
    computationCostRaw: z.string().regex(/^\d+$/).optional(),
    storageCostRaw: z.string().regex(/^\d+$/).optional(),
    storageRebateRaw: z.string().regex(/^\d+$/).optional(),
    nonRefundableStorageFeeRaw: z.string().regex(/^\d+$/).optional(),
    netGasCostRaw: z.string().regex(/^-?\d+$/).optional()
  }).strict().optional(),
  executionError: z.object({
    message: z.string(),
    abortCodeRaw: z.string().regex(/^\d+$/).optional(),
    identifier: z.string().optional(),
    instructionOffset: z.number().int().nonnegative().optional(),
    sourceLineNumber: z.number().int().nonnegative().optional(),
    package: z.string().optional(),
    module: z.string().optional(),
    function: z.string().optional()
  }).strict().optional(),
  accountBalanceScope: z.string().optional(),
  partialReasons: z.partialRecord(z.enum(detailFieldNames), fieldReason).optional(),
  truncation: z.object({
    moveCalls: z.boolean(),
    balanceChanges: z.boolean(),
    objectChanges: z.boolean(),
    events: z.boolean()
  }).strict()
}).strict();

export const externalActivityTransactionCompactFactsSchema = z.object({
  balanceChangeScope: z.enum(["transaction", "requested_account"]),
  factScope: z.literal("transaction"),
  requestedAccountScoped: z.literal(false),
  balanceChangesAccount: z.string().optional(),
  moveCallTargets: z.array(z.string()),
  balanceChanges: z.array(z.object({
    coinType: z.string(),
    amountRaw: z.string().regex(/^-?\d+$/),
    direction: z.enum(["increase", "decrease", "zero"]),
    count: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional()
  }).strict()),
  objectChangeCounts: z.object({
    created: z.number().int().nonnegative(),
    mutated: z.number().int().nonnegative(),
    deleted: z.number().int().nonnegative()
  }).strict(),
  eventTypes: z.array(z.string()),
  gasCost: externalActivityGasCostFactSchema.optional(),
  gasNetCostRaw: z.string().regex(/^-?\d+$/).optional(),
  executionError: z.object({
    message: z.string(),
    abortCodeRaw: z.string().regex(/^\d+$/).optional(),
    identifier: z.string().optional(),
    instructionOffset: z.number().int().nonnegative().optional(),
    sourceLineNumber: z.number().int().nonnegative().optional(),
    package: z.string().optional(),
    module: z.string().optional(),
    function: z.string().optional()
  }).strict().optional(),
  detailTruncated: z.boolean(),
  protocolMatches: z.array(protocolActivityClassifierMatchSchema).optional()
}).strict();

export type ExternalActivityTransactionDetail = z.infer<typeof externalActivityTransactionDetailSchema>;
export type ExternalActivityGasCostFact = z.infer<typeof externalActivityGasCostFactSchema>;
export type ExternalActivityTransactionCompactFacts = z.infer<typeof externalActivityTransactionCompactFactsSchema>;
export type ExternalActivityMoveCallFact = ExternalActivityTransactionDetail["moveCalls"][number];
export type ExternalActivityBalanceChangeFact = ExternalActivityTransactionDetail["balanceChanges"][number];
export type ExternalActivityObjectChangeFact = ExternalActivityTransactionDetail["objectChanges"][number];

export function externalActivityTransactionDetailJsonByteLength(value: string): number {
  return Buffer.byteLength(value, "utf8");
}

export function sanitizeExternalActivityTransactionDetailsForKnownAccount(
  details: ExternalActivityTransactionDetail,
  storageAccount: string
): ExternalActivityTransactionDetail {
  return {
    ...details,
    accountBalanceScope: storageAccount,
    balanceChanges: details.balanceChanges.filter((change) => addressMatches(change.owner, storageAccount))
      .map((change) => ({ ...change, owner: storageAccount })),
    events: details.events.map((event) => {
      if (addressMatches(event.sender, storageAccount)) {
        return { ...event, sender: storageAccount };
      }
      const { sender: _sender, ...withoutSender } = event;
      return withoutSender;
    })
  };
}

export function externalActivityTransactionTouchesAccount(
  transaction: { details?: ExternalActivityTransactionDetail | undefined },
  account: string
): boolean {
  return externalActivityTransactionBalanceOwners(transaction).includes(account);
}

export function externalActivityTransactionBalanceOwners(
  transaction: { details?: ExternalActivityTransactionDetail | undefined }
): string[] {
  const owners = transaction.details?.balanceChanges.flatMap((change) => {
    const owner = change.owner === undefined ? undefined : parseSuiAddress(change.owner);
    return owner === undefined ? [] : [owner];
  }) ?? [];
  return [...new Set(owners)];
}

export function externalActivityTransactionDetailsReferenceOnlyAccount(
  details: ExternalActivityTransactionDetail,
  account: string
): boolean {
  return (!details.accountBalanceScope || details.accountBalanceScope === account) && details.balanceChanges.every((change) => addressMatches(change.owner, account))
    && details.events.every((event) => event.sender === undefined || addressMatches(event.sender, account));
}

// `executionError.message` is the provider's unscreened text. Three forms are
// kept apart:
// - the stored record keeps the text as observed (a private source fact);
// - every public read and summary carries this neutral product message in its
//   place, with the structured fields beside it (abort code, package, module,
//   function, location) unchanged;
// - a backup, which is later restored and merged with live reads, carries an
//   empty message: the text was withheld, so the field asserts nothing. An
//   empty message never comes from a source (the GraphQL mapping omits
//   `executionError` without text), it is never longer than the original, and
//   a merge treats it as text the reading did not return.
// The message field stays because the existing shapes require it.
export const PUBLIC_EXECUTION_ERROR_MESSAGE = "The source reported an execution error. Its text is not shown.";
const WITHHELD_EXECUTION_ERROR_MESSAGE = "";

export function publicActivityDetail(details: ExternalActivityTransactionDetail): ExternalActivityTransactionDetail {
  if (details.executionError === undefined || details.executionError.message === PUBLIC_EXECUTION_ERROR_MESSAGE) return details;
  return { ...details, executionError: { ...details.executionError, message: PUBLIC_EXECUTION_ERROR_MESSAGE } };
}

// The backup form of a stored detail: the provider text is withheld and every
// structured fact is kept. A detail without provider text is returned as is.
export function withheldSourceTextActivityDetail(details: ExternalActivityTransactionDetail): ExternalActivityTransactionDetail {
  if (details.executionError === undefined || details.executionError.message === WITHHELD_EXECUTION_ERROR_MESSAGE) return details;
  return { ...details, executionError: { ...details.executionError, message: WITHHELD_EXECUTION_ERROR_MESSAGE } };
}

export function compactExternalActivityTransactionDetails(
  details: ExternalActivityTransactionDetail,
  status: "success" | "failure" | "unknown" = "unknown"
): ExternalActivityTransactionCompactFacts {
  const objectChangeCounts = {
    created: 0,
    mutated: 0,
    deleted: 0
  };
  for (const change of details.objectChanges) {
    objectChangeCounts[change.changeKind] += 1;
  }

  // Every structured fact the source observed is carried; the provider text is
  // replaced by the public message, so it never separates otherwise equal facts.
  const executionError = details.executionError === undefined
    ? undefined
    : {
        message: PUBLIC_EXECUTION_ERROR_MESSAGE,
        ...(details.executionError.abortCodeRaw === undefined ? {} : { abortCodeRaw: details.executionError.abortCodeRaw }),
        ...(details.executionError.identifier === undefined ? {} : { identifier: details.executionError.identifier }),
        ...(details.executionError.instructionOffset === undefined ? {} : { instructionOffset: details.executionError.instructionOffset }),
        ...(details.executionError.sourceLineNumber === undefined ? {} : { sourceLineNumber: details.executionError.sourceLineNumber }),
        ...(details.executionError.package === undefined ? {} : { package: details.executionError.package }),
        ...(details.executionError.module === undefined ? {} : { module: details.executionError.module }),
        ...(details.executionError.function === undefined ? {} : { function: details.executionError.function })
      };

  const protocolMatches = classifySuiDeFiActivity(details, status);

  return {
    balanceChangeScope: details.accountBalanceScope ? "requested_account" : "transaction",
    factScope: "transaction",
    requestedAccountScoped: false,
    ...(details.accountBalanceScope ? { balanceChangesAccount: details.accountBalanceScope } : {}),
    moveCallTargets: uniqueStrings(details.moveCalls.map((call) => call.target)),
    balanceChanges: compactBalanceChanges(details.balanceChanges),
    objectChangeCounts,
    eventTypes: uniqueStrings(details.events.flatMap((event) => event.eventType === undefined ? [] : [event.eventType])),
    ...(details.gas?.netGasCostRaw === undefined ? {} : { gasCost: suiGasCostFact(details.gas.netGasCostRaw) }),
    ...(details.gas?.netGasCostRaw === undefined ? {} : { gasNetCostRaw: details.gas.netGasCostRaw }),
    ...(executionError === undefined ? {} : { executionError }),
    detailTruncated: details.truncation.moveCalls
      || details.truncation.balanceChanges
      || details.truncation.objectChanges
      || details.truncation.events,
    ...(protocolMatches.length === 0 ? {} : { protocolMatches })
  };
}

export function suiGasCostFact(netCostRaw: string): ExternalActivityGasCostFact {
  return {
    netCostRaw,
    rawUnit: "MIST",
    display: formatSignedMistAsSui(netCostRaw),
    displayUnit: "SUI",
    decimals: SUI_DECIMALS,
    unitSource: SUI_GAS_UNIT_SOURCE
  };
}

function formatSignedMistAsSui(raw: string): string {
  if (!/^-?\d+$/.test(raw)) {
    throw new Error("gas raw amount must be a signed integer string");
  }
  const negative = raw.startsWith("-");
  const unsignedRaw = negative ? raw.slice(1) : raw;
  const amount = BigInt(unsignedRaw);
  const whole = amount / MIST_PER_SUI;
  const fractional = amount % MIST_PER_SUI;
  const sign = negative && amount !== 0n ? "-" : "";
  if (fractional === 0n) {
    return `${sign}${whole.toString()}`;
  }
  const fractionalText = fractional
    .toString()
    .padStart(SUI_DECIMALS, "0")
    .replace(/0+$/, "");
  return `${sign}${whole.toString()}.${fractionalText}`;
}

function compactBalanceChanges(
  balanceChanges: ExternalActivityTransactionDetail["balanceChanges"]
): ExternalActivityTransactionCompactFacts["balanceChanges"] {
  const compacted = new Map<string, {
    coinType: string;
    amountRaw: string;
    direction: "increase" | "decrease" | "zero";
    count: number;
  }>();

  for (const change of balanceChanges) {
    const key = `${change.coinType}\n${change.amountRaw}\n${change.direction}`;
    const existing = compacted.get(key);
    if (existing === undefined) {
      compacted.set(key, {
        coinType: change.coinType,
        amountRaw: change.amountRaw,
        direction: change.direction,
        count: 1
      });
      continue;
    }
    existing.count += 1;
  }

  return [...compacted.values()].map((change) => ({
    coinType: change.coinType,
    amountRaw: change.amountRaw,
    direction: change.direction,
    ...(change.count === 1 ? {} : { count: change.count })
  }));
}

function uniqueStrings(values: string[]): string[] {
  return [...new Set(values)];
}

function addressMatches(candidate: string | undefined, account: string): candidate is string {
  const normalized = candidate === undefined ? undefined : parseSuiAddress(candidate);
  return normalized !== undefined && normalized === account;
}

// Rows of one identified list. The base reading's rows and values are used as
// returned. The other reading fills only what the base lacks: an optional value,
// or a row that a partial base did not list.
function fillIdentifiedRows<T extends object>(base: T[], basePartial: boolean, other: T[], key: (row: T) => string): T[] {
  const listed = new Set(base.map(key)), others = new Map(other.map(row => [key(row), row]));
  const filled = base.map(row => ({ ...others.get(key(row)), ...row }));
  return basePartial ? [...filled, ...other.filter(row => !listed.has(key(row)))] : filled;
}

// The reading whose balance list is stored, with its own rows, positions and
// completeness. The ledger decides the facts: a complete reading replaces the
// stored list. A partial one never replaces a complete list, and of two partial
// lists the longer stays. Lists are never compared or added together.
function selectBalanceReading(
  prior: ExternalActivityTransactionDetail, next: ExternalActivityTransactionDetail
): ExternalActivityTransactionDetail {
  const keepPrior = next.truncation.balanceChanges && (!prior.truncation.balanceChanges ||
    prior.balanceChanges.length > next.balanceChanges.length || next.partialReasons?.balanceChanges === "not_returned");
  return keepPrior ? prior : next;
}

// One stored detail from two readings of the same finalized transaction. The
// ledger decides its facts, so readings differ only in what they returned. The
// later reading is the base, except where it is partial and the earlier one is
// complete. A value it did not return stays as already stored.
export function mergeActivityDetails(prior: ExternalActivityTransactionDetail, next: ExternalActivityTransactionDetail): ExternalActivityTransactionDetail {
  const balances = selectBalanceReading(prior, next), balanceReason = balances.partialReasons?.balanceChanges;
  const reasons: Partial<Record<DetailField, PartialFieldReason>> = balanceReason ? { balanceChanges: balanceReason } : {};
  const truncation = { ...next.truncation, balanceChanges: balances.truncation.balanceChanges };
  function rows<T extends object>(field: Exclude<DetailField, "balanceChanges">,
    list: (detail: ExternalActivityTransactionDetail) => T[], key: (row: T) => string): T[] {
    const [base, other] = next.truncation[field] && !prior.truncation[field] ? [prior, next] : [next, prior];
    truncation[field] = base.truncation[field];
    // A field one reading did return is no longer one that was not returned.
    const given = truncation[field] ? [next.partialReasons?.[field], prior.partialReasons?.[field]].filter(r => r !== undefined) : [];
    const reason = given.find(r => r !== "not_returned") ?? given[0];
    if (reason) reasons[field] = reason;
    return fillIdentifiedRows(list(base), truncation[field], list(other), key);
  }
  const merged: ExternalActivityTransactionDetail = { ...prior, ...next, truncation,
    moveCalls: rows("moveCalls", detail => detail.moveCalls, row => String(row.commandIndex)),
    balanceChanges: balances.balanceChanges,
    objectChanges: rows("objectChanges", detail => detail.objectChanges, row => row.objectId + "/" + row.changeKind),
    events: rows("events", detail => detail.events, row => row.sequenceNumber) };
  if (prior.gas && next.gas) merged.gas = { ...prior.gas, ...next.gas };
  if (prior.executionError && next.executionError) {
    const { message } = next.executionError.message === WITHHELD_EXECUTION_ERROR_MESSAGE ? prior.executionError : next.executionError;
    merged.executionError = { ...prior.executionError, ...next.executionError, message };
  }
  if (Object.keys(reasons).length) merged.partialReasons = reasons; else delete merged.partialReasons;
  return merged;
}

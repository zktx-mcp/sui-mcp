import { TransactionError } from "@mysten/sui/client";
import { bcs } from "@mysten/sui/bcs";
import type { SuiClientTypes } from "@mysten/sui/client";
import type { TransactionData } from "@mysten/sui/transactions";
import { parseSuiAddress } from "../suiAddress.js";
import { normalizeCoinType } from "../read/coinMetadata.js";
import type { SuiChainReceiptAccountBalanceChange, SuiChainReceiptEffectsStatus, SuiChainReceiptEvidence, SuiChainReceiptIncludeField,
  SuiChainReceiptObservation, SuiChainReceiptObservedStatus, SuiChainReceiptPackageCall } from "./suiChainReceiptEvidence.js";

// The one reading of an SDK getTransaction response. The attempt verifier
// (suiChainReceiptVerifier.ts) and the public receipt (suiChainReceiptReader.ts)
// both take their facts from it. Each then applies its own scope: the verifier
// keeps the reviewed account's changes, the public receipt keeps every address.
type ReceiptInclude = { [Field in SuiChainReceiptIncludeField]: true };

// `address` is absent when the row does not name a readable owner. `change` is
// absent when its owner is known but its amount or coin type is unreadable.
type ReceiptBalanceRow = { address?: string; change?: SuiChainReceiptAccountBalanceChange };

export type ReceiptResponseFacts = {
  effectsStatus: SuiChainReceiptObservedStatus;
  gasUsed: SuiClientTypes.GasCostSummary | undefined;
  transactionData: { gasData: SuiClientTypes.GasData; program: SuiClientTypes.ProgrammableTransaction | undefined } | undefined;
  events: readonly SuiClientTypes.Event[] | undefined;
  sender: string | undefined;
  packageCalls: SuiChainReceiptPackageCall[] | undefined;
  balanceRows: ReceiptBalanceRow[] | undefined;
  objectTypes: Record<string, string> | undefined;
};

// Throws unless the response and its effects belong to `digest` and state one
// execution status. Every other field is optional: absent or unreadable detail
// stays undefined and never invalidates the verified effects.
export function readReceiptResponse(result: SuiClientTypes.TransactionResult<ReceiptInclude>, digest: string): ReceiptResponseFacts {
  const transaction = result.$kind === "Transaction" ? result.Transaction : result.FailedTransaction;
  const effects = transaction.effects, transactionData = transaction.transaction ?? undefined;
  if (transaction.digest !== digest || effects?.transactionDigest !== digest) {
    throw new Error("The transaction and effects must match the requested receipt digest.");
  }
  if (typeof effects.status?.success !== "boolean") throw new Error("Missing execution status.");
  if (result.$kind === "FailedTransaction" && effects.status.success) throw new Error("Transaction status disagrees with its effects.");
  // For an unrecognized kind the SDK also supplies empty inputs and commands.
  // Only the decoded programmable payload can establish these details.
  const kind = transactionData?.kind;
  const program = kind?.ProgrammableTransaction ?? kind?.ProgrammableSystemTransaction;
  return {
    effectsStatus: observedEffectsStatus(effects, digest),
    gasUsed: effects.gasUsed ?? undefined,
    transactionData: transactionData && { gasData: transactionData.gasData, program },
    // Present only when the caller requested events.
    events: transaction.events as readonly SuiClientTypes.Event[] | undefined,
    sender: readable(() => {
      const sender = transactionData && parseSuiAddress(transactionData.sender);
      return sender && sender === parseSuiAddress(transaction.sender) ? sender : undefined;
    }),
    packageCalls: readable(() => program && packageCallsFromTransaction(program)),
    balanceRows: readable(() => transaction.balanceChanges?.map(balanceRowFromSdk)),
    objectTypes: readable(() => transaction.objectTypes && objectTypesFromSdk(transaction.objectTypes))
  };
}

// A row without a readable owner could belong to this account, so its list is
// unavailable. Another account's unreadable amount says nothing about it.
export function receiptAccountChanges(facts: ReceiptResponseFacts, account: string) {
  if (!facts.balanceRows || facts.balanceRows.some(row => row.address === undefined)) return undefined;
  const own = facts.balanceRows.filter(row => row.address === account).map(row => row.change);
  return own.every((change): change is SuiChainReceiptAccountBalanceChange => change !== undefined) ? own : undefined;
}

export function readable<T>(read: () => T | undefined): T | undefined {
  try { return read(); } catch { return undefined; }
}

function balanceRowFromSdk(row: SuiClientTypes.BalanceChange, index: number): ReceiptBalanceRow {
  const address = readable(() => parseSuiAddress(row.address));
  const change = readable((): SuiChainReceiptAccountBalanceChange => {
    const amount = BigInt(row.amount);
    return { index, coinType: normalizeCoinType(row.coinType), amountRaw: amount.toString(),
      direction: amount > 0n ? "increase" : amount < 0n ? "decrease" : "zero" };
  });
  return { ...(address === undefined ? {} : { address }), ...(change === undefined ? {} : { change }) };
}

// The minimum receive condition frozen in one approved review: the failure of
// the command that takes the minimum from the swap output, and the abort the
// protocol raises for its own lower bound.
export type ReviewedOutputGuard = { commandFailure?: "InsufficientCoinBalance" | undefined; transactionDigest: string; commandIndex: number;
  protocolAbort?: { commandIndex: number; packageId: string; moduleOrigin: string; module: string; function: string; code: string } | undefined };

type FailedStatus = Extract<SuiChainReceiptObservedStatus, { success: false }>;
export type CommandFailure = Pick<FailedStatus, "errorKind" | "failedCommand" | "abort">;

// The one rule that names the reviewed minimum as the cause of a failure, used
// by receipts, request history and simulation. It needs the approved condition
// of the same transaction and an observed failure of the same command. A listed
// call other than the approved one defeats the explanation. An unavailable call
// list does not, and the same digest alone never supports it.
export function missedReviewedMinimum(guard: ReviewedOutputGuard | undefined, digest: string, failure: CommandFailure,
  packageCalls: SuiChainReceiptPackageCall[] | undefined): boolean {
  if (!guard || guard.transactionDigest !== digest || failure.failedCommand === undefined) return false;
  const { abort } = failure, call = packageCalls?.find((listed) => listed.commandIndex === failure.failedCommand);
  if (guard.commandFailure !== undefined && failure.failedCommand === guard.commandIndex && failure.errorKind === guard.commandFailure) {
    return call === undefined;
  }
  const approved = guard.protocolAbort;
  return !!approved && !!abort && failure.failedCommand === approved.commandIndex && abort.module === approved.module &&
    abort.code === approved.code && (abort.packageId === approved.packageId || abort.packageId === approved.moduleOrigin) &&
    (call === undefined || (call.packageId === approved.packageId && call.module === approved.module && call.function === approved.function));
}

// Reads execution facts only. It takes no reviewed condition and names no cause.
function observedEffectsStatus(effects: SuiClientTypes.TransactionEffects, digest: string): SuiChainReceiptObservedStatus {
  if (effects.status.success) return { success: true };
  const error = effects.status.error;
  const sdkKind = typeof error === "object" && error !== null && typeof error.$kind === "string" ? error.$kind.slice(0, 200) : undefined;
  // Core may expose an Unknown SDK error for insufficient coin balance. The
  // independently read effects BCS retains the protocol error and command.
  const { errorKind: protocolKind, ...location } = failureFromEffectsBytes(effects.bcs, digest) ?? {};
  const errorKind = sdkKind === undefined || sdkKind === "Unknown" ? protocolKind ?? sdkKind : sdkKind;
  return { success: false, ...(errorKind === undefined ? {} : { errorKind }), ...location };
}

function failureFromEffectsBytes(bytes: Uint8Array | null | undefined, digest: string): CommandFailure | undefined {
  if (!bytes) return undefined;
  try {
    const parsed = bcs.TransactionEffects.parse(bytes);
    const data = parsed.V2 ?? parsed.V1;
    const failure = data?.status.Failure;
    if (data?.transactionDigest !== digest || !failure) return undefined;
    const errorKind = failure.error.$kind;
    const failedCommand = failure.command == null ? undefined : Number(failure.command);
    if (failedCommand === undefined || !Number.isSafeInteger(failedCommand) || failedCommand < 0) return { errorKind };
    const abort = failure.error.MoveAbort;
    const packageId = abort && parseSuiAddress(abort.location.module.address);
    return { errorKind, failedCommand, ...(packageId ? { abort: { packageId, module: abort.location.module.name, code: abort.abortCode } } : {}) };
  } catch { return undefined; }
}

// The one public form of observed execution facts. The caller supplies the
// approved condition that belongs to this transaction, or none, and the
// transaction's own call list when it was read.
export function publicEffectsStatus(status: SuiChainReceiptObservedStatus, digest: string, guard: ReviewedOutputGuard | undefined,
  packageCalls: SuiChainReceiptPackageCall[] | undefined): SuiChainReceiptEffectsStatus {
  if (status.success) return { success: true };
  const { abort: _abort, ...facts } = status;
  return { ...facts, ...(missedReviewedMinimum(guard, digest, status, packageCalls) ? { minimumReceiveFailure: true as const } : {}) };
}

export function publicReceiptEvidence(receipt: SuiChainReceiptObservation, guard: ReviewedOutputGuard | undefined): SuiChainReceiptEvidence {
  return { ...receipt, effectsStatus: publicEffectsStatus(receipt.effectsStatus, receipt.txDigest, guard, receipt.packageCalls) };
}

export function packageCallsFromTransaction(
  transaction: Pick<TransactionData, "commands">
): SuiChainReceiptPackageCall[] {
  return transaction.commands.flatMap((command, commandIndex) => {
    if (command.$kind !== "MoveCall") return [];
    const moveCall = command.MoveCall;
    const packageId = parseSuiAddress(moveCall.package);
    if (!packageId) {
      throw new Error("Sui mainnet receipt contains a Move call with an invalid package id.");
    }
    return [
      {
        commandIndex,
        packageId,
        module: moveCall.module,
        function: moveCall.function,
        target: `${packageId}::${moveCall.module}::${moveCall.function}`
      }
    ];
  });
}

function objectTypesFromSdk(objectTypes: Record<string, string>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(objectTypes).map(([objectId, objectType]) => {
      const normalizedObjectId = parseSuiAddress(objectId);
      if (!normalizedObjectId) {
        throw new Error("Sui mainnet receipt contains an invalid object id in objectTypes.");
      }
      return [normalizedObjectId, objectType];
    })
  );
}

// Shared error classification for the getTransaction read, used by both the
// verifier and the public reader so a "transaction not found" is recognized one
// way everywhere.
export function isReceiptNotFoundError(error: unknown, digest: string): boolean {
  if (error instanceof TransactionError) return error.reason === "notFound" && error.digest === digest;
  const code =
    typeof error === "object" && error !== null
      ? ((error as { code?: unknown; status?: unknown }).code ?? (error as { status?: unknown }).status)
      : undefined;
  if (code === "NOT_FOUND" || code === "NotFound" || code === "NOT_FOUND_ERROR" || code === 5) {
    return true;
  }
  if (code !== undefined) return false;
  const message = receiptErrorMessage(error, "").trim();
  return /^(?:transaction(?: block)?(?: (?:with |for )?digest [1-9A-HJ-NP-Za-km-z]+)? (?:was |is )?(?:not found|not indexed)|(?:could not|unable to) find transaction(?: block)?(?: (?:with |for )?digest [1-9A-HJ-NP-Za-km-z]+)?)[.!]?$/i.test(message);
}

export function receiptErrorMessage(error: unknown, fallback: string): string {
  if (error instanceof Error) {
    return error.message || fallback;
  }
  if (typeof error === "string") {
    return error || fallback;
  }
  if (typeof error === "object" && error !== null) {
    const message = (error as { message?: unknown }).message;
    if (typeof message === "string" && message.length > 0) {
      return message;
    }
  }
  return fallback;
}

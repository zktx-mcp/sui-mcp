import { TransactionError } from "@mysten/sui/client";
import { bcs } from "@mysten/sui/bcs";
import type { SuiClientTypes } from "@mysten/sui/client";
import { parseSuiAddress } from "../suiAddress.js";
import type { SuiChainReceiptEffectsStatus, SuiChainReceiptEvidence, SuiChainReceiptObservation,
  SuiChainReceiptObservedStatus, SuiChainReceiptPackageCall } from "./suiChainReceiptEvidence.js";

// Shared, pure mappers from the SDK getTransaction result to chain-receipt facts.
// Both the session-bound verifier (suiChainReceiptVerifier.ts) and the public
// receipt reader (suiChainReceiptReader.ts) use these so the effects-status,
// Move-call, and object-type shapes are mapped in one place. Balance changes are
// not here because the verifier filters them to the reviewed account while the
// public reader keeps them all, so each owns its own balance mapper.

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
export function observedEffectsStatus(effects: SuiClientTypes.TransactionEffects, digest: string): SuiChainReceiptObservedStatus {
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
    const packageId = abort && parseSuiAddress(abort[0].module.address);
    return { errorKind, failedCommand, ...(packageId ? { abort: { packageId, module: abort[0].module.name, code: abort[1] } } : {}) };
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
  transaction: SuiClientTypes.TransactionData
): SuiChainReceiptPackageCall[] {
  return transaction.commands.flatMap((command, commandIndex) => {
    const moveCall = moveCallFromCommand(command);
    if (!moveCall) {
      return [];
    }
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

export function objectTypesFromSdk(objectTypes: Record<string, string>): Record<string, string> {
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

// Fail-closed address parsing for receipt facts. Both the verifier and the
// public reader turn a raw chain address into a receipt address ONLY through
// this helper, so neither path can silently drop or null out a balance-change
// address or sender when the SDK payload is not the expected shape. A malformed
// address throws; callers map the throw to a fail-closed receipt outcome rather
// than returning partial facts.
export function requireReceiptAddress(
  rawAddress: string | null | undefined,
  errorMessage: string
): string {
  const address = rawAddress === null || rawAddress === undefined ? undefined : parseSuiAddress(rawAddress);
  if (!address) {
    throw new Error(errorMessage);
  }
  return address;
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

function moveCallFromCommand(
  command: SuiClientTypes.TransactionData["commands"][number]
): { package: string; module: string; function: string } | undefined {
  const maybeCommand = command as {
    $kind?: string;
    MoveCall?: { package: string; module: string; function: string };
  };
  if (!maybeCommand.MoveCall) {
    return undefined;
  }
  if (maybeCommand.$kind !== undefined && maybeCommand.$kind !== "MoveCall") {
    return undefined;
  }
  return maybeCommand.MoveCall;
}

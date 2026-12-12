import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { bcs, TypeTagSerializer } from "@mysten/sui/bcs";
import type { TransactionData } from "@mysten/sui/transactions";
import { deriveDynamicFieldID, fromBase58, fromHex, normalizeSuiAddress, toHex, SUI_TYPE_ARG } from "@mysten/sui/utils";
import { normalizeCoinType } from "../read/coinMetadata.js";
import { normalizedSuiAddressSchema } from "../suiAddress.js";
import { makeCanonicalRawU64StringSchema } from "../numeric/rawU64.js";

const raw = makeCanonicalRawU64StringSchema("funding amount");
const address = normalizedSuiAddressSchema;
const u32 = z.number().int().min(0).max(0xffffffff);
const coinType = z.string().refine((value) => {
  try { return normalizeCoinType(value) === value; } catch { return false; }
});
const reference = z.object({ objectId: address, version: raw, digest: z.string() }).strict();
const epochWindow = { minEpoch: raw, maxEpoch: raw, chain: z.string().min(1), nonce: u32 };
// Keep the exact epoch and committee indices. Only the node can check committee
// membership, the gas-price-dependent limit and protocol activation.
const allowedProposers = z.object({ epoch: raw, proposers: z.array(u32).min(1) }).strict();
const sdkWindow = z.strictObject({ ...epochWindow, minTimestamp: z.null(), maxTimestamp: z.null() });
const sdkValidity = sdkWindow.extend({ allowedProposers: allowedProposers.nullable() });
const expiration = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("none") }).strict(),
  z.object({ kind: z.literal("epoch"), epoch: raw }).strict(),
  z.object({ kind: z.literal("valid_during"), ...epochWindow }).strict(),
  z.object({ kind: z.literal("validity"), ...epochWindow, allowedProposers: allowedProposers.nullable() }).strict()
]);
type TransactionFundingExpiration = z.infer<typeof expiration>;
type EpochWindowExpiration = Extract<TransactionFundingExpiration, { kind: "valid_during" | "validity" }>;
export const transactionFundingDescriptionSchema = z.object({
  sender: address, gasOwner: address, chainIdentifier: z.string().min(1),
  gasBudgetRaw: raw, gasPriceRaw: raw,
  gasMode: z.enum(["coin_objects", "address_balance", "coin_reservation"]),
  gasPayments: z.array(reference),
  gasObjectIds: z.array(address),
  reservations: z.array(z.object({ objectId: address, amountRaw: raw, epoch: raw }).strict()),
  withdrawals: z.array(z.object({ inputIndex: z.number().int().min(0), owner: address,
    coinType, maxAmountRaw: raw }).strict()),
  expiration
}).strict();
export type TransactionFundingDescription = z.infer<typeof transactionFundingDescriptionSchema>;

const addressBalance = z.object({ owner: address, coinType,
  // A holding can exceed the u64 limit of an individual transaction input.
  balanceRaw: z.string().regex(/^(0|[1-9][0-9]*)$/), requiredRaw: z.string().regex(/^(0|[1-9][0-9]*)$/)
}).strict();
export const transactionFundingEvidenceSchema = transactionFundingDescriptionSchema.extend({
  observedEpoch: raw.optional(), addressBalances: z.array(addressBalance)
}).superRefine((value, ctx) => {
  try { assertFundingEvidence(value); }
  catch (error) { ctx.addIssue({ code: "custom", message: error instanceof Error ? error.message : "Invalid funding evidence" }); }
});
export type TransactionFundingEvidence = z.infer<typeof transactionFundingEvidenceSchema>;

export type TransactionFundingSource = {
  getBalance(input: { owner: string; coinType: string }): Promise<{
    balance: { coinType: string; addressBalance: string }
  }>;
  getCurrentSystemState(): Promise<{ systemState: { epoch: string } }>;
};

type TransactionFundingErrorKind = "invalid" | "unavailable" | "insufficient_balance" | "insufficient_gas" |
  "expired" | "unsupported_expiration" | "chain_mismatch";

export class TransactionFundingError extends Error {
  constructor(readonly kind: TransactionFundingErrorKind, message: string) {
    super(message);
  }
}

const UNSUPPORTED_EXPIRATION_MESSAGE = "The transaction expiration or its proposer restrictions could not be verified. Nothing was signed or submitted.";
const CHAIN_MISMATCH_MESSAGE = "The transaction's replay protection names a different chain than the verified Sui mainnet endpoint. Nothing was signed or submitted.";
const EXPIRED_MESSAGE = "The transaction's epoch limit does not include the current Sui mainnet epoch. A new review is needed to build a new transaction. Nothing was signed or submitted.";

// Reservation-format portions are adapted from Mysten Labs (Apache-2.0).
// Copyright (c) Mysten Labs, Inc. See LICENSES/@mysten-sui-2.17.0-Apache-2.0.txt.
// Sui mainnet-v1.72.5 coin_reservation.rs and @mysten/sui 2.17.0
// utils/coin-reservation.ts define this layout. The SDK helper is not exported.
// Decode only: coin selection and reservation creation remain SDK/node work.
export function readCoinReservation(digest: string): { amountRaw: string; epoch: string } | undefined {
  const bytes = fromBase58(digest);
  if (bytes.length !== 32) throw new Error("Invalid payment reference digest length");
  if (!bytes.slice(12).every((byte) => byte === 0xac)) return undefined;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return { amountRaw: view.getBigUint64(0, true).toString(), epoch: view.getUint32(8, true).toString() };
}

function reservationId(owner: string, chain: string): string {
  const key = TypeTagSerializer.parseFromStr("0x2::accumulator::Key<0x2::balance::Balance<0x2::sui::SUI>>");
  const id = deriveDynamicFieldID(normalizeSuiAddress("0xacc"), key, bcs.Address.serialize(owner).toBytes());
  const result = fromHex(id.slice(2)), mask = fromBase58(chain);
  if (mask.length !== 32) throw new Error("Invalid funding chain identifier");
  for (let i = 0; i < result.length; i++) result[i] = result[i]! ^ mask[i]!;
  return normalizeSuiAddress(toHex(result));
}

type FundingTransaction = {
  sender?: string | null | undefined;
  gasData: { owner?: string | null | undefined; budget?: string | number | null | undefined; price?: string | number | null | undefined; payment?: readonly unknown[] | null | undefined };
  inputs: readonly unknown[];
  expiration?: unknown;
};

function record(value: unknown): Record<string, any> {
  if (!value || typeof value !== "object") throw new Error("Missing funding transaction field");
  return value as Record<string, any>;
}

// Every expiration kind of the pinned SDK must be handled below; an added SDK
// kind fails this declaration and the exhaustive switch at compile time.
type SdkExpirationKind = NonNullable<TransactionData["expiration"]>["$kind"];
const SDK_EXPIRATION_KINDS = { None: true, Epoch: true, ValidDuring: true, Validity: true } satisfies Record<SdkExpirationKind, true>;

function unsupportedExpiration(): TransactionFundingError {
  return new TransactionFundingError("unsupported_expiration", UNSUPPORTED_EXPIRATION_MESSAGE);
}

// Accept the SDK discriminator or the untagged, single-key variant.
function expirationKind(value: Record<string, unknown>): SdkExpirationKind {
  const keys = Object.keys(value).filter((key) => key !== "$kind");
  const kind = keys[0];
  if (keys.length !== 1 || !kind || ("$kind" in value && value.$kind !== kind) ||
      !Object.hasOwn(SDK_EXPIRATION_KINDS, kind)) throw unsupportedExpiration();
  return kind as SdkExpirationKind;
}

function hasEpochWindow(value: TransactionFundingExpiration): value is EpochWindowExpiration {
  return value.kind === "valid_during" || value.kind === "validity";
}

function assertEpochWindow(value: EpochWindowExpiration, chainIdentifier: string): void {
  if (value.chain !== chainIdentifier) throw new TransactionFundingError("chain_mismatch", CHAIN_MISMATCH_MESSAGE);
  // Product restriction shared by ValidDuring and Validity: the current epoch or
  // the current and next epoch only.
  if (BigInt(value.maxEpoch) < BigInt(value.minEpoch) || BigInt(value.maxEpoch) > BigInt(value.minEpoch) + 1n) throw unsupportedExpiration();
}

function describeExpiration(value: unknown, chainIdentifier: string): TransactionFundingExpiration {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw unsupportedExpiration();
  const item = value as Record<string, unknown>, kind = expirationKind(item);
  let described: EpochWindowExpiration;
  switch (kind) {
    case "None":
      if (item.None !== true) throw unsupportedExpiration();
      return { kind: "none" };
    case "Epoch": {
      const epoch = item.Epoch;
      // The pinned SDK's BCS Epoch decoder returns a number, unlike the epoch-window kinds.
      if (typeof epoch === "number" && (!Number.isSafeInteger(epoch) || epoch < 0)) {
        throw new TransactionFundingError("unsupported_expiration", "Transaction expiration epoch must be a non-negative safe integer");
      }
      const parsed = expiration.safeParse({ kind: "epoch", epoch: typeof epoch === "number" ? String(epoch) : epoch });
      if (!parsed.success) throw unsupportedExpiration();
      return parsed.data;
    }
    case "ValidDuring": {
      const parsed = sdkWindow.safeParse(item.ValidDuring);
      if (!parsed.success) throw unsupportedExpiration();
      const { minEpoch, maxEpoch, chain, nonce } = parsed.data;
      described = { kind: "valid_during", minEpoch, maxEpoch, chain, nonce };
      break;
    }
    case "Validity": {
      const parsed = sdkValidity.safeParse(item.Validity);
      if (!parsed.success) throw unsupportedExpiration();
      const { minEpoch, maxEpoch, chain, nonce, allowedProposers } = parsed.data;
      described = { kind: "validity", minEpoch, maxEpoch, chain, nonce, allowedProposers };
      break;
    }
    default:
      return assertNever(kind);
  }
  assertEpochWindow(described, chainIdentifier);
  return described;
}

function assertNever(value: never): never {
  throw new Error(`Unhandled transaction expiration kind: ${String(value)}`);
}

// One rule for stored descriptions and fresh reads: the observed mainnet epoch
// must fall inside every epoch limit the transaction and its reservations carry.
function assertFundingEpochCurrent(funding: TransactionFundingDescription, observedEpoch: bigint | undefined): void {
  if (funding.expiration.kind === "none" && funding.reservations.length === 0) return;
  if (observedEpoch === undefined) throw new Error("Funding evidence is missing the observed epoch");
  const expiry = funding.expiration;
  if (funding.reservations.some((item) => observedEpoch !== BigInt(item.epoch) && observedEpoch !== BigInt(item.epoch) + 1n) ||
    (hasEpochWindow(expiry) && (observedEpoch < BigInt(expiry.minEpoch) || observedEpoch > BigInt(expiry.maxEpoch))) ||
    (expiry.kind === "epoch" && observedEpoch > BigInt(expiry.epoch))) throw new TransactionFundingError("expired", EXPIRED_MESSAGE);
  // SDK decoding checks non-emptiness only. Consensus checks the restriction
  // for its own epoch, so never reorder it or apply it to a different committee.
  if (expiry.kind === "validity" && expiry.allowedProposers?.epoch === observedEpoch.toString()) {
    const { proposers } = expiry.allowedProposers;
    if (proposers.some((index, i) => i > 0 && index <= proposers[i - 1]!)) throw unsupportedExpiration();
  }
}

export function describeTransactionFunding(data: FundingTransaction, account: string, chainIdentifier: string): TransactionFundingDescription {
  if (!data.sender || !data.gasData.owner || !Array.isArray(data.gasData.payment)) throw new Error("Missing sender, gas owner or gas payments");
  const sender = normalizeSuiAddress(data.sender), gasOwner = normalizeSuiAddress(data.gasData.owner);
  if (sender !== account || gasOwner !== account) throw new Error("Transaction funding must belong to the reviewed account");
  const gasPayments = data.gasData.payment.map((item) => reference.parse(item));
  const gasObjectIds: string[] = [], reservations: TransactionFundingDescription["reservations"] = [];
  for (const payment of gasPayments) {
    const reserved = readCoinReservation(payment.digest);
    if (reserved) {
      if (payment.objectId !== reservationId(account, chainIdentifier) || reserved.amountRaw === "0") throw new Error("Invalid account-bound SUI reservation");
      reservations.push({ objectId: payment.objectId, ...reserved });
    } else gasObjectIds.push(payment.objectId);
  }
  if (new Set(gasPayments.map((item) => item.objectId)).size !== gasPayments.length) throw new Error("Duplicate gas payment reference");
  const withdrawals: TransactionFundingDescription["withdrawals"] = [];
  for (const [inputIndex, input] of data.inputs.entries()) {
    const item = record(input);
    if (item.$kind === "FundsWithdrawal" || "FundsWithdrawal" in item) {
      const withdrawal = record(item.FundsWithdrawal);
      if (withdrawal.withdrawFrom?.Sender !== true || withdrawal.reservation?.MaxAmountU64 === undefined ||
        typeof withdrawal.typeArg?.Balance !== "string") throw new Error("Unsupported address-balance withdrawal");
      const maxAmountRaw = raw.parse(withdrawal.reservation.MaxAmountU64);
      if (maxAmountRaw === "0") throw new Error("Address-balance withdrawal must be positive");
      withdrawals.push({ inputIndex, owner: account, coinType: normalizeCoinType(withdrawal.typeArg.Balance), maxAmountRaw });
    }
  }
  const expiry = describeExpiration(data.expiration, chainIdentifier);
  const gasMode = gasPayments.length === 0 ? "address_balance" : reservations.length ? "coin_reservation" : "coin_objects";
  // Address-balance gas has no gas object version for replay protection.
  if (gasMode === "address_balance" && !hasEpochWindow(expiry)) throw new TransactionFundingError("unsupported_expiration", UNSUPPORTED_EXPIRATION_MESSAGE);
  const description = transactionFundingDescriptionSchema.parse({ sender, gasOwner, chainIdentifier,
    gasBudgetRaw: data.gasData.budget, gasPriceRaw: data.gasData.price, gasMode, gasPayments, gasObjectIds, reservations, withdrawals, expiration: expiry });
  if (BigInt(description.gasBudgetRaw) === 0n || BigInt(description.gasPriceRaw) === 0n) throw new Error("Gasless transactions are unsupported");
  return description;
}

export function addressFundingRequirements(funding: TransactionFundingDescription): Map<string, bigint> {
  const amounts = new Map<string, bigint>();
  for (const withdrawal of funding.withdrawals) amounts.set(withdrawal.coinType,
    (amounts.get(withdrawal.coinType) ?? 0n) + BigInt(withdrawal.maxAmountRaw));
  const gasReservation = funding.gasMode === "address_balance" ? BigInt(funding.gasBudgetRaw)
    : funding.reservations.reduce((sum, item) => sum + BigInt(item.amountRaw), 0n);
  if (gasReservation > 0n) amounts.set(SUI_TYPE_ARG, (amounts.get(SUI_TYPE_ARG) ?? 0n) + gasReservation);
  return amounts;
}

function assertFundingEvidence(value: TransactionFundingEvidence): void {
  if (value.sender !== value.gasOwner) throw new Error("Funding account mismatch");
  const objects: string[] = [], reservations: TransactionFundingDescription["reservations"] = [];
  for (const payment of value.gasPayments) {
    const reserved = readCoinReservation(payment.digest);
    if (reserved) {
      if (payment.objectId !== reservationId(value.sender, value.chainIdentifier) || reserved.amountRaw === "0") throw new Error("Invalid funding reservation");
      reservations.push({ objectId: payment.objectId, ...reserved });
    } else objects.push(payment.objectId);
  }
  const mode = value.gasPayments.length === 0 ? "address_balance" : reservations.length ? "coin_reservation" : "coin_objects";
  if (value.gasMode !== mode || !isDeepStrictEqual(objects, value.gasObjectIds) || !isDeepStrictEqual(reservations, value.reservations) ||
    new Set(value.gasPayments.map((item) => item.objectId)).size !== value.gasPayments.length ||
    new Set(value.withdrawals.map((item) => item.inputIndex)).size !== value.withdrawals.length ||
    value.withdrawals.some((item) => item.owner !== value.sender || item.maxAmountRaw === "0") ||
    value.gasBudgetRaw === "0" || value.gasPriceRaw === "0") throw new Error("Inconsistent funding description");
  const expected = addressFundingRequirements(value);
  if (value.addressBalances.length !== expected.size || new Set(value.addressBalances.map((item) => item.coinType)).size !== expected.size) throw new Error("Incomplete address-balance evidence");
  for (const balance of value.addressBalances) {
    if (balance.owner !== value.sender || expected.get(balance.coinType)?.toString() !== balance.requiredRaw || BigInt(balance.balanceRaw) < BigInt(balance.requiredRaw)) throw new Error("Address-balance evidence does not cover the transaction");
  }
  const expiry = value.expiration;
  if (value.gasMode === "address_balance" && !hasEpochWindow(expiry)) throw new Error("Missing funding epoch window");
  if (hasEpochWindow(expiry)) assertEpochWindow(expiry, value.chainIdentifier);
  assertFundingEpochCurrent(value, value.observedEpoch === undefined ? undefined : BigInt(value.observedEpoch));
}

export async function readTransactionFunding(description: TransactionFundingDescription, source?: TransactionFundingSource): Promise<TransactionFundingEvidence> {
  const addressBalances: TransactionFundingEvidence["addressBalances"] = [];
  let observedEpoch: string | undefined;
  try {
    if (description.expiration.kind !== "none" || description.reservations.length) {
      if (!source) throw new Error("Funding source unavailable");
      observedEpoch = raw.parse((await source.getCurrentSystemState()).systemState.epoch);
    }
    // An ended epoch limit is a transaction fact, not a balance or source failure.
    assertFundingEpochCurrent(description, observedEpoch === undefined ? undefined : BigInt(observedEpoch));
    for (const [coinType, required] of addressFundingRequirements(description)) {
      if (!source) throw new Error("Funding source unavailable");
      const response = (await source.getBalance({ owner: description.sender, coinType })).balance;
      if (normalizeCoinType(response.coinType) !== coinType || !/^(0|[1-9][0-9]*)$/.test(response.addressBalance)) throw new Error("Invalid address-balance response");
      if (BigInt(response.addressBalance) < required) throw new TransactionFundingError(
        coinType === SUI_TYPE_ARG && !description.withdrawals.some((item) => item.coinType === coinType) ? "insufficient_gas" : "insufficient_balance",
        "The reviewed account's address balance does not cover the transaction's withdrawal and gas reservations. Nothing was submitted.");
      addressBalances.push({ owner: description.sender, coinType, balanceRaw: response.addressBalance, requiredRaw: required.toString() });
    }
  } catch (error) {
    if (error instanceof TransactionFundingError) throw error;
    throw new TransactionFundingError("unavailable", "Transaction funding could not be verified from mainnet balance and epoch reads. Nothing was submitted.");
  }
  return transactionFundingEvidenceSchema.parse({ ...description, ...(observedEpoch === undefined ? {} : { observedEpoch }), addressBalances });
}

export function assertTransactionFundingMatches(description: TransactionFundingDescription, evidence: TransactionFundingEvidence | TransactionFundingDescription): void {
  if (!isDeepStrictEqual(description, transactionFundingDescriptionSchema.parse(
    Object.fromEntries(Object.keys(transactionFundingDescriptionSchema.shape).map((key) => [key, (evidence as Record<string, unknown>)[key]]))
  ))) throw new Error("Transaction funding evidence does not match stored transaction material");
}

export function transactionFundingSummary(funding: TransactionFundingEvidence): string {
  transactionFundingEvidenceSchema.parse(funding);
  const gas = funding.gasMode === "address_balance" ? "the reviewed account's SUI address balance"
    : funding.gasMode === "coin_objects" ? "the reviewed account's SUI coin objects"
    : funding.gasObjectIds.length ? "an address-balance reservation and SUI coin objects belonging to the reviewed account"
    : "the reviewed account's SUI address-balance reservation";
  return `Gas payment uses ${gas}. ${funding.withdrawals.length ? "Transaction inputs also reserve funds from the reviewed account's address balances." : "There are no explicit address-balance input withdrawals."} These are review-time funding facts, not guaranteed execution.`;
}

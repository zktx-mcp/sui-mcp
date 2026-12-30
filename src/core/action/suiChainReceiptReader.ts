import { receiptGasMist } from "./suiChainReceiptEvidence.js";
import { readFundingEvents } from "../read/predictFundingEvents.js";
import { reconcileFunding, type PredictFundingTerms } from "./predictFunding.js";
import { readCoinReservation } from "./transactionFunding.js";
import type { SuiClientTypes } from "@mysten/sui/client";
import type { CoinUnit } from "../read/coinMetadata.js";
import { suiTransactionDigestSchema } from "../suiAddress.js";
import { ptbMermaid } from "./ptbGraph.js";
import {
  publicEffectsStatus,
  readable,
  readReceiptResponse, receiptAccountChanges,
  type ReceiptResponseFacts,
  type ReviewedOutputGuard,
  isReceiptNotFoundError,
  receiptErrorMessage
} from "./suiChainReceiptMapping.js";
import {
  SUI_CHAIN_RECEIPT_REQUIRED_INCLUDE,
  type SuiChainReceiptEffectsStatus,
  type SuiChainReceiptIncludeField,
  type SuiChainReceiptPackageCall
} from "./suiChainReceiptEvidence.js";

// Public chain-receipt read: on-chain facts for ANY transaction digest, with no
// session, no reviewed-digest comparison, and no account filter. It keeps every
// balance change (each tagged with its address), unlike the session-bound
// verifier which keeps only the reviewed account's changes. Both take their facts
// from the one response reading in suiChainReceiptMapping.ts.
//
// The public reader additionally includes `events` and derives gas, inputs, and a
// left-to-right PTB graph for the receipt page. These are public on-chain facts of
// the transaction read by its digest; no new authority and no interpretation.
type ChainReceiptInclude = { [Field in SuiChainReceiptIncludeField]: true } & { events: true };

const PUBLIC_RECEIPT_INCLUDE = {
  ...Object.fromEntries(SUI_CHAIN_RECEIPT_REQUIRED_INCLUDE.map((field) => [field, true])),
  events: true
} as ChainReceiptInclude;

export type PublicChainReceiptBalanceChange = {
  index: number;
  address: string;
  coinType: string;
  amountRaw: string;
  direction: "increase" | "decrease" | "zero";
  // Best-effort coin-metadata enrichment for a decimal display. Present only when
  // the coin's verified decimals were resolved; absent leaves the page on the raw
  // amount. A metadata failure never fails the receipt.
  decimals?: number;
  symbol?: string;
};

export type PublicChainReceiptGas = {
  totalMist: string;
  computationMist: string;
  storageMist: string;
  storageRebateMist: string;
  nonRefundableStorageMist: string;
  budgetMist: string | undefined;
  priceMist: string | undefined;
  paymentObjectId: string | undefined;
};

export type PublicChainReceiptInput = {
  index: number;
  kind: "object" | "shared_object" | "receiving" | "pure" | "withdrawal" | "unknown";
  objectId: string | undefined;
  // Raw BCS bytes (0x-hex) for a pure input. A pure value's Move type is only
  // determinable from the called function's signature (not resolved in this
  // lightweight public read), so the receipt surfaces the verifiable raw bytes
  // rather than guess a scalar type from byte length.
  bytes?: string;
};

export type PublicChainReceiptEvent = {
  index: number;
  packageId: string;
  module: string;
  eventType: string;
  sender: string;
};

export type PublicChainReceiptPtbGraph = { mermaid: { text: string; namedText: string } };

export type PublicChainReceipt = {
  orderEnqueue?: NonNullable<import("./predictOrderHistory.js").OrderEvidence["enqueue"]>;
  funding?: ReturnType<typeof reconcileFunding>;
  postFundingBalance?: import("./suiChainReceiptEvidence.js").SuiChainReceiptObservation["postFundingBalance"];
  txDigest: string;
  sender: string | undefined;
  effectsStatus: SuiChainReceiptEffectsStatus;
  packageCalls: SuiChainReceiptPackageCall[];
  balanceChanges: PublicChainReceiptBalanceChange[];
  objectTypes: Record<string, string>;
  gas: PublicChainReceiptGas | undefined;
  unavailableFields?: string[];
  inputs: PublicChainReceiptInput[];
  events: PublicChainReceiptEvent[];
  ptbGraph: PublicChainReceiptPtbGraph | undefined;
  chainIdentifier: string;
  fetchedAt: string;
};

export type FoundPublicChainReceipt = { status: "found"; receipt: PublicChainReceipt };
export type PublicChainReceiptResult =
  | FoundPublicChainReceipt
  | { status: "invalid_digest" }
  | { status: "not_found" }
  | { status: "unavailable"; message: string };

export type PublicChainReceiptReaderClient = {
  core: {
    getChainIdentifier(): Promise<SuiClientTypes.GetChainIdentifierResponse>;
    getTransaction(
      options: SuiClientTypes.GetTransactionOptions<ChainReceiptInclude>
    ): Promise<SuiClientTypes.TransactionResult<ChainReceiptInclude>>;
  };
};

export type ReadPublicChainReceiptOptions = {
  client: PublicChainReceiptReaderClient;
  network: "mainnet";
  expectedChainIdentifier: string;
  readChainIdentifier?: () => Promise<string>;
  // Optional best-effort resolver for a balance-change coin's verified decimals and
  // symbol (the shared coin-metadata cache + DeepBook fallback). When omitted, the
  // receipt keeps raw amounts. Wired in start.ts from the read service.
  verifiedOrderEnqueue?: (digest: string, sender: string) => PublicChainReceipt["orderEnqueue"];
  reviewedFunding?: (digest: string, sender: string) => PredictFundingTerms | undefined;
  reviewedOutputGuard?: (digest: string, sender: string) => ReviewedOutputGuard | undefined;
  resolveCoinUnit?: (coinType: string) => Promise<CoinUnit>;
};

export async function readPublicChainReceipt(
  options: ReadPublicChainReceiptOptions,
  input: { digest: string; now: Date }
): Promise<PublicChainReceiptResult> {
  const digest = suiTransactionDigestSchema.safeParse(input.digest);
  if (!digest.success) {
    return { status: "invalid_digest" };
  }
  if (options.network !== "mainnet") {
    return { status: "unavailable", message: "Receipt reads require a verified Sui mainnet endpoint." };
  }

  let chainIdentifier: string;
  try {
    chainIdentifier = options.readChainIdentifier ? await options.readChainIdentifier() :
      (await options.client.core.getChainIdentifier()).chainIdentifier;
  } catch (error) {
    return { status: "unavailable", message: receiptErrorMessage(error, "Sui mainnet chain identifier lookup failed.") };
  }
  if (chainIdentifier !== options.expectedChainIdentifier) {
    return { status: "unavailable", message: "Receipt reads require a verified Sui mainnet endpoint." };
  }

  let result: SuiClientTypes.TransactionResult<ChainReceiptInclude>;
  try {
    result = await options.client.core.getTransaction({ digest: digest.data, include: PUBLIC_RECEIPT_INCLUDE });
  } catch (error) {
    if (isReceiptNotFoundError(error, digest.data)) {
      return { status: "not_found" };
    }
    return { status: "unavailable", message: receiptErrorMessage(error, "Sui mainnet transaction lookup failed.") };
  }

  let facts: ReceiptResponseFacts;
  try { facts = readReceiptResponse(result, digest.data); }
  catch (error) { return { status: "unavailable", message: receiptErrorMessage(error, "Sui mainnet transaction receipt could not be verified.") }; }
  let guard: ReviewedOutputGuard | undefined;
  if (facts.sender && !facts.effectsStatus.success) {
    try { guard = options.reviewedOutputGuard?.(digest.data, facts.sender); }
    catch { /* Local review instructions are optional context for a verified chain failure. */ }
  }
  const funding = facts.sender && facts.effectsStatus.success ? readable(() => options.reviewedFunding?.(digest.data, facts.sender!)) : undefined;
  const { receipt } = publicChainReceipt(facts, digest.data, chainIdentifier, input.now, guard, funding);
  const enqueue = facts.sender && facts.effectsStatus.success ? readable(() => options.verifiedOrderEnqueue?.(digest.data,facts.sender!)) : undefined;
  if (enqueue && enqueue.digest === receipt.txDigest && enqueue.sender === receipt.sender) receipt.orderEnqueue = enqueue;
  return { status: "found", receipt: options.resolveCoinUnit
    ? { ...receipt, balanceChanges: await withCoinDecimals(receipt.balanceChanges, options.resolveCoinUnit) } : receipt };
}

// The public form of one verified response reading. Fields that could not be
// read are named in `unavailableFields`; the verified effects always remain.
export function publicChainReceipt(facts: ReceiptResponseFacts, digest: string, chainIdentifier: string, now: Date,
  guard?: ReviewedOutputGuard, funding?: PredictFundingTerms): FoundPublicChainReceipt {
  const { transactionData } = facts;
  const program = transactionData?.program;
  const unavailableFields: string[] = [];
  function detail<T>(field: string, value: T | undefined): T | undefined {
    if (value === undefined) unavailableFields.push(field);
    return value;
  }
  const receipt: PublicChainReceipt = {
    txDigest: digest, effectsStatus: publicEffectsStatus(facts.effectsStatus, digest, guard, facts.packageCalls),
    chainIdentifier, fetchedAt: now.toISOString(),
    sender: detail("sender", facts.sender),
    packageCalls: detail("packageCalls", facts.packageCalls) ?? [],
    balanceChanges: detail("balanceChanges", facts.balanceRows)?.flatMap(({ address, change }) => {
      const row = detail("balanceChanges", address !== undefined && change ? { address, ...change } : undefined);
      return row ? [row] : [];
    }) ?? [],
    objectTypes: detail("objectTypes", facts.objectTypes) ?? {},
    gas: detail("gas", readable(() => facts.gasUsed && gasFromSdk(facts.gasUsed, transactionData?.gasData))),
    inputs: detail("inputs", readable(() => program && inputsFromSdk(program.inputs))) ?? [],
    events: detail("events", readable(() => facts.events && eventsFromSdk(facts.events))) ?? [],
    ptbGraph: detail("ptbGraph", readable(() => program && ptbGraphFromTransaction(program)))
  };
  if (facts.effectsStatus.success && funding && facts.sender === funding.account) {
    receipt.funding = reconcileFunding(funding, readFundingEvents(facts.events, facts.sender),
      receiptAccountChanges(facts, funding.account));
  }
  if (unavailableFields.length) receipt.unavailableFields = [...new Set(unavailableFields)];
  return { status: "found", receipt };
}

async function withCoinDecimals(
  changes: PublicChainReceiptBalanceChange[],
  resolveCoinUnit: (coinType: string) => Promise<CoinUnit>
): Promise<PublicChainReceiptBalanceChange[]> {
  const units = new Map<string, CoinUnit>();
  await Promise.all(
    [...new Set(changes.map((change) => change.coinType))].map(async (coinType) => {
      try {
        units.set(coinType, await resolveCoinUnit(coinType));
      } catch {
        // Best-effort only: leave the coin without decimals.
      }
    })
  );
  return changes.map((change) => {
    const unit = units.get(change.coinType);
    return unit && unit.status === "available"
      ? { ...change, decimals: unit.decimals, symbol: unit.symbol }
      : change;
  });
}

function gasFromSdk(
  gasUsed: SuiClientTypes.GasCostSummary,
  gasData: SuiClientTypes.GasData | undefined
): PublicChainReceiptGas {
  const computation = BigInt(gasUsed.computationCost);
  const storage = BigInt(gasUsed.storageCost);
  const rebate = BigInt(gasUsed.storageRebate);
  return {
    totalMist: receiptGasMist(gasUsed),
    computationMist: computation.toString(),
    storageMist: storage.toString(),
    storageRebateMist: rebate.toString(),
    nonRefundableStorageMist: BigInt(gasUsed.nonRefundableStorageFee).toString(),
    budgetMist: gasData?.budget,
    priceMist: gasData?.price,
    paymentObjectId: firstPaymentObjectId(gasData)
  };
}

function firstPaymentObjectId(gasData: SuiClientTypes.GasData | undefined): string | undefined {
  for (const ref of gasData?.payment ?? []) {
    try { if (!readCoinReservation(ref.digest)) return ref.objectId; } catch { /* Invalid refs do not establish gas object facts. */ }
  }
  return undefined;
}

function inputsFromSdk(inputs: readonly SuiClientTypes.TransactionInput[]): PublicChainReceiptInput[] {
  return inputs.map((input, index): PublicChainReceiptInput => {
    switch (input.$kind) {
      case "Object": {
        const object = input.Object;
        switch (object.$kind) {
          case "ImmOrOwnedObject": return { index, kind: "object", objectId: object.ImmOrOwnedObject.objectId };
          case "SharedObject": return { index, kind: "shared_object", objectId: object.SharedObject.objectId };
          case "Receiving": return { index, kind: "receiving", objectId: object.Receiving.objectId };
        }
        break;
      }
      case "Pure": {
        const bytes = input.Pure.bytes;
        return { index, kind: "pure", objectId: undefined,
          ...(bytes ? { bytes: `0x${Buffer.from(bytes, "base64").toString("hex")}` } : {}) };
      }
      case "FundsWithdrawal": return { index, kind: "withdrawal", objectId: undefined };
    }
    return { index, kind: "unknown", objectId: undefined };
  });
}

function eventsFromSdk(events: readonly SuiClientTypes.Event[]): PublicChainReceiptEvent[] {
  return events.map((event, index) => ({
    index,
    packageId: event.packageId,
    module: event.module,
    eventType: event.eventType,
    sender: event.sender
  }));
}

function ptbGraphFromTransaction(transactionData: SuiClientTypes.ProgrammableTransaction): PublicChainReceiptPtbGraph | undefined {
  const mermaid = ptbMermaid(transactionData);
  return mermaid === undefined ? undefined : { mermaid };
}

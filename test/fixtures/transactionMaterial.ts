import { DeepBookClient, mainnetPackageIds, mainnetPools } from "@mysten/deepbook-v3";
import { bcs } from "@mysten/sui/bcs";
import { parseTransactionBcs, parseTransactionEffectsBcs, type SuiClientTypes } from "@mysten/sui/client";
import { appendGuardedSwap, type DeepbookSwapTransactionMaterialProducerInput } from "../../src/adapters/deepbook/deepbookTransactionMaterialProducer.js";
import { deepbookMinimumAbort, verifyDeepbookSwapCommands } from "../../src/adapters/deepbook/deepbookSwapCommands.js";
import { deriveDeepbookSwapQuotePolicy } from "../../src/adapters/deepbook/deepbookQuotePolicy.js";
import { resolveDeepbookPoolForSymbols } from "../../src/core/read/deepbookRegistry.js";
import { createDeepbookBuildClient } from "./deepbookBuildClient.js";
import { deepbookDisplayQuote } from "./deepbookQuote.js";

export function isFixtureSharedObject(id: string) {
  return id === `0x${"c".repeat(64)}` || id === "0x" + "6".padStart(64,"0") || Object.values(mainnetPools).some((p) => p.address === id);
}

// The version and digest at which every fixture coin is named by the built
// transactions, stated independently so an object source can answer with them.
export const fixtureObjectReference = { version: "1", digest: "7".repeat(44) };

type FixtureSwap = Pick<DeepbookSwapTransactionMaterialProducerInput, "preparationId" | "account" | "poolResolution" | "quote" | "quotePolicy">;

function fixtureLimits(input: FixtureSwap) {
  return { account: input.account, poolKey: input.poolResolution.poolKey, poolId: input.poolResolution.pool.address,
    baseType: input.quote.rawQuote.baseOut.coinType, quoteType: input.quote.rawQuote.quoteOut.coinType,
    deepType: input.quote.rawQuote.deepRequired.coinType, direction: input.quotePolicy.direction,
    principal: BigInt(input.quotePolicy.sourceAmountRaw), minimum: BigInt(input.quotePolicy.minOutRaw), deepBudget: BigInt(input.quotePolicy.feeBudgetRaw) };
}
import { SUI_MAINNET_CHAIN_IDENTIFIER as BUILD_CHAIN } from "../../src/runtime/suiEndpoint.js";
import type { TransactionFundingEvidence } from "../../src/core/action/transactionFunding.js";
import { Inputs, Transaction } from "@mysten/sui/transactions";
import type { GrpcTypes } from "@mysten/sui/grpc";
import type {
  LocalTransactionMaterialDigestCommitment,
  LocalTransactionMaterialHandle,
  LocalTransactionMaterialStore
} from "../../src/core/session/transactionMaterialStore.js";

export async function buildTestTransactionBytes(
  account: string,
  options: { swap?: FixtureSwap | undefined; includeSharedObject?: boolean | undefined; moveCallTarget?: string | undefined; addressBalance?: boolean | undefined;
    nodeExpiration?: GrpcTypes.TransactionExpiration | undefined } = {}
): Promise<Uint8Array> {
  const transaction = new Transaction();
  transaction.setSender(account);
  transaction.setGasBudget(1000);
  transaction.setGasPrice(1);
  transaction.setGasPayment(options.addressBalance ? [] : [
    {
      objectId: `0x${"b".repeat(64)}`,
      version: "1",
      digest: "7".repeat(44)
    }
  ]);
  if (options.swap) {
    const limits = fixtureLimits(options.swap);
    const addressBalances = options.addressBalance ? { [limits.baseType]: "2000000000", [limits.quoteType]: "2000000000", [limits.deepType]: "2000000000" } : {};
    const client = createDeepbookBuildClient({ expectedChainIdentifier: BUILD_CHAIN, addressBalances,
      ...(options.addressBalance ? { gasPayments: [] } : {}), expiration: options.nodeExpiration });
    const sdk = new DeepBookClient({ address: account, network: "mainnet", client });
    appendGuardedSwap(transaction, sdk, limits);
    return transaction.build({ client });
  }
  if (options.addressBalance) {
    transaction.setExpiration({ ValidDuring: { minEpoch: "1", maxEpoch: "2", minTimestamp: null, maxTimestamp: null, chain: BUILD_CHAIN, nonce: 7 } });
    const coin = transaction.moveCall({ target: "0x2::coin::redeem_funds", typeArguments: ["0x2::sui::SUI"], arguments: [transaction.withdrawal({ amount: 1000000000n })] });
    transaction.transferObjects([coin], account);
  }
  if (options.moveCallTarget) {
    transaction.moveCall({
      target: options.moveCallTarget,
      arguments: [transaction.pure.u64(1n)]
    });
  }
  if (options.includeSharedObject) {
    const shared = transaction.object(
      Inputs.SharedObjectRef({
        objectId: `0x${"c".repeat(64)}`,
        initialSharedVersion: "1",
        mutable: false
      })
    );
    transaction.moveCall({
      target: "0x2::clock::timestamp_ms",
      arguments: [shared]
    });
  }
  return transaction.build();
}

export async function recordTestTransactionMaterial(input: {
  swap?: FixtureSwap | undefined;
  transactionBytes?: Uint8Array | undefined;
  materialStore: Pick<LocalTransactionMaterialStore, "recordTransactionMaterial">;
  reviewSessionId: string;
  planId: string;
  account: string;
  now: Date;
  computedAt?: Date | undefined;
  expiresAt: Date;
  includeSharedObject?: boolean | undefined;
  addressBalance?: boolean | undefined;
  moveCallTarget?: string | undefined;
  nodeExpiration?: GrpcTypes.TransactionExpiration | undefined;
}): Promise<{
  guardCommand?: number;
  handle: LocalTransactionMaterialHandle;
  digest: LocalTransactionMaterialDigestCommitment;
}> {
  const transactionBytes = input.transactionBytes ?? await buildTestTransactionBytes(input.account, {
    swap: input.swap, includeSharedObject: input.includeSharedObject,
    addressBalance: input.addressBalance,
    moveCallTarget: input.moveCallTarget,
    nodeExpiration: input.nodeExpiration
  });
  const handle = input.materialStore.recordTransactionMaterial(
    {
      preparationId: input.swap?.preparationId,
      reviewSessionId: input.reviewSessionId,
      planId: input.planId,
      account: input.account,
      kind: "deepbook_swap_transaction_data",
      source: "sui_mcp_built",
      transactionBytes,
      expiresAt: input.expiresAt
    },
    input.now
  );
  const transactionDigest = await Transaction.from(transactionBytes).getDigest();
  return {
    handle,
    ...(input.swap ? { guardCommand: verifyDeepbookSwapCommands(Transaction.from(transactionBytes).getData(), fixtureLimits(input.swap)) } : {}),
    digest: {
      materialId: handle.materialId,
      reviewSessionId: handle.reviewSessionId,
      planId: handle.planId,
      account: handle.account,
      kind: handle.kind,
      source: handle.source,
      digestKind: "sui_transaction_digest",
      transactionDigest,
      computedAt: (input.computedAt ?? input.now).toISOString(),
      expiresAt: handle.expiresAt
    }
  };
}

// A sale of 1 SUI for USDC built by the real SDK, with the minimum-receive
// condition production derives from its commands. The positions a failure can
// name are read from the built commands themselves, not from that condition.
export async function guardedSaleFixture(account: string) {
  const quote = deepbookDisplayQuote();
  const policy = deriveDeepbookSwapQuotePolicy({ rawQuote: quote.rawQuote, fetchedAt: quote.fetchedAt, maxSlippageBps: 50, now: new Date(quote.fetchedAt) });
  if (policy.status !== "ok") throw new Error("Fixture quote is not current");
  const swap: FixtureSwap = { account, quote, poolResolution: resolveDeepbookPoolForSymbols({ sourceSymbol: "SUI", targetSymbol: "USDC" }),
    quotePolicy: { ...policy, feeBudgetRaw: "27500" } };
  const bytes = await buildTestTransactionBytes(account, { swap }), transaction = Transaction.from(bytes);
  const data = parseTransactionBcs(bytes), digest = await transaction.getDigest();
  const swapCommand = data.commands.findIndex(({ MoveCall: call }) => call?.package === mainnetPackageIds.DEEPBOOK_PACKAGE_ID);
  const outputSplit = data.commands.findIndex(({ SplitCoins: split }) => split?.coin.$kind === "NestedResult" && split.coin.NestedResult[0] === swapCommand);
  const fundingSplit = data.commands.findIndex(({ SplitCoins: split }) => split?.coin.$kind === "GasCoin");
  if ([swapCommand, outputSplit, fundingSplit].includes(-1)) throw new Error("Fixture sale lacks an expected command");
  const commandIndex = verifyDeepbookSwapCommands(data, fixtureLimits(swap));
  return { bytes, data, digest, swapCommand, outputSplit, fundingSplit, guard: { transactionDigest: digest, commandIndex,
    commandFailure: "InsufficientCoinBalance" as const, protocolAbort: deepbookMinimumAbort(commandIndex, policy.direction) } };
}

// The sale after it failed on chain. The SDK's own parser reads the effects, so
// the status, digest, gas and bytes agree. Only the gas coin changed. The module
// address and code belong to a Move abort; without them a coin split failed.
export function failedSaleTransaction(sale: Awaited<ReturnType<typeof guardedSaleFixture>>, command: number,
  abort?: { packageId: string; module: string; code: string }) {
  const sender = sale.data.sender, gas = sale.data.gasData.payment[0]!, owner = { AddressOwner: sender };
  const effects = parseTransactionEffectsBcs(bcs.TransactionEffects.serialize({ V2: {
    status: { Failure: { command, error: abort ? { MoveAbort: {
      location: { module: { address: abort.packageId, name: abort.module }, function: 0, instruction: 0, functionName: null }, abortCode: abort.code } }
      : { InsufficientCoinBalance: true } } },
    executedEpoch: 1, gasUsed: { computationCost: "100", storageCost: "50", storageRebate: "20", nonRefundableStorageFee: "0" },
    transactionDigest: sale.digest, gasObjectIndex: 0, eventsDigest: null, dependencies: [], lamportVersion: 2,
    changedObjects: [{ objectId: gas.objectId, inputState: { Exist: { version: gas.version, digest: gas.digest, owner } },
      outputState: { ObjectWrite: { digest: "8".repeat(44), owner } }, idOperation: { None: true } }],
    unchangedConsensusObjects: [], auxDataDigest: null
  } }).toBytes());
  return { digest: sale.digest, sender, signatures: [], epoch: "1", timestampMs: null, checkpoint: null, status: effects.status, effects,
    transaction: sale.data, balanceChanges: [{ address: sender, coinType: "0x2::sui::SUI", amount: "-130" }],
    objectTypes: { [gas.objectId]: "0x2::coin::Coin<0x2::sui::SUI>" }, events: undefined, bcs: undefined };
}

// The SDK names a transaction result by its execution status.
export function sdkTransactionResult<Include extends SuiClientTypes.TransactionInclude>(
  transaction: SuiClientTypes.Transaction<Include>): SuiClientTypes.TransactionResult<Include> {
  return transaction.status.success ? { $kind: "Transaction", Transaction: transaction }
    : { $kind: "FailedTransaction", FailedTransaction: transaction };
}

// Independent facts for buildTestTransactionBytes' fixed object-funded input.
export function testObjectFunding(account: string, chainIdentifier = "mainnet-chain"): TransactionFundingEvidence {
  const objectId = `0x${"b".repeat(64)}`;
  return { sender: account, gasOwner: account, chainIdentifier, gasBudgetRaw: "1000", gasPriceRaw: "1",
    gasMode: "coin_objects", gasPayments: [{ objectId, version: "1", digest: "7".repeat(44) }],
    gasObjectIds: [objectId], reservations: [], withdrawals: [], expiration: { kind: "none" }, addressBalances: [] };
}

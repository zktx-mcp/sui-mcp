import { mergeSwapRefundsIntoFunding, verifyDeepbookSwapCommands } from "./deepbookSwapCommands.js";
import { SimulationError } from "@mysten/sui/client";
import { DeepBookClient } from "@mysten/deepbook-v3";
import type { SuiGrpcClient } from "@mysten/sui/grpc";
import { Transaction } from "@mysten/sui/transactions";
import type { DeepbookDisplayQuoteSummary } from "../../core/read/readServiceTypes.js";
import { parseDeepbookRawU64 } from "../../core/read/deepbookReadHelpers.js";
import type { BlockedReason, RefreshReason, ReviewCheck } from "../../core/action/types.js";
import {
  type LocalTransactionMaterialDigestCommitment,
  type LocalTransactionMaterialHandle,
  type LocalTransactionMaterialStore
} from "../../core/session/transactionMaterialStore.js";
import { suiTransactionDigestSchema } from "../../core/suiAddress.js";
import { simulationCallFailedInTransport, simulationCallFailure, simulationTransportFailureText } from "../../core/action/reviewTimeSimulationEvidence.js";
import type { DeepbookSwapQuotePolicyOk } from "./deepbookQuotePolicy.js";
import type {
  DeepbookSwapActionPlanIdentity,
  DeepbookSwapRequestedIntent
} from "./deepbookSwapIntent.js";
import type { resolveDeepbookPoolForSymbols } from "../../core/read/deepbookRegistry.js";
import {
  failReviewCheck,
  passReviewCheck
} from "../../core/review/reviewComputationResult.js";

export type DeepbookSwapPoolResolution = ReturnType<typeof resolveDeepbookPoolForSymbols>;

export type DeepbookSwapTransactionMaterialProducerInput = {
  preparationId?: string | undefined;
  reviewSessionId: string;
  plan: DeepbookSwapActionPlanIdentity;
  account: string;
  requestedIntent: DeepbookSwapRequestedIntent;
  poolResolution: DeepbookSwapPoolResolution;
  quote: DeepbookDisplayQuoteSummary;
  quotePolicy: DeepbookSwapQuotePolicyOk & { feeBudgetRaw: string };
  now: Date;
  clock?: () => Date;
};

export type DeepbookSwapTransactionMaterialProducerOutcome =
  | {
      status: "completed";
      evidence: LocalTransactionMaterialHandle;
      guardCommand?: number;
      checks: ReviewCheck[];
    }
  | {
      status: "blocked";
      blockedReason: BlockedReason;
      checks: [ReviewCheck, ...ReviewCheck[]];
    }
  | {
      status: "refresh_required";
      refreshReason: RefreshReason;
      checks: [ReviewCheck, ...ReviewCheck[]];
    };

export type DeepbookSwapTransactionMaterialProducer = (
  input: DeepbookSwapTransactionMaterialProducerInput
) => DeepbookSwapTransactionMaterialProducerOutcome | Promise<DeepbookSwapTransactionMaterialProducerOutcome>;

export type DeepbookSwapTransactionMaterialDigestProducerInput = {
  materialHandle: LocalTransactionMaterialHandle;
  now: Date;
};

export type DeepbookSwapTransactionMaterialDigestProducerOutcome =
  | {
      status: "completed";
      evidence: LocalTransactionMaterialDigestCommitment;
      checks: ReviewCheck[];
    }
  | {
      status: "blocked";
      blockedReason: BlockedReason;
      checks: [ReviewCheck, ...ReviewCheck[]];
    }
  | {
      status: "refresh_required";
      refreshReason: RefreshReason;
      checks: [ReviewCheck, ...ReviewCheck[]];
    };

export type DeepbookSwapTransactionMaterialDigestProducer = (
  input: DeepbookSwapTransactionMaterialDigestProducerInput
) => DeepbookSwapTransactionMaterialDigestProducerOutcome | Promise<DeepbookSwapTransactionMaterialDigestProducerOutcome>;

export type DeepbookSwapTransactionMaterialProducerOptions = {
  client: SuiGrpcClient;
  network: "mainnet";
  chainIdentifier: string;
  expectedChainIdentifier: string;
  materialStore: LocalTransactionMaterialStore;
};

export type DeepbookSwapTransactionMaterialDigestProducerOptions = {
  materialStore: Pick<LocalTransactionMaterialStore, "getTransactionMaterial">;
};

const DEEPBOOK_SWAP_GAS_BUDGET_MIST = 50_000_000n;

const SUI_COIN_TYPE = "0x0000000000000000000000000000000000000000000000000000000000000002::sui::SUI";

export type DeepbookSwapBalanceRequirement = {
  symbol: string;
  coinType: string;
  decimals: number;
  requiredRaw: bigint;
};

export function deepbookSwapBalanceRequirements(input: {
  sourceSymbol: string;
  sourceCoinType: string;
  sourceDecimals: number;
  sourceAmountRaw: bigint;
}): DeepbookSwapBalanceRequirement[] {
  if (input.sourceCoinType === SUI_COIN_TYPE) {
    return [
      {
        symbol: input.sourceSymbol,
        coinType: SUI_COIN_TYPE,
        decimals: input.sourceDecimals,
        requiredRaw: input.sourceAmountRaw + DEEPBOOK_SWAP_GAS_BUDGET_MIST
      }
    ];
  }
  return [
    {
      symbol: input.sourceSymbol,
      coinType: input.sourceCoinType,
      decimals: input.sourceDecimals,
      requiredRaw: input.sourceAmountRaw
    },
    { symbol: "SUI", coinType: SUI_COIN_TYPE, decimals: 9, requiredRaw: DEEPBOOK_SWAP_GAS_BUDGET_MIST }
  ];
}

function displayRaw(raw: bigint, decimals: number): string {
  const base = 10n ** BigInt(decimals);
  const whole = raw / base;
  const fraction = (raw % base).toString().padStart(decimals, "0").replace(/0+$/, "");
  return fraction ? `${whole}.${fraction}` : whole.toString();
}

export function createDeepbookSwapTransactionMaterialProducer(
  options: DeepbookSwapTransactionMaterialProducerOptions
): DeepbookSwapTransactionMaterialProducer {
  return async (input) => {
    if (options.network !== "mainnet" || options.chainIdentifier !== options.expectedChainIdentifier) {
      return {
        status: "blocked",
        blockedReason: "network_mismatch",
        checks: [
          failReviewCheck(
            "deepbook_transaction_material_network_mismatch",
            "Transaction material network",
            "DeepBook transaction material build requires a verified Sui mainnet gRPC endpoint and matching mainnet chain identifier.",
            "network"
          )
        ]
      };
    }

    if (input.poolResolution.direction !== input.quotePolicy.direction || input.quote.direction !== input.quotePolicy.direction) {
      return {
        status: "blocked",
        blockedReason: "amount_mismatch",
        checks: [
          failReviewCheck(
            "deepbook_transaction_material_quote_direction_mismatch",
            "Transaction material quote policy",
            "DeepBook transaction material build requires pool direction, quote evidence, and quote policy to describe the same swap direction.",
            "adapter"
          )
        ]
      };
    }

    const quoteExpiresAt = new Date(input.quotePolicy.expiresAt);
    if (quoteExpiresAt.getTime() <= input.now.getTime()) {
      return {
        status: "refresh_required",
        refreshReason: "quote_stale",
        checks: [
          failReviewCheck(
            "deepbook_transaction_material_quote_expired",
            "Transaction material quote policy",
            "DeepBook transaction material was not built because the quote policy expired before build.",
            "quote"
          )
        ]
      };
    }

    let sourceAmountRaw: bigint;
    let minOutRaw: bigint;
    let deepAmountRaw: bigint;
    try {
      sourceAmountRaw = parseDeepbookRawU64(input.quotePolicy.sourceAmountRaw, "sourceAmountRaw", { positive: true });
      minOutRaw = parseDeepbookRawU64(input.quotePolicy.minOutRaw, "minOutRaw", { positive: true });
      deepAmountRaw = parseDeepbookRawU64(input.quotePolicy.feeBudgetRaw, "deepAmountRaw");
    } catch (error) {
      return {
        status: "blocked",
        blockedReason: "amount_mismatch",
        checks: [
          failReviewCheck(
            "deepbook_transaction_material_raw_amount_invalid",
            "Transaction material quote policy",
            error instanceof Error ? error.message : "DeepBook transaction material requires valid raw u64 quote policy amounts.",
            "quote"
          )
        ]
      };
    }

    try {
      const sourceQuoteAmount = input.quote.rawQuote.inputAmount;
      const requirements = deepbookSwapBalanceRequirements({
        sourceSymbol: sourceQuoteAmount.symbol,
        sourceCoinType: sourceQuoteAmount.coinType,
        sourceDecimals: sourceQuoteAmount.decimals,
        sourceAmountRaw: sourceAmountRaw
      });
      for (const requirement of requirements) {
        const balance = await options.client.core.getBalance({
          owner: input.account,
          coinType: requirement.coinType
        });
        const heldRaw = BigInt(balance.balance.balance);
        if (heldRaw < requirement.requiredRaw) {
          const isGasOnly = requirement.coinType === SUI_COIN_TYPE && sourceQuoteAmount.coinType !== SUI_COIN_TYPE;
          return {
            status: "blocked",
            blockedReason: "insufficient_balance",
            checks: [
              failReviewCheck(
                "deepbook_transaction_material_build_failed",
                "Transaction material build",
                `Insufficient balance: this swap needs ${displayRaw(requirement.requiredRaw, requirement.decimals)} ${requirement.symbol}${isGasOnly ? " for gas" : requirement.coinType === SUI_COIN_TYPE ? " (amount + gas)" : ""}, but the account holds ${displayRaw(heldRaw, requirement.decimals)} ${requirement.symbol}. Nothing was signed and no funds moved.`,
                "adapter"
              )
            ]
          };
        }
      }
      const deepbook = new DeepBookClient({
        client: options.client,
        address: input.account,
        network: options.network
      });
      const transaction = new Transaction();
      transaction.setSender(input.account);
      // Set the product's explicit 0.05 SUI spending cap before the SDK's
      // setGasBudgetIfNotSet fallback (0.25 SUI). This is not a cost estimate;
      // funding and checks-enabled simulation must validate each transaction.
      transaction.setGasBudget(DEEPBOOK_SWAP_GAS_BUDGET_MIST);
      const swapDeepAmountRaw = input.quotePolicy.feeMode === "input_coin" ? 0n : deepAmountRaw;
      const limits = { account: input.account, poolId: input.poolResolution.pool.address, poolKey: input.poolResolution.poolKey,
        baseType: input.quote.rawQuote.baseOut.coinType, quoteType: input.quote.rawQuote.quoteOut.coinType,
        deepType: input.quote.rawQuote.deepRequired.coinType, direction: input.quotePolicy.direction,
        principal: sourceAmountRaw, deepBudget: swapDeepAmountRaw, minimum: minOutRaw };
      appendGuardedSwap(transaction, deepbook, limits);
      const transactionBytes = await transaction.build({ client: options.client });
      const guardCommand = verifyDeepbookSwapCommands(Transaction.from(transactionBytes).getData(), limits);
      const builtAt = input.clock?.() ?? input.now;
      if (builtAt >= quoteExpiresAt) {
        return { status: "refresh_required", refreshReason: "quote_stale", checks: [
          failReviewCheck("deepbook_transaction_material_quote_expired", "Quote expired",
            "The quote expired while building the transaction.", "quote")
        ] };
      }
      const handle = options.materialStore.recordTransactionMaterial(
        {
          preparationId: input.preparationId,
          reviewSessionId: input.reviewSessionId,
          planId: input.plan.id,
          account: input.account,
          kind: "deepbook_swap_transaction_data",
          source: "sui_mcp_built",
          transactionBytes,
          expiresAt: quoteExpiresAt,
          redactedDiagnostics: {
            guardCommand,
            protocol: input.plan.protocol,
            adapterId: input.plan.adapterId,
            actionKind: input.plan.actionKind,
            poolKey: input.poolResolution.poolKey,
            direction: input.quotePolicy.direction,
            quoteFetchedAt: input.quotePolicy.fetchedAt,
            quoteExpiresAt: quoteExpiresAt.toISOString(),
            sourceAmountRaw: input.quotePolicy.sourceAmountRaw,
            minOutRaw: input.quotePolicy.minOutRaw,
            feeBudgetRaw: input.quotePolicy.feeBudgetRaw
          }
        },
        builtAt
      );

      return {
        status: "completed",
        evidence: handle,
        guardCommand,
        checks: [
          passReviewCheck(
            "deepbook_transaction_material_built",
            "Transaction material build",
            "Built account-bound DeepBook swap transaction material from Sui MCP quote policy and stored the unsigned transaction bytes only in the local material store until quote expiry. This is not wallet handoff, signing data, signing readiness, or execution readiness.",
            "adapter"
          )
        ]
      };
    } catch (error) {
      return buildFailureOutcome(error);
    }
  };
}

export function appendGuardedSwap(transaction: Transaction, deepbook: DeepBookClient,
  limits: Parameters<typeof verifyDeepbookSwapCommands>[1] & { poolKey: string }) {
  const inputFeeMode = limits.deepBudget === 0n;
  const zeroDeepCoin = inputFeeMode
    ? transaction.moveCall({
        target: "0x2::coin::zero",
        typeArguments: [limits.deepType]
      })
    : undefined;
  const [baseCoinResult, quoteCoinResult, deepCoinResult] =
    limits.direction === "base_to_quote"
      ? deepbook.deepBook.swapExactBaseForQuote({
          poolKey: limits.poolKey,
          amount: limits.principal,
          minOut: limits.minimum,
          deepAmount: limits.deepBudget,
          ...(zeroDeepCoin ? { deepCoin: zeroDeepCoin } : {})
        })(transaction)
      : deepbook.deepBook.swapExactQuoteForBase({
          poolKey: limits.poolKey,
          amount: limits.principal,
          minOut: limits.minimum,
          deepAmount: limits.deepBudget,
          ...(zeroDeepCoin ? { deepCoin: zeroDeepCoin } : {})
        })(transaction);
  // The pool returns early below its minimum order size. Enforce the
  // reviewed floor on the output alone, before refunding any DEEP.
  const received = limits.direction === "base_to_quote" ? quoteCoinResult : baseCoinResult;
  const [minimum] = transaction.splitCoins(received, [limits.minimum]);
  transaction.mergeCoins(received, [minimum]);
  const returns = [baseCoinResult, quoteCoinResult];
  if (inputFeeMode) {
    transaction.moveCall({ target: "0x2::coin::destroy_zero", typeArguments: [limits.deepType], arguments: [deepCoinResult] });
  } else if (limits.baseType === limits.deepType || limits.quoteType === limits.deepType) {
    const sameAsset = limits.baseType === limits.deepType ? baseCoinResult : quoteCoinResult;
    transaction.mergeCoins(sameAsset, [deepCoinResult]);
  } else {
    returns.push(deepCoinResult);
  }
  transaction.transferObjects(returns, limits.account);
  mergeSwapRefundsIntoFunding(transaction, limits.direction);
}

export function createDeepbookSwapTransactionMaterialDigestProducer(
  options: DeepbookSwapTransactionMaterialDigestProducerOptions
): DeepbookSwapTransactionMaterialDigestProducer {
  return async (input) => {
    const material = options.materialStore.getTransactionMaterial(input.materialHandle, input.now);
    if (!material) {
      return {
        status: "refresh_required",
        refreshReason: "quote_stale",
        checks: [
          failReviewCheck(
            "deepbook_transaction_material_digest_unavailable",
            "Transaction material digest",
            "DeepBook transaction material digest was not computed because the stored local material was unavailable or expired; refresh the review evidence before continuing.",
            "adapter"
          )
        ]
      };
    }

    let transactionDigest: string;
    try {
      transactionDigest = await Transaction.from(material.transactionBytes).getDigest();
    } catch {
      return {
        status: "blocked",
        blockedReason: "object_resolution_failed",
        checks: [
          failReviewCheck(
            "deepbook_transaction_material_digest_failed",
            "Transaction material digest",
            "DeepBook transaction material digest could not be derived from the stored local transaction bytes.",
            "adapter"
          )
        ]
      };
    }

    const parsedDigest = suiTransactionDigestSchema.safeParse(transactionDigest);
    if (!parsedDigest.success) {
      return {
        status: "blocked",
        blockedReason: "object_resolution_failed",
        checks: [
          failReviewCheck(
            "deepbook_transaction_material_digest_invalid",
            "Transaction material digest",
            "DeepBook transaction material digest did not match the pinned Sui SDK transaction digest format.",
            "adapter"
          )
        ]
      };
    }

    return {
      status: "completed",
      evidence: {
        materialId: material.materialId,
        reviewSessionId: material.reviewSessionId,
        planId: material.planId,
        account: material.account,
        kind: material.kind,
        source: material.source,
        digestKind: "sui_transaction_digest",
        transactionDigest: parsedDigest.data,
        computedAt: input.now.toISOString(),
        expiresAt: material.expiresAt
      },
      checks: [
        passReviewCheck(
          "deepbook_transaction_material_digest_commitment",
          "Transaction material digest",
          "Derived a Sui transaction digest from the stored local unsigned transaction material. The digest and bytes remain internal until later review stages bind object ownership, human-readable review, and simulation evidence.",
          "adapter"
        )
      ]
    };
  };
}

// With SuiGrpcClient the pinned SDK asks the node to select gas payment and
// resolve objects in one checks-enabled simulation (doGasSelection when the
// payment is unset). The SDK's common-resolver 256-coin selection limit is a
// different path and is not an account holding limit here. Three build
// failures stay distinct, and none is read from message text:
// - the node rejected the transaction: `SimulationError.executionError` holds
//   its structured kind and command, reported as given;
// - that simulation call failed in transport: the SDK rethrows it as a
//   `SimulationError` without `executionError`, keeping the transport error as
//   `cause`, or as the transport error itself when it has no text (see
//   buildSimulationCallError). The resolver sends no per-call abort signal, so
//   only an explicit SDK code on that error can establish the transport failure;
// - anything else (other SDK reads, invalid material, adapter checks) is not
//   classified.
function buildFailureOutcome(error: unknown): Extract<DeepbookSwapTransactionMaterialProducerOutcome, { status: "blocked" | "refresh_required" }> {
  const check = (message: string) => [failReviewCheck("deepbook_transaction_material_build_failed",
    "Transaction material build", message, "adapter")] as [ReviewCheck];
  if (error instanceof SimulationError && error.executionError) {
    return { status: "blocked", blockedReason: "object_resolution_failed", checks: check(
      `DeepBook transaction was rejected during build-time simulation.${buildRejectionLocation(error.executionError)} Refresh the review or inspect its selected constraints. Nothing was signed or submitted.`) };
  }
  const simulationCallError = buildSimulationCallError(error);
  // No per-call transport fact exists here, so the established fact is the
  // call's own code; the text names that code and not a connection failure.
  const transport = simulationCallError.found
    ? simulationCallFailedInTransport(simulationCallFailure("build_simulation", simulationCallError.error)) : undefined;
  if (transport) {
    return { status: "refresh_required", refreshReason: "simulation_transient_failure", checks: check(
      `The build-time Sui simulation did not return a result. ${simulationTransportFailureText(transport)} This may clear on a later attempt. Nothing was signed or submitted.`) };
  }
  return { status: "blocked", blockedReason: "object_resolution_failed", checks: check(
    "DeepBook transaction material could not be built and verified. Nothing was signed or submitted.") };
}

// The error of the build-time simulation call itself. The pinned SDK wraps it
// in `SimulationError` (as `cause`) only when it has message text; an error
// without text (for example a request that failed with an empty error message,
// which the transport reports as INTERNAL) is rethrown as is. Such an error still names its own call through the
// transport's service and method fields, so it reaches the same judge. An
// error from any other method is not that call and stays unclassified.
const SIMULATE_TRANSACTION_SERVICE = "sui.rpc.v2.TransactionExecutionService";
function buildSimulationCallError(error: unknown): { found: true; error: unknown } | { found: false } {
  if (error instanceof SimulationError) return error.executionError ? { found: false } : { found: true, error: error.cause };
  const identity = typeof error === "object" && error !== null
    ? error as { serviceName?: unknown; methodName?: unknown } : undefined;
  return identity?.serviceName === SIMULATE_TRANSACTION_SERVICE && identity.methodName === "SimulateTransaction"
    ? { found: true, error } : { found: false };
}

function buildRejectionLocation(executionError: NonNullable<SimulationError["executionError"]>): string {
  const kind = executionError.$kind, command = executionError.command;
  // `Unknown` is the SDK's replacement for kinds it does not decode (for
  // example insufficient gas or coin balance); it is not the node's cause.
  // The failed command index is still the node's structured fact.
  const safeKind = typeof kind === "string" && kind !== "Unknown" && /^[A-Za-z]{1,64}$/.test(kind) ? kind : undefined;
  const at = Number.isSafeInteger(command) && command! >= 0 ? ` at command ${command}` : "";
  if (safeKind) return ` The node reported ${safeKind}${at}.`;
  return at ? ` The node reported a failure${at}; the SDK did not decode its kind.` : "";
}

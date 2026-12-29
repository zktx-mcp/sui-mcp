import { GrpcTypes } from "@mysten/sui/grpc";
import { createMainnetGrpcClient } from "../src/core/suiEndpoint.js";
import { describe, expect, it } from "vitest";
import { mainnetCoins, mainnetPools } from "@mysten/deepbook-v3";
import { SUI_TYPE_ARG, normalizeSuiAddress, normalizeStructTag } from "@mysten/sui/utils";
import { Transaction } from "@mysten/sui/transactions";
import { createDeepbookBuildClient, BUILD_CHAIN } from "./fixtures/deepbookBuildClient.js";
import { deepbookDisplayQuote } from "./fixtures/deepbookQuote.js";
import { createDeepbookSwapTransactionMaterialProducer, createDeepbookSwapTransactionMaterialDigestProducer } from "../src/adapters/deepbook/deepbookTransactionMaterialProducer.js";
import { createDeepbookSwapActionPlan } from "../src/adapters/deepbook/deepbookSwapIntent.js";
import { deriveDeepbookSwapQuotePolicy } from "../src/adapters/deepbook/deepbookQuotePolicy.js";
import { resolveDeepbookPoolForSymbols } from "../src/core/read/deepbookRegistry.js";
import { InMemoryLocalTransactionMaterialStore } from "../src/core/session/transactionMaterialStore.js";
import { createTransactionObjectOwnershipProducer } from "../src/core/action/transactionObjectOwnershipProducer.js";
import { createReviewTimeSimulationProducer } from "../src/core/action/reviewTimeSimulationEvidence.js";
import { createSuccessfulReviewTimeSimulationClient } from "./fixtures/reviewTimeSimulation.js";

const account = `0x${"a".repeat(64)}`;
const now = new Date("2026-05-15T00:00:29.000Z");
const sharedIds = [normalizeSuiAddress("0x6"), ...Object.values(mainnetPools).map((p) => p.address)];

// The error the pinned SDK gRPC transport throws for one simulation call whose
// HTTP response is controlled here. The build-time resolver sends no per-call
// abort signal, so no transport fact is recorded for it.
async function transportError(response: () => Response): Promise<unknown> {
  const source = createMainnetGrpcClient("https://node.example.invalid", async () => response());
  return source.transactionExecutionService.simulateTransaction(GrpcTypes.SimulateTransactionRequest.create({}))
    .then(() => { throw new Error("Expected a transport failure"); }, (error: unknown) => error);
}

// A request that fails before any response with an error that has no text.
// The pinned transport turns it into an RpcError without text; a status error
// always carries text (its code name when grpc-message is absent).
const failedWithoutText = (): Response => { throw new TypeError(""); };

// The same failure for a different real method of the pinned client.
async function otherMethodError(response: () => Response): Promise<unknown> {
  const source = createMainnetGrpcClient("https://node.example.invalid", async () => response());
  return source.ledgerService.getServiceInfo({})
    .then(() => { throw new Error("Expected a transport failure"); }, (error: unknown) => error);
}

const rejected = (detail = "") => `DeepBook transaction was rejected during build-time simulation.${detail} Refresh the review or inspect its selected constraints. Nothing was signed or submitted.`;
const unclassified = "DeepBook transaction material could not be built and verified. Nothing was signed or submitted.";

type BuildCase = { label: string; kind?: GrpcTypes.ExecutionError_ExecutionErrorKind; command?: bigint; details?: unknown;
  buildError?: () => Promise<unknown>; status?: "blocked" | "refresh_required"; reason?: string; message?: string };

describe("supported adapter builds use real SDK intents and gRPC resolution", () => {
  it("produces transport errors without text that keep their own call identity", async () => {
    // Preconditions of the unwrapped case below: the SDK wraps only errors with
    // text, so this one reaches the build outcome as thrown, naming its call.
    expect(await transportError(failedWithoutText)).toMatchObject({ message: "", code: "UNAVAILABLE",
      serviceName: "sui.rpc.v2.TransactionExecutionService", methodName: "SimulateTransaction" });
    expect(await otherMethodError(failedWithoutText)).toMatchObject({ message: "", code: "UNAVAILABLE",
      serviceName: "sui.rpc.v2.LedgerService", methodName: "GetServiceInfo" });
    // A status without grpc-message still has text (its code name), so the SDK wraps it.
    const statusOnly = await transportError(() => new Response("", { status: 200,
      headers: { "content-type": "application/grpc-web", "grpc-status": "14" } }));
    expect(statusOnly).toMatchObject({ message: "UNAVAILABLE", code: "UNAVAILABLE" });
  });

  it.each(([
    { label: "success" },
    // Without abort details the pinned SDK decodes this as Unknown, so no
    // node kind is reported; the message text is never used.
    { label: "Move abort", kind: GrpcTypes.ExecutionError_ExecutionErrorKind.MOVE_ABORT,
      status: "blocked", reason: "object_resolution_failed", message: rejected() },
    // With abort details the SDK decodes MoveAbort; the kind and command are reported as given.
    { label: "decoded Move abort", kind: GrpcTypes.ExecutionError_ExecutionErrorKind.MOVE_ABORT, command: 3n,
      details: { oneofKind: "abort", abort: { abortCode: 7n, location: { package: "0x2", module: "coin" } } },
      status: "blocked", reason: "object_resolution_failed", message: rejected(" The node reported MoveAbort at command 3.") },
    // The pinned Sui SDK's grpc/core.ts converts these source kinds to ExecutionError.Unknown.
    // Build failures must not reconstruct lost classification from their messages.
    { label: "gas failure decoded without its kind", kind: GrpcTypes.ExecutionError_ExecutionErrorKind.INSUFFICIENT_GAS,
      status: "blocked", reason: "object_resolution_failed", message: rejected() },
    // The failed command is still the node's structured fact when the kind is not decoded.
    { label: "coin failure decoded without its kind", kind: GrpcTypes.ExecutionError_ExecutionErrorKind.INSUFFICIENT_COIN_BALANCE, command: 1n,
      status: "blocked", reason: "object_resolution_failed", message: rejected(" The node reported a failure at command 1; the SDK did not decode its kind.") },
    // HTTP 503 reaches the SDK as an explicit UNAVAILABLE code on the build-time simulation call.
    // The resolver sends no per-call signal, so no HTTP fact exists for this
    // call: the text names the code the SDK received and nothing more.
    { label: "build simulation unavailable", buildError: () => transportError(() => new Response("", { status: 503, statusText: "private gateway detail" })),
      status: "refresh_required", reason: "simulation_transient_failure",
      message: "The build-time Sui simulation did not return a result. The call ended with the code UNAVAILABLE. This may clear on a later attempt. Nothing was signed or submitted." },
    // HTTP 429 reaches the SDK as RESOURCE_EXHAUSTED. It stays retryable, and
    // the text does not attribute it to a failed connection or a timeout.
    { label: "build simulation rate limited", buildError: () => transportError(() => new Response("", { status: 429, statusText: "private gateway detail" })),
      status: "refresh_required", reason: "simulation_transient_failure",
      message: "The build-time Sui simulation did not return a result. The call ended with the code RESOURCE_EXHAUSTED. This may clear on a later attempt. Nothing was signed or submitted." },
    // The same transport failure on a different method (a balance read the
    // resolver may also make) is not the simulation call and is not classified.
    { label: "balance read unavailable", buildError: () => (async () => {
        const source = createMainnetGrpcClient("https://node.example.invalid", async () => failedWithoutText());
        return source.stateService.getBalance({}).then(() => { throw new Error("Expected a transport failure"); }, (error: unknown) => error);
      })(),
      status: "blocked", reason: "object_resolution_failed", message: unclassified },
    // HTTP 502 becomes UNKNOWN; without a per-call transport fact it stays unclassified.
    { label: "build simulation UNKNOWN without transport facts", buildError: () => transportError(() => new Response("", { status: 502, statusText: "private gateway detail" })),
      status: "blocked", reason: "object_resolution_failed", message: unclassified },
    // Without text the SDK rethrows the call's own error unwrapped. Its service
    // and method identify the build-time simulation call, so its code reaches
    // the shared rule. With no transport fact for this call, only the SDK
    // code is available.
    { label: "build simulation error without text", buildError: () => transportError(failedWithoutText),
      status: "refresh_required", reason: "simulation_transient_failure",
      message: "The build-time Sui simulation did not return a result. The call ended with the code UNAVAILABLE. This may clear on a later attempt. Nothing was signed or submitted." }
  ] satisfies BuildCase[]) as BuildCase[])("handles $label without inferring the cause from error text", async ({ kind, command, details, buildError, status, reason, message }) => {
    const client = createDeepbookBuildClient({ expectedChainIdentifier: BUILD_CHAIN,
      ...(buildError ? { buildError: await buildError() as Error } : {}),
      // The text deliberately conflicts with the typed MoveAbort cause.
      ...(kind === undefined ? {} : { buildFailure: GrpcTypes.ExecutionError.create({ kind, description: "private protocol detail: insufficient balance and gas payment",
        ...(command === undefined ? {} : { command }), ...(details ? { errorDetails: details as GrpcTypes.ExecutionError["errorDetails"] } : {}) }) }),
      addressBalances: { [SUI_TYPE_ARG]: "2000000000", [normalizeStructTag(mainnetCoins.DEEP!.type)]: "1000000000000" },
      coinBalances: { [SUI_TYPE_ARG]: "0", [normalizeStructTag(mainnetCoins.DEEP!.type)]: "0" }, gasPayments: [] });
    const materialStore = new InMemoryLocalTransactionMaterialStore();
    const options = { client, materialStore, network: "mainnet" as const, chainIdentifier: BUILD_CHAIN, expectedChainIdentifier: BUILD_CHAIN };
    const requestedIntent = { type: "swap" as const, from: { symbol: "SUI", amountDisplay: "1" }, to: { symbol: "USDC" }, maxSlippageBps: 50 };
    const plan = createDeepbookSwapActionPlan({ type: "swap", from: { symbol: "SUI", amount: "1" }, to: { symbol: "USDC" }, maxSlippageBps: 50 }, now);
    const quote = deepbookDisplayQuote();
    const quotePolicy = deriveDeepbookSwapQuotePolicy({ rawQuote: quote.rawQuote, fetchedAt: quote.fetchedAt, maxSlippageBps: 50, now });
    if (quotePolicy.status !== "ok") throw new Error("Invalid quote fixture");
    const built = await createDeepbookSwapTransactionMaterialProducer(options)({ reviewSessionId: "balance-review", plan: plan as never, account, requestedIntent,
      poolResolution: resolveDeepbookPoolForSymbols({ sourceSymbol: "SUI", targetSymbol: "USDC" }), quote, quotePolicy: { ...quotePolicy, feeBudgetRaw: quotePolicy.quotedDeepRequiredRaw }, now });
    expect(client.transactionExecutionService.simulateTransaction).toHaveBeenCalledOnce();
    if (status !== undefined) {
      expect(built).toMatchObject({ status, [status === "blocked" ? "blockedReason" : "refreshReason"]: reason,
        checks: [{ id: "deepbook_transaction_material_build_failed", status: "fail", message }] });
      expect(built.checks).toHaveLength(1);
      expect(JSON.stringify(built)).not.toMatch(/private (?:protocol|gateway) detail/);
      expect(JSON.stringify(built)).not.toContain("objects could not be resolved");
      return;
    }
    if (built.status !== "completed") throw new Error(JSON.stringify(built));
    const stored = materialStore.getTransactionMaterial(built.evidence, now)!;
    const data = Transaction.from(stored.transactionBytes).getData();
    expect(data.gasData.payment).toEqual([]);
    expect(data.inputs).toEqual(expect.arrayContaining([expect.objectContaining({ $kind: "FundsWithdrawal" })]));
    const digest = await createDeepbookSwapTransactionMaterialDigestProducer({ materialStore })({ materialHandle: built.evidence, now });
    if (digest.status !== "completed") throw new Error("Missing digest");
    const owned = await createTransactionObjectOwnershipProducer({ ...options, fundingSource: client.core,
      objectSource: { getObject: async ({ objectId }) => {
        if (!sharedIds.includes(objectId)) throw new Error("Unexpected object from adapter build");
        return { object: { objectId, type: "0x2::clock::Clock", owner: { $kind: "Shared", Shared: { initialSharedVersion: "1" } }, version: "900", digest: "5".repeat(44) } };
      } } })({ verifiedMaterial: digest.evidence, now });
    expect(owned.status).toBe("completed");
    const simulation = await createReviewTimeSimulationProducer({ ...options, client: createSuccessfulReviewTimeSimulationClient(account) })({
      verifiedMaterial: digest.evidence, now });
    expect(simulation.status).toBe("completed");
  });
});

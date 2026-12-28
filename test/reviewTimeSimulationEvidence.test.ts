import { GrpcTypes, SuiGrpcClient } from "@mysten/sui/grpc";
import { Transaction } from "@mysten/sui/transactions";
import { withGrpcSimulation } from "./fixtures/reviewTimeSimulation.js";
import { describe, expect, it } from "vitest";
import { transportObservingFetch } from "../src/core/suiEndpoint.js";
import {
  createReviewTimeSimulationProducer,
  publicTransactionSimulationSummaryFromEvidence,
  verifyReviewTimeSimulationEvidence
} from "../src/core/action/reviewTimeSimulationEvidence.js";
import { InMemoryLocalTransactionMaterialStore } from "../src/core/session/transactionMaterialStore.js";
import { buildTestTransactionBytes, guardedSaleFixture, recordTestTransactionMaterial } from "./fixtures/transactionMaterial.js";
import {
  createFailedReviewTimeSimulationClient,
  createSuccessfulReviewTimeSimulationClient
} from "./fixtures/reviewTimeSimulation.js";

const account = `0x${"a".repeat(64)}`;
const chainIdentifier = "mainnet-chain";
const sale = await guardedSaleFixture(account);

describe("review-time simulation evidence", () => {
  it("simulates stored transaction material with required fields and keeps public summary redacted", async () => {
    const materialStore = new InMemoryLocalTransactionMaterialStore();
    const material = await recordTestTransactionMaterial({
      materialStore,
      reviewSessionId: "review_1",
      planId: "plan_1",
      account,
      now: new Date("2026-06-06T00:00:00.000Z"),
      computedAt: new Date("2026-06-06T00:00:01.000Z"),
      expiresAt: new Date("2026-06-06T00:30:00.000Z")
    });
    const client = createSuccessfulReviewTimeSimulationClient(account);
    const producer = createReviewTimeSimulationProducer({
      client,
      materialStore,
      network: "mainnet",
      chainIdentifier,
      expectedChainIdentifier: chainIdentifier
    });

    const outcome = await producer({
      transactionMaterial: material.handle,
      transactionMaterialDigest: material.digest,
      now: new Date("2026-06-06T00:00:02.000Z")
    });

    expect(outcome.status).toBe("completed");
    if (outcome.status !== "completed") {
      throw new Error("simulation producer did not complete");
    }
    expect(client.calls[0]).toMatchObject({
      include: {
        transaction: true,
        effects: true,
        balanceChanges: true,
        objectTypes: true
      },
      checksEnabled: true
    });
    expect(client.rpcCalls[0]).toMatchObject({ checks: 0, doGasSelection: true,
      readMask: { paths: expect.arrayContaining(["transaction.transaction.bcs", "transaction.effects", "transaction.balance_changes", "transaction.objects.objects.object_type"]) } });
    expect(client.rpcCalls[0]?.transaction?.bcs?.value).toEqual(materialStore.getTransactionMaterial(material.handle, new Date(material.handle.createdAt))!.transactionBytes);
    expect(outcome.evidence).toMatchObject({
      evidenceVersion: "review-time-simulation-v2",
      materialId: material.handle.materialId,
      transactionDigest: material.digest.transactionDigest,
      provider: "client.transactionExecutionService.simulateTransaction",
      checksEnabled: true,
      status: "success",
      requiredFields: ["effects", "balanceChanges", "objectTypes", "transaction"],
      missingFields: [],
      effects: {
        transactionDigest: material.digest.transactionDigest,
        gasCostSummary: {
          computationCostRaw: "100",
          storageCostRaw: "50",
          storageRebateRaw: "20",
          nonRefundableStorageFeeRaw: "0"
        }
      }
    });
    expect(verifyReviewTimeSimulationEvidence({
        transactionBytes: materialStore.getTransactionMaterial(material.handle, new Date(material.handle.createdAt))!.transactionBytes,
      transactionMaterial: material.handle,
      transactionMaterialDigest: material.digest,
      evidence: outcome.evidence,
      now: new Date("2026-06-06T00:00:03.000Z")
    })).toEqual(outcome.evidence);
    const publicSummary = publicTransactionSimulationSummaryFromEvidence(outcome.evidence);
    expect(publicSummary).toMatchObject({
      provider: "client.transactionExecutionService.simulateTransaction",
      checksEnabled: true,
      success: true,
      gasCostSummary: {
        computationCostRaw: "100",
        storageCostRaw: "50",
        storageRebateRaw: "20",
        nonRefundableStorageFeeRaw: "0"
      }
    });
    expect(JSON.stringify(publicSummary)).not.toContain("transactionBytes");
    expect(JSON.stringify(publicSummary)).not.toContain(material.handle.materialId);
    expect(JSON.stringify(publicSummary)).not.toContain(material.digest.transactionDigest);
  });

  it("fails closed before simulation when the mainnet identity is not verified", async () => {
    const materialStore = new InMemoryLocalTransactionMaterialStore();
    const material = await recordTestTransactionMaterial({
      materialStore,
      reviewSessionId: "review_1",
      planId: "plan_1",
      account,
      now: new Date("2026-06-06T00:00:00.000Z"),
      computedAt: new Date("2026-06-06T00:00:01.000Z"),
      expiresAt: new Date("2026-06-06T00:30:00.000Z")
    });
    const client = createSuccessfulReviewTimeSimulationClient(account);
    const producer = createReviewTimeSimulationProducer({
      client,
      materialStore,
      network: "mainnet",
      chainIdentifier: "wrong-chain",
      expectedChainIdentifier: chainIdentifier
    });

    const outcome = await producer({
      transactionMaterial: material.handle,
      transactionMaterialDigest: material.digest,
      now: new Date("2026-06-06T00:00:02.000Z")
    });

    expect(outcome).toMatchObject({
      status: "blocked",
      blockedReason: "network_mismatch",
      checks: [{ id: "review_time_simulation_network_mismatch", status: "fail" }]
    });
    expect(client.calls).toHaveLength(0);
  });

  it("blocks deterministic failed simulation results instead of marking them refreshable", async () => {
    const materialStore = new InMemoryLocalTransactionMaterialStore();
    const material = await recordTestTransactionMaterial({
      materialStore,
      reviewSessionId: "review_1",
      planId: "plan_1",
      account,
      now: new Date("2026-06-06T00:00:00.000Z"),
      computedAt: new Date("2026-06-06T00:00:01.000Z"),
      expiresAt: new Date("2026-06-06T00:30:00.000Z")
    });
    const producer = createReviewTimeSimulationProducer({
      client: createFailedReviewTimeSimulationClient("MoveAbort stale min-out"),
      materialStore,
      network: "mainnet",
      chainIdentifier,
      expectedChainIdentifier: chainIdentifier
    });

    const outcome = await producer({
      transactionMaterial: material.handle,
      transactionMaterialDigest: material.digest,
      now: new Date("2026-06-06T00:00:02.000Z")
    });

    expect(outcome).toMatchObject({
      status: "blocked",
      blockedReason: "object_resolution_failed",
      checks: [{ id: "review_time_simulation_result_failed", status: "fail",
        message: "Review-time simulation did not succeed: The checked simulation rejected the transaction. No transaction was signed or submitted." }]
    });
  });

  it.each([
    [GrpcTypes.ExecutionError_ExecutionErrorKind.INSUFFICIENT_GAS, "insufficient_gas", "gas"],
    [GrpcTypes.ExecutionError_ExecutionErrorKind.INSUFFICIENT_COIN_BALANCE, "insufficient_balance", "coin balance"]
  ] as const)("classifies explicit failed simulation kind %s from its typed source", async (kind, blockedReason, asset) => {
    const materialStore = new InMemoryLocalTransactionMaterialStore();
    const material = await recordTestTransactionMaterial({
      materialStore,
      reviewSessionId: "review_1",
      planId: "plan_1",
      account,
      now: new Date("2026-06-06T00:00:00.000Z"),
      computedAt: new Date("2026-06-06T00:00:01.000Z"),
      expiresAt: new Date("2026-06-06T00:30:00.000Z")
    });
    const producer = createReviewTimeSimulationProducer({
      client: createFailedReviewTimeSimulationClient("private node description", kind),
      materialStore,
      network: "mainnet",
      chainIdentifier,
      expectedChainIdentifier: chainIdentifier
    });

    const outcome = await producer({
      transactionMaterial: material.handle,
      transactionMaterialDigest: material.digest,
      now: new Date("2026-06-06T00:00:02.000Z")
    });

    expect(outcome).toMatchObject({
      status: "blocked",
      blockedReason,
      checks: [{ id: "review_time_simulation_result_failed", status: "fail",
        message: `Review-time simulation did not succeed: The checked simulation reported insufficient ${asset}.` }]
    });
  });

  it.each([
    "transaction", "effects", "status", "success", "non_boolean_success",
    "gasUsed", "computationCost", "storageCost", "storageRebate", "nonRefundableStorageFee",
    "changedObjects_deleted_after_decode", "other_effects_digest", "other_result_digest", "other_bytes"
  ] as const)("blocks a successful result with incomplete, malformed or unrelated %s without claiming transaction rejection", async (fault) => {
    const materialStore = new InMemoryLocalTransactionMaterialStore();
    const material = await recordTestTransactionMaterial({
      materialStore, reviewSessionId: "review_1", planId: "plan_1", account,
      now: new Date("2026-06-06T00:00:00.000Z"),
      expiresAt: new Date("2026-06-06T00:30:00.000Z")
    });
    const client = createSuccessfulReviewTimeSimulationClient(account);
    const simulate = client.transactionExecutionService.simulateTransaction;
    client.transactionExecutionService.simulateTransaction = async (request) => {
      // Mutate only the returned gRPC source, after the valid fixture is built.
      const result = await simulate(request);
      const tx = result.response.transaction!;
      switch (fault) {
        case "transaction": delete result.response.transaction; break;
        case "effects": delete tx.effects; break;
        case "status": delete tx.effects!.status; break;
        case "success": delete tx.effects!.status!.success; break;
        case "non_boolean_success": tx.effects!.status!.success = "false" as never; break;
        case "gasUsed": delete tx.effects!.gasUsed; break;
        case "other_effects_digest": tx.effects!.transactionDigest = "8qbHbw2BbbTHBW1sbeqakYXVKRQM8Ne7pLK7m6CVfeR"; break;
        case "other_result_digest": tx.digest = "8qbHbw2BbbTHBW1sbeqakYXVKRQM8Ne7pLK7m6CVfeR"; break;
        case "other_bytes": tx.transaction!.bcs!.value = await buildTestTransactionBytes(account, { includeSharedObject: true }); break;
        case "changedObjects_deleted_after_decode":
          // Real protobuf omission decodes to []; this models a malformed JS source.
          Reflect.deleteProperty(tx.effects!, "changedObjects"); break;
        default: delete tx.effects!.gasUsed![fault];
      }
      return result;
    };
    const outcome = await createReviewTimeSimulationProducer({
      client, materialStore, network: "mainnet", chainIdentifier, expectedChainIdentifier: chainIdentifier
    })({ transactionMaterial: material.handle, transactionMaterialDigest: material.digest,
      now: new Date("2026-06-06T00:00:02.000Z") });

    expect(client.rpcCalls).toHaveLength(1);
    expect(outcome).toEqual({
      status: "blocked", blockedReason: "object_resolution_failed",
      checks: [{ id: "review_time_simulation_result_invalid", label: "Review-time simulation", status: "fail",
        message: "Review-time simulation returned incomplete or unverifiable evidence. Nothing was signed or submitted.",
        source: "simulation" }]
    });
  });

  // Each failure names a command the reviewed sale contains. A failure of
  // another transaction or other bytes says nothing about this one.
  it.each([["output_split", "minimum_output_not_met"], ["swap_abort", "minimum_output_not_met"], ["funding_split", "review_time_simulation_result_failed"],
    ["different_digest", "review_time_simulation_result_invalid"], ["different_result_digest", "review_time_simulation_result_invalid"], ["different_bytes", "review_time_simulation_result_invalid"]] as const)(
    "qualifies the minimum failure against returned effects and bytes for %s", async (scenario, check) => {
    const materialStore = new InMemoryLocalTransactionMaterialStore(), now = new Date("2026-06-06T00:00:00.000Z");
    const { protocolAbort } = sale.guard;
    const material = await recordTestTransactionMaterial({ transactionBytes: sale.bytes, materialStore, reviewSessionId: "review_1", planId: "plan_1", account, now, expiresAt: new Date(now.getTime() + 30000) });
    expect(sale.data.commands[sale.swapCommand]!.MoveCall).toMatchObject({ package: protocolAbort.packageId, module: protocolAbort.module, function: protocolAbort.function });
    const source = createFailedReviewTimeSimulationClient();
    const producer = createReviewTimeSimulationProducer({ materialStore, network: "mainnet", chainIdentifier, expectedChainIdentifier: chainIdentifier,
      client: { transactionExecutionService: { async simulateTransaction(request) {
        const result = await source.transactionExecutionService.simulateTransaction(request);
        const tx = result.response.transaction!, effects = tx.effects!;
        if (scenario === "different_digest") effects.transactionDigest = "8qbHbw2BbbTHBW1sbeqakYXVKRQM8Ne7pLK7m6CVfeR";
        if (scenario === "different_result_digest") tx.digest = "8qbHbw2BbbTHBW1sbeqakYXVKRQM8Ne7pLK7m6CVfeR";
        if (scenario === "different_bytes") tx.transaction!.bcs!.value = await buildTestTransactionBytes(account, { includeSharedObject: true });
        effects.status!.error = GrpcTypes.ExecutionError.create(scenario === "swap_abort" ? {
          command: BigInt(sale.swapCommand), kind: GrpcTypes.ExecutionError_ExecutionErrorKind.MOVE_ABORT,
          errorDetails: { oneofKind: "abort", abort: { location: { package: protocolAbort.moduleOrigin, module: "pool" }, abortCode: 12n } }
        } : { command: BigInt(scenario === "funding_split" ? sale.fundingSplit : sale.outputSplit), kind: GrpcTypes.ExecutionError_ExecutionErrorKind.INSUFFICIENT_COIN_BALANCE });
        return result;
      } } } });
    const outcome = await producer({ transactionMaterial: material.handle, transactionMaterialDigest: material.digest, now,
      minimumOutputGuard: sale.guard });
    expect(outcome.status).toBe(check === "minimum_output_not_met" ? "refresh_required" : "blocked");
    expect(outcome.checks[0]?.id).toBe(check);
  });

  it.each([
    ["direct", () => Object.assign(new Error("gRPC unavailable"), { code: "UNAVAILABLE" })],
    // A wrapper without its own code keeps the call's code on its cause; no text is read.
    ["wrapped", () => new Error("", { cause: Object.assign(new Error(""), { code: "UNAVAILABLE" }) })]
  ] as const)("marks a %s transport-level code on a thrown simulation call as a transient refresh-required failure", async (_form, thrown) => {
    const materialStore = new InMemoryLocalTransactionMaterialStore();
    const material = await recordTestTransactionMaterial({
      materialStore,
      reviewSessionId: "review_1",
      planId: "plan_1",
      account,
      now: new Date("2026-06-06T00:00:00.000Z"),
      computedAt: new Date("2026-06-06T00:00:01.000Z"),
      expiresAt: new Date("2026-06-06T00:30:00.000Z")
    });
    const producer = createReviewTimeSimulationProducer({
      client: withGrpcSimulation({
        core: {
          async simulateTransaction() {
            // An explicit SDK status code, not the wording, is the evidence.
            throw thrown();
          }
        }
      }),
      materialStore,
      network: "mainnet",
      chainIdentifier,
      expectedChainIdentifier: chainIdentifier
    });

    const outcome = await producer({
      transactionMaterial: material.handle,
      transactionMaterialDigest: material.digest,
      now: new Date("2026-06-06T00:00:02.000Z")
    });

    // No transport fact was recorded for this client, so only the code is named.
    expect(outcome).toMatchObject({
      status: "refresh_required",
      refreshReason: "simulation_transient_failure",
      checks: [{ id: "review_time_simulation_transient_failure", status: "fail",
        message: "Sui simulation did not return a result. The call ended with the code UNAVAILABLE. This may clear on a later attempt." }]
    });
  });

  // Only the node's HTTP response is controlled. The product's gRPC client
  // shape (SuiGrpcClient with transportObservingFetch), the pinned grpc-web
  // transport's status mapping and the producer's own abort signal are real.
  const grpcWeb = (headers: Record<string, string>) =>
    new Response(new Uint8Array(0), { status: 200, headers: { "content-type": "application/grpc-web", ...headers } });
  // An HTTP 200 whose body fails as soon as anyone reads it.
  const interruptedGrpcWeb = (headers: Record<string, string>) => new Response(new ReadableStream<Uint8Array>({ pull(controller) {
    controller.error(new Error("socket closed while receiving the body"));
  } }), { status: 200, headers: { "content-type": "application/grpc-web", ...headers } });
  const interrupted = "The request failed or its response was interrupted before a complete result arrived.";
  const httpStatus = (status: number) => `The endpoint answered with HTTP status ${status} and no gRPC failure status.`;
  it.each([
    // The transport reports UNKNOWN; the recorded gateway status establishes the failure.
    ["confirmed HTTP 502", () => new Response("", { status: 502, statusText: "Bad Gateway" }), httpStatus(502)],
    // The transport reports RESOURCE_EXHAUSTED and UNAVAILABLE for these statuses.
    // The transient code decides as before; the check names the HTTP status it
    // was mapped from: a rate limit is not reported as a lost connection or a timeout.
    ["HTTP 429 rate limit", () => new Response("", { status: 429, statusText: "Too Many Requests" }), httpStatus(429)],
    ["HTTP 503", () => new Response("", { status: 503, statusText: "Service Unavailable" }), httpStatus(503)],
    // A malformed grpc-status header makes the transport report INTERNAL for
    // these statuses, so the recorded HTTP status decides alone: 429 is not a
    // gateway status and stays blocked, 503 is one.
    ["malformed header status on HTTP 429", () => new Response("", { status: 429, statusText: "Too Many Requests",
      headers: { "content-type": "application/grpc-web", "grpc-status": "99" } }), "blocked"],
    ["malformed header status on HTTP 503", () => new Response("", { status: 503, statusText: "Service Unavailable",
      headers: { "content-type": "application/grpc-web", "grpc-status": "99" } }), httpStatus(503)],
    // The transport reports INTERNAL; the recorded interruption establishes the failure.
    ["body-receive disconnect", () => interruptedGrpcWeb({}), interrupted],
    ["request rejected before any response", () => { throw new TypeError("fetch failed"); }, interrupted],
    // The transport ends the call on the header status and never reads the
    // body, so the body's failure is no fact of this call: the node's status,
    // or the malformed header the transport reports as INTERNAL, decides.
    ["header UNKNOWN on HTTP 200 with an unread interrupted body", () => interruptedGrpcWeb({ "grpc-status": "2" }), "blocked"],
    ["header INTERNAL on HTTP 200 with an unread interrupted body", () => interruptedGrpcWeb({ "grpc-status": "13" }), "blocked"],
    ["malformed header status on HTTP 200 with an unread interrupted body", () => interruptedGrpcWeb({ "grpc-status": "99" }), "blocked"],
    ["HTTP 500 control", () => new Response("", { status: 500, statusText: "Internal Server Error" }), "blocked"],
    // Server statuses carried in grpc-web headers: no transport fact and no transient code.
    ["UNKNOWN status with transport wording", () => grpcWeb({ "grpc-status": "2", "grpc-message": "gRPC unavailable: connection reset" }), "blocked"],
    ["INTERNAL status without transport facts", () => grpcWeb({ "grpc-status": "13", "grpc-message": "terminated" }), "blocked"],
    // The node's explicit status travels with the recorded 502; the HTTP fact is
    // carried but never ranked above the status the node sent.
    ["explicit node status alongside HTTP 502", () => new Response("", { status: 502, statusText: "Bad Gateway",
      headers: { "content-type": "application/grpc-web", "grpc-status": "9" } }), "blocked"],
    // UNKNOWN and INTERNAL are also codes the transport substitutes, but here
    // the node sent them explicitly, so they compete with the recorded 502
    // exactly like any other explicit status, with or without status text.
    ["explicit node UNKNOWN alongside HTTP 502", () => new Response("", { status: 502, statusText: "Bad Gateway",
      headers: { "content-type": "application/grpc-web", "grpc-status": "2", "grpc-message": "gRPC unavailable: connection reset" } }), "blocked"],
    ["explicit node INTERNAL without text alongside HTTP 502", () => new Response("", { status: 502, statusText: "Bad Gateway",
      headers: { "content-type": "application/grpc-web", "grpc-status": "13" } }), "blocked"],
    // A grpc-status of OK on a failed response is not a node failure status:
    // the transport substitutes UNKNOWN from the HTTP 502, which then decides.
    ["OK status on HTTP 502", () => new Response("", { status: 502, statusText: "Bad Gateway",
      headers: { "content-type": "application/grpc-web", "grpc-status": "0" } }), httpStatus(502)],
    // The structured code reaches the same judgment without any status text.
    ["explicit UNAVAILABLE without status text", () => grpcWeb({ "grpc-status": "14" }), "The call ended with the code UNAVAILABLE."]
  ] as const)("classifies a %s from facts recorded for that call, not from the code or text", async (_label, respond, expected) => {
    const materialStore = new InMemoryLocalTransactionMaterialStore();
    const material = await recordTestTransactionMaterial({ materialStore, reviewSessionId: "review_1", planId: "plan_1", account,
      now: new Date("2026-06-06T00:00:00.000Z"), computedAt: new Date("2026-06-06T00:00:01.000Z"), expiresAt: new Date("2026-06-06T00:30:00.000Z") });
    const signals: Array<AbortSignal | null | undefined> = [];
    const client = new SuiGrpcClient({ network: "mainnet", baseUrl: "https://node.example.invalid",
      fetch: transportObservingFetch(async (_url, init) => { signals.push(init?.signal); return respond(); }) });
    const producer = createReviewTimeSimulationProducer({ client, materialStore, network: "mainnet", chainIdentifier, expectedChainIdentifier: chainIdentifier });
    const outcome = await producer({ transactionMaterial: material.handle, transactionMaterialDigest: material.digest,
      now: new Date("2026-06-06T00:00:02.000Z") });
    // One simulation request, sent with the producer's own call signal.
    expect(signals).toHaveLength(1);
    expect(signals[0]).toBeInstanceOf(AbortSignal);
    expect(outcome).toMatchObject(expected !== "blocked"
      ? { status: "refresh_required", refreshReason: "simulation_transient_failure",
          checks: [{ id: "review_time_simulation_transient_failure", status: "fail",
            message: `Sui simulation did not return a result. ${expected} This may clear on a later attempt.` }] }
      : { status: "blocked", blockedReason: "object_resolution_failed",
          checks: [{ id: "review_time_simulation_exception_blocked", status: "fail" }] });
    expect(outcome.checks).toHaveLength(1);
    expect(JSON.stringify(outcome)).not.toMatch(/connection reset|terminated|Bad Gateway|Too Many Requests|Service Unavailable|socket closed|fetch failed/);
  });

  it("blocks non-transient thrown simulation calls instead of marking them refreshable", async () => {
    const materialStore = new InMemoryLocalTransactionMaterialStore();
    const material = await recordTestTransactionMaterial({
      materialStore,
      reviewSessionId: "review_1",
      planId: "plan_1",
      account,
      now: new Date("2026-06-06T00:00:00.000Z"),
      computedAt: new Date("2026-06-06T00:00:01.000Z"),
      expiresAt: new Date("2026-06-06T00:30:00.000Z")
    });
    const producer = createReviewTimeSimulationProducer({
      client: withGrpcSimulation({
        core: {
          async simulateTransaction() {
            throw new Error("invalid simulateTransaction request shape");
          }
        }
      }),
      materialStore,
      network: "mainnet",
      chainIdentifier,
      expectedChainIdentifier: chainIdentifier
    });

    const outcome = await producer({
      transactionMaterial: material.handle,
      transactionMaterialDigest: material.digest,
      now: new Date("2026-06-06T00:00:02.000Z")
    });

    expect(outcome).toMatchObject({
      status: "blocked",
      blockedReason: "object_resolution_failed",
      checks: [{ id: "review_time_simulation_exception_blocked", status: "fail" }]
    });
  });

  it("rejects successful simulation responses that omit required included fields", async () => {
    const materialStore = new InMemoryLocalTransactionMaterialStore();
    const material = await recordTestTransactionMaterial({
      materialStore,
      reviewSessionId: "review_1",
      planId: "plan_1",
      account,
      now: new Date("2026-06-06T00:00:00.000Z"),
      computedAt: new Date("2026-06-06T00:00:01.000Z"),
      expiresAt: new Date("2026-06-06T00:30:00.000Z")
    });
    const baseClient = createSuccessfulReviewTimeSimulationClient(account);
    const producer = createReviewTimeSimulationProducer({
      client: withGrpcSimulation({
        core: {
          async simulateTransaction(options) {
            const result = await baseClient.core.simulateTransaction(options);
            if (result.$kind !== "Transaction") {
              return result;
            }
            return {
              ...result,
              Transaction: {
                ...result.Transaction,
                objectTypes: undefined as never
              }
            };
          }
        }
      }),
      materialStore,
      network: "mainnet",
      chainIdentifier,
      expectedChainIdentifier: chainIdentifier
    });

    const outcome = await producer({
      transactionMaterial: material.handle,
      transactionMaterialDigest: material.digest,
      now: new Date("2026-06-06T00:00:02.000Z")
    });

    expect(outcome).toMatchObject({
      status: "blocked",
      blockedReason: "object_resolution_failed",
      checks: [{ id: "review_time_simulation_result_invalid", status: "fail" }]
    });
  });

  it("rejects non-canonical signed balance delta amounts from simulation results", async () => {
    const materialStore = new InMemoryLocalTransactionMaterialStore();
    const material = await recordTestTransactionMaterial({
      materialStore,
      reviewSessionId: "review_1",
      planId: "plan_1",
      account,
      now: new Date("2026-06-06T00:00:00.000Z"),
      computedAt: new Date("2026-06-06T00:00:01.000Z"),
      expiresAt: new Date("2026-06-06T00:30:00.000Z")
    });
    const baseClient = createSuccessfulReviewTimeSimulationClient(account);
    const producer = createReviewTimeSimulationProducer({
      client: withGrpcSimulation({
        core: {
          async simulateTransaction(options) {
            const result = await baseClient.core.simulateTransaction(options);
            if (result.$kind !== "Transaction") {
              return result;
            }
            return {
              ...result,
              Transaction: {
                ...result.Transaction,
                balanceChanges: result.Transaction.balanceChanges.map((change) => ({
                  ...change,
                  amount: "-0"
                }))
              }
            };
          }
        }
      }),
      materialStore,
      network: "mainnet",
      chainIdentifier,
      expectedChainIdentifier: chainIdentifier
    });

    const outcome = await producer({
      transactionMaterial: material.handle,
      transactionMaterialDigest: material.digest,
      now: new Date("2026-06-06T00:00:02.000Z")
    });

    expect(outcome).toMatchObject({
      status: "blocked",
      blockedReason: "object_resolution_failed",
      checks: [{ id: "review_time_simulation_result_invalid", status: "fail" }]
    });
  });

  it("rejects simulation evidence whose digest does not match stored material", async () => {
    const materialStore = new InMemoryLocalTransactionMaterialStore();
    const material = await recordTestTransactionMaterial({
      materialStore,
      reviewSessionId: "review_1",
      planId: "plan_1",
      account,
      now: new Date("2026-06-06T00:00:00.000Z"),
      computedAt: new Date("2026-06-06T00:00:01.000Z"),
      expiresAt: new Date("2026-06-06T00:30:00.000Z")
    });
    const client = createSuccessfulReviewTimeSimulationClient(account);
    const producer = createReviewTimeSimulationProducer({
      client,
      materialStore,
      network: "mainnet",
      chainIdentifier,
      expectedChainIdentifier: chainIdentifier
    });
    const outcome = await producer({
      transactionMaterial: material.handle,
      transactionMaterialDigest: material.digest,
      now: new Date("2026-06-06T00:00:02.000Z")
    });
    if (outcome.status !== "completed") {
      throw new Error("simulation producer did not complete");
    }

    expect(() =>
      verifyReviewTimeSimulationEvidence({
        transactionBytes: materialStore.getTransactionMaterial(material.handle, new Date(material.handle.createdAt))!.transactionBytes,
        transactionMaterial: material.handle,
        transactionMaterialDigest: {
          ...material.digest,
          transactionDigest: "1".repeat(32)
        },
        evidence: outcome.evidence,
        now: new Date("2026-06-06T00:00:03.000Z")
      })
    ).toThrow("review-time simulation evidence must match material and digest identity");
  });

  it("rejects simulation evidence whose changed object count does not match object changes", async () => {
    const materialStore = new InMemoryLocalTransactionMaterialStore();
    const material = await recordTestTransactionMaterial({
      materialStore,
      reviewSessionId: "review_1",
      planId: "plan_1",
      account,
      now: new Date("2026-06-06T00:00:00.000Z"),
      computedAt: new Date("2026-06-06T00:00:01.000Z"),
      expiresAt: new Date("2026-06-06T00:30:00.000Z")
    });
    const producer = createReviewTimeSimulationProducer({
      client: createSuccessfulReviewTimeSimulationClient(account),
      materialStore,
      network: "mainnet",
      chainIdentifier,
      expectedChainIdentifier: chainIdentifier
    });
    const outcome = await producer({
      transactionMaterial: material.handle,
      transactionMaterialDigest: material.digest,
      now: new Date("2026-06-06T00:00:02.000Z")
    });
    if (outcome.status !== "completed") {
      throw new Error("simulation producer did not complete");
    }

    expect(() =>
      verifyReviewTimeSimulationEvidence({
        transactionBytes: materialStore.getTransactionMaterial(material.handle, new Date(material.handle.createdAt))!.transactionBytes,
        transactionMaterial: material.handle,
        transactionMaterialDigest: material.digest,
        evidence: {
          ...outcome.evidence,
          effects: {
            ...outcome.evidence.effects,
            changedObjectCount: outcome.evidence.objectChanges.length + 1
          }
        },
        now: new Date("2026-06-06T00:00:03.000Z")
      })
    ).toThrow("simulation changedObjectCount must match objectChanges length");
  });

  it("blocks material whose digest binding fails without classifying it as stale", async () => {
    const materialStore = new InMemoryLocalTransactionMaterialStore();
    const material = await recordTestTransactionMaterial({ materialStore, reviewSessionId: "review_1", planId: "plan_1", account,
      now: new Date("2026-06-06T00:00:00.000Z"), computedAt: new Date("2026-06-06T00:00:01.000Z"), expiresAt: new Date("2026-06-06T00:30:00.000Z") });
    const client = createSuccessfulReviewTimeSimulationClient(account);
    const producer = createReviewTimeSimulationProducer({ client, materialStore, network: "mainnet", chainIdentifier, expectedChainIdentifier: chainIdentifier });
    // A real digest of another transaction, not the stored bytes' digest.
    const other = new Transaction();
    other.setSender(account); other.setGasBudget(2000); other.setGasPrice(1);
    other.setGasPayment([{ objectId: `0x${"b".repeat(64)}`, version: "1", digest: "7".repeat(44) }]);
    const otherDigest = await Transaction.from(await other.build()).getDigest();
    expect(otherDigest).not.toBe(material.digest.transactionDigest);
    const outcome = await producer({ transactionMaterial: material.handle,
      transactionMaterialDigest: { ...material.digest, transactionDigest: otherDigest }, now: new Date("2026-06-06T00:00:02.000Z") });
    expect(outcome).toMatchObject({ status: "blocked", blockedReason: "object_resolution_failed",
      checks: [{ id: "review_time_simulation_material_unavailable", status: "fail",
        message: "transaction material digest does not match stored transaction bytes" }] });
    expect(client.calls).toHaveLength(0);
  });

  it("requires live stored material before simulation", async () => {
    const materialStore = new InMemoryLocalTransactionMaterialStore();
    const material = await recordTestTransactionMaterial({
      materialStore,
      reviewSessionId: "review_1",
      planId: "plan_1",
      account,
      now: new Date("2026-06-06T00:00:00.000Z"),
      computedAt: new Date("2026-06-06T00:00:01.000Z"),
      expiresAt: new Date("2026-06-06T00:00:05.000Z")
    });
    const client = createSuccessfulReviewTimeSimulationClient(account);
    const producer = createReviewTimeSimulationProducer({
      client,
      materialStore,
      network: "mainnet",
      chainIdentifier,
      expectedChainIdentifier: chainIdentifier
    });

    const outcome = await producer({
      transactionMaterial: material.handle,
      transactionMaterialDigest: material.digest,
      now: new Date("2026-06-06T00:00:05.000Z")
    });

    expect(outcome).toMatchObject({
      status: "refresh_required",
      refreshReason: "quote_stale",
      checks: [{ id: "review_time_simulation_material_unavailable", status: "fail" }]
    });
    expect(client.calls).toHaveLength(0);
  });
});

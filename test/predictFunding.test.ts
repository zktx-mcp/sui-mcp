import { seedReadAddressCleared } from "./fixtures/readAccount.js";
import { GrpcTypes } from "@mysten/sui/grpc";
import { createMainnetGrpcClient } from "../src/core/suiEndpoint.js";
import { InMemoryLocalTransactionMaterialStore } from "../src/core/session/transactionMaterialStore.js";
import { WalletUserRejectedError } from "../src/core/session/walletConnection.js";
import { addressFundingSource } from "../src/core/read/walletBalance.js";
import { Client, InMemoryTransport, type CallToolResult } from "@modelcontextprotocol/client";
import { McpServer } from "@modelcontextprotocol/server";
import { EXTENSION_ID, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import { registerActionTools } from "../src/mcp/tools/action/prepareSuiActionReview.js";
import { cardSnapshotSchema, CARD_METADATA_KEY } from "../src/mcp-ui/contracts.js";
import { settingsWorkflowFixture, confirmSettingsRecords } from "./fixtures/settingsWorkflow.js";
import { deferred, walletWorkflowFixture } from "./fixtures/walletWorkflow.js";
import { validateBackupBytes } from "../src/core/activity/localDataValidation.js";
import { expect, it, vi } from "vitest";
import { AccountWrapper, accountEvents, getAccountConfig } from "@mysten/deepbook-v3/account";
import { ObjectError } from "@mysten/sui/client";
import { normalizeSuiAddress, SUI_TYPE_ARG } from "@mysten/sui/utils";
import { predictAccountIdentity } from "../src/core/read/predictAccountIdentity.js";
import { predictUsdc } from "../src/core/read/predictFunds.js";
import { predictFundingComputer, predictFundingPlan, verifyFundingProjection } from "../src/adapters/deepbook/predictFundingReview.js";
import { verifySupportedHumanReadableReviewEvidence } from "../src/core/action/humanReadableReviewProjectionVerifier.js";
import { createTransactionObjectOwnershipProducer } from "../src/core/action/transactionObjectOwnershipProducer.js";
import { createReviewTimeSimulationProducer } from "../src/core/action/reviewTimeSimulationEvidence.js";
import { commitLocalTransactionMaterial } from "../src/core/session/transactionMaterialStore.js";

import { validateSupportedAdapterLifecycle } from "../src/adapters/adapterLifecycleValidators.js";
import { registerSessionStatusTools } from "../src/mcp/tools/session/statusTools.js";
import { reviewRenderer } from "../src/mcp-ui/view/review.js";
import { installCardDocument } from "./fixtures/cardDom.js";
import { bcs } from "@mysten/sui/bcs";
import { BUILD_CHAIN, buildFixtureCoin, createDeepbookBuildClient } from "./fixtures/deepbookBuildClient.js";
import { createSuccessfulReviewTimeSimulationClient } from "./fixtures/reviewTimeSimulation.js";

const cfg = getAccountConfig("mainnet");

it.each([
  ["create", "confirmed"], ["create_and_deposit", "confirmed"], ["deposit", "confirmed"], ["deposit", "missing event"],
  ["withdraw", "lost submit reply"], ["withdraw", "different recipient"], ["withdraw", "unresolved lookup"], ["deposit", "wrapper changed"], ["deposit", "wallet declined"]
] as const)("follows %s through the registered review, wallet and receipt (%s)", async (movement, scenario) => {
  const create = movement === "create" || movement === "create_and_deposit";
  let wrapperState: "absent" | "existing" | "unavailable" = create ? "absent" : "existing";
  const laterBalance = deferred<{ account: string; wrapperId: string; availableUsdcRaw: string; observedAt: string }>();
  let walletReturned = false;
  const f = await walletWorkflowFixture({
    checkPredictWrapper: async () => scenario === "wrapper changed" && walletReturned ? "absent" : wrapperState,
    ...(scenario === "lost submit reply" ? { readPostFundingBalance: () => laterBalance.promise } : {}), receiptDetails: true
  });
  const mcp = new McpServer({ name: "predict-fixture", version: "1" });
  const host = new Client({name: "predict-host",version:"1"}, { capabilities: { extensions: { [EXTENSION_ID]: { mimeTypes: [RESOURCE_MIME_TYPE] } } } });
  try {
    const account = f.account, identity = predictAccountIdentity(account);
    const shared = [cfg.accountRegistry, identity.wrapperId, normalizeSuiAddress("0xacc"), normalizeSuiAddress("0x6")];
    const bag = { id: normalizeSuiAddress("0x98"), size: 0n };
    const wrapper = AccountWrapper.serialize({ id: identity.wrapperId, account: { account_id: identity.accountId, owner: account, receive_address: identity.wrapperId,
      balances: bag, settlements: bag, referrer_account_id: null, referrer_receive_address: null } }).toBytes();
    const client = createDeepbookBuildClient({ expectedChainIdentifier: BUILD_CHAIN, sharedObjectIds: shared,
      ...(movement === "deposit" ? { coinBalances: { [predictUsdc]: "500000" }, addressBalances: { [predictUsdc]: "600000" } } : {}) });
    vi.spyOn(client.ledgerService, "getServiceInfo").mockReturnValue({ response: Promise.resolve({
      chainId: BUILD_CHAIN, timestamp: { seconds: 100n, nanos: 0 }, checkpointHeight: 5n }) } as never);
    vi.spyOn(client.core, "getObject").mockImplementation(async ({ objectId }) => {
      expect(objectId).toBe(identity.wrapperId);
      if (create) throw new ObjectError("NOT_FOUND", "Fixture account absent", { reason: "notFound", objectId });
      return { object: { objectId, type: cfg.accountPackageId + "::account::AccountWrapper", owner: { $kind: "Shared" }, content: wrapper } } as never;
    });
    vi.spyOn(client.core,"simulateTransaction").mockImplementation(async ({transaction}) => {
      if (transaction instanceof Uint8Array) throw Error("Expected a read transaction.");
      const fn = transaction.getData().commands.at(-1)?.MoveCall?.function;
      const values = fn === "balance" ? [bcs.u64().serialize(9000001n).toBytes()] :
        Array(fn === "expiry_market_id" ? 3 : 2).fill(Uint8Array.of(0));
      return { $kind: "Transaction", commandResults: values.map(bytes => ({ returnValues: [{ bcs: bytes }] })) } as never;
    });
    const inventory = vi.spyOn(client.core, "listBalances");
    const movementRaw = movement === "create" ? "0" : "1000001";
    const expected = movement === "withdraw" ? movementRaw : "-" + movementRaw;
    const change = { address: account, coinType: predictUsdc, amount: expected };
    const balances = [{ address: account, coinType: SUI_TYPE_ARG, amount: "-130" }, ...(movement === "create" ? [] : [change])];
    const materialStore = f.run(() => f.activity.createTransactionMaterialStore());
    const options = { materialStore, network: "mainnet" as const, chainIdentifier: BUILD_CHAIN, expectedChainIdentifier: BUILD_CHAIN };
    const ownership = createTransactionObjectOwnershipProducer({ ...options, fundingSource: addressFundingSource(client), objectSource: { async getObject({ objectId }) {
      const coin = objectId === buildFixtureCoin(predictUsdc).objectId ? predictUsdc : SUI_TYPE_ARG;
      return { object: { objectId, digest: "7".repeat(44), version: "1", owner: shared.includes(objectId) ? { $kind: "Shared", Shared: { initialSharedVersion: "1" } }
        : { $kind: "AddressOwner", AddressOwner: account }, type: shared.includes(objectId) ? "0x2::clock::Clock" : `0x2::coin::Coin<${coin}>` } };
    } } });
    const simulate = createReviewTimeSimulationProducer({ ...options, client: createSuccessfulReviewTimeSimulationClient(account, { balanceChanges: balances }) });
    f.computation.adapters = { ...f.computation.adapters, deepbook_predict_funding: predictFundingComputer({ clientForRead: () => client, materialStore, ownership, simulate }) };
    const { connection } = await f.approve();
    if (scenario === "lost submit reply") {
      await f.run(() => seedReadAddressCleared(f.activity));
      expect(f.run(() => f.workflow.reconcileConnectionContext().assetReadAccount)).toMatchObject({ reason: "read_address_cleared" });
    }
    registerActionTools(mcp, { sessions: f.sessions, activityStore: f.activity, workflow: f.workflow, logger: f.logger, cards: { store: f.cards } });
    registerSessionStatusTools(mcp, { sessions: f.sessions, workflow: f.workflow, activityStore: f.activity, logger: f.logger });
    const [transport, peer] = InMemoryTransport.createLinkedPair();
    await f.run(() => mcp.connect(peer)); await host.connect(transport);
    const packet = await f.run(() => host.callTool({ name:"action_start_review", arguments: { intent: movement === "create" ?
      { type:"predict_funding",movement } : { type:"predict_funding",movement, amountUsdc:"1.000001" } } })) as CallToolResult;
    expect(packet.isError,JSON.stringify(packet.content)).toBeFalsy();
    const data = packet.structuredContent as { data: { card: unknown; reviewSessionId: string } };
    const ref = packet._meta![CARD_METADATA_KEY] as {permission:string};
    const card = { snapshot:cardSnapshotSchema.parse(data.data.card), permission:ref.permission };
    const selection = { account, connectionId:connection.connectionId };
    expect(f.sign).not.toHaveBeenCalled();
    expect((await f.act(card, { action:"prepare_review",reviewRevision:0,...selection })).error).toBeUndefined();
    const id = data.data.reviewSessionId;
    const session = await vi.waitFor(async () => {
      const s = await f.run(() => f.sessions.getReviewSession(id,f.now));
      expect(s?.status,JSON.stringify(s?.reviewState)).toBe("ready_for_wallet_review");
      return s!;
    });
    const plan = session.plans[0]!, now = f.now();
    const artifacts = f.run(() => f.activity.createPrivateReviewArtifactStore().get(id))!;
    const material = await f.run(() => commitLocalTransactionMaterial(materialStore,artifacts.transactionMaterial!,now));
    expect(inventory).not.toHaveBeenCalled();
    const terms = { ...identity, movement, coinType: predictUsdc, amountRaw: movementRaw };
    expect(artifacts.humanReadableReview?.review).toMatchObject({ funding: terms,
      exposure: { walletUsdc: null, walletGasSui: null, wrapperStatus: create ? "absent" : "existing", availableUsdc: create ? null : { display: "9.000001" } } });
    const evidence = { ...material, verifyFunding: verifyFundingProjection, planData: plan.adapterData, transactionObjectOwnership: artifacts.transactionObjectOwnership,
      evidence: artifacts.humanReadableReview!, now };
    expect(verifySupportedHumanReadableReviewEvidence(evidence).transactionDigest).toBe(session.reviewState!.transactionReviewData?.reviewedTransactionDigest);
    expect(() => verifySupportedHumanReadableReviewEvidence({ ...evidence, planData: { ...plan.adapterData, amountRaw: "2" } })).toThrow();
    const created = accountEvents.AccountCreated.serialize({ owner: account, wrapper_id: identity.wrapperId, account_id: identity.accountId, self_owned: false, referrer_account_id: null }).toBytes();
    const kind = movement === "withdraw" ? "Withdrawn" : "Deposited";
    const amount = accountEvents[kind].serialize({ account_id: identity.accountId, coin_type: predictUsdc.slice(2), amount: BigInt(movementRaw), new_balance: 20n }).toBytes();
    const events = [...(create ? [{ name: "AccountCreated", bcs: created }] : []), ...(movement === "create" ? [] : [{ name: kind, bcs: amount }])]
      .map(e => ({ bcs: e.bcs, eventType: cfg.accountPackageId + "::account_events::" + e.name, packageId: cfg.accountPackageId, module: "account_events", sender: account, json: null }));
    const ready = await f.read(card);
    if (scenario === "lost submit reply") {
      installCardDocument();
      const preview = reviewRenderer.controls(ready.snapshot, () => {}, undefined);
      expect(preview.node.textContent).toContain("Available Predict USDC9.000001");
      expect(preview.node.textContent).toContain("Unexpired session grantsUnavailable");
      preview.dispose?.();
      const status = await f.run(() => host.callTool({ name: "session_get_review_status", arguments: { reviewSessionId: id } }));
      const fields = (status.structuredContent as { data: { userAnswerUse: { answerFields: string[] } } }).data.userAnswerUse.answerFields;
      expect(fields).toContain("reviewState.humanReadableReview.exposure");
      expect(fields).toContain("reviewState.humanReadableReview.funding");
      expect(fields).not.toContain("reviewState.humanReadableReview.assetFlow");
    }
    const approval = { action:"request_signature",reviewRevision:session.reviewRevision,...selection };
    wrapperState = "unavailable";
    expect((await f.act(ready,approval)).error).toBeDefined();
    expect(f.sign).not.toHaveBeenCalled();
    wrapperState = create ? "absent" : "existing";
    const source = createSuccessfulReviewTimeSimulationClient(account, { balanceChanges: balances });
    const response = await source.core.simulateTransaction({ transaction: material.transactionBytes, checksEnabled: true,
      include: { transaction: true, effects: true, balanceChanges: true, objectTypes: true } });
    if (response.$kind !== "Transaction") throw Error("Expected fixture transaction.");
    f.chainRead.mockResolvedValue({ ...response, Transaction: Object.assign({}, response.Transaction, {
      events: scenario === "missing event" ? [] : events,
      balanceChanges: scenario === "different recipient" ? balances.map(b => ({ ...b, address: identity.wrapperId })) : balances
    }) });
    if (scenario === "unresolved lookup") f.chainRead.mockRejectedValueOnce(Object.assign(new Error("Lookup denied"), { code: "PERMISSION_DENIED" }));
    if (scenario === "lost submit reply" || scenario === "unresolved lookup") f.submit.mockRejectedValueOnce(new Error("Synthetic response lost after submission."));
    if (scenario === "wallet declined") f.sign.mockRejectedValueOnce(new WalletUserRejectedError());
    if (scenario === "wrapper changed") {
      const sign = f.sign.getMockImplementation()!;
      f.sign.mockImplementationOnce(async input => { const reply = await sign(input); walletReturned = true; return reply; });
    }
    expect((await f.act(ready, approval)).error).toBeUndefined();
    const readRequest = () => f.run(() => f.records.currentRequest(id))!;
    if (scenario === "unresolved lookup") {
      await vi.waitFor(() => expect(readRequest()).toMatchObject({ requestStatus: "outcome_unknown", lastObservation: { kind: "access_denied" } }));
      expect(readRequest().execution).toBeUndefined();
      await f.run(() => f.workflow.readReview(id, { kind: "explicit_result" }));
    }
    await vi.waitFor(() => expect(readRequest()).toMatchObject({
      requestStatus: scenario === "wrapper changed" || scenario === "wallet declined" ? "request_failed" : "completed",
      transactionDigest: material.transactionMaterialDigest.transactionDigest,
      ...(scenario === "wallet declined" ? {} : { signatureVerifiedAt: expect.any(String) })
    }));
    await f.act(ready, approval);
    expect(f.sign).toHaveBeenCalledTimes(1);
    if (scenario === "wrapper changed" || scenario === "wallet declined") {
      if (scenario === "wallet declined") expect(readRequest().signatureVerifiedAt).toBeUndefined();
      expect(readRequest().submissionAdmittedAt).toBeUndefined();
      expect(f.submit).not.toHaveBeenCalled();
      expect(f.chainRead).not.toHaveBeenCalled();
      return;
    }
    const request = readRequest();
    expect(f.submit).toHaveBeenCalledTimes(1);
    expect(f.chainRead).toHaveBeenCalledTimes(scenario === "unresolved lookup" ? 2 : 1);
    const status = scenario === "missing event" || scenario === "different recipient" ? "unconfirmed" : "verified";
    expect(request).toMatchObject({ submissionAdmittedAt: expect.any(String), execution: { status: "success", origin: "verified_here",
      chainReceipt: { effectsStatus: { success: true }, funding: { terms, status } } } });
    if (scenario === "lost submit reply") {
      // The export and completed request are available while the later balance is still outstanding.
      expect(f.run(() => f.localData.exportLocalDataSync()).data.reviewExecutions[0]?.tx_digest).toBe(request.transactionDigest);
      expect(request.execution?.chainReceipt.postFundingBalance).toBeUndefined();
      laterBalance.resolve({ account, wrapperId: identity.wrapperId, availableUsdcRaw: "4000000", observedAt: new Date(now.getTime()+5000).toISOString() });
      await vi.waitFor(() => expect(readRequest().execution?.chainReceipt.postFundingBalance?.availableUsdcRaw).toBe("4000000"));
    }
    const completed = scenario === "lost submit reply" || scenario === "unresolved lookup"
      ? await f.run(() => f.cards.create("review", { mode: "manage", reviewSessionId: id, attemptId: request.attemptId }))
      : await f.read(ready);
    installCardDocument();
    const rendered = reviewRenderer.result(completed.snapshot, undefined, () => {});
    const detail = rendered.node.querySelector("details")!;
    detail.open = true;
    detail.dispatchEvent(new Event("toggle"));
    expect(rendered.node.textContent).toContain("Predict funding details" + (status === "verified" ? "Verified on Sui" : "Unconfirmed"));
    if (scenario === "lost submit reply") {
      expect(rendered.node.textContent).toContain("Available Predict USDC4");
      const archive = f.run(() => f.localData.exportLocalDataSync());
      const saved = validateBackupBytes(Buffer.from(JSON.stringify(archive)), validateSupportedAdapterLifecycle);
      const restored = await settingsWorkflowFixture();
      try {
        await confirmSettingsRecords(restored, archive);
        const execution = restored.wallet.run(() => restored.wallet.records.currentRequest(id))?.execution;
        expect(execution).toMatchObject({ origin: "imported", chainReceipt: readRequest().execution!.chainReceipt });
        expect(restored.wallet.run(() => restored.localData.exportLocalDataSync()).data.reviewExecutions).toEqual(saved.data.reviewExecutions);
        expect(restored.wallet.run(() => restored.wallet.records.reviewedFunding(request.transactionDigest, account))).toBeUndefined();
      } finally { await restored.close(); }
    }
    rendered.dispose?.();
  } finally { vi.unstubAllGlobals(); await host.close(); await mcp.close(); f.close(); }

});

it.each(["unavailable", "node rejection", "unclassified", "deadline"] as const)("classifies a %s funding build at the SDK simulation boundary", async cause => {
  const account = normalizeSuiAddress("0xa"), now = new Date();
  const external = createMainnetGrpcClient("https://unused.invalid", async () => new Response("", { status: 503 }));
  const transport = await external.transactionExecutionService.simulateTransaction({}).then(() => undefined, e => e as Error);
  const client = createDeepbookBuildClient({ expectedChainIdentifier: BUILD_CHAIN, sharedObjectIds: [cfg.accountRegistry],
    ...(cause === "node rejection" ? { buildFailure: GrpcTypes.ExecutionError.create({ kind: GrpcTypes.ExecutionError_ExecutionErrorKind.MOVE_ABORT, command: 0n }) } :
      { buildError: cause === "unavailable" ? transport : new Error("UNAVAILABLE") }) });
  vi.spyOn(client.ledgerService, "getServiceInfo").mockReturnValue({ response: Promise.resolve({
    chainId: BUILD_CHAIN, timestamp: { seconds: 100n, nanos: 0 }, checkpointHeight: 5n }) } as never);
  vi.spyOn(client.core, "getObject").mockImplementation(async ({ objectId }) => {
    throw new ObjectError("NOT_FOUND", "Missing fixture wrapper", { reason: "notFound", objectId });
  });
  vi.spyOn(client.core, "simulateTransaction").mockResolvedValue({ $kind: "Transaction", commandResults: [0,0].map(() =>
    ({ returnValues: [{ bcs: Uint8Array.of(0) }] })) } as never);
  const unused = async (): Promise<never> => { throw Error("Unexpected subsequent review stage"); };
  const waiting = deferred<void>();
  const compute = predictFundingComputer({ clientForRead: signal => {
    if (cause === "deadline") vi.mocked(client.transactionExecutionService.simulateTransaction).mockImplementation(() => {
      waiting.resolve();
      return new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true })) as never;
    });
    return client;
  }, materialStore: new InMemoryLocalTransactionMaterialStore(),
    ownership: unused, simulate: unused });
  const plan = predictFundingPlan({ type: "predict_funding", movement: "create" }, now);
  const input = { reviewSessionId: "fixture", preparationId: "fixture", plan, account, now };
  if (cause === "deadline") {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const pending = compute(input);
      await waiting.promise;
      await vi.advanceTimersByTimeAsync(8000);
      expect((await pending).result).toMatchObject({ status: "refresh_required", refreshReason: "review_update_failed" });
    } finally { vi.useRealTimers(); }
    return;
  }
  const { result } = await compute(input);
  expect(client.transactionExecutionService.simulateTransaction).toHaveBeenCalledOnce();
  expect(result).toMatchObject(cause === "unavailable" ? { status: "refresh_required", refreshReason: "simulation_transient_failure" } :
    { status: "blocked", blockedReason: "object_resolution_failed" });
  expect(result.checks[0]?.message).toContain(cause === "node rejection" ? "rejected during build-time simulation" :
    cause === "unavailable" ? "code UNAVAILABLE" : "could not be built and verified");
});

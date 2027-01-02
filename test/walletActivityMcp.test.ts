import { confirmLocalRecords } from "./fixtures/settingsWorkflow.js";
import { seedReadAddressCleared } from "./fixtures/readAccount.js";
import { suiGrants } from "./fixtures/walletGrants.js";
import { FixtureWalletRuntime } from "./fixtures/walletRuntime.js";
import Database from "better-sqlite3";
import { join } from "node:path";
import { WalletWorkflow } from "../src/core/session/walletWorkflow.js";
import { SIGN_DISPATCH_DECISION_GRACE_MS } from "../src/core/session/transactionRequest.js";
import { WalletUserRejectedError } from "../src/core/session/walletConnection.js";
import { CardStore } from "../src/core/session/cardSessionStore.js";
import { receiptForCard } from "../src/mcp-ui/view/receiptData.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/client";
import { McpServer } from "@modelcontextprotocol/server";
import { InMemoryTransport } from "@modelcontextprotocol/client";
import { EXTENSION_ID, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import { registerCardTools } from "../src/mcp-ui/tools.js";
import { registerSessionTools } from "../src/mcp/tools/session/index.js";
import { registerActionTools } from "../src/mcp/tools/action/prepareSuiActionReview.js";
import { registerReviewActivityListTool, registerReviewActivitySummaryTools } from "../src/mcp/tools/read/reviewActivityTools.js";
import type { McpServerDeps } from "../src/mcp/server.js";
import { TOOL_NAMES } from "../src/mcp/toolNames.js";
import { CARD_TOOLS, CARD_METADATA_KEY, CARD_DISPLAY_METADATA_KEY, cardReceiptDisplaySchema, WALLET_DISPLAY_METADATA_KEY, CARD_RESOURCE_PREFIX, cardReferenceSchema, cardSnapshotSchema } from "../src/mcp-ui/contracts.js";
import { walletWorkflowFixture, deferred } from "./fixtures/walletWorkflow.js";
import { findForbiddenMcpFields } from "../src/core/action/forbiddenFields.js";
import { DEFAULT_SUI_GRPC_URL, DEFAULT_SUI_GRAPHQL_URL } from "../src/runtime/config.js";
import { Transaction } from "@mysten/sui/transactions";
import { BUILD_CHAIN, validityExpiration } from "./fixtures/deepbookBuildClient.js";
import { onDemandOutputValidation } from "./helpers/outputValidation.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });
async function harness(ui = true, receiptDetails = false, accountReader?: NonNullable<Parameters<typeof walletWorkflowFixture>[0]>["accountReader"],
  source: Pick<NonNullable<Parameters<typeof walletWorkflowFixture>[0]>, "addressBalance" | "nodeExpiration"> = {}) {
  const f = await walletWorkflowFixture({ ...source, receiptDetails, ...(accountReader ? { accountReader } : {}) }), server = new McpServer({ name: "wallet-flow-fixture", version: "1" });
  // These registrations consume only the real stores/workflow below; no read
  // service or unrelated protocol dependency is replaced as part of the check.
  const deps = { sessions: f.sessions, activityStore: f.activity, cards: { store: f.cards }, workflow: f.workflow, logger: f.logger } as unknown as McpServerDeps;
  registerCardTools(server, deps); registerSessionTools(server, deps); registerActionTools(server, deps);
  registerReviewActivityListTool(server, deps); registerReviewActivitySummaryTools(server, deps);
  const client = new Client({ name: "wallet-flow-client", version: "1" }, { jsonSchemaValidator: onDemandOutputValidation(), capabilities: ui ? { extensions: { [EXTENSION_ID]: { mimeTypes: [RESOURCE_MIME_TYPE] } } } : {} });
  const [a, b] = InMemoryTransport.createLinkedPair(); await server.connect(b); await client.connect(a);
  cleanups.push(async () => { await client.close(); await server.close(); f.close(); });
  const call = (name: string, input: Record<string, unknown> = {}) => f.run(() => client.callTool({ name, arguments: input }));
  return { f, client, call, deps };
}
function data(result: Awaited<ReturnType<Client["callTool"]>>): Record<string, any> {
  expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
  const payload = result.structuredContent as { ok: boolean; data: Record<string, any> }; expect(payload.ok).toBe(true); return payload.data;
}

it("reports a declined attempt without a session as absent and keeps unrecorded sessions unconfirmed", async () => {
  const { f, call } = await harness();
  const card = await f.createConnection();
  await f.act(card, { action: "connect" });
  await vi.waitFor(() => expect(f.connect).toHaveBeenCalledOnce());
  f.approval.reject(new WalletUserRejectedError());
  await vi.waitFor(() => expect(f.run(() => f.records.currentConnection())).toMatchObject({
    sdkPending: false, connection: { status: "rejected" } }));
  const saved = f.run(() => f.records.currentConnection())!;
  expect(saved.topic).toBeUndefined();
  for (let i = 0; i < 2; i++) expect(data(await call(TOOL_NAMES.sessionGetInteractionStatus))).toMatchObject({
    connection: { connectionId: saved.connection.connectionId, status: "rejected", sessionPresence: "absent" }, canDisconnect: false });
  f.notify({ topic: "unexpected-session", grants: suiGrants([f.account]), expiresAt: saved.connection.expiresAt });
  expect(data(await call(TOOL_NAMES.sessionGetInteractionStatus))).toMatchObject({
    connection: { sessionPresence: "unconfirmed" }, connectionReconciliationRequired: true, canDisconnect: false });
  const fresh = await f.run(() => f.cards.create("connect", {}));
  expect((fresh.snapshot.data as { allowedActions: string[] }).allowedActions).not.toContain("connect");
  f.removeSession("unexpected-session");
  expect(data(await call(TOOL_NAMES.sessionGetInteractionStatus))).toMatchObject({ connection: { sessionPresence: "absent" } });
  f.runtime.block("wallet_state_unavailable");
  expect(data(await call(TOOL_NAMES.sessionGetInteractionStatus))).toMatchObject({
    walletAvailability: { status: "unavailable" }, connection: { sessionPresence: "unconfirmed" } });
  expect(f.run(() => f.records.currentConnection()?.connection)).toEqual(saved.connection);
  expect(f.connect).toHaveBeenCalledOnce(); expect(f.transport.disconnect).not.toHaveBeenCalled();
  expect(f.sign).not.toHaveBeenCalled(); expect(f.submit).not.toHaveBeenCalled();
});

it("rejects a missing current account before creation and maps a subsequent admitted-target store failure", async () => {
  const { f, call } = await harness();
  const input = { intent: { type: "swap", protocol: "deep", from: { symbol: "SUI", amount: "1" }, to: { symbol: "USDC" }, maxSlippageBps: 50 } };
  const absent = await call(TOOL_NAMES.actionStartReview, input);
  expect(absent.structuredContent).toBeUndefined();
  expect(JSON.parse((absent.content as { text: string }[])[0]!.text)).toMatchObject({ ok: false,
    error: { kind: "active_account_not_set", details: { reason: "connection_required" } } });
  expect(f.run(() => f.sessions.reviewSessionIds())).toEqual([]);
  await f.approve();
  vi.spyOn(f.sessions, "createReviewSession").mockRejectedValueOnce(new Error("Synthetic session storage failure"));
  const failed = await call(TOOL_NAMES.actionStartReview, input);
  expect(JSON.parse((failed.content as { text: string }[])[0]!.text)).toMatchObject({ ok: false,
    error: { kind: "internal_error", details: { message: "Session store call failed" } } });
  expect(f.run(() => f.sessions.reviewSessionIds())).toEqual([]);
  expect(f.sign).not.toHaveBeenCalled(); expect(f.submit).not.toHaveBeenCalled();
});

it("rejects retired account selectors without creating a review or changing the current connection", async () => {
  const { f, call } = await harness(); await f.approve();
  const before = f.run(() => f.records.currentConnection());
  const intent = { type: "swap", protocol: "deep", from: { symbol: "SUI", amount: "1" }, to: { symbol: "USDC" }, maxSlippageBps: 50 };
  for (const selector of [{ account: f.account }, { connectionId: before!.connection.connectionId }]) {
    expect((await call(TOOL_NAMES.actionStartReview, { intent, ...selector })).isError).toBe(true);
  }
  expect(f.run(() => f.records.currentConnection())).toEqual(before);
  expect(f.run(() => f.sessions.reviewSessionIds())).toEqual([]);
  expect(f.sign).not.toHaveBeenCalled(); expect(f.submit).not.toHaveBeenCalled();
});

it("publishes one fixed connection consistently through MCP schemas, resources and waits", async () => {
  const { f, client, call } = await harness(), { connection } = await f.approve();
  const created = await call(TOOL_NAMES.sessionOpenWalletDisconnectionCard, {}), card = data(created);
  const expected = { connection: { connectionId: connection.connectionId, chainResults: [{ chainId: "sui:mainnet", status: "bound", address: f.account }] } };
  for (const response of [created, await call(TOOL_NAMES.sessionGetWalletConnectionCard, { cardId: card.cardId }),
    await call(TOOL_NAMES.sessionWaitWalletConnectionCard, { cardId: card.cardId })]) {
    const payload = data(response), snapshot = payload.card ?? payload;
    expect(snapshot.data).toMatchObject(expected); expect(snapshot.data.allowedActions).toEqual(["cancel", "disconnect"]);
    expect(snapshot.data.allowedActions).not.toContain("connect");
    expect(snapshot.data).not.toHaveProperty("connections"); expect(snapshot.data).not.toHaveProperty("contexts");
    expect(JSON.parse((response.content as { text: string }[])[0]!.text)).toEqual(response.structuredContent);
    expect(findForbiddenMcpFields(response.structuredContent)).toEqual([]);
  }
  const saved = await f.run(() => client.readResource({ uri: CARD_RESOURCE_PREFIX + card.cardId }));
  expect(JSON.parse((saved.contents[0] as { text: string }).text).data).toMatchObject(expected);
  const overview = data(await call(TOOL_NAMES.sessionGetInteractionStatus)); expect(overview).toMatchObject({ ...expected, canDisconnect: true, assetReadAccount: { status: "available", account: f.account } });
  expect(overview.userAnswerUse.answerFields).toContain("connection");
  const tools = await client.listTools();
  const schema = JSON.stringify(tools.tools.find((tool) => tool.name === TOOL_NAMES.sessionGetInteractionStatus)?.outputSchema);
  expect(schema).toContain('"connection"'); expect(schema).not.toContain('"contexts"');
  expect(f.connect).toHaveBeenCalledOnce(); expect(f.transport.disconnect).not.toHaveBeenCalled(); expect(f.sign).not.toHaveBeenCalled();
});

it("preserves read-address suppression in MCP views without changing the fixed wallet account", async () => {
  const { f, client, call } = await harness(); const { connection } = await f.approve();
  f.run(() => seedReadAddressCleared(f.activity));
  const created = await call(TOOL_NAMES.sessionOpenWalletConnectionCard, {}), card = data(created);
  for (const response of [created, await call(TOOL_NAMES.sessionGetWalletConnectionCard, { cardId: card.cardId }),
    await call(TOOL_NAMES.sessionWaitWalletConnectionCard, { cardId: card.cardId })]) {
    const value = data(response), snapshot = value.card ?? value;
    expect(snapshot).toMatchObject({ state: "closed", data: { allowedActions: [], observe: false } });
    expect(snapshot.data).not.toHaveProperty("connection");
    expect(JSON.stringify(snapshot.data)).not.toContain(f.account);
    expect(findForbiddenMcpFields(response.structuredContent)).toEqual([]);
  }
  const saved = await f.run(() => client.readResource({ uri: CARD_RESOURCE_PREFIX + card.cardId }));
  expect(JSON.parse((saved.contents[0] as { text: string }).text)).toEqual(card);
  expect(data(await call(TOOL_NAMES.sessionGetInteractionStatus))).toMatchObject({ connection: { connectionId: connection.connectionId },
    assetReadAccount: { status: "address_required", reason: "read_address_cleared" } });
  expect(f.run(() => f.workflow.resolveReviewTarget())).toMatchObject({ status: "available", account: f.account });
  expect(f.sign).not.toHaveBeenCalled(); expect(f.submit).not.toHaveBeenCalled();
});

describe("wallet cards, ordinary MCP and stored review activity", () => {
  it("keeps ordinary preparation reads available with an initialization reason when the workflow is absent", async () => {
    const { f, call, deps } = await harness();
    const { session } = await f.run(() => f.sessions.createReviewSession([f.plan]));
    f.workflow.stop(); delete deps.workflow;
    for (const name of [TOOL_NAMES.sessionGetReviewStatus, TOOL_NAMES.sessionGetExecutionResult, TOOL_NAMES.sessionWaitExecutionResult]) {
      const result = data(await call(name, { reviewSessionId: session.id }));
      expect(result).toMatchObject({ reviewSessionId: session.id, status: "proposed", plans: [f.plan],
        walletAvailability: { status: "unavailable", reason: "initialization_failed" } });
    }
    expect(data(await call(TOOL_NAMES.sessionGetInteractionStatus))).toMatchObject({
      walletAvailability: { status: "unavailable", reason: "initialization_failed" }
    });
    expect(f.connect).not.toHaveBeenCalled(); expect(f.sign).not.toHaveBeenCalled(); expect(f.submit).not.toHaveBeenCalled();
  });

  it("rejects a removed protocol before creating a review or requesting a signature", async () => {
    const { f, call } = await harness();
    await f.approve();
    const before = f.run(() => f.sessions.reviewSessionIds());
    const result = await call(TOOL_NAMES.actionStartReview, { intent: {
      type: "swap", protocol: "flowx", from: { symbol: "SUI", amount: "1" },
      to: { symbol: "USDC" }, maxSlippageBps: 50
    } });
    expect(result.isError).toBe(true);
    expect(JSON.parse((result.content as Array<{ text: string }>)[0]!.text)).toMatchObject({
      ok: false, error: { kind: "input_invalid", details: {
        reason: "unknown_protocol", protocol: "flowx", availableProtocols: ["deep"]
      } }
    });
    expect(f.run(() => f.sessions.reviewSessionIds())).toEqual(before);
    expect(f.sign).not.toHaveBeenCalled();
    expect(f.submit).not.toHaveBeenCalled();
  });

  it("reports the same pending disconnect through card, get, wait and interaction tools", async () => {
    const { f, call } = await harness(), { connection } = await f.approve();
    const pending = deferred<void>(); vi.mocked(f.transport.disconnect).mockImplementationOnce(() => pending.promise);
    const created = await call(TOOL_NAMES.sessionOpenWalletDisconnectionCard), snapshot = cardSnapshotSchema.parse(data(created));
    const ref = cardReferenceSchema.parse(created._meta?.[CARD_METADATA_KEY]);
    const admitted = data(await call(CARD_TOOLS.act, { ...ref, revision: snapshot.revision, input: f.connectionInput({ snapshot: cardSnapshotSchema.parse(data(created)) }, { action: "disconnect", connectionId: connection.connectionId }) }));
    expect(admitted).toMatchObject({ state: "running", data: { observe: true, connection: { status: "connected" }, operation: { action: "disconnect", status: "running", settlementPending: true } } });
    expect(admitted.data.operation.action).toBe("disconnect");
    for (const snapshot of [admitted, data(await call(TOOL_NAMES.sessionGetWalletConnectionCard, { cardId: ref.cardId })).card,
      data(await call(TOOL_NAMES.sessionWaitWalletConnectionCard, { cardId: ref.cardId, timeoutMs: 1 })).card]) {
      expect(snapshot.data).not.toHaveProperty("walletRecoveryGuidance");
    }
    const overview = data(await call(TOOL_NAMES.sessionGetInteractionStatus));
    expect(overview).not.toHaveProperty("walletRecoveryGuidance");
    expect(overview.userAnswerUse.followUp.tool).toBe(TOOL_NAMES.sessionGetReviewStatus);

    expect(data(await call(TOOL_NAMES.sessionGetWalletConnectionCard, { cardId: ref.cardId })).card.data.observe).toBe(true);
    expect(data(await call(TOOL_NAMES.sessionWaitWalletConnectionCard, { cardId: ref.cardId, timeoutMs: 1 })).waitOutcome).toBe("timed_out");
    expect(data(await call(TOOL_NAMES.sessionGetInteractionStatus)).pendingWalletConnections.items)
      .toContainEqual(expect.objectContaining({ cardId: ref.cardId, connectionId: connection.connectionId, status: "disconnect_pending" }));
    pending.resolve();
    await vi.waitFor(() => expect(f.run(() => f.records.connection(connection.connectionId)?.sdkPending)).toBe(false));
    const final = data(await call(TOOL_NAMES.sessionGetWalletConnectionCard, { cardId: ref.cardId }));
    expect(final).toMatchObject({ card: { state: "closed", data: { observe: false } }, operation: { status: "completed", settlementPending: false } });
    expect(findForbiddenMcpFields(final)).toEqual([]); expect(f.transport.disconnect).toHaveBeenCalledOnce();
  });
  it("keeps UI permission and the same pairing out of ordinary get/wait/saved results", async () => {
    const { f, client, call } = await harness();
    const created = await call(TOOL_NAMES.sessionOpenWalletConnectionCard, {}), ready = cardSnapshotSchema.parse(data(created));
    const ref = cardReferenceSchema.parse(created._meta?.[CARD_METADATA_KEY]);
    expect(f.connect).not.toHaveBeenCalled();
    expect((ready.data as { boundary: string }).boundary).toContain("not a transaction approval");
    expect((ready.data as { boundary: string }).boundary).toContain("not a transaction approval or proof of address ownership");
    const action = await call(CARD_TOOLS.act, { ...ref, revision: ready.revision, input: f.connectionInput({ snapshot: ready }, { action: "connect" }) }); data(action);
    const read = await call(CARD_TOOLS.read, ref); const privateDisplay = read._meta?.[WALLET_DISPLAY_METADATA_KEY];
    expect(privateDisplay).toMatchObject({ cardId: ref.cardId, pairingUri: expect.stringContaining("symKey=") });
    expect((await call(CARD_TOOLS.read, ref))._meta?.[WALLET_DISPLAY_METADATA_KEY]).toEqual(privateDisplay);
    const get = await call(TOOL_NAMES.sessionGetWalletConnectionCard, { cardId: ref.cardId });
    const wait = await call(TOOL_NAMES.sessionWaitWalletConnectionCard, { cardId: ref.cardId, timeoutMs: 1 });
    const saved = await f.run(() => client.readResource({ uri: CARD_RESOURCE_PREFIX + ref.cardId }));
    const publicText = JSON.stringify({ get, wait, saved, content: read.content, structuredContent: read.structuredContent });
    for (const forbidden of [ref.permission, "symKey", "wc:fixture"]) expect(publicText).not.toContain(forbidden);
    expect(f.connect).toHaveBeenCalledOnce();
    const wrong = await call(CARD_TOOLS.read, { ...ref, permission: "wrong" });
    expect(wrong.isError).toBe(true); expect(wrong._meta).toBeUndefined();
  });

  it("refuses workflow creation for clients without a card surface without creating an operation", async () => {
    const { f, call } = await harness(false);
    expect((await call(TOOL_NAMES.sessionOpenWalletConnectionCard)).isError).toBe(true);
    expect(f.run(() => f.records.connections())).toEqual([]); expect(f.connect).not.toHaveBeenCalled();
  });

  it("counts six independent reviews by request and chain outcome, and preserves public history through backup", async () => {
    const { f, call } = await harness(); const { connection } = await f.approve();
    const ids: string[] = [];
    for (const outcome of ["request_failed", "stopped", "outcome_unknown", "success", "failure", "unsubmitted"] as const) {
      f.advance(1000); const ready = await f.prepare(connection.connectionId); ids.push(ready.session.id);
      if (outcome === "unsubmitted") continue;
      const originalSign = f.sign.getMockImplementation()!, originalChain = f.chainRead.getMockImplementation()!;
      const held = deferred<{ transactionBytes: string; signature: string }>();
      if (outcome === "request_failed") f.sign.mockRejectedValueOnce(new Error("User rejected"));
      if (outcome === "stopped") f.sign.mockImplementationOnce(() => held.promise);
      if (outcome === "outcome_unknown") f.chainRead.mockRejectedValue(Object.assign(new Error("No receipt yet"), { name: "TimeoutError" }));
      f.setChainOutcome(outcome === "failure" ? "failure" : "success");
      await f.act(ready.card, { action: "request_signature", connectionId: connection.connectionId, account: f.account, reviewRevision: ready.session.reviewRevision });
      if (outcome === "stopped") { await f.act(await f.read(ready.card), { action: "stop_waiting" }); held.reject(new Error("Dismissed after stop")); }
      if (outcome === "outcome_unknown") {
        await vi.waitFor(() => expect(f.run(() => f.records.currentRequest(ready.session.id)?.requestStatus)).toBe("awaiting_chain_result"));
        f.advance(10 * 60 * 1000); await f.read(ready.card);
      }
      const status = outcome === "success" || outcome === "failure" ? "completed" : outcome;
      await vi.waitFor(() => {
        const request = f.run(() => f.records.currentRequest(ready.session.id))!;
        expect(request.requestStatus).toBe(status);
        expect(f.run(() => f.records.authority(request.attemptId)?.sdk_pending)).toBe(0);
        expect(f.run(() => f.records.authority(request.attemptId)?.lookup_pending)).toBe(0);
      });
      f.sign.mockImplementation(originalSign); f.chainRead.mockImplementation(originalChain);
    }
    const summary = data(await call(TOOL_NAMES.readSummarizeReviewFunnel, { account: f.account }));
    expect(summary.summary).toMatchObject({ total: 6, withoutRequest: 1, withoutExecutionResult: 4,
      requestStatusCounts: [
        { requestStatus: "awaiting_signature", count: 0 }, { requestStatus: "submitting", count: 0 }, { requestStatus: "awaiting_chain_result", count: 0 },
        { requestStatus: "stopped", count: 1 }, { requestStatus: "request_failed", count: 1 }, { requestStatus: "outcome_unknown", count: 1 }, { requestStatus: "completed", count: 2 } ],
      executionStatusCounts: { success: 1, failure: 1 }, opened: 6, walletConnected: 6, stateComputed: 6, everAwaitedChainResult: 3 });
    expect(summary.summary.avgCreatedToSignatureVerifiedSeconds).toBe(0);
    expect(summary.summary.avgOpenedToSignatureVerifiedSeconds).toBe(0);
    const filtered = data(await call(TOOL_NAMES.readListReviewActivity, { account: f.account, requestStatus: "completed", executionStatus: "failure", limit: 1 }));
    expect(filtered.activities).toHaveLength(1); expect(filtered.activities[0].reviewSessionId).toBe(ids[4]);
    const limited = data(await call(TOOL_NAMES.readListReviewActivity, { account: f.account, limit: 2 }));
    expect(limited.dataScope.recordCount).toBe(6); expect(limited.truncated.activities).toBe(true);
    const rejected = data(await call(TOOL_NAMES.readGetReviewSessionDetail, { reviewSessionId: ids[0]! }));
    expect(rejected.request.requestStatus).toBe("request_failed"); expect(rejected.request.execution).toBeUndefined();
    expect(rejected.userAnswerUse.answerFields).not.toContain("request.execution");
    const failed = data(await call(TOOL_NAMES.sessionGetExecutionResult, { reviewSessionId: ids[4]! }));
    expect(failed.requestStatus).toBe("completed"); expect(failed.executionResult.status).toBe("failure");
    expect(findForbiddenMcpFields(failed)).toEqual([]);
    const options = { suiGrpcUrl: DEFAULT_SUI_GRPC_URL, suiGraphqlUrl: DEFAULT_SUI_GRAPHQL_URL, verifySuiGrpcUrl: async () => {}, verifySuiGraphqlUrl: async () => {},
      now: f.now, advanceRequestDeadlines: (now: Date) => f.records.advanceRequestDeadlines(now), hasUnsavedWalletOutcome: () => f.records.hasUnsavedSignatureOutcome() };
    const local = f.activity.createLocalDataService(options);
    const beforeExport = data(await call(TOOL_NAMES.readSummarizeReviewFunnel, { account: f.account }));
    const backup = await f.run(() => local.exportLocalData(f.now()));
    const connectionJournal = f.run(() => f.records.connections());
    expect(backup.data.reviewRequests).toHaveLength(5); expect(backup.data.reviewExecutions).toHaveLength(2);
    const serialized = JSON.stringify(backup);
    for (const secret of ["symKey", "sdk_pending", "can_submit", "token_hash", "transactionBytes", '"signature":']) expect(serialized).not.toContain(secret);
    await f.run(() => confirmLocalRecords(f, local, backup));
    const restored = data(await call(TOOL_NAMES.readSummarizeReviewFunnel, { account: f.account }));
    expect(restored.summary).toEqual(beforeExport.summary);
    expect(f.run(() => f.records.connections())).toEqual(connectionJournal);
    const request = f.run(() => f.records.currentRequest(ids[4]!))!;
    expect(f.run(() => f.records.authority(request.attemptId))).toBeUndefined();
    const management = await call(TOOL_NAMES.sessionOpenReviewManagement, { reviewSessionId: ids[4]!, attemptId: request.attemptId });
    expect(management.isError).toBe(true);
  });
});


it("binds private receipt details to the exact completed attempt, including newly opened management cards", async () => {
  const { f, call } = await harness(true, true); const { connection } = await f.approve(), ready = await f.prepare(connection.connectionId);
  await f.act(ready.card, { action: "request_signature", connectionId: connection.connectionId, account: f.account, reviewRevision: ready.session.reviewRevision });
  await vi.waitFor(() => expect(f.run(() => f.records.currentRequest(ready.session.id)?.requestStatus)).toBe("completed"));
  const request = f.run(() => f.records.currentRequest(ready.session.id))!;
  const response = await call(TOOL_NAMES.sessionOpenReviewManagement, { reviewSessionId: ready.session.id, attemptId: request.attemptId });
  const snapshot = cardSnapshotSchema.parse(data(response));
  const display = cardReceiptDisplaySchema.parse(response._meta?.[CARD_DISPLAY_METADATA_KEY]);
  expect(display).toMatchObject({ cardId: snapshot.cardId, revision: snapshot.revision, transactionDigest: request.transactionDigest, attemptId: request.attemptId });
  const reviewed = ready.session.reviewState?.ptbVisualization?.mermaid;
  expect(reviewed?.text).toContain("flowchart LR");
  expect(reviewed?.namedText).toContain("#64;deepbook/core");
  expect(display.ptbGraph?.mermaid).toEqual({ text: reviewed?.text, namedText: reviewed?.namedText });
  expect((snapshot.data as any).receipt.receipt).not.toHaveProperty("ptbGraph");
  expect(receiptForCard(snapshot, display).ptbGraph).toEqual(display.ptbGraph);
  expect(() => receiptForCard(snapshot, { ...display, attemptId: "another-attempt" })).toThrow("different request");
  expect(f.sign).toHaveBeenCalledOnce(); expect(f.submit).toHaveBeenCalledOnce();
});

it("keeps prior attempts while a newly reviewed revision becomes the current request", async () => {
  const { f, call } = await harness(), { connection } = await f.approve(), ready = await f.prepare(connection.connectionId);
  await f.act(ready.card, { action: "request_signature", connectionId: connection.connectionId, account: f.account, reviewRevision: ready.session.reviewRevision });
  await vi.waitFor(() => expect(f.run(() => f.records.currentRequest(ready.session.id)?.requestStatus)).toBe("completed"));
  const first = f.run(() => f.records.currentRequest(ready.session.id))!;
  let replacement = await f.run(() => f.cards.create("review", { reviewSessionId: ready.session.id }));
  expect((await f.act(replacement, { action: "prepare_review", connectionId: connection.connectionId, account: f.account, reviewRevision: ready.session.reviewRevision })).error).toBeUndefined();
  await vi.waitFor(async () => expect((await f.run(() => f.sessions.getReviewSession(ready.session.id, f.now)))?.reviewRevision).toBe(2));
  expect(data(await call(TOOL_NAMES.sessionGetInteractionStatus)).pendingReviewSessions.items).toEqual(expect.arrayContaining([
    expect.objectContaining({ reviewSessionId: ready.session.id, reviewRevision: 2, requestStatus: "completed" })
  ]));
  replacement = await f.read(replacement); f.sign.mockRejectedValueOnce(new Error("User declined this revision"));
  await f.act(replacement, { action: "request_signature", connectionId: connection.connectionId, account: f.account, reviewRevision: 2 });
  await vi.waitFor(() => expect(f.run(() => f.records.currentRequest(ready.session.id)?.requestStatus)).toBe("request_failed"));
  const detail = data(await call(TOOL_NAMES.readGetReviewSessionDetail, { reviewSessionId: ready.session.id }));
  expect(detail.requestCount).toBe(2); expect(detail.request.reviewRevision).toBe(2); expect(detail.request.execution).toBeUndefined();
  expect(detail.requests.find((r: { attemptId: string }) => r.attemptId === first.attemptId)).toEqual(first);
  expect(detail.userAnswerUse.canAnswer).toContain("stored_review_chain_execution_result");
  const summary = data(await call(TOOL_NAMES.readSummarizeReviewFunnel, { account: f.account }));
  expect(summary.summary).toMatchObject({ total: 1, withoutRequest: 0, withoutExecutionResult: 1, executionStatusCounts: { success: 0, failure: 0 } });
  expect(summary.summary.requestStatusCounts.find((r: { requestStatus: string }) => r.requestStatus === "request_failed").count).toBe(1);
  expect(f.submit).toHaveBeenCalledOnce();
});

it.each(["initialization_failed", "restoration_failed"] as const)("returns completed facts across ordinary and card reads after %s", async (reason) => {
  const { f, call, deps } = await harness(true, true), { card: connectCard, connection } = await f.approve(), ready = await f.prepare(connection.connectionId);
  await f.act(ready.card, { action: "request_signature", connectionId: connection.connectionId, account: f.account, reviewRevision: ready.session.reviewRevision });
  await vi.waitFor(() => expect(f.run(() => f.records.currentRequest(ready.session.id))?.requestStatus).toBe("completed"));
  const saved = f.run(() => f.records.currentRequest(ready.session.id))!, reads = f.chainRead.mock.calls.length;
  f.workflow.stop();
  const next = new WalletWorkflow({ ownerId: "restoring-owner", records: f.run(() => f.activity.createWalletWorkflowStore("restoring-owner")),
    sessions: f.sessions, runtime: new FixtureWalletRuntime(reason === "restoration_failed" ? { ...f.transport, cleanupPairings: async () => { throw new Error("PRIVATE-RESTORE"); } } : undefined),
    bindExternalEvent: (work) => f.access.bind(work), invocationMarks: () => f.access.invocationMarks(),
    computation: f.computation, verifyReceipt: f.verifyReceipt, submitTransaction: f.submit,
    assertCurrent: f.access.assertCurrent, logger: f.logger, now: f.now });
  await f.run(() => next.start());
  const nextCards = f.run(() => new CardStore({ records: f.cardRecords, ownerId: "restoring-owner", workflow: next,
    assertCurrent: f.access.assertCurrent, now: f.now, execute: async () => { throw new Error("Unexpected read source"); } }));
  deps.workflow = next; deps.cards = { store: nextCards };
  cleanups.push(async () => { next.stop(); nextCards.stop(); });
  for (const name of [TOOL_NAMES.sessionGetReviewStatus, TOOL_NAMES.sessionGetExecutionResult, TOOL_NAMES.sessionWaitExecutionResult]) {
    const response = data(await call(name, { reviewSessionId: ready.session.id }));
    expect(response).toMatchObject({ request: saved, executionResult: saved.execution, walletAvailability: { status: "unavailable", reason }, progress: { status: "idle" } });
    if (name === TOOL_NAMES.sessionWaitExecutionResult) expect(response.waitOutcome).toBe("status_reached");
  }
  expect(data(await call(TOOL_NAMES.sessionGetInteractionStatus))).toMatchObject({ walletAvailability: { status: "unavailable" } });
  expect(data(await call(TOOL_NAMES.sessionGetWalletConnectionCard, { cardId: connectCard.snapshot.cardId })).operation.status).toBe("completed");
  const management = data(await call(TOOL_NAMES.sessionOpenReviewManagement, { reviewSessionId: ready.session.id, attemptId: saved.attemptId }));
  expect(management).toMatchObject({ state: "closed", data: { request: saved, observe: false } });
  expect(management.data).not.toHaveProperty("walletAvailability");
  expect(data(await call(TOOL_NAMES.readGetReviewSessionDetail, { reviewSessionId: ready.session.id })).request).toEqual(saved);
  expect(f.chainRead).toHaveBeenCalledTimes(reads); expect(f.sign).toHaveBeenCalledOnce(); expect(f.submit).toHaveBeenCalledOnce();
});

it("reports a lost wallet run as a failed request without authorizing late signatures", async () => {
  const { f, call } = await harness(), { connection } = await f.approve(), ready = await f.prepare(connection.connectionId);
  const pending = deferred<{ transactionBytes: string; signature: string }>(); let signed: { transactionBytes: string; signature: string } | undefined;
  f.sign.mockImplementationOnce(async (input) => { const result = await f.accountKey.signTransaction(Buffer.from(input.transactionBytesBase64, "base64"));
    signed = { transactionBytes: result.bytes, signature: result.signature }; return pending.promise; });
  await f.act(ready.card, { action: "request_signature", connectionId: connection.connectionId, account: f.account, reviewRevision: ready.session.reviewRevision });
  await vi.waitFor(() => expect(signed).toBeDefined());
  const source = vi.spyOn(f.transport, "inspectAll").mockImplementation(() => { throw new Error("PRIVATE-EVENT"); });
  f.notify(); source.mockRestore();
  const request = f.run(() => f.records.currentRequest(ready.session.id))!;
  expect(data(await call(TOOL_NAMES.sessionWaitExecutionResult, { reviewSessionId: ready.session.id }))).toMatchObject({ waitOutcome: "status_reached", requestStatus: "request_failed", progress: { status: "idle" } });
  expect(data(await call(TOOL_NAMES.sessionGetInteractionStatus)).pendingReviewSessions.items
    .some((item: { attemptId?: string }) => item.attemptId === request.attemptId)).toBe(false);
  const blocked = await call(CARD_TOOLS.act, { cardId: ready.card.snapshot.cardId, permission: ready.card.permission, revision: 999,
    input: { action: "request_signature", walletRunId: f.runtime.runId, connectionId: connection.connectionId, account: f.account, reviewRevision: 999 } });
  expect(blocked.isError).toBe(true);
  pending.resolve(signed!);
  await vi.waitFor(() => expect(f.run(() => f.records.authority(request.attemptId))?.sdk_pending).toBe(0));
  expect(f.run(() => f.records.request(request.attemptId))?.requestStatus).toBe("request_failed");
  expect(f.submit).not.toHaveBeenCalled(); expect(f.chainRead).not.toHaveBeenCalled();
});

it("keeps asynchronous card-creation failures inside both review gateways' safe error envelope", async () => {
  const { f, call } = await harness(); await f.approve();
  const db = new Database(join(f.directory, "activity.sqlite"));
  const counts = () => ["review_sessions", "live_review_sessions", "live_read_cards"].map(table =>
    (db.prepare(`SELECT count(*) AS total FROM ${table}`).get() as { total: number }).total);
  const before = counts();
  db.exec("CREATE TRIGGER fail_review_card BEFORE INSERT ON live_read_cards WHEN NEW.kind='review' BEGIN SELECT RAISE(ABORT,'PRIVATE-CARD-STORAGE'); END");
  const inputs = [
    { name: TOOL_NAMES.actionStartReview, input: { intent: { type: "swap", protocol: "deep", from: { symbol: "SUI", amount: "1" }, to: { symbol: "USDC" }, maxSlippageBps: 50 } } },
    { name: TOOL_NAMES.actionCreateProposalReview, input: { proposal: { type: "payment", id: "untrusted-payment", source: { kind: "user", name: "Fixture" },
      network: "sui:mainnet", createdAt: f.now().toISOString(), purpose: "Review a proposed payment", payment: {
        amount: { symbol: "SUI", amountDisplay: "1", amountKind: "display_proposal" }, recipient: { address: f.account } } } } }
  ];
  for (const { name, input } of inputs) {
    const response = await call(name, input);
    expect(response.isError).toBe(true);
    const text = (response.content as Array<{ type: string; text?: string }>).find((item) => item.type === "text") as { text: string };
    expect(JSON.parse(text.text)).toMatchObject({ ok: false, error: { kind: "internal_error" } });
    expect(JSON.stringify(response)).not.toContain("PRIVATE-CARD-STORAGE");
  }
  expect(counts()).toEqual(before); db.close(); expect(f.sign).not.toHaveBeenCalled(); expect(f.submit).not.toHaveBeenCalled();
});

// One current decision through every registered status reader: an ended Review
// input and a proposal are final, and pollingHint lists their status that way.
it.each(["cancelled_unprepared", "cancelled_prepared", "proposal"] as const)("reports a %s review as final through status, result, wait and pollingHint", async (kind) => {
  const h = await harness(), { f, call } = h, { connection } = await f.approve();
  let id: string;
  if (kind === "proposal") {
    id = String(data(await call(TOOL_NAMES.actionCreateProposalReview, { proposal: { type: "payment", id: "fixture-payment", source: { kind: "user", name: "Fixture" },
      network: "sui:mainnet", createdAt: f.now().toISOString(), purpose: "Review a proposed payment", payment: {
        amount: { symbol: "SUI", amountDisplay: "1", amountKind: "display_proposal" }, recipient: { address: f.account } } } })).reviewSessionId);
  } else {
    const review = kind === "cancelled_prepared" ? await prepareProductReview(h, connection.connectionId) : await openProductReview(h);
    id = review.id;
    const open = data(await call(TOOL_NAMES.sessionGetReviewStatus, { reviewSessionId: id }));
    expect(open.statusCategory).toBe("user_action_required");
    expect(open.pollingHint.userActionRequiredStatuses).toContain(open.status);
    data(await review.act({ action: "cancel" }));
  }
  const recorded = f.run(() => f.sessions.readReviewSession(id))!.status;
  for (const name of [TOOL_NAMES.sessionGetReviewStatus, TOOL_NAMES.sessionGetExecutionResult, TOOL_NAMES.sessionWaitExecutionResult]) {
    const response = data(await call(name, { reviewSessionId: id }));
    expect(response).toMatchObject({ status: recorded, pollingStatus: recorded, statusCategory: "final",
      reviewKind: kind === "proposal" ? "proposal_review" : "action_review", progress: { status: "idle" } });
    expect(response.pollingHint.finalStatuses).toContain(recorded);
    expect(response.pollingHint.userActionRequiredStatuses).not.toContain(recorded);
    if (name === TOOL_NAMES.sessionWaitExecutionResult) expect(response.waitOutcome).toBe("status_reached");
  }
  expect(data(await call(TOOL_NAMES.sessionGetInteractionStatus)).pendingReviewSessions.items
    .some((item: { reviewSessionId: string }) => item.reviewSessionId === id)).toBe(false);
  expect(f.sign).not.toHaveBeenCalled(); expect(f.submit).not.toHaveBeenCalled(); expect(f.chainRead).not.toHaveBeenCalled();
});

// A lookup whose chain result cannot be saved, through the registered readers:
// chat, status, history and the management card report the same saved failure.
it("reports a saved lookup failure the same way through result, status, history and a management card", async () => {
  const { f, call } = await harness(), { connection } = await f.approve(), ready = await f.prepare(connection.connectionId);
  const db = new Database(join(f.directory, "activity.sqlite"));
  const message = "The observed result could not be saved. Check the same digest again.";
  try {
    db.exec("CREATE TRIGGER reject_result BEFORE INSERT ON review_executions BEGIN SELECT RAISE(ABORT,'PRIVATE-RESULT'); END");
    await f.act(ready.card, { action: "request_signature", connectionId: connection.connectionId, account: f.account, reviewRevision: ready.session.reviewRevision });
    await vi.waitFor(() => expect(f.run(() => f.records.currentRequest(ready.session.id)?.requestStatus)).toBe("outcome_unknown"));
    const attemptId = f.run(() => f.records.currentRequest(ready.session.id)!.attemptId);
    await vi.waitFor(() => expect(f.run(() => f.records.authority(attemptId)?.lookup_pending)).toBe(0));
    const ids = { reviewSessionId: ready.session.id };
    // The explicit lookup again cannot save its result; chat receives the saved snapshot, not an internal error.
    const result = data(await call(TOOL_NAMES.sessionGetExecutionResult, ids));
    const stored = f.run(() => f.records.request(attemptId))!;
    expect(stored.lookupFailure).toMatchObject({ reason: "result_not_saved" }); expect(stored.lastObservation).toBeUndefined();
    expect(result).toMatchObject({ requestStatus: "outcome_unknown", lookupIssue: message, request: stored });
    expect(data(await call(TOOL_NAMES.sessionGetReviewStatus, ids))).toMatchObject({ lookupIssue: message, request: stored });
    expect(data(await call(TOOL_NAMES.readGetReviewSessionDetail, { ...ids, account: f.account })).request).toEqual(stored);
    const managed = data(await call(TOOL_NAMES.sessionOpenReviewManagement, { ...ids, attemptId }));
    expect(managed.data).toMatchObject({ request: stored, lookupIssue: message });
    expect(JSON.stringify(result)).not.toContain("PRIVATE-RESULT");
    db.exec("DROP TRIGGER reject_result");
    const completed = data(await call(TOOL_NAMES.sessionGetExecutionResult, ids));
    expect(completed).toMatchObject({ requestStatus: "completed" }); expect(completed.request.lookupFailure).toBeUndefined();
    expect(completed).not.toHaveProperty("lookupIssue");
    expect(f.sign).toHaveBeenCalledOnce(); expect(f.submit).toHaveBeenCalledOnce();
  } finally { db.exec("DROP TRIGGER IF EXISTS reject_result"); db.close(); }
});

// Every registered reader of one attempt, through the public schemas.
async function attemptReaders(h: Awaited<ReturnType<typeof harness>>, reviewSessionId: string, card: { snapshot: { cardId: string }; permission: string }) {
  const ids = { reviewSessionId }, account = h.f.account;
  return {
    status: data(await h.call(TOOL_NAMES.sessionGetReviewStatus, ids)),
    result: data(await h.call(TOOL_NAMES.sessionGetExecutionResult, ids)),
    wait: data(await h.call(TOOL_NAMES.sessionWaitExecutionResult, { ...ids, timeoutMs: 1 })),
    interaction: data(await h.call(TOOL_NAMES.sessionGetInteractionStatus)).pendingReviewSessions.items
      .filter((item: { reviewSessionId: string }) => item.reviewSessionId === reviewSessionId),
    card: cardSnapshotSchema.parse(data(await h.call(CARD_TOOLS.read, { cardId: card.snapshot.cardId, permission: card.permission }))) as
      ReturnType<typeof cardSnapshotSchema.parse> & { data: Record<string, any> },
    list: data(await h.call(TOOL_NAMES.readListReviewActivity, { account })).activities
      .find((row: { reviewSessionId: string }) => row.reviewSessionId === reviewSessionId),
    detail: data(await h.call(TOOL_NAMES.readGetReviewSessionDetail, { ...ids, account })),
    funnel: data(await h.call(TOOL_NAMES.readSummarizeReviewFunnel, { account })).summary
  };
}

it("reports a wallet decline whose status write is refused as local settlement on every reader, then saves it once at the time it occurred", async () => {
  const h = await harness(), { f } = h, { connection } = await f.approve(), ready = await f.prepare(connection.connectionId);
  const db = new Database(join(f.directory, "activity.sqlite"));
  const declined = "The wallet approval request was declined. Nothing was submitted.";
  try {
    const reply = deferred<{ transactionBytes: string; signature: string }>(); f.sign.mockImplementationOnce(() => reply.promise);
    await f.act(ready.card, { action: "request_signature", connectionId: connection.connectionId, account: f.account, reviewRevision: ready.session.reviewRevision });
    await vi.waitFor(() => expect(f.sign).toHaveBeenCalledOnce());
    const attemptId = f.run(() => f.records.currentRequest(ready.session.id)!.attemptId);
    // Control: the open approval, with the same readers.
    const open = await attemptReaders(h, ready.session.id, ready.card);
    for (const read of [open.status, open.result, open.wait, ...open.interaction]) {
      expect(read).toMatchObject({ requestStatus: "awaiting_signature", requestProgress: "in_progress", progress: { status: "waiting" } });
    }
    expect(open.card.data).toMatchObject({ requestProgress: "in_progress" }); expect(open.card.data.allowedActions).toContain("stop_waiting");
    expect(open.list.requestProgress).toBe("in_progress"); expect(open.funnel.waitingRequestProgress.in_progress).toBe(1);
    // The decline occurs at one marked time; its status write is refused.
    f.advance(1_000); const declinedAt = f.now().toISOString();
    db.exec("CREATE TRIGGER refuse_decline BEFORE UPDATE OF request_status ON review_requests WHEN NEW.request_status='request_failed' BEGIN SELECT RAISE(ABORT,'PRIVATE-DECLINE-WRITE'); END");
    reply.reject(new WalletUserRejectedError());
    await vi.waitFor(() => expect(f.logger.error).toHaveBeenCalledWith("Wallet operation failed", { stage: "callback_record" }));
    f.advance(5_000);
    const refused = await attemptReaders(h, ready.session.id, ready.card);
    // Not an open approval, a completed request or chain work: the answer is known and only its record is unsaved.
    for (const read of [refused.status, refused.result, refused.wait]) {
      expect(read).toMatchObject({ requestStatus: "awaiting_signature", requestProgress: "settlement_pending", progress: { status: "idle" }, statusCategory: "final" });
      expect(read).not.toHaveProperty("executionResult");
      expect(read.userAnswerUse.answerFields).toContain("requestProgress");
      // Every reader permits the request fields it returns, and none infers a wallet answer from progress.
      expect(read.userAnswerUse.answerFields).toEqual(expect.arrayContaining(["attemptId", "requestStatus", "request"]));
      expect(read.userAnswerUse.cannotAnswer).toContain("wallet_answer_or_request_delivery_from_requestProgress");
    }
    expect(refused.wait.waitOutcome).toBe("status_reached");
    // Ending the wait does not hide the unsaved record: it stays a pending local interaction.
    expect(refused.interaction).toEqual([expect.objectContaining({ requestProgress: "settlement_pending", statusCategory: "final" })]);
    expect(refused.card.data).toMatchObject({ requestProgress: "settlement_pending", progress: { status: "idle" },
      nextStep: { kind: "check_status", reason: "signature_outcome_unsaved" } });
    expect(refused.card.data.allowedActions).not.toContain("stop_waiting");
    expect(refused.card.data).not.toHaveProperty("walletReplyChecking");
    expect(refused.list).toMatchObject({ requestStatus: "awaiting_signature", requestProgress: "settlement_pending" });
    expect(refused.detail).toMatchObject({ request: { requestStatus: "awaiting_signature" }, requestProgress: "settlement_pending" });
    expect(refused.funnel.waitingRequestProgress).toMatchObject({ settlement_pending: 1, in_progress: 0 });
    expect(JSON.stringify(refused)).not.toContain("PRIVATE-DECLINE-WRITE");
    expect(f.run(() => f.records.request(attemptId)?.requestStatus)).toBe("awaiting_signature");
    // Writing works again: the first status read saves the observed cause once, at the time it occurred.
    db.exec("DROP TRIGGER refuse_decline");
    const saved = await attemptReaders(h, ready.session.id, ready.card);
    expect(saved.status).toMatchObject({ requestStatus: "request_failed", statusCategory: "final", request: { reason: declined, updatedAt: declinedAt } });
    for (const read of [saved.status, saved.result, saved.wait, saved.list, saved.detail]) expect(read).not.toHaveProperty("requestProgress");
    expect(saved.interaction).toEqual([]);
    expect(saved.card.data).not.toHaveProperty("requestProgress");
    const events = saved.detail.transitions.filter((event: { attemptId?: string; toStatus: string }) => event.attemptId === attemptId && event.toStatus === "request_failed");
    expect(events).toEqual([expect.objectContaining({ fromStatus: "awaiting_signature", reason: declined, transitionedAt: declinedAt })]);
    expect(saved.funnel.waitingRequestProgress).toMatchObject({ settlement_pending: 0, in_progress: 0 });
    expect(f.run(() => f.records.authority(attemptId))).toMatchObject({ sdk_pending: 0, can_submit: 0 });
    expect(f.sign).toHaveBeenCalledOnce(); expect(f.submit).not.toHaveBeenCalled(); expect(f.chainRead).not.toHaveBeenCalled();
  } finally { db.exec("DROP TRIGGER IF EXISTS refuse_decline"); db.close(); }
});

it("keeps an unsaved wallet decline as the cause when the wallet service is lost while writes are refused, without authority or another effect", async () => {
  const h = await harness(), { f, call } = h, { connection } = await f.approve(), ready = await f.prepare(connection.connectionId);
  const db = new Database(join(f.directory, "activity.sqlite")), ids = { reviewSessionId: ready.session.id };
  const declined = "The wallet approval request was declined. Nothing was submitted.";
  try {
    const reply = deferred<{ transactionBytes: string; signature: string }>(); f.sign.mockImplementationOnce(() => reply.promise);
    await f.act(ready.card, { action: "request_signature", connectionId: connection.connectionId, account: f.account, reviewRevision: ready.session.reviewRevision });
    await vi.waitFor(() => expect(f.sign).toHaveBeenCalledOnce());
    const attemptId = f.run(() => f.records.currentRequest(ready.session.id)!.attemptId);
    f.advance(1_000); const declinedAt = f.now().toISOString();
    db.exec("CREATE TRIGGER refuse_decline BEFORE UPDATE OF request_status ON review_requests WHEN NEW.request_status='request_failed' BEGIN SELECT RAISE(ABORT,'PRIVATE-DECLINE-WRITE'); END");
    reply.reject(new WalletUserRejectedError());
    await vi.waitFor(() => expect(f.logger.error).toHaveBeenCalledWith("Wallet operation failed", { stage: "callback_record" }));
    // The wallet service is then lost. Its revocation of the run keeps the observed decline as
    // the cause: it only revokes, and that revocation commits although the decline is still refused.
    f.advance(1_000); f.runtime.fail("wallet_state_unavailable");
    // Readers report the unsaved local settlement with the unavailable service, not an error,
    // an open approval or a stale connection.
    const readers = [await call(TOOL_NAMES.sessionGetReviewStatus, ids), await call(TOOL_NAMES.sessionGetExecutionResult, ids),
      await call(TOOL_NAMES.sessionWaitExecutionResult, { ...ids, timeoutMs: 1 })];
    for (const result of readers) {
      expect(result.isError).toBeFalsy();
      expect(data(result)).toMatchObject({ requestStatus: "awaiting_signature", requestProgress: "settlement_pending",
        progress: { status: "idle" }, walletAvailability: { status: "unavailable" } });
    }
    expect(data(await call(TOOL_NAMES.sessionGetInteractionStatus)).pendingReviewSessions.items)
      .toEqual([expect.objectContaining({ reviewSessionId: ready.session.id, requestProgress: "settlement_pending" })]);
    const card = data(await call(CARD_TOOLS.read, { cardId: ready.card.snapshot.cardId, permission: ready.card.permission }));
    expect(card.data).toMatchObject({ requestProgress: "settlement_pending" }); expect(card.data.allowedActions).not.toContain("stop_waiting");
    expect(JSON.stringify(readers)).not.toContain("PRIVATE-DECLINE-WRITE");
    // Stored history, which applies nothing, reports the same local settlement.
    const listed = data(await call(TOOL_NAMES.readListReviewActivity, { account: f.account })).activities[0];
    expect(listed).toMatchObject({ requestStatus: "awaiting_signature", requestProgress: "settlement_pending" });
    // No signing or submission permission remains usable: the SDK call ended with its run.
    expect(f.run(() => f.records.authority(attemptId))).toMatchObject({ sdk_pending: 0, can_submit: 0 });
    // Writing works again: one status read saves the revocation with the observed decline, at its own time.
    db.exec("DROP TRIGGER refuse_decline");
    const saved = data(await call(TOOL_NAMES.sessionGetReviewStatus, ids));
    expect(saved).toMatchObject({ requestStatus: "request_failed", statusCategory: "final", walletAvailability: { status: "unavailable" },
      request: { reason: declined, updatedAt: declinedAt } });
    expect(saved).not.toHaveProperty("requestProgress");
    expect(f.run(() => f.records.authority(attemptId))).toMatchObject({ sdk_pending: 0, can_submit: 0 });
    const detail = data(await call(TOOL_NAMES.readGetReviewSessionDetail, { ...ids, account: f.account }));
    expect(detail.transitions.filter((event: { attemptId?: string; toStatus: string }) => event.attemptId === attemptId && event.toStatus === "request_failed"))
      .toEqual([expect.objectContaining({ reason: declined, transitionedAt: declinedAt })]);
    expect(f.sign).toHaveBeenCalledOnce(); expect(f.submit).not.toHaveBeenCalled(); expect(f.chainRead).not.toHaveBeenCalled();
  } finally { db.exec("DROP TRIGGER IF EXISTS refuse_decline"); db.close(); }
});

it("keeps the original cause, a saved later observation and a deferred lookup failure as separate facts through readers, repair, backup and restore", async () => {
  const h = await harness(), { f, call } = h, { connection } = await f.approve(), ready = await f.prepare(connection.connectionId);
  const db = new Database(join(f.directory, "activity.sqlite")), ids = { reviewSessionId: ready.session.id };
  const accessDenied = "The node denied access. Restore endpoint access, then check the same digest.";
  const notSaved = "The observed result could not be saved. Check the same digest again.";
  try {
    // The automatic observation after submission is denied: that is the request's own cause.
    f.chainRead.mockRejectedValueOnce(Object.assign(new Error("PRIVATE-NODE-DENIED"), { code: "PERMISSION_DENIED" }));
    await f.act(ready.card, { action: "request_signature", connectionId: connection.connectionId, account: f.account, reviewRevision: ready.session.reviewRevision });
    await vi.waitFor(() => expect(f.run(() => f.records.currentRequest(ready.session.id)?.requestStatus)).toBe("outcome_unknown"));
    const attemptId = f.run(() => f.records.currentRequest(ready.session.id)!.attemptId);
    await vi.waitFor(() => expect(f.run(() => f.records.authority(attemptId)?.lookup_pending)).toBe(0));
    expect(f.run(() => f.records.request(attemptId))).toMatchObject({ reason: accessDenied, lastObservation: { kind: "access_denied" } });
    // A later same-digest check is saved: the node has not returned the transaction.
    f.advance(1_000);
    f.chainRead.mockRejectedValueOnce(Object.assign(new Error("PRIVATE-NODE-MISSING"), { code: "NOT_FOUND" }));
    const observed = data(await call(TOOL_NAMES.sessionGetExecutionResult, ids));
    const notFound = { kind: "not_found", observedAt: f.now().toISOString() };
    // The later node text never replaces the earlier cause on read.
    expect(observed).toMatchObject({ requestStatus: "outcome_unknown", request: { reason: accessDenied, lastObservation: notFound } });
    expect(observed.request).not.toHaveProperty("lookupFailure"); expect(observed).not.toHaveProperty("requestProgress");
    expect(data(await call(TOOL_NAMES.readGetReviewSessionDetail, { ...ids, account: f.account })).request)
      .toMatchObject({ reason: accessDenied, lastObservation: notFound });
    const manageRef = cardReferenceSchema.parse((await call(TOOL_NAMES.sessionOpenReviewManagement, { ...ids, attemptId }))._meta?.[CARD_METADATA_KEY]);
    const manageCard = { snapshot: { cardId: manageRef.cardId }, permission: manageRef.permission };
    // The next check's outcome and its failure record are both refused; the failure occurs at a marked time.
    f.advance(1_000); const failedAt = f.now().toISOString(), reads = f.chainRead.mock.calls.length;
    f.chainRead.mockRejectedValueOnce(Object.assign(new Error("PRIVATE-NODE-MISSING"), { code: "NOT_FOUND" }));
    db.exec("CREATE TRIGGER refuse_observation BEFORE UPDATE OF observation_json ON review_requests BEGIN SELECT RAISE(ABORT,'PRIVATE-OBSERVATION-WRITE'); END");
    const failed = data(await call(TOOL_NAMES.sessionGetExecutionResult, ids));
    expect(f.chainRead).toHaveBeenCalledTimes(reads + 1);
    expect(failed).toMatchObject({ requestStatus: "outcome_unknown", requestProgress: "settlement_pending", lookupIssue: notSaved,
      request: { reason: accessDenied, lastObservation: notFound } });
    expect(failed.request).not.toHaveProperty("lookupFailure");
    f.advance(5_000);
    const refused = await attemptReaders(h, ready.session.id, manageCard);
    for (const read of [refused.status, refused.result, refused.wait, ...refused.interaction]) {
      expect(read).toMatchObject({ requestStatus: "outcome_unknown", requestProgress: "settlement_pending", progress: { status: "idle" },
        lookupIssue: notSaved, request: { reason: accessDenied, lastObservation: notFound } });
      expect(read).not.toHaveProperty("executionResult"); expect(read.request).not.toHaveProperty("lookupFailure");
    }
    expect(refused.interaction).toHaveLength(1);
    expect(refused.card.data).toMatchObject({ requestProgress: "settlement_pending", lookupIssue: notSaved });
    expect(refused.card.data.allowedActions).not.toContain("read_result");
    expect(refused.list.requestProgress).toBe("settlement_pending"); expect(refused.detail.requestProgress).toBe("settlement_pending");
    // An unknown outcome is not a waiting request: it is not added to the waiting split.
    expect(Object.values(refused.funnel.waitingRequestProgress).every((count) => count === 0)).toBe(true);
    // Settlement-only and status reads, the result read and the wait start no chain read while the record is unsaved.
    expect(f.chainRead).toHaveBeenCalledTimes(reads + 1);
    expect(JSON.stringify(refused)).not.toMatch(/PRIVATE-/);
    // Writing works again: one status read saves the failure at the time it occurred, beside the earlier facts.
    db.exec("DROP TRIGGER refuse_observation");
    const repaired = data(await call(TOOL_NAMES.sessionGetReviewStatus, ids));
    const stored = { reason: accessDenied, lastObservation: notFound, lookupFailure: { reason: "result_not_saved", failedAt } };
    expect(repaired).toMatchObject({ requestStatus: "outcome_unknown", lookupIssue: notSaved, request: stored });
    expect(repaired).not.toHaveProperty("requestProgress");
    expect(f.run(() => f.records.authority(attemptId)?.lookup_pending)).toBe(0);
    expect(data(await call(TOOL_NAMES.readGetReviewSessionDetail, { ...ids, account: f.account })).request).toMatchObject(stored);
    expect(f.chainRead).toHaveBeenCalledTimes(reads + 1);
    // The backup carries the same separate facts.
    const backup = await f.run(() => f.localData.exportLocalData(f.now()));
    expect(backup.data.reviewRequests.map((row) => ({ reason: row.reason, observation: row.observation_json && JSON.parse(row.observation_json) })))
      .toEqual([{ reason: accessDenied, observation: { ...notFound, lookupFailure: stored.lookupFailure } }]);
    expect(JSON.stringify(backup)).not.toMatch(/PRIVATE-/);
    // A later explicit retry makes one new lookup; its saved result replaces the failure.
    const retried = data(await call(TOOL_NAMES.sessionGetExecutionResult, ids));
    expect(retried).toMatchObject({ requestStatus: "completed", executionResult: { status: "success" } });
    expect(retried.request).not.toHaveProperty("lookupFailure"); expect(f.chainRead).toHaveBeenCalledTimes(reads + 2);
    // Restoring the earlier backup brings back the same history without live authority or another external call.
    await f.run(() => confirmLocalRecords(f, f.localData, backup));
    const restored = data(await call(TOOL_NAMES.readGetReviewSessionDetail, { ...ids, account: f.account }));
    expect(restored.request).toMatchObject({ requestStatus: "outcome_unknown", ...stored });
    expect(restored).not.toHaveProperty("requestProgress");
    // The restored history has no live session to read or check again.
    expect((await call(TOOL_NAMES.sessionGetExecutionResult, ids)).isError).toBe(true);
    expect(f.chainRead).toHaveBeenCalledTimes(reads + 2);
    expect(f.sign).toHaveBeenCalledOnce(); expect(f.submit).toHaveBeenCalledOnce();
  } finally { db.exec("DROP TRIGGER IF EXISTS refuse_observation"); db.close(); }
});

// A regular reader that repairs a pending lookup release ends there for that attempt: it neither
// starts nor joins a chain lookup in the same invocation, including the interaction overview, whose
// connection reconciliation repairs first. A later eligible regular read is not suppressed, and an
// explicit lookup checks once after its own repair. Each case starts from a fresh state. Both kinds of
// outstanding lookup records go through the same handoff: only the release ("release"), or the
// failure record and then the release ("failure", when the lookup's outcome itself was not saved).
it.each((["status", "interaction", "card", "wait", "explicit"] as const).flatMap((first) => (["release", "failure"] as const).map((writes) => ({ first, writes }))))(
  "ends a $first read that repaired an outstanding lookup $writes record before any new chain lookup of that attempt", async ({ first, writes }) => {
  const h = await harness(), { f, call } = h, { connection } = await f.approve(), ready = await f.prepare(connection.connectionId);
  const db = new Database(join(f.directory, "activity.sqlite")), ids = { reviewSessionId: ready.session.id };
  const notSaved = "The observed result could not be saved. Check the same digest again.";
  try {
    // The automatic lookup after submission observes "not found"; then its release is refused, or its
    // observation and failure record are refused (which also keeps the release outstanding).
    f.chainRead.mockRejectedValueOnce(Object.assign(new Error("PRIVATE-NODE-MISSING"), { code: "NOT_FOUND" }));
    db.exec(writes === "release"
      ? "CREATE TRIGGER refuse_lookup_write BEFORE UPDATE OF lookup_pending ON live_request_authority WHEN NEW.lookup_pending=0 BEGIN SELECT RAISE(ABORT,'PRIVATE-RELEASE'); END"
      : "CREATE TRIGGER refuse_lookup_write BEFORE UPDATE OF observation_json ON review_requests BEGIN SELECT RAISE(ABORT,'PRIVATE-OBSERVATION'); END");
    await f.act(ready.card, { action: "request_signature", connectionId: connection.connectionId, account: f.account, reviewRevision: ready.session.reviewRevision });
    await vi.waitFor(() => expect(f.logger.error).toHaveBeenCalledWith("Wallet operation failed", { stage: "callback_record" }));
    const attemptId = f.run(() => f.records.currentRequest(ready.session.id)!.attemptId);
    expect(f.run(() => f.records.request(attemptId))).toMatchObject({ requestStatus: "awaiting_chain_result",
      ...(writes === "release" ? { lastObservation: { kind: "not_found" } } : {}) });
    if (writes === "failure") expect(f.run(() => f.records.request(attemptId))).not.toHaveProperty("lookupFailure");
    expect(f.run(() => f.records.authority(attemptId)?.lookup_pending)).toBe(1);
    const reads = f.chainRead.mock.calls.length;
    // While the record is still refused, no reader starts another lookup.
    data(await call(TOOL_NAMES.sessionGetReviewStatus, ids));
    expect(f.chainRead).toHaveBeenCalledTimes(reads);
    db.exec("DROP TRIGGER refuse_lookup_write");
    // The wait uses its default limit: only its own decision can end it at once.
    const repaired = first === "status" ? data(await call(TOOL_NAMES.sessionGetReviewStatus, ids))
      : first === "interaction" ? data(await call(TOOL_NAMES.sessionGetInteractionStatus)).pendingReviewSessions.items
        .find((item: { reviewSessionId: string }) => item.reviewSessionId === ready.session.id)
      : first === "card" ? data(await call(CARD_TOOLS.read, { cardId: ready.card.snapshot.cardId, permission: ready.card.permission })).data
      : first === "wait" ? data(await call(TOOL_NAMES.sessionWaitExecutionResult, ids))
      : data(await call(TOOL_NAMES.sessionGetExecutionResult, ids));
    if (first === "explicit") {
      // An explicit lookup repaired first, then checked the same digest once after a fresh admission.
      await vi.waitFor(() => expect(f.chainRead).toHaveBeenCalledTimes(reads + 1));
      expect(repaired).toMatchObject({ requestStatus: "completed" });
    } else {
      // The repairing read reports the saved record and pending state, with no new chain effect.
      expect(repaired.request).toMatchObject(writes === "release"
        ? { requestStatus: "awaiting_chain_result", lastObservation: { kind: "not_found" } }
        : { requestStatus: "awaiting_chain_result", lookupFailure: { reason: "result_not_saved" } });
      if (writes === "failure") { expect(repaired.request).not.toHaveProperty("lastObservation"); expect(repaired.lookupIssue).toBe(notSaved); }
      expect(repaired.requestProgress).toBe("in_progress");
      if (first === "wait") expect(repaired).toMatchObject({ waitOutcome: "local_record_saved", statusCategory: "awaiting_chain_result" });
      expect(f.run(() => f.records.authority(attemptId)?.lookup_pending)).toBe(0);
      expect(f.chainRead).toHaveBeenCalledTimes(reads);
      expect(f.run(() => f.records.request(attemptId)?.requestStatus)).toBe("awaiting_chain_result");
      // Paired control: a later regular read is a new invocation and may start the eligible automatic check.
      data(await call(TOOL_NAMES.sessionGetReviewStatus, ids));
      await vi.waitFor(() => expect(f.chainRead).toHaveBeenCalledTimes(reads + 1));
      await vi.waitFor(() => expect(f.run(() => f.records.request(attemptId)?.requestStatus)).toBe("completed"));
    }
    expect(f.sign).toHaveBeenCalledOnce(); expect(f.submit).toHaveBeenCalledOnce();
    expect(JSON.stringify(repaired)).not.toMatch(/PRIVATE-/);
  } finally { db.exec("DROP TRIGGER IF EXISTS refuse_lookup_write"); db.close(); }
});

// The automatic lookup verified a chain result whose execution write and failure record were both
// refused. The wait that actually saves that record moves the request to outcome_unknown, a final
// status; the wait still reports its own effect first. A read that repaired nothing reports the status.
it("reports local_record_saved from a wait whose repair made the request final, with the resulting status", async () => {
  const h = await harness(), { f, call } = h, { connection } = await f.approve(), ready = await f.prepare(connection.connectionId);
  const db = new Database(join(f.directory, "activity.sqlite")), ids = { reviewSessionId: ready.session.id };
  try {
    db.exec("CREATE TRIGGER refuse_execution BEFORE INSERT ON review_executions BEGIN SELECT RAISE(ABORT,'PRIVATE-EXECUTION'); END");
    db.exec("CREATE TRIGGER refuse_lookup_write BEFORE UPDATE OF observation_json ON review_requests BEGIN SELECT RAISE(ABORT,'PRIVATE-OBSERVATION'); END");
    await f.act(ready.card, { action: "request_signature", connectionId: connection.connectionId, account: f.account, reviewRevision: ready.session.reviewRevision });
    await vi.waitFor(() => expect(f.logger.error).toHaveBeenCalledWith("Wallet operation failed", { stage: "callback_record" }));
    const attemptId = f.run(() => f.records.currentRequest(ready.session.id)!.attemptId);
    expect(f.run(() => f.records.request(attemptId)?.requestStatus)).toBe("awaiting_chain_result");
    expect(f.run(() => f.records.authority(attemptId)?.lookup_pending)).toBe(1);
    const reads = f.chainRead.mock.calls.length;
    db.exec("DROP TRIGGER refuse_execution"); db.exec("DROP TRIGGER refuse_lookup_write");
    const repaired = data(await call(TOOL_NAMES.sessionWaitExecutionResult, ids));
    expect(repaired).toMatchObject({ waitOutcome: "local_record_saved", requestStatus: "outcome_unknown", statusCategory: "final",
      request: { lookupFailure: { reason: "result_not_saved" } } });
    expect(f.run(() => f.records.authority(attemptId)?.lookup_pending)).toBe(0);
    // No new lookup in that invocation.
    expect(f.chainRead).toHaveBeenCalledTimes(reads);
    // Control: an ordinary wait of the same final request repaired nothing and reports the status.
    expect(data(await call(TOOL_NAMES.sessionWaitExecutionResult, ids))).toMatchObject({ waitOutcome: "status_reached", requestStatus: "outcome_unknown" });
    expect(f.chainRead).toHaveBeenCalledTimes(reads);
    expect(f.submit).toHaveBeenCalledOnce();
    expect(JSON.stringify(repaired)).not.toMatch(/PRIVATE-/);
  } finally { db.exec("DROP TRIGGER IF EXISTS refuse_execution"); db.exec("DROP TRIGGER IF EXISTS refuse_lookup_write"); db.close(); }
});

// The same outstanding record, saved in two separate commits. The first wait commits the failure record
// (the request becomes final) while the reservation's release is still refused: it reports its own saved
// record with the settlement still pending. The wait that later commits the release reports that repair
// itself; a wait that commits nothing never reports one.
it("reports each wait's own committed part of an outstanding lookup record, and nothing for a wait that committed none", async () => {
  const h = await harness(), { f, call } = h, { connection } = await f.approve(), ready = await f.prepare(connection.connectionId);
  const db = new Database(join(f.directory, "activity.sqlite")), ids = { reviewSessionId: ready.session.id };
  try {
    db.exec("CREATE TRIGGER refuse_execution BEFORE INSERT ON review_executions BEGIN SELECT RAISE(ABORT,'PRIVATE-EXECUTION'); END");
    db.exec("CREATE TRIGGER refuse_lookup_write BEFORE UPDATE OF observation_json ON review_requests BEGIN SELECT RAISE(ABORT,'PRIVATE-OBSERVATION'); END");
    db.exec("CREATE TRIGGER refuse_release BEFORE UPDATE OF lookup_pending ON live_request_authority WHEN NEW.lookup_pending=0 BEGIN SELECT RAISE(ABORT,'PRIVATE-RELEASE'); END");
    await f.act(ready.card, { action: "request_signature", connectionId: connection.connectionId, account: f.account, reviewRevision: ready.session.reviewRevision });
    await vi.waitFor(() => expect(f.logger.error).toHaveBeenCalledWith("Wallet operation failed", { stage: "callback_record" }));
    const attemptId = f.run(() => f.records.currentRequest(ready.session.id)!.attemptId);
    expect(f.run(() => f.records.request(attemptId)?.requestStatus)).toBe("awaiting_chain_result");
    const reads = f.chainRead.mock.calls.length;
    // Storage accepts the failure record again, but still refuses the release.
    db.exec("DROP TRIGGER refuse_execution"); db.exec("DROP TRIGGER refuse_lookup_write");
    const recorded = data(await call(TOOL_NAMES.sessionWaitExecutionResult, ids));
    expect(recorded).toMatchObject({ waitOutcome: "local_record_saved", requestStatus: "outcome_unknown", statusCategory: "final",
      requestProgress: "settlement_pending", request: { lookupFailure: { reason: "result_not_saved" } } });
    expect(f.run(() => f.records.authority(attemptId)?.lookup_pending)).toBe(1);
    // An independent status read in between commits nothing and starts no lookup.
    expect(data(await call(TOOL_NAMES.sessionGetReviewStatus, ids))).toMatchObject({ requestProgress: "settlement_pending" });
    expect(f.run(() => f.records.authority(attemptId)?.lookup_pending)).toBe(1);
    // A wait that cannot commit the release either reports the unchanged status, not a repair.
    expect(data(await call(TOOL_NAMES.sessionWaitExecutionResult, ids))).toMatchObject({ waitOutcome: "status_reached", requestProgress: "settlement_pending" });
    db.exec("DROP TRIGGER refuse_release");
    const released = data(await call(TOOL_NAMES.sessionWaitExecutionResult, ids));
    expect(released).toMatchObject({ waitOutcome: "local_record_saved", requestStatus: "outcome_unknown", statusCategory: "final" });
    expect(released.requestProgress).not.toBe("settlement_pending");
    expect(f.run(() => f.records.authority(attemptId)?.lookup_pending)).toBe(0);
    // Nothing is left to commit: the next wait reports the status only.
    expect(data(await call(TOOL_NAMES.sessionWaitExecutionResult, ids))).toMatchObject({ waitOutcome: "status_reached", requestStatus: "outcome_unknown" });
    expect(f.chainRead).toHaveBeenCalledTimes(reads);
    expect(f.submit).toHaveBeenCalledOnce();
    expect(JSON.stringify([recorded, released])).not.toMatch(/PRIVATE-/);
  } finally {
    for (const name of ["refuse_execution", "refuse_lookup_write", "refuse_release"]) db.exec(`DROP TRIGGER IF EXISTS ${name}`);
    db.close();
  }
});

// The wait's own lookup leaves its record outstanding; storage accepts writes again at the reported
// refusal (an explicit event, not elapsed time). The lookup-end wake then repairs within the same wait,
// which ends at once without another lookup; the next independent read may check again.
it.each(["release", "failure"] as const)("ends a wait whose later wake repaired its own lookup's outstanding %s record, without another lookup", async (writes) => {
  const h = await harness(), { f, call } = h, { connection } = await f.approve(), ready = await f.prepare(connection.connectionId);
  const db = new Database(join(f.directory, "activity.sqlite")), ids = { reviewSessionId: ready.session.id };
  try {
    // The automatic lookup after submission saves "not found" and is released normally.
    f.chainRead.mockRejectedValueOnce(Object.assign(new Error("PRIVATE-NODE-MISSING"), { code: "NOT_FOUND" }));
    await f.act(ready.card, { action: "request_signature", connectionId: connection.connectionId, account: f.account, reviewRevision: ready.session.reviewRevision });
    await vi.waitFor(() => expect(f.run(() => f.records.currentRequest(ready.session.id)?.lastObservation?.kind)).toBe("not_found"));
    const attemptId = f.run(() => f.records.currentRequest(ready.session.id)!.attemptId);
    await vi.waitFor(() => expect(f.run(() => f.records.authority(attemptId)?.lookup_pending)).toBe(0));
    const reads = f.chainRead.mock.calls.length;
    // The wait's first regular read starts one lookup, held by the test.
    const entered = deferred<void>(), answer = deferred<never>();
    f.chainRead.mockImplementationOnce(() => { entered.resolve(); return answer.promise; });
    // The wait's wake signal, recorded as delivered: the wait must be woken by its own lookup's end
    // (true: read again at once), not by its periodic timer.
    const wakes: boolean[] = [], lookupEnded = f.workflow.lookupEnded.bind(f.workflow);
    const wakeSpy = vi.spyOn(f.workflow, "lookupEnded").mockImplementation((id: string) => {
      const ended = lookupEnded(id); return ended?.then((ready) => { wakes.push(ready); return ready; });
    });
    const waiting = call(TOOL_NAMES.sessionWaitExecutionResult, ids);
    await entered.promise;
    expect(f.chainRead).toHaveBeenCalledTimes(reads + 1);
    db.exec(writes === "release"
      ? "CREATE TRIGGER refuse_lookup_write BEFORE UPDATE OF lookup_pending ON live_request_authority WHEN NEW.lookup_pending=0 BEGIN SELECT RAISE(ABORT,'PRIVATE-RELEASE'); END"
      : "CREATE TRIGGER refuse_lookup_write BEFORE UPDATE OF observation_json ON review_requests BEGIN SELECT RAISE(ABORT,'PRIVATE-OBSERVATION'); END");
    // Writes work again from the moment the refusal is reported.
    f.logger.error.mockImplementation((_message: string, meta?: { stage?: string }) => {
      if (meta?.stage === "callback_record") db.exec("DROP TRIGGER IF EXISTS refuse_lookup_write");
    });
    answer.reject(Object.assign(new Error("PRIVATE-NODE-MISSING"), { code: "NOT_FOUND" }));
    const result = data(await waiting);
    wakeSpy.mockRestore();
    expect(f.logger.error).toHaveBeenCalledWith("Wallet operation failed", { stage: "callback_record" });
    // Exactly one wake, from the lookup's end with its record still outstanding.
    expect(wakes).toEqual([true]);
    expect(result).toMatchObject({ waitOutcome: "local_record_saved", requestStatus: "awaiting_chain_result", requestProgress: "in_progress",
      statusCategory: "awaiting_chain_result" });
    expect(result.request).toMatchObject(writes === "release" ? { lastObservation: { kind: "not_found" } } : { lookupFailure: { reason: "result_not_saved" } });
    expect(f.run(() => f.records.authority(attemptId)?.lookup_pending)).toBe(0);
    // No lookup other than the wait's own first one.
    expect(f.chainRead).toHaveBeenCalledTimes(reads + 1);
    expect(JSON.stringify(result)).not.toMatch(/PRIVATE-/);
    // Paired control: the next independent read may start the eligible automatic check.
    f.logger.error.mockReset();
    data(await call(TOOL_NAMES.sessionGetReviewStatus, ids));
    await vi.waitFor(() => expect(f.run(() => f.records.request(attemptId)?.requestStatus)).toBe("completed"));
    expect(f.chainRead).toHaveBeenCalledTimes(reads + 2);
    expect(f.sign).toHaveBeenCalledOnce(); expect(f.submit).toHaveBeenCalledOnce();
  } finally { db.exec("DROP TRIGGER IF EXISTS refuse_lookup_write"); db.close(); }
});

it.each([TOOL_NAMES.sessionGetReviewStatus, TOOL_NAMES.sessionGetExecutionResult,
  TOOL_NAMES.sessionWaitExecutionResult, CARD_TOOLS.read])("returns a typed current-state conflict through %s without repeating verification", async (name) => {
  const { f, call } = await harness(), { connection } = await f.approve(), ready = await f.prepare(connection.connectionId);
  const inspect = f.sessions.inspectReview.bind(f.sessions);
  const reads = vi.spyOn(f.sessions, "inspectReview").mockImplementationOnce(async (...args) => {
    const candidate = await inspect(...args);
    const db = new Database(join(f.directory, "activity.sqlite"));
    try { db.prepare("UPDATE live_review_sessions SET revision=revision+1 WHERE id=?").run(ready.session.id); }
    finally { db.close(); }
    return candidate;
  });
  const result = await call(name, name === CARD_TOOLS.read ? { cardId: ready.card.snapshot.cardId, permission: ready.card.permission } :
    { reviewSessionId: ready.session.id });
  expect(result.isError).toBe(true);
  const content = (result.content as { type: string; text?: string }[]).find(item => item.type === "text")!;
  expect(JSON.parse(content.text!)).toMatchObject({ ok: false, error: { kind: "invalid_session_transition",
    details: { reason: "review_changed_during_verification", message: "The review changed while it was being checked." } } });
  expect(reads).toHaveBeenCalledOnce();
  expect(f.sign).not.toHaveBeenCalled(); expect(f.submit).not.toHaveBeenCalled();
});

// Use public creation for each review: no test-only reopening of a consumed card.
async function openProductReview(h: Awaited<ReturnType<typeof harness>>) {
  const created = await h.call(TOOL_NAMES.actionStartReview, { intent: { type: "swap", protocol: "deep",
    from: { symbol: "SUI", amount: "1" }, to: { symbol: "USDC" }, maxSlippageBps: 50 } });
  // Public creation uses wall time; advance the controlled external-source clock
  // before any reads or transitions so history never predates session creation.
  h.f.advance(Math.max(0, Date.now() - h.f.now().getTime()));
  const id = String(data(created).reviewSessionId), ref = cardReferenceSchema.parse(created._meta?.[CARD_METADATA_KEY]);
  const read = async () => cardSnapshotSchema.parse(data(await h.call(CARD_TOOLS.read, ref)));
  const act = async (input: Record<string, unknown>) => {
    const current = await read();
    const bound = ["prepare_review", "request_signature"].includes(String(input.action))
      ? { walletRunId: (current.data as { walletAvailability?: { walletRunId: string } }).walletAvailability?.walletRunId ?? h.f.runtime.runId, ...input } : input;
    return h.call(CARD_TOOLS.act, { ...ref, revision: current.revision, input: bound });
  };
  return { id, ref, read, act };
}
async function prepareProductReview(h: Awaited<ReturnType<typeof harness>>, connectionId: string) {
  const review = await openProductReview(h);
  data(await review.act({ action: "prepare_review", connectionId, account: h.f.account, reviewRevision: 0 }));
  await vi.waitFor(() => expect(h.f.run(() => h.f.sessions.readReviewSession(review.id)?.status)).toBe("ready_for_wallet_review"));
  return review;
}

// The synthetic node returns a VALIDITY expiration with an active proposer list;
// the real SDK resolver writes it into the transaction. Preparation, SQLite
// storage, the card read, the saved card resource and the status tool are product
// code over the same stored review.
it.each([false, true])("prepares, stores and re-reads one Validity review through the card and session tools (address-balance gas: %s)", async (addressBalance) => {
  const h = await harness(true, false, undefined, { addressBalance,
    nodeExpiration: validityExpiration({ chain: BUILD_CHAIN, allowedProposers: { epoch: 1n, proposers: [0, 3] } }) });
  const { f, call, client } = h, { connection } = await f.approve();
  const review = await prepareProductReview(h, connection.connectionId);
  const status = data(await call(TOOL_NAMES.sessionGetReviewStatus, { reviewSessionId: review.id }));
  const plan = status.plans[0];
  // The pre-signing handoff check: re-verified stored bytes, artifacts and digest.
  const material = await f.run(() => f.sessions.prepareReviewedTransaction(review.id, plan.id, f.account, f.now()));
  const digest = material.reviewedTransactionDigest;
  expect(Transaction.from(material.transactionBytesBase64).getData().expiration).toEqual({ $kind: "Validity", Validity: {
    chain: BUILD_CHAIN, minEpoch: "1", maxEpoch: "2", nonce: 7, minTimestamp: null, maxTimestamp: null, allowedProposers: { epoch: "1", proposers: [0, 3] } } });
  expect(material.artifacts.transactionObjectOwnership?.funding).toMatchObject({ gasMode: addressBalance ? "address_balance" : "coin_objects",
    observedEpoch: "1", expiration: { kind: "validity", chain: BUILD_CHAIN, minEpoch: "1", maxEpoch: "2", nonce: 7, allowedProposers: { epoch: "1", proposers: [0, 3] } } });
  expect(status).toMatchObject({ reviewSessionId: review.id, status: "ready_for_wallet_review", account: f.account,
    reviewState: { planId: plan.id, account: f.account, transactionReviewData: { reviewedTransactionDigest: digest } } });
  const reviewed = status.reviewState.transactionReviewData;
  // The one-SUI fixture quotes 123456789 raw USDC. The minimum subtracts
  // floor(123456789 * 50 / 10000), independent of the card projection.
  expect(status.reviewState.humanReadableReview.assetFlow.outgoing).toEqual([
    expect.objectContaining({ role: "input", rawAmount: "1000000000" })
  ]);
  expect(reviewed.rawQuantities).toEqual(expect.arrayContaining([
    expect.objectContaining({ role: "expected_output", rawAmount: "123456789" }),
    expect.objectContaining({ role: "minimum_output", rawAmount: "122839506" })
  ]));
  expect(reviewed.slippageOrMinOut).toMatchObject({ status: "required_and_verified", maxSlippageBps: 50, minOutRaw: "122839506" });
  const card = await review.read();
  const saved = await f.run(() => client.readResource({ uri: CARD_RESOURCE_PREFIX + review.ref.cardId }));
  expect(JSON.stringify(saved)).not.toContain(review.ref.permission);
  for (const snapshot of [card, JSON.parse((saved.contents[0] as { text: string }).text)]) {
    const view = (snapshot.data as any).review;
    expect(view).toMatchObject({ reviewSessionId: review.id, account: f.account, reviewRevision: status.reviewRevision,
      status: "ready_for_wallet_review", plan: { id: plan.id } });
    expect(view.state.transactionReviewData.reviewedTransactionDigest).toBe(digest);
    expect(view.state.transactionReviewData.rawQuantities).toEqual(reviewed.rawQuantities);
    expect(view.state.transactionReviewData.slippageOrMinOut).toEqual(reviewed.slippageOrMinOut);
    expect((snapshot.data as any).allowedActions).toContain("request_signature");
    expect(findForbiddenMcpFields(snapshot)).toEqual([]);
  }
  expect(findForbiddenMcpFields(status)).toEqual([]);
  expect(JSON.stringify(status)).not.toContain(material.transactionBytesBase64);
  // Past the review's quote expiry the same stored review is no longer signable.
  f.advance(Date.parse(status.reviewState.humanReadableReview.freshness.expiresAt) - f.now().getTime() + 1);
  expect(((await review.read()).data as any)).toMatchObject({ review: { status: "refresh_required" } });
  expect(((await review.read()).data as any).allowedActions).not.toContain("request_signature");
  expect(data(await call(TOOL_NAMES.sessionGetReviewStatus, { reviewSessionId: review.id })).status).toBe("refresh_required");
  await expect(f.run(() => f.sessions.prepareReviewedTransaction(review.id, plan.id, f.account, f.now()))).rejects.toThrow();
  expect(f.sign).not.toHaveBeenCalled(); expect(f.submit).not.toHaveBeenCalled();
});

it("keeps an old Review bound to the disconnected wallet while a new Review uses the reconnected wallet", async () => {
  const h = await harness(), { f, call } = h, { connection } = await f.approve();
  const review = await prepareProductReview(h, connection.connectionId), before = f.run(() => f.sessions.readReviewSession(review.id))!;
  const manage = await f.createDisconnection();
  await f.act(manage, { action: "disconnect", connectionId: connection.connectionId });
  await vi.waitFor(() => expect(f.run(() => f.records.connection(connection.connectionId)?.connection.status)).toBe("disconnected"));
  const other = '0x' + 'e'.repeat(64);
  const next = await f.connectSession({ topic: "replacement-account", grants: suiGrants([other]), expiresAt: connection.expiresAt });
  f.setSourceAccount(other);
  const old = (await review.read()).data as any;
  expect(old.review.account).toBe(f.account); expect(f.run(() => f.sessions.readReviewSession(review.id)?.walletConnectionId)).toBe(connection.connectionId);
  expect(old.allowedActions).not.toContain("prepare_review"); expect(old.allowedActions).not.toContain("request_signature");
  for (const action of ["prepare_review", "request_signature"]) {
    expect((await review.act({ action, connectionId: next.connection.connectionId, account: other, reviewRevision: before.reviewRevision })).isError).toBe(true);
  }
  const history = data(await call(TOOL_NAMES.readGetReviewSessionDetail, { reviewSessionId: review.id, account: f.account }));
  expect(history.session.account).toBe(f.account);
  const fresh = await openProductReview(h);
  data(await fresh.act({ action: "prepare_review", connectionId: next.connection.connectionId, account: other, reviewRevision: 0 }));
  await vi.waitFor(() => expect(f.run(() => f.sessions.readReviewSession(fresh.id))).toMatchObject({ account: other, status: "ready_for_wallet_review" }));
  expect(f.sign).not.toHaveBeenCalled(); expect(f.submit).not.toHaveBeenCalled();
});

it("retains a failed preparation message and permits a retry only against the same fixed connection", async () => {
  const h = await harness(), { f } = h, { connection } = await f.approve(), review = await prepareProductReview(h, connection.connectionId);
  const before = f.run(() => f.sessions.readReviewSession(review.id))!;
  vi.mocked(f.sessions.recordWalletConnected).mockRejectedValueOnce(new Error("Synthetic preparation source failure"));
  data(await review.act({ action: "prepare_review", connectionId: connection.connectionId, account: f.account, reviewRevision: before.reviewRevision }));
  await vi.waitFor(() => expect(f.run(() => f.sessions.readReviewSession(review.id)?.preparationError)).toBeDefined());
  const current = (await review.read()).data as any;
  expect(current.review.error).toContain("Earlier review message:");
  data(await review.act({ action: "prepare_review", connectionId: connection.connectionId, account: f.account, reviewRevision: before.reviewRevision }));
  await vi.waitFor(() => expect(f.run(() => f.sessions.readReviewSession(review.id)?.reviewRevision)).toBe(before.reviewRevision + 1));
  expect(((await review.read()).data as any).review.error).toBeUndefined();
  expect(f.sign).not.toHaveBeenCalled(); expect(f.submit).not.toHaveBeenCalled();
});



it.each(["user_stop", "chain_event", "account_change", "session_delete", "disconnect"] as const)("records the true %s cause before submission and keeps it after later events", async (origin) => {
  const h = await harness(), { f, call } = h, { connection } = await f.approve(), review = await prepareProductReview(h, connection.connectionId);
  const pending = deferred<{ transactionBytes: string; signature: string }>(), signed = deferred<{ transactionBytes: string; signature: string }>();
  const sign = f.sign.getMockImplementation()!;
  f.sign.mockImplementationOnce(async (input) => { signed.resolve(await sign(input)); return pending.promise; });
  data(await review.act({ action: "request_signature", connectionId: connection.connectionId, account: f.account, reviewRevision: 1 }));
  const signature = await signed.promise;
  let finishDisconnect: ReturnType<typeof deferred<void>> | undefined;
  if (origin === "user_stop") data(await review.act({ action: "stop_waiting" }));
  else if (origin === "disconnect") {
    finishDisconnect = deferred<void>(); vi.mocked(f.transport.disconnect).mockImplementationOnce(() => finishDisconnect!.promise);
    const created = await call(TOOL_NAMES.sessionOpenWalletDisconnectionCard);
    data(await call(CARD_TOOLS.act, { ...cardReferenceSchema.parse(created._meta?.[CARD_METADATA_KEY]), revision: cardSnapshotSchema.parse(data(created)).revision,
      input: f.connectionInput({ snapshot: cardSnapshotSchema.parse(data(created)) }, { action: "disconnect", connectionId: connection.connectionId }) }));
  } else if (origin === "session_delete") f.notify();
  else f.notify({ topic: "fixture-topic", grants: suiGrants(origin === "account_change" ? [`0x${"d".repeat(64)}`] : [f.account], ["sui_signTransaction"]), expiresAt: connection.expiresAt }, origin === "chain_event" ? ["sui:mainnet"] : undefined);
  const expected = origin === "user_stop" ? "User stopped waiting before submission." : origin === "disconnect"
    ? "Wallet disconnection was requested before submission. Nothing was submitted."
    : "The wallet connection changed or became unavailable before submission. Nothing was submitted.";
  const request = f.run(() => f.records.currentRequest(review.id))!;
  expect(request).toMatchObject({ requestStatus: "stopped", reason: expected });
  expect(f.run(() => f.records.authority(request.attemptId))).toMatchObject({ can_submit: 0, sdk_pending: 1 });
  expect(() => f.run(() => f.localData.assertReplacementAllowed(f.now()))).toThrow(expect.objectContaining({ details: { reason: "wallet_request_unsettled" } }));
  const history = data(await call(TOOL_NAMES.readGetReviewSessionDetail, { reviewSessionId: review.id, account: f.account }));
  expect(history.request.reason).toBe(expected);
  expect(data(await call(TOOL_NAMES.sessionGetExecutionResult, { reviewSessionId: review.id })).request.reason).toBe(expected);
  expect((await review.read()).data).toMatchObject({ request: { reason: expected } });
  f.notify(); f.notify(); // Neither a duplicate nor a later different origin can rewrite the terminal fact.
  expect(f.run(() => f.records.request(request.attemptId))).toEqual(request);
  expect(data(await call(TOOL_NAMES.readGetReviewSessionDetail, { reviewSessionId: review.id, account: f.account }))).toEqual(history);
  finishDisconnect?.resolve(); pending.resolve(signature);
  await vi.waitFor(() => expect(f.run(() => f.records.authority(request.attemptId)?.sdk_pending)).toBe(0));
  const backup = await f.run(() => f.localData.exportLocalData(f.now()));
  expect(backup.data.reviewRequests.find((item) => item.attempt_id === request.attemptId)?.reason).toBe(expected);
  expect(f.sign).toHaveBeenCalledOnce(); expect(f.submit).not.toHaveBeenCalled(); expect(f.chainRead).not.toHaveBeenCalled();
});

it.each(["submitting", "awaiting_chain_result"] as const)("preserves same-digest observation after wallet updates and disconnect during %s", async (stage) => {
  const h = await harness(), { f, call } = h, { connection } = await f.approve(), review = await prepareProductReview(h, connection.connectionId);
  const submit = deferred<object>(), chain = deferred<Awaited<ReturnType<typeof f.chainRead>>>(), originalRead = f.chainRead.getMockImplementation()!;
  if (stage === "submitting") f.submit.mockImplementationOnce(() => submit.promise);
  else f.chainRead.mockRejectedValueOnce(Object.assign(new Error("Not yet found"), { name: "TimeoutError" }));
  data(await review.act({ action: "request_signature", connectionId: connection.connectionId, account: f.account, reviewRevision: 1 }));
  await vi.waitFor(() => {
    expect(f.run(() => f.records.currentRequest(review.id)?.requestStatus)).toBe(stage);
    if (stage === "awaiting_chain_result") expect(f.run(() => f.records.authority(f.records.currentRequest(review.id)!.attemptId)?.lookup_pending)).toBe(0);
  });
  const request = f.run(() => f.records.currentRequest(review.id))!, authority = f.run(() => f.records.authority(request.attemptId))!;
  f.chainRead.mockImplementation(() => chain.promise);
  f.notify({ topic: "fixture-topic", grants: suiGrants([f.account], ["sui_signTransaction"]), expiresAt: new Date(Date.parse(connection.expiresAt) + 1000).toISOString() });
  const disconnecting = deferred<void>(); vi.mocked(f.transport.disconnect).mockImplementationOnce(() => disconnecting.promise);
  const connectCard = await call(TOOL_NAMES.sessionOpenWalletDisconnectionCard);
  data(await call(CARD_TOOLS.act, { ...cardReferenceSchema.parse(connectCard._meta?.[CARD_METADATA_KEY]), revision: cardSnapshotSchema.parse(data(connectCard)).revision,
    input: f.connectionInput({ snapshot: cardSnapshotSchema.parse(data(connectCard)) }, { action: "disconnect", connectionId: connection.connectionId }) }));
  expect(f.run(() => f.records.authority(request.attemptId))).toEqual(authority);
  expect(f.run(() => f.records.busyForAccount(f.account, f.now()))).toBe(true);
  expect(() => f.run(() => f.localData.assertReplacementAllowed(f.now()))).toThrow(expect.objectContaining({ details: { reason: "wallet_request_unsettled" } }));
  f.notify(); disconnecting.resolve();
  if (stage === "submitting") submit.resolve({});
  else expect((await review.read()).data).toMatchObject({ observe: true, observationStopped: false });
  await vi.waitFor(() => expect(f.chainRead).toHaveBeenCalledTimes(stage === "submitting" ? 1 : 2));
  expect(f.run(() => f.records.authority(request.attemptId))).toMatchObject({ submit_pending: 0, lookup_pending: 1, observation_stopped: 0 });
  const waiting = data(await call(TOOL_NAMES.sessionWaitExecutionResult, { reviewSessionId: review.id, timeoutMs: 1 }));
  expect(waiting.waitOutcome).toBe("timed_out");
  expect(waiting.request.attemptId).toBe(request.attemptId);
  chain.resolve(await originalRead());
  await vi.waitFor(() => expect(f.run(() => f.records.request(request.attemptId)?.requestStatus)).toBe("completed"));
  expect(data(await call(TOOL_NAMES.sessionGetExecutionResult, { reviewSessionId: review.id })).executionResult.status).toBe("success");
  expect((await review.read()).data).toMatchObject({ observe: false, request: { attemptId: request.attemptId, requestStatus: "completed" } });
  expect(f.sign).toHaveBeenCalledOnce(); expect(f.submit).toHaveBeenCalledOnce();
});

it("ends the stopped card and permits same-digest observation only through a new management card", async () => {
  const h = await harness(), { f, call } = h, { connection } = await f.approve(), review = await prepareProductReview(h, connection.connectionId);
  const submit = deferred<object>(); f.submit.mockImplementationOnce(() => submit.promise);
  const receipt = f.chainRead.getMockImplementation()!;
  f.chainRead.mockRejectedValue(Object.assign(new Error("Not yet found"), { name: "TimeoutError" }));
  data(await review.act({ action: "request_signature", connectionId: connection.connectionId, account: f.account, reviewRevision: 1 }));
  await vi.waitFor(() => expect(f.submit).toHaveBeenCalledOnce());
  await review.read();
  await vi.waitFor(() => {
    const request = f.run(() => f.records.currentRequest(review.id))!;
    expect(request.lastObservation?.kind).toBe("wait_timed_out");
    expect(f.run(() => f.records.authority(request.attemptId)?.lookup_pending)).toBe(0);
  });
  data(await review.act({ action: "stop_waiting" }));
  f.notify({ topic: "fixture-topic", grants: suiGrants([f.account], ["sui_signTransaction"]), expiresAt: new Date(Date.parse(connection.expiresAt) + 1000).toISOString() });
  submit.resolve({});
  await vi.waitFor(() => expect(f.run(() => f.records.currentRequest(review.id)?.requestStatus)).toBe("awaiting_chain_result"));
  const readsBeforeStoppedRead = f.chainRead.mock.calls.length;
  const stopped = await review.read();
  expect(stopped).toMatchObject({ state: "closed", reason: "cancelled", data: { observe: false, observationStopped: true, allowedActions: [] } });
  expect((await review.act({ action: "read_result" })).isError).toBe(true);
  expect(f.chainRead).toHaveBeenCalledTimes(readsBeforeStoppedRead);
  f.chainRead.mockImplementation(receipt);
  const request = f.run(() => f.records.currentRequest(review.id))!;
  const opened = await call(TOOL_NAMES.sessionOpenReviewManagement, { reviewSessionId: review.id, attemptId: request.attemptId });
  const ref = cardReferenceSchema.parse(opened._meta?.[CARD_METADATA_KEY]);
  const current = cardSnapshotSchema.parse(data(await call(CARD_TOOLS.read, ref)));
  data(await call(CARD_TOOLS.act, { ...ref, revision: current.revision, input: { action: "read_result" } }));
  await vi.waitFor(() => expect(f.run(() => f.records.currentRequest(review.id)?.requestStatus)).toBe("completed"));
  expect(f.chainRead).toHaveBeenCalledTimes(readsBeforeStoppedRead + 1); expect(f.submit).toHaveBeenCalledOnce();
  expect(await review.read()).toEqual(stopped);
});

it.each(["request_update", "activity_insert"] as const)("recovers the submitted digest after %s fails without losing replacement protection", async (failure) => {
  const h = await harness(), { f, call } = h, { connection } = await f.approve(), review = await openProductReview(h);
  data(await review.act({ action: "prepare_review", connectionId: connection.connectionId, account: f.account, reviewRevision: 0 }));
  await vi.waitFor(() => expect(f.run(() => f.sessions.readReviewSession(review.id)?.reviewRevision)).toBe(1));
  const db = new Database(join(f.directory, "activity.sqlite")), receipt = f.chainRead.getMockImplementation()!;
  f.chainRead.mockRejectedValue(Object.assign(new Error("Not found"), { name: "TimeoutError" }));
  try {
    db.exec(failure === "request_update"
      ? "CREATE TRIGGER reject_finish BEFORE UPDATE ON review_requests WHEN NEW.request_status='awaiting_chain_result' BEGIN SELECT RAISE(ABORT,'PRIVATE-FINISH'); END"
      : "CREATE TRIGGER reject_finish BEFORE INSERT ON review_status_transitions WHEN NEW.to_status='awaiting_chain_result' BEGIN SELECT RAISE(ABORT,'PRIVATE-FINISH'); END");
    data(await review.act({ action: "request_signature", connectionId: connection.connectionId, account: f.account, reviewRevision: 1 }));
    await vi.waitFor(() => expect(f.logger.error).toHaveBeenCalledWith("Wallet operation failed", { stage: "submission_record" }));
    const request = f.run(() => f.records.currentRequest(review.id))!;
    expect(request.requestStatus).toBe("submitting");
    expect(f.run(() => f.records.authority(request.attemptId))).toMatchObject({ sdk_pending: 0, submit_pending: 0, lookup_pending: 0 });
    expect(f.run(() => f.records.busyForAccount(f.account, f.now()))).toBe(true);
    expect(f.run(() => f.activity.createSessionRecordStore().hasUnsettledRequest(review.id, f.now()))).toBe(true);
    const backup = await f.run(() => f.localData.exportLocalData(f.now()));
    expect(() => f.run(() => f.localData.assertReplacementAllowed(f.now()))).toThrow(expect.objectContaining({ details: { reason: "wallet_request_unsettled" } }));
    await expect(f.run(() => confirmLocalRecords(f, f.localData, backup))).rejects.toThrow();
    db.exec("DROP TRIGGER reject_finish"); f.chainRead.mockImplementation(receipt);
    const result = data(await call(TOOL_NAMES.sessionGetExecutionResult, { reviewSessionId: review.id }));
    expect(result).toMatchObject({ requestStatus: "completed", attemptId: request.attemptId,
      executionResult: { txDigest: request.transactionDigest, status: "success" } });
    expect(result).not.toHaveProperty("hasReviewInput");
    const summary = data(await call(TOOL_NAMES.readSummarizeReviewFunnel, { account: f.account })).summary;
    expect(summary).toMatchObject({ total: 1, everAwaitedChainResult: 0, executionStatusCounts: { success: 1, failure: 0 } });
    expect(summary.requestStatusCounts).toContainEqual({ requestStatus: "completed", count: 1 });
    const detail = data(await call(TOOL_NAMES.readGetReviewSessionDetail, { reviewSessionId: review.id, account: f.account }));
    expect(detail.transitions.filter((t: { toStatus?: string }) => t.toStatus === "awaiting_chain_result")).toHaveLength(0);
    expect(detail.request?.execution?.txDigest).toBe(request.transactionDigest);
    const listed = data(await call(TOOL_NAMES.readListReviewActivity, { account: f.account, requestStatus: "completed" }));
    expect(listed.activities).toHaveLength(1);
    expect(f.submit).toHaveBeenCalledOnce(); expect(f.sign).toHaveBeenCalledOnce();
  } finally { db.exec("DROP TRIGGER IF EXISTS reject_finish"); db.close(); }
});

it("lists live input and work, excluding cancelled and independently expired input before the limit", async () => {
  const h = await harness(), { f, call } = h, { connection } = await f.approve();
  const live = await openProductReview(h), cancelled: string[] = [];
  for (let i = 0; i < 6; i++) {
    const review = await openProductReview(h); cancelled.push(review.id);
    if (i === 0) {
      data(await review.act({ action: "prepare_review", connectionId: connection.connectionId, account: f.account, reviewRevision: 0 }));
      await vi.waitFor(() => expect(f.run(() => f.sessions.readReviewSession(review.id)?.reviewRevision)).toBe(1));
    }
    data(await review.act({ action: "cancel" }));
    expect(await review.read()).toMatchObject({ state: "closed", reason: "cancelled", data: { allowedActions: [] } });
  }
  const closedProposal = data(await call(TOOL_NAMES.actionCreateProposalReview, { proposal: {
    type: "payment", id: "history", source: { kind: "user", name: "Fixture" }, network: "sui:mainnet",
    createdAt: f.now().toISOString(), purpose: "Proposed payment",
    payment: { amount: { symbol: "SUI", amountDisplay: "1", amountKind: "display_proposal" }, recipient: { address: f.account } }
  } }));
  expect(closedProposal.card.state).toBe("closed");
  const expiring = await openProductReview(h), db = new Database(join(f.directory, "activity.sqlite"));
  const inspections = vi.spyOn(f.sessions, "inspectReview");
  try {
    // Only the input expires; the review evidence remains a valid stored fact.
    db.prepare("UPDATE live_read_cards SET expires_at=?,revision=revision+1 WHERE id=?").run(f.now().toISOString(), expiring.ref.cardId);
    const overview = data(await call(TOOL_NAMES.sessionGetInteractionStatus)).pendingReviewSessions;
    expect(overview.truncated).toBe(false); expect(overview.items.map((r: any) => r.reviewSessionId)).toEqual([live.id]);
    expect(inspections.mock.calls.map(([id]) => id)).not.toContain(closedProposal.reviewSessionId);
    // The confirmed fixed account is bound at creation; that binding grants no
    // preparation and the expired input stays unprepared.
    expect(f.run(() => f.sessions.readReviewSession(expiring.id))).toMatchObject({ status: "wallet_connected", account: f.account, reviewRevision: 0 });
    for (const id of cancelled) expect(f.run(() => f.sessions.readReviewSession(id))).toBeDefined();
    data(await live.act({ action: "prepare_review", connectionId: connection.connectionId, account: f.account, reviewRevision: 0 }));
    await vi.waitFor(() => expect(f.run(() => f.sessions.readReviewSession(live.id)?.reviewRevision)).toBe(1));
    const pending = deferred<{ transactionBytes: string; signature: string }>(); f.sign.mockImplementationOnce(() => pending.promise);
    data(await live.act({ action: "request_signature", connectionId: connection.connectionId, account: f.account, reviewRevision: 1 }));
    expect(data(await call(TOOL_NAMES.sessionGetInteractionStatus)).pendingReviewSessions.items)
      .toContainEqual(expect.objectContaining({ reviewSessionId: live.id, requestStatus: "awaiting_signature" }));
    pending.reject(new Error("Dismissed"));
    await vi.waitFor(() => expect(f.run(() => f.records.currentRequest(live.id)?.requestStatus)).toBe("request_failed"));
    expect(data(await call(TOOL_NAMES.sessionGetInteractionStatus)).pendingReviewSessions.items).toEqual([]);
    expect(f.submit).not.toHaveBeenCalled();
  } finally { inspections.mockRestore(); db.close(); }
});

it("settles an ended preparation after storage recovers, without restarting its sources", async () => {
  const h = await harness(), { f, call } = h, { connection } = await f.approve(), review = await openProductReview(h);
  const gate = deferred<void>(), quote = f.quote.getMockImplementation()!;
  f.quote.mockImplementationOnce(async () => { await gate.promise; return quote(); });
  data(await review.act({ action: "prepare_review", connectionId: connection.connectionId, account: f.account, reviewRevision: 0 }));
  expect((await review.read()).data).toMatchObject({ review: { preparing: true }, progress: { status: "waiting" } });
  expect(data(await call(TOOL_NAMES.sessionGetInteractionStatus)).pendingReviewSessions.items)
    .toContainEqual(expect.objectContaining({ reviewSessionId: review.id }));
  const db = new Database(join(f.directory, "activity.sqlite"));
  try {
    db.exec("CREATE TRIGGER reject_prepared BEFORE UPDATE OF preparation_id ON live_review_sessions WHEN OLD.preparation_id IS NOT NULL AND NEW.preparation_id IS NULL BEGIN SELECT RAISE(ABORT,'PRIVATE-PREPARED'); END");
    gate.resolve();
    await vi.waitFor(() => expect(f.logger.error).toHaveBeenCalledWith("Wallet operation failed", { stage: "review_computation" }));
    expect(f.run(() => f.sessions.readReviewSession(review.id)?.preparationId)).toBeDefined();
    expect((await call(CARD_TOOLS.read, review.ref)).isError).toBe(true);
    db.exec("DROP TRIGGER reject_prepared");
    const recovered = await review.read();
    expect(recovered.data).toMatchObject({ review: { preparing: false, error: expect.stringContaining("could not be completed") },
      allowedActions: ["cancel", "prepare_review"] });
    const before = await f.run(() => f.activity.getReviewSessionDetail({ reviewSessionId: review.id, account: f.account }));
    await review.read(); await call(TOOL_NAMES.sessionGetReviewStatus, { reviewSessionId: review.id });
    const after = await f.run(() => f.activity.getReviewSessionDetail({ reviewSessionId: review.id, account: f.account }));
    expect(after.transitions).toEqual(before.transitions); expect(f.quote).toHaveBeenCalledOnce();
    data(await review.act({ action: "prepare_review", connectionId: connection.connectionId, account: f.account, reviewRevision: 0 }));
    await vi.waitFor(() => expect(f.run(() => f.sessions.readReviewSession(review.id)?.reviewRevision)).toBe(1));
    expect(f.quote).toHaveBeenCalledTimes(2); expect(f.sign).not.toHaveBeenCalled(); expect(f.submit).not.toHaveBeenCalled();
  } finally { gate.resolve(); db.exec("DROP TRIGGER IF EXISTS reject_prepared"); db.close(); }
});

it.each(["absent", "retained", "unavailable"] as const)("recovers a stored disconnect with %s SDK state through ordinary reads", async (sdkState) => {
  const { f, call } = await harness(), { connection } = await f.approve();
  const created = await call(TOOL_NAMES.sessionOpenWalletDisconnectionCard), ref = cardReferenceSchema.parse(created._meta?.[CARD_METADATA_KEY]);
  const gate = deferred<void>(), disconnect = f.transport.disconnect, performDisconnect = vi.mocked(f.transport.disconnect).getMockImplementation()!;
  vi.mocked(disconnect).mockImplementationOnce(async () => {
    await gate.promise;
    if (sdkState === "absent") await performDisconnect("fixture-topic");
    if (sdkState === "retained") throw new Error("Remote disconnect failed");
  });
  const action = await call(CARD_TOOLS.act, { ...ref, revision: data(created).revision, input: f.connectionInput({ snapshot: cardSnapshotSchema.parse(data(created)) }, { action: "disconnect", connectionId: connection.connectionId }) }); data(action);
  const db = new Database(join(f.directory, "activity.sqlite"));
  try {
    db.exec("CREATE TRIGGER reject_disconnected BEFORE UPDATE OF status ON live_wallet_connections BEGIN SELECT RAISE(ABORT,'PRIVATE-DISCONNECT'); END");
    // A failed session event disables the SDK path; undefined then is not evidence of absence.
    if (sdkState === "unavailable") f.notify();
    gate.resolve();
    await vi.waitFor(() => expect(f.logger.error).toHaveBeenCalledWith("Wallet operation failed", { stage: "disconnection" }));
    expect(f.run(() => f.records.connection(connection.connectionId)?.sdkPending)).toBe(false);
    db.exec("DROP TRIGGER reject_disconnected");
    const result = data(await call(TOOL_NAMES.sessionGetWalletConnectionCard, { cardId: ref.cardId }));
    expect(result.card.state).toBe("closed");
    const expected = sdkState === "absent" ? "disconnected" : "failed";
    expect(f.run(() => f.records.currentConnection()?.connection.status)).toBe(expected);
    expect(result.operation.status).toMatch(expected === "disconnected" ? /completed/ : /failed|stopped/);
    expect(data(await call(TOOL_NAMES.sessionWaitWalletConnectionCard, { cardId: ref.cardId, timeoutMs: 1 })).waitOutcome).toBe("status_reached");
    expect(data(await call(TOOL_NAMES.sessionGetInteractionStatus)).pendingWalletConnections.items).toEqual([]);
    expect(f.run(() => f.records.pendingDisconnect(connection.connectionId))).toBeUndefined();
    expect(disconnect).toHaveBeenCalledOnce();
  } finally { gate.resolve(); db.exec("DROP TRIGGER IF EXISTS reject_disconnected"); db.close(); }
});

it.each(["network", "signature_record", "submission_admission"] as const)("reports %s failure without inventing a wallet mismatch or discarding committed facts", async (stage) => {
  const h = await harness(), { f, call } = h, { connection } = await f.approve();
  const review = await prepareProductReview(h, connection.connectionId);
  const db = new Database(join(f.directory, "activity.sqlite"));
  try {
    // The network check advances the fixture clock, so a verification time and
    // a later submission-admission time are distinguishable.
    f.advance(3000);
    const verifiedAt = f.now().toISOString();
    f.verifyNetwork.mockImplementationOnce(async () => {
      f.advance(2000);
      if (stage === "network") throw new Error("PRIVATE-RPC-DETAIL");
    });
    if (stage !== "network") db.exec(stage === "signature_record"
      ? "CREATE TRIGGER reject_verification BEFORE INSERT ON review_status_transitions WHEN NEW.event='signature_verified' BEGIN SELECT RAISE(ABORT,'PRIVATE-SQLITE-DETAIL'); END"
      : "CREATE TRIGGER reject_verification BEFORE UPDATE ON review_requests WHEN NEW.request_status='submitting' BEGIN SELECT RAISE(ABORT,'PRIVATE-SQLITE-DETAIL'); END");
    data(await review.act({ action: "request_signature", connectionId: connection.connectionId, account: f.account, reviewRevision: 1 }));
    await vi.waitFor(() => {
      const request = f.run(() => f.records.currentRequest(review.id))!;
      expect(request.requestStatus).toBe("request_failed");
      expect(f.run(() => f.records.authority(request.attemptId))).toMatchObject({ can_submit: 0, sdk_pending: 0, submit_pending: 0 });
    });
    const reason = "Submission checks could not be completed. Nothing was submitted.";
    // Verification is stored before the network check, so a later network or
    // admission failure keeps it. A failed verification write stores neither
    // event nor time and starts no network check.
    const recorded = stage !== "signature_record";
    const expectedVerificationTime = recorded ? verifiedAt : undefined;
    const request = f.run(() => f.records.currentRequest(review.id))!;
    expect(request.reason).toBe(reason);
    expect(request.signatureVerifiedAt).toBe(expectedVerificationTime);
    expect(request.submissionAdmittedAt).toBeUndefined(); expect(request.execution).toBeUndefined();
    expect(f.verifyNetwork).toHaveBeenCalledTimes(recorded ? 1 : 0); expect(f.sign).toHaveBeenCalledOnce();
    expect(f.submit).not.toHaveBeenCalled(); expect(f.chainRead).not.toHaveBeenCalled();

    const result = data(await call(TOOL_NAMES.sessionGetExecutionResult, { reviewSessionId: review.id }));
    const detail = data(await call(TOOL_NAMES.readGetReviewSessionDetail, { reviewSessionId: review.id, account: f.account }));
    const card = await review.read(), backup = await f.run(() => f.localData.exportLocalData(f.now()));
    expect(result.request.reason).toBe(reason); expect(detail.request.reason).toBe(reason);
    expect(card.data).toMatchObject({ request: { attemptId: request.attemptId, reason } });
    expect(detail.transitions.filter((t: { event: string }) => t.event === "signature_verified"))
      .toHaveLength(recorded ? 1 : 0);
    expect(backup.data.reviewRequests.find((r) => r.attempt_id === request.attemptId))
      .toMatchObject({ reason, request_status: "request_failed", signature_verified_at: expectedVerificationTime ?? null, submission_admitted_at: null });
    expect(backup.data.reviewStatusTransitions.find((t) => t.attempt_id === request.attemptId && t.to_status === "request_failed")?.reason).toBe(reason);
    for (const privateText of ["PRIVATE-RPC-DETAIL", "PRIVATE-SQLITE-DETAIL"]) {
      expect(JSON.stringify({ result, detail, card, backup, logs: f.logger.error.mock.calls })).not.toContain(privateText);
    }
  } finally { db.exec("DROP TRIGGER IF EXISTS reject_verification"); db.close(); }
});


it.each(["disconnected", "expired", "unavailable", "cleared", "pending_disconnect", "sdk_missing", "different_account"] as const)("requires an explicit asset address after %s without losing stored context or results", async (condition) => {
  const accountReader = vi.fn(async ({ account }: { account: string }) => ({ status: "ok" as const, account,
    fetchedAt: "2026-09-27T00:00:00.000Z", name: null, balances: [], nfts: [], objectGroups: [], scannedObjects: 0, objectsTruncated: false }));
  const { f, call } = await harness(true, false, accountReader);
  const { connection } = await f.approve();
  const status = data(await call(TOOL_NAMES.sessionGetInteractionStatus));
  expect(status.assetReadAccount).toEqual({ status: "available", account: f.account });
  expect(status.connection).toEqual(expect.objectContaining({ connectionId: connection.connectionId, status: "connected" }));
  const saved = data(await call(CARD_TOOLS.account));
  expect(saved).toMatchObject({ state: "closed", reason: "completed", input: { account: f.account } });
  const gate = deferred<void>();
  if (condition === "disconnected") f.notify();
  if (condition === "sdk_missing") { vi.spyOn(f.transport, "session").mockReturnValue(undefined); f.observe(); }
  if (condition === "different_account") f.notify({ ...f.transport.session("fixture-topic")!, grants: suiGrants([`0x${"c".repeat(64)}`]) });
  if (condition === "expired") f.notify({ ...f.transport.session("fixture-topic")!, expiresAt: new Date(f.now().getTime() - 1).toISOString() });
  if (condition === "unavailable") { vi.spyOn(f.transport, "inspectAll").mockImplementation(() => { throw new Error("PRIVATE SDK ERROR"); }); f.observe(); }
  if (condition === "cleared") await f.run(() => seedReadAddressCleared(f.activity));
  if (condition === "pending_disconnect") {
    vi.mocked(f.transport.disconnect).mockImplementationOnce(async () => { await gate.promise; });
    const card = await f.createDisconnection(); await f.act(card, { action: "disconnect", connectionId: connection.connectionId });
  }
  try {
    const unavailable = data(await call(TOOL_NAMES.sessionGetInteractionStatus));
    expect(unavailable.assetReadAccount).toEqual({ status: "address_required", ...(condition === "cleared" ? { reason: "read_address_cleared" } : {}) });
    expect(unavailable.activeAccount.status).toBe(condition === "cleared" ? "none" : "set");
    expect(data(await call(CARD_TOOLS.account))).toMatchObject({ status: "input_required", field: "account" });
    expect(accountReader).toHaveBeenCalledTimes(1);
    const explicit = `0x${"b".repeat(64)}`;
    expect(data(await call(CARD_TOOLS.account, { account: explicit }))).toMatchObject({ state: "closed", data: { account: explicit } });
    expect(accountReader.mock.calls.map(([input]) => input.account)).toEqual([f.account, explicit]);
    expect((await f.run(() => f.cards.readSaved(saved.cardId))).data).toMatchObject({ account: f.account });
    expect(f.connect).toHaveBeenCalledOnce(); expect(f.sign).not.toHaveBeenCalled(); expect(f.submit).not.toHaveBeenCalled();
  } finally { gate.resolve(); }
});

it.each(["missing_session", "changed_accounts", "unavailable"] as const)("projects reviews from the same confirmed %s wallet observation", async (condition) => {
  const { f, call } = await harness();
  const { connection } = await f.approve(), ready = await f.prepare(connection.connectionId);
  const approved = f.transport.session("fixture-topic")!;
  // Public reads return the last confirmed snapshot without awaiting SDK I/O.
  // A subsequent SDK observation must invalidate every dependent projection.
  vi.spyOn(f.transport, "session").mockImplementation(() => {
    if (condition === "unavailable") throw new Error("PRIVATE SDK FAILURE");
    return condition === "missing_session" ? undefined : { ...approved, grants: suiGrants([`0x${"d".repeat(64)}`]) };
  });
  const previous = data(await call(TOOL_NAMES.sessionGetInteractionStatus));
  expect(previous.assetReadAccount).toEqual({ status: "available", account: f.account });
  f.observe();
  const status = data(await call(TOOL_NAMES.sessionGetInteractionStatus));
  const review = status.pendingReviewSessions.items.find((item: { reviewSessionId: string }) => item.reviewSessionId === ready.session.id);
  const stored = f.run(() => f.sessions.readReviewSession(ready.session.id))!;
  expect(review.status).toBe("refresh_required");
  expect(review.status).toBe(stored.status); expect(review.reviewRevision).toBe(stored.reviewRevision);
  expect(review.walletAvailability).toEqual(status.walletAvailability);
  if (condition !== "unavailable") {
    expect(review.reviewState.refreshReason).toBe("wallet_connection_changed");
    expect(review.reviewState.transactionReviewData).toBeUndefined();
  } else {
    expect(status.walletAvailability).toMatchObject({ status: "unavailable", reason: "wallet_state_unavailable" });
    expect(status.connection.status).toBe("connected"); // Last recorded, not confirmed absent.
  }
  expect(status.assetReadAccount).toEqual({ status: "address_required" });
  expect(JSON.stringify(status)).not.toContain("PRIVATE SDK FAILURE");
  expect(f.sign).not.toHaveBeenCalled(); expect(f.submit).not.toHaveBeenCalled();
});

it("removes a signature wait invalidated by a confirmed session observation without resubmission", async () => {
  const { f, call } = await harness(), { connection } = await f.approve(), ready = await f.prepare(connection.connectionId);
  const pending = deferred<{ transactionBytes: string; signature: string }>();
  f.sign.mockImplementationOnce(() => pending.promise);
  await f.act(ready.card, { action: "request_signature", connectionId: connection.connectionId, account: f.account, reviewRevision: 1 });
  await vi.waitFor(() => expect(f.sign).toHaveBeenCalledOnce());
  const request = f.run(() => f.records.currentRequest(ready.session.id))!;
  vi.spyOn(f.transport, "session").mockReturnValue(undefined); f.observe();
  try {
    const status = data(await call(TOOL_NAMES.sessionGetInteractionStatus));
    expect(f.run(() => f.records.request(request.attemptId))).toMatchObject({ requestStatus: "stopped",
      reason: "The wallet connection changed or became unavailable before submission. Nothing was submitted." });
    expect(status.pendingReviewSessions.items.some((item: { reviewSessionId: string }) => item.reviewSessionId === ready.session.id)).toBe(false);
    expect(f.run(() => f.records.authority(request.attemptId)?.can_submit)).toBe(0);
    expect(f.sign).toHaveBeenCalledOnce(); expect(f.submit).not.toHaveBeenCalled();
  } finally {
    pending.reject(new Error("Fixture wallet ended"));
    await vi.waitFor(() => expect(f.run(() => f.records.authority(request.attemptId)?.sdk_pending)).toBe(0));
  }
});

it("keeps a completed chain result after a confirmed session-loss observation", async () => {
  const { f, call } = await harness(), { connection } = await f.approve(), ready = await f.prepare(connection.connectionId);
  await f.act(ready.card, { action: "request_signature", connectionId: connection.connectionId, account: f.account, reviewRevision: 1 });
  await vi.waitFor(() => expect(f.run(() => f.records.currentRequest(ready.session.id)?.requestStatus)).toBe("completed"));
  const before = f.run(() => f.records.currentRequest(ready.session.id))!;
  vi.spyOn(f.transport, "session").mockReturnValue(undefined); f.observe();
  const status = data(await call(TOOL_NAMES.sessionGetInteractionStatus));
  expect(status.connection.status).toBe("disconnected");
  const result = data(await call(TOOL_NAMES.sessionGetExecutionResult, { reviewSessionId: ready.session.id }));
  expect(result.executionResult).toEqual(before.execution); expect(result.requestStatus).toBe("completed");
  expect(f.sign).toHaveBeenCalledOnce(); expect(f.submit).toHaveBeenCalledOnce();
});

it("advertises and opens disconnect controls without clearing context or disconnecting the wallet", async () => {
  const { f, client, call } = await harness(), { connection } = await f.approve();
  const before = await f.run(() => f.activity.getActiveAccount());
  const tools = (await client.listTools()).tools;
  const gateway = tools.find((tool) => tool.name === TOOL_NAMES.sessionOpenWalletDisconnectionCard)!;
  expect(gateway.description).toContain("disconnection");
  expect(gateway.description).not.toMatch(/must|should|always/i);
  expect(gateway.inputSchema.properties).not.toHaveProperty("action");
  const opened = data(await call(gateway.name));
  expect(opened.data.allowedActions).toContain("disconnect");
  expect(opened.data.connection).toEqual(expect.objectContaining({ connectionId: connection.connectionId, status: "connected" }));
  expect(await f.run(() => f.activity.getActiveAccount())).toEqual(before);
  expect(f.transport.disconnect).not.toHaveBeenCalled();
  expect(f.connect).toHaveBeenCalledOnce(); expect(f.sign).not.toHaveBeenCalled(); expect(f.submit).not.toHaveBeenCalled();
});

it.each(["sdk_pending", "submit_pending", "lookup_pending", "request_deadline", "connection_expiry"] as const)(
  "reads the exact completed result through every consumer while unrelated %s writes keep failing", async (failure) => {
    const { f, call, client } = await harness(), { connection } = await f.approve(), target = await f.prepare(connection.connectionId);
    await f.act(target.card, { action: "request_signature", connectionId: connection.connectionId, account: f.account, reviewRevision: target.session.reviewRevision });
    await vi.waitFor(() => expect(f.run(() => f.records.currentRequest(target.session.id)?.requestStatus)).toBe("completed"));
    const original = f.run(() => f.records.currentRequest(target.session.id))!;
    const db = new Database(join(f.directory, "activity.sqlite"));
    let otherId: string | undefined, pendingConnectionId: string | undefined;
    let third: Awaited<ReturnType<typeof f.prepare>> | undefined;
    try {
      if (failure === "connection_expiry") {
        const stop = await f.createDisconnection();
        await f.act(stop, { action: "disconnect", connectionId: connection.connectionId });
        await vi.waitFor(() => expect(f.run(() => f.records.connection(connection.connectionId)?.connection.status)).toBe("disconnected"));
        f.connect.mockImplementationOnce(() => deferred<Awaited<ReturnType<typeof f.transport.connect>>>().promise);
        const pairing = await f.createConnection();
        expect((await f.act(pairing, { action: "connect" })).error).toBeUndefined();
        const operation = f.run(() => f.records.cardOperation(f.cardRecords.get(pairing.snapshot.cardId)!)!);
        pendingConnectionId = operation.connectionId;
        f.run(() => f.records.pairingExpiry(operation.operationId, new Date(f.now().getTime() - 1).toISOString()));
        db.exec(`CREATE TRIGGER refuse_other BEFORE UPDATE ON live_wallet_connections WHEN OLD.id='${operation.connectionId}' BEGIN SELECT RAISE(ABORT,'unrelated write refused'); END`);
      } else {
        const other = await f.prepare(connection.connectionId);
        if (failure === "lookup_pending") third = await f.prepare(connection.connectionId);
        if (failure === "request_deadline") f.sign.mockImplementationOnce(() => deferred<{ transactionBytes: string; signature: string }>().promise);
        else db.exec(`CREATE TRIGGER refuse_other BEFORE UPDATE OF ${failure} ON live_request_authority
          WHEN OLD.${failure}=1 AND NEW.${failure}=0 BEGIN SELECT RAISE(ABORT,'unrelated write refused'); END`);
        await f.act(other.card, { action: "request_signature", connectionId: connection.connectionId, account: f.account, reviewRevision: other.session.reviewRevision });
        await vi.waitFor(() => expect(f.run(() => f.records.currentRequest(other.session.id)?.requestStatus)).toBe(failure === "request_deadline" ? "awaiting_signature" : "completed"));
        otherId = f.run(() => f.records.currentRequest(other.session.id))!.attemptId;
        if (failure === "request_deadline") {
          // Due even for a command already with the wallet run, whose deadline
          // write waits for the child's own dispatch decision.
          db.prepare("UPDATE live_request_authority SET signature_deadline=? WHERE attempt_id=?")
            .run(new Date(f.now().getTime() - SIGN_DISPATCH_DECISION_GRACE_MS - 1).toISOString(), otherId);
          db.exec(`CREATE TRIGGER refuse_other BEFORE UPDATE OF request_status ON review_requests WHEN OLD.attempt_id='${otherId}' BEGIN SELECT RAISE(ABORT,'unrelated write refused'); END`);
        } else await vi.waitFor(() => expect(f.logger.error).toHaveBeenCalled());
      }
      const dispatches = f.submit.mock.calls.length;
      const management = data(await call(TOOL_NAMES.sessionOpenReviewManagement, { reviewSessionId: target.session.id, attemptId: original.attemptId }));
      expect(management.data.request).toEqual(original);
      for (const tool of [TOOL_NAMES.sessionGetReviewStatus, TOOL_NAMES.sessionGetExecutionResult, TOOL_NAMES.sessionWaitExecutionResult]) {
        const result = data(await call(tool, { reviewSessionId: target.session.id }));
        expect(result.request).toEqual(original);
      }
      for (const id of [target.card.snapshot.cardId, management.cardId]) {
        const saved = await f.run(() => client.readResource({ uri: `${CARD_RESOURCE_PREFIX}${id}` }));
        expect(JSON.parse(String("text" in saved.contents[0]! ? saved.contents[0].text : "")).data.request).toEqual(original);
      }
      expect((await f.read(target.card)).snapshot.data).toMatchObject({ request: original });
      // Releasing a finished lookup whose outcome is saved is bookkeeping for
      // every reader. Other pending writes still have to commit first.
      if (failure === "lookup_pending") expect(f.run(() => f.workflow.reconcileConnectionContext()).walletAvailability.status).toBe("available");
      else expect(() => f.run(() => f.workflow.reconcileConnectionContext())).toThrow("unrelated write refused");
      if (otherId && failure !== "request_deadline" && failure !== "connection_expiry") {
        expect(f.run(() => f.records.authority(otherId!))?.[failure]).toBe(1);
        await expect(f.run(() => confirmLocalRecords(f, f.localData))).rejects.toThrow();
      }
      if (third) {
        // The kept reservation still blocks a new request for the same account.
        const signs = f.sign.mock.calls.length, ready = await f.read(third.card);
        expect((await f.act(ready, { action: "request_signature", connectionId: connection.connectionId, account: f.account,
          reviewRevision: third.session.reviewRevision })).error).toBeDefined();
        expect(f.run(() => f.records.currentRequest(third!.session.id))).toBeUndefined();
        expect(f.sign).toHaveBeenCalledTimes(signs);
      }
      expect(f.submit).toHaveBeenCalledTimes(dispatches);
      db.exec("DROP TRIGGER refuse_other");
      f.run(() => f.workflow.reconcileConnectionContext());
      expect(f.run(() => f.records.request(original.attemptId))).toEqual(original);
      if (otherId && failure !== "request_deadline" && failure !== "connection_expiry") expect(f.run(() => f.records.authority(otherId!))?.[failure]).toBe(0);
      if (failure === "connection_expiry") expect(f.run(() => f.records.connection(pendingConnectionId!)?.connection.status)).toBe("expired");
      if (failure === "request_deadline") expect(f.run(() => f.records.request(otherId!)?.requestStatus)).toBe("request_failed");
    } finally { db.exec("DROP TRIGGER IF EXISTS refuse_other"); db.close(); }
  });

it("keeps own completed facts readable during callback repair, but reports an own-session expiry write error", async () => {
  const { f, call } = await harness(), { connection } = await f.approve(), ready = await f.prepare(connection.connectionId);
  const db = new Database(join(f.directory, "activity.sqlite"));
  try {
    db.exec("CREATE TRIGGER refuse_callback BEFORE UPDATE OF lookup_pending ON live_request_authority WHEN OLD.lookup_pending=1 AND NEW.lookup_pending=0 BEGIN SELECT RAISE(ABORT,'callback refused'); END");
    await f.act(ready.card, { action: "request_signature", connectionId: connection.connectionId, account: f.account, reviewRevision: ready.session.reviewRevision });
    await vi.waitFor(() => expect(f.run(() => f.records.currentRequest(ready.session.id)?.requestStatus)).toBe("completed"));
    const original = f.run(() => f.records.currentRequest(ready.session.id))!, lookups = f.chainRead.mock.calls.length;
    expect(data(await call(TOOL_NAMES.sessionGetExecutionResult, { reviewSessionId: ready.session.id })).request).toEqual(original);
    expect(f.run(() => f.records.authority(original.attemptId)?.lookup_pending)).toBe(1);
    expect(f.chainRead).toHaveBeenCalledTimes(lookups);
    db.exec("DROP TRIGGER refuse_callback");
    f.advance(Date.parse(ready.session.expiresAt) - f.now().getTime() + 1);
    db.exec("CREATE TRIGGER refuse_expiry BEFORE UPDATE OF status ON live_review_sessions WHEN NEW.status='expired' BEGIN SELECT RAISE(ABORT,'own expiry refused'); END");
    expect((await call(TOOL_NAMES.sessionGetExecutionResult, { reviewSessionId: ready.session.id })).isError).toBe(true);
    expect(f.run(() => f.records.request(original.attemptId))).toEqual(original);
    db.exec("DROP TRIGGER refuse_expiry");
    expect(data(await call(TOOL_NAMES.sessionGetReviewStatus, { reviewSessionId: ready.session.id }))).toMatchObject({ status: "expired", request: original });
    expect(f.submit).toHaveBeenCalledOnce(); expect(f.chainRead).toHaveBeenCalledTimes(lookups);
  } finally { db.close(); }
});


it.each(["initializing", "recovering", "unavailable"] as const)("reports actual %s service availability before issuing a Disconnect card", async (status) => {
  const { f, call } = await harness();
  await f.approve();
  const restoring = deferred<void>();
  if (status === "unavailable") f.runtime.block("restoration_failed");
  else {
    f.runtime.fence(f.runtime.runId);
    if (status === "initializing") {
      vi.spyOn(f.transport, "cleanupPairings").mockReturnValueOnce(restoring.promise);
      await f.run(() => f.runtime.replace(f.runtime.runId, (runId) => f.records.setWalletRunId(runId)));
    }
  }
  const db = new Database(join(f.directory, "activity.sqlite"));
  try {
    const count = () => db.prepare("SELECT count(*) AS n FROM live_read_cards").get(), before = count();
    const result = await call(TOOL_NAMES.sessionOpenWalletDisconnectionCard);
    const text = result.content.find((value) => value.type === "text");
    const payload = result.structuredContent ?? JSON.parse(text?.type === "text" ? text.text : "null");
    expect(payload).toMatchObject({ ok: false, error: { kind: "wallet_unavailable", details: {
      walletAvailability: f.runtime.availability() } } });
    if (status === "unavailable") expect(payload.error.details.reason).toBe("restoration_failed");
    else expect(payload.error.details).not.toHaveProperty("reason");
    expect(result._meta).toBeUndefined(); expect(count()).toEqual(before);
    expect(f.transport.disconnect).not.toHaveBeenCalled(); expect(f.sign).not.toHaveBeenCalled(); expect(f.submit).not.toHaveBeenCalled();
  } finally { restoring.resolve(); db.close(); }
});

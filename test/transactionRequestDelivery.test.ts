import { afterEach, beforeEach, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { verifyTransactionSignature } from "@mysten/sui/verify";
import type { ChildProcess } from "node:child_process";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { WalletSdkProcess } from "../src/runtime/walletSdkProcess.js";
import { WalletSdkPeer } from "./fixtures/walletSdkPeer.js";
import { confirmSettingsRecords, settingsWorkflowFixture } from "./fixtures/settingsWorkflow.js";
import { suiGrants } from "./fixtures/walletGrants.js";
import { deferred } from "./fixtures/walletWorkflow.js";
import { connectViewSchema, closedReviewCardSchema } from "../src/core/session/workflowView.js";
import { WalletSignNotDispatchedError } from "../src/core/session/walletRuntime.js";
import { SqliteWalletWorkflowStore } from "../src/core/session/sqliteWalletWorkflowStore.js";
import { UNRECORDED_CONNECTION_RESPONSE_MESSAGE } from "../src/core/session/walletWorkflow.js";
import type { WalletSession } from "../src/core/session/walletConnection.js";
import { WalletUserRejectedError } from "../src/core/session/walletConnection.js";
import { SIGNATURE_WAIT_MS, SIGN_DISPATCH_DECISION_GRACE_MS } from "../src/core/session/transactionRequest.js";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { McpServer } from "@modelcontextprotocol/server";
import { EXTENSION_ID, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import { registerCardTools } from "../src/mcp-ui/tools.js";
import { registerSessionTools } from "../src/mcp/tools/session/index.js";
import { registerSettingsTools } from "../src/mcp/tools/settings/index.js";
import type { McpServerDeps } from "../src/mcp/server.js";
import { TOOL_NAMES } from "../src/mcp/toolNames.js";
import { CARD_RESOURCE_PREFIX, CARD_TOOLS } from "../src/mcp-ui/contracts.js";
import type { SettingsView } from "../src/core/session/settingsOperation.js";

// Real workflows, registered card calls and disposable SQLite: each case starts from a freshly
// prepared equivalent state and varies only the first consumer.
const close: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const cleanup of close.splice(0).reverse()) await cleanup(); });
// The real signature verifier, observed at its own entry: every call still runs the SDK function.
vi.mock("@mysten/sui/verify", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@mysten/sui/verify")>();
  return { ...actual, verifyTransactionSignature: vi.fn(actual.verifyTransactionSignature) };
});
const verifier = vi.mocked(verifyTransactionSignature);
beforeEach(() => { verifier.mockClear(); });
async function fixture() { const f = await settingsWorkflowFixture(); close.push(f.close); return f; }
type Fixture = Awaited<ReturnType<typeof fixture>>;
const view = (card: { snapshot: { data?: unknown } }) => card.snapshot.data as SettingsView;
const declined = "The wallet approval request was declined. Nothing was submitted.";

function session(account: string, topic: string): WalletSession {
  return { topic, grants: suiGrants([account]), expiresAt: "2099-01-01T00:00:00.000Z", walletName: "Fixture Wallet" };
}

// A signing request held open by the wallet, with the waiting card read before any outcome.
async function waitingRequest(f: Fixture) {
  const w = f.wallet, { connection } = await w.approve(), ready = await w.prepare(connection.connectionId);
  const reply = deferred<{ transactionBytes: string; signature: string }>();
  let signed!: { transactionBytes: string; signature: string };
  w.sign.mockImplementationOnce(async (input) => {
    const result = await w.accountKey.signTransaction(Buffer.from(input.transactionBytesBase64, "base64"));
    signed = { transactionBytes: result.bytes, signature: result.signature };
    return reply.promise;
  });
  await w.act(ready.card, { action: "request_signature", connectionId: connection.connectionId, account: w.account, reviewRevision: ready.session.reviewRevision });
  await vi.waitFor(() => expect(signed).toBeDefined());
  const waiting = await w.read(ready.card);
  const attemptId = w.run(() => w.records.currentRequest(ready.session.id)!.attemptId);
  return { connection, ready, reply, signed: () => signed, waiting, attemptId };
}

it.each(["pending", "unsaved_decline", "dispatch_grace", "saved_decline"] as const)(
  "accepts a stop sent with the earlier card revision only while the approval is still revocable (%s)", async (state) => {
    const f = await fixture(), w = f.wallet, db = new Database(join(w.directory, "activity.sqlite"));
    try {
      const request = await waitingRequest(f);
      if (state === "unsaved_decline") {
        db.exec("CREATE TRIGGER refuse_decline BEFORE UPDATE OF request_status ON review_requests WHEN NEW.request_status='request_failed' BEGIN SELECT RAISE(ABORT,'synthetic decline write failure'); END");
        request.reply.reject(new WalletUserRejectedError());
        await vi.waitFor(() => expect(w.logger.error).toHaveBeenCalledWith("Wallet operation failed", { stage: "callback_record" }));
        // The stored revision is unchanged, but the owner holds the decline.
        expect(w.run(() => w.records.request(request.attemptId))).toMatchObject({ requestStatus: "awaiting_signature", revision: 0 });
      }
      if (state === "saved_decline") {
        request.reply.reject(new WalletUserRejectedError());
        await vi.waitFor(() => expect(w.run(() => w.records.request(request.attemptId)?.requestStatus)).toBe("request_failed"));
      }
      if (state === "dispatch_grace") w.advance(SIGNATURE_WAIT_MS + Math.floor(SIGN_DISPATCH_DECISION_GRACE_MS / 2));
      const stopped = await w.act(request.waiting, { action: "stop_waiting" });
      const row = w.run(() => w.records.request(request.attemptId));
      if (state === "pending") {
        expect(stopped.error).toBeUndefined();
        expect(stopped.snapshot).toMatchObject({ state: "closed", reason: "cancelled" });
        expect(row?.requestStatus).toBe("stopped");
        request.reply.resolve(request.signed());
      } else {
        expect(stopped.error).toMatchObject({ code: "card_conflict" });
        // A saved outcome has already ended the card; the other two keep it and say nothing stopped.
        expect(stopped.error?.message).toContain(state === "saved_decline" ? "This card has ended." : "Nothing was stopped.");
        const after = await w.read(request.waiting);
        expect(after.snapshot.reason).not.toBe("cancelled");
        expect(row?.requestStatus).not.toBe("stopped");
        if (state === "unsaved_decline") {
          expect(stopped.error?.message).toContain("saving its outcome has not finished");
          expect(after.snapshot.state).not.toBe("closed");
          db.exec("DROP TRIGGER refuse_decline");
          await w.read(request.waiting);
          expect(w.run(() => w.records.request(request.attemptId))).toMatchObject({ requestStatus: "request_failed", reason: declined });
          expect((await w.read(request.waiting)).snapshot.reason).not.toBe("cancelled");
        }
        if (state === "dispatch_grace") {
          // The late signature inside the grace keeps the deadline: nothing is submitted.
          request.reply.resolve(request.signed());
          await vi.waitFor(() => expect(w.run(() => w.records.authority(request.attemptId)?.sdk_pending)).toBe(0));
          expect(w.run(() => w.records.request(request.attemptId)?.requestStatus)).not.toBe("stopped");
        }
      }
      await vi.waitFor(() => expect(w.run(() => w.records.authority(request.attemptId)?.sdk_pending)).toBe(0));
      expect(w.run(() => w.records.request(request.attemptId)?.requestStatus)).toBe(state === "pending" ? "stopped" : "request_failed");
      expect(w.sign).toHaveBeenCalledOnce(); expect(w.submit).not.toHaveBeenCalled();
      expect(w.transport.disconnect).not.toHaveBeenCalled();
    } finally { db.exec("DROP TRIGGER IF EXISTS refuse_decline"); db.close(); }
  });

// A Connect response whose topic write was refused: the parent holds it in memory.
async function heldResponse(f: Fixture, topic: string, beforeAnswer?: () => Promise<unknown>) {
  const w = f.wallet, approved = session(w.account, topic), card = await w.createConnection();
  const started = await w.act(card, { action: "connect" }), operation = connectViewSchema.parse(started.snapshot.data).operation!;
  if (beforeAnswer) { await vi.waitFor(() => expect(w.connect).toHaveBeenCalled()); await w.read(card); await beforeAnswer(); }
  const db = new Database(join(w.directory, "activity.sqlite"));
  close.push(() => { db.close(); });
  db.exec("CREATE TRIGGER refuse_topic BEFORE UPDATE OF topic ON live_wallet_connections WHEN NEW.topic IS NOT NULL BEGIN SELECT RAISE(ABORT,'synthetic topic write failure'); END");
  w.approval.resolve(approved);
  await vi.waitFor(() => expect(w.logger.error).toHaveBeenCalledWith("Wallet operation failed", { stage: "callback_record" }));
  expect(w.run(() => w.records.operation(operation.operationId))).toMatchObject({ settlementPending: true });
  expect(w.run(() => w.workflow.hasUnrecordedConnectionResponse())).toBe(true);
  return { card, operation, approved, db, restore: () => db.exec("DROP TRIGGER IF EXISTS refuse_topic") };
}

// A Connect stopped on its card before the wallet answered: the answer is captured and its one
// removal is sent by the original continuation. The removal reply is held by the test.
async function sentRemoval(f: Fixture, topic: string) {
  const w = f.wallet, approved = session(w.account, topic), card = await w.createConnection();
  const operation = connectViewSchema.parse((await w.act(card, { action: "connect" })).snapshot.data).operation!;
  expect((await w.act(await w.read(card), { action: "stop_connection" })).error).toBeUndefined();
  const reply = deferred<void>(), entered = deferred<void>(), remove = vi.mocked(w.transport.disconnect).getMockImplementation()!;
  vi.mocked(w.transport.disconnect).mockImplementationOnce(async (removed) => { entered.resolve(); await reply.promise; await remove(removed); });
  const db = new Database(join(w.directory, "activity.sqlite"));
  close.push(() => { db.exec("DROP TRIGGER IF EXISTS refuse_result"); db.close(); });
  w.approval.resolve(approved);
  await entered.promise;
  const stored = () => w.run(() => ({ operation: w.records.operation(operation.operationId)!, connection: w.records.connection(operation.connectionId!)! }));
  // The answer is captured and its removal is in flight: nothing is settled yet.
  expect(stored()).toMatchObject({ operation: { status: "stopped", settlementPending: true }, connection: { topic, connection: { status: "stopped" } } });
  return { card, operation, approved, db, reply, stored,
    // Storage refuses the removal's own result (the business write after the removal), not the capture.
    refuseResult: () => db.exec("CREATE TRIGGER refuse_result BEFORE UPDATE OF status ON live_wallet_connections WHEN NEW.status IN ('disconnected','failed') BEGIN SELECT RAISE(ABORT,'synthetic removal result write failure'); END"),
    restoreResult: () => db.exec("DROP TRIGGER IF EXISTS refuse_result") };
}
const removals = (f: Fixture, topic: string) => vi.mocked(f.wallet.transport.disconnect).mock.calls.filter(([removed]) => removed === topic).length;

it.each(["confirmed_then_exit", "ambiguous_then_exit", "exit_before_callback"] as const)(
  "keeps a sent removal's unsaved result through the SDK child's exit and an actual reset or restore, and records it once (%s)", async (order) => {
    const f = await fixture(), w = f.wallet, topic = `sent-${order}`;
    const archive = order === "ambiguous_then_exit" ? w.run(() => f.localData.exportLocalDataSync(w.now())) : undefined;
    const removal = await sentRemoval(f, topic);
    // The removal in flight alone already holds replacement.
    expect(w.run(() => w.workflow.hasHeldConnectionWork())).toBe(true);
    expect(() => w.run(() => w.localData.assertReplacementAllowed(w.now()))).toThrow("A wallet request is still unsettled.");
    // Capture and cleanup duty are recorded; nothing about the answer is unrecorded, so this is not
    // the capture refusal: only the result write after the removal is refused.
    expect(w.run(() => w.workflow.hasUnrecordedConnectionResponse())).toBe(false);
    removal.refuseResult();
    if (order === "exit_before_callback") w.runtime.fail("initialization_failed");
    else if (order === "confirmed_then_exit") removal.reply.resolve();
    else removal.reply.reject(new Error("Synthetic lost removal reply"));
    await vi.waitFor(() => expect(w.logger.error).toHaveBeenCalledWith("Wallet operation failed", { stage: "callback_record" }));
    if (order !== "exit_before_callback") w.runtime.fail("initialization_failed");
    // Exit ended the run, but the parent still holds that removal's result: the operation stays pending.
    expect(w.runtime.availability().status).not.toBe("available");
    expect(removal.stored()).toMatchObject({ operation: { status: "stopped", settlementPending: true }, connection: { connection: { status: "stopped" } } });
    expect(w.run(() => w.workflow.pendingConnections(true))).toEqual([expect.objectContaining({ operationId: removal.operation.operationId, status: "cleanup_pending" })]);
    await expect(confirmSettingsRecords(f, archive)).rejects.toThrow();
    expect(() => w.run(() => w.localData.assertReplacementAllowed(w.now()))).toThrow("A wallet request is still unsettled.");
    expect(w.run(() => f.records.control().data_epoch)).toBe(0);
    // Storage returns: the Settings reset read saves the same result locally and sends nothing.
    removal.restoreResult();
    await readers.settings_reset(f);
    const confirmed = order === "confirmed_then_exit";
    expect(removal.stored()).toMatchObject({ operation: { settlementPending: false },
      connection: { topic, connection: { status: confirmed ? "disconnected" : "failed" } } });
    if (!confirmed) expect(removal.stored().connection.connection.reason).toContain("its removal could not be confirmed");
    expect(w.run(() => w.workflow.hasHeldConnectionWork())).toBe(false);
    // The removal was sent once and is never repeated by a later read, get or replacement.
    await w.read(removal.card); await w.run(() => w.cards.readWalletOperation(removal.card.snapshot.cardId));
    expect(removals(f, topic)).toBe(1);
    expect(await confirmSettingsRecords(f, archive)).toBeDefined();
    expect(w.run(() => f.records.control().data_epoch)).toBe(1);
    expect(removals(f, topic)).toBe(1);
    expect(w.sign).not.toHaveBeenCalled(); expect(w.submit).not.toHaveBeenCalled();
  });

it.each(["removal_in_flight", "result_unsaved"] as const)(
  "restarts the wallet service while a sent removal is unsettled (%s), keeps its result writable under its operation and never sends it again", async (state) => {
    const f = await fixture(), w = f.wallet, topic = `restart-${state}`, runId = w.runtime.runId;
    const removal = await sentRemoval(f, topic);
    removal.refuseResult();
    if (state === "result_unsaved") {
      removal.reply.reject(new Error("Synthetic lost removal reply"));
      await vi.waitFor(() => expect(w.logger.error).toHaveBeenCalledWith("Wallet operation failed", { stage: "callback_record" }));
    }
    // A restart is not prevented by a sent removal: its result stays with its own operation.
    const restart = await f.prepare({ kind: "restart_wallet_service" });
    expect(view(restart)).toMatchObject({ preparationCheck: { status: "current" }, allowedActions: expect.arrayContaining(["settings_confirm"]) });
    expect(view(await f.confirm(restart)).result?.outcome).toBe("completed");
    expect(w.runtime.runId).not.toBe(runId);
    // The new run's ready state took the retained record but left the operation pending: its
    // result is still owed and replacement waits for it.
    await vi.waitFor(() => expect(w.logger.error).toHaveBeenCalledWith("Wallet operation failed", { stage: "callback_record" }));
    expect(removal.stored()).toMatchObject({ operation: { settlementPending: true }, connection: { runId: w.runtime.runId, connection: { status: "stopped" } } });
    expect(() => w.run(() => w.localData.assertReplacementAllowed(w.now()))).toThrow("A wallet request is still unsettled.");
    // No Disconnect is prepared over that unsettled operation; the refusal names it.
    await expect(w.createDisconnection()).rejects.toThrow("Wait for the current wallet operation and its cleanup to finish");
    removal.restoreResult();
    await readers.interaction_status(f);
    expect(removal.stored()).toMatchObject({ operation: { settlementPending: false }, connection: { topic, runId: w.runtime.runId, connection: { status: "failed" } } });
    expect(removal.stored().connection.connection.reason).toContain("its removal could not be confirmed");
    // The next legitimate operation: an explicit Disconnect of the kept topic by the new run, sent once.
    const context = w.run(() => w.workflow.reconcileConnectionContext());
    expect(context).toMatchObject({ canDisconnect: true, connection: { status: "failed" } });
    expect(removals(f, topic)).toBe(1);
    const disconnect = await w.createDisconnection();
    expect((await w.act(disconnect, { action: "disconnect", connectionId: removal.operation.connectionId })).error).toBeUndefined();
    await vi.waitFor(() => expect(removals(f, topic)).toBe(2));
    removal.reply.resolve();
    await vi.waitFor(() => expect(w.run(() => w.records.pendingConnectionOperations())).toEqual([]));
    expect(() => w.run(() => w.localData.assertReplacementAllowed(w.now()))).not.toThrow();
    expect(w.sign).not.toHaveBeenCalled(); expect(w.submit).not.toHaveBeenCalled();
  });

it("refuses a restart confirmation while a newer Connect response is unsaved, offers a check instead, and restarts after storage returns", async () => {
  const f = await fixture(), w = f.wallet, runId = w.runtime.runId;
  let restart!: Awaited<ReturnType<Fixture["prepare"]>>;
  // The restart is prepared while the Connect waits for the wallet; then the answer arrives and its
  // capture is refused. No stored revision changes, so the prepared facts still match.
  const held = await heldResponse(f, "unsaved-during-restart", async () => {
    restart = await f.prepare({ kind: "restart_wallet_service" });
    expect(view(restart)).toMatchObject({ preparationCheck: { status: "current" }, allowedActions: expect.arrayContaining(["settings_confirm"]) });
  });
  const reread = { ...await f.read(restart), permission: restart.permission };
  // Temporarily blocked, not invalidated: the prepared facts still match, nothing is offered to
  // confirm; the card's Check status read is the way on.
  expect(view(reread)).toMatchObject({ phase: "prepared", observe: false, preparationCheck: { status: "blocked", message: UNRECORDED_CONNECTION_RESPONSE_MESSAGE } });
  expect(view(reread).allowedActions).not.toContain("settings_confirm"); expect(view(reread).allowedActions).not.toContain("settings_prepare");
  // The confirmation shown before is refused at admission, before any effect.
  const refused = await f.confirm(restart);
  expect(refused.error).toEqual({ code: "card_conflict", message: UNRECORDED_CONNECTION_RESPONSE_MESSAGE });
  expect(w.runtime.runId).toBe(runId); expect(w.runtime.availability().status).toBe("available");
  expect(w.run(() => f.records.control())).toMatchObject({ active_operation_id: null, wallet_input_blocked: 0 });
  expect(view(await f.read(restart))).toMatchObject({ preparationCheck: { status: "blocked" } });
  // Storage returns: the next read saves the response, which resets the preparation for a new check.
  held.restore();
  const reset = { ...await f.read(restart), permission: restart.permission };
  expect(view(reset)).toMatchObject({ phase: "draft", allowedActions: expect.arrayContaining(["settings_prepare"]) });
  expect(view(reset)).not.toHaveProperty("preparationCheck");
  expect(w.run(() => w.workflow.hasUnrecordedConnectionResponse())).toBe(false);
  const checked = { ...await f.act(reset, { action: "settings_prepare", operationId: view(reset).operationId }), permission: restart.permission };
  expect(view(checked)).toMatchObject({ preparationCheck: { status: "current" }, allowedActions: expect.arrayContaining(["settings_confirm"]) });
  expect(view(await f.confirm(checked)).result?.outcome).toBe("completed");
  expect(w.runtime.runId).not.toBe(runId);
  // The answer was recorded locally and its owed removal ended with the old run: never sent.
  expect(w.run(() => w.records.operation(held.operation.operationId))).toMatchObject({ settlementPending: false });
  expect(w.transport.disconnect).not.toHaveBeenCalled();
});

type ConnectCard = Awaited<ReturnType<Fixture["wallet"]["createConnection"]>>;
async function selectSettings(f: Fixture, draft: Record<string, unknown>) {
  const card = await f.create();
  return f.read({ ...await f.act(card, { action: "settings_select", draft }), permission: card.permission });
}
const readers = {
  status_only_card: (f: Fixture, card: ConnectCard) =>
    f.wallet.run(() => f.wallet.cards.read({ cardId: card.snapshot.cardId, permission: card.permission, mode: "status_only" })),
  saved_card: (f: Fixture, card: ConnectCard) => f.wallet.run(() => f.wallet.cards.readSaved(card.snapshot.cardId)),
  interaction_status: (f: Fixture) => f.wallet.run(() => { f.wallet.workflow.reconcileConnectionContext(); return f.wallet.workflow.pendingConnections(true); }),
  // Preparing a Disconnect is refused while the Connect cleanup is owed; the attempt itself removes nothing.
  disconnect_card: async (f: Fixture) => expect(f.wallet.createDisconnection()).rejects.toThrow("Wait for the current wallet operation and its cleanup to finish"),
  settings_reset: (f: Fixture) => selectSettings(f, { kind: "reset_local_data" }),
  settings_restart: (f: Fixture) => selectSettings(f, { kind: "restart_wallet_service" })
} as const;

it.each(Object.keys(readers) as (keyof typeof readers)[])(
  "lets the %s reader save a held Connect response locally without removing it, leaving the one removal to the Connect operation", async (reader) => {
    const f = await fixture(), w = f.wallet, held = await heldResponse(f, `held-${reader}`);
    held.restore();
    await readers[reader](f, held.card);
    // No other reader sends this operation's disconnect, and the cleanup it owes stays pending.
    expect(w.transport.disconnect).not.toHaveBeenCalled();
    expect(w.run(() => w.records.operation(held.operation.operationId))).toMatchObject({ settlementPending: true });
    expect(w.run(() => w.workflow.hasUnrecordedConnectionResponse())).toBe(false);
    expect(() => w.run(() => w.localData.assertReplacementAllowed(w.now()))).toThrow("A wallet request is still unsettled.");
    // The exact get of the same Connect operation finishes the owed removal once.
    await w.run(() => w.cards.readWalletOperation(held.card.snapshot.cardId));
    await vi.waitFor(() => expect(w.run(() => w.records.operation(held.operation.operationId))).toMatchObject({ settlementPending: false }));
    expect(w.transport.disconnect).toHaveBeenCalledOnce(); expect(w.transport.disconnect).toHaveBeenCalledWith(held.approved.topic);
    await w.run(() => w.cards.readWalletOperation(held.card.snapshot.cardId));
    await w.read(held.card);
    expect(w.transport.disconnect).toHaveBeenCalledOnce();
    expect(() => w.run(() => w.localData.assertReplacementAllowed(w.now()))).not.toThrow();
    expect(w.sign).not.toHaveBeenCalled(); expect(w.submit).not.toHaveBeenCalled();
  });

it.each(["normal_card_read", "operation_get"] as const)("keeps the owed removal reachable through the %s after the Connect card has closed", async (consumer) => {
  const f = await fixture(), w = f.wallet, held = await heldResponse(f, `closed-card-recovery-${consumer}`);
  held.restore(); await readers.saved_card(f, held.card);
  // Recording the response ended the card as failed; its removal is still owed.
  const ended = await w.act(held.card, { action: "cancel" });
  expect(ended.snapshot).toMatchObject({ state: "closed", reason: "failed" });
  expect(w.run(() => w.records.operation(held.operation.operationId))).toMatchObject({ status: "failed", settlementPending: true });
  await readers.status_only_card(f, held.card); await w.run(() => w.cards.readSaved(held.card.snapshot.cardId));
  expect(w.transport.disconnect).not.toHaveBeenCalled();
  const got = consumer === "normal_card_read" ? (await w.read(held.card)).snapshot
    : (await w.run(() => w.cards.readWalletOperation(held.card.snapshot.cardId))).card;
  // The card stays closed; its own operation finishes the removal once.
  expect(got).toMatchObject({ state: "closed", reason: "failed" });
  await vi.waitFor(() => expect(w.run(() => w.records.operation(held.operation.operationId))).toMatchObject({ settlementPending: false }));
  expect(w.transport.disconnect).toHaveBeenCalledOnce(); expect(w.transport.disconnect).toHaveBeenCalledWith(held.approved.topic);
  await w.read(held.card); await w.run(() => w.cards.readWalletOperation(held.card.snapshot.cardId));
  expect(w.transport.disconnect).toHaveBeenCalledOnce();
  expect(JSON.stringify(got)).not.toContain("symKey");
  // With the removal settled, a new Connect is no longer blocked by it.
  expect((await w.createConnection()).snapshot.state).not.toBe("closed");
});

it.each(["reset", "import"] as const)("keeps a parent-held Connect response through the SDK child's exit and an actual %s, which records it itself", async (kind) => {
  const f = await fixture(), w = f.wallet;
  const archive = kind === "import" ? w.run(() => f.localData.exportLocalDataSync(w.now())) : undefined;
  const held = await heldResponse(f, `held-through-exit-${kind}`);
  w.runtime.fail("initialization_failed");
  expect(w.runtime.availability().status).not.toBe("available");
  expect(w.run(() => w.records.operation(held.operation.operationId))).toMatchObject({ status: "stopped", settlementPending: true });
  // Still refused: the Settings card's own preparation and final check both see the unrecorded
  // response, and nothing is replaced.
  await expect(confirmSettingsRecords(f, archive)).rejects.toThrow();
  expect(() => w.run(() => w.localData.assertReplacementAllowed(w.now()))).toThrow("A wallet request is still unsettled.");
  expect(w.run(() => f.records.control().data_epoch)).toBe(0);
  expect(w.run(() => w.workflow.hasUnrecordedConnectionResponse())).toBe(true);
  // Writing works again. With no other read first, the same Settings flow records the exact topic
  // locally before its preparation; the ended run is not used for a removal, so the connection
  // stays for an explicit Disconnect through the replacement.
  held.restore();
  const connectionId = w.run(() => w.records.connections().find((item) => item.connection.connectionId === held.operation.connectionId))?.connection.connectionId;
  expect((await confirmSettingsRecords(f, archive))).toBeDefined();
  expect(w.run(() => f.records.control().data_epoch)).toBe(1);
  const recorded = w.run(() => w.records.connections().find((item) => item.topic === held.approved.topic));
  expect(recorded).toMatchObject({ sdkPending: false, connection: { connectionId, status: "failed", chainResults: [] } });
  expect(recorded?.connection.reason).toContain("Disconnect it before connecting again.");
  expect(w.transport.disconnect).not.toHaveBeenCalled();
  expect(await w.run(() => w.activity.getKnownAccount(w.account))).toBeUndefined();
});

it("refuses a wallet service restart while a received Connect response is unrecorded, then restarts without removing it", async () => {
  const f = await fixture(), w = f.wallet, held = await heldResponse(f, "held-through-restart"), runId = w.runtime.runId;
  const card = await f.create();
  const selected = { ...await f.act(card, { action: "settings_select", draft: { kind: "restart_wallet_service" } }), permission: card.permission };
  const refused = await f.act(selected, { action: "settings_prepare", operationId: view(selected).operationId });
  // A plain conflict with a public message, not a storage error; nothing restarted.
  expect(refused.error).toEqual({ code: "card_conflict", message: "A wallet connection response received by Sui MCP has not been saved yet. Check the connection status again before restarting the service or replacing local data. Nothing was restarted or replaced." });
  expect(view(refused).phase).toBe("draft"); expect(view(refused).allowedActions).not.toContain("settings_confirm");
  expect(w.runtime.runId).toBe(runId);
  held.restore();
  // The Settings preparation records the response locally; the removal stays owed to the Connect operation.
  const restart = await f.prepare({ kind: "restart_wallet_service" });
  expect(view(restart).allowedActions).toContain("settings_confirm");
  expect(w.run(() => w.records.operation(held.operation.operationId))).toMatchObject({ status: "failed", settlementPending: true });
  expect(w.transport.disconnect).not.toHaveBeenCalled();
  // The restart ends that run: the owed removal becomes a local record of the kept topic, which the
  // next run shows for an explicit Disconnect rather than removing it by itself.
  expect(view(await f.confirm(restart)).result?.outcome).toBe("completed");
  expect(w.runtime.runId).not.toBe(runId);
  expect(w.run(() => w.records.operation(held.operation.operationId))).toMatchObject({ settlementPending: false });
  const context = w.run(() => w.workflow.reconcileConnectionContext());
  expect(context).toMatchObject({ canDisconnect: true, connection: { status: "failed", sessionPresence: "present" } });
  expect(w.run(() => w.records.connections().find((item) => item.topic === held.approved.topic))).toMatchObject({ runId: w.runtime.runId, sdkPending: false });
  await w.run(() => w.cards.readWalletOperation(held.card.snapshot.cardId));
  expect(w.transport.disconnect).not.toHaveBeenCalled();
  expect(w.sign).not.toHaveBeenCalled(); expect(w.submit).not.toHaveBeenCalled();
});

it("keeps the same-account guard for an unsaved signing outcome after the SDK child's exit clears its flag, and only for that account", async () => {
  const f = await fixture(), w = f.wallet, db = new Database(join(w.directory, "activity.sqlite"));
  close.push(() => { db.exec("DROP TRIGGER IF EXISTS refuse_decline"); db.close(); });
  const request = await waitingRequest(f), other = `0x${"c".repeat(64)}`;
  db.exec("CREATE TRIGGER refuse_decline BEFORE UPDATE OF request_status ON review_requests WHEN NEW.request_status='request_failed' BEGIN SELECT RAISE(ABORT,'synthetic decline write failure'); END");
  request.reply.reject(new WalletUserRejectedError());
  await vi.waitFor(() => expect(w.logger.error).toHaveBeenCalledWith("Wallet operation failed", { stage: "callback_record" }));
  w.run(() => w.records.recordRunExit(w.runtime.runId));
  expect(w.run(() => w.records.authority(request.attemptId))).toMatchObject({ sdk_pending: 0, can_submit: 0 });
  expect(w.run(() => w.records.busyForAccount(w.account, w.now()))).toBe(true);
  expect(w.run(() => w.records.busyForAccount(other, w.now()))).toBe(false);
  const blocked = await w.prepare(request.connection.connectionId).then(() => undefined, (error: Error) => error);
  expect(blocked?.message).toBe("Another wallet request or transaction result for this account is still pending.");
  db.exec("DROP TRIGGER refuse_decline");
  await w.read(request.waiting);
  expect(w.run(() => w.records.request(request.attemptId))).toMatchObject({ requestStatus: "request_failed", reason: declined });
  expect(w.run(() => w.records.busyForAccount(w.account, w.now()))).toBe(false);
  const next = await w.prepare(request.connection.connectionId);
  expect(next.session.status).toBe("ready_for_wallet_review");
});

it("applies a passed request deadline before a Settings reset read reports its preparation", async () => {
  const f = await fixture(), w = f.wallet, request = await waitingRequest(f);
  w.run(() => w.records.recordRunExit(w.runtime.runId));
  const card = await f.create();
  const selected = { ...await f.act(card, { action: "settings_select", draft: { kind: "reset_local_data" } }), permission: card.permission };
  const prepared = { ...await f.act(selected, { action: "settings_prepare", operationId: view(selected).operationId }), permission: card.permission };
  // The open approval blocks replacement, so no confirmation is offered.
  expect(view(prepared).phase).toBe("prepared"); expect(view(prepared).allowedActions).not.toContain("settings_confirm");
  const before = view(prepared).facts!.counts!;
  w.advance(SIGNATURE_WAIT_MS + SIGN_DISPATCH_DECISION_GRACE_MS);
  expect(w.run(() => w.records.request(request.attemptId)?.requestStatus)).toBe("awaiting_signature");
  // The read records the passed deadline first, so it reports the resulting state: the earlier
  // preparation is reset and a fresh one is offered, never a confirmation of stale facts.
  const reread = { ...await f.read(prepared), permission: card.permission };
  expect(w.run(() => w.records.request(request.attemptId)?.requestStatus)).toBe("request_failed");
  expect(view(reread).phase).toBe("draft");
  expect(view(reread).allowedActions).toContain("settings_prepare"); expect(view(reread).allowedActions).not.toContain("settings_confirm");
  expect((await f.confirm(prepared)).error).toBeDefined();
  expect(w.run(() => f.records.control().data_epoch)).toBe(0);
  const fresh = { ...await f.act(reread, { action: "settings_prepare", operationId: view(reread).operationId }), permission: card.permission };
  const counts = view(fresh).facts!.counts!;
  expect(counts.reviewStatusTransitions).toBe(before.reviewStatusTransitions + 1);
  expect(view(fresh).allowedActions).toContain("settings_confirm");
  const done = view(await f.confirm(fresh)).result;
  expect(done).toMatchObject({ outcome: "completed", details: { status: "reset" } });
  expect(w.run(() => f.records.control().data_epoch)).toBe(1);
  expect(w.sign).toHaveBeenCalledOnce(); expect(w.submit).not.toHaveBeenCalled();
});

it("keeps a mandatory revocation whose write was refused binding for its callers, then records its own cause once", async () => {
  const f = await fixture(), w = f.wallet, db = new Database(join(w.directory, "activity.sqlite")), other = `0x${"d".repeat(64)}`;
  close.push(() => { db.exec("DROP TRIGGER IF EXISTS refuse_stop"); db.close(); });
  const request = await waitingRequest(f), disconnect = await w.createDisconnection();
  const disconnectReason = "Wallet disconnection was requested before submission. Nothing was submitted.";
  db.exec("CREATE TRIGGER refuse_stop BEFORE UPDATE OF request_status ON review_requests WHEN NEW.request_status='stopped' BEGIN SELECT RAISE(ABORT,'synthetic stop write failure'); END");
  const revokedAt = w.now().toISOString();
  // The Disconnect that requires the revocation fails for its caller and is not admitted.
  await expect(w.act(disconnect, { action: "disconnect", connectionId: request.connection.connectionId })).rejects.toThrow("synthetic stop write failure");
  expect((await w.read(disconnect)).snapshot.state).not.toBe("closed");
  expect(w.run(() => w.records.operation(String(disconnect.snapshot.input.operationId)))).toBeUndefined();
  // The rolled-back write leaves the stored approval as it was; memory keeps it closed.
  expect(w.run(() => w.records.request(request.attemptId))).toMatchObject({ requestStatus: "awaiting_signature", revision: 0 });
  expect(w.run(() => w.records.authority(request.attemptId))).toMatchObject({ can_submit: 1, sdk_pending: 1 });
  expect(w.run(() => w.records.approvalEnd(request.attemptId))).toBe("revocation");
  // No user stop is offered or admitted over it, so no false stop is recorded. It is shown as local
  // settlement outstanding, never as a request still waiting for the wallet.
  const revokedView = (await w.read(request.waiting)).snapshot.data;
  expect(revokedView).toMatchObject({ allowedActions: [], requestProgress: "settlement_pending", observe: false,
    nextStep: { kind: "check_status", reason: "signature_outcome_unsaved" } });
  expect(revokedView).not.toHaveProperty("walletReplyChecking");
  const stop = await w.act(request.waiting, { action: "stop_waiting" });
  expect(stop.error).toMatchObject({ code: "card_conflict" }); expect(stop.error?.message).toContain("saving its outcome has not finished");
  // The returned signature is neither verified nor submitted.
  request.reply.resolve(request.signed());
  await vi.waitFor(() => expect(w.run(() => w.records.authority(request.attemptId)?.sdk_pending)).toBe(0));
  expect(w.run(() => w.records.request(request.attemptId))).toMatchObject({ requestStatus: "awaiting_signature", revision: 0 });
  expect(w.run(() => w.records.request(request.attemptId))?.signatureVerifiedAt).toBeUndefined();
  // With the pending flag cleared, the unsaved revocation still holds the same-account guard
  // (only for that account) and data replacement, also after its deadline passes.
  w.advance(SIGNATURE_WAIT_MS + SIGN_DISPATCH_DECISION_GRACE_MS);
  expect(() => w.run(() => w.records.advanceRequestDeadlines(w.now()))).not.toThrow();
  expect(w.run(() => w.records.busyForAccount(w.account, w.now()))).toBe(true);
  expect(w.run(() => w.records.busyForAccount(other, w.now()))).toBe(false);
  expect(() => w.run(() => w.localData.assertReplacementAllowed(w.now()))).toThrow("A wallet request is still unsettled.");
  // Storage returns: the next status-only read records the revocation's own cause and time,
  // not the deadline, and releases it from memory.
  db.exec("DROP TRIGGER refuse_stop");
  await readers.status_only_card(f, request.waiting);
  expect(w.run(() => w.records.request(request.attemptId))).toMatchObject({ requestStatus: "stopped", reason: disconnectReason, updatedAt: revokedAt });
  expect(w.run(() => w.records.authority(request.attemptId))).toMatchObject({ can_submit: 0 });
  expect(w.run(() => w.records.approvalEnd(request.attemptId))).toBeUndefined();
  expect(w.run(() => w.records.busyForAccount(w.account, w.now()))).toBe(false);
  expect(() => w.run(() => w.localData.assertReplacementAllowed(w.now()))).not.toThrow();
  expect((db.prepare("SELECT reason FROM review_status_transitions WHERE attempt_id=? AND to_status='stopped'").all(request.attemptId))).toEqual([{ reason: disconnectReason }]);
  // The user's retry of the same Disconnect is admitted normally.
  const retried = await w.act(await w.read(disconnect), { action: "disconnect", connectionId: request.connection.connectionId });
  expect(retried.error).toBeUndefined();
  await vi.waitFor(() => expect(w.transport.disconnect).toHaveBeenCalledOnce());
  expect(w.sign).toHaveBeenCalledOnce(); expect(w.submit).not.toHaveBeenCalled();
});

it("keeps the first retained cause of an approval in event order when a later decline is observed at the same time", async () => {
  const f = await fixture(), w = f.wallet, db = new Database(join(w.directory, "activity.sqlite"));
  close.push(() => { db.exec("DROP TRIGGER IF EXISTS refuse_stop"); db.close(); });
  const request = await waitingRequest(f), disconnect = await w.createDisconnection();
  const disconnectReason = "Wallet disconnection was requested before submission. Nothing was submitted.";
  db.exec("CREATE TRIGGER refuse_stop BEFORE UPDATE OF request_status ON review_requests WHEN NEW.request_status='stopped' BEGIN SELECT RAISE(ABORT,'synthetic stop write failure'); END");
  const revokedAt = w.now().toISOString();
  await expect(w.act(disconnect, { action: "disconnect", connectionId: request.connection.connectionId })).rejects.toThrow("synthetic stop write failure");
  // The wallet's decline arrives afterwards, at the same clock time. It is a later event, not a new cause.
  request.reply.reject(new WalletUserRejectedError());
  await vi.waitFor(() => expect(w.run(() => w.records.authority(request.attemptId)?.sdk_pending)).toBe(0));
  expect(w.now().toISOString()).toBe(revokedAt);
  expect(w.run(() => w.records.approvalEnd(request.attemptId))).toBe("revocation");
  expect(w.run(() => w.records.request(request.attemptId))).toMatchObject({ requestStatus: "awaiting_signature", revision: 0 });
  db.exec("DROP TRIGGER refuse_stop");
  await readers.status_only_card(f, request.waiting);
  expect(w.run(() => w.records.request(request.attemptId))).toMatchObject({ requestStatus: "stopped", reason: disconnectReason, updatedAt: revokedAt });
  expect(db.prepare("SELECT to_status, reason FROM review_status_transitions WHERE attempt_id=? AND to_status IN ('stopped','request_failed')").all(request.attemptId))
    .toEqual([{ to_status: "stopped", reason: disconnectReason }]);
  expect(w.submit).not.toHaveBeenCalled();
});

it.each(["not_dispatched", "ambiguous_failure"] as const)(
  "keeps an ended signing deadline as the cause through a Disconnect in the dispatch grace (child answer: %s)", async (answer) => {
    const f = await fixture(), w = f.wallet, request = await waitingRequest(f);
    const deadline = w.run(() => w.records.authority(request.attemptId)!.signature_deadline);
    w.advance(SIGNATURE_WAIT_MS + Math.floor(SIGN_DISPATCH_DECISION_GRACE_MS / 2));
    // A Disconnect admitted after the deadline is not a new cause for the ended approval.
    const disconnected = await w.act(await w.createDisconnection(), { action: "disconnect", connectionId: request.connection.connectionId });
    expect(disconnected.error).toBeUndefined();
    expect(w.run(() => w.records.request(request.attemptId))).toMatchObject({ requestStatus: "awaiting_signature", revision: 0 });
    expect(w.run(() => w.records.authority(request.attemptId))).toMatchObject({ can_submit: 0 });
    w.advance(1);
    const answeredAt = w.now().toISOString();
    request.reply.reject(answer === "not_dispatched" ? new WalletSignNotDispatchedError("deadline_passed") : new Error("Synthetic child failure"));
    await vi.waitFor(() => expect(w.run(() => w.records.authority(request.attemptId)?.sdk_pending)).toBe(0));
    const ended = w.run(() => w.records.request(request.attemptId))!;
    expect(ended.requestStatus).toBe("request_failed");
    expect(ended.reason).not.toContain("disconnection");
    if (answer === "not_dispatched") {
      // The child's typed refusal clarifies non-dispatch, at its own observation time.
      expect(ended).toMatchObject({ reason: `${new WalletSignNotDispatchedError("deadline_passed").message} Nothing was submitted.`, updatedAt: answeredAt });
    } else {
      // An ambiguous late failure leaves the deadline as the cause, recorded at the original deadline.
      expect(ended).toMatchObject({ reason: "Local signing wait expired. The wallet request may still be open.", updatedAt: deadline });
    }
    expect(w.sign).toHaveBeenCalledOnce(); expect(w.submit).not.toHaveBeenCalled();
  });

it("requires live signing authority again after the awaited network check, before the session check", async () => {
  const f = await fixture(), w = f.wallet, { connection } = await w.approve(), ready = await w.prepare(connection.connectionId);
  const entered = deferred<void>(), release = deferred<void>();
  w.verifyNetwork.mockImplementationOnce(async () => { entered.resolve(); await release.promise; });
  await w.act(ready.card, { action: "request_signature", connectionId: connection.connectionId, account: w.account, reviewRevision: ready.session.reviewRevision });
  await entered.promise;
  const attemptId = w.run(() => w.records.currentRequest(ready.session.id)!.attemptId);
  const verifiedAt = w.run(() => w.records.request(attemptId)!.signatureVerifiedAt);
  expect(verifiedAt).toEqual(expect.any(String));
  // The user stops the approval while the network check runs; the card offers exactly that effect.
  const card = await w.read(ready.card);
  expect(card.snapshot.data).toMatchObject({ stopEffect: "approval_wait", allowedActions: expect.arrayContaining(["stop_waiting"]) });
  expect((await w.act(card, { action: "stop_waiting" })).error).toBeUndefined();
  const binds = vi.spyOn(w.runtime, "bind");
  release.resolve();
  await vi.waitFor(() => expect(w.run(() => w.records.authority(attemptId)?.sdk_pending)).toBe(0));
  // No session check was started through the wallet run after the approval ended.
  expect(binds).not.toHaveBeenCalled();
  const stopped = w.run(() => w.records.request(attemptId))!;
  expect(stopped).toMatchObject({ requestStatus: "stopped", signatureVerifiedAt: verifiedAt });
  expect(stopped.submissionAdmittedAt).toBeUndefined();
  expect(w.submit).not.toHaveBeenCalled();
});

// `loss_after_reply`: the wallet's signed reply reaches the parent, which then processes its digest
// (awaited) before the verifier. A service loss in that window is applied through the runtime's own
// fence, delivered at the parent's first authority check after the digest: a controlled interleaving
// at the store boundary, since the live SDK exposes no hook inside digest processing. The protected
// branch is that check returning closed. `child_never_returns`: the SDK child is lost while the sign
// command is open and never returns the reply, so that check is never reached.
it.each(["loss_after_reply", "child_never_returns"] as const)(
  "requires live signing authority again before the signature verifier that follows digest processing (%s)", async (variant) => {
    const f = await fixture(), w = f.wallet, open = vi.spyOn(w.records, "signingOpen"), replies = vi.spyOn(w.records, "signReplyReceived");
    const binds = vi.spyOn(w.runtime, "bind");
    // Session checks made before the reply (the pre-sign check) are counted up to the interleaving.
    let attemptId: string, bindsAtCheck = 0;
    if (variant === "loss_after_reply") {
      const { connection } = await w.approve(), ready = await w.prepare(connection.connectionId);
      open.mockImplementationOnce((id: string, runId: string) => {
        bindsAtCheck = binds.mock.calls.length;
        w.runtime.fail("initialization_failed");
        return SqliteWalletWorkflowStore.prototype.signingOpen.call(w.records, id, runId);
      });
      await w.act(ready.card, { action: "request_signature", connectionId: connection.connectionId, account: w.account, reviewRevision: ready.session.reviewRevision });
      attemptId = w.run(() => w.records.currentRequest(ready.session.id)!.attemptId);
    } else {
      const request = await waitingRequest(f), exit = w.holdWalletExit();
      attemptId = request.attemptId; bindsAtCheck = binds.mock.calls.length;
      w.runtime.fail("initialization_failed"); exit();
    }
    await vi.waitFor(() => expect(w.run(() => w.records.authority(attemptId)?.sdk_pending)).toBe(0));
    expect(w.runtime.availability().status).not.toBe("available");
    expect(w.run(() => w.records.request(attemptId))).toMatchObject({ requestStatus: "request_failed",
      reason: "The wallet service stopped before submission. Nothing was submitted." });
    if (variant === "loss_after_reply") {
      // The reply reached the parent, and the check after its digest was reached and returned closed.
      expect(replies).toHaveBeenCalledWith(attemptId, true);
      expect(open).toHaveBeenCalledOnce(); expect(open.mock.calls[0]![0]).toBe(attemptId);
      expect(open.mock.results[0]).toEqual({ type: "return", value: false });
    } else {
      // No reply reached the parent; the run's exit record ended the attempt.
      expect(replies).not.toHaveBeenCalled(); expect(open).not.toHaveBeenCalled();
    }
    // Nothing after that point ran: no verifier, session check, network check or submission.
    expect(verifier).not.toHaveBeenCalled(); expect(binds).toHaveBeenCalledTimes(bindsAtCheck);
    expect(w.verifyNetwork).not.toHaveBeenCalled(); expect(w.submit).not.toHaveBeenCalled(); expect(w.sign).toHaveBeenCalledOnce();
  });

it("ends only one management card's wait when automatic checks are already stopped, proved by that card's own closure", async () => {
  const f = await fixture(), w = f.wallet, { connection } = await w.approve(), ready = await w.prepare(connection.connectionId);
  const submission = deferred<object>(); w.submit.mockImplementationOnce(() => submission.promise);
  await w.act(ready.card, { action: "request_signature", connectionId: connection.connectionId, account: w.account, reviewRevision: ready.session.reviewRevision });
  await vi.waitFor(() => expect(w.submit).toHaveBeenCalledOnce());
  const attemptId = w.run(() => w.records.currentRequest(ready.session.id)!.attemptId);
  const manage = () => w.run(() => w.cards.create("review", { mode: "manage", reviewSessionId: ready.session.id, attemptId }));
  const lookupCard = await manage();
  // The explicit check is admitted and held; automatic checks are not stopped yet.
  const readReceipt = w.chainRead.getMockImplementation()!, receipt = deferred<Awaited<ReturnType<typeof w.chainRead>>>();
  w.chainRead.mockImplementationOnce(() => receipt.promise);
  submission.resolve({});
  const accepted = await w.act(lookupCard, { action: "read_result" });
  expect(accepted.error).toBeUndefined();
  await vi.waitFor(() => expect(w.chainRead).toHaveBeenCalled());
  expect(accepted.snapshot.data).toMatchObject({ stopEffect: "result_observation" });
  // Another card stops automatic checks. The held card's offered stop changes scope, so it must select again.
  expect((await w.act(await manage(), { action: "stop_waiting" })).error).toBeUndefined();
  expect(w.run(() => w.records.authority(attemptId))).toMatchObject({ observation_stopped: 1, lookup_pending: 1 });
  const stale = await w.act({ ...accepted, permission: lookupCard.permission }, { action: "stop_waiting" });
  expect(stale.error).toMatchObject({ code: "card_conflict" });
  const staleRecord = () => {
    const stored = w.run(() => w.cardRecords.get(lookupCard.snapshot.cardId))!;
    return { ...stored, state: { ...stored.state, revision: accepted.snapshot.revision } };
  };
  await expect(w.run(() => w.workflow.act(staleRecord(), { action: "stop_waiting" }))).rejects.toThrow("does not match the card's current state");
  const current = await w.read(lookupCard);
  expect(current.snapshot.data).toMatchObject({ stopEffect: "card_wait", allowedActions: expect.arrayContaining(["stop_waiting"]) });
  // Stopping that wait writes nothing about the request, its observation or the issued check.
  const before = w.run(() => ({ request: w.records.request(attemptId), authority: w.records.authority(attemptId) }));
  const ended = await w.act(current, { action: "stop_waiting" });
  expect(ended.error).toBeUndefined();
  expect(ended.snapshot).toMatchObject({ state: "closed", reason: "cancelled" });
  const frozen = closedReviewCardSchema.parse(ended.snapshot.data);
  expect(frozen.stopEffect).toBe("card_wait");
  expect(frozen.result.message).toContain("This card stopped waiting for its transaction check.");
  expect(w.run(() => ({ request: w.records.request(attemptId), authority: w.records.authority(attemptId) }))).toEqual(before);
  // Only the exact replay (the selection the closure consumed) reads the ended card, with no effect,
  // before and after the issued check settles into the request history. The older selection, made
  // before the scope changed, and a different action stay conflicts; the original accepted check's
  // retry still returns the frozen card.
  const replays = async () => {
    const reads = w.chainRead.mock.calls.length, before = w.run(() => w.records.authority(attemptId));
    expect((await w.act(current, { action: "stop_waiting" })).error).toBeUndefined();
    await expect(w.run(() => w.workflow.act({ ...w.cardRecords.get(lookupCard.snapshot.cardId)!, state: { ...w.cardRecords.get(lookupCard.snapshot.cardId)!.state,
      revision: current.snapshot.revision } }, { action: "stop_waiting" }))).resolves.toBeUndefined();
    expect((await w.act({ ...accepted, permission: lookupCard.permission }, { action: "stop_waiting" })).error).toMatchObject({ code: "card_conflict" });
    await expect(w.run(() => w.workflow.act(staleRecord(), { action: "stop_waiting" }))).rejects.toThrow("does not match the card's current state");
    expect((await w.act(current, { action: "cancel" })).error).toMatchObject({ code: "card_conflict" });
    expect((await w.act({ ...accepted, permission: lookupCard.permission }, { action: "read_result" })).error).toBeUndefined();
    expect(w.chainRead).toHaveBeenCalledTimes(reads);
    expect(w.run(() => w.records.authority(attemptId))).toEqual(before);
    expect((await w.read(lookupCard)).snapshot).toMatchObject({ state: "closed", reason: "cancelled", revision: ended.snapshot.revision, data: { stopEffect: "card_wait" } });
  };
  await replays();
  receipt.resolve(await readReceipt());
  await vi.waitFor(() => expect(w.run(() => w.records.request(attemptId)?.requestStatus)).toBe("completed"));
  await replays();
  expect(w.submit).toHaveBeenCalledOnce();
});

// The registered card, session and Settings tools over the real stores and workflow.
async function registered(f: Fixture) {
  const w = f.wallet, server = new McpServer({ name: "delivery-fixture", version: "1" });
  const deps = { sessions: w.sessions, activityStore: w.activity, cards: { store: f.cards }, workflow: w.workflow,
    localSettings: f.localSettings, logger: w.logger } as unknown as McpServerDeps;
  registerCardTools(server, deps); registerSessionTools(server, deps); registerSettingsTools(server, deps);
  const client = new Client({ name: "delivery-client", version: "1" }, { capabilities: { extensions: { [EXTENSION_ID]: { mimeTypes: [RESOURCE_MIME_TYPE] } } } });
  const [a, b] = InMemoryTransport.createLinkedPair(); await w.run(() => server.connect(b)); await client.connect(a);
  close.push(async () => { await client.close(); await server.close(); });
  const call = async (name: string, input: Record<string, unknown>) => {
    const result = await w.run(() => client.callTool({ name, arguments: input }));
    expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
    return (result.structuredContent as { data: Record<string, unknown> }).data;
  };
  return { client, call };
}

it("never removes a newer connection's held response from an old Review's status-only or saved-URI read", async () => {
  const f = await fixture(), w = f.wallet, mcp = await registered(f);
  const old = await w.connectSession({ ...session(w.account, "old-connection"), grants: suiGrants([w.account], ["sui_signTransaction"]) });
  const review = await w.prepare(old.connection.connectionId);
  const ended = await w.act(await w.createDisconnection(), { action: "disconnect", connectionId: old.connection.connectionId });
  expect(ended.error).toBeUndefined();
  await vi.waitFor(() => expect(w.run(() => w.records.pendingConnectionOperations())).toEqual([]));
  const removals = () => vi.mocked(w.transport.disconnect).mock.calls.filter(([topic]) => topic === "newer-connection").length;
  const held = await heldResponse(f, "newer-connection");
  held.restore();
  const reference = { cardId: review.card.snapshot.cardId, permission: review.card.permission };
  await mcp.call(CARD_TOOLS.read, { ...reference, mode: "status_only" });
  await w.run(() => mcp.client.readResource({ uri: CARD_RESOURCE_PREFIX + reference.cardId }));
  await mcp.call(CARD_TOOLS.read, { ...reference, mode: "status_only" });
  // The response is recorded locally by those reads, but its removal stays with its own operation.
  expect(removals()).toBe(0);
  expect(w.run(() => w.workflow.hasUnrecordedConnectionResponse())).toBe(false);
  expect(w.run(() => w.records.operation(held.operation.operationId))).toMatchObject({ settlementPending: true });
  // The registered get of the newer Connect card finishes it once.
  await mcp.call(TOOL_NAMES.sessionGetWalletConnectionCard, { cardId: held.card.snapshot.cardId });
  await vi.waitFor(() => expect(w.run(() => w.records.operation(held.operation.operationId))).toMatchObject({ settlementPending: false }));
  await mcp.call(TOOL_NAMES.sessionGetWalletConnectionCard, { cardId: held.card.snapshot.cardId });
  await mcp.call(CARD_TOOLS.read, { ...reference, mode: "status_only" });
  expect(removals()).toBe(1);
  expect(vi.mocked(w.transport.disconnect).mock.calls.map(([topic]) => topic)).toEqual(["old-connection", "newer-connection"]);
  expect(w.sign).not.toHaveBeenCalled(); expect(w.submit).not.toHaveBeenCalled();
});

// The real wallet-service supervisor with a synthetic OS/IPC peer for each run (see WalletSdkPeer). Session
// checks reach the peer and are held there unanswered. Admission, storage and the workflow are real.
async function supervised() {
  const peers: WalletSdkPeer[] = [], starts: ("ready" | "hold")[] = [];
  const f = await settingsWorkflowFixture({ createRuntime: (directory) => new WalletSdkProcess({ dataDirectory: directory,
    projectId: "0".repeat(32), metadata: { name: "Delivery fixture", description: "Synthetic OS peer", url: "https://example.invalid" },
    spawn: () => { const peer = new WalletSdkPeer(starts.shift() ?? "ready"); peer.holdChecks = true; peers.push(peer); return peer as unknown as ChildProcess; } }) });
  close.push(f.close);
  close.push(async () => { for (const peer of peers) peer.finish(); await f.wallet.runtime.close(); });
  return { ...f, peers, starts };
}

// The restarted service's ready state cannot be saved when its child reports it. The first read that reaches
// the supervisor delivers that same ready snapshot again. The current connection's recorded session is not in
// that snapshot, so the ready state owes its run one session check. Only a read whose purpose allows it sends
// that check, once. In `check_read_refused` the first such read fails before the handoff and the check stays
// owed. `live_ready` is the control: the child's own ready state is saved at once and sends the check itself.
const retainedTopic = "retained-session";
it.each(["live_ready", "interaction_status", "status_only", "saved", "wait_end", "explicit_result", "settings_read", "check_read_refused"] as const)(
  "sends the session check a ready state owes its run once, only from a read whose purpose allows it (first: %s)", async (first) => {
    const f = await supervised(), w = f.wallet, mcp = await registered(f), db = new Database(join(w.directory, "activity.sqlite"));
    close.push(() => { db.exec("DROP TRIGGER IF EXISTS refuse_ready"); w.refuseReads(undefined); db.close(); });
    const recorded = { topic: retainedTopic, grants: suiGrants([w.account], ["sui_signTransaction"]),
      expiresAt: new Date(w.now().getTime() + 600_000).toISOString(), walletName: "Retained synthetic wallet" };
    // Declared prior journal approval of the current connection, not a real wallet UI approval.
    const { connectionId } = w.run(() => w.seedConnection(recorded)).connection;
    const review = (await w.run(() => w.sessions.createReviewSession([w.plan], w.now()))).session;
    const card = await w.run(() => w.cards.create("review", { reviewSessionId: review.id, connectionId, account: w.account }));
    // The restart's new run reports its ready state only when the test delivers it.
    f.starts.push("hold");
    const restart = await f.prepare({ kind: "restart_wallet_service" }); await f.confirm(restart);
    await vi.waitFor(() => expect(f.peers).toHaveLength(2));
    const peer = f.peers[1]!, run = w.runtime.runId;
    const checks = () => peer.commands.flatMap((command) => command.type === "check_session" ? [{ topic: command.topic, operationId: command.operationId }] : []);
    const owed = [{ topic: retainedTopic, operationId: connectionId }];
    const checkReported = () => w.logger.error.mock.calls.some(([, meta]) => isDeepStrictEqual(meta, { stage: "retained_session_check" }));
    if (first !== "live_ready") db.exec("CREATE TRIGGER refuse_ready BEFORE UPDATE OF run_id ON live_wallet_connections BEGIN SELECT RAISE(ABORT,'synthetic ready write failure'); END");
    peer.ready();
    if (first === "live_ready") {
      expect(w.runtime.availability()).toMatchObject({ status: "available", walletRunId: run });
      expect(checks()).toEqual(owed);
    } else {
      expect(w.runtime.availability()).toMatchObject({ status: "initializing", stage: "state_sync", walletRunId: run });
      db.exec("DROP TRIGGER refuse_ready");
      const reference = { cardId: card.snapshot.cardId, permission: card.permission };
      if (first === "interaction_status") await mcp.call(TOOL_NAMES.sessionGetInteractionStatus, {});
      else if (first === "status_only" || first === "check_read_refused") await mcp.call(CARD_TOOLS.read, { ...reference, mode: "status_only" });
      else if (first === "saved") await w.run(() => mcp.client.readResource({ uri: CARD_RESOURCE_PREFIX + reference.cardId }));
      else if (first === "wait_end") await w.run(() => w.workflow.readReview(review.id, { kind: "settle_only" }));
      else if (first === "explicit_result") await mcp.call(TOOL_NAMES.sessionGetExecutionResult, { reviewSessionId: review.id });
      else await f.read(restart);
      // Every first read saves the same ready state: the run is available and holds the recorded connection.
      expect(w.runtime.availability()).toMatchObject({ status: "available", walletRunId: run });
      expect(db.prepare("SELECT run_id AS runId, topic FROM live_wallet_connections WHERE id=?").get(connectionId)).toEqual({ runId: run, topic: retainedTopic });
      if (first === "interaction_status") expect(checks()).toEqual(owed);
      else {
        expect(checks()).toEqual([]);
        if (first === "check_read_refused") {
          // A regular Review status read may send the check, but the check cannot read the recorded
          // connection before its handoff. The record itself is intact; the read fails and nothing is sent.
          expect(checkReported()).toBe(false);
          w.refuseReads(/live_wallet_connections/);
          const refused = await w.run(() => mcp.client.callTool({ name: TOOL_NAMES.sessionGetReviewStatus, arguments: { reviewSessionId: review.id } }));
          expect(refused.isError).toBe(true);
          expect(checkReported()).toBe(true);
          expect(db.prepare("SELECT topic FROM live_wallet_connections WHERE id=?").get(connectionId)).toEqual({ topic: retainedTopic });
          expect(checks()).toEqual([]);
          w.refuseReads(undefined);
        }
        // The next read whose purpose allows it sends the owed check.
        await mcp.call(TOOL_NAMES.sessionGetInteractionStatus, {});
        expect(checks()).toEqual(owed);
      }
    }
    // The check was handed to the run: later reads of either purpose never send it again.
    await mcp.call(TOOL_NAMES.sessionGetInteractionStatus, {});
    await mcp.call(TOOL_NAMES.sessionGetExecutionResult, { reviewSessionId: review.id });
    expect(checks()).toEqual(owed);
    expect(peer.commands.map((command) => command.type)).toEqual(["init", "check_session"]);
    expect(w.submit).not.toHaveBeenCalled();
  });

it.each(["normal_card_read", "operation_get"] as const)("finishes the owed removal once when the %s of the same Connect operation is the first consumer", async (consumer) => {
  const f = await fixture(), w = f.wallet, held = await heldResponse(f, `exact-${consumer}`);
  held.restore();
  if (consumer === "normal_card_read") await w.read(held.card); else await w.run(() => w.cards.readWalletOperation(held.card.snapshot.cardId));
  await vi.waitFor(() => expect(w.run(() => w.records.operation(held.operation.operationId))).toMatchObject({ settlementPending: false }));
  expect(w.transport.disconnect).toHaveBeenCalledOnce(); expect(w.transport.disconnect).toHaveBeenCalledWith(held.approved.topic);
  await w.read(held.card); await w.run(() => w.cards.readWalletOperation(held.card.snapshot.cardId));
  expect(w.transport.disconnect).toHaveBeenCalledOnce();
});

const lostReason = "The wallet service stopped before submission. Nothing was submitted.";
const changedReason = "The wallet connection changed or became unavailable before submission. Nothing was submitted.";

// An external interruption is retained for its approval before the first write that applies it. Storage
// refuses every connection update; the SDK child's exit (which ends the pending sign command) is held.
it.each(["service_loss", "grant_change_then_loss"] as const)(
  "keeps the first observed interruption as the cause when its connection update is refused (%s) and refuses the stop already displayed", async (order) => {
    const f = await fixture(), w = f.wallet, db = new Database(join(w.directory, "activity.sqlite"));
    close.push(() => { db.exec("DROP TRIGGER IF EXISTS refuse_connection"); db.close(); });
    const request = await waitingRequest(f);
    expect(request.waiting.snapshot.data).toMatchObject({ stopEffect: "approval_wait", allowedActions: expect.arrayContaining(["stop_waiting"]) });
    const exit = w.holdWalletExit(), binds = vi.spyOn(w.runtime, "bind");
    db.exec("CREATE TRIGGER refuse_connection BEFORE UPDATE ON live_wallet_connections BEGIN SELECT RAISE(ABORT,'synthetic connection write failure'); END");
    const observedAt = w.now().toISOString();
    if (order === "service_loss") w.runtime.fail("initialization_failed");
    // A Sui grant change: its review and approval walk succeeds inside the observation, the connection
    // update then refuses the whole write, and the refused observation fences the service (a loss).
    else w.notify({ topic: "fixture-topic", grants: suiGrants([w.account], ["sui_signTransaction"]), expiresAt: request.connection.expiresAt }, ["sui:mainnet"]);
    expect(w.runtime.availability().status).not.toBe("available");
    expect(w.run(() => w.records.request(request.attemptId))).toMatchObject({ requestStatus: "awaiting_signature", revision: 0 });
    expect(w.run(() => w.records.approvalEnd(request.attemptId))).toBe("revocation");
    // The stop shown before the interruption is not admitted as a user stop; the refused loss record
    // keeps the card's reads failing closed.
    await expect(w.act(request.waiting, { action: "stop_waiting" })).rejects.toThrow("synthetic connection write failure");
    expect(w.run(() => w.records.request(request.attemptId))).toMatchObject({ requestStatus: "awaiting_signature", revision: 0 });
    // The child's exit ends the sign command; its outcome is recorded with the first cause and its time.
    exit();
    await vi.waitFor(() => expect(w.run(() => w.records.request(request.attemptId)?.requestStatus)).not.toBe("awaiting_signature"));
    const cause = order === "service_loss" ? { requestStatus: "request_failed", reason: lostReason } : { requestStatus: "stopped", reason: changedReason };
    expect(w.run(() => w.records.request(request.attemptId))).toMatchObject({ ...cause, updatedAt: observedAt });
    // Storage returns: the loss record is saved; the cause and the ended card stay, and the same stop is refused.
    db.exec("DROP TRIGGER refuse_connection");
    expect((await w.read(request.waiting)).snapshot.state).toBe("closed");
    expect((await w.act(request.waiting, { action: "stop_waiting" })).error).toMatchObject({ code: "card_conflict" });
    expect(w.run(() => w.records.request(request.attemptId))).toMatchObject(cause);
    expect(db.prepare("SELECT reason FROM review_status_transitions WHERE attempt_id=? AND to_status IN ('stopped','request_failed')").all(request.attemptId))
      .toEqual([{ reason: cause.reason }]);
    // Neither the signature verifier nor any session check, network check or submission ran.
    expect(verifier).not.toHaveBeenCalled(); expect(binds).not.toHaveBeenCalled();
    expect(w.verifyNetwork).not.toHaveBeenCalled(); expect(w.submit).not.toHaveBeenCalled(); expect(w.sign).toHaveBeenCalledOnce();
  });

// The interruption's affected approvals cannot even be read: the store's SQLite connection refuses every
// read of the request authority table (a synthetic storage refusal; writes and other reads continue). The
// scoped interruption itself is kept and signing stays closed. A later interruption (the loss caused by the
// refused observation) and the signing callback arrive before resolution. The dependent actions fail
// instead of recording any cause; once reads return, the first observed interruption is the recorded cause,
// and the restarted service admits and submits a new approval that does not inherit it.
// In the `unread_connection` cases the session's own connection record cannot be read when the session
// change arrives: the snapshot is kept before that read, and the refused observation fences the service.
// Only a Sui grant change is a cause of its own; a metadata-only change leaves the loss as the cause.
it.each(["service_loss", "grant_change_then_loss", "grant_change_unread_connection", "metadata_change_unread_connection"] as const)(
  "keeps the first observed interruption when its affected approvals cannot be read (%s), through the next admitted approval", async (order) => {
    const f = await fixture(), w = f.wallet, db = new Database(join(w.directory, "activity.sqlite"));
    close.push(() => { w.refuseReads(undefined); db.close(); });
    const request = await waitingRequest(f), firstRun = w.runtime.runId;
    const exit = w.holdWalletExit(), binds = vi.spyOn(w.runtime, "bind");
    // Observed through the test's own connection, which the refusal does not affect.
    const stored = (attemptId: string) => db.prepare(`SELECT r.request_status AS requestStatus, r.reason, r.updated_at AS updatedAt, l.sdk_pending AS sdkPending
      FROM review_requests r JOIN live_request_authority l USING (attempt_id) WHERE attempt_id=?`).get(attemptId) as Record<string, unknown>;
    const terminal = () => db.prepare("SELECT reason FROM review_status_transitions WHERE attempt_id=? AND to_status IN ('stopped','request_failed')").all(request.attemptId);
    const unreadConnection = order.endsWith("unread_connection");
    w.refuseReads(unreadConnection ? /live_wallet_connections/ : /live_request_authority/);
    const observedAt = w.now().toISOString();
    if (order === "service_loss") w.runtime.fail("initialization_failed");
    else if (order === "metadata_change_unread_connection") {
      w.notify({ topic: "fixture-topic", grants: request.connection.grants, expiresAt: request.connection.expiresAt, walletName: "Renamed Wallet" }, []);
    } else w.notify({ topic: "fixture-topic", grants: suiGrants([w.account], ["sui_signTransaction"]), expiresAt: request.connection.expiresAt }, ["sui:mainnet"]);
    expect(w.runtime.availability().status).not.toBe("available");
    // Signing stays closed and data replacement waits, without any read of the affected approvals.
    expect(w.run(() => w.records.hasUnsavedSignatureOutcome())).toBe(true);
    expect(() => w.run(() => w.localData.assertReplacementAllowed(w.now()))).toThrow();
    // The stop shown before the interruption fails with the refused read; it is not admitted as a user stop.
    await expect(w.act(request.waiting, { action: "stop_waiting" })).rejects.toThrow("Synthetic storage read refusal");
    expect(stored(request.attemptId)).toMatchObject({ requestStatus: "awaiting_signature", reason: null });
    expect(terminal()).toEqual([]);
    // Reads return, and before anything resolved the kept observations, the child's exit ends the sign
    // command: that later callback is resolved behind them and records the first cause at its own time.
    w.refuseReads(undefined);
    w.advance(1_000);
    exit();
    const cause = order === "service_loss" || order === "metadata_change_unread_connection"
      ? { requestStatus: "request_failed", reason: lostReason } : { requestStatus: "stopped", reason: changedReason };
    await vi.waitFor(() => expect(stored(request.attemptId)).toMatchObject({ ...cause, updatedAt: observedAt, sdkPending: 0 }));
    expect((await w.read(request.waiting)).snapshot.state).toBe("closed");
    expect(terminal()).toEqual([{ reason: cause.reason }]);
    expect((await w.act(request.waiting, { action: "stop_waiting" })).error).toMatchObject({ code: "card_conflict" });
    expect(w.run(() => w.records.hasUnsavedSignatureOutcome())).toBe(false);
    expect(verifier).not.toHaveBeenCalled(); expect(binds).not.toHaveBeenCalled();
    expect(w.verifyNetwork).not.toHaveBeenCalled(); expect(w.submit).not.toHaveBeenCalled();
    // The next eligible action: an explicit restart, then a new approval on the same connection.
    const restart = await f.prepare({ kind: "restart_wallet_service" });
    expect((await f.confirm(restart)).error).toBeUndefined();
    await vi.waitFor(() => expect(w.runtime.availability().status).toBe("available"));
    expect(w.runtime.runId).not.toBe(firstRun);
    const next = await w.prepare(request.connection.connectionId);
    expect((await w.act(next.card, { action: "request_signature", connectionId: request.connection.connectionId, account: w.account,
      reviewRevision: next.session.reviewRevision })).error).toBeUndefined();
    await vi.waitFor(() => expect(w.submit).toHaveBeenCalledOnce());
    const admitted = w.run(() => w.records.currentRequest(next.session.id))!;
    expect(admitted.attemptId).not.toBe(request.attemptId);
    expect(stored(admitted.attemptId)).toMatchObject({ reason: null });
    expect(verifier).toHaveBeenCalledOnce(); expect(w.sign).toHaveBeenCalledTimes(2);
    expect(stored(request.attemptId)).toMatchObject(cause); expect(terminal()).toEqual([{ reason: cause.reason }]);
  });

// A Sui grant change is observed while its affected approvals cannot be read (a synthetic refusal of exactly
// the interruption's read of affected approvals on the store's connection; other reads continue), so the change
// stays unresolved and the service stays available. Only the same-account guard of a new Review depends on it
// and fails closed; an earlier, independent request of that account is still read. Once reads return, the
// new Review is prepared.
const affectedApprovalsRead = /SELECT l\.attempt_id,l\.signature_deadline FROM live_request_authority/;
it("fails only a new Review's same-account guard closed while a retained interruption cannot be resolved, not an independent request's reads", async () => {
  const f = await fixture(), w = f.wallet;
  close.push(() => w.refuseReads(undefined));
  const { connection } = await w.approve(), first = await w.prepare(connection.connectionId);
  expect((await w.act(first.card, { action: "request_signature", connectionId: connection.connectionId, account: w.account,
    reviewRevision: first.session.reviewRevision })).error).toBeUndefined();
  await vi.waitFor(() => expect(w.submit).toHaveBeenCalledOnce());
  const attemptId = w.run(() => w.records.currentRequest(first.session.id)!.attemptId);
  await vi.waitFor(async () => { await w.read(first.card); expect(w.run(() => w.records.request(attemptId)?.requestStatus)).toBe("completed"); });
  const created = await w.run(() => w.sessions.createReviewSession([w.plan], w.now()));
  const next = await w.run(() => w.cards.create("review", { reviewSessionId: created.session.id, connectionId: connection.connectionId, account: w.account }));
  w.refuseReads(affectedApprovalsRead);
  w.notify({ topic: "fixture-topic", grants: suiGrants([w.account], ["sui_signTransaction"]), expiresAt: connection.expiresAt }, ["sui:mainnet"]);
  expect(w.runtime.availability().status).toBe("available");
  // The fault is active: the new Review's preparation guard cannot be decided and fails closed.
  await expect(w.act(next, { action: "prepare_review", connectionId: connection.connectionId, account: w.account, reviewRevision: 0 }))
    .rejects.toThrow("Synthetic storage read refusal");
  expect(w.run(() => w.records.currentRequest(created.session.id))).toBeUndefined();
  // The independent, completed request is still read through its card and its status.
  expect((await w.read(first.card)).snapshot.data).toMatchObject({ request: { attemptId, requestStatus: "completed" } });
  expect(await w.run(() => w.workflow.readReview(first.session.id, { kind: "status" }))).toMatchObject({ request: { attemptId, requestStatus: "completed" } });
  // Reads return: the new Review on the same account is prepared.
  w.refuseReads(undefined);
  expect((await w.act(next, { action: "prepare_review", connectionId: connection.connectionId, account: w.account, reviewRevision: 0 })).error).toBeUndefined();
  await vi.waitFor(async () => expect((await w.run(() => w.sessions.getReviewSession(created.session.id, w.now)))?.status).toBe("ready_for_wallet_review"));
  expect(w.submit).toHaveBeenCalledOnce();
});

// The parent has received the wallet's reply, and the stored request cannot be read at its first stored check
// before validation, the live-authority check (a synthetic refusal of exactly that read on the store's
// connection; other reads continue). Before the deadline, the refusal meets the check's own request read;
// after it, it meets the deadline synchronization's read while recording the deadline. Either way the reply is kept as not
// submitted from receipt, nothing is verified or submitted, the approval is reported as settling rather than
// still checking a reply, and the next read records the first cause: the kept reply, or the deadline.
const requestRead = /a\.address AS account, e\.result_json/;
it.each(["before_deadline", "after_deadline"] as const)(
  "records a received reply as not submitted when its request cannot be read (%s), through the next same-account approval", async (timing) => {
    const f = await fixture(), w = f.wallet, db = new Database(join(w.directory, "activity.sqlite"));
    close.push(() => { w.refuseReads(undefined); db.close(); });
    const request = await waitingRequest(f), binds = vi.spyOn(w.runtime, "bind");
    const stored = () => db.prepare("SELECT request_status AS requestStatus, reason, updated_at AS updatedAt FROM review_requests WHERE attempt_id=?")
      .get(request.attemptId) as Record<string, unknown>;
    const deadline = (db.prepare("SELECT signature_deadline FROM live_request_authority WHERE attempt_id=?").get(request.attemptId) as { signature_deadline: string }).signature_deadline;
    if (timing === "after_deadline") w.advance(SIGNATURE_WAIT_MS + SIGN_DISPATCH_DECISION_GRACE_MS);
    const receivedAt = w.now().toISOString();
    const cause = timing === "before_deadline"
      ? { requestStatus: "request_failed", reason: "Submission checks could not be completed. Nothing was submitted.", updatedAt: receivedAt }
      : { requestStatus: "request_failed", reason: "The wallet returned a signature, but the signing deadline passed before it was verified. Nothing was submitted.", updatedAt: deadline };
    w.refuseReads(requestRead);
    request.reply.resolve(request.signed());
    await vi.waitFor(() => expect(w.run(() => w.records.walletReplyReceived(request.attemptId))).toBe(true));
    // The attempt is closed as an unsaved outcome, not a revocation, and nothing can replace or stop it.
    await vi.waitFor(() => expect(w.run(() => w.records.approvalEnd(request.attemptId))).toBe("outcome"));
    expect(w.run(() => w.records.hasUnsavedSignatureOutcome())).toBe(true);
    expect(() => w.run(() => w.localData.assertReplacementAllowed(w.now()))).toThrow();
    await expect(w.act(request.waiting, { action: "stop_waiting" })).rejects.toThrow("Synthetic storage read refusal");
    expect(stored()).toMatchObject({ requestStatus: "awaiting_signature", reason: null });
    // Storage returns: the next read records (or keeps) that cause, and the stop shown earlier is refused.
    w.refuseReads(undefined);
    w.advance(1_000);
    if (timing === "after_deadline") {
      // A deadline can end the approval without a retained cause. If the outer
      // transaction rolls back, the next pass still needs the reply as evidence.
      expect(() => w.run(() => f.records.transaction(() => {
        w.records.advanceRequestDeadlines(w.now(), request.attemptId);
        expect(w.records.request(request.attemptId)?.requestStatus).toBe("request_failed");
        throw new Error("outer rollback");
      }))).toThrow("outer rollback");
      expect(stored().requestStatus).toBe("awaiting_signature");
      expect(w.run(() => w.records.walletReplyReceived(request.attemptId))).toBe(true);
    }
    const read = await w.read(request.waiting);
    expect(stored()).toMatchObject(cause);
    expect(w.run(() => w.records.walletReplyReceived(request.attemptId))).toBe(false);
    expect(read.snapshot.state).toBe("closed");
    expect((await w.act(request.waiting, { action: "stop_waiting" })).error).toMatchObject({ code: "card_conflict" });
    expect(w.run(() => w.records.hasUnsavedSignatureOutcome())).toBe(false);
    expect(db.prepare("SELECT reason FROM review_status_transitions WHERE attempt_id=? AND to_status IN ('stopped','request_failed')").all(request.attemptId))
      .toEqual([{ reason: cause.reason }]);
    expect(verifier).not.toHaveBeenCalled(); expect(binds).not.toHaveBeenCalled();
    expect(w.verifyNetwork).not.toHaveBeenCalled(); expect(w.submit).not.toHaveBeenCalled();
    // The next legitimate Review on the same account is admitted and submitted once; the kept reply is not reused.
    const next = await w.prepare(request.connection.connectionId);
    expect((await w.act(next.card, { action: "request_signature", connectionId: request.connection.connectionId, account: w.account,
      reviewRevision: next.session.reviewRevision })).error).toBeUndefined();
    await vi.waitFor(() => expect(w.submit).toHaveBeenCalledOnce());
    expect(w.run(() => w.records.currentRequest(next.session.id))!.attemptId).not.toBe(request.attemptId);
    expect(verifier).toHaveBeenCalledOnce(); expect(w.sign).toHaveBeenCalledTimes(2);
    expect(stored()).toMatchObject(cause);
  });

// The positive control of the check above: it returns open, the actual SDK verifier then runs on the
// returned reply, and the network check and submission follow it in that order.
it("runs the signature verifier once for an approval that stays current (control)", async () => {
  const f = await fixture(), w = f.wallet, { connection } = await w.approve(), ready = await w.prepare(connection.connectionId);
  const open = vi.spyOn(w.records, "signingOpen");
  await w.act(ready.card, { action: "request_signature", connectionId: connection.connectionId, account: w.account, reviewRevision: ready.session.reviewRevision });
  await vi.waitFor(() => expect(w.submit).toHaveBeenCalledOnce());
  const attemptId = w.run(() => w.records.currentRequest(ready.session.id)!.attemptId);
  expect(open.mock.calls[0]![0]).toBe(attemptId); expect(open.mock.results[0]).toEqual({ type: "return", value: true });
  expect(verifier).toHaveBeenCalledOnce(); expect(w.verifyNetwork).toHaveBeenCalledOnce();
  const [bytes, signature, options] = verifier.mock.calls[0]!;
  expect(options).toMatchObject({ address: w.account });
  const [submittedBytes, submittedSignature] = w.submit.mock.calls[0]! as unknown as [Uint8Array, string];
  expect(Buffer.from(bytes)).toEqual(Buffer.from(submittedBytes)); expect(signature).toBe(submittedSignature);
  await expect(verifier.mock.results[0]!.value).resolves.toBeDefined();
  const order = [open.mock.invocationCallOrder[0]!, verifier.mock.invocationCallOrder[0]!,
    w.verifyNetwork.mock.invocationCallOrder[0]!, w.submit.mock.invocationCallOrder[0]!];
  expect(order).toEqual([...order].sort((a, b) => a - b));
});

it.each(["confirmed", "unconfirmed"] as const)(
  "saves a sent removal's %s result after two service restarts from a local read made before the second run is ready, sending it once", async (outcome) => {
    const f = await fixture(), w = f.wallet, topic = `two-restarts-${outcome}`, firstRun = w.runtime.runId;
    const removal = await sentRemoval(f, topic);
    removal.refuseResult();
    if (outcome === "confirmed") removal.reply.resolve(); else removal.reply.reject(new Error("Synthetic lost removal reply"));
    await vi.waitFor(() => expect(w.logger.error).toHaveBeenCalledWith("Wallet operation failed", { stage: "callback_record" }));
    // No early release: the operation stays pending and profile replacement stays refused.
    const held = () => {
      expect(removal.stored()).toMatchObject({ operation: { settlementPending: true }, connection: { topic, connection: { status: "stopped" } } });
      expect(w.run(() => w.workflow.hasHeldConnectionWork())).toBe(true);
      expect(() => w.run(() => w.localData.assertReplacementAllowed(w.now()))).toThrow("A wallet request is still unsettled.");
    };
    const restart = async () => {
      const card = await f.prepare({ kind: "restart_wallet_service" });
      expect(view(card).allowedActions).toContain("settings_confirm");
      expect((await f.confirm(card)).error).toBeUndefined();
    };
    held();
    await restart();
    await vi.waitFor(() => expect(w.runtime.availability().status).toBe("available"));
    const secondRun = w.runtime.runId;
    expect(secondRun).not.toBe(firstRun);
    held();
    // The second restart's run is held by the test before it becomes ready.
    const entered = deferred<void>(), gate = deferred<void>();
    w.transport.cleanupPairings = async () => { entered.resolve(); await gate.promise; };
    await restart();
    await entered.promise;
    expect(w.runtime.runId).not.toBe(secondRun);
    expect(w.runtime.availability().status).toBe("initializing");
    expect(removal.stored().connection.runId).toBe(secondRun);
    held();
    // Storage returns. A local read during that startup saves the result under its original operation.
    removal.restoreResult();
    await readers.interaction_status(f);
    const status = outcome === "confirmed" ? "disconnected" : "failed";
    expect(removal.stored()).toMatchObject({ operation: { settlementPending: false }, connection: { topic, connection: { status } } });
    expect(w.run(() => w.workflow.hasHeldConnectionWork())).toBe(false);
    gate.resolve();
    await vi.waitFor(() => expect(w.runtime.availability().status).toBe("available"));
    await w.read(removal.card); await w.run(() => w.cards.readWalletOperation(removal.card.snapshot.cardId));
    expect(removal.stored()).toMatchObject({ operation: { settlementPending: false }, connection: { connection: { status } } });
    expect(removals(f, topic)).toBe(1);
    expect(() => w.run(() => w.localData.assertReplacementAllowed(w.now()))).not.toThrow();
    // The next valid action: a new Connect after a confirmed removal, an explicit Disconnect otherwise.
    if (outcome === "confirmed") expect((await w.createConnection()).snapshot.state).not.toBe("closed");
    else expect(w.run(() => w.workflow.reconcileConnectionContext())).toMatchObject({ canDisconnect: true, connection: { status: "failed" } });
    expect(removals(f, topic)).toBe(1);
    expect(w.sign).not.toHaveBeenCalled(); expect(w.submit).not.toHaveBeenCalled();
  });

// A Connect answer waits on its topic write; storage returns right before Stop connecting is pressed.
it.each([["stop_connection", "normal_card_read"], ["cancel", "operation_get"], ["stop_connection", "operation_wait"]] as const)(
  "sends no removal from the %s response after storage returned for a held Connect answer; the %s of that operation sends it once", async (stop, consumer) => {
    const f = await fixture(), w = f.wallet, mcp = await registered(f), held = await heldResponse(f, `stop-${stop}-${consumer}`);
    const topic = held.approved.topic, cardId = held.card.snapshot.cardId, permission = held.card.permission;
    // The running card as last displayed (reads fail closed while the answer cannot be recorded).
    const shown = w.run(() => w.cardRecords.get(cardId)!.state);
    expect(shown).toMatchObject({ state: "running" });
    held.restore();
    const press = { cardId, permission, revision: shown.revision,
      input: stop === "stop_connection" ? { action: stop, operationId: held.operation.operationId } : { action: stop } };
    await mcp.call(CARD_TOOLS.act, press);
    expect(w.run(() => w.cardRecords.get(cardId)?.state)).toMatchObject({ state: "closed", reason: "cancelled" });
    expect(removals(f, topic)).toBe(0);
    // The exact replay of the same stop returns the ended card; status-only and saved reads only record locally.
    await mcp.call(CARD_TOOLS.act, press);
    await mcp.call(CARD_TOOLS.read, { cardId, permission, mode: "status_only" });
    await w.run(() => mcp.client.readResource({ uri: CARD_RESOURCE_PREFIX + cardId }));
    expect(removals(f, topic)).toBe(0);
    expect(w.run(() => w.records.operation(held.operation.operationId))).toMatchObject({ status: "stopped", endReason: "user_stopped", settlementPending: true });
    // Reads of the closed card that may not continue its operation leave the answer held as it was.
    expect(w.run(() => w.workflow.hasUnrecordedConnectionResponse())).toBe(true);
    if (consumer === "normal_card_read") await mcp.call(CARD_TOOLS.read, { cardId, permission });
    else if (consumer === "operation_get") await mcp.call(TOOL_NAMES.sessionGetWalletConnectionCard, { cardId });
    else await mcp.call(TOOL_NAMES.sessionWaitWalletConnectionCard, { cardId, timeoutMs: 1 });
    await vi.waitFor(() => expect(w.run(() => w.records.operation(held.operation.operationId))).toMatchObject({ settlementPending: false }));
    expect(removals(f, topic)).toBe(1);
    await mcp.call(CARD_TOOLS.read, { cardId, permission }); await mcp.call(TOOL_NAMES.sessionGetWalletConnectionCard, { cardId });
    expect(removals(f, topic)).toBe(1);
    expect(w.run(() => w.cardRecords.get(cardId)?.state)).toMatchObject({ state: "closed", reason: "cancelled" });
    expect(w.sign).not.toHaveBeenCalled(); expect(w.submit).not.toHaveBeenCalled();
  });

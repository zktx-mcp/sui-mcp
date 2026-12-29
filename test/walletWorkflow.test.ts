import { previewBackup, confirmLocalRecords, confirmSettingsRecords, settingsWorkflowFixture } from "./fixtures/settingsWorkflow.js";
import { connectViewSchema } from "../src/core/session/workflowView.js";
import { seedReadAddressCleared } from "./fixtures/readAccount.js";
import { closedReviewCardSchema, workflowViewSchema } from "../src/core/session/workflowView.js";
import { suiGrants } from "./fixtures/walletGrants.js";
import { FixtureWalletRuntime } from "./fixtures/walletRuntime.js";
import { WalletWorkflow, signingFailureOutcome, verifyWalletSignature } from "../src/core/session/walletWorkflow.js";
import { WalletCommandNotSentError, WalletRunInterruptedError, WalletSignNotDispatchedError } from "../src/core/session/walletRuntime.js";
import { SIGN_DISPATCH_DECISION_GRACE_MS, SIGNATURE_WAIT_MS, lookupFailureMessages, requestProgress } from "../src/core/session/transactionRequest.js";
import Database from "better-sqlite3";
import { join } from "node:path";
import { DEFAULT_SUI_GRPC_URL, DEFAULT_SUI_GRAPHQL_URL } from "../src/runtime/config.js";
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Ed25519Keypair } from "@mysten/sui/keypairs/ed25519";
import { Secp384r1Keypair } from "@mysten/sui/keypairs/secp384r1";
import { MultiSigPublicKey } from "@mysten/sui/multisig";
import { getZkLoginSignature, toZkLoginPublicIdentifier } from "@mysten/sui/zklogin";
import { createMainnetGrpcClient } from "../src/core/suiEndpoint.js";
import { walletWorkflowFixture, deferred } from "./fixtures/walletWorkflow.js";
import { buildTestTransactionBytes } from "./fixtures/transactionMaterial.js";
import { findForbiddenMcpFields } from "../src/core/action/forbiddenFields.js";
import { waitForWalletConnection } from "../src/core/session/wait.js";
import { WalletUserRejectedError } from "../src/core/session/walletConnection.js";

const fixtures: Awaited<ReturnType<typeof walletWorkflowFixture>>[] = [];
async function fixture() { const value = await walletWorkflowFixture(); fixtures.push(value); return value; }
function readArchivedRequests(f: Awaited<ReturnType<typeof fixture>>) {
  const archive = f.run(() => f.localData.exportLocalDataSync(f.now()));
  return f.localData.validateBackupBytes(Buffer.from(JSON.stringify(archive))).data.reviewRequests;
}
afterEach(() => { for (const value of fixtures.splice(0)) value.close(); });

it("keeps ordinary signatures local and sends only zkLogin proofs for exact identities", async () => {
  const client = createMainnetGrpcClient("https://node.example.invalid");
  // A permissive node would also accept an alias. Only the node response is synthetic.
  const remote = vi.spyOn(client.core, "verifySignature").mockResolvedValue({ valid: true });
  const signer = Ed25519Keypair.generate(), address = signer.toSuiAddress();
  const bytes = await buildTestTransactionBytes(address);
  const { signature } = await signer.signTransaction(bytes);
  await verifyWalletSignature(bytes, signature, address, client);
  await expect(verifyWalletSignature(bytes, signature, Ed25519Keypair.generate().toSuiAddress(), client)).rejects.toThrow();
  expect(remote).not.toHaveBeenCalled();

  const issuer = "https://issuer.invalid";
  const proof = getZkLoginSignature({ inputs: {
    addressSeed: "1", headerBase64: "", proofPoints: { a: [], b: [], c: [] },
    issBase64Details: { value: Buffer.from(`"iss":"${issuer}",`).toString("base64url"), indexMod4: 0 }
  }, maxEpoch: "1", userSignature: [] });
  const key = toZkLoginPublicIdentifier(1n, issuer, { legacyAddress: false });
  const legacy = toZkLoginPublicIdentifier(1n, issuer, { legacyAddress: true });
  expect(legacy.toSuiAddress()).not.toBe(key.toSuiAddress());
  const group = MultiSigPublicKey.fromPublicKeys({ threshold: 2, publicKeys: [
    { publicKey: signer.getPublicKey(), weight: 1 }, { publicKey: key, weight: 1 }
  ] });
  const combined = group.combinePartialSignatures([signature, proof]);
  await expect(verifyWalletSignature(bytes, combined, address, client)).rejects.toThrow();
  expect(remote).not.toHaveBeenCalled();
  await verifyWalletSignature(bytes, proof, legacy.toSuiAddress(), client);
  await verifyWalletSignature(bytes, combined, group.toSuiAddress(), client);
  expect(remote.mock.calls).toEqual([legacy, key].map(identity => [{
    signature: proof, transaction: bytes, address: identity.toSuiAddress(), checkAddressAliases: false
  }]));
  remote.mockResolvedValue({ valid: false });
  await expect(verifyWalletSignature(bytes, combined, group.toSuiAddress(), client)).rejects.toThrow();
  expect(remote).toHaveBeenCalledTimes(3);
});

it("rejects Secp384r1 both as signer and as an unselected multisig key", async () => {
  const key = Secp384r1Keypair.generate(), other = Ed25519Keypair.generate();
  const group = MultiSigPublicKey.fromPublicKeys({ threshold: 1, publicKeys: [
    { publicKey: other.getPublicKey(), weight: 1 }, { publicKey: key.getPublicKey(), weight: 1 }
  ] });
  const bytes = await buildTestTransactionBytes(key.toSuiAddress());
  const { signature } = await key.signTransaction(bytes);
  await expect(verifyWalletSignature(bytes, signature, key.toSuiAddress())).rejects.toThrow(/Unsupported wallet/);
  const partial = await other.signTransaction(bytes);
  await expect(verifyWalletSignature(bytes, group.combinePartialSignatures([partial.signature]), group.toSuiAddress()))
    .rejects.toThrow(/Unsupported wallet/);
});

describe("stored wallet workflows", () => {
  it("keeps pairing private and creates it only after one admitted selection", async () => {
    const f = await fixture(); let card = await f.createConnection();
    expect(f.connect).not.toHaveBeenCalled();
    expect(findForbiddenMcpFields(card.snapshot)).toEqual([]);
    const first = await f.act(card, { action: "connect" });
    const duplicate = await f.act(card, { action: "connect" });
    expect(duplicate.error).toBeUndefined();
    expect(f.connect).toHaveBeenCalledOnce();
    card = await f.read(card);
    expect(card.walletDisplay?.pairingUri).toContain("wc:fixture");
    expect(JSON.stringify(card.snapshot)).not.toContain("symKey");
    expect(first.snapshot.state).toBe("running");
    expect(first.snapshot.data).toMatchObject({ operation: { status: "running", action: "connect" } });
    expect((await f.run(() => f.cards.readSaved(card.snapshot.cardId))).data).toEqual(card.snapshot.data);
    expect(f.connect).toHaveBeenCalledOnce();
  });

  it.each(["stop_connection", "cancel"] as const)("keeps a card ended by %s closed through late wallet approval and cleanup", async (action) => {
    const f = await fixture(), card = await f.createConnection(), cleanup = deferred<void>();
    vi.mocked(f.transport.disconnect).mockImplementationOnce(async (topic) => { await cleanup.promise; f.removeSession(topic); });
    await f.act(card, { action: "connect" });
    const waiting = await f.read(card), operation = connectViewSchema.parse(waiting.snapshot.data).operation!;
    const input = action === "stop_connection" ? { action, operationId: operation.operationId } : { action };
    const stopped = await f.act(waiting, input);
    expect(stopped.error).toBeUndefined();
    expect(stopped.snapshot).toMatchObject({ state: "closed", reason: "cancelled", data: {
      allowedActions: [], result: { pendingWork: "approval_response" }
    } });
    expect(stopped.walletDisplay).toBeUndefined();
    if (action === "stop_connection") expect((await f.act(waiting, input)).error).toBeUndefined();
    const terminalResult = f.run(() => f.records.operation(operation.operationId))!;
    f.approval.resolve({ topic: "fixture-topic", grants: suiGrants([f.account], ["sui_signTransaction"]),
      expiresAt: new Date(f.now().getTime() + 1_800_000).toISOString(), walletName: "Fixture Wallet" });
    await vi.waitFor(() => expect(f.transport.disconnect).toHaveBeenCalledWith("fixture-topic"));
    expect(f.run(() => f.activity.getActiveAccountSync())).toBeUndefined();
    expect((await f.read(card)).snapshot).toMatchObject({ state: "closed", reason: "cancelled", data: { allowedActions: [] } });
    cleanup.resolve();
    await vi.waitFor(() => expect(f.run(() => f.records.operation(operation.operationId)?.settlementPending)).toBe(false));
    expect(f.run(() => f.records.operation(operation.operationId))).toEqual({ ...terminalResult, settlementPending: false });
    const ended = await f.read(card);
    expect(ended.snapshot).toMatchObject({ state: "closed", reason: "cancelled", data: { allowedActions: [] } });
    expect(ended.snapshot.data).not.toHaveProperty("automaticAction");
    const bind = vi.spyOn(f.runtime, "bind");
    expect((await f.act(ended, { action: "connect" })).snapshot).toEqual(ended.snapshot);
    expect((await f.act(ended, { action: "connect", operationId: randomUUID() })).error).toMatchObject({ code: "card_conflict", message: "This card has ended. Ask in chat for a new request." });
    expect(bind).not.toHaveBeenCalled();
    const fresh = await f.run(() => f.cards.create("connect", {}));
    expect(workflowViewSchema.parse(fresh.snapshot.data).allowedActions).toContain("connect");
    expect(f.connect).toHaveBeenCalledOnce(); expect(f.sign).not.toHaveBeenCalled(); expect(f.submit).not.toHaveBeenCalled();
  });

  it("preserves the admitted units on actual receipt rows when the completed card is reopened", async () => {
    const f = await walletWorkflowFixture({ receiptDetails: true });
    fixtures.push(f);
    const { connection } = await f.approve();
    const { session, card } = await f.prepare(connection.connectionId);
    await f.act(card, { action: "request_signature", account: f.account, connectionId: connection.connectionId, reviewRevision: session.reviewRevision });
    await vi.waitFor(() => expect(f.run(() => f.records.currentRequest(session.id)?.requestStatus)).toBe("completed"));
    const saved = await f.run(() => f.cards.readSaved(card.snapshot.cardId));
    expect(saved?.data).toMatchObject({ receipt: { receipt: { balanceChanges: expect.arrayContaining([
      expect.objectContaining({ amountRaw: "-130", decimals: 9, symbol: "SUI" }),
      expect.objectContaining({ amountRaw: "122840506", decimals: 6, symbol: "USDC" })
    ]) } } });
    const original = f.run(() => f.cardRecords.getClosedState(card.snapshot.cardId))!;
    vi.spyOn(f.cardRecords, "getClosedState").mockReturnValue({ ...original, data: { nested: { privateKey: "public-test-marker" } } });
    await expect(f.run(() => f.cards.readSaved(card.snapshot.cardId))).rejects.toThrow(/forbidden field/);
    expect(f.sign).toHaveBeenCalledOnce();
  });

  it("binds a signed request to its reviewed bytes and records only verified chain effects as execution", async () => {
    const f = await fixture(); const { connection } = await f.approve(); const ready = await f.prepare(connection.connectionId);
    const input = { action: "request_signature", connectionId: connection.connectionId, account: f.account, reviewRevision: ready.session.reviewRevision };
    const response = await f.act(ready.card, input);
    expect(response.error).toBeUndefined();
    expect(response.snapshot.data).not.toHaveProperty("nextStateReadAfterMs");
    await f.act(ready.card, input);
    await vi.waitFor(() => expect(f.run(() => f.records.currentRequest(ready.session.id)?.requestStatus)).toBe("completed"));
    expect(f.sign).toHaveBeenCalledOnce(); expect(f.submit).toHaveBeenCalledOnce();
    const request = f.run(() => f.records.currentRequest(ready.session.id))!;
    expect(request.execution?.status).toBe("success");
    expect(request.execution?.txDigest).toBe(request.transactionDigest);
    expect(findForbiddenMcpFields(request)).toEqual([]);
    await f.run(() => f.cards.readSaved(ready.card.snapshot.cardId));
    expect(f.sign).toHaveBeenCalledOnce(); expect(f.submit).toHaveBeenCalledOnce();
  });

  it("keeps a local pairing-publication failure distinct from cancellation or a late approval", async () => {
    const f = await fixture(), card = await f.createConnection(), cleanup = deferred<void>();
    const db = new Database(join(f.directory, "activity.sqlite"));
    const expiryWrite = vi.spyOn(f.records, "pairingExpiry");
    vi.mocked(f.transport.disconnect).mockImplementationOnce(() => cleanup.promise);
    try {
      db.exec("CREATE TRIGGER reject_pairing_expiry BEFORE UPDATE OF expires_at ON wallet_connection_operations BEGIN SELECT RAISE(ABORT,'Synthetic pairing publication failure'); END");
      await f.act(card, { action: "connect" });
      await vi.waitFor(() => expect(expiryWrite).toHaveBeenCalledOnce());
      db.exec("DROP TRIGGER reject_pairing_expiry");
      const operation = f.run(() => f.records.pendingConnectionOperations()[0])!;
      expect(operation.status).toBe("running");
      expect(operation.endReason).toBeUndefined();
      expect(Date.parse(operation.expiresAt)).toBeGreaterThan(f.now().getTime());
      f.approval.resolve({ topic: "fixture-topic", grants: suiGrants([f.account], ["sui_signTransaction"]),
        expiresAt: new Date(f.now().getTime() + 1_800_000).toISOString(), walletName: "Fixture Wallet" });
      await vi.waitFor(() => expect(f.transport.disconnect).toHaveBeenCalledWith("fixture-topic"));
      expect(f.run(() => f.records.connection(operation.connectionId!)?.connection.reason))
        .toBe("This wallet connection was not accepted for account use.");
      cleanup.reject(new Error("Synthetic cleanup failure"));
      await vi.waitFor(() => expect(f.run(() => f.records.operation(operation.operationId)?.settlementPending)).toBe(false));
      expect(f.run(() => f.records.operation(operation.operationId))).toMatchObject({ status: "failed" });
      expect(f.run(() => f.records.operation(operation.operationId)?.endReason)).toBeUndefined();
      expect(f.run(() => f.records.connection(operation.connectionId!)?.connection.reason))
        .toBe("This wallet connection was not accepted for account use, and its removal could not be confirmed. Disconnect it before connecting again.");
      expect((await f.read(card)).snapshot).toMatchObject({ state: "closed", reason: "failed" });
      expect(f.run(() => f.activity.getActiveAccountSync())).toBeUndefined();
      expect(f.sign).not.toHaveBeenCalled(); expect(f.submit).not.toHaveBeenCalled();
    } finally { cleanup.resolve(); db.exec("DROP TRIGGER IF EXISTS reject_pairing_expiry"); db.close(); }
  });

  it.each(["declined", "unconfirmed"] as const)("reports a %s signing failure without inferring another cause", async (failure) => {
    const f = await fixture(), { connection } = await f.approve(), ready = await f.prepare(connection.connectionId);
    f.sign.mockRejectedValueOnce(failure === "declined" ? new WalletUserRejectedError() : new Error("User rejected"));
    await f.act(ready.card, { action: "request_signature", connectionId: connection.connectionId,
      account: f.account, reviewRevision: ready.session.reviewRevision });
    await vi.waitFor(() => expect(f.run(() => f.records.currentRequest(ready.session.id)?.requestStatus)).toBe("request_failed"));
    // A generic failure after the command was handed to the run proves neither
    // a wallet answer nor non-dispatch: the saved reason says only that.
    expect(f.run(() => f.records.currentRequest(ready.session.id)?.reason)).toBe(failure === "declined"
      ? "The wallet approval request was declined. Nothing was submitted."
      : "No wallet answer was confirmed for this approval request. The wallet may still show it; a later approval will not be submitted. Nothing was submitted.");
    expect(f.submit).not.toHaveBeenCalled();
    expect(f.run(() => f.records.currentRequest(ready.session.id)?.execution)).toBeUndefined();
  });

  it("keeps a decline whose status write failed through the callback release and a later deadline, without resending", async () => {
    const f = await fixture(), { connection } = await f.approve(), ready = await f.prepare(connection.connectionId);
    const db = new Database(join(f.directory, "activity.sqlite"));
    try {
      const reply = deferred<{ transactionBytes: string; signature: string }>(); f.sign.mockImplementationOnce(() => reply.promise);
      await f.act(ready.card, { action: "request_signature", connectionId: connection.connectionId,
        account: f.account, reviewRevision: ready.session.reviewRevision });
      await vi.waitFor(() => expect(f.sign).toHaveBeenCalledOnce());
      const attemptId = f.run(() => f.records.currentRequest(ready.session.id)!.attemptId);
      db.exec("CREATE TRIGGER refuse_decline BEFORE UPDATE OF request_status ON review_requests WHEN NEW.request_status='request_failed' BEGIN SELECT RAISE(ABORT,'synthetic decline write failure'); END");
      reply.reject(new WalletUserRejectedError());
      await vi.waitFor(() => expect(f.logger.error).toHaveBeenCalledWith("Wallet operation failed", { stage: "callback_record" }));
      // The release could not save the observed outcome, so it kept the callback.
      // The approval's revocation was committed by itself, apart from that write.
      expect(f.run(() => f.records.authority(attemptId))).toMatchObject({ sdk_pending: 1, can_submit: 0 });
      expect(f.run(() => f.records.request(attemptId)?.requestStatus)).toBe("awaiting_signature");
      expect(f.run(() => requestProgress("awaiting_signature", f.workflow.requestWork(attemptId), f.now()))).toBe("settlement_pending");
      db.exec("DROP TRIGGER refuse_decline");
      // The signing deadline applied before the repair keeps the observed cause.
      f.advance(SIGNATURE_WAIT_MS + SIGN_DISPATCH_DECISION_GRACE_MS);
      f.run(() => f.records.advanceRequestDeadlines(f.now()));
      expect(f.run(() => f.records.request(attemptId))).toMatchObject({ requestStatus: "request_failed",
        reason: "The wallet approval request was declined. Nothing was submitted." });
      const read = await f.run(() => f.workflow.readReview(ready.session.id, { kind: "status" }));
      expect(read?.request).toMatchObject({ requestStatus: "request_failed", reason: "The wallet approval request was declined. Nothing was submitted." });
      expect(f.run(() => f.records.authority(attemptId))).toMatchObject({ sdk_pending: 0, can_submit: 0 });
      expect(f.sign).toHaveBeenCalledOnce(); expect(f.submit).not.toHaveBeenCalled();
    } finally { db.exec("DROP TRIGGER IF EXISTS refuse_decline"); db.close(); }
  });

  it("keeps the signing deadline, revocation and replacement guard binding while a decline's write is still refused, then saves the decline once", async () => {
    const f = await fixture(), { connection } = await f.approve(), ready = await f.prepare(connection.connectionId);
    const db = new Database(join(f.directory, "activity.sqlite"));
    const declined = "The wallet approval request was declined. Nothing was submitted.";
    try {
      const reply = deferred<{ transactionBytes: string; signature: string }>(); f.sign.mockImplementationOnce(() => reply.promise);
      await f.act(ready.card, { action: "request_signature", connectionId: connection.connectionId,
        account: f.account, reviewRevision: ready.session.reviewRevision });
      await vi.waitFor(() => expect(f.sign).toHaveBeenCalledOnce());
      const attemptId = f.run(() => f.records.currentRequest(ready.session.id)!.attemptId);
      // Control: the open approval is the one local approval Disconnect and a restart can revoke.
      const open = f.run(() => f.records.disconnectImpact(connection.connectionId));
      expect(open.requestCount).toBe(1);
      expect(f.run(() => f.records.recoveryImpact(f.runtime.runId).requests)).toEqual([expect.objectContaining({ attempt_id: attemptId, approval_revocable: true })]);
      f.advance(1_000); const declinedAt = f.now().toISOString();
      db.exec("CREATE TRIGGER refuse_decline BEFORE UPDATE OF request_status ON review_requests WHEN NEW.request_status='request_failed' BEGIN SELECT RAISE(ABORT,'synthetic decline write failure'); END");
      reply.reject(new WalletUserRejectedError());
      await vi.waitFor(() => expect(f.logger.error).toHaveBeenCalledWith("Wallet operation failed", { stage: "callback_record" }));
      // The decline left no revocable approval, although the stored revision did not change:
      // both counts and the Disconnect identity change from the same decision.
      expect(f.run(() => f.records.request(attemptId))).toMatchObject({ requestStatus: "awaiting_signature", revision: 0 });
      const declinedImpact = f.run(() => f.records.disconnectImpact(connection.connectionId));
      expect(declinedImpact.requestCount).toBe(0); expect(declinedImpact.impactId).not.toBe(open.impactId);
      expect(f.run(() => f.records.recoveryImpact(f.runtime.runId).requests)).toEqual([expect.objectContaining({ attempt_id: attemptId, approval_revocable: false, can_submit: 0 })]);
      // The deadline passes while the write is still refused. Processing it neither throws for
      // every reader nor replaces the observed cause; authority stays revoked.
      f.advance(SIGNATURE_WAIT_MS + SIGN_DISPATCH_DECISION_GRACE_MS);
      expect(() => f.run(() => f.records.advanceRequestDeadlines(f.now()))).not.toThrow();
      const status = await f.run(() => f.workflow.readReview(ready.session.id, { kind: "status" }));
      expect(status).toMatchObject({ request: { requestStatus: "awaiting_signature" }, requestProgress: "settlement_pending", progress: { status: "idle" } });
      expect(f.run(() => f.records.authority(attemptId))).toMatchObject({ can_submit: 0 });
      // Data replacement stays blocked for the unsaved record, in preparation and at the final check.
      expect(() => f.run(() => f.localData.assertReplacementAllowed(f.now()))).toThrow("A wallet request is still unsettled.");
      expect(f.run(() => f.workflow.settleLocalWork())).toBeUndefined();
      expect(() => f.run(() => f.localData.assertReplacementAllowed(f.now()))).toThrow("A wallet request is still unsettled.");
      // The SDK child then exits: the durable pending flag clears and the deadline has passed, so
      // only the retained outcome still blocks replacement.
      f.run(() => f.records.recordRunExit(f.runtime.runId));
      expect(f.run(() => f.records.authority(attemptId))).toMatchObject({ sdk_pending: 0, can_submit: 0 });
      expect(f.run(() => f.records.hasUnsavedSignatureOutcome())).toBe(true);
      expect(() => f.run(() => f.localData.assertReplacementAllowed(f.now()))).toThrow("A wallet request is still unsettled.");
      // Writing works again, but a save inside an outer transaction that rolls back keeps the
      // outcome retained (the guard's own deadline pass would save it from there).
      db.exec("DROP TRIGGER refuse_decline");
      const outer = f.activity.createSettingsWorkflowStore("fixture-owner");
      expect(() => f.run(() => outer.transaction(() => { f.records.recordSignatureOutcome(attemptId); throw new Error("outer rollback"); }))).toThrow("outer rollback");
      expect(f.run(() => f.records.request(attemptId)?.requestStatus)).toBe("awaiting_signature");
      expect(f.run(() => f.records.hasUnsavedSignatureOutcome())).toBe(true);
      // Committed control: the same save in a committed outer transaction settles it.
      f.run(() => outer.transaction(() => f.records.recordSignatureOutcome(attemptId)));
      expect(f.run(() => f.records.hasUnsavedSignatureOutcome())).toBe(false);
      // A later read reports the decline at the time it occurred, saved only once.
      const saved = await f.run(() => f.workflow.readReview(ready.session.id, { kind: "status" }));
      expect(saved?.request).toMatchObject({ requestStatus: "request_failed", reason: declined, updatedAt: declinedAt });
      expect(saved).not.toHaveProperty("requestProgress");
      const events = db.prepare("SELECT reason FROM review_status_transitions WHERE attempt_id=? AND to_status='request_failed'").all(attemptId);
      expect(events).toEqual([{ reason: declined }]);
      expect(() => f.run(() => f.localData.assertReplacementAllowed(f.now()))).not.toThrow();
      expect(f.sign).toHaveBeenCalledOnce(); expect(f.submit).not.toHaveBeenCalled(); expect(f.chainRead).not.toHaveBeenCalled();
    } finally { db.exec("DROP TRIGGER IF EXISTS refuse_decline"); db.close(); }
  });

  it("protects an unfinished approval request from data replacement after the SDK child's exit cleared its pending flag", async () => {
    const f = await fixture(), { connection } = await f.approve(), ready = await f.prepare(connection.connectionId);
    const reply = deferred<{ transactionBytes: string; signature: string }>(); f.sign.mockImplementationOnce(() => reply.promise);
    await f.act(ready.card, { action: "request_signature", connectionId: connection.connectionId,
      account: f.account, reviewRevision: ready.session.reviewRevision });
    await vi.waitFor(() => expect(f.sign).toHaveBeenCalledOnce());
    const attemptId = f.run(() => f.records.currentRequest(ready.session.id)!.attemptId);
    // The child's exit was recorded before any status read; no live sign callback holds the request.
    f.run(() => f.records.recordRunExit(f.runtime.runId));
    expect(f.run(() => f.records.authority(attemptId))).toMatchObject({ sdk_pending: 0 });
    expect(() => f.run(() => f.localData.assertReplacementAllowed(f.now()))).toThrow("A wallet request is still unsettled.");
    expect(f.run(() => f.records.request(attemptId)?.requestStatus)).toBe("awaiting_signature");
    // Paired control: once its deadline is recorded, the same request no longer blocks.
    f.advance(SIGNATURE_WAIT_MS + SIGN_DISPATCH_DECISION_GRACE_MS);
    expect(() => f.run(() => f.localData.assertReplacementAllowed(f.now()))).not.toThrow();
    expect(f.run(() => f.records.request(attemptId)?.requestStatus)).toBe("request_failed");
    expect(f.submit).not.toHaveBeenCalled();
  });

  it("names only the signing stage the parent knows for each failure", () => {
    const run = randomUUID();
    expect(signingFailureOutcome(new Error("x"), false, false, false)).toEqual({ stage: "not_sent", reason: "The approval request was not sent to the wallet. Nothing was submitted." });
    expect(signingFailureOutcome(new WalletCommandNotSentError(run), true, false, true).stage).toBe("not_sent");
    expect(signingFailureOutcome(new WalletSignNotDispatchedError("deadline_passed"), true, false, false)).toEqual({ stage: "not_dispatched",
      reason: "The signing deadline passed before the approval request was sent to the wallet. Nothing was submitted." });
    expect(signingFailureOutcome(new WalletUserRejectedError(), true, false, false).stage).toBe("wallet_declined");
    // A generic child failure, a session change or a run that ended after the handoff proves neither non-dispatch nor an answer.
    for (const error of [new Error("The wallet operation could not be confirmed."), new WalletRunInterruptedError(run)]) {
      const outcome = signingFailureOutcome(error, true, false, false);
      expect(outcome.stage).toBe("dispatch_unconfirmed"); expect(outcome.reason).not.toMatch(/declined|answered|not sent/);
    }
    expect(signingFailureOutcome(new Error("x"), true, true, true)).toEqual({ stage: "reply_not_submitted",
      reason: "Wallet operations became unavailable before submission. The returned signature will not be submitted." });
  });

  it.each(["stop", "restart"] as const)("keeps an unsaved decline against a competing %s without resending or inventing it", async (competing) => {
    const f = await fixture(), { connection } = await f.approve(), ready = await f.prepare(connection.connectionId);
    const db = new Database(join(f.directory, "activity.sqlite"));
    const declined = "The wallet approval request was declined. Nothing was submitted.";
    try {
      const reply = deferred<{ transactionBytes: string; signature: string }>(); f.sign.mockImplementationOnce(() => reply.promise);
      await f.act(ready.card, { action: "request_signature", connectionId: connection.connectionId,
        account: f.account, reviewRevision: ready.session.reviewRevision });
      await vi.waitFor(() => expect(f.sign).toHaveBeenCalledOnce());
      const attemptId = f.run(() => f.records.currentRequest(ready.session.id)!.attemptId);
      db.exec("CREATE TRIGGER refuse_decline BEFORE UPDATE OF request_status ON review_requests WHEN NEW.request_status='request_failed' BEGIN SELECT RAISE(ABORT,'synthetic decline write failure'); END");
      reply.reject(new WalletUserRejectedError());
      await vi.waitFor(() => expect(f.logger.error).toHaveBeenCalledWith("Wallet operation failed", { stage: "callback_record" }));
      // While the write is refused, status and the card report the wallet's answer as unsaved, not an open approval.
      const status = await f.run(() => f.workflow.readReview(ready.session.id, { kind: "status" }));
      expect(status?.request?.requestStatus).toBe("awaiting_signature"); expect(status?.progress).toEqual({ status: "idle" });
      expect(f.run(() => requestProgress("awaiting_signature", f.workflow.requestWork(attemptId), f.now()))).toBe("settlement_pending");
      const card = await f.read(ready.card);
      expect(card.snapshot.data).toMatchObject({ requestProgress: "settlement_pending", progress: { status: "idle" } });
      expect(card.snapshot.data).not.toHaveProperty("walletReplyChecking");
      if (competing === "stop") {
        // A stop cannot replace the observed cause: the current card no longer offers it, and a
        // stop sent anyway is refused as a conflict that keeps the card open and records nothing.
        expect((card.snapshot.data as { allowedActions: string[] }).allowedActions).not.toContain("stop_waiting");
        const refused = await f.act(card, { action: "stop_waiting" });
        expect(refused.error).toMatchObject({ code: "card_conflict" });
        expect(refused.error?.message).toContain("saving its outcome has not finished");
        expect(refused.error?.message).toContain("Nothing was stopped.");
        const saved = await f.run(() => f.cards.readSaved(card.snapshot.cardId));
        expect(saved.state).not.toBe("closed"); expect(saved.revision).toBe(card.snapshot.revision);
        expect(f.run(() => f.records.request(attemptId)?.requestStatus)).toBe("awaiting_signature");
        db.exec("DROP TRIGGER refuse_decline");
        expect((await f.run(() => f.workflow.readReview(ready.session.id, { kind: "status" })))?.request).toMatchObject({ requestStatus: "request_failed", reason: declined });
        expect(f.run(() => f.records.authority(attemptId))).toMatchObject({ sdk_pending: 0, can_submit: 0 });
        // The card ends with the decline, never as a user cancellation.
        expect((await f.read(card)).snapshot.reason).not.toBe("cancelled");
      } else {
        // After a restart the unsaved answer is gone; recovery records only the stage it can prove.
        f.workflow.stop(); const next = f.activity.createWalletWorkflowStore("replacement", f.now);
        f.run(() => next.recover(f.now()));
        const recovered = f.run(() => next.request(attemptId))!;
        expect(recovered.requestStatus).toBe("outcome_unknown"); expect(recovered.reason).not.toBe(declined);
        expect(f.run(() => next.authority(attemptId))).toMatchObject({ sdk_pending: 0, can_submit: 0 });
      }
      expect(f.sign).toHaveBeenCalledOnce(); expect(f.submit).not.toHaveBeenCalled();
    } finally { db.exec("DROP TRIGGER IF EXISTS refuse_decline"); db.close(); }
  });

  it.each(["signer", "transaction", "trailing byte"] as const)("refuses an otherwise valid response with a different %s", async (mismatch) => {
    const f = await fixture(); const { connection } = await f.approve(); const ready = await f.prepare(connection.connectionId);
    f.sign.mockImplementationOnce(async (input) => {
      const original = Buffer.from(input.transactionBytesBase64, "base64");
      const bytes = mismatch === "transaction" ? await buildTestTransactionBytes(f.account)
        : mismatch === "trailing byte" ? Buffer.concat([original, Buffer.of(0)]) : original;
      const signed = await (mismatch === "signer" ? Ed25519Keypair.generate() : f.accountKey).signTransaction(bytes);
      return { transactionBytes: signed.bytes, signature: signed.signature };
    });
    await f.act(ready.card, { action: "request_signature", connectionId: connection.connectionId, account: f.account, reviewRevision: ready.session.reviewRevision });
    await vi.waitFor(() => expect(f.run(() => f.records.currentRequest(ready.session.id)?.requestStatus)).toBe("request_failed"));
    expect(f.run(() => f.records.currentRequest(ready.session.id)?.reason)).toBe(mismatch === "transaction"
      ? "The returned transaction does not match the reviewed transaction. Nothing was submitted."
      : "Submission checks could not be completed. Nothing was submitted.");
    expect(f.submit).not.toHaveBeenCalled();
    expect(f.run(() => f.records.currentRequest(ready.session.id)?.execution)).toBeUndefined();
  });

  it("does not submit a late valid signature after a stop and retains the unsettled-request guard", async () => {
    const f = await fixture(); const { connection } = await f.approve(); const ready = await f.prepare(connection.connectionId);
    const pending = deferred<{ transactionBytes: string; signature: string }>();
    let signed!: { transactionBytes: string; signature: string };
    f.sign.mockImplementationOnce(async (input) => { const result = await f.accountKey.signTransaction(Buffer.from(input.transactionBytesBase64, "base64"));
      signed = { transactionBytes: result.bytes, signature: result.signature }; return pending.promise; });
    await f.act(ready.card, { action: "request_signature", connectionId: connection.connectionId, account: f.account, reviewRevision: ready.session.reviewRevision });
    await vi.waitFor(() => expect(signed).toBeDefined());
    const waiting = await f.read(ready.card);
    const stopped = await f.act(waiting, { action: "stop_waiting" });
    expect(stopped.snapshot).toMatchObject({ state: "closed", reason: "cancelled", data: { allowedActions: [] } });
    expect((await f.act(waiting, { action: "stop_waiting" })).error).toBeUndefined();
    expect(() => f.run(() => f.records.assertDataReplacementAllowed(f.now()))).toThrow("unsettled");
    pending.resolve(signed);
    await vi.waitFor(() => expect(f.run(() => f.records.authority(f.records.currentRequest(ready.session.id)!.attemptId)?.sdk_pending)).toBe(0));
    expect(f.run(() => f.records.currentRequest(ready.session.id)?.requestStatus)).toBe("stopped");
    expect(readArchivedRequests(f)).toMatchObject([{ request_status: "stopped", signature_verified_at: null, submission_admitted_at: null }]);
    expect((await f.read(ready.card)).snapshot).toMatchObject({ state: "closed", reason: "cancelled", data: { allowedActions: [] } });
    expect(f.submit).not.toHaveBeenCalled();
  });

  it("records absence and endpoint denial separately, then recovers the same digest without another submission", async () => {
    const f = await fixture(), { connection } = await f.approve(), ready = await f.prepare(connection.connectionId);
    f.chainRead.mockRejectedValueOnce(Object.assign(new Error("Transaction not found"), { code: "NOT_FOUND" }));
    f.chainRead.mockRejectedValueOnce(Object.assign(new Error("Not permitted"), { code: "PERMISSION_DENIED" }));
    await f.act(ready.card, { action: "request_signature", connectionId: connection.connectionId, account: f.account, reviewRevision: ready.session.reviewRevision });
    const request = () => f.run(() => f.records.currentRequest(ready.session.id))!;
    await vi.waitFor(() => expect(request()).toMatchObject({ requestStatus: "awaiting_chain_result", lastObservation: { kind: "not_found" } }));
    const digest = request().transactionDigest;
    await f.run(() => f.workflow.readReview(ready.session.id, { kind: "status" }));
    await vi.waitFor(() => expect(request()).toMatchObject({ requestStatus: "outcome_unknown", lastObservation: { kind: "access_denied" } }));
    expect(readArchivedRequests(f)[0]?.observation_json).toContain("access_denied");
    expect(() => f.run(() => f.localData.assertReplacementAllowed(f.now()))).toThrow();

    await f.run(() => f.workflow.readReview(ready.session.id, { kind: "status" }));
    expect(f.chainRead).toHaveBeenCalledTimes(2);
    const lastTransition = request().updatedAt;
    f.advance(-1000);
    await f.run(() => f.workflow.readReview(ready.session.id, { kind: "explicit_result" }));
    expect(request().execution?.recordedAt).toBe(lastTransition);
    expect(request().updatedAt).toBe(lastTransition);
    expect(request().execution?.txDigest).toBe(digest);
    expect(request().lastObservation).toBeUndefined();
    expect(request().reason).toBeUndefined();
    expect(readArchivedRequests(f)[0]).toMatchObject({request_status:"completed", reason:null});
    expect(f.submit).toHaveBeenCalledOnce();
  });

  it("does not reinterpret a lost submission response as a chain failure or resubmit", async () => {
    const f = await fixture(); const { connection } = await f.approve(); const ready = await f.prepare(connection.connectionId);
    f.submit.mockRejectedValueOnce(new Error("Lost RPC response"));
    f.chainRead.mockRejectedValue(Object.assign(new Error("Not found in the initial observation"), { name: "TimeoutError" }));
    await f.act(ready.card, { action: "request_signature", connectionId: connection.connectionId, account: f.account, reviewRevision: ready.session.reviewRevision });
    await vi.waitFor(() => expect(f.run(() => f.records.currentRequest(ready.session.id)?.requestStatus)).toBe("awaiting_chain_result"));
    f.advance(10 * 60 * 1000);
    await f.read(ready.card);
    const request = f.run(() => f.records.currentRequest(ready.session.id))!;
    expect(request.requestStatus).toBe("outcome_unknown"); expect(request.execution).toBeUndefined();
    expect(readArchivedRequests(f)).toMatchObject([{ request_status: "outcome_unknown",
      signature_verified_at: request.signatureVerifiedAt, submission_admitted_at: request.submissionAdmittedAt }]);
    expect(f.sign).toHaveBeenCalledOnce(); expect(f.submit).toHaveBeenCalledOnce();
  });
});

describe("wallet startup and review expiry", () => {
  it.each(["restore", "record", "subscription"] as const)("disables wallet operations after a %s startup failure", async (stage) => {
    const f = await fixture(), { connection } = await f.approve();
    f.workflow.stop();
    vi.mocked(f.transport.stop).mockClear(); f.connect.mockClear();
    const records = f.activity.createWalletWorkflowStore("next-owner");
    const subscribe = vi.fn(f.transport.onSessionChanged);
    const cleanupPairings = vi.fn(async () => {
      if (stage === "restore") throw new Error("PRIVATE-RESTORE-DETAIL");
    });
    const db = new Database(join(f.directory, "activity.sqlite"));
    if (stage === "record") db.exec("CREATE TRIGGER refuse_restore BEFORE UPDATE ON live_wallet_connections BEGIN SELECT RAISE(ABORT,'PRIVATE-STORAGE-DETAIL'); END");
    if (stage === "subscription") subscribe.mockImplementation(() => { throw new Error("PRIVATE-SUBSCRIPTION-DETAIL"); });
    const runtime = new FixtureWalletRuntime({ ...f.transport, cleanupPairings, onSessionChanged: subscribe });
    const next = new WalletWorkflow({ records, sessions: f.sessions,
      ownerId: "next-owner", runtime, computation: f.computation,
      verifyReceipt: f.verifyReceipt, submitTransaction: f.submit,
      assertCurrent: f.access.assertCurrent, bindExternalEvent: (work) => f.access.bind(work), invocationMarks: () => f.access.invocationMarks(), logger: f.logger, now: f.now });
    try {
      await f.run(() => next.start());
      await expect(f.run(() => next.prepare("connect", { intent: "manage" }))).resolves.toEqual({ status: "ready" });
      expect(f.run(() => next.walletAvailability())).toMatchObject(stage === "record"
        ? { status: "initializing", stage: "state_sync" } : { status: "unavailable", reason: "restoration_failed" });
      await expect(f.run(() => next.start())).rejects.toThrow("already started");
      expect(await f.run(() => next.readReview("any-review", { kind: "status" }))).toBeUndefined();
      expect(f.connect).not.toHaveBeenCalled(); expect(f.sign).not.toHaveBeenCalled(); expect(f.submit).not.toHaveBeenCalled();
      next.stop(); await runtime.close(); expect(f.transport.stop).toHaveBeenCalledOnce();
      expect(await f.run(() => f.activity.getActiveAccount())).toMatchObject({ address: connection.chainResults.find((item) => item.status === "bound")?.address });
      expect(JSON.stringify(f.logger.error.mock.calls)).not.toContain("PRIVATE-");
    } finally { next.stop(); await runtime.close(); db.exec("DROP TRIGGER IF EXISTS refuse_restore"); db.close(); }
  });

  it("projects material expiry independently of the card deadline and preserves explicit refresh", async () => {
    const f = await fixture(), { connection } = await f.approve(), ready = await f.prepare(connection.connectionId);
    expect(ready.card.snapshot.data).toMatchObject({ actionRemainingMs: 1_800_000, nextStateReadAfterMs: 30_000 });
    f.advance(29_999);
    const before = await f.read(ready.card);
    expect(before.snapshot.data).toMatchObject({ actionRemainingMs: 1_770_001, nextStateReadAfterMs: 1 });
    f.advance(1);
    // Click/expiry race: no preceding read is needed to make the backend refuse.
    const refused = await f.act(before, { action: "request_signature", connectionId: connection.connectionId,
      account: f.account, reviewRevision: ready.session.reviewRevision });
    expect(refused.error?.code).toBe("card_conflict");
    expect(refused.snapshot.data).toMatchObject({ review: { status: "refresh_required", state: { refreshReason: "review_evidence_stale" } } });
    expect(refused.snapshot.data).toMatchObject({ nextStateReadAfterMs: Date.parse(connection.expiresAt) - f.now().getTime() });
    expect(f.sign).not.toHaveBeenCalled(); expect(f.submit).not.toHaveBeenCalled();
    const expired = await f.read(ready.card);
    expect(expired.snapshot.data).toMatchObject({ allowedActions: ["cancel", "prepare_review"] });
    await f.act(expired, { action: "prepare_review", connectionId: connection.connectionId,
      account: f.account, reviewRevision: ready.session.reviewRevision });
    await vi.waitFor(async () => expect((await f.read(ready.card)).snapshot.data).toMatchObject({
      review: { status: "ready_for_wallet_review", reviewRevision: 2 }, nextStateReadAfterMs: 30_000
    }));
    expect(f.sign).not.toHaveBeenCalled(); expect(f.submit).not.toHaveBeenCalled();
  });

  it("caps a later-created review card at the original session deadline", async () => {
    const f = await fixture(), { connection } = await f.approve();
    const created = await f.run(() => f.sessions.createReviewSession([f.plan], f.now()));
    const originalExpiry = created.session.expiresAt;
    f.advance(5000);
    const card = await f.run(() => f.cards.create("review", f.reviewInput(created.session.id)));
    expect(Date.parse(card.snapshot.expiresAt)).toBeGreaterThan(Date.parse(originalExpiry));
    expect(card.snapshot.data).toMatchObject({ actionRemainingMs: Date.parse(originalExpiry) - f.now().getTime() });
    await f.act(card, { action: "prepare_review", connectionId: connection.connectionId, account: f.account, reviewRevision: 0 });
    await vi.waitFor(async () => expect((await f.read(card)).snapshot.data).toMatchObject({ review: { status: "ready_for_wallet_review" } }));
    f.advance(Date.parse(originalExpiry) - f.now().getTime());
    const expired = await f.read(card);
    expect(expired.snapshot.data).toMatchObject({ actionRemainingMs: 0, allowedActions: [], review: { status: "expired" } });
    const revision = (expired.snapshot.data as any).review.reviewRevision;
    for (const action of ["prepare_review", "request_signature"]) {
      expect((await f.act(expired, { action, connectionId: connection.connectionId, account: f.account, reviewRevision: revision })).error?.code).toBe("card_conflict");
    }
    expect(f.run(() => f.sessions.readReviewSession(created.session.id))!.expiresAt).toBe(originalExpiry);
    expect(f.sign).not.toHaveBeenCalled(); expect(f.submit).not.toHaveBeenCalled();
  });
});

describe("request authority, lifecycle and actual chain observation", () => {
  it("returns the same admission from another card and rejects a different normalized selection", async () => {
    const f = await fixture(), { connection } = await f.approve(), ready = await f.prepare(connection.connectionId);
    const other = await f.run(() => f.cards.create("review", { reviewSessionId: ready.session.id }));
    const pending = deferred<{ transactionBytes: string; signature: string }>(); f.sign.mockImplementationOnce(() => pending.promise);
    const input = { action: "request_signature", connectionId: connection.connectionId, account: f.account, reviewRevision: ready.session.reviewRevision };
    await f.act(ready.card, input);
    const duplicate = await f.act(await f.read(other), { ...input, account: "0x" + f.account.slice(2).toUpperCase() });
    expect(duplicate.error).toBeUndefined();
    expect(f.sign).toHaveBeenCalledOnce();
    expect(f.run(() => f.cardRecords.get(other.snapshot.cardId)?.operationId))
      .toBe(f.run(() => f.records.currentRequest(ready.session.id)?.attemptId));
    const conflict = await f.act(await f.read(other), { ...input, account: `0x${"b".repeat(64)}` });
    expect(conflict.error).toBeDefined(); expect(f.sign).toHaveBeenCalledOnce();
    pending.reject(new Error("Wallet dismissed"));
    await vi.waitFor(() => expect(f.run(() => f.records.currentRequest(ready.session.id)?.requestStatus)).toBe("request_failed"));
    expect(f.submit).not.toHaveBeenCalled();
  });

  it.each(["deadline", "account", "network"] as const)("refuses a valid signature after the %s boundary changes", async (boundary) => {
    const f = await fixture(), { connection } = await f.approve(), ready = await f.prepare(connection.connectionId);
    const pending = deferred<{ transactionBytes: string; signature: string }>();
    let signed: { transactionBytes: string; signature: string } | undefined;
    f.sign.mockImplementationOnce(async (input) => { const result = await f.accountKey.signTransaction(Buffer.from(input.transactionBytesBase64, "base64"));
      signed = { transactionBytes: result.bytes, signature: result.signature }; return pending.promise; });
    await f.act(ready.card, { action: "request_signature", connectionId: connection.connectionId, account: f.account, reviewRevision: ready.session.reviewRevision });
    await vi.waitFor(() => expect(signed).toBeDefined());
    if (boundary === "deadline") f.advance(90_000);
    if (boundary === "account") f.notify({ topic: "fixture-topic", grants: suiGrants([`0x${"b".repeat(64)}`], ["sui_signTransaction"]), expiresAt: connection.expiresAt });
    if (boundary === "network") f.verifyNetwork.mockRejectedValueOnce(new Error("Different actual chain identifier"));
    pending.resolve(signed!);
    await vi.waitFor(() => expect(f.run(() => f.records.authority(f.records.currentRequest(ready.session.id)!.attemptId)?.sdk_pending)).toBe(0));
    expect(f.submit).not.toHaveBeenCalled();
    expect(f.run(() => f.records.currentRequest(ready.session.id)?.execution)).toBeUndefined();
    expect(f.run(() => f.records.currentRequest(ready.session.id)?.requestStatus)).toBe(boundary === "account" ? "stopped" : "request_failed");
    expect(f.run(() => f.records.currentRequest(ready.session.id)?.reason)).toBe(boundary === "network"
      ? "Submission checks could not be completed. Nothing was submitted."
      : boundary === "account" ? "The wallet connection changed or became unavailable before submission. Nothing was submitted."
        // The wallet's reply arrived after the deadline: it is recorded as
        // returned, never as verified, and the wallet request is not open.
        : "The wallet returned a signature, but the signing deadline passed before it was verified. Nothing was submitted.");
    // Only a signer check completed before the network check keeps a verification.
    expect(f.run(() => f.records.currentRequest(ready.session.id)?.signatureVerifiedAt)).toEqual(boundary === "network" ? expect.any(String) : undefined);
  });

  it("keeps a verification stored before the network check when the deadline passes during it", async () => {
    const f = await fixture(), { connection } = await f.approve(), ready = await f.prepare(connection.connectionId);
    const verifiedReason = "The wallet's signature was verified, but the signing deadline passed before submission was admitted. Nothing was submitted.";
    let verifiedAt: string | undefined;
    f.verifyNetwork.mockImplementationOnce(async () => {
      const request = f.run(() => f.records.currentRequest(ready.session.id))!;
      // The real signer check has passed and its fact is stored before this check.
      expect(request).toMatchObject({ requestStatus: "awaiting_signature", signatureVerifiedAt: expect.any(String) });
      verifiedAt = request.signatureVerifiedAt;
      f.advance(Date.parse(f.run(() => f.records.authority(request.attemptId)!.signature_deadline)) - f.now().getTime());
    });
    await f.act(ready.card, { action: "request_signature", connectionId: connection.connectionId, account: f.account, reviewRevision: ready.session.reviewRevision });
    await vi.waitFor(() => expect(f.run(() => f.records.authority(f.records.currentRequest(ready.session.id)!.attemptId)?.sdk_pending)).toBe(0));
    const request = f.run(() => f.records.currentRequest(ready.session.id))!;
    expect(request).toMatchObject({ requestStatus: "request_failed", reason: verifiedReason, signatureVerifiedAt: verifiedAt });
    expect(request.submissionAdmittedAt).toBeUndefined();
    expect(f.run(() => f.records.authority(request.attemptId))).toMatchObject({ can_submit: 0, submit_pending: 0 });
    const detail = await f.run(() => f.activity.getReviewSessionDetail({ reviewSessionId: ready.session.id, account: f.account }));
    expect(detail.transitions.filter((event) => event.event === "signature_verified")).toHaveLength(1);
    expect(f.verifyNetwork).toHaveBeenCalledOnce(); expect(f.sign).toHaveBeenCalledOnce(); expect(f.submit).not.toHaveBeenCalled();
  });

  it("admits submission only through the procedure that runs its own current network and session checks", async () => {
    const f = await fixture(), { connection } = await f.approve(), ready = await f.prepare(connection.connectionId);
    const entered = deferred<void>(), release = deferred<void>();
    const verification = vi.spyOn(f.records, "recordSignatureVerified"), runs = vi.spyOn(f.runtime!, "bind");
    f.verifyNetwork.mockImplementationOnce(async () => { entered.resolve(); await release.promise; });
    await f.act(ready.card, { action: "request_signature", connectionId: connection.connectionId, account: f.account, reviewRevision: ready.session.reviewRevision });
    await entered.promise;
    const proof = verification.mock.results[0]!.value as NonNullable<ReturnType<typeof f.records.recordSignatureVerified>>;
    const attemptId = proof.attemptId;
    // Forwarding the earlier verification does not skip the current check:
    // this admission runs the network check again, and its failure admits nothing.
    f.verifyNetwork.mockRejectedValueOnce(new Error("Different actual chain identifier"));
    await expect(f.run(() => f.records.admitSubmission(proof))).rejects.toThrow("Different actual chain identifier");
    expect(f.verifyNetwork).toHaveBeenCalledTimes(2);
    expect(f.run(() => f.records.request(attemptId)?.requestStatus)).toBe("awaiting_signature");
    expect(f.run(() => f.records.authority(attemptId))).toMatchObject({ can_submit: 1, submit_pending: 0 });
    const boundBefore = runs.mock.calls.length;
    release.resolve();
    await vi.waitFor(() => expect(f.submit).toHaveBeenCalledOnce());
    // The running owner's admission bound the current wallet run for its own session lookup.
    expect(runs.mock.calls.length).toBeGreaterThan(boundBefore);
    expect(f.verifyNetwork).toHaveBeenCalledTimes(2);
    await vi.waitFor(() => expect(f.run(() => f.records.request(attemptId)?.requestStatus)).toBe("completed"));
    // The used proof admits nothing more.
    expect(await f.run(() => f.records.admitSubmission(proof))).toBe(false);
    expect(f.submit).toHaveBeenCalledOnce();
  });

  it("records failed chain effects as a completed request with a separate failure result", async () => {
    const f = await fixture(), { connection } = await f.approve(), ready = await f.prepare(connection.connectionId);
    f.setChainOutcome("failure");
    await f.act(ready.card, { action: "request_signature", connectionId: connection.connectionId, account: f.account, reviewRevision: ready.session.reviewRevision });
    await vi.waitFor(() => expect(f.run(() => f.records.currentRequest(ready.session.id)?.requestStatus)).toBe("completed"));
    expect(f.run(() => f.records.currentRequest(ready.session.id)?.execution)).toMatchObject({ status: "failure", failureReason: "chain_execution_failed", chainReceipt: { effectsStatus: { success: false } } });
    expect(f.submit).toHaveBeenCalledOnce();
  });

  it("stops local observation after submission without claiming transaction cancellation", async () => {
    const f = await fixture(), { connection } = await f.approve(), ready = await f.prepare(connection.connectionId);
    const submission = deferred<object>(); f.submit.mockImplementationOnce(() => submission.promise);
    await f.act(ready.card, { action: "request_signature", connectionId: connection.connectionId, account: f.account, reviewRevision: ready.session.reviewRevision });
    await vi.waitFor(() => expect(f.submit).toHaveBeenCalledOnce());
    const request = f.run(() => f.records.currentRequest(ready.session.id))!;
    const management = await f.run(() => f.cards.create("review", { mode: "manage", reviewSessionId: ready.session.id, attemptId: request.attemptId }));
    expect((await f.act(management, { action: "stop_waiting" })).error).toBeUndefined();
    expect(f.run(() => f.records.request(request.attemptId)?.requestStatus)).toBe("submitting");
    expect(f.run(() => f.records.authority(request.attemptId)?.observation_stopped)).toBe(1);
    const stopped = await f.read(management), stoppedView = closedReviewCardSchema.parse(stopped.snapshot.data);
    expect(stopped.snapshot).toMatchObject({ state: "closed", reason: "cancelled" });
    expect(stoppedView.allowedActions).toEqual([]);
    expect(stoppedView.result.message).toContain("does not cancel the transaction");
    expect(stoppedView.result.message).not.toContain("request was cancelled");
    expect(stoppedView.request?.transactionDigest).toBe(request.transactionDigest);
    expect((await f.act(management, { action: "stop_waiting" })).error).toBeUndefined();
    expect((await f.act(stopped, { action: "read_result" })).error?.code).toBe("card_conflict");
    submission.resolve({});
    await vi.waitFor(() => expect(f.run(() => f.records.authority(request.attemptId)?.sdk_pending)).toBe(0));
    expect(f.chainRead).not.toHaveBeenCalled();
    const resultCard = await f.run(() => f.cards.create("review", { mode: "manage", reviewSessionId: ready.session.id, attemptId: request.attemptId }));
    expect(workflowViewSchema.parse(resultCard.snapshot.data).allowedActions).toContain("read_result");
    const readReceipt = f.chainRead.getMockImplementation()!, receipt = deferred<Awaited<ReturnType<typeof f.chainRead>>>();
    f.chainRead.mockImplementationOnce(() => receipt.promise);
    expect((await f.act(resultCard, { action: "read_result" })).error).toBeUndefined();
    await vi.waitFor(() => expect(f.chainRead).toHaveBeenCalledOnce());
    expect((await f.act(management, { action: "stop_waiting" })).error).toBeUndefined();
    // The stop is recorded; the direct lookup already admitted for this card still records its result.
    expect(f.run(() => f.records.authority(request.attemptId))).toMatchObject({ observation_stopped: 1, lookup_pending: 1 });
    receipt.resolve(await readReceipt());
    await vi.waitFor(() => expect(f.run(() => f.records.request(request.attemptId)?.requestStatus)).toBe("completed"));
    expect(f.submit).toHaveBeenCalledOnce();
    expect((await f.read(management)).snapshot).toMatchObject({ state: "closed", reason: "cancelled", data: { allowedActions: [] } });
    expect((await f.act(await f.read(management), { action: "request_signature", connectionId: connection.connectionId, account: f.account, reviewRevision: ready.session.reviewRevision })).error).toBeDefined();
  });

  it("keeps failed preparation distinct from a consumed signing request and permits explicit retry", async () => {
    const f = await fixture(), { connection } = await f.approve();
    const session = await f.run(() => f.sessions.createReviewSession([f.plan], f.now()));
    let card = await f.run(() => f.cards.create("review", f.reviewInput(session.session.id)));
    const original = vi.mocked(f.sessions.recordWalletConnected).getMockImplementation()!;
    vi.spyOn(f.sessions, "recordWalletConnected").mockRejectedValueOnce(new Error("Private provider detail"));
    await f.act(card, { action: "prepare_review", connectionId: connection.connectionId, account: f.account, reviewRevision: 0 });
    await vi.waitFor(async () => {
      card = await f.read(card);
      expect(card.snapshot.data).toMatchObject({ review: { preparing: false, error: expect.stringContaining("could not be completed") } });
    });
    expect(card.snapshot.state).toBe("ready"); expect(f.sign).not.toHaveBeenCalled();
    expect(JSON.stringify(card.snapshot)).not.toContain("Private provider detail");
    vi.spyOn(f.sessions, "recordWalletConnected").mockImplementation(original);
    await f.act(card, { action: "prepare_review", connectionId: connection.connectionId, account: f.account, reviewRevision: 0 });
    await vi.waitFor(async () => expect((await f.run(() => f.sessions.getReviewSession(session.session.id, f.now)))?.status).toBe("ready_for_wallet_review"));
    expect((await f.read(card)).snapshot.state).toBe("ready");
  });
});


it("rolls back card, attempt, authority and history together when the admission write fails", async () => {
  const f = await fixture(), { connection } = await f.approve(), ready = await f.prepare(connection.connectionId);
  const db = new Database(join(f.directory, "activity.sqlite"));
  try {
    db.exec("CREATE TRIGGER reject_admission BEFORE INSERT ON review_status_transitions WHEN NEW.event='request_admitted' BEGIN SELECT RAISE(ABORT,'fixture storage failure'); END");
    await expect(f.act(ready.card, { action: "request_signature", connectionId: connection.connectionId, account: f.account, reviewRevision: ready.session.reviewRevision })).rejects.toThrow("fixture storage failure");
    expect(f.sign).not.toHaveBeenCalled();
    expect(f.run(() => f.records.currentRequest(ready.session.id))).toBeUndefined();
    expect((await f.read(ready.card)).snapshot.state).toBe("ready");
    for (const table of ["review_requests", "live_request_authority", "review_executions"]) {
      expect(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()).toEqual({ n: 0 });
    }
    expect(db.prepare("SELECT current_attempt_id FROM live_review_sessions WHERE id=?").get(ready.session.id)).toEqual({ current_attempt_id: null });
  } finally { db.exec("DROP TRIGGER IF EXISTS reject_admission"); db.close(); }
});

it("checks data replacement again after endpoint verification and preserves unsettled work", async () => {
  const f = await fixture(), { connection } = await f.approve(), ready = await f.prepare(connection.connectionId);
  await f.run(() => f.activity.createPreferencesRepository().ensureDefaultLocalSettings({ suiGrpcUrl: DEFAULT_SUI_GRPC_URL, suiGraphqlUrl: DEFAULT_SUI_GRAPHQL_URL }));
  const verification = deferred<void>(), entered = deferred<void>();
  const service = f.activity.createLocalDataService({ suiGrpcUrl: DEFAULT_SUI_GRPC_URL, suiGraphqlUrl: DEFAULT_SUI_GRAPHQL_URL,
    now: f.now, advanceRequestDeadlines: (now) => f.records.advanceRequestDeadlines(now), hasUnsavedWalletOutcome: () => f.records.hasUnsavedSignatureOutcome(),
    verifySuiGrpcUrl: async () => { entered.resolve(); await verification.promise; }, verifySuiGraphqlUrl: async () => {} });
  const backup = await f.run(() => service.exportLocalData(f.now()));
  const settings = await settingsWorkflowFixture({ existingWallet: f, existingLocalData: service });
  try {
  const importing = f.run(() => confirmSettingsRecords(settings, backup));
  const rejection = expect(importing).rejects.toThrow();
  await entered.promise;
  const pending = deferred<{ transactionBytes: string; signature: string }>(); f.sign.mockImplementationOnce(() => pending.promise);
  await f.act(ready.card, { action: "request_signature", connectionId: connection.connectionId, account: f.account, reviewRevision: ready.session.reviewRevision });
  const request = f.run(() => f.records.currentRequest(ready.session.id))!;
  await f.act(await f.read(ready.card), { action: "stop_waiting" });
  expect(() => f.run(() => service.assertReplacementAllowed(f.now()))).toThrow(expect.objectContaining({ details: { reason: "wallet_request_unsettled" } }));
  verification.resolve(); await rejection;
  expect(f.run(() => f.records.request(request.attemptId)?.requestStatus)).toBe("stopped");
  pending.reject(new Error("Wallet dismissed"));
  await vi.waitFor(() => expect(f.run(() => f.records.authority(request.attemptId)?.sdk_pending)).toBe(0));
  await f.run(() => confirmSettingsRecords(settings));
  expect(f.run(() => f.records.request(request.attemptId))).toBeUndefined(); expect(f.submit).not.toHaveBeenCalled();
  } finally { await settings.close(); }
});

it("coalesces receipt reads and keeps an unverified response unknown until the exact digest is confirmed", async () => {
  const f = await fixture(), { connection } = await f.approve(), ready = await f.prepare(connection.connectionId);
  const original = f.chainRead.getMockImplementation()!;
  const reading = deferred<Awaited<ReturnType<typeof f.chainRead>>>(); f.chainRead.mockImplementation(() => reading.promise);
  await f.act(ready.card, { action: "request_signature", connectionId: connection.connectionId, account: f.account, reviewRevision: ready.session.reviewRevision });
  await vi.waitFor(() => expect(f.chainRead).toHaveBeenCalledOnce());
  await f.read(ready.card); await f.read(ready.card); expect(f.chainRead).toHaveBeenCalledOnce();
  const mismatched = await original();
  if (mismatched.$kind !== "Transaction") throw new Error("Fixture requires successful source data");
  mismatched.Transaction.digest = "1".repeat(32);
  reading.resolve(mismatched);
  await vi.waitFor(() => expect(f.run(() => f.records.currentRequest(ready.session.id)?.requestStatus)).toBe("outcome_unknown"));
  expect(f.run(() => f.records.currentRequest(ready.session.id)?.execution)).toBeUndefined();
  f.chainRead.mockImplementation(original);
  await f.run(() => f.workflow.readReview(ready.session.id, { kind: "explicit_result" }));
  const completed = f.run(() => f.records.currentRequest(ready.session.id))!;
  expect(completed.requestStatus).toBe("completed");
  await f.run(() => f.workflow.readReview(ready.session.id, { kind: "explicit_result" }));
  expect(f.run(() => f.records.currentRequest(ready.session.id))).toEqual(completed);
  expect(f.sign).toHaveBeenCalledOnce(); expect(f.submit).toHaveBeenCalledOnce();
});

it("keeps observing an explicit unknown-result lookup until its response arrives", async () => {
  const f = await fixture(), { connection } = await f.approve(), ready = await f.prepare(connection.connectionId);
  const original = f.chainRead.getMockImplementation()!;
  f.chainRead.mockRejectedValue(Object.assign(new Error("Not found"), { name: "TimeoutError" }));
  await f.act(ready.card, { action: "request_signature", connectionId: connection.connectionId, account: f.account, reviewRevision: ready.session.reviewRevision });
  await vi.waitFor(() => expect(f.run(() => f.records.currentRequest(ready.session.id)?.requestStatus)).toBe("awaiting_chain_result"));
  f.advance(10 * 60 * 1000); let card = await f.read(ready.card);
  expect(card.snapshot.data).toMatchObject({ request: { requestStatus: "outcome_unknown" }, observe: false });
  const reading = deferred<Awaited<ReturnType<typeof f.chainRead>>>(); f.chainRead.mockImplementation(() => reading.promise);
  const frozen = structuredClone(card.snapshot);
  const lookupCard = await f.run(() => f.cards.create("review", { mode: "manage", reviewSessionId: ready.session.id, attemptId: String((card.snapshot.data as any).request.attemptId) }));
  const response = await f.act(lookupCard, { action: "read_result" });
  expect(response.snapshot.data).toMatchObject({ request: { requestStatus: "outcome_unknown" }, observe: true });
  reading.resolve(await original());
  await vi.waitFor(async () => { card = await f.read(lookupCard); expect(card.snapshot.data).toMatchObject({ request: { requestStatus: "completed" }, observe: false }); });
  expect((await f.read(ready.card)).snapshot).toEqual(frozen); expect(f.submit).toHaveBeenCalledOnce();
});

it("preserves the evaluated revision when admission commits after a state read was finalized", async () => {
  const f = await fixture(), card = await f.createConnection();
  const original = f.workflow.describe.bind(f.workflow), entered = deferred<void>(), release = deferred<void>();
  vi.spyOn(f.workflow, "describe").mockImplementationOnce(async (...args) => {
    const view = await original(...args); entered.resolve(); await release.promise; return view;
  });
  const reading = f.read(card); await entered.promise;
  const admitted = await f.act(card, { action: "connect" });
  expect(admitted.error).toBeUndefined(); release.resolve();
  const evaluated = await reading;
  expect(evaluated.snapshot.state).toBe("ready");
  expect(evaluated.snapshot.revision).toBe(card.snapshot.revision);
  expect((evaluated.snapshot.data as { connection?: unknown }).connection).toBeUndefined();
  expect(evaluated.walletDisplay).toBeUndefined();
  const current = await f.read(card);
  expect(current.snapshot.state).toBe("running");
  expect(current.snapshot.data).toMatchObject({ operation: { status: "running" } });
  expect(current.snapshot.data).toMatchObject({ operation: { connectionId: current.walletDisplay!.connectionId, status: "running" } });
  expect(current.snapshot.revision).toBe(f.run(() => f.cardRecords.get(card.snapshot.cardId)!.state.revision));
  expect(f.connect).toHaveBeenCalledOnce();
});

it("invalidates an unadmitted review when a wallet selection changes without changing its approved account set", async () => {
  const f = await fixture(), { connection } = await f.approve(), ready = await f.prepare(connection.connectionId);
  f.notify({ topic: "fixture-topic", grants: suiGrants([f.account], ["sui_signTransaction"]), expiresAt: connection.expiresAt }, ["sui:mainnet"]);
  const changed = await f.read(ready.card);
  expect(changed.snapshot.data).toMatchObject({ review: { status: "refresh_required", state: { refreshReason: "wallet_connection_changed" } } });
  expect((changed.snapshot.data as { allowedActions: string[] }).allowedActions).not.toContain("request_signature");
  expect(f.sign).not.toHaveBeenCalled();
});

it("disables the workflow if a wallet-change transaction cannot be committed and ignores its late signature", async () => {
  const f = await fixture(), { connection } = await f.approve(), ready = await f.prepare(connection.connectionId);
  const pending = deferred<{ transactionBytes: string; signature: string }>(); let signed: { transactionBytes: string; signature: string } | undefined;
  f.sign.mockImplementationOnce(async (input) => { const response = await f.accountKey.signTransaction(Buffer.from(input.transactionBytesBase64, "base64")); signed = { transactionBytes: response.bytes, signature: response.signature }; return pending.promise; });
  await f.act(ready.card, { action: "request_signature", connectionId: connection.connectionId, account: f.account, reviewRevision: ready.session.reviewRevision });
  await vi.waitFor(() => expect(signed).toBeDefined());
  const exit = f.holdWalletExit();
  const db = new Database(join(f.directory, "activity.sqlite"));
  try {
    db.exec("CREATE TRIGGER reject_wallet_change BEFORE UPDATE ON live_wallet_connections BEGIN SELECT RAISE(ABORT,'fixture write failure'); END");
    f.notify({ topic: "fixture-topic", grants: suiGrants([f.account], ["sui_signTransaction"]), expiresAt: connection.expiresAt }, ["sui:mainnet"]);
    // A failed business-state write is not a successful current observation.
    await expect(f.read(ready.card)).rejects.toThrow("fixture write failure");
    expect(f.run(() => f.workflow.walletAvailability())).toMatchObject({ status: "unavailable", reason: "wallet_state_unavailable" });
    expect(f.run(() => f.records.currentRequest(ready.session.id)?.requestStatus)).toBe("awaiting_signature");
    const request = f.run(() => f.records.currentRequest(ready.session.id))!;
    expect(f.run(() => f.records.authority(request.attemptId))).toMatchObject({ can_submit: 1, sdk_pending: 1 });
    db.exec("DROP TRIGGER reject_wallet_change");
    // The Sui grant change was observed first; the service loss it caused does not replace it.
    expect((await f.read(ready.card)).snapshot.data).toMatchObject({ request: { requestStatus: "stopped",
      reason: "The wallet connection changed or became unavailable before submission. Nothing was submitted." } });
    expect(f.run(() => f.records.authority(request.attemptId))).toMatchObject({ can_submit: 0, sdk_pending: 1 });
    exit(); pending.resolve(signed!); await new Promise((resolve) => setImmediate(resolve));
    expect(f.submit).not.toHaveBeenCalled(); expect(f.runtime.availability().status).toBe("unavailable");
  } finally { db.exec("DROP TRIGGER IF EXISTS reject_wallet_change"); db.close(); }
});

it("keeps a gas reference mismatch stable through publication, card read and explicit retry", async () => {
  const f = await fixture(), { connection } = await f.approve(), ready = await f.prepare(connection.connectionId);
  const id = ready.session.id, revision = ready.session.reviewRevision;
  const prepare = { action: "prepare_review", connectionId: connection.connectionId, account: f.account };
  const getObject = f.objectSource.getObject.bind(f.objectSource);
  const changed = vi.spyOn(f.objectSource, "getObject").mockImplementation(async input => {
    const { object } = await getObject(input);
    if (input.objectId === `0x${"b".repeat(64)}`) object.version = "2";
    return { object };
  });
  expect((await f.act(ready.card, { ...prepare, reviewRevision: revision })).error).toBeUndefined();
  await vi.waitFor(() => expect(f.run(() => f.sessions.readReviewSession(id))?.reviewRevision).toBe(revision + 1));

  const published = f.run(() => f.sessions.readReviewSession(id))!.reviewState!;
  expect(published).toMatchObject({ status: "refresh_required", refreshReason: "quote_stale" });
  expect(published.checks.filter(check => check.status === "fail").map(check => check.id)).toEqual(["transaction_object_reference_mismatch"]);
  expect(published.ptbVisualization).toBeUndefined();
  expect(published.evidenceValidity).toBeUndefined();
  const read = await f.read(ready.card);
  const view = workflowViewSchema.parse(read.snapshot.data);
  expect(view.allowedActions).toContain("prepare_review");
  expect(view.allowedActions).not.toContain("request_signature");
  expect((await f.run(() => f.sessions.getReviewSession(id, f.now)))?.reviewState).toEqual(published);
  const history = await f.run(() => f.activity.getReviewSessionDetail({ reviewSessionId: id, account: f.account }));
  expect(history.stateSnapshots.filter(snapshot => snapshot.reviewRevision === revision + 1)
    .map(snapshot => snapshot.stateJson)).toEqual([published]);

  changed.mockRestore();
  expect((await f.act(read, { ...prepare, reviewRevision: revision + 1 })).error).toBeUndefined();
  await vi.waitFor(() => expect(f.run(() => f.sessions.readReviewSession(id))).toMatchObject({
    reviewRevision: revision + 2, status: "ready_for_wallet_review"
  }));
  expect(f.sign).not.toHaveBeenCalled();
  expect(f.submit).not.toHaveBeenCalled();
});

it("allows a new review without exposing obsolete evidence if stored bytes change during simulation", async () => {
  const f = await fixture(), { connection } = await f.approve(), ready = await f.prepare(connection.connectionId);
  const db = new Database(join(f.directory, "activity.sqlite"));
  try {
    const replacement = await buildTestTransactionBytes(f.account);
    let replaced = 0;
    const simulate = f.simulate.getMockImplementation()!;
    f.simulate.mockImplementationOnce(async input => {
      const result = await simulate(input);
      replaced = db.prepare(`UPDATE live_transaction_materials SET transaction_bytes=? WHERE review_session_id=?
        AND preparation_id=(SELECT preparation_id FROM live_review_sessions WHERE id=review_session_id)`)
        .run(replacement, ready.session.id).changes;
      return result;
    });
    await f.act(ready.card, { action: "prepare_review", connectionId: connection.connectionId,
      account: f.account, reviewRevision: ready.session.reviewRevision });
    await vi.waitFor(async () => {
      const saved = workflowViewSchema.parse((await f.read(ready.card)).snapshot.data);
      expect(replaced).toBe(1);
      if (!("review" in saved)) throw new Error("Expected the review card");
      expect(saved.review?.state).toMatchObject({ status: "refresh_required", refreshReason: "quote_stale" });
      expect(saved.review?.state?.humanReadableReview).toBeUndefined();
      expect(saved.review?.state?.ptbVisualization).toBeUndefined();
      expect(saved.allowedActions).toContain("prepare_review");
      expect(saved.allowedActions).not.toContain("request_signature");
    });
    expect(f.sign).not.toHaveBeenCalled();
    expect(f.submit).not.toHaveBeenCalled();
  } finally { db.close(); }
});

it.each(["simulation", "publication"] as const)("records quote expiry during %s without publishing approval material", async (stage) => {
  const f = await fixture(), { connection } = await f.approve(), ready = await f.prepare(connection.connectionId);
  if (stage === "simulation") {
    const simulate = f.simulate.getMockImplementation()!;
    f.simulate.mockImplementationOnce((input) => { f.advance(30_000); return simulate(input); });
  } else {
    const record = vi.mocked(f.sessions.recordReviewStateWithArtifacts).getMockImplementation()!;
    vi.mocked(f.sessions.recordReviewStateWithArtifacts).mockImplementationOnce((...args) => {
      f.advance(30_000);
      return record(...args);
    });
  }
  await f.act(ready.card, { action: "prepare_review", connectionId: connection.connectionId, account: f.account,
    reviewRevision: ready.session.reviewRevision });
  await vi.waitFor(async () => {
    const saved = await f.read(ready.card);
    expect(saved.snapshot.data).toMatchObject({ review: { state: { status: "refresh_required", refreshReason: "quote_stale" } } });
    expect(workflowViewSchema.parse(saved.snapshot.data).allowedActions).not.toContain("request_signature");
  });
  expect(f.sign).not.toHaveBeenCalled();
  expect(f.submit).not.toHaveBeenCalled();
});

it("does not reopen expired review state when a late preparation write fails", async () => {
  const f = await fixture(), { connection } = await f.approve(), ready = await f.prepare(connection.connectionId);
  const pending = deferred<void>(), entered = deferred<void>();
  const original = vi.mocked(f.sessions.recordReviewStateWithArtifacts).getMockImplementation()!;
  vi.spyOn(f.sessions, "recordReviewStateWithArtifacts").mockImplementationOnce(async (...args) => {
    entered.resolve(); await pending.promise; return original(...args);
  });
  await f.act(ready.card, { action: "prepare_review", connectionId: connection.connectionId, account: f.account, reviewRevision: ready.session.reviewRevision });
  await entered.promise; f.advance(30 * 60 * 1000);
  expect((await f.run(() => f.sessions.getReviewSession(ready.session.id, f.now)))?.status).toBe("expired");
  pending.resolve();
  await vi.waitFor(async () => expect((await f.run(() => f.sessions.getReviewSession(ready.session.id, f.now)))?.preparationId).toBeUndefined());
  const history = await f.run(() => f.activity.getReviewSessionDetail({ reviewSessionId: ready.session.id, account: f.account }));
  expect(history.session.reviewStatus).toBe("expired"); expect(f.sign).not.toHaveBeenCalled();
});


it("recovers interrupted requests without replay, preserves completed facts, and clears former-owner private material", async () => {
  const f = await fixture(), { connection } = await f.approve(), completed = await f.prepare(connection.connectionId);
  await f.act(completed.card, { action: "request_signature", connectionId: connection.connectionId, account: f.account, reviewRevision: completed.session.reviewRevision });
  await vi.waitFor(() => expect(f.run(() => f.records.currentRequest(completed.session.id)?.requestStatus)).toBe("completed"));
  const saved = f.run(() => f.records.currentRequest(completed.session.id))!;
  const interrupted = await f.prepare(connection.connectionId), pending = deferred<{ transactionBytes: string; signature: string }>();
  let late: { transactionBytes: string; signature: string } | undefined;
  f.sign.mockImplementationOnce(async (input) => { const response = await f.accountKey.signTransaction(Buffer.from(input.transactionBytesBase64, "base64")); late = { transactionBytes: response.bytes, signature: response.signature }; return pending.promise; });
  await f.act(interrupted.card, { action: "request_signature", connectionId: connection.connectionId, account: f.account, reviewRevision: interrupted.session.reviewRevision });
  await vi.waitFor(() => expect(late).toBeDefined());
  const request = f.run(() => f.records.currentRequest(interrupted.session.id))!;
  await f.run(() => seedReadAddressCleared(f.activity)); f.workflow.stop();
  const nextRecords = f.activity.createWalletWorkflowStore("replacement");
  const sign = vi.fn(), connect = vi.fn(), submit = vi.fn();
  const next = new WalletWorkflow({ records: nextRecords, sessions: f.sessions, ownerId: "replacement",
    computation: f.computation, runtime: new FixtureWalletRuntime({ ...f.transport, sign, connect }),
    verifyReceipt: f.verifyReceipt, submitTransaction: submit,
    assertCurrent: f.access.assertCurrent, bindExternalEvent: (work) => f.access.bind(work), invocationMarks: () => f.access.invocationMarks(), logger: f.logger, now: f.now });
  try {
    await f.run(() => next.start());
    expect(f.run(() => nextRecords.request(saved.attemptId))).toEqual(saved);
    expect(f.run(() => nextRecords.request(request.attemptId)?.requestStatus)).toBe("outcome_unknown");
    expect(readArchivedRequests(f)).toContainEqual(expect.objectContaining({ attempt_id: request.attemptId,
      request_status: "outcome_unknown", signature_verified_at: null, submission_admitted_at: null }));
    expect(f.run(() => nextRecords.authority(request.attemptId))).toMatchObject({ owner_id: "replacement", can_submit: 0, sdk_pending: 0, submit_pending: 0, lookup_pending: 0 });
    expect(await f.run(() => f.activity.getActiveAccount())).toBeUndefined();
    const db = new Database(join(f.directory, "activity.sqlite"));
    try { expect(db.prepare("SELECT COUNT(*) AS n FROM live_transaction_materials").get()).toEqual({ n: 0 }); expect(db.prepare("SELECT COUNT(*) AS n FROM live_private_review_artifacts").get()).toEqual({ n: 0 }); }
    finally { db.close(); }
    pending.resolve(late!); await new Promise((resolve) => setImmediate(resolve));
    expect(f.submit).toHaveBeenCalledOnce(); expect(sign).not.toHaveBeenCalled(); expect(connect).not.toHaveBeenCalled(); expect(submit).not.toHaveBeenCalled();
    f.chainRead.mockRejectedValue(Object.assign(new Error("Not visible yet"), { name: "TimeoutError" }));
    expect((await f.run(() => next.readReview(interrupted.session.id, { kind: "explicit_result" })))?.request?.transactionDigest).toBe(request.transactionDigest);
    expect(submit).not.toHaveBeenCalled();
    const detail = await f.run(() => f.activity.getReviewSessionDetail({ reviewSessionId: interrupted.session.id, account: f.account }));
    expect(detail.transitions.filter((event) => event.event === "expired")).toHaveLength(1);
  } finally { next.stop(); }
});

describe("disconnect admission and completion share the stored card operation", () => {
  it.each(["success", "failure"] as const)("observes a delayed %s without treating a session update as completion", async (outcome) => {
    const f = await fixture(), { connection } = await f.approve(), ready = await f.prepare(connection.connectionId);
    const pending = deferred<void>(); vi.mocked(f.transport.disconnect).mockImplementationOnce(() => pending.promise);
    const card = await f.createDisconnection(), other = await f.createDisconnection();
    const input = f.connectionInput(card, { action: "disconnect", connectionId: connection.connectionId });
    const admitted = await f.act(await f.read(card), input);
    expect(admitted.error).toBeUndefined();
    expect(admitted.snapshot).toMatchObject({ state: "running", data: { observe: true,
      connection: { status: "connected" }, operation: { action: "disconnect", status: "running", settlementPending: true } } });
    await f.act(card, input);
    expect(f.transport.disconnect).toHaveBeenCalledOnce();
    expect((await f.run(() => f.workflow.pendingConnections())).find((row) => row.cardId === card.snapshot.cardId))
      .toMatchObject({ status: "disconnect_pending", connectionId: connection.connectionId });
    for (const action of [input, { action: "connect" }]) {
      expect((await f.act(await f.read(other), action)).error).toBeDefined();
    }
    expect((await f.act(await f.read(ready.card), { action: "prepare_review", connectionId: connection.connectionId,
      account: f.account, reviewRevision: ready.session.reviewRevision })).error).toBeDefined();
    f.notify({ topic: "fixture-topic", grants: suiGrants([f.account], ["sui_signTransaction"]), expiresAt: new Date(Date.parse(connection.expiresAt) + 1000).toISOString() });
    expect((await f.read(card)).snapshot).toMatchObject({ state: "running", data: { observe: true } });
    const waiting = await f.run(() => waitForWalletConnection(f.cards, card.snapshot.cardId, { timeoutMs: 0 }));
    expect(waiting.waitOutcome).toBe("timed_out");
    if (outcome === "success") pending.resolve(); else pending.reject(new Error("PRIVATE-SDK-DETAIL"));
    await vi.waitFor(() => expect(f.run(() => f.records.connection(connection.connectionId)?.sdkPending)).toBe(false));
    const final = await f.read(card);
    expect(final.snapshot).toMatchObject({ state: "closed", data: { observe: false,
      result: { message: outcome === "success" ? "Wallet disconnected." : "Wallet disconnection was not confirmed." } } });
    expect(JSON.stringify(final)).not.toContain("PRIVATE-SDK-DETAIL");
    expect((await f.run(() => waitForWalletConnection(f.cards, card.snapshot.cardId, { timeoutMs: 0 }))).waitOutcome).toBe("status_reached");
    expect((await f.run(() => f.workflow.pendingConnections())).some((row) => row.cardId === card.snapshot.cardId)).toBe(false);
    expect(f.transport.disconnect).toHaveBeenCalledOnce(); expect(f.sign).not.toHaveBeenCalled(); expect(f.submit).not.toHaveBeenCalled();
  });

  it("does not overwrite a confirmed session deletion with a later disconnect error", async () => {
    const f = await fixture(), { connection } = await f.approve(), card = await f.createDisconnection();
    const pending = deferred<void>(); vi.mocked(f.transport.disconnect).mockImplementationOnce(() => pending.promise);
    await f.act(card, { action: "disconnect", connectionId: connection.connectionId });
    f.notify(undefined);
    const final = await f.read(card);
    expect(final.snapshot).toMatchObject({ state: "closed", data: { observe: false, result: { message: "Wallet disconnected." } } });
    pending.reject(new Error("Late acknowledgement failure"));
    await vi.waitFor(() => expect(f.run(() => f.records.connection(connection.connectionId)?.sdkPending)).toBe(false));
    const settled = await f.read(card);
    expect(settled.snapshot).toMatchObject({ state: "closed", data: { result: { message: "Wallet disconnected." } } });
    expect(f.run(() => f.records.operation(String(card.snapshot.input.operationId)))).toMatchObject({ status: "completed", settlementPending: false });
  });

  it("rolls back disconnect admission before calling the wallet", async () => {
    const f = await fixture(), { connection } = await f.approve(), card = await f.createDisconnection();
    const db = new Database(join(f.directory, "activity.sqlite"));
    try {
      db.exec("CREATE TRIGGER reject_disconnect BEFORE INSERT ON wallet_connection_operations BEGIN SELECT RAISE(ABORT,'fixture storage failure'); END");
      await expect(f.act(card, { action: "disconnect", connectionId: connection.connectionId })).rejects.toThrow("fixture storage failure");
      expect(f.run(() => f.cardRecords.get(card.snapshot.cardId))).toMatchObject({ state: { state: "ready", revision: card.snapshot.revision } });
      expect(f.run(() => f.records.pendingDisconnect(connection.connectionId))).toBeUndefined();
      expect(f.transport.disconnect).not.toHaveBeenCalled();
    } finally { db.exec("DROP TRIGGER reject_disconnect"); db.close(); }
  });

  it("recovers an interrupted disconnect without restoring or replaying that connection", async () => {
    const f = await fixture(), { connection } = await f.approve(), card = await f.createDisconnection();
    const pending = deferred<void>(); vi.mocked(f.transport.disconnect).mockImplementationOnce(() => pending.promise);
    await f.act(card, { action: "disconnect", connectionId: connection.connectionId }); f.workflow.stop();
    const disconnect = vi.fn();
    const runtime = new FixtureWalletRuntime({ ...f.transport, disconnect });
    const nextRecords = f.activity.createWalletWorkflowStore("replacement", f.now, () => runtime.snapshot());
    const next = new WalletWorkflow({ records: nextRecords, sessions: f.sessions,
      ownerId: "replacement", runtime,
      computation: f.computation, verifyReceipt: f.verifyReceipt, submitTransaction: f.submit,
      assertCurrent: f.access.assertCurrent, bindExternalEvent: (work) => f.access.bind(work), invocationMarks: () => f.access.invocationMarks(), logger: f.logger, now: f.now });
    try {
      await f.run(() => next.start());
      expect(f.run(() => nextRecords.connection(connection.connectionId))).toMatchObject({ ownerId: "replacement", sdkPending: false,
        connection: { status: "failed", reason: expect.stringContaining("before the wallet operation") } });
      pending.resolve(); await new Promise((resolve) => setImmediate(resolve));
      expect(f.run(() => nextRecords.connection(connection.connectionId)?.connection.status)).toBe("failed");
      expect(disconnect).not.toHaveBeenCalled(); expect(f.transport.disconnect).toHaveBeenCalledOnce();
      expect(f.run(() => next.reconcileConnectionContext())).toMatchObject({ canDisconnect: true,
        connection: expect.objectContaining({ status: "failed" }), assetReadAccount: { status: "address_required" } });
    } finally { next.stop(); }
  });

  it("refuses local reset until a disconnect's SDK callback settles, then retains its journal without old card authority", async () => {
    const f = await fixture(), { connection } = await f.approve(), card = await f.createDisconnection();
    const pending = deferred<void>(); vi.mocked(f.transport.disconnect).mockImplementationOnce(() => pending.promise);
    await f.act(card, { action: "disconnect", connectionId: connection.connectionId });
    expect(() => f.run(() => f.localData.assertReplacementAllowed(f.now()))).toThrow(expect.objectContaining({ details: { reason: "wallet_request_unsettled" } }));
    pending.resolve(); await new Promise((resolve) => setImmediate(resolve));
    await vi.waitFor(() => expect(f.run(() => f.records.connection(connection.connectionId)?.sdkPending)).toBe(false));
    await f.run(() => confirmLocalRecords(f, f.localData));
    expect(f.run(() => f.records.connections())).toMatchObject([{ connection: { connectionId: connection.connectionId, status: "disconnected" }, sdkPending: false }]);
    expect(f.run(() => f.cardRecords.get(card.snapshot.cardId))).toBeUndefined();
  });
});

describe("current data decisions settle request deadlines without a View", () => {
  it.each(["counts", "preview"] as const)("advances the deadline at %s while activity and export remain stored reads", async (consumer) => {
    const f = await fixture(), { connection } = await f.approve(), ready = await f.prepare(connection.connectionId);
    f.chainRead.mockRejectedValue(Object.assign(new Error("Not found"), { name: "TimeoutError" }));
    await f.act(ready.card, { action: "request_signature", connectionId: connection.connectionId, account: f.account, reviewRevision: ready.session.reviewRevision });
    await vi.waitFor(() => {
      const request = f.run(() => f.records.currentRequest(ready.session.id))!;
      expect(request.requestStatus).toBe("awaiting_chain_result");
      expect(f.run(() => f.records.authority(request.attemptId))).toMatchObject({ sdk_pending: 0, lookup_pending: 0 });
    });
    const before = f.run(() => f.records.currentRequest(ready.session.id))!;
    f.advance(599_999);
    expect((await f.run(() => f.localData.getDataCounts())).outcomeUnknownRequests).toBe(0);
    f.advance(1);
    const history = await f.run(() => f.activity.getReviewSessionDetail({ reviewSessionId: ready.session.id, account: f.account }));
    const backup = await f.run(() => f.localData.exportLocalData(f.now()));
    expect(history.request?.requestStatus).toBe("awaiting_chain_result");
    expect(f.run(() => f.records.request(before.attemptId))).toEqual(before);
    const counts = consumer === "counts" ? await f.run(() => f.localData.getDataCounts())
      : (await f.run(() => previewBackup(f.localData, backup, f.now()))).currentCounts;
    expect(counts.outcomeUnknownRequests).toBe(1); expect(counts.reviewExecutions).toBe(0);
    const after = f.run(() => f.records.request(before.attemptId))!;
    expect(after).toMatchObject({ requestStatus: "outcome_unknown", revision: before.revision + 1 });
    await f.run(() => f.localData.getDataCounts());
    const updated = await f.run(() => f.activity.getReviewSessionDetail({ reviewSessionId: ready.session.id, account: f.account }));
    expect(updated.request).toEqual(after);
    expect(updated.transitions.filter((row) => row.toStatus === "outcome_unknown")).toHaveLength(1);
    expect((await f.run(() => f.localData.exportLocalData(f.now()))).data.reviewRequests[0]?.request_status).toBe("outcome_unknown");
    expect(f.run(() => f.records.request(before.attemptId))).toEqual(after);
    expect(f.sign).toHaveBeenCalledOnce(); expect(f.submit).toHaveBeenCalledOnce(); expect(f.chainRead).toHaveBeenCalledOnce();
  });

  it("keeps data replacement blocked after signing expires while its callback is unsettled", async () => {
    const f = await fixture(), { connection } = await f.approve(), ready = await f.prepare(connection.connectionId);
    const pending = deferred<{ transactionBytes: string; signature: string }>(); f.sign.mockImplementationOnce(() => pending.promise);
    await f.act(ready.card, { action: "request_signature", connectionId: connection.connectionId, account: f.account, reviewRevision: ready.session.reviewRevision });
    const request = f.run(() => f.records.currentRequest(ready.session.id))!;
    // The command is with the wallet run; its unconfirmed deadline outcome is
    // stored once the wait for the child's own decision has ended.
    await vi.waitFor(() => expect(f.sign).toHaveBeenCalledOnce());
    f.advance(90_000 + SIGN_DISPATCH_DECISION_GRACE_MS);
    await f.run(() => f.localData.getDataCounts());
    expect(f.run(() => f.records.request(request.attemptId)?.requestStatus)).toBe("request_failed");
    expect(() => f.run(() => f.localData.assertReplacementAllowed(f.now()))).toThrow(expect.objectContaining({ details: { reason: "wallet_request_unsettled" } }));
    expect(f.run(() => f.records.authority(request.attemptId))).toMatchObject({ sdk_pending: 1, can_submit: 0 });
    pending.reject(new Error("Wallet dismissed"));
    await vi.waitFor(() => expect(f.run(() => f.records.authority(request.attemptId)?.sdk_pending)).toBe(0));
    expect(f.submit).not.toHaveBeenCalled();
  });

  it("retains an in-flight lookup after its deadline and records a later verified chain result", async () => {
    const f = await fixture(), { connection } = await f.approve(), ready = await f.prepare(connection.connectionId);
    const source = f.chainRead.getMockImplementation()!;
    const pending = deferred<Awaited<ReturnType<typeof f.chainRead>>>(); f.chainRead.mockImplementationOnce(() => pending.promise);
    await f.act(ready.card, { action: "request_signature", connectionId: connection.connectionId, account: f.account, reviewRevision: ready.session.reviewRevision });
    await vi.waitFor(() => expect(f.chainRead).toHaveBeenCalledOnce());
    const request = f.run(() => f.records.currentRequest(ready.session.id))!;
    f.advance(600_000);
    expect((await f.run(() => f.localData.getDataCounts())).outcomeUnknownRequests).toBe(1);
    expect(f.run(() => f.records.authority(request.attemptId)?.lookup_pending)).toBe(1);
    expect(() => f.run(() => f.localData.assertReplacementAllowed(f.now()))).toThrow(expect.objectContaining({ details: { reason: "wallet_request_unsettled" } }));
    pending.resolve(await source());
    await vi.waitFor(() => expect(f.run(() => f.records.request(request.attemptId)?.requestStatus)).toBe("completed"));
    expect((await f.run(() => f.localData.getDataCounts())).outcomeUnknownRequests).toBe(0);
    expect(f.run(() => f.records.request(request.attemptId)?.execution?.status)).toBe("success");
    expect(f.sign).toHaveBeenCalledOnce(); expect(f.submit).toHaveBeenCalledOnce(); expect(f.chainRead).toHaveBeenCalledOnce();
  });

  it.each(["reset", "import"] as const)("settles the deadline inside %s without a preceding counts/read call", async (operation) => {
    const f = await fixture(), { connection } = await f.approve(), ready = await f.prepare(connection.connectionId);
    const backup = await f.run(() => f.localData.exportLocalData(f.now()));
    f.chainRead.mockRejectedValue(Object.assign(new Error("Not found"), { name: "TimeoutError" }));
    await f.act(ready.card, { action: "request_signature", connectionId: connection.connectionId, account: f.account, reviewRevision: ready.session.reviewRevision });
    await vi.waitFor(() => {
      const request = f.run(() => f.records.currentRequest(ready.session.id))!;
      expect(request.requestStatus).toBe("awaiting_chain_result");
      expect(f.run(() => f.records.authority(request.attemptId))).toMatchObject({ sdk_pending: 0, lookup_pending: 0 });
    });
    const db = new Database(join(f.directory, "activity.sqlite"));
    // The deletion boundary must see the stored outcome, not just an elapsed timestamp.
    db.exec("CREATE TRIGGER require_expired_outcome BEFORE DELETE ON review_requests WHEN OLD.request_status!='outcome_unknown' BEGIN SELECT RAISE(ABORT,'unsettled stored outcome'); END");
    try {
      if (operation === "reset") { f.advance(600_000); await f.run(() => confirmLocalRecords(f, f.localData)); }
      else {
        const settings = await settingsWorkflowFixture({ existingWallet: f, existingLocalData: f.localData });
        try {
        await expect(f.run(() => confirmSettingsRecords(settings, backup))).rejects.toThrow(/pending|waiting period/);
        expect(f.run(() => f.records.currentRequest(ready.session.id))?.requestStatus).toBe("awaiting_chain_result");
        f.advance(600_000);
        await f.run(() => confirmSettingsRecords(settings, backup));
        } finally { await settings.close(); }
      }
      expect(f.run(() => f.records.currentRequest(ready.session.id))).toBeUndefined();
      expect(f.submit).toHaveBeenCalledOnce();
    } finally { db.exec("DROP TRIGGER require_expired_outcome"); db.close(); }
  });
});

// A failed wallet event disables that dependency without closing the DB owner.
// The source is restored immediately, so subsequent failures cannot be blamed
// on an injected source exception rather than the disabled wallet boundary.
function failWalletEvents(f: Awaited<ReturnType<typeof walletWorkflowFixture>>) {
  const source = vi.spyOn(f.transport, "inspectAll").mockImplementation(() => { throw new Error("PRIVATE-WALLET-STATE"); });
  try { f.notify(); } finally { source.mockRestore(); }
  expect(f.run(() => f.workflow.walletAvailability())).toMatchObject({ status: "unavailable", reason: "wallet_state_unavailable" });
}

it("releases a failed local observation and shares the next digest lookup", async () => {
  const f = await fixture(), { connection } = await f.approve(), ready = await f.prepare(connection.connectionId);
  const submit = deferred<{}>();
  f.submit.mockImplementationOnce(() => submit.promise);
  await f.act(ready.card, { action: "request_signature", connectionId: connection.connectionId, account: f.account, reviewRevision: ready.session.reviewRevision });
  await vi.waitFor(() => expect(f.submit).toHaveBeenCalledOnce());
  const request = f.run(() => f.records.currentRequest(ready.session.id))!;
  vi.spyOn(f.records, "requestReview").mockImplementationOnce(() => { throw Error("Transient storage read"); });
  submit.resolve({});
  // A local read failure is not a source observation: nothing is recorded as
  // the chain source's answer, and the lookup is released.
  await vi.waitFor(() => expect(f.logger.error).toHaveBeenCalledWith("Wallet operation failed", { stage: "chain_observation" }));
  expect(f.run(() => f.records.authority(request.attemptId)?.lookup_pending)).toBe(0);
  expect(f.run(() => f.records.request(request.attemptId))?.lastObservation).toBeUndefined();
  expect(f.chainRead).not.toHaveBeenCalled();
  const source = f.chainRead.getMockImplementation()!;
  const allowRead = deferred<void>();
  f.chainRead.mockImplementationOnce(async () => { await allowRead.promise; return source(); });
  const retry = () => f.run(() => f.workflow.readReview(ready.session.id, { kind: "explicit_result", attemptId: request.attemptId }));
  const first = retry(), second = retry();
  allowRead.resolve();
  for (const state of await Promise.all([first, second])) {
    expect(state?.request?.execution).toMatchObject({ status: "success", txDigest: request.transactionDigest });
  }
  expect(f.chainRead).toHaveBeenCalledOnce();
  expect(f.submit).toHaveBeenCalledOnce();
  expect(f.sign).toHaveBeenCalledOnce();
  expect(f.run(() => f.records.authority(request.attemptId))?.lookup_pending).toBe(0);
});

it.each(["submission", "lookup"] as const)("records dispatched chain facts and settles callbacks after wallet failure during %s", async (phase) => {
  const f = await fixture(), { connection } = await f.approve(), ready = await f.prepare(connection.connectionId);
  const submit = deferred<{}>(), lookup = deferred<Awaited<ReturnType<typeof f.chainRead>>>();
  const source = f.chainRead.getMockImplementation()!;
  if (phase === "submission") f.submit.mockImplementationOnce(() => submit.promise);
  else f.chainRead.mockImplementationOnce(() => lookup.promise);
  await f.act(ready.card, { action: "request_signature", connectionId: connection.connectionId, account: f.account, reviewRevision: ready.session.reviewRevision });
  await vi.waitFor(() => expect(phase === "submission" ? f.submit : f.chainRead).toHaveBeenCalledOnce());
  const request = f.run(() => f.records.currentRequest(ready.session.id))!;
  failWalletEvents(f);
  const pendingField = phase === "submission" ? "submit_pending" : "lookup_pending";
  expect(f.run(() => f.records.authority(request.attemptId))?.[pendingField]).toBe(1);
  expect(() => f.run(() => f.localData.assertReplacementAllowed(f.now()))).toThrow(expect.objectContaining({ details: { reason: "wallet_request_unsettled" } }));
  if (phase === "submission") submit.resolve({}); else lookup.resolve(await source());
  await vi.waitFor(() => expect(f.run(() => f.records.request(request.attemptId))?.requestStatus).toBe("completed"));
  expect(f.run(() => f.records.authority(request.attemptId))).toMatchObject({ can_submit: 0, sdk_pending: 0, submit_pending: 0, lookup_pending: 0 });
  expect((await f.read(ready.card)).snapshot.data).toMatchObject({ observe: false,
    request: { attemptId: request.attemptId, transactionDigest: request.transactionDigest, execution: { status: "success" } } });
  await f.run(() => f.workflow.readReview(ready.session.id, { kind: "explicit_result" }));
  expect(f.submit).toHaveBeenCalledOnce(); expect(f.sign).toHaveBeenCalledOnce(); expect(f.chainRead).toHaveBeenCalledOnce();
});

it("keeps snapshot readers pure while explicit current reads own request and review expiry", async () => {
  const f = await fixture(), { connection } = await f.approve(), ready = await f.prepare(connection.connectionId);
  const pending = deferred<{ transactionBytes: string; signature: string }>(); f.sign.mockImplementationOnce(() => pending.promise);
  await f.act(ready.card, { action: "request_signature", connectionId: connection.connectionId, account: f.account, reviewRevision: ready.session.reviewRevision });
  await vi.waitFor(() => expect(f.sign).toHaveBeenCalledOnce());
  const stored = f.run(() => ({ session: f.sessions.readReviewSession(ready.session.id), request: f.records.currentRequest(ready.session.id) }));
  f.advance(90_000 + SIGN_DISPATCH_DECISION_GRACE_MS);
  expect(f.run(() => f.sessions.readReviewSession(ready.session.id))).toEqual(stored.session);
  expect(f.run(() => f.records.currentRequest(ready.session.id))).toEqual(stored.request);
  const current = await f.run(() => f.workflow.readReview(ready.session.id, { kind: "status" }));
  expect(current?.request?.requestStatus).toBe("request_failed");
  expect(f.run(() => f.records.authority(stored.request!.attemptId))?.sdk_pending).toBe(1);
  pending.reject(new Error("Wallet dismissed"));
  await vi.waitFor(() => expect(f.run(() => f.records.authority(stored.request!.attemptId))?.sdk_pending).toBe(0));
  expect(f.submit).not.toHaveBeenCalled(); expect(f.chainRead).not.toHaveBeenCalled();
});

it("settles a disabled wallet's disconnect without claiming that the remote connection closed", async () => {
  const f = await fixture(), { connection } = await f.approve(), card = await f.createDisconnection();
  const pending = deferred<void>(); vi.mocked(f.transport.disconnect).mockImplementationOnce(() => pending.promise);
  const exit = f.holdWalletExit();
  await f.act(card, { action: "disconnect", connectionId: connection.connectionId }); failWalletEvents(f);
  const read = await f.read(card);
  expect(read.snapshot.data).toMatchObject({ progress: { status: "unavailable" }, observe: false, connection: { status: "connected" }, operation: { action: "disconnect", status: "running", settlementPending: true } });
  expect((await f.run(() => waitForWalletConnection(f.cards, card.snapshot.cardId))).waitOutcome).toBe("unavailable");
  expect(f.run(() => f.records.connection(connection.connectionId))?.sdkPending).toBe(true);
  exit(); pending.resolve();
  await vi.waitFor(() => expect(f.run(() => f.records.connection(connection.connectionId))?.sdkPending).toBe(false));
  expect((await f.read(card)).snapshot).toMatchObject({ state: "closed", data: { result: { message: "The wallet service ended before this operation was confirmed." }, observe: false } });
  expect(f.transport.disconnect).toHaveBeenCalledOnce(); expect(f.sign).not.toHaveBeenCalled(); expect(f.submit).not.toHaveBeenCalled();
});

it("does not release a pairing's pending guard before the SDK child actually exits", async () => {
  const f = await fixture(), card = await f.createConnection();
  const opening = deferred<Awaited<ReturnType<typeof f.transport.connect>>>(), approval = deferred<Awaited<Awaited<ReturnType<typeof f.transport.connect>>["approval"]>>();
  void approval.promise.catch(() => {}); // The SDK adapter also observes rejection immediately.
  f.connect.mockImplementationOnce(() => opening.promise);
  await f.act(card, { action: "connect" });
  const connectionId = f.run(() => f.records.cardOperation(f.cardRecords.get(card.snapshot.cardId)!)!.connectionId!);
  const exit = f.holdWalletExit();
  failWalletEvents(f);
  opening.resolve({ uri: "wc:fixture", expiresAt: new Date(f.now().getTime() + 300_000).toISOString(), approval: approval.promise });
  await new Promise((resolve) => setImmediate(resolve));
  expect(f.run(() => f.records.connection(connectionId))?.sdkPending).toBe(true);
  expect((await f.read(card)).walletDisplay).toBeUndefined();
  exit(); approval.reject(new Error("Approval closed"));
  await vi.waitFor(() => expect(f.run(() => f.records.connection(connectionId))?.sdkPending).toBe(false));
  expect((await f.read(card)).snapshot.data).toMatchObject({ result: { message: "The wallet service ended before this operation was confirmed." }, observe: false });
  expect(f.connect).toHaveBeenCalledOnce(); expect(f.sign).not.toHaveBeenCalled(); expect(f.submit).not.toHaveBeenCalled();
});

it("refuses submission if wallet state becomes unavailable during mainnet verification", async () => {
  const f = await fixture(), { connection } = await f.approve(), ready = await f.prepare(connection.connectionId);
  const verifying = deferred<void>(); f.verifyNetwork.mockImplementationOnce(() => verifying.promise);
  await f.act(ready.card, { action: "request_signature", connectionId: connection.connectionId, account: f.account, reviewRevision: ready.session.reviewRevision });
  await vi.waitFor(() => expect(f.verifyNetwork).toHaveBeenCalledOnce()); failWalletEvents(f);
  const request = f.run(() => f.records.currentRequest(ready.session.id))!;
  verifying.resolve();
  await vi.waitFor(() => expect(f.run(() => f.records.authority(request.attemptId))?.sdk_pending).toBe(0));
  expect(f.run(() => f.records.request(request.attemptId))?.requestStatus).toBe("request_failed");
  expect(f.run(() => f.records.request(request.attemptId))?.reason)
    .toBe("The wallet service stopped before submission. Nothing was submitted.");
  expect(f.submit).not.toHaveBeenCalled(); expect(f.chainRead).not.toHaveBeenCalled();
});



it("rejects expired connection use, preparation and signing while allowing explicit disconnection", async () => {
  const f = await fixture(), { connection } = await f.approve();
  // Only the connection expires at this fixture deadline; card, review and
  // material lifetimes remain valid to isolate the operation-specific rule.
  const expiresAt = new Date(f.now().getTime() + 1000).toISOString();
  f.notify({ topic: "fixture-topic", grants: suiGrants([f.account], ["sui_signTransaction"]), expiresAt });
  const ready = await f.prepare(connection.connectionId), card = await f.createDisconnection();
  const preparations = vi.mocked(f.sessions.recordWalletConnected).mock.calls.length;
  f.advance(1000);
  expect((await f.read(ready.card)).snapshot.data).toMatchObject({ review: { status: "ready_for_wallet_review" } });
  expect(f.run(() => f.records.connection(connection.connectionId))?.connection.status).toBe("connected");
  for (const action of ["prepare_review", "request_signature"]) {
    expect((await f.act(await f.read(ready.card), { action, connectionId: connection.connectionId,
      account: f.account, reviewRevision: ready.session.reviewRevision })).error)
      .toMatchObject({ code: "card_conflict" });
  }
  expect(vi.mocked(f.sessions.recordWalletConnected)).toHaveBeenCalledTimes(preparations);
  expect(f.run(() => f.records.currentRequest(ready.session.id))).toBeUndefined();
  expect(f.sign).not.toHaveBeenCalled(); expect(f.submit).not.toHaveBeenCalled();
  expect((await f.act(await f.read(card), { action: "disconnect", connectionId: connection.connectionId })).error).toBeUndefined();
  await vi.waitFor(() => expect(f.run(() => f.records.connection(connection.connectionId))).toMatchObject({
    sdkPending: false, connection: { status: "disconnected" }
  }));
  expect(f.transport.disconnect).toHaveBeenCalledOnce();
  expect((await f.read(card)).snapshot.state).toBe("closed");
  expect((await f.read(card)).snapshot.data).toMatchObject({ result: { message: "Wallet disconnected." } });
});

it.each(["completed", "outcome_unknown"] as const)("does not reopen %s when the submission callback arrives late", async (outcome) => {
  const f = await fixture(), { connection } = await f.approve(), ready = await f.prepare(connection.connectionId);
  const submission = deferred<object>(); f.submit.mockImplementationOnce(() => submission.promise);
  await f.act(ready.card, { action: "request_signature", connectionId: connection.connectionId, account: f.account, reviewRevision: 1 });
  await vi.waitFor(() => expect(f.submit).toHaveBeenCalledOnce());
  const request = f.run(() => f.records.currentRequest(ready.session.id))!;
  if (outcome === "completed") {
    const result = await f.run(() => f.workflow.readReview(ready.session.id, { kind: "explicit_result" }));
    expect(result?.request).toMatchObject({ requestStatus: "completed", transactionDigest: request.transactionDigest });
  } else {
    f.advance(599_999);
    expect((await f.run(() => f.localData.getDataCounts())).outcomeUnknownRequests).toBe(0);
    expect(f.run(() => f.records.request(request.attemptId)?.requestStatus)).toBe("submitting");
    f.advance(1);
    expect((await f.run(() => f.localData.getDataCounts())).outcomeUnknownRequests).toBe(1);
  }
  expect(f.run(() => f.records.authority(request.attemptId))).toMatchObject({ submit_pending: 1, sdk_pending: 1 });
  expect(() => f.run(() => f.localData.assertReplacementAllowed(f.now()))).toThrow(expect.objectContaining({ details: { reason: "wallet_request_unsettled" } }));
  const stored = f.run(() => f.records.request(request.attemptId)), deadline = f.run(() => f.records.authority(request.attemptId)?.lookup_deadline);
  submission.resolve({});
  await vi.waitFor(() => expect(f.run(() => f.records.authority(request.attemptId))).toMatchObject({ sdk_pending: 0, submit_pending: 0 }));
  expect(f.run(() => f.records.request(request.attemptId))).toEqual(stored);
  expect(f.run(() => f.records.authority(request.attemptId)?.lookup_deadline)).toBe(deadline);
  expect(f.run(() => f.records.busyForAccount(f.account, f.now()))).toBe(false);
  expect(f.submit).toHaveBeenCalledOnce(); expect(f.sign).toHaveBeenCalledOnce();
});

it("starts or joins no chain read from a regular read whose wait ended or was aborted during its evaluation", async () => {
  const f = await fixture(), { connection } = await f.approve(), ready = await f.prepare(connection.connectionId);
  f.chainRead.mockRejectedValueOnce(Object.assign(new Error("missing"), { code: "NOT_FOUND" }));
  await f.act(ready.card, { action: "request_signature", connectionId: connection.connectionId, account: f.account, reviewRevision: ready.session.reviewRevision });
  await vi.waitFor(() => expect(f.run(() => f.records.currentRequest(ready.session.id)?.lastObservation?.kind)).toBe("not_found"));
  const attemptId = f.run(() => f.records.currentRequest(ready.session.id)!.attemptId);
  await vi.waitFor(() => expect(f.run(() => f.records.authority(attemptId)?.lookup_pending)).toBe(0));
  const calls = f.chainRead.mock.calls.length, aborted = new AbortController(); aborted.abort();
  for (const limits of [{ observeUntil: Date.now() }, { signal: aborted.signal }]) {
    const read = await f.run(() => f.workflow.readReview(ready.session.id, { kind: "wait_regular", attemptId, limits }));
    expect(read?.request?.requestStatus).toBe("awaiting_chain_result");
    expect(f.run(() => f.records.authority(attemptId)?.lookup_pending)).toBe(0);
  }
  expect(f.chainRead).toHaveBeenCalledTimes(calls);
  // Within its limits the same regular read starts the automatic lookup.
  await f.run(() => f.workflow.readReview(ready.session.id, { kind: "wait_regular", attemptId, limits: { observeUntil: Date.now() + 60_000 } }));
  await vi.waitFor(() => expect(f.chainRead).toHaveBeenCalledTimes(calls + 1));
  expect(f.submit).toHaveBeenCalledOnce();
});

it("retains known request identity after a chain-result write fails and recovers it by reading", async () => {
  const f = await fixture(), { connection } = await f.approve(), ready = await f.prepare(connection.connectionId);
  const db = new Database(join(f.directory, "activity.sqlite"));
  try {
    db.exec("CREATE TRIGGER reject_result BEFORE INSERT ON review_executions BEGIN SELECT RAISE(ABORT,'PRIVATE-RESULT'); END");
    await f.act(ready.card, { action: "request_signature", connectionId: connection.connectionId, account: f.account, reviewRevision: 1 });
    await vi.waitFor(() => expect(f.run(() => f.records.currentRequest(ready.session.id)?.requestStatus)).toBe("outcome_unknown"));
    await vi.waitFor(() => expect(f.run(() => f.records.authority(f.records.currentRequest(ready.session.id)!.attemptId)?.lookup_pending)).toBe(0));
    const request = f.run(() => f.records.currentRequest(ready.session.id))!;
    expect(request.execution).toBeUndefined();
    expect(request.lookupFailure).toMatchObject({ reason: "result_not_saved" });
    // An explicit lookup from the unknown outcome that again cannot save its
    // result is reported from its saved record, not as an internal error.
    const failed = await f.run(() => f.workflow.readReview(ready.session.id, { kind: "explicit_result" }));
    expect(failed?.request).toMatchObject({ requestStatus: "outcome_unknown", reason: request.reason, lookupFailure: { reason: "result_not_saved" } });
    expect(failed?.lookupIssue).toBe(lookupFailureMessages.result_not_saved);
    db.exec("DROP TRIGGER reject_result");
    const recovered = await f.run(() => f.workflow.readReview(ready.session.id, { kind: "explicit_result" }));
    expect(recovered?.request).toMatchObject({ requestStatus: "completed", execution: { txDigest: request.transactionDigest, status: "success" } });
    expect(recovered?.request?.lookupFailure).toBeUndefined();
    expect(recovered?.lookupIssue).toBeUndefined();
    expect(f.submit).toHaveBeenCalledOnce(); expect(f.chainRead).toHaveBeenCalledTimes(3);
  } finally { db.exec("DROP TRIGGER IF EXISTS reject_result"); db.close(); }
});

it("delivers a lookup whose observation write is refused to joined readers, then saves, settles, restores and retries once", async () => {
  const f = await fixture(), { connection } = await f.approve(), ready = await f.prepare(connection.connectionId);
  const db = new Database(join(f.directory, "activity.sqlite"));
  const saveFailed = lookupFailureMessages.result_not_saved, ids = { reviewSessionId: ready.session.id };
  try {
    f.chainRead.mockRejectedValueOnce(Object.assign(new Error("denied"), { code: "PERMISSION_DENIED" }));
    await f.act(ready.card, { action: "request_signature", connectionId: connection.connectionId, account: f.account, reviewRevision: ready.session.reviewRevision });
    await vi.waitFor(() => expect(f.run(() => f.records.currentRequest(ready.session.id)?.requestStatus)).toBe("outcome_unknown"));
    const attemptId = f.run(() => f.records.currentRequest(ready.session.id)!.attemptId);
    await vi.waitFor(() => expect(f.run(() => f.records.authority(attemptId)?.lookup_pending)).toBe(0));
    const original = f.run(() => f.records.request(attemptId))!;
    expect(original.lastObservation?.kind).toBe("access_denied");
    const manage = () => f.run(() => f.cards.create("review", { mode: "manage", ...ids, attemptId }));
    const first = await manage(), second = await manage();
    const entered = deferred<void>(), release = deferred<void>(), reads = f.chainRead.mock.calls.length;
    f.chainRead.mockImplementationOnce(async () => { entered.resolve(); await release.promise; throw Object.assign(new Error("missing"), { code: "NOT_FOUND" }); });
    db.exec("CREATE TRIGGER refuse_observation BEFORE UPDATE OF observation_json ON review_requests BEGIN SELECT RAISE(ABORT,'synthetic observation write failure'); END");
    // One held explicit lookup; both management cards join it.
    const explicit = f.run(() => f.workflow.readReview(ready.session.id, { kind: "explicit_result" }));
    await entered.promise;
    await f.act(first, { action: "read_result" }); await f.act(second, { action: "read_result" });
    release.resolve();
    const failed = await explicit;
    expect(f.chainRead).toHaveBeenCalledTimes(reads + 1);
    // While the record cannot be written: no invented observation, the original cause kept, the reservation held.
    expect(failed?.lookupIssue).toBe(saveFailed);
    expect(failed?.request).toMatchObject({ requestStatus: "outcome_unknown", reason: original.reason, lastObservation: original.lastObservation });
    expect(failed?.request?.lookupFailure).toBeUndefined();
    expect(f.run(() => f.records.authority(attemptId)?.lookup_pending)).toBe(1);
    expect(f.run(() => requestProgress("outcome_unknown", f.workflow.requestWork(attemptId), f.now()))).toBe("settlement_pending");
    for (const card of [first, second]) expect((await f.read(card)).snapshot).toMatchObject({ state: "running", data: { lookupIssue: saveFailed } });
    // A status read repairs the record once writing is possible again, without another lookup.
    db.exec("DROP TRIGGER refuse_observation");
    const repaired = await f.run(() => f.workflow.readReview(ready.session.id, { kind: "status" }));
    expect(repaired?.request).toMatchObject({ requestStatus: "outcome_unknown", reason: original.reason,
      lastObservation: original.lastObservation, lookupFailure: { reason: "result_not_saved" } });
    expect(repaired?.lookupIssue).toBe(saveFailed);
    expect(f.run(() => f.records.authority(attemptId)?.lookup_pending)).toBe(0);
    expect(f.chainRead).toHaveBeenCalledTimes(reads + 1);
    for (const card of [first, second]) {
      expect((await f.read(card)).snapshot).toMatchObject({ state: "closed", reason: "failed", data: { result: { message: saveFailed } } });
    }
    const history = await f.run(() => f.activity.getReviewSessionDetail({ ...ids, account: f.account }));
    expect(history.request).toMatchObject({ lastObservation: original.lastObservation, lookupFailure: repaired!.request!.lookupFailure });
    const backup = await f.run(() => f.localData.exportLocalData(f.now()));
    expect(backup.data.reviewRequests.map((row) => row.observation_json && JSON.parse(row.observation_json)))
      .toEqual([{ ...original.lastObservation, lookupFailure: repaired!.request!.lookupFailure }]);
    await f.run(() => previewBackup(f.localData, backup, f.now()));
    // An explicit retry makes one new lookup; its saved result replaces the failure. Closed cards keep their own result.
    const retried = await f.run(() => f.workflow.readReview(ready.session.id, { kind: "explicit_result" }));
    expect(retried?.request).toMatchObject({ requestStatus: "completed" });
    expect(retried?.request?.lookupFailure).toBeUndefined(); expect(retried?.lookupIssue).toBeUndefined();
    expect(f.chainRead).toHaveBeenCalledTimes(reads + 2);
    for (const card of [first, second]) {
      expect((await f.read(card)).snapshot).toMatchObject({ state: "closed", reason: "failed", data: { result: { message: saveFailed } } });
    }
    expect(f.sign).toHaveBeenCalledOnce(); expect(f.submit).toHaveBeenCalledOnce();
    // The backup taken while the failure stood restores it as history, beside the original observation.
    await f.run(() => confirmLocalRecords(f, f.localData, backup));
    const restored = await f.run(() => f.activity.getReviewSessionDetail({ ...ids, account: f.account }));
    expect(restored.request).toMatchObject({ requestStatus: "outcome_unknown", reason: original.reason,
      lastObservation: original.lastObservation, lookupFailure: repaired!.request!.lookupFailure });
    expect(f.sign).toHaveBeenCalledOnce(); expect(f.submit).toHaveBeenCalledOnce();
  } finally { db.exec("DROP TRIGGER IF EXISTS refuse_observation"); db.close(); }
});

it("keeps a failed callback-settlement write protected until its actual completion is saved, without replay", async () => {
  const f = await fixture(), { connection } = await f.approve(), ready = await f.prepare(connection.connectionId);
  const db = new Database(join(f.directory, "activity.sqlite"));
  try {
    db.exec("CREATE TRIGGER reject_settle BEFORE UPDATE OF submit_pending ON live_request_authority WHEN OLD.submit_pending=1 AND NEW.submit_pending=0 BEGIN SELECT RAISE(ABORT,'PRIVATE-SETTLE'); END");
    await f.act(ready.card, { action: "request_signature", connectionId: connection.connectionId, account: f.account, reviewRevision: 1 });
    await vi.waitFor(() => expect(f.logger.error).toHaveBeenCalledWith("Wallet operation failed", { stage: "callback_record" }));
    const request = f.run(() => f.records.currentRequest(ready.session.id))!;
    expect(() => f.run(() => f.localData.assertReplacementAllowed(f.now()))).toThrow(expect.objectContaining({ details: { reason: "wallet_request_unsettled" } }));
    db.exec("DROP TRIGGER reject_settle");
    expect((await f.run(() => f.workflow.readReview(ready.session.id, { kind: "explicit_result" })))?.request?.requestStatus).toBe("completed");
    expect(f.run(() => f.records.authority(request.attemptId))).toMatchObject({ submit_pending: 0, can_submit: 0 });
    expect(() => f.run(() => f.records.assertDataReplacementAllowed(f.now()))).not.toThrow();
    f.workflow.stop(); const next = f.activity.createWalletWorkflowStore("replacement", f.now);
    f.run(() => next.recover(f.now()));
    expect(f.run(() => next.request(request.attemptId)?.requestStatus)).toBe("completed");
    expect(f.run(() => next.authority(request.attemptId))).toMatchObject({ submit_pending: 0, can_submit: 0 });
    expect(f.submit).toHaveBeenCalledOnce();
  } finally { db.exec("DROP TRIGGER IF EXISTS reject_settle"); db.close(); }
});

it("preserves a backend connection-expiry reason after signature verification", async () => {
  const f = await fixture(), { connection } = await f.approve();
  // A short synthetic connection lifetime isolates this guard from the longer
  // signing, review and quote deadlines; it is not a product timeout.
  f.notify({ topic: "fixture-topic", grants: suiGrants([f.account], ["sui_signTransaction"]), expiresAt: new Date(f.now().getTime() + 1000).toISOString() });
  const ready = await f.prepare(connection.connectionId);
  f.verifyNetwork.mockImplementationOnce(async () => { f.advance(1000); });
  await f.act(ready.card, { action: "request_signature", connectionId: connection.connectionId, account: f.account, reviewRevision: 1 });
  await vi.waitFor(() => expect(f.run(() => f.records.currentRequest(ready.session.id)?.requestStatus)).toBe("request_failed"));
  expect(f.run(() => f.records.currentRequest(ready.session.id)?.reason)).toBe("The selected Sui wallet connection is unavailable.");
  expect(f.submit).not.toHaveBeenCalled(); expect(f.sign).toHaveBeenCalledOnce();
});


it("carries address-funded material through SQLite admission, real signature verification and one submission", async () => {
  const f = await walletWorkflowFixture({ addressBalance: true }); fixtures.push(f);
  const { connection } = await f.approve(); const ready = await f.prepare(connection.connectionId);
  expect(ready.session.reviewState?.humanReadableReview?.evidenceUsed).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: "transaction_funding", summary: expect.stringContaining("SUI address balance") })
  ]));
  const input = { action: "request_signature", connectionId: connection.connectionId, account: f.account, reviewRevision: ready.session.reviewRevision };
  expect((await f.act(ready.card, input)).error).toBeUndefined();
  await f.act(ready.card, input);
  await vi.waitFor(() => expect(f.run(() => f.records.currentRequest(ready.session.id)?.requestStatus)).toBe("completed"));
  expect(f.sign).toHaveBeenCalledOnce(); expect(f.submit).toHaveBeenCalledOnce();
  expect(f.run(() => f.records.currentRequest(ready.session.id)?.execution?.status)).toBe("success");
});

it("separates connection and disconnection purposes without intent aliases", async () => {
  const f = await fixture();
  await expect(f.run(() => f.cards.create("connect", { intent: "manage" }))).rejects.toThrow();
  await expect(f.createDisconnection()).rejects.toMatchObject({ reason: "no_session_to_disconnect" });
  expect(f.connect).not.toHaveBeenCalled();
  const approved = await f.approve(), disconnect = await f.createDisconnection();
  expect(disconnect.snapshot.data).toMatchObject({ kind: "disconnect", allowedActions: ["cancel", "disconnect"] });
  expect(disconnect.snapshot.data).not.toHaveProperty("automaticAction");
  expect(approved.card.snapshot.state).toBe("closed");
  expect((await f.act(approved.card, f.run(() => f.records.operation(String(approved.card.snapshot.input.operationId))!.input))).error).toBeUndefined();
  expect((await f.act(approved.card, { action: "disconnect", connectionId: approved.connection.connectionId })).error).toBeDefined();
  expect(f.connect).toHaveBeenCalledOnce(); expect(f.transport.disconnect).not.toHaveBeenCalled(); expect(f.sign).not.toHaveBeenCalled();
});

it("admits one preparation across competing cards and never renews a managed attempt", async () => {
  const f = await fixture(), { connection } = await f.approve();
  const session = await f.run(() => f.sessions.createReviewSession([f.plan], f.now()));
  const first = await f.run(() => f.cards.create("review", f.reviewInput(session.session.id)));
  const second = await f.run(() => f.cards.create("review", f.reviewInput(session.session.id)));
  const action = { action: "prepare_review", connectionId: connection.connectionId, account: f.account, reviewRevision: 0 };
  expect(first.snapshot.data).toMatchObject({ automaticAction: action });
  expect(second.snapshot.data).toMatchObject({ automaticAction: action });
  const pending = deferred<void>(), source = f.quote.getMockImplementation()!;
  f.quote.mockImplementationOnce(async () => { await pending.promise; return source(); });
  await Promise.all([f.act(first, action), f.act(second, action)]);
  await vi.waitFor(() => expect(f.quote).toHaveBeenCalledOnce());
  pending.resolve();
  await vi.waitFor(async () => expect((await f.read(first)).snapshot.data).toMatchObject({ review: { status: "ready_for_wallet_review" } }));
  const current = await f.read(first);
  await f.act({ ...first, ...current }, { action: "request_signature", connectionId: connection.connectionId, account: f.account, reviewRevision: 1 });
  await vi.waitFor(() => expect(f.run(() => f.records.currentRequest(session.session.id)?.requestStatus)).toBe("completed"));
  const attempt = f.run(() => f.records.currentRequest(session.session.id))!;
  const managed = await f.run(() => f.cards.create("review", { reviewSessionId: session.session.id, attemptId: attempt.attemptId, mode: "manage" }));
  expect(managed.snapshot.data).not.toHaveProperty("automaticAction");
  f.advance(31_000);
  expect((await f.read(managed)).snapshot.data).not.toHaveProperty("automaticAction");
  expect(f.quote).toHaveBeenCalledOnce(); expect(f.sign).toHaveBeenCalledOnce(); expect(f.submit).toHaveBeenCalledOnce();
});

it("admits only one pairing across different cards with current revisions", async () => {
  const f = await fixture(), pending = deferred<Awaited<ReturnType<typeof f.transport.connect>>>();
  f.connect.mockImplementation(() => pending.promise);
  const first = await f.createConnection(), second = await f.createConnection();
  for (const card of [first, second]) expect(card.snapshot.data).toMatchObject({ automaticAction: { action: "connect" } });
  const responses = await Promise.all([f.act(first, { action: "connect" }), f.act(second, { action: "connect" })]);
  expect(responses.filter((response) => !response.error)).toHaveLength(1);
  const refused = responses.find((response) => response.error)!;
  const loser = [first, second].find((card) => card.snapshot.cardId === refused.snapshot.cardId)!;
  const winner = [first, second].find((card) => card !== loser)!;
  expect(refused.error?.code).toBe("card_conflict");
  expect(refused.snapshot.state).toBe("closed");
  // Admission publishes the changed owner-wide choices before a QR response.
  expect(refused.snapshot.revision).toBeGreaterThan(loser.snapshot.revision);
  expect(refused.snapshot.data).not.toHaveProperty("automaticAction");
  expect((refused.snapshot.data as { allowedActions: string[] }).allowedActions).not.toContain("connect");
  expect(f.run(() => f.cardRecords.get(refused.snapshot.cardId))?.acceptedInput).toBeUndefined();
  expect(f.run(() => f.records.connections()).map((row) => row.connection.status)).toEqual(["awaiting_approval"]);
  expect(f.connect).toHaveBeenCalledOnce();
  // A refreshed revision still cannot bypass the owner-wide connection rule.
  expect((await f.act(await f.read(loser), { action: "connect" })).error?.code).toBe("card_conflict");
  await f.act(winner, { action: "connect" });
  expect(f.connect).toHaveBeenCalledOnce(); expect(f.sign).not.toHaveBeenCalled(); expect(f.submit).not.toHaveBeenCalled();
});

it.each(["connected", "disconnect_pending"] as const)("refuses another pairing while %s", async (status) => {
  const f = await fixture(), { connection } = await f.approve();
  if (status === "disconnect_pending") {
    vi.mocked(f.transport.disconnect).mockImplementation(() => new Promise(() => {}));
    const disconnect = await f.createDisconnection();
    expect((await f.act(disconnect, { action: "disconnect", connectionId: connection.connectionId })).error).toBeUndefined();
  }
  const card = await f.createConnection(), before = f.run(() => f.records.currentConnection());
  expect((card.snapshot.data as { allowedActions: string[] }).allowedActions).not.toContain("connect");
  expect(card.snapshot.data).not.toHaveProperty("automaticAction");
  expect((await f.act(card, { action: "connect" })).error?.code).toBe("card_conflict");
  expect(f.run(() => f.records.currentConnection())).toEqual(before);
  expect(f.connect).toHaveBeenCalledOnce(); expect(f.sign).not.toHaveBeenCalled(); expect(f.submit).not.toHaveBeenCalled();
});

it("rolls back both the connection and card before an unsuccessful pairing admission", async () => {
  const f = await fixture(), card = await f.createConnection(), db = new Database(join(f.directory, "activity.sqlite"));
  try {
    db.exec("CREATE TRIGGER reject_pairing_card BEFORE UPDATE ON live_read_cards BEGIN SELECT RAISE(ABORT,'fixture card write failed'); END");
    await expect(f.act(card, { action: "connect" })).rejects.toThrow("fixture card write failed");
    expect(f.run(() => f.records.connections())).toEqual([]);
    expect(f.run(() => f.cardRecords.get(card.snapshot.cardId))).toMatchObject({ state: { state: "ready", revision: card.snapshot.revision } });
    expect(f.run(() => f.cardRecords.get(card.snapshot.cardId))?.acceptedInput).toBeUndefined();
    expect(f.connect).not.toHaveBeenCalled();
  } finally { db.exec("DROP TRIGGER reject_pairing_card"); db.close(); }
});

it.each(["disconnected", "failed", "rejected", "stopped", "expired", "previous_owner"] as const)("does not turn %s history into a permanent pairing lock", async (status) => {
  const f = await fixture();
  // An independently stored historical session is not a new pairing admission.
  const saved = f.run(() => f.seedConnection({ topic: "historical-fixture", grants: suiGrants([f.account], ["sui_signTransaction"]), expiresAt: new Date(f.now().getTime() + 60_000).toISOString() }));
  if (status === "previous_owner") {
    const db = new Database(join(f.directory, "activity.sqlite"));
    try { db.prepare("UPDATE live_wallet_connections SET owner_id=? WHERE id=?").run("previous-owner", saved.connection.connectionId); } finally { db.close(); }
  } else f.run(() => f.records.updateConnection(saved.connection.connectionId, { status }, f.now()));
  if (status === "previous_owner") f.run(() => f.records.applyWalletObservation(f.runtime.snapshot()!, undefined, true));
  const card = await f.createConnection();
  expect(workflowViewSchema.parse(card.snapshot.data).allowedActions).toContain("connect");
  expect((await f.act(card, { action: "connect" })).error).toBeUndefined();
  expect(f.connect).toHaveBeenCalledOnce(); expect(f.sign).not.toHaveBeenCalled(); expect(f.submit).not.toHaveBeenCalled();
});



it("retains a failed disconnect result while requiring a new scoped disconnect for its SDK session", async () => {
  const f = await fixture(), { connection } = await f.approve();
  const failed = await f.run(() => f.cards.create("disconnect", {}));
  vi.mocked(f.transport.disconnect).mockRejectedValueOnce(new Error("Synthetic relay response failure"));
  const command = f.connectionInput(failed, { action: "disconnect", connectionId: connection.connectionId });
  await f.act(failed, command);
  await vi.waitFor(() => expect(f.run(() => f.records.connection(connection.connectionId))).toMatchObject({ sdkPending: false, connection: { status: "failed" } }));
  expect(f.transport.session("fixture-topic")).toBeDefined();
  const saved = (await f.read(failed)).snapshot.data;
  const manage = await f.createDisconnection();
  expect(manage.snapshot.data).toMatchObject({ allowedActions: ["cancel", "disconnect"] });
  expect(f.run(() => f.workflow.currentConnectionContext())).toMatchObject({ canDisconnect: true, assetReadAccount: { status: "address_required" } });
  expect((await f.act(manage, { action: "connect", chains: ["sui:mainnet"] })).error?.code).toBe("card_conflict");
  // An identical consumed input returns its saved result; it cannot retry I/O.
  expect((await f.act(failed, command)).snapshot.data).toEqual(saved);
  expect(f.transport.disconnect).toHaveBeenCalledOnce();
  await f.act(await f.read(manage), { action: "disconnect", connectionId: connection.connectionId });
  await vi.waitFor(() => expect(f.run(() => f.records.connection(connection.connectionId)?.connection.status)).toBe("disconnected"));
  expect((await f.read(failed)).snapshot.data).toEqual(saved);
  const empty = await f.run(() => f.cards.create("connect", {}));
  expect(empty.snapshot.data).toMatchObject({ allowedActions: ["cancel", "connect"] });
  expect(f.connect).toHaveBeenCalledOnce(); expect(f.transport.disconnect).toHaveBeenCalledTimes(2); expect(f.submit).not.toHaveBeenCalled();
});

it("does not turn an unrecorded SDK session into authority or invalidate an independent admission", async () => {
  const f = await fixture(), { connection } = await f.approve(), ready = await f.prepare(connection.connectionId);
  const original = f.transport.session("fixture-topic")!;
  const unknown = { ...original, topic: "unrecorded-sdk-session" };
  f.verifyNetwork.mockImplementationOnce(async () => {
    vi.spyOn(f.transport, "inspectAll").mockImplementation(() => [original, unknown].map((session) => ({ topic: session.topic, status: "present" as const, session })));
    f.observe();
  });
  await f.act(ready.card, { action: "request_signature", connectionId: connection.connectionId, account: f.account, reviewRevision: ready.session.reviewRevision });
  await vi.waitFor(() => expect(f.run(() => f.records.currentRequest(ready.session.id)?.requestStatus)).toBe("completed"));
  const request = f.run(() => f.records.currentRequest(ready.session.id))!;
  expect(f.run(() => f.records.authority(request.attemptId)?.can_submit)).toBe(0);
  const context = f.run(() => f.workflow.reconcileConnectionContext());
  expect(context).toMatchObject({ walletAvailability: { status: "available" }, connectionReconciliationRequired: true,
    canDisconnect: true, assetReadAccount: { status: "available", account: f.account } });

  expect(JSON.stringify(context)).not.toContain("unrecorded-sdk-session");
  const card = await f.run(() => f.cards.create("connect", {}));
  expect(card.snapshot.data).toMatchObject({ allowedActions: [], observe: false });
  expect(f.run(() => f.workflow.currentConnectionContext()).connectionReconciliationRequired).toBe(true);
  await expect(f.createDisconnection()).rejects.toMatchObject({ reason: "connection_state_unconfirmed" });
  expect((await f.act(card, { action: "connect" })).error?.code).toBe("card_conflict");
  expect(f.sign).toHaveBeenCalledOnce(); expect(f.submit).toHaveBeenCalledOnce(); expect(f.connect).toHaveBeenCalledOnce();
});

it("keeps ordinary approval registration pending without declaring an unrecorded SDK session a recovery failure", async () => {
  const f = await fixture(), card = await f.createConnection();
  await f.act(card, { action: "connect" });
  await vi.waitFor(() => expect(f.connect).toHaveBeenCalledOnce());
  const session = { topic: "not-yet-registered", grants: suiGrants([f.account], ["sui_signTransaction"]), expiresAt: new Date(f.now().getTime() + 60_000).toISOString() };
  vi.spyOn(f.transport, "inspectAll").mockReturnValue([{ topic: session.topic, status: "present", session }]);
  f.observe();
  const context = f.run(() => f.workflow.reconcileConnectionContext());
  expect(context.connectionReconciliationRequired).toBeUndefined();
  const management = await f.run(() => f.cards.create("connect", {}));
  expect(management.snapshot.data).toMatchObject({ allowedActions: [], observe: false });
  expect(f.run(() => f.workflow.currentConnectionContext()).assetReadAccount).toEqual({ status: "address_required" });
  expect((await f.act(management, { action: "connect" })).error?.code).toBe("card_conflict");
  f.approval.resolve(session);
  await vi.waitFor(() => expect(f.run(() => f.records.readConnectionFacts(f.now()).connection?.status)).toBe("connected"));
  expect(f.run(() => f.workflow.reconcileConnectionContext()).connectionReconciliationRequired).toBeUndefined();
  expect(f.connect).toHaveBeenCalledOnce();
});

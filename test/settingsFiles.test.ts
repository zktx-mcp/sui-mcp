import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { readFile, writeFile, unlink } from "node:fs/promises";
import { afterEach, expect, it, vi } from "vitest";
import { settingsWorkflowFixture } from "./fixtures/settingsWorkflow.js";
import { downloadSettingsFile, type SettingsDownloadStatus, type SettingsDownloadStop } from "../src/mcp-ui/view/settingsFiles.js";
import type { SettingsViewTransport } from "../src/mcp-ui/view/lifecycle.js";
import type { SettingsView } from "../src/core/session/settingsOperation.js";
const close: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const clean of close.splice(0).reverse()) await clean(); });
const liveFrame = { stop: () => undefined, visible: () => true };

it.each(["changed", "missing", "acknowledged", "not_completed", "unconfirmed"])("distinguishes backup verification from Host delivery (%s) and rereads the same file on retry", async (outcome) => {
  const f = await settingsWorkflowFixture(); close.push(f.close);
  const card = await f.create(); await f.download(card);
  let finished = await f.read(card);
  await vi.waitFor(async () => { finished = await f.read(card); expect((finished.snapshot.data as SettingsView).download?.availability).toBe("available"); });
  expect(finished.snapshot.state).toBe("running");
  const view = finished.snapshot.data as SettingsView;
  const path = join(f.wallet.directory, ".settings-staging", `${view.file!.fileId}.download`), original = await readFile(path);
  const download = vi.fn(async (_name: string, _data: string) => {
    if (outcome === "unconfirmed") throw new Error("Host response unavailable");
    return { isError: outcome === "not_completed" };
  });
  if (outcome === "changed") await writeFile(path, Buffer.alloc(original.length, 1));
  if (outcome === "missing") await unlink(path);
  const statuses: SettingsDownloadStatus[] = [];
  let record = f.wallet.run(() => f.wallet.cardRecords.get(card.snapshot.cardId))!;
  const read = vi.fn(async (input: { fileId: string; offset: number; attemptId: string }) => f.wallet.run(async () => {
    const range = await f.settings.readFile(record, input.fileId, input.offset, 32768, input.attemptId);
    return { ...range.file, attemptId: input.attemptId, cardId: record.state.cardId, offset: range.offset, chunkBase64: range.chunkBase64 };
  }));
  const transport: SettingsViewTransport = { download, readFile: read,
    act: async () => { throw new Error("Download cannot apply Settings"); }, readCurrent: async () => (await f.read(finished)).snapshot,
    uploadChunkLimit: () => 1, setFileTransferActive() {} };
  const file = { operationId: view.operationId, fileId: view.file!.fileId, displayName: view.file!.displayName,
    totalSize: view.file!.totalSize, sha256: view.file!.sha256, attemptId: view.download!.currentAttemptId };
  const first = await downloadSettingsFile(file, transport, (status) => statuses.push(status), liveFrame);
  expect(statuses).toEqual(["pending", outcome === "changed" || outcome === "missing" ? "backup_unverified" : outcome]);
  expect(first).toEqual(outcome === "changed" || outcome === "missing" ? { kind: "not_sent", reason: "backup_unverified", hidden: false }
    : { kind: "dispatched", report: outcome });
  if (outcome === "changed" || outcome === "missing") expect(download).not.toHaveBeenCalled();
  else { expect(download).toHaveBeenCalledOnce(); expect(Buffer.from(download.mock.calls[0]![1], "base64")).toEqual(original); }
  if (outcome === "changed" || outcome === "missing") {
    expect((await f.read(card)).snapshot.data).toMatchObject({ download: { availability: "ended", endReason: "source_unavailable" } });
    return; // A corrupted or missing private snapshot is never revived by retry.
  }
  const oldReads = read.mock.calls.length, previousAttemptId = file.attemptId;
  file.attemptId = randomUUID();
  // This low-level helper reports a Host outcome to its callback. Journal
  // reports and terminal cards are covered by the workflow/download tests.
  // A new explicit delivery card owns the retained-file retry.
  const retryCard = await f.create({ backupDelivery: { operationId: view.operationId, fileId: file.fileId } });
  const retried = await f.act(retryCard, { action: "settings_retry_download", operationId: view.operationId,
    fileId: file.fileId, previousAttemptId, attemptId: file.attemptId });
  expect(retried.error).toBeUndefined(); finished = { ...retried, permission: retryCard.permission };
  record = f.wallet.run(() => f.wallet.cardRecords.get(retryCard.snapshot.cardId))!;
  download.mockResolvedValue({ isError: false });
  await downloadSettingsFile(file, transport, (status) => statuses.push(status), liveFrame);
  expect(statuses.at(-1)).toBe("acknowledged"); expect(read.mock.calls.length).toBeGreaterThan(oldReads);
  expect(await readFile(path)).toEqual(original); expect(f.wallet.sign).not.toHaveBeenCalled();
});

it("reports a failed final status read after verification as not sent, not as an unverified backup", async () => {
  const f = await settingsWorkflowFixture(); close.push(f.close);
  const card = await f.create(); await f.download(card);
  let finished = await f.read(card);
  await vi.waitFor(async () => { finished = await f.read(card); expect((finished.snapshot.data as SettingsView).download?.availability).toBe("available"); });
  const view = finished.snapshot.data as SettingsView;
  const record = f.wallet.run(() => f.wallet.cardRecords.get(card.snapshot.cardId))!;
  const download = vi.fn(async () => ({ isError: false }));
  const read = vi.fn(async (input: { fileId: string; offset: number; attemptId: string }) => f.wallet.run(async () => {
    const range = await f.settings.readFile(record, input.fileId, input.offset, 32768, input.attemptId);
    return { ...range.file, attemptId: input.attemptId, cardId: record.state.cardId, offset: range.offset, chunkBase64: range.chunkBase64 };
  }));
  const readCurrent = vi.fn(async () => { throw new Error("Status read interrupted"); });
  const transport: SettingsViewTransport = { download, readFile: read, readCurrent,
    act: async () => { throw new Error("Download cannot apply Settings"); }, uploadChunkLimit: () => 1, setFileTransferActive() {} };
  const statuses: SettingsDownloadStatus[] = [];
  const outcome = await downloadSettingsFile({ operationId: view.operationId, fileId: view.file!.fileId, displayName: view.file!.displayName,
    totalSize: view.file!.totalSize, sha256: view.file!.sha256, attemptId: view.download!.currentAttemptId },
  transport, (status) => statuses.push(status), liveFrame);
  expect(read).toHaveBeenCalled(); expect(readCurrent).toHaveBeenCalledOnce();
  expect(outcome).toEqual({ kind: "not_sent", reason: "pre_dispatch_check_failed", hidden: false }); expect(statuses).toEqual(["pending", "not_sent"]);
  expect(download).not.toHaveBeenCalled();
  // The verified snapshot stays available for a later explicit delivery.
  expect((await f.read(card)).snapshot.data).toMatchObject({ download: { availability: "available" } });
});

type DownloadResponse = Awaited<ReturnType<SettingsViewTransport["download"]>>;
// One available backup attempt read in small chunks, so a job spans several reads.
async function readyDownload(chunk = 16) {
  const f = await settingsWorkflowFixture(); close.push(f.close);
  const card = await f.create(); await f.download(card);
  let finished = await f.read(card);
  await vi.waitFor(async () => { finished = await f.read(card); expect((finished.snapshot.data as SettingsView).download?.availability).toBe("available"); });
  const view = finished.snapshot.data as SettingsView;
  const record = f.wallet.run(() => f.wallet.cardRecords.get(card.snapshot.cardId))!;
  const hooks: { afterRead?: (offset: number) => void; beforeCurrent?: () => void; onDownload?: () => DownloadResponse } = {};
  const read = vi.fn(async (input: { fileId: string; offset: number; attemptId: string }) => {
    const value = await f.wallet.run(async () => {
      const range = await f.settings.readFile(record, input.fileId, input.offset, chunk, input.attemptId);
      return { ...range.file, attemptId: input.attemptId, cardId: record.state.cardId, offset: range.offset, chunkBase64: range.chunkBase64 };
    });
    hooks.afterRead?.(input.offset);
    return value;
  });
  const readCurrent = vi.fn(async () => { hooks.beforeCurrent?.(); return (await f.read(finished)).snapshot; });
  const download = vi.fn(async (_name: string, _data: string, _attemptId: string, _operationId: string, _fileId: string): Promise<DownloadResponse> =>
    hooks.onDownload?.() ?? { isError: false });
  const transport: SettingsViewTransport = { download, readFile: read, readCurrent,
    act: async () => { throw new Error("Download cannot apply Settings"); }, uploadChunkLimit: () => 1, setFileTransferActive() {} };
  const file = { operationId: view.operationId, fileId: view.file!.fileId, displayName: view.file!.displayName,
    totalSize: view.file!.totalSize, sha256: view.file!.sha256, attemptId: view.download!.currentAttemptId };
  expect(file.totalSize).toBeGreaterThan(chunk * 2);
  const statuses: SettingsDownloadStatus[] = [];
  return { f, card, file, transport, read, readCurrent, download, hooks, statuses, show: (status: SettingsDownloadStatus) => statuses.push(status) };
}

it("stops reading chunks once the frame is hidden and keeps the incompletely checked backup unverified, without calling it damaged", async () => {
  const d = await readyDownload();
  let visible = true;
  d.hooks.afterRead = () => { visible = false; };
  const outcome = await downloadSettingsFile(d.file, d.transport, d.show, { stop: () => undefined, visible: () => visible });
  expect(outcome).toEqual({ kind: "not_sent", reason: "backup_unverified", hidden: true });
  expect(d.read).toHaveBeenCalledOnce(); expect(d.readCurrent).not.toHaveBeenCalled(); expect(d.download).not.toHaveBeenCalled();
  // The plain not-sent status, not the could-not-be-read-or-checked status.
  expect(d.statuses).toEqual(["pending", "not_sent"]);
  // Nothing was reported by the job itself; the retained attempt stays available.
  expect((await d.f.read(d.card)).snapshot.data).toMatchObject({ download: { availability: "available" } });
  expect((await d.f.read(d.card)).snapshot.data).not.toMatchObject({ download: { hostReport: expect.anything() } });
});

it("keeps a backup unverified when the frame is hidden while its last chunk is read, before the SHA-256 check", async () => {
  const d = await readyDownload();
  let visible = true;
  // Every byte arrives, but the frame is hidden before the complete file is checked.
  d.hooks.afterRead = (offset) => { if (offset + 16 >= d.file.totalSize) visible = false; };
  const outcome = await downloadSettingsFile(d.file, d.transport, d.show, { stop: () => undefined, visible: () => visible });
  expect(outcome).toEqual({ kind: "not_sent", reason: "backup_unverified", hidden: true });
  expect(d.read).toHaveBeenCalledTimes(Math.ceil(d.file.totalSize / 16));
  expect(d.readCurrent).not.toHaveBeenCalled(); expect(d.download).not.toHaveBeenCalled();
  expect(d.statuses).toEqual(["pending", "not_sent"]);
});

it("reports a backup that fails its check while the frame is hidden as unverified, with the hidden flag", async () => {
  const d = await readyDownload();
  let visible = true;
  d.hooks.afterRead = () => { visible = false; throw new Error("Part of the backup is unavailable"); };
  const outcome = await downloadSettingsFile(d.file, d.transport, d.show, { stop: () => undefined, visible: () => visible });
  expect(outcome).toEqual({ kind: "not_sent", reason: "backup_unverified", hidden: true });
  // A hidden frame does not read the card; the read failure itself is shown.
  expect(d.readCurrent).not.toHaveBeenCalled(); expect(d.download).not.toHaveBeenCalled();
  expect(d.statuses).toEqual(["pending", "backup_unverified"]);
});

it.each(["disposed", "replaced", "source_lost"] as const)("lets a %s stop take precedence over a hidden frame before verification", async (reason) => {
  const d = await readyDownload();
  let visible = true, stop: SettingsDownloadStop | undefined;
  d.hooks.afterRead = () => { visible = false; stop = reason; };
  const outcome = await downloadSettingsFile(d.file, d.transport, d.show, { stop: () => stop, visible: () => visible });
  expect(outcome).toEqual({ kind: "stopped", reason });
  expect(d.read).toHaveBeenCalledOnce(); expect(d.readCurrent).not.toHaveBeenCalled(); expect(d.download).not.toHaveBeenCalled();
  expect(d.statuses).toEqual(["pending"]);
});

it("does not dispatch a verified file when the frame is hidden at the final status read", async () => {
  const d = await readyDownload();
  let visible = true;
  d.hooks.beforeCurrent = () => { visible = false; };
  const outcome = await downloadSettingsFile(d.file, d.transport, d.show, { stop: () => undefined, visible: () => visible });
  expect(outcome).toEqual({ kind: "not_sent", reason: "pre_dispatch_check_failed", hidden: true });
  expect(d.read.mock.calls.length).toBeGreaterThan(2); expect(d.readCurrent).toHaveBeenCalledOnce();
  expect(d.download).not.toHaveBeenCalled(); expect(d.statuses).toEqual(["pending", "not_sent"]);
});

it("keeps the Host result when the frame is hidden after dispatch", async () => {
  const d = await readyDownload();
  let visible = true;
  d.hooks.onDownload = () => { visible = false; return { isError: false }; };
  const outcome = await downloadSettingsFile(d.file, d.transport, d.show, { stop: () => undefined, visible: () => visible });
  expect(outcome).toEqual({ kind: "dispatched", report: "acknowledged" });
  expect(d.download).toHaveBeenCalledOnce(); expect(d.statuses).toEqual(["pending", "acknowledged"]);
});

it("keeps a lost Host response unconfirmed even when the frame is hidden afterwards", async () => {
  const d = await readyDownload();
  let visible = true;
  d.hooks.onDownload = () => { visible = false; throw new Error("Host response unavailable"); };
  const outcome = await downloadSettingsFile(d.file, d.transport, d.show, { stop: () => undefined, visible: () => visible });
  expect(outcome).toEqual({ kind: "dispatched", report: "unconfirmed" });
  expect(d.download).toHaveBeenCalledOnce(); expect(d.statuses).toEqual(["pending", "unconfirmed"]);
});

it.each([true, false])("treats a frame-side skip of a verified file as not sent before dispatch (visible %s)", async (visibleAtDispatch) => {
  const d = await readyDownload();
  // The frame stays visible through every chunk, the SHA-256 check and the
  // final status read, so the dispatch function is reached with a verified
  // file. Only there does the frame's last check skip the Host request. The
  // earlier hidden-before-verification cases are covered above.
  let visible = true;
  d.hooks.onDownload = () => {
    if (!visibleAtDispatch) visible = false;
    return { skipped: visibleAtDispatch ? "not_sent" : "inactive" };
  };
  const outcome = await downloadSettingsFile(d.file, d.transport, d.show, { stop: () => undefined, visible: () => visible });
  expect(d.read).toHaveBeenCalledTimes(Math.ceil(d.file.totalSize / 16));
  expect(d.readCurrent).toHaveBeenCalledOnce();
  expect(d.download).toHaveBeenCalledOnce();
  expect(outcome).toEqual({ kind: "not_sent", reason: "pre_dispatch_check_failed", hidden: !visibleAtDispatch });
  expect(d.statuses).toEqual(["pending", "not_sent"]);
  // Nothing reached the Host, so no report was stored and the attempt stays available.
  expect((await d.f.read(d.card)).snapshot.data).toMatchObject({ download: { availability: "available" } });
});

const stopReasons: SettingsDownloadStop[] = ["disposed", "replaced", "cancelled", "expired", "source_lost", "ended"];
it.each(stopReasons.flatMap((reason) => (["chunk", "failed_chunk", "final_read"] as const).map((phase) => ({ reason, phase }))))(
  "ends as stopped ($reason during $phase) without sending, reporting or showing another status", async ({ reason, phase }) => {
    const d = await readyDownload();
    let stop: SettingsDownloadStop | undefined;
    if (phase === "chunk") d.hooks.afterRead = () => { stop = reason; };
    if (phase === "failed_chunk") d.hooks.afterRead = () => { stop = reason; throw new Error("Part of the backup is unavailable"); };
    if (phase === "final_read") d.hooks.beforeCurrent = () => { stop = reason; };
    const outcome = await downloadSettingsFile(d.file, d.transport, d.show, { stop: () => stop, visible: () => true });
    expect(outcome).toEqual({ kind: "stopped", reason });
    expect(d.download).not.toHaveBeenCalled();
    // A stopped job neither labels the file unverified nor re-reads the card.
    expect(d.statuses).toEqual(["pending"]);
    if (phase !== "final_read") { expect(d.read).toHaveBeenCalledOnce(); expect(d.readCurrent).not.toHaveBeenCalled(); }
    else expect(d.readCurrent).toHaveBeenCalledOnce();
  });

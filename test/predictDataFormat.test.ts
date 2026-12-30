import Database from "better-sqlite3";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { loadControlIdentity } from "../src/runtime/shared/control.js";
import { prepareRuntimeDatabase } from "../src/runtime/prepareRuntimeDatabase.js";
import { inspectDatabaseFormat } from "../src/core/activity/inspectDatabaseFormat.js";
import { initializeDatabase } from "../src/core/activity/sqliteActivityStoreSchema.js";
import { suiGrants } from "./fixtures/walletGrants.js";
import { ActivityDatabaseFormatError } from "../src/core/activity/sqliteActivityStoreTypes.js";
import { confirmSettingsRecords, connectPredictReads, settingsWorkflowFixture } from "./fixtures/settingsWorkflow.js";
import { validateBackupBytes } from "../src/core/activity/localDataValidation.js";
import { validateSupportedAdapterLifecycle } from "../src/adapters/adapterLifecycleValidators.js";
import type { SettingsView } from "../src/core/session/settingsOperation.js";

it("refuses committed incompatible WAL state without creating shared memory in the previous profile", () => {
  const root = mkdtempSync(join(tmpdir(), "predict-format-")), source = join(root,"current.sqlite");
  const old = mkdtempSync(join(tmpdir(),"predict-old-")), path = join(old,"sui-mcp.sqlite");
  const db = new Database(source);
  try {
    initializeDatabase(db);
    db.pragma("journal_mode=WAL");
    db.pragma("wal_autocheckpoint=0");
    db.exec("DROP TABLE predict_preparations");
    writeFileSync(path, readFileSync(source)); writeFileSync(path+"-wal", readFileSync(source+"-wal"));
    const before = readdirSync(old).map(name => [name,readFileSync(join(old,name))]);
    expect(() => prepareRuntimeDatabase(path)).toThrow(ActivityDatabaseFormatError);
    expect(readdirSync(old).map(name => [name,readFileSync(join(old,name))])).toEqual(before);
    // SQLite ignores an incomplete commit frame. The earlier compatible catalog
    // is still authoritative, even if preceding frames contain the deletion.
    const wal = readFileSync(path + "-wal");
    writeFileSync(path + "-wal", wal.subarray(0, wal.length - 1));
    expect(inspectDatabaseFormat(path)).toBe("current");
    expect(readdirSync(old)).not.toContain("sui-mcp.sqlite-shm");
  } finally { db.close(); rmSync(root,{ recursive:true,force:true }); rmSync(old,{recursive:true,force:true}); }
});

it("claims a new empty profile and refuses a previous control-only directory before writing", () => {
  const previous = mkdtempSync(join(tmpdir(), "predict-prior-"));
  const fresh = mkdtempSync(join(tmpdir(), "predict-new-"));
  try {
    const key = join(previous, "runtime-control.key");
    writeFileSync(key, "previous fixture");
    expect(() => prepareRuntimeDatabase(join(previous, "sui-mcp.sqlite"))).toThrow(ActivityDatabaseFormatError);
    expect(readdirSync(previous)).toEqual(["runtime-control.key"]);
    expect(readFileSync(key, "utf8")).toBe("previous fixture");
    const path = join(fresh, "sui-mcp.sqlite");
    prepareRuntimeDatabase(path);
    expect(inspectDatabaseFormat(path)).toBe("current");
    expect(readdirSync(fresh)).toEqual(["sui-mcp.sqlite"]);
  } finally {
    rmSync(previous, {recursive: true, force: true});
    rmSync(fresh, {recursive: true, force: true});
  }
});

it("reopens a budget for its wallet, isolates another wallet and reads restored terms as history", async () => {
  const directory = mkdtempSync(join(tmpdir(), "predict-restart-"));
  const databasePath = join(directory, "sui-mcp.sqlite");
  try {
    const first = await settingsWorkflowFixture({ databasePath });
    const account = first.wallet.account;
    let id: string;
    try {
      await first.wallet.approve();
      const card = await first.create({ predictPreparation: { kind: "start", retainedRaw: "0", principalRaw: "100000000", allowanceRaw: "30000000" } });
      id = (card.snapshot.data as SettingsView).operationId;
      expect((await first.act(card, { action: "settings_confirm_predict_preparation", operationId: id })).error).toBeUndefined();
    } finally { await first.close(); }

    async function reconnect(f: Awaited<ReturnType<typeof settingsWorkflowFixture>>, topic: string, address = account) {
      await f.wallet.connectSession({ topic, grants: suiGrants([address], ["sui_signTransaction"]),
        expiresAt: new Date(f.wallet.now().getTime() + 1800000).toISOString() });
    }
    const restarted = await settingsWorkflowFixture({ databasePath, ownerId: "second-owner" });
    let archive: ReturnType<typeof restarted.localData.exportLocalDataSync>;
    try {
      await reconnect(restarted, "restarted-wallet");
      const edit = await restarted.create({ predictPreparation: { kind: "update", preparationId: id, revision: 1, allowanceRaw: "20000000" } });
      expect((edit.snapshot.data as SettingsView).predictPreparation?.previous).toMatchObject({ preparationId: id, account, allowanceRaw: "30000000" });
      expect((await restarted.act(edit, { action: "settings_confirm_predict_preparation",
        operationId: (edit.snapshot.data as SettingsView).operationId })).error).toBeUndefined();
      archive = restarted.wallet.run(() => restarted.localData.exportLocalDataSync());
      expect(archive.data.predictPreparations).toMatchObject([{ preparationId: id, revision: 2, status: "open", allowanceRaw: "20000000" }, { preparationId: id, revision: 1, allowanceRaw: "30000000" }]);
      for (const format of ["sui-mcp.local-data.3", "sui-mcp.local-data.4", "sui-mcp.local-data.5","sui-mcp.local-data.6"])
        expect(() => validateBackupBytes(Buffer.from(JSON.stringify({ ...archive, format })), validateSupportedAdapterLifecycle)).toThrow();
    } finally { await restarted.close(); }
    const other = await settingsWorkflowFixture({ databasePath, ownerId: "other-wallet-owner" });
    const otherReads = await connectPredictReads(other);
    try {
      await reconnect(other, "different-wallet", other.wallet.account);
      expect(other.wallet.account).not.toBe(account);
      expect(other.wallet.run(() => other.wallet.workflow.resolveReviewTarget())).toMatchObject({ status: "available", account: other.wallet.account });
      const lookup = await otherReads.call("read_list_predict_preparations", { preparationId: id });
      expect(lookup.structuredContent).toMatchObject({ data: { preparations: [] } });
      await expect(other.create({ predictPreparation: { kind: "update", preparationId: id, revision: 2, allowanceRaw: "10000000" } }))
        .rejects.toThrow("changed or is historical");
      expect(other.wallet.run(() => other.localData.exportLocalDataSync()).data.predictPreparations).toEqual(archive.data.predictPreparations);
    } finally { await otherReads.close(); await other.close(); }
    const restored = await settingsWorkflowFixture();
    try {
      await confirmSettingsRecords(restored, archive);
      await reconnect(restored, "restored-wallet");
      const reads = await connectPredictReads(restored);
      try {
        const lookup = await reads.call("read_list_predict_preparations", { preparationId: id });
        expect(lookup.structuredContent).toMatchObject({ data: { preparations: [{ historical: true, allowedLossUsdc: "20",
          preparation: { preparationId: id, account, revision: 2, status: "open" } }] } });
      } finally { await reads.close(); }
      expect(restored.wallet.run(() => restored.wallet.workflow.resolveReviewTarget())).toMatchObject({ status: "available", account });
      await expect(restored.create({ predictPreparation: { kind: "end", preparationId: id, revision: 2 } })).rejects.toThrow("historical");
      expect(restored.wallet.run(() => restored.localData.exportLocalDataSync()).data.predictPreparations).toEqual(archive.data.predictPreparations);
    } finally { await restored.close(); }
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

it("authenticates an existing peer without inspecting its busy WAL and reopens committed funds after a cold stop", async () => {
  const root = mkdtempSync(join(tmpdir(), "predict-owner-")), orphan = mkdtempSync(join(tmpdir(), "predict-cold-"));
  const path = join(root, "activity.sqlite"), cold = join(orphan, "activity.sqlite");
  let inspections = 0;
  const config = { dataFormat: "sui-mcp.local-data.7" };
  const prepare = () => { inspections++; prepareRuntimeDatabase(path); };
  try {
    const owner = await loadControlIdentity(path, config, prepare);
    const db = new Database(path);
    try {
      db.pragma("journal_mode=WAL");
      db.pragma("wal_autocheckpoint=0");
      // Large ordinary records should not grow the in-memory catalog check.
      db.prepare("INSERT INTO local_settings(key,value_json,updated_at) VALUES ('fixture',hex(zeroblob(1000000)),?)").run(new Date().toISOString());
      db.pragma("wal_checkpoint(TRUNCATE)");
      db.exec("UPDATE local_settings SET value_json='retained' WHERE key='fixture'");
      db.exec("BEGIN IMMEDIATE");
      expect(await loadControlIdentity(path, config, prepare)).toEqual(owner);
      expect(inspections).toBe(1);
      writeFileSync(cold, readFileSync(path));
      writeFileSync(cold + "-wal", readFileSync(path + "-wal"));
      db.exec("ROLLBACK");
    } finally { db.close(); }
    const open = prepareRuntimeDatabase(cold);
    expect(readdirSync(orphan).sort()).toEqual(["activity.sqlite", "activity.sqlite-wal"]);
    const recovered = open();
    try { expect(recovered.prepare("SELECT value_json FROM local_settings WHERE key='fixture'").pluck().get()).toBe("retained"); }
    finally { recovered.close(); }
  } finally { rmSync(root, { recursive: true, force: true }); rmSync(orphan, { recursive: true, force: true }); }
});

import Database from "better-sqlite3";
import { chmodSync, linkSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { inspectDatabaseFormat } from "../core/activity/inspectDatabaseFormat.js";
import { initializeDatabase } from "../core/activity/sqliteActivityStoreSchema.js";
import { ActivityDatabaseFormatError } from "../core/activity/sqliteActivityStoreTypes.js";
import { ensurePrivateDataDirectory } from "./shared/ownerLease.js";

// Establish the database format before creating a credential, lease or wallet
// store. Concurrent starters can publish only one completely initialized file.
export function prepareRuntimeDatabase(path: string) {
  const open = () => new Database(path, { fileMustExist: true });
  const format = inspectDatabaseFormat(path);
  if (format === "current") return open;
  const directory = dirname(path);
  ensurePrivateDataDirectory(directory);
  const scratchPrefix = ".sui-mcp-initialize-";
  const entries = readdirSync(directory);
  if (entries.some(name => !name.startsWith(scratchPrefix))) {
    if (inspectDatabaseFormat(path) === "current") return open;
    throw new ActivityDatabaseFormatError();
  }
  const scratch = mkdtempSync(join(directory, scratchPrefix));
  try {
    const source = join(scratch, "profile.sqlite");
    const db = new Database(source);
    try { initializeDatabase(db); } finally { db.close(); }
    chmodSync(source, 0o600);
    try { linkSync(source, path); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (inspectDatabaseFormat(path) !== "current") throw new ActivityDatabaseFormatError();
    }
  } finally { rmSync(scratch, { recursive: true, force: true }); }
  return open;
}

import Database from "better-sqlite3";
import { closeSync, existsSync, fstatSync, openSync, readSync } from "node:fs";
import { assertCurrentDatabaseFormat, initialDatabaseBytes } from "./sqliteActivityStoreSchema.js";
import { ActivityDatabaseFormatError } from "./sqliteActivityStoreTypes.js";

function readAt(fd: number, buffer: Buffer, position: number) {
  let n = 0;
  while (n < buffer.length) {
    const bytes = readSync(fd, buffer, n, buffer.length - n, position + n);
    if (!bytes) break;
    n += bytes;
  }
  return n;
}

function openExisting(path: string) {
  try { return openSync(path, "r"); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
}

// SQLite file format, §4 (WAL). Keep offsets of committed pages only. A
// torn, uncommitted or recycled tail must never establish a schema change.
function committedPages(fd: number, pageSize: number, catalogLimit: number) {
  const header = Buffer.alloc(32);
  const pages = new Map<number, number>();
  let pageCount: number | undefined;
  if (readAt(fd, header, 0) < header.length) return { pages, pageCount, header };
  const magic = header.readUInt32BE(0);
  const headerPageSize = header.readUInt32BE(8);
  if ((magic !== 0x377f0682 && magic !== 0x377f0683) || headerPageSize < 512 || headerPageSize > 65536 ||
      (headerPageSize & (headerPageSize - 1)) !== 0) return { pages, pageCount, header };
  const word = magic === 0x377f0682 ? Buffer.prototype.readUInt32LE : Buffer.prototype.readUInt32BE;
  let first = 0, second = 0;
  function accumulate(bytes: Buffer, start: number, end: number) {
    for (let i = start; i < end; i += 8) {
      first = (first + word.call(bytes, i) + second) >>> 0;
      second = (second + word.call(bytes, i + 4) + first) >>> 0;
    }
  }
  accumulate(header, 0, 24);
  if (first !== header.readUInt32BE(24) || second !== header.readUInt32BE(28)) return { pages, pageCount, header };
  if (header.readUInt32BE(4) !== 3007000 || headerPageSize !== pageSize) throw new ActivityDatabaseFormatError();
  const frame = Buffer.alloc(24 + pageSize);
  const end = fstatSync(fd).size, pending = new Map<number, number>();
  for (let offset = 32; offset + frame.length <= end; offset += frame.length) {
    if (readAt(fd, frame, offset) !== frame.length || !frame.subarray(8, 16).equals(header.subarray(16, 24))) break;
    const page = frame.readUInt32BE(0);
    if (page === 0) break;
    accumulate(frame, 0, 8);
    accumulate(frame, 24, frame.length);
    if (first !== frame.readUInt32BE(16) || second !== frame.readUInt32BE(20)) break;
    if (page <= catalogLimit) pending.set(page, offset + 24);
    const committed = frame.readUInt32BE(4);
    if (committed) {
      for (const [number, position] of pending) pages.set(number, position);
      pending.clear();
      pageCount = committed;
    }
  }
  return { pages, pageCount, header };
}

function inspectOpen(main: number, wal: number | undefined) {
  const header = Buffer.alloc(100), length = fstatSync(main).size;
  if (!length && wal === undefined) return "empty" as const;
  if (readAt(main, header, 0) !== header.length || header.toString("latin1", 0, 16) !== "SQLite format 3\0") throw new ActivityDatabaseFormatError();
  const size = header.readUInt16BE(16), pageSize = size === 1 ? 65536 : size;
  if (pageSize < 512 || pageSize > 65536 || (pageSize & (pageSize - 1)) !== 0) throw new ActivityDatabaseFormatError();
  const declared = header.readUInt32BE(28);
  const basePages = declared && header.readUInt32BE(24) === header.readUInt32BE(92) ? declared : Math.floor(length / pageSize);
  // The runtime creates its entire catalog before publishing the empty
  // profile. Subsequent user rows can grow the file without growing this read.
  // SQLite can also place a catalog page later in a differently laid out DB.
  for (let limit = Math.ceil(initialDatabaseBytes() / pageSize); ; limit *= 2) {
    const log = wal === undefined ? undefined : committedPages(wal, pageSize, limit);
    const total = log?.pageCount ?? basePages;
    const maxPages = Math.floor(length / pageSize) + (wal === undefined ? 0 : Math.floor(fstatSync(wal).size / (pageSize + 24)));
    if (!total || total > maxPages) throw new ActivityDatabaseFormatError();
    const count = Math.min(limit, total);
    const image = Buffer.alloc(count * pageSize);
    readAt(main, image, 0);
    if (log && wal !== undefined) {
      for (const [page, position] of log.pages) {
        if (page > count) continue;
        const output = image.subarray((page - 1) * pageSize, page * pageSize);
        if (readAt(wal, output, position) !== pageSize) throw new ActivityDatabaseFormatError();
      }
      if (!log.header.equals(readHeader(wal, 32))) throw new Error("The WAL restarted during format inspection.");
    }
    // sqlite3_deserialize requires rollback-mode header bytes. Only the
    // process-local catalog image is changed; SQLite never opens the source.
    image[18] = image[19] = 1;
    image.writeUInt32BE(count, 28);
    const snapshot = new Database(image);
    try { return assertCurrentDatabaseFormat(snapshot); }
    catch (error) {
      if (count === total || !(error instanceof Database.SqliteError) || error.code !== "SQLITE_CORRUPT") throw error;
    } finally { snapshot.close(); }
  }
}

function readHeader(fd: number, length: number) {
  const header = Buffer.alloc(length);
  readAt(fd, header, 0);
  return header;
}

export function inspectDatabaseFormat(path: string): "empty" | "missing" | "current" {
  if (path === ":memory:") return "empty";
  const main = openExisting(path);
  if (main === undefined) {
    if (["-wal", "-shm", "-journal"].some(suffix => existsSync(path + suffix))) throw new ActivityDatabaseFormatError();
    return "missing";
  }
  try {
    if (existsSync(path + "-journal")) {
      // Let SQLite take a native read lock for rollback-journal mode. A hot
      // journal requiring recovery is refused by the read-only connection.
      if (readHeader(main, 20)[18] !== 1) throw new ActivityDatabaseFormatError();
      const db = new Database(path, { readonly: true });
      try { return assertCurrentDatabaseFormat(db); } finally { db.close(); }
    }
    const wal = openExisting(path + "-wal");
    try { return inspectOpen(main, wal); } finally { if (wal !== undefined) closeSync(wal); }
  } finally { closeSync(main); }
}

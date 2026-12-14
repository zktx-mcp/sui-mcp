import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { McpServer } from "@modelcontextprotocol/server";
import { RuntimeDataAccess } from "../src/runtime/shared/dataAccess.js";
import { createInternalMcpHandler } from "../src/runtime/shared/mcpHttp.js";

describe("shared-server data generations", () => {
  it("refuses reads and writes from an old asynchronous operation and from outside server dispatch", async () => {
    const access = new RuntimeDataAccess();
    const raw = new Database(":memory:");
    const db = access.guardDatabase(raw);
    db.exec("CREATE TABLE values_for_test (value TEXT NOT NULL)");
    access.ready();
    let finish!: () => void;
    const wait = new Promise<void>((resolve) => { finish = resolve; });
    const late = access.run(async () => { const insert = db.prepare("INSERT INTO values_for_test VALUES (?)"); await wait; insert.run("stale"); });
    access.run(() => {
      db.transaction(() => db.prepare("INSERT INTO values_for_test VALUES (?)").run("replacement")).immediate();
      access.dataReplaced();
    });
    finish();
    await expect(late).rejects.toThrow("stale access");
    expect(() => db.prepare("SELECT value FROM values_for_test")).toThrow("stale access");
    expect(access.run(() => db.prepare("SELECT value FROM values_for_test").all())).toEqual([{ value: "replacement" }]);
    access.close();
    expect(() => access.run(() => db.prepare("SELECT value FROM values_for_test").all())).toThrow("closed");
    db.close();
  });

  it("keeps marks and the data generation to each invocation: only the replacing caller reaches the replacement data", async () => {
    const access = new RuntimeDataAccess();
    const db = access.guardDatabase(new Database(":memory:"));
    db.exec("CREATE TABLE values_for_test (value TEXT NOT NULL)");
    access.ready();
    const insert = (value: string) => db.prepare("INSERT INTO values_for_test VALUES (?)").run(value);
    // No dispatch: no marks (callers then start no automatic work) and no invocation.
    expect(access.invocationMarks()).toBeUndefined();
    expect(() => access.invocation(() => undefined)).toThrow("needs a server dispatch");
    let resume!: () => void, replacedHere!: () => void;
    const paused = new Promise<void>((resolve) => { resume = resolve; });
    const replacementDone = new Promise<void>((resolve) => { replacedHere = resolve; });
    const seen: Array<boolean | undefined> = [];
    let siblingBound!: (value: string) => void, callerBound!: (value: string) => void, dispatchBound!: (value: string) => void;
    let lateInvocation!: () => void;
    const dispatch = access.run(async () => {
      // Two messages of one HTTP request. The first prepares a write, binds a
      // callback and is suspended before it writes.
      const sibling = access.invocation(async () => {
        access.invocationMarks()!.add("lookup_repaired:a");
        const statement = db.prepare("INSERT INTO values_for_test VALUES (?)");
        siblingBound = access.bind((value) => { insert(value); });
        await paused;
        seen.push(access.invocationMarks()?.has("lookup_repaired:a"));
        statement.run("old-sibling-write");
      });
      access.invocation(() => { seen.push(access.invocationMarks()?.has("lookup_repaired:a")); });
      // The dispatch itself starts empty too.
      seen.push(access.invocationMarks()?.has("lookup_repaired:a"));
      dispatchBound = access.bind((value) => { insert(value); });
      // The second message replaces data, then continues across awaits that it
      // registered before and after the replacement.
      const caller = access.invocation(async () => {
        await Promise.resolve();
        insert("before-replacement");
        access.dataReplaced();
        await new Promise<void>((resolve) => setImmediate(resolve));
        insert("caller-after-replacement");
        callerBound = access.bind((value) => { insert(value); });
        // A callback bound here starts with empty marks as well.
        seen.push(access.invocationMarks()?.has("lookup_repaired:a"));
        replacedHere();
      });
      await replacementDone;
      // The parent dispatch keeps its generation: it is not the replacing caller,
      // and a new invocation opened from it does not adopt the current one.
      expect(() => access.assertCurrent()).toThrow("stale access");
      lateInvocation = () => access.invocation(() => { insert("late-invocation"); });
      expect(lateInvocation).toThrow("stale access");
      resume();
      await expect(sibling).rejects.toThrow("stale access");
      await caller;
    });
    await dispatch;
    expect(() => siblingBound("sibling-callback")).toThrow("stale access");
    expect(() => dispatchBound("dispatch-callback")).toThrow("stale access");
    callerBound("caller-callback");
    // A later independent dispatch starts empty and current.
    access.run(() => { seen.push(access.invocationMarks()?.has("lookup_repaired:a")); });
    expect(seen).toEqual([false, false, false, true, false]);
    // Only the replacing caller's own writes reached the replacement data.
    expect(access.run(() => db.prepare("SELECT value FROM values_for_test").all())).toEqual([
      { value: "before-replacement" }, { value: "caller-after-replacement" }, { value: "caller-callback" }]);
    db.close();
  });

  it("isolates sibling messages that the shared MCP handler accepts in one HTTP request", async () => {
    const access = new RuntimeDataAccess();
    const db = access.guardDatabase(new Database(":memory:"));
    db.exec("CREATE TABLE values_for_test (value TEXT NOT NULL)");
    access.ready();
    let entered!: () => void, release!: () => void;
    const holding = new Promise<void>((resolve) => { entered = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const handler = createInternalMcpHandler(() => {
      const server = new McpServer({ name: "generation-fixture", version: "1" });
      server.registerTool("fixture.hold", {}, async () => {
        const statement = db.prepare("INSERT INTO values_for_test VALUES (?)");
        entered(); await gate;
        statement.run("old-sibling-write");
        return { content: [{ type: "text", text: "wrote" }] };
      });
      server.registerTool("fixture.replace", {}, async () => {
        await holding;
        db.prepare("INSERT INTO values_for_test VALUES (?)").run("before-replacement");
        access.dataReplaced();
        await new Promise<void>((resolve) => setImmediate(resolve));
        db.prepare("INSERT INTO values_for_test VALUES (?)").run("caller-after-replacement");
        release();
        return { content: [{ type: "text", text: "replaced" }] };
      });
      return server;
    }, (work) => access.invocation(work));
    const http = createServer((request, response) => { void access.run(() => handler.handle(request, response)); });
    await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(http.address() as AddressInfo).port}/`;
    const post = (body: unknown, headers: Record<string, string> = {}) => fetch(url, { method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers }, body: JSON.stringify(body) });
    try {
      const initialized = await post({ jsonrpc: "2.0", id: 0, method: "initialize",
        params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "generation-test", version: "1" } } });
      expect(initialized.status).toBe(200);
      const session = { "mcp-session-id": initialized.headers.get("mcp-session-id")!, "mcp-protocol-version": "2025-06-18" };
      await (await post({ jsonrpc: "2.0", method: "notifications/initialized" }, session)).text();
      const batch = await post([
        { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "fixture.hold", arguments: {} } },
        { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "fixture.replace", arguments: {} } }
      ], session);
      const replies = await batch.json() as Array<{ id: number; result: { isError?: boolean; content: Array<{ text: string }> } }>;
      const byId = new Map(replies.map((reply) => [reply.id, reply.result]));
      // The suspended sibling's prepared write is refused; the replacing caller completes.
      expect(byId.get(1)).toMatchObject({ isError: true });
      expect(byId.get(1)!.content[0]!.text).toContain("stale access");
      expect(byId.get(2)).toMatchObject({ content: [{ text: "replaced" }] });
      expect(byId.get(2)!.isError).toBeUndefined();
      expect(access.run(() => db.prepare("SELECT value FROM values_for_test").all())).toEqual([
        { value: "before-replacement" }, { value: "caller-after-replacement" }]);
    } finally {
      await handler.close(); await new Promise<void>((resolve) => http.close(() => resolve())); db.close();
    }
  });
});

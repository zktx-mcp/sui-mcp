import { AsyncLocalStorage } from "node:async_hooks";
import type { SqliteDatabase } from "../../core/activity/sqliteActivityStoreTypes.js";

// An asynchronous read may finish after import/reset. Its original generation
// remains attached to the continuation and cannot read or write the replacement DB.
export class RuntimeDataAccess {
  // `data` is the data generation the work belongs to. Each dispatch, each
  // invocation and each bound callback has its own cell; only the scope that
  // replaces data advances its own cell. `marks` belong to one invocation only.
  private readonly context = new AsyncLocalStorage<{ data: { generation: number }; marks?: Set<string> }>();
  private generation = 0;
  private initializing = true;
  private closed = false;

  run<T>(work: () => T): T {
    if (this.closed) throw new Error("Shared server is closed.");
    return this.context.run({ data: { generation: this.generation } }, work);
  }
  // One invocation inside the current dispatch, for example each JSON-RPC
  // message the shared handler accepts from one HTTP request. It starts at its
  // parent's generation (never the global one: a stale parent opens a stale
  // invocation) in a cell of its own, with its own marks. A replacement made
  // by one invocation therefore keeps that caller current through its own
  // continuations, while a sibling invocation, the parent dispatch and work
  // bound earlier keep the replaced generation and are refused.
  invocation<T>(work: () => T): T {
    const parent = this.context.getStore();
    if (!parent) throw new Error("An invocation needs a server dispatch.");
    return this.context.run({ data: { generation: parent.data.generation } }, work);
  }
  ready(): void { this.initializing = false; }
  // Facts that belong to this one invocation (one request message or one
  // external event) and follow it across awaits; another invocation, a later
  // request or a callback starts empty. Undefined outside an invocation.
  invocationMarks(): Set<string> | undefined {
    const context = this.context.getStore();
    if (!context) return undefined;
    return context.marks ??= new Set();
  }
  bind<T>(work: (value: T) => void): (value: T) => void {
    this.assertCurrent();
    const generation = this.generation;
    return (value) => this.context.run({ data: { generation } }, () => { this.assertCurrent(); work(value); });
  }
  assertCurrent = (): void => {
    const context = this.context.getStore();
    if (this.closed || (context === undefined ? !this.initializing : context.data.generation !== this.generation)) {
      throw new Error("Shared data changed or its server stopped; stale access is refused.");
    }
  };
  // Called by the replacing scope itself. Its own cell (and so every
  // continuation that scope already registered, such as its callers awaiting
  // the result) follows the new generation; no other cell does.
  dataReplaced(): void {
    this.assertCurrent();
    this.generation += 1;
    const active = this.context.getStore();
    if (active !== undefined) active.data.generation = this.generation;
  }
  close(): void { this.closed = true; }

  guardDatabase = (database: SqliteDatabase): SqliteDatabase => {
    const guard = this.assertCurrent;
    return new Proxy(database, {
      get(target, property) {
        if (property === "prepare") return (sql: string) => {
          guard();
          const statement = target.prepare(sql);
          return new Proxy(statement, {
            get(stmt, key) {
              const value: unknown = Reflect.get(stmt, key, stmt);
              return typeof value === "function" ? (...args: unknown[]) => {
                guard(); return Reflect.apply(value, stmt, args);
              } : value;
            }
          });
        };
        if (property === "transaction") return (work: (...args: never[]) => unknown) => {
          guard();
          return target.transaction((...args: never[]) => { guard(); return work(...args); });
        };
        const value: unknown = Reflect.get(target, property, target);
        return typeof value === "function" ? (...args: unknown[]) => {
          if (property !== "close") guard();
          return Reflect.apply(value, target, args);
        } : value;
      }
    });
  };
}

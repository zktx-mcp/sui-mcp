import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/client/validators/ajv";
import { McpServer } from "@modelcontextprotocol/server";
import { expect, it, vi } from "vitest";
import { z } from "zod";
import { onDemandOutputValidation } from "./helpers/outputValidation.js";

it("validates each called tool's output after listing without compiling unused schemas", async () => {
  const server = new McpServer({ name: "output-fixture", version: "1" });
  server.registerTool("fixture.wanted", { inputSchema: { bad: z.boolean() }, outputSchema: z.object({ wantedValue: z.boolean() }) },
    async () => ({ content: [], structuredContent: { wantedValue: true } }));
  server.registerTool("fixture.unused", { outputSchema: z.object({ unusedValue: z.string() }) },
    async () => ({ content: [], structuredContent: { unusedValue: "unused" } }));
  // Bypass the server's own output validation so only the client can reject.
  server.server.setRequestHandler("tools/call", async (request) => ({
    content: [], structuredContent: { wantedValue: request.params.arguments?.bad ? "wrong type" : true }
  }));
  const client = new Client({ name: "output-client", version: "1" }, { jsonSchemaValidator: onDemandOutputValidation() });
  const [local, peer] = InMemoryTransport.createLinkedPair();
  const compile = vi.spyOn(AjvJsonSchemaValidator.prototype, "getValidator");
  try {
    await server.connect(peer); await client.connect(local);
    expect((await client.listTools()).tools.map((tool) => tool.name).sort()).toEqual(["fixture.unused", "fixture.wanted"]);
    const call = (bad: boolean) => client.callTool({ name: "fixture.wanted", arguments: { bad } });
    expect((await call(false)).structuredContent).toEqual({ wantedValue: true });
    await expect(call(true)).rejects.toThrow("Structured content does not match the tool's output schema");
    expect(compile.mock.calls.map(([schema]) => Object.keys(schema.properties ?? {}))).toEqual([["wantedValue"]]);
  } finally { compile.mockRestore(); await client.close(); await server.close(); }
});

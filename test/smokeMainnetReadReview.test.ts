import { afterEach, expect, it, vi } from "vitest";
import { findForbiddenMcpFields } from "../src/core/action/forbiddenFields.js";
import { errorToolResult } from "../src/mcp/result.js";
import { TOOL_NAMES } from "../src/mcp/toolNames.js";

const fixture = vi.hoisted(() => ({
  account: `0x${"a".repeat(64)}`,
  report: undefined as Record<string, any> | undefined,
  materialStores: [] as import("../src/core/session/transactionMaterialStore.js").LocalTransactionMaterialStore[],
  simulations: 0,
  // Per-run controls for the doubles below.
  blockedReview: false,
  failTool: undefined as string | undefined,
  rejectTool: undefined as string | undefined,
  summaryAccount: undefined as string | undefined,
  endpointFailure: false,
  afterComputation: undefined as ((reviewSessionId: string) => void) | undefined,
  close: vi.fn(async () => {})
}));
// The utility entry with the account-bound swap review enabled. The runtime
// review composition (session store, shared material store) and the temporary
// SQLite database are real. The MCP client/server, read service and the review
// computation's quote/object/balance/simulation sources are doubles; the review
// computation is the shared fixture bound to the material store the composition
// passes in. This proves entry wiring, the stored review's read-back and the
// result record, not mainnet results. No network or wallet is contacted.
vi.mock("@modelcontextprotocol/client", () => ({ Client: class {
  connect = async () => {};
  close = fixture.close;
  async callTool(call: { name: string }) {
    if (call.name === fixture.rejectTool) throw new Error(`Client request failed\nDetails for ${fixture.account}`);
    // Use the same text fallback and error shape as the real MCP handler.
    if (call.name === fixture.failTool) return errorToolResult({
      kind: "internal_error", details: { message: `fixture failure for ${fixture.account}` }
    });
    const account = call.name === TOOL_NAMES.readSummarizeSuiActivityScan ? fixture.summaryAccount ?? fixture.account : fixture.account;
    return { content: [{ type: "text", text: JSON.stringify({ ok: true, data: {
      status: "ok", account, accountSource: "explicit_filter", relationship: "affected",
      source: { transport: "graphql", method: "Query.transactions" }, persistence: { stored: false },
      transactions: [], requestedAccountTransactionFacts: [], hasMore: false, windowComplete: true, orderingVerified: true,
      requestedAccount: { account, balanceChangeCompleteness: "complete", coinFlows: [], sentCount: 0, affectedOnlyCount: 0 },
      analysis: { overview: { transactionCount: 0 }, limitations: [], coinFlows: [] } } }) }] };
  }
} }));
vi.mock("../src/mcp/server.js", () => ({ createMcpServer: () => ({ connect: async () => {}, close: async () => {} }) }));
vi.mock("../src/core/read/readService.js", () => ({ createSuiReadService: () => ({}) }));
vi.mock("../src/runtime/reviewDependencies.js", async () => {
  const { toBase58 } = await import("@mysten/sui/utils");
  const { createFixtureReviewComputation } = await import("./fixtures/reviewComputation.js");
  const { BUILD_CHAIN, validityExpiration } = await import("./fixtures/deepbookBuildClient.js");
  const { deepbookDisplayQuote } = await import("./fixtures/deepbookQuote.js");
  const { withGrpcSimulation, createSuccessfulReviewTimeSimulationClient } = await import("./fixtures/reviewTimeSimulation.js");
  type Params = Parameters<typeof import("../src/runtime/reviewDependencies.js")["createRuntimeReviewDependencies"]>[0];
  return { createRuntimeReviewDependencies: (params: Params) => {
    fixture.materialStores.push(params.materialStore);
    const simulation = withGrpcSimulation({ core: { simulateTransaction: (input: Parameters<ReturnType<typeof createSuccessfulReviewTimeSimulationClient>["core"]["simulateTransaction"]>[0]) => {
      fixture.simulations += 1;
      return createSuccessfulReviewTimeSimulationClient(fixture.account).core.simulateTransaction(input);
    } } });
    // A transaction bound to another chain is a blocked review, not a check failure.
    const chain = fixture.blockedReview ? toBase58(new Uint8Array(32).fill(1)) : BUILD_CHAIN;
    return createFixtureReviewComputation({ materialStore: params.materialStore, chainIdentifier: params.chainIdentifier,
      sourceAccount: () => fixture.account, simulation, addressBalance: true,
      quoteSource: { quoteDeepbookDisplayAmount: async () => deepbookDisplayQuote({ fetchedAt: new Date().toISOString() }) },
      nodeExpiration: validityExpiration({ chain, allowedProposers: { epoch: 1n, proposers: [0, 3] } }) }).computation;
  } };
});
// Passes through to the real review computation; a run may act after it returns.
vi.mock("../src/core/review/reviewComputation.js", async (original) => {
  const actual = await original<typeof import("../src/core/review/reviewComputation.js")>();
  return { ...actual, computeReviewStateWithPrivateArtifacts: async (...args: Parameters<typeof actual.computeReviewStateWithPrivateArtifacts>) => {
    const computed = await actual.computeReviewStateWithPrivateArtifacts(...args);
    fixture.afterComputation?.(args[0].reviewSessionId);
    return computed;
  } };
});
vi.mock("../src/runtime/suiEndpoint.js", async (original) => {
  const actual = await original<typeof import("../src/runtime/suiEndpoint.js")>();
  return { ...actual, verifyMainnetGrpcEndpoint: async () => {
    if (fixture.endpointFailure) throw new actual.SuiEndpointError("endpoint_unreachable", `Endpoint failure for ${fixture.account}`);
    return { client: {}, chainIdentifier: actual.SUI_MAINNET_CHAIN_IDENTIFIER };
  } };
});
vi.mock("node:fs", async (original) => {
  const actual = await original<typeof import("node:fs")>();
  return { ...actual,
    mkdirSync: (path: Parameters<typeof actual.mkdirSync>[0], options: any) => String(path).includes(".WORK/smoke-results") ? undefined : actual.mkdirSync(path, options),
    writeFileSync: (path: Parameters<typeof actual.writeFileSync>[0], data: any, options: any) => {
      if (String(path).includes(".WORK/smoke-results")) { fixture.report = JSON.parse(String(data)); return; }
      actual.writeFileSync(path, data, options);
    }
  };
});
afterEach(() => {
  vi.unstubAllEnvs(); vi.restoreAllMocks();
  Object.assign(fixture, { blockedReview: false, failTool: undefined, rejectTool: undefined, summaryAccount: undefined,
    endpointFailure: false, afterComputation: undefined });
});

const swapEnv = { SUI_MCP_SMOKE_SWAP_PROTOCOL: "deep", SUI_MCP_SMOKE_SWAP_FROM_SYMBOL: "SUI", SUI_MCP_SMOKE_SWAP_TO_SYMBOL: "USDC",
  SUI_MCP_SMOKE_SWAP_AMOUNT_DISPLAY: "1" };
const baseTools = [TOOL_NAMES.readSummarizeWalletAssets, TOOL_NAMES.readInspectDeepbookOrderbook, TOOL_NAMES.readQuoteDeepbookAction,
  TOOL_NAMES.readScanSuiAccountActivity];

// One isolated execution of the entry module: fresh module state, environment and records.
async function runSmoke(env: Record<string, string | undefined>) {
  vi.restoreAllMocks(); vi.unstubAllEnvs();
  Object.assign(fixture, { report: undefined, materialStores: [], simulations: 0 });
  fixture.close.mockClear();
  for (const key of Object.keys(process.env).filter((key) => key.startsWith("SUI_MCP_SMOKE_"))) vi.stubEnv(key, undefined);
  vi.stubEnv("SUI_MCP_NETWORK", "mainnet");
  vi.stubEnv("SUI_MCP_SMOKE_ADDRESS", fixture.account);
  vi.stubEnv("SUI_MCP_SMOKE_DEEPBOOK_POOL_KEY", "DEEP_SUI");
  vi.stubEnv("SUI_MCP_SMOKE_QUOTE_AMOUNT", "1000000000");
  for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
  const exit = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
  const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  const printed = () => stdout.mock.calls.map(([chunk]) => String(chunk)).find((chunk) => chunk.includes("accountBoundSwapReview"));
  vi.resetModules();
  await import("../src/runtime/smokeMainnetRead.js");
  await vi.waitFor(() => { if (!exit.mock.calls.length && !printed()) throw new Error("The smoke run has not finished"); }, { timeout: 10000 });
  const errors = stderr.mock.calls.map(([chunk]) => String(chunk)).join("");
  expect(fixture.report, errors).toBeDefined();
  expect(fixture.close).toHaveBeenCalledOnce();
  const output = stdout.mock.calls.map(([chunk]) => String(chunk)).join("");
  for (const address of [fixture.account, fixture.summaryAccount]) {
    if (address === undefined) continue;
    expect(JSON.stringify(fixture.report)).not.toContain(address);
    expect(output).not.toContain(address);
    expect(errors).not.toContain(address);
  }
  return { report: fixture.report!, exit, printed, errors };
}

it("stores and re-reads a ready Validity swap review through the entry point's shared composition", async () => {
  const { report, exit, printed, errors } = await runSmoke(swapEnv);
  expect(exit, errors).not.toHaveBeenCalled();
  expect(report.ok, JSON.stringify(report)).toBe(true);
  expect(report).not.toHaveProperty("errorCategory");
  // One material store, created by the composition and shared with the session store.
  expect(fixture.materialStores).toHaveLength(1);
  expect(fixture.simulations).toBeGreaterThan(0);
  expect(report.accountBoundSwapReview).toMatchObject({ status: "completed", reviewReady: true, reviewStatus: "ready_for_wallet_review",
    persistedReview: "read_back_unchanged", reviewDataEmitted: true, failedCheckIds: [], readBackAt: expect.any(String),
    funding: { gasMode: "address_balance", expirationKind: "validity", allowedProposers: "present" } });
  expect(report.tools).toEqual(["account_bound_swap_review", ...baseTools, TOOL_NAMES.readSummarizeSuiActivityScan]);
  expect(report.env).toMatchObject({ SUI_MCP_SMOKE_SWAP_PROTOCOL: true, SUI_MCP_SMOKE_SWAP_MAX_SLIPPAGE_BPS: false });
  expect(findForbiddenMcpFields(report.accountBoundSwapReview)).toEqual([]);
  const stdout = JSON.parse(printed()!);
  expect(stdout.accountBoundSwapReview).toEqual({ status: "completed", reviewReady: true });
  expect(stdout).toMatchObject({ ok: true, tools: report.tools, attemptedTools: report.attemptedTools, activitySmoke: report.activitySmoke });
});

it.each([
  ["ready", false, { status: "completed", reviewReady: true, reviewStatus: "ready_for_wallet_review", persistedReview: "read_back_unchanged" }],
  ["blocked", true, { status: "completed", reviewReady: false, reviewStatus: "blocked", blockedReason: "network_mismatch",
    reviewDataEmitted: false, persistedReview: "read_back_unchanged" }]
] as const)("keeps a %s review result when a later activity read fails", async (_name, blockedReview, expectedReview) => {
  fixture.blockedReview = blockedReview;
  fixture.failTool = TOOL_NAMES.readSummarizeSuiActivityScan;
  const { report, exit, printed, errors } = await runSmoke(swapEnv);
  expect(exit).toHaveBeenCalledWith(1);
  expect(printed()).toBeUndefined();
  expect(report).toMatchObject({ ok: false, errorCategory: "tool_failure", chainIdentifier: expect.any(String) });
  expect(report.accountBoundSwapReview).toMatchObject({ ...expectedReview, readBackAt: expect.any(String) });
  expect(findForbiddenMcpFields(report.accountBoundSwapReview)).toEqual([]);
  // Steps verified before the failure stay credited with their summaries; the failed one does not.
  expect(report.attemptedTools).toEqual([...baseTools, TOOL_NAMES.readSummarizeSuiActivityScan]);
  expect(report.tools).toEqual(["account_bound_swap_review", ...baseTools]);
  expect(report.activitySmoke.scan).toMatchObject({ accountSource: "explicit_filter", status: "empty_page" });
  expect(report.activitySmoke).not.toHaveProperty("summary");
  expect(errors).toContain(`${TOOL_NAMES.readSummarizeSuiActivityScan} did not return ok status (internal_error)`);
});

it("rejects a summary for a different account while retaining the verified scan and review", async () => {
  fixture.summaryAccount = `0x${"b".repeat(64)}`;
  const { report, exit, errors } = await runSmoke(swapEnv);
  expect(exit).toHaveBeenCalledWith(1);
  expect(report).toMatchObject({ ok: false, errorCategory: "tool_failure",
    accountBoundSwapReview: { status: "completed", reviewReady: true },
    activitySmoke: { scan: { status: "empty_page" } } });
  expect(report.activitySmoke).not.toHaveProperty("summary");
  expect(report.tools).toEqual(["account_bound_swap_review", ...baseTools]);
  expect(errors).toContain("does not match the requested account");
});

it("keeps the review and stops at a rejected tool call without echoing client details", async () => {
  fixture.rejectTool = TOOL_NAMES.readInspectDeepbookOrderbook;
  const { report, exit, errors } = await runSmoke(swapEnv);
  expect(exit).toHaveBeenCalledWith(1);
  expect(report).toMatchObject({ ok: false, errorCategory: "runtime_error",
    accountBoundSwapReview: { status: "completed", reviewReady: true } });
  expect(report.attemptedTools).toEqual([TOOL_NAMES.readSummarizeWalletAssets, TOOL_NAMES.readInspectDeepbookOrderbook]);
  expect(report.tools).toEqual(["account_bound_swap_review", TOOL_NAMES.readSummarizeWalletAssets]);
  expect(errors).toContain(TOOL_NAMES.readInspectDeepbookOrderbook);
});

it("records the failed verification stage and does not credit the review when stored material is lost", async () => {
  fixture.afterComputation = (reviewSessionId) => fixture.materialStores[0]!.deleteReviewSessionTransactionMaterials(reviewSessionId);
  const { report, exit, printed } = await runSmoke(swapEnv);
  expect(exit).toHaveBeenCalledWith(1);
  expect(printed()).toBeUndefined();
  expect(report).toMatchObject({ ok: false, errorCategory: "review_verification_failed" });
  expect(report.accountBoundSwapReview).toEqual({ status: "failed", errorCategory: "review_verification_failed",
    verificationStage: "store", materialDeadlineReached: false });
  expect(report.tools).toEqual([]);
  expect(report.attemptedTools).toEqual([]);
});

it("distinguishes a review input error from a failure before the review was reached", async () => {
  const partial = await runSmoke({ ...swapEnv, SUI_MCP_SMOKE_SWAP_TO_SYMBOL: undefined });
  expect(partial.exit).toHaveBeenCalledWith(1);
  expect(partial.report).toMatchObject({ ok: false, errorCategory: "config_error" });
  expect(partial.report.accountBoundSwapReview).toEqual({ status: "failed", errorCategory: "config_error" });
  expect(partial.report.tools).toEqual([]);

  fixture.endpointFailure = true;
  const early = await runSmoke(swapEnv);
  expect(early.exit).toHaveBeenCalledWith(1);
  expect(early.errors).toContain("endpoint_unreachable");
  expect(early.report).toMatchObject({ ok: false, errorCategory: "endpoint_unreachable" });
  expect(early.report).not.toHaveProperty("chainIdentifier");
  // Not reached is not `not_run`: the optional review inputs were present.
  expect(early.report.accountBoundSwapReview).toEqual({ status: "not_reached" });
  expect(early.report.attemptedTools).toEqual([]);
  expect(fixture.materialStores).toEqual([]);
});

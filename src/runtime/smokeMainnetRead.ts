import { createRuntimeReviewComposition } from "./reviewComposition.js";
import {
  computeSmokeReview,
  smokeReviewFailure,
  SmokeReviewConfigError,
  SmokeReviewVerificationError,
  type SmokeReviewFailure,
  type SmokeReviewResult
} from "./smokeReview.js";
import { safeErrorDiagnostic } from "../core/errorDiagnostic.js";
import { parseSuiAddress } from "../core/suiAddress.js";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { randomInt } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { validateSupportedAdapterLifecycle } from "../adapters/adapterLifecycleValidators.js";
import { SqliteActivityStore } from "../core/activity/sqliteActivityStore.js";
import { TransactionActivityService } from "../core/activity/transactionActivityService.js";
import { createSuiReadService } from "../core/read/readService.js";
import { ChainCandleSource } from "../core/read/chainCandleSource.js";
import { createMcpServer } from "../mcp/server.js";
import { TOOL_NAMES } from "../mcp/toolNames.js";
import { DEFAULT_SUI_GRAPHQL_URL, DEFAULT_SUI_GRPC_URL, composeRuntimeConfig, loadBootConfig } from "./config.js";
import { RuntimeLocalSettingsService } from "./localSettingsService.js";
import { createStderrLogger } from "./logger.js";
import {
  SmokeResponseShapeError,
  type ActivitySmokeRecord,
  assertSmokeOkStatus,
  summarizeActivitySmokePayload
} from "./smokeMainnetReadAssertions.js";
import { SuiEndpointError, verifyMainnetGraphqlEndpoint, verifyMainnetGrpcEndpoint } from "./suiEndpoint.js";
import { GraphqlSuiTransactionActivitySource } from "./suiTransactionGraphqlSource.js";

const smokeFunctionTarget = process.env.SUI_MCP_SMOKE_FUNCTION_TARGET;
const functionActivityTools = [TOOL_NAMES.readScanSuiFunctionActivity, TOOL_NAMES.readSummarizeSuiFunctionActivityScan];
type ActivitySmoke = Partial<Record<"scan" | "summary", ActivitySmokeRecord>>;
type FunctionActivitySmoke = ActivitySmoke & {
  status?: "not_run";
  tools?: string[] | undefined;
  notRunReason?: "missing_env" | undefined;
};
// The review step was not reached because the run stopped earlier. This is not
// the same as `not_run`, which means the optional review inputs were absent.
type SmokeReviewReport = SmokeReviewResult | SmokeReviewFailure | { status: "not_reached" };

/** Facts verified during this one smoke run. Each step records its summary here
 * as soon as it is verified, so a later failure cannot discard it. Success and
 * failure records are both composed from this object by `composeSmokeResult`. */
const run: {
  startedAt: Date;
  plannedTools: string[];
  attemptedTools: string[];
  completedTools: string[];
  chainIdentifier?: string;
  accountBoundSwapReview?: SmokeReviewResult | SmokeReviewFailure;
  activitySmoke: ActivitySmoke;
  functionActivitySmoke: FunctionActivitySmoke;
} = {
  startedAt: new Date(),
  plannedTools: [
    TOOL_NAMES.readSummarizeWalletAssets,
    TOOL_NAMES.readInspectDeepbookOrderbook,
    TOOL_NAMES.readQuoteDeepbookAction,
    TOOL_NAMES.readScanSuiAccountActivity,
    TOOL_NAMES.readSummarizeSuiActivityScan,
    ...(smokeFunctionTarget ? functionActivityTools : [])
  ],
  attemptedTools: [],
  completedTools: [],
  activitySmoke: {},
  functionActivitySmoke: smokeFunctionTarget
    ? { tools: [...functionActivityTools] }
    : { status: "not_run", tools: [...functionActivityTools], notRunReason: "missing_env" }
};
const ACTIVITY_SMOKE_LIMIT = 5;
type SmokeErrorCategory = "missing_env" | "config_error" | "tool_failure" | "runtime_error";

class SmokeMainnetError extends Error {
  constructor(readonly category: SmokeErrorCategory, message: string) {
    super(message);
  }
}

async function main(): Promise<void> {
  const logger = createStderrLogger("smoke-mainnet");
  const bootConfig = loadSmokeBootConfig();
  const smokeAddress = parseSuiAddress(requiredEnv("SUI_MCP_SMOKE_ADDRESS")) ?? fail("config_error", "SUI_MCP_SMOKE_ADDRESS must be a Sui address.");
  const poolKey = requiredEnv("SUI_MCP_SMOKE_DEEPBOOK_POOL_KEY");
  const quoteAmount = requiredEnv("SUI_MCP_SMOKE_QUOTE_AMOUNT");
  const inspectDigest = process.env.SUI_MCP_SMOKE_INSPECT_DIGEST;
  const inspectRandomLatest = truthyEnv("SUI_MCP_SMOKE_INSPECT_RANDOM_LATEST");

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "sui-mcp-smoke", version: "0.0.0" });
  let smokeDbDir: string | undefined;
  let activityStore: SqliteActivityStore | undefined;
  let server: ReturnType<typeof createMcpServer> | undefined;

  try {
    smokeDbDir = mkdtempSync(join(tmpdir(), "sui-mcp-smoke-db-"));
    activityStore = new SqliteActivityStore({
      databasePath: join(smokeDbDir, "sui-mcp.sqlite"),
      validateAdapterLifecycle: validateSupportedAdapterLifecycle
    });
    const preferencesRepository = activityStore.createPreferencesRepository();
    await preferencesRepository.ensureDefaultLocalSettings({
      suiGrpcUrl: DEFAULT_SUI_GRPC_URL,
      suiGraphqlUrl: DEFAULT_SUI_GRAPHQL_URL
    });
    const storedSuiGrpcUrl = await preferencesRepository.getSuiGrpcUrl();
    const storedSuiGraphqlUrl = await preferencesRepository.getSuiGraphqlUrl();
    const config = composeRuntimeConfig({
      bootConfig,
      env: process.env,
      storedSuiGrpcUrl: storedSuiGrpcUrl?.value,
      storedSuiGraphqlUrl: storedSuiGraphqlUrl?.value,
      defaultSuiGrpcUrl: DEFAULT_SUI_GRPC_URL,
      defaultSuiGraphqlUrl: DEFAULT_SUI_GRAPHQL_URL
    });
    const { client: suiClient, chainIdentifier } = await verifyMainnetGrpcEndpoint({
      url: config.grpcUrl,
      expectedChainIdentifier: config.expectedChainIdentifier
    });
    run.chainIdentifier = chainIdentifier;
    const localSettings = new RuntimeLocalSettingsService({
      preferencesRepository,
      env: process.env,
      defaultSuiGrpcUrl: DEFAULT_SUI_GRPC_URL,
      defaultSuiGraphqlUrl: DEFAULT_SUI_GRAPHQL_URL,
      bootSuiGrpcUrl: config.suiGrpcUrl,
      bootSuiGraphqlUrl: config.suiGraphqlUrl
    });
    const readService = createSuiReadService({
      client: suiClient,
      network: config.network,
      chainIdentifier,
      coinMetadataCache: activityStore.createCoinMetadataCache(),
      deepbookCandleSource: new ChainCandleSource()
    });
    // The same composition as the product runtime, in this utility's own temporary database.
    const { sessions, computation: reviewDependencies } = createRuntimeReviewComposition({ store: activityStore, logger,
      client: suiClient, grpcUrl: config.grpcUrl, chainIdentifier, expectedChainIdentifier: config.expectedChainIdentifier, readService });
    // Known-account history in this utility's temporary DB for optional review computation. This does not
    // create a live wallet session or prove address ownership.
    await activityStore.upsertAccount(smokeAddress, "review_record");
    server = createMcpServer({
      sessions,
      activityStore,
      localSettings,
      readService,
      transactionActivityService: new TransactionActivityService({
        activityStore,
        source: new GraphqlSuiTransactionActivitySource({
          url: config.graphqlUrl,
          expectedChainIdentifier: config.expectedChainIdentifier
        })
      }),
      logger
    });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    const review = await computeSmokeReview({ env: process.env, account: smokeAddress, sessions, computation: reviewDependencies })
      .catch((error: unknown) => {
        run.accountBoundSwapReview = smokeReviewFailure(error, smokeErrorCategory(error));
        throw error;
      });
    run.accountBoundSwapReview = review;
    // A completed computation is recorded even when the review is blocked; review
    // readiness is reported only by accountBoundSwapReview.reviewReady.
    if (review.status === "completed") markCompleted("account_bound_swap_review");

    // Each tool is credited, and its summary kept, only after its own response is verified.
    await checkSmokeTool(client, TOOL_NAMES.readSummarizeWalletAssets, { account: smokeAddress }, assertSmokeOkStatus);
    await checkSmokeTool(client, TOOL_NAMES.readInspectDeepbookOrderbook, { poolKey, ticks: 5 }, assertSmokeOkStatus);
    await checkSmokeTool(client, TOOL_NAMES.readQuoteDeepbookAction, {
      poolKey,
      direction: "base_to_quote",
      amountRaw: quoteAmount
    }, assertSmokeOkStatus);
    const activityArgs = { account: smokeAddress, limit: ACTIVITY_SMOKE_LIMIT };
    const activityChecks = { expectedAccount: smokeAddress, expectedAccountSource: "explicit_filter", expectNoDetails: true } as const;
    await checkSmokeTool(client, TOOL_NAMES.readScanSuiAccountActivity, activityArgs, (payload, name) => {
      run.activitySmoke.scan = summarizeActivitySmokePayload(payload, name, { ...activityChecks, requireAnalysis: false });
    });
    await checkSmokeTool(client, TOOL_NAMES.readSummarizeSuiActivityScan, activityArgs, (payload, name) => {
      run.activitySmoke.summary = summarizeActivitySmokePayload(payload, name, { ...activityChecks, requireAnalysis: true });
    });

    if (smokeFunctionTarget) {
      const functionArgs = { ...activityArgs, function: smokeFunctionTarget };
      const functionChecks = { ...activityChecks, expectedRelationship: "sent", requireFunction: true } as const;
      await checkSmokeTool(client, TOOL_NAMES.readScanSuiFunctionActivity, functionArgs, (payload, name) => {
        run.functionActivitySmoke.scan = summarizeActivitySmokePayload(payload, name, { ...functionChecks, requireAnalysis: false });
      });
      await checkSmokeTool(client, TOOL_NAMES.readSummarizeSuiFunctionActivityScan, functionArgs, (payload, name) => {
        run.functionActivitySmoke.summary = summarizeActivitySmokePayload(payload, name, { ...functionChecks, requireAnalysis: true });
      });
    }

    if (inspectDigest) {
      await checkSmokeTool(client, TOOL_NAMES.readInspectSuiTransaction, {
        digest: inspectDigest,
        account: smokeAddress
      }, assertSmokeOkStatus);
    } else if (inspectRandomLatest) {
      const randomLatestDigest = await pickRandomLatestTransactionDigest({
        url: config.graphqlUrl,
        expectedChainIdentifier: config.expectedChainIdentifier
      });
      await checkSmokeTool(client, TOOL_NAMES.readInspectSuiTransaction, { digest: randomLatestDigest }, assertSmokeOkStatus);
    }
  } finally {
    await Promise.allSettled([
      ...(server ? [server.close()] : []),
      client.close(),
    ]);
    activityStore?.close();
    if (smokeDbDir) rmSync(smokeDbDir, { recursive: true, force: true });
  }
}

async function checkSmokeTool(
  client: Client,
  name: string,
  args: Record<string, unknown>,
  verify: (payload: Record<string, unknown>, name: string) => void
): Promise<void> {
  run.attemptedTools.push(name);
  verify(await callTool(client, name, args), name);
  markCompleted(name);
}

async function callTool(client: Client, name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const result = await client.callTool({ name, arguments: args }).catch(() =>
    fail("runtime_error", `Tool ${name} could not return a response`));
  const content = result.content as Array<{ type: string; text?: string }>;
  const text = content[0]?.type === "text" ? content[0].text : undefined;
  if (!text) {
    fail("tool_failure", `Tool ${name} did not return text JSON content`);
  }
  try {
    return JSON.parse(text) as Record<string, unknown>;
  } catch {
    // The parser message can quote the response text; report only the tool name.
    throw new SmokeResponseShapeError(`Tool ${name} did not return valid text JSON content`);
  }
}

function markCompleted(name: string): void {
  if (!run.completedTools.includes(name)) {
    run.completedTools.push(name);
  }
}

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    fail("missing_env", `${name} is required for npm run smoke:mainnet`);
  }
  return value;
}

function truthyEnv(name: string): boolean {
  const value = process.env[name];
  return value === "1" || value === "true" || value === "TRUE" || value === "yes" || value === "YES";
}

async function pickRandomLatestTransactionDigest(input: {
  url: string;
  expectedChainIdentifier: string;
}): Promise<string> {
  const { client } = await verifyMainnetGraphqlEndpoint({
    url: input.url,
    expectedChainIdentifier: input.expectedChainIdentifier
  });
  const result = await client.query<{
    transactions?: {
      nodes?: Array<{ digest?: unknown }> | null;
    } | null;
  }>({
    query: `
      query SuiMcpSmokeLatestTransactionSample($last: Int!) {
        transactions(last: $last) {
          nodes { digest }
        }
      }
    `,
    variables: { last: 20 }
  });
  if (result.errors && result.errors.length > 0) {
    fail("tool_failure", "Latest transaction sample query failed");
  }
  const digests = result.data?.transactions?.nodes
    ?.flatMap((node) => typeof node.digest === "string" && node.digest.length > 0 ? [node.digest] : []) ?? [];
  if (digests.length === 0) {
    fail("tool_failure", "Latest transaction sample query returned no transaction digests");
  }
  return digests[randomInt(digests.length)] ?? fail("tool_failure", "Latest transaction sample selection failed");
}

function loadSmokeBootConfig(): ReturnType<typeof loadBootConfig> {
  try {
    return loadBootConfig();
  } catch {
    throw new SmokeMainnetError("config_error", "Invalid boot configuration.");
  }
}

function fail(category: SmokeErrorCategory, message: string): never {
  throw new SmokeMainnetError(category, message);
}

function smokeEnvPresence(): Record<string, boolean> {
  return {
    SUI_MCP_GRPC_URL: process.env.SUI_MCP_GRPC_URL !== undefined,
    SUI_MCP_GRAPHQL_URL: process.env.SUI_MCP_GRAPHQL_URL !== undefined,
    SUI_MCP_SMOKE_ADDRESS: process.env.SUI_MCP_SMOKE_ADDRESS !== undefined,
    SUI_MCP_SMOKE_DEEPBOOK_POOL_KEY: process.env.SUI_MCP_SMOKE_DEEPBOOK_POOL_KEY !== undefined,
    SUI_MCP_SMOKE_QUOTE_AMOUNT: process.env.SUI_MCP_SMOKE_QUOTE_AMOUNT !== undefined,
    SUI_MCP_SMOKE_INSPECT_DIGEST: process.env.SUI_MCP_SMOKE_INSPECT_DIGEST !== undefined,
    SUI_MCP_SMOKE_INSPECT_RANDOM_LATEST: process.env.SUI_MCP_SMOKE_INSPECT_RANDOM_LATEST !== undefined,
    SUI_MCP_SMOKE_FUNCTION_TARGET: process.env.SUI_MCP_SMOKE_FUNCTION_TARGET !== undefined,
    SUI_MCP_SMOKE_SWAP_PROTOCOL: process.env.SUI_MCP_SMOKE_SWAP_PROTOCOL !== undefined,
    SUI_MCP_SMOKE_SWAP_FROM_SYMBOL: process.env.SUI_MCP_SMOKE_SWAP_FROM_SYMBOL !== undefined,
    SUI_MCP_SMOKE_SWAP_TO_SYMBOL: process.env.SUI_MCP_SMOKE_SWAP_TO_SYMBOL !== undefined,
    SUI_MCP_SMOKE_SWAP_AMOUNT_DISPLAY: process.env.SUI_MCP_SMOKE_SWAP_AMOUNT_DISPLAY !== undefined,
    SUI_MCP_SMOKE_SWAP_MAX_SLIPPAGE_BPS: process.env.SUI_MCP_SMOKE_SWAP_MAX_SLIPPAGE_BPS !== undefined
  };
}

function tryWriteSmokeResult(record: Record<string, unknown>): void {
  try {
    writeSmokeResult(record);
  } catch (error) {
    process.stderr.write(
      `smoke:mainnet result recording failed: ${JSON.stringify(safeErrorDiagnostic(error))}\n`
    );
  }
}

function writeSmokeResult(record: Record<string, unknown>): void {
  const directory = join(process.cwd(), ".WORK", "smoke-results");
  mkdirSync(directory, { recursive: true });
  writeFileSync(
    join(directory, `${record.completedAt ?? new Date().toISOString()}.json`.replace(/:/g, "-")),
    `${JSON.stringify(record, null, 2)}\n`
  );
}

function smokeErrorCategory(error: unknown): string {
  if (error instanceof SuiEndpointError) {
    return error.kind;
  }
  if (error instanceof SmokeResponseShapeError) {
    return "tool_failure";
  }
  if (error instanceof SmokeReviewConfigError) return "config_error";
  if (error instanceof SmokeReviewVerificationError) return "review_verification_failed";
  if (error instanceof SmokeMainnetError) {
    return error.category;
  }
  return "runtime_error";
}

/** The one result record for both outcomes. `ok` and `errorCategory` describe
 * the whole run; `accountBoundSwapReview` describes only the review step. Only
 * verified summaries and allowlisted fields are included: no raw tool payloads,
 * transaction bytes, signatures, error objects or wallet permissions. */
function composeSmokeResult(outcome: { ok: true } | { ok: false; errorCategory: string }) {
  const accountBoundSwapReview: SmokeReviewReport = run.accountBoundSwapReview ?? { status: "not_reached" };
  return {
    ok: outcome.ok,
    startedAt: run.startedAt.toISOString(),
    completedAt: new Date().toISOString(),
    ...(run.chainIdentifier === undefined ? {} : { chainIdentifier: run.chainIdentifier }),
    env: smokeEnvPresence(),
    plannedTools: [...run.plannedTools],
    attemptedTools: [...run.attemptedTools],
    tools: [...run.completedTools],
    accountBoundSwapReview,
    activitySmoke: run.activitySmoke,
    functionActivitySmoke: run.functionActivitySmoke,
    ...(outcome.ok ? {} : { errorCategory: outcome.errorCategory })
  };
}

main().then(() => {
  const result = composeSmokeResult({ ok: true });
  tryWriteSmokeResult(result);
  const review = result.accountBoundSwapReview;
  process.stdout.write(`${JSON.stringify({
    ok: result.ok,
    plannedTools: result.plannedTools,
    attemptedTools: result.attemptedTools,
    tools: result.tools,
    accountBoundSwapReview: { status: review.status, reviewReady: "reviewReady" in review ? review.reviewReady : false },
    activitySmoke: result.activitySmoke,
    functionActivitySmoke: result.functionActivitySmoke
  }, null, 2)}\n`);
}, (error: unknown) => {
  const errorCategory = smokeErrorCategory(error);
  tryWriteSmokeResult(composeSmokeResult({ ok: false, errorCategory }));
  // Only the smoke checks construct these messages from fixed labels and safe codes.
  const diagnostic = error instanceof SmokeMainnetError || error instanceof SmokeResponseShapeError ||
    error instanceof SmokeReviewConfigError || error instanceof SmokeReviewVerificationError
    ? error.message : JSON.stringify(safeErrorDiagnostic(error));
  process.stderr.write(`smoke:mainnet failed: ${errorCategory} ${diagnostic}\n`);
  process.exit(1);
});

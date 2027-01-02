import { activityEndpoint, activityIndexGenesis } from "./fixtures/sqliteActivity.js";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createReviewRequestHandler } from "../src/review-server/server.js";
import type { PredictSource } from "../src/core/read/deepbookPredict.js";
import { predictFixture } from "./fixtures/predict.js";
import { z } from "zod";
import { LocalSessionStore } from "../src/core/session/sessionStore.js";
import { seedReadAddressCleared, seedCurrentReadAccount } from "./fixtures/readAccount.js";
import { suiGrants } from "./fixtures/walletGrants.js";
import type { ActivityStore } from "../src/core/activity/activityStore.js";
import type { WalletWorkflow } from "../src/core/session/walletWorkflow.js";
import { walletWorkflowFixture } from "./fixtures/walletWorkflow.js";
import { EXTENSION_ID, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import { ADAPTER_PROMPT_SURFACES } from "../src/adapters/adapterPromptSurfaces.js";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/client";
import { mainnetCoins, type Coin } from "@mysten/deepbook-v3";
import { describe, expect, it, vi } from "vitest";
import { validateSupportedAdapterLifecycle } from "../src/adapters/adapterLifecycleValidators.js";
import {
  SuiReadService,
  type DeepBookCoinRegistry,
  type DeepBookReadClient,
} from "../src/core/read/readService.js";
import {
  DEEPBOOK_CANDLE_CANONICAL_USDC_COIN_TYPE,
  DEEPBOOK_CANDLE_SOURCE_STATEMENT,
  type DeepbookCandleQuery,
  type DeepbookTradeCandle,
  type DeepbookCandleSourceEvidence,
  type DeepbookCandlePool,
  type DeepbookCandleSourceClient
} from "../src/core/read/deepbookCandleSource.js";
import {
  DEEPBOOK_ANSWER_USE,
  DEEPBOOK_CANDLE_RESPONSE_TEXT,
  DEEPBOOK_CANDLE_SOURCE_BASE,
  DEEPBOOK_PINNED_SDK_METADATA_SOURCE,
  DEEPBOOK_SOURCE_OWNER_RUNTIME_WORDING
} from "../src/core/read/deepbookSourceOwners.js";
import { DEEPBOOK_SCALAR_UNIT_SOURCE } from "../src/core/read/coinMetadata.js";
import { TransactionActivityService, type SuiTransactionActivitySource } from "../src/core/activity/transactionActivityService.js";
import { PUBLIC_EXECUTION_ERROR_MESSAGE } from "../src/core/activity/transactionActivityDetails.js";
import { PreferencesStoreError, type LocalSettingsService } from "../src/core/preferences/preferencesStore.js";
import { SuiEndpointError } from "../src/core/suiEndpoint.js";
import { InMemorySessionStore } from "../src/core/session/sessionStore.js";
import { MCP_RESOURCES } from "../src/mcp/resources.js";
import { createMcpServer, TOOL_HANDLER_FAILURE_MESSAGE, type McpServerDeps } from "../src/mcp/server.js";
import { okToolResult } from "../src/mcp/result.js";
import { confirmSettingsRecords, settingsWorkflowFixture } from "./fixtures/settingsWorkflow.js";
import type { SettingsView } from "../src/core/session/settingsOperation.js";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { CARD_METADATA_KEY, CARD_RESOURCE_URIS, CARD_TOOLS, cardSnapshotSchema } from "../src/mcp-ui/contracts.js";
import {
  toolAvailability,
  EVIDENCE_POLICY,
  PACKAGE_NAME,
  SERVER_INSTRUCTIONS,
  SERVER_VERSION
} from "../src/mcp/serverInfo.js";
import { TOOL_NAMES } from "../src/mcp/toolNames.js";
import { unnegatedClaims } from "./helpers/documentClaims.js";
import { onDemandOutputValidation } from "./helpers/outputValidation.js";
import { TestSqliteActivityStore } from "./fixtures/sqliteActivity.js";
import { coinInfoService, MemoryCoinMetadataCache } from "./fixtures/memoryCoinMetadataCache.js";
import {
  InMemoryLocalSettingsService,
  InMemoryPreferencesRepository
} from "./fixtures/inMemoryLocalSettings.js";
import type { ActionPlan, ReviewState } from "../src/core/action/types.js";
import { DEFAULT_SUI_GRAPHQL_URL, DEFAULT_SUI_GRPC_URL } from "../src/runtime/config.js";

const walletAccount = `0x${"a".repeat(64)}`;
const replacementWalletAccount = `0x${"b".repeat(64)}`;
const deepbookManagerAddress = `0x${"c".repeat(64)}`;
const durableFixtureSessionTtlMs = 100 * 365 * 24 * 60 * 60 * 1000;
const cetusPackage =
  "0x25ebb9a7c50eb17b3fa9c5a30fb8b5ad8f97caaf4928943acbcff7153dfee5e3";
const testLogger = { error() {} };
const transactionDetails = {
  transactionKind: "ProgrammableTransaction",
  moveCalls: [
    {
      commandIndex: 0,
      package: cetusPackage,
      module: "pool",
      function: "swap",
      target: `${cetusPackage}::pool::swap`
    }
  ],
  balanceChanges: [
    {
      index: 0,
      owner: walletAccount,
      coinType: "0x2::sui::SUI",
      amountRaw: "-1000",
      direction: "decrease" as const
    }
  ],
  objectChanges: [],
  events: [],
  gas: {
    netGasCostRaw: "115"
  },
  truncation: {
    moveCalls: false,
    balanceChanges: false,
    objectChanges: false,
    events: false
  }
};

function deepbookCoinsWithInvalidSuiScalar(): DeepBookCoinRegistry {
  const coins = mainnetCoins as DeepBookCoinRegistry;
  const sui = coins.SUI;
  if (!sui) {
    throw new Error("SUI token fixture is missing from pinned DeepBook mainnetCoins");
  }
  return {
    ...coins,
    SUI: { ...(sui as Coin), scalar: 12 }
  };
}

const reviewPlan: ActionPlan = {
  id: "plan_review_activity",
  actionKind: "swap",
  adapterId: "deepbook-swap",
  protocol: "DeepBookV3",
  title: "Review swap",
  summary: "Review a swap",
  assetFlowPreview: {
    outgoing: [{ symbol: "SUI", amount: "1", amountKind: "display_intent" }],
    expectedIncoming: [{ symbol: "USDC", amount: "unknown", amountKind: "display_intent", approx: true }]
  },
  adapterData: {
    requestedIntent: {
      from: "SUI",
      to: "USDC",
      amount: "1"
    }
  },
  createdAt: "2026-05-11T00:00:00.000Z"
};

async function connectTestClient(
  options: {
    predictUrl?: string;
    simulation?: Pick<McpServerDeps, "predictHistory" | "marketReadLifetime" | "simulationViews">;
    activityStore?: ActivityStore;
    workflow?: WalletWorkflow;
    localSettings?: LocalSettingsService;
    readService?: SuiReadService;
    transactionActivitySource?: SuiTransactionActivitySource;
    sessionTtlMs?: number;
    sessions?: McpServerDeps["sessions"];
    cards?: McpServerDeps["cards"];
    // Scan ids must not repeat ids already present in a restored store.
    scanIdPrefix?: string;
  } = {}
) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const activityStore = options.activityStore ?? new TestSqliteActivityStore();
  const localSettings = options.localSettings ?? (await createDefaultLocalSettings());
  const sessionOptions = { activityStore, logger: testLogger, validateAdapterLifecycle: validateSupportedAdapterLifecycle,
    ...(options.sessionTtlMs === undefined ? {} : { ttlMs: options.sessionTtlMs }) };
  const sessions = options.sessions ?? (activityStore instanceof TestSqliteActivityStore
    ? new LocalSessionStore({ ...sessionOptions, sessions: activityStore.createSessionRecordStore(),
      artifacts: activityStore.createPrivateReviewArtifactStore(), transactionMaterialStore: activityStore.createTransactionMaterialStore() })
    : new InMemorySessionStore(sessionOptions));
  let scanCounter = 0;
  const server = createMcpServer({
    ...options.simulation,
    ...(options.predictUrl ? { predictUrl: options.predictUrl } : {}),
    promptSurfaces: ADAPTER_PROMPT_SURFACES,
    sessions,
    activityStore,
    ...(options.workflow ? { workflow: options.workflow } : {}),
    localSettings,
    ...(options.cards ? { cards: options.cards } : {}),
    logger: testLogger,
    readService: options.readService ?? createTestReadService(),
    transactionActivityService: new TransactionActivityService({
      activityStore,
      source: options.transactionActivitySource ?? createTestTransactionActivitySource(),
      now: () => new Date("2026-05-11T00:00:00.000Z"),
      scanId: () => `${options.scanIdPrefix ?? "scan_test"}_${++scanCounter}`
    })
  });
  const client = new Client({ name: "test-client", version: "0.0.0" }, { jsonSchemaValidator: onDemandOutputValidation(),
    capabilities: { extensions: { [EXTENSION_ID]: { mimeTypes: [RESOURCE_MIME_TYPE] } } } });

  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  return { client, server, sessions, activityStore };
}

async function createDefaultLocalSettings(options: ConstructorParameters<typeof InMemoryLocalSettingsService>[1] = {}) {
  const repository = new InMemoryPreferencesRepository();
  await repository.ensureDefaultLocalSettings({
    suiGrpcUrl: DEFAULT_SUI_GRPC_URL,
    suiGraphqlUrl: DEFAULT_SUI_GRAPHQL_URL
  });
  return new InMemoryLocalSettingsService(repository, options);
}

function createTestTransactionActivitySource(): SuiTransactionActivitySource {
  return {
    async verifyMainnet() {
      return {
        transport: "graphql",
        ...activityEndpoint,
        chainIdentifier: "4btiuiMPvEENsttpZC7CZ53DruC3MAgfznDbASZ7DR6S"
      };
    },
    async getTransaction(digest) {
      return {
        digest,
        sender: walletAccount,
        checkpoint: "123",
        timestamp: "2026-05-10T00:00:00.000Z",
        status: "success",
        details: transactionDetails
      };
    },
    async scanAccount() {
      return {
        transactions: [
          {
            digest: "5".repeat(44),
            sender: walletAccount,
            checkpoint: "123",
            timestamp: "2026-05-10T00:00:00.000Z",
            status: "success",
            details: transactionDetails
          }
        ],
        hasMore: false
      };
    },
    async scanFunction() {
      return {
        transactions: [
          {
            digest: "5".repeat(44),
            sender: walletAccount,
            checkpoint: "123",
            timestamp: "2026-05-10T00:00:00.000Z",
            status: "success",
            details: transactionDetails
          }
        ],
        hasMore: false
      };
    }
  };
}

function createTestReadService(
  options: {
    predictSource?: PredictSource;
    now?: () => Date;
    deepbook?: Partial<DeepBookReadClient>;
    deepbookCoins?: DeepBookCoinRegistry;
    deepbookCandleSource?: DeepbookCandleSourceClient;
  } = {}
): SuiReadService {
  const deepbook: DeepBookReadClient = {
    async midPrice() {
      return 1;
    },
    async poolBookParams() {
      return { tickSize: 1, lotSize: 1, minSize: 1 };
    },
    async getLevel2TicksFromMid() {
      return {
        bid_prices: [1],
        bid_quantities: [2],
        ask_prices: [3],
        ask_quantities: [4]
      };
    },
    async getQuoteQuantityOutRaw() {
      return { baseOutRaw: "0", quoteOutRaw: "1000000", deepRequiredRaw: "0" };
    },
    async getBaseQuantityOutRaw() {
      return { baseOutRaw: "1000000000", quoteOutRaw: "0", deepRequiredRaw: "0" };
    },
    async getBalanceManagerIds() {
      return [deepbookManagerAddress];
    },
    async accountExists() {
      return true;
    },
    async account() {
      return {
        epoch: "42",
        open_orders: { contents: ["ignored-account-open-order-source"] },
        taker_volume: 99,
        maker_volume: 88,
        active_stake: 77,
        inactive_stake: 66,
        created_proposal: true,
        voted_proposal: "proposal",
        unclaimed_rebates: { base: 1, quote: 2, deep: 3 },
        settled_balances: { base: 4, quote: 5, deep: 6 },
        owed_balances: { base: 7, quote: 8, deep: 9 }
      };
    },
    async lockedBalance() {
      return { base: 10, quote: 11, deep: 12 };
    },
    async accountOpenOrders() {
      return ["100", "101"];
    },
    ...options.deepbook
  };

  return new SuiReadService({
    ...(options.predictSource ? { predictSource: options.predictSource } : {}),
    network: "mainnet",
    chainIdentifier: "4c78adac",
    coinMetadataCache: new MemoryCoinMetadataCache(),
    ...(options.deepbookCoins === undefined ? {} : { deepbookCoins: options.deepbookCoins }),
    deepbookCandleSource: options.deepbookCandleSource ?? createTestDeepbookCandleSource(),
    now: options.now ?? (() => new Date("2026-05-11T00:00:00.000Z")),
    deepbookFactory: () => deepbook,
    client: {
      core: {
        async listBalances() {
          return {
            balances: [],
            hasNextPage: false,
            cursor: null
          };
        }
      },
      stateService: coinInfoService(async () => ({ coinMetadata: { decimals: 9, name: "Sui", symbol: "SUI" } }))
    }
  });
}

function createTestDeepbookCandleSource(): DeepbookCandleSourceClient {
  return {
    async fetchPools() {
      return {
        source: officialSource("pool_registry"),
        pools: [officialPoolFixture()]
      };
    },
    async fetchCandles(input) {
      return {
        source: { ...officialSource("order_fills", input), poolId: officialPoolFixture().pool_id },
        candles: officialCandlesFixture().filter((c) =>
          (input.startTimeMs === undefined || Date.parse(c.end) > input.startTimeMs) &&
          (input.endTimeMs === undefined || c.timestampMs < input.endTimeMs))
      };
    }
  };
}

function officialPoolFixture(): DeepbookCandlePool {
  return {
    pool_id: "0xe05dafb5133bcffb8d59f4e12465dc0e9faeaa05e3e342a08fe135800e3e4407",
    pool_name: "SUI_USDC",
    base_asset_id: "0x0000000000000000000000000000000000000000000000000000000000000002::sui::SUI",
    base_asset_symbol: "SUI",
    base_asset_decimals: 9,
    quote_asset_id: DEEPBOOK_CANDLE_CANONICAL_USDC_COIN_TYPE,
    quote_asset_symbol: "USDC",
    quote_asset_decimals: 6
  };
}

function officialCandlesFixture(): DeepbookTradeCandle[] {
  return [
    {
      timestampMs: Date.parse("2026-06-26T16:45:00.000Z"),
      start: "2026-06-26T16:45:00.000Z",
      end: "2026-06-26T17:00:00.000Z",
      open: "0.69507",
      high: "0.69672",
      low: "0.69287",
      close: "0.69316",
      volume: "101444.802158"
    },
    {
      timestampMs: Date.parse("2026-06-26T17:15:00.000Z"),
      start: "2026-06-26T17:15:00.000Z",
      end: "2026-06-26T17:30:00.000Z",
      open: "0.69604",
      high: "0.69797",
      low: "0.69495",
      close: "0.69734",
      volume: "86921.414432"
    },
    {
      timestampMs: Date.parse("2026-06-26T19:45:00.000Z"),
      start: "2026-06-26T19:45:00.000Z",
      end: "2026-06-26T20:00:00.000Z",
      open: "0.69846",
      high: "0.7009",
      low: "0.6978",
      close: "0.7006",
      volume: "97026.231024"
    },
    {
      timestampMs: Date.parse("2026-06-26T20:00:00.000Z"),
      start: "2026-06-26T20:00:00.000Z",
      end: "2026-06-26T20:15:00.000Z",
      open: "0.7006",
      high: "0.701",
      low: "0.699",
      close: "0.6998",
      volume: "115612.509667"
    }
  ];
}

function officialSource(
  endpoint: "pool_registry" | "order_fills",
  input: Partial<DeepbookCandleQuery> = {}
): DeepbookCandleSourceEvidence {
  return {
    baseUrl: "https://deepbook-indexer.mainnet.mystenlabs.com",
    endpoint,
    url:
      endpoint === "pool_registry"
        ? "https://deepbook-indexer.mainnet.mystenlabs.com/get_pools"
        : `https://deepbook-indexer.mainnet.mystenlabs.com/ohclv/${input.poolName}?interval=${input.interval}`,
    fetchedAt: "2026-06-27T00:00:00.000Z",
    sourceStatement: DEEPBOOK_CANDLE_SOURCE_STATEMENT,
    poolName: input.poolName,
    interval: input.interval,
    startTimeMs: input.startTimeMs,
    endTimeMs: input.endTimeMs,
    limit: input.limit
  };
}

function textPayload(result: Awaited<ReturnType<Client["callTool"]>>): unknown {
  const text = (result.content as Array<{ text?: string }>)[0]?.text ?? "";
  if (!text.startsWith("{")) throw new Error(text);
  return JSON.parse(text);
}

describe("MCP discoverability", () => {
  it("waits for observed virtual rounds across gaps without spending or rolling over a choice", async () => {
    const { sample, market } = predictFixture();
    let ledger = 61001n;
    let reads = 0;
    const readService = createTestReadService({ predictSource: () => ({
      clock: async () => ({ time: ledger, checkpoint: ledger }),
      sample: async expiry => {
        reads++;
        if (ledger === 179999n) ledger = 180001n;
        return { ...sample, current: typeof sample.current === "string" ? sample.current :
          { ...market, opens: expiry - 60000n, expires: expiry } };
      }
    }) });
    const { client, server } = await connectTestClient({ readService });
    const name = "session_wait_predict_simulation";
    try {
      const start = await client.callTool({ name: "session_start_predict_simulation",
        arguments: { principalRaw: "5000000", allowanceRaw: "3000000", roundLimitRaw: "2000000" } });
      const { gameId } = (start.structuredContent as { data: { game: { gameId: string } } }).data.game;
      const wait = (args = {}) => client.callTool({ name, arguments: { gameId, ...args } });
      const afterExpiry = new Date(120000).toISOString();
      const first = await wait();
      expect(first.structuredContent).toMatchObject({ data: { gameId, waitOutcome: "status_reached",
        market: { current: { expiresAt: afterExpiry }, entry: { status: "within_window" } } } });
      expect(first.structuredContent).toEqual(textPayload(first));
      vi.useFakeTimers({ now: 61001 });
      reads = 0;
      const early = wait({ afterExpiry });
      await vi.advanceTimersByTimeAsync(45000);
      expect((await early).structuredContent).toMatchObject({ data: { waitOutcome: "timed_out", game: { gameId, round: null, winRateBps: null }, market: null } });
      expect(reads).toBe(0);

      const next = wait({ afterExpiry });
      await vi.advanceTimersByTimeAsync(Date.parse(afterExpiry) - Date.now() - 1);
      expect(reads).toBe(0);
      await vi.advanceTimersByTimeAsync(1);
      // Wall time reached the boundary but the provider still shows the old market.
      expect(reads).toBe(1);
      ledger = 122000n;
      sample.current = "absent";
      reads = 0;
      await vi.advanceTimersToNextTimerAsync();
      expect(reads).toBeGreaterThan(0);
      sample.current = market;
      ledger = 165000n;
      await vi.advanceTimersToNextTimerAsync();
      expect((await next).structuredContent).toMatchObject({ data: { waitOutcome: "status_reached",
        market: { current: { expiresAt: new Date(180000).toISOString() }, entry: { status: "closed" } } } });
      sample.current = "unavailable";
      expect((await wait()).structuredContent).toMatchObject({ data: { waitOutcome: "unavailable", game: { gameId, pendingCount: 0 } } });
      sample.current = market;
      ledger = 179999n;
      expect((await wait()).structuredContent).toMatchObject({ data: { waitOutcome: "status_reached",
        market: { current: { expiresAt: new Date(240000).toISOString() } } } });
      reads = 0;
      const sleeping = wait({ afterExpiry: new Date(240000).toISOString() });
      await vi.advanceTimersByTimeAsync(0);
      const ended = await client.callTool({ name: "session_end_predict_simulation", arguments: { gameId } });
      expect(ended.structuredContent).toMatchObject({ data: { game: { round: null, pendingCount: 0, outstandingRiskRaw: "0" } } });
      for (const reply of [await sleeping, await wait()]) {
        expect(reply.structuredContent).toMatchObject({ data: { waitOutcome: "game_ended", game: { gameId, status: "ended" }, market: null } });
      }
      expect(reads).toBe(0);
    } finally { vi.useRealTimers(); await server.close(); }
  });

  it("interrupts virtual market reads on timeout, cancellation, game end and data replacement", async () => {
    const generation = new AbortController();
    const polls: AbortSignal[] = [];
    const readService = createTestReadService({ predictSource: signal => ({
      clock: async () => ({ time: 61001n, checkpoint: 1n }),
      sample: async () => {
        polls.push(signal);
        return new Promise<never>((_, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
      }
    }) });
    const { client, server } = await connectTestClient({ readService, simulation: { marketReadLifetime: () => generation.signal } });
    try {
      const start = async () => {
        const reply = await client.callTool({ name: "session_start_predict_simulation",
          arguments: { principalRaw: "5000000", allowanceRaw: "3000000", roundLimitRaw: "2000000" } });
        return (reply.structuredContent as { data: { game: { gameId: string } } }).data.game.gameId;
      };
      const gameId = await start(), other = await start();
      const wait = (id: string, signal = new AbortController().signal) => client.callTool({
        name: "session_wait_predict_simulation", arguments: { gameId: id, timeoutMs: 1000 }
      }, { signal });
      vi.useFakeTimers();
      const timed = wait(gameId);
      await vi.advanceTimersByTimeAsync(1000);
      expect((await timed).structuredContent).toMatchObject({ data: { waitOutcome: "timed_out", game: { gameId, round: null, winRateBps: null }, market: null } });
      expect(polls[0]?.aborted).toBe(true);
      const controller = new AbortController();
      const cancelled = expect(wait(gameId, controller.signal)).rejects.toBeDefined();
      await vi.advanceTimersByTimeAsync(0);
      controller.abort();
      await cancelled;
      await vi.advanceTimersByTimeAsync(0);
      expect(polls[1]?.aborted).toBe(true);
      const ending = wait(gameId), pending = wait(other);
      await vi.advanceTimersByTimeAsync(0);
      await client.callTool({ name: "session_end_predict_simulation", arguments: { gameId } });
      expect((await ending).structuredContent).toMatchObject({ data: { waitOutcome: "game_ended" } });
      expect(polls[3]?.aborted).toBe(false);
      generation.abort();
      expect((await pending).isError).toBe(true);
      expect(polls[3]?.aborted).toBe(true);
    } finally { vi.useRealTimers(); await server.close(); }
  });

  it("settles final fills across games without a viewer or another AI request", async () => {
    const { sample, market } = predictFixture();
    const generation = new AbortController();
    const simulationViews: NonNullable<McpServerDeps["simulationViews"]> = new Map();
    const clock = async () => ({ time: BigInt(Date.now()), checkpoint: BigInt(Date.now()) });
    const readService = createTestReadService({ predictSource: () => ({ clock, sample: async () => sample }) });
    const calls: string[][] = [];
    const held = Promise.withResolvers<void>();
    let signal: AbortSignal | undefined;
    const { client, server } = await connectTestClient({ readService, simulation: {
      marketReadLifetime: () => generation.signal, simulationViews,
      predictHistory: lifetime => ({ clock, async read(expiries) {
        calls.push(expiries);
        signal = lifetime;
        if (calls.length === 1) throw Error("Node unavailable");
        if (calls.length === 3) await held.promise;
        const stamp = String(Date.now());
        return expiries.map(expiresAt => ({kind:"market" as const, expiresAt, marketId:market.id,
          tickSize:"1000", referenceRaw:String(market.reference), checkpoint:stamp,
          priceRaw:calls.length === 2 ? null : String(market.reference),
          registryRead:{start:{checkpoint:stamp,ledgerMs:stamp},endLedgerMs:stamp}}));
      } })
    } });
    vi.useFakeTimers({ now:61001 });
    try {
      const expiresAt = new Date(120000).toISOString();
      const start = async () => {
        const result = await client.callTool({name:"session_start_predict_simulation",
          arguments:{principalRaw:"12000000",allowanceRaw:"6000000",roundLimitRaw:"6000000"}});
        return (result.structuredContent as {data:{game:{gameId:string}}}).data.game.gameId;
      };
      const first = await start(), second = await start();
      const enter = async (gameId:string) => {
        const request = new AbortController();
        const reply = await client.callTool({name:"session_enter_predict_simulation",arguments:{
          gameId,expiresAt,marketId:market.id,referenceRaw:String(market.reference),side:"DOWN",budgetRaw:"5000000"
        }}, {signal:request.signal});
        expect(reply.structuredContent).toMatchObject({data:{result:"filled"}});
        request.abort();
      };
      await enter(first);
      await enter(second);
      await client.callTool({name:"session_end_predict_simulation",arguments:{gameId:first}});
      const view = (id:string) => simulationViews.get(id)?.view(id);
      await vi.advanceTimersByTimeAsync(58998);
      expect(calls).toEqual([]);
      await vi.advanceTimersByTimeAsync(9000);
      expect(calls).toEqual([[expiresAt],[expiresAt]]);
      expect(view(first)).toMatchObject({pendingCount:1,earliestPending:{expiresAt},availableRaw:"7004150"});
      await vi.advanceTimersByTimeAsync(1);
      expect(calls).toHaveLength(3);
      expect(signal?.aborted).toBe(false);
      const wait = (gameId:string) => client.callTool({name:"session_wait_predict_simulation",arguments:{gameId}});
      expect((await wait(first)).structuredContent).toMatchObject({data:{waitOutcome:"game_ended",game:{pendingCount:1}}});
      const check = () => client.callTool({name:"session_check_predict_simulation",arguments:{gameId:second,expiresAt}});
      expect((await check()).structuredContent).toMatchObject({data:{result:"settled"}});
      held.resolve();
      await vi.advanceTimersByTimeAsync(65000);
      expect(calls).toHaveLength(4);
      for (const id of [first,second]) {
        const totals = {pendingCount:0,earliestPending:null,availableRaw:"16134150",confirmedNetRaw:"4134150",
          wins:1,losses:0,winRateBps:10000,winStreak:1,settled:{expiresAt,outcome:"DOWN"}};
        expect(view(id)).toMatchObject(totals);
        expect((await wait(id)).structuredContent).toMatchObject({data:{game:{...totals,capacityRaw:"10134150",round:{expiresAt}}}});
      }
      expect((await check()).structuredContent).toMatchObject({data:{result:"already_settled",settlementCheck:null}});
      expect(calls).toHaveLength(4);
    } finally { held.resolve(); vi.useRealTimers(); await server.close(); }
  });

  it("holds a virtual streak at the earliest pending expiry and discards late reads on replacement", async () => {
    const { sample, market } = predictFixture();
    const generation = new AbortController();
    const simulationViews: NonNullable<McpServerDeps["simulationViews"]> = new Map();
    const clock = async () => ({ time: BigInt(Date.now()), checkpoint: BigInt(Date.now()) });
    const readService = createTestReadService({ predictSource: () => ({ clock, sample: async () => sample }) });
    const ids = new Map<string,string>();
    const gap = new Date(240000).toISOString();
    const last = new Date(360000).toISOString();
    const held = Promise.withResolvers<void>();
    let late: AbortSignal | undefined;
    let resolveGap = false;
    const attempts: number[] = [];
    const {client,server} = await connectTestClient({readService,simulation:{
      marketReadLifetime:()=>generation.signal,simulationViews,
      predictHistory:signal=>({clock,async read(expiries) {
        if (expiries.includes(gap)) attempts.push(Date.now());
        if (expiries.includes(last)) { late = signal; await held.promise; }
        const stamp = String(Date.now());
        return expiries.map(expiresAt=>({kind:"market" as const,expiresAt,marketId:ids.get(expiresAt)!,
          tickSize:"1000",referenceRaw:String(market.reference),checkpoint:stamp,
          priceRaw:expiresAt !== gap ? String(market.reference) : resolveGap ? String(market.reference+1n) : null,
          registryRead:{start:{checkpoint:stamp,ledgerMs:stamp},endLedgerMs:stamp}}));
      }})
    }});
    vi.useFakeTimers({now:61001});
    try {
      const start = await client.callTool({name:"session_start_predict_simulation",
        arguments:{principalRaw:"20000000",allowanceRaw:"20000000",roundLimitRaw:"5000000"}});
      const {gameId} = (start.structuredContent as {data:{game:{gameId:string}}}).data.game;
      const view = () => simulationViews.get(gameId)?.view(gameId);
      for (let i=0; i<5; i++) {
        const expiresAt = new Date(Number(market.expires)).toISOString();
        market.id = "0x"+String(i+1).repeat(64);
        ids.set(expiresAt,market.id);
        const entry = await client.callTool({name:"session_enter_predict_simulation",arguments:{
          gameId,expiresAt,marketId:market.id,referenceRaw:String(market.reference),side:"DOWN",budgetRaw:"5000000"}});
        expect(entry.structuredContent).toMatchObject({data:{result:"filled"}});
        if (i === 3) expect(view()).toMatchObject({pendingCount:2,earliestPending:{expiresAt:gap},winStreak:2});
        if (i === 4) {
          // The new fill replaces the gap in the pending count. The settled
          // count still reveals a result beyond the fourth round already reported.
          expect(entry.structuredContent).toMatchObject({data:{game:{pendingCount:1,wins:3,losses:1,
            round:{expiresAt:last,outcome:null},settled:{expiresAt:new Date(300000).toISOString()}}}});
          const older = await client.callTool({name:"read_get_predict_simulation",arguments:{gameId,expiresAt:gap}});
          expect(older.structuredContent).toMatchObject({data:{result:"read",settlementCheck:null,
            game:{round:{expiresAt:gap,side:"DOWN",outcome:"UP"},settled:{expiresAt:new Date(300000).toISOString(),outcome:"DOWN"}}}});
        }
        market.opens += 60000n;
        market.expires += 60000n;
        await vi.advanceTimersByTimeAsync(60000);
        if (i === 3) {
          const expected = {wins:3,losses:0,winRateBps:10000,winStreak:2,pendingCount:1,nextPendingExpiry:gap,settled:{expiresAt}};
          expect(view()).toMatchObject(expected);
          const wake = await client.callTool({name:"session_wait_predict_simulation",arguments:{gameId}});
          expect(wake.structuredContent).toMatchObject({data:{waitOutcome:"status_reached",game:expected}});
          resolveGap = true;
          await vi.advanceTimersByTimeAsync(32000);
          expect(view()).toMatchObject({wins:3,losses:1,winRateBps:7500,winStreak:1,nextPendingExpiry:null,settled:{expiresAt}});
          expect(attempts).toEqual([240000,243000,249000,261000,285000,333000]);
        }
      }
      expect(late?.aborted).toBe(false);
      generation.abort();
      expect(late?.aborted).toBe(true);
      held.resolve();
      await vi.advanceTimersByTimeAsync(60000);
      expect(view()).toBeUndefined();
    } finally { held.resolve(); vi.useRealTimers(); await server.close(); }
  });

  it("keeps virtual fills and delayed settlement inside one MCP session and data generation", async () => {
    const { sample, market } = predictFixture();
    let now = 61001n;
    let host = 61001, advanceDuringRead = 0;
    let generation = new AbortController();
    let priceRaw: string | null = null;
    let lookupId = market.id;
    let checkedAt = 125000n;
    const waiting = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
    let hold = false;
    const readService = createTestReadService({ predictSource: () => ({
      clock: async () => ({ time: now, checkpoint: now }), sample: async () => { host += advanceDuringRead; return sample; }
    }) });
    const expiresAt = new Date(120000).toISOString();
    const simulationViews: NonNullable<McpServerDeps["simulationViews"]> = new Map();
    const predictUrl = "http://127.0.0.1:8765/predict";
    const { client, server } = await connectTestClient({ readService, predictUrl, simulation: {
      simulationViews, marketReadLifetime: () => generation.signal,
      predictHistory: () => ({
        clock: async () => ({ time: now, checkpoint: now }),
        async read(expiries) {
          const stamp = String(checkedAt);
          if (hold) { waiting.resolve(); await resume.promise; }
          return [{ kind: "market", marketId: lookupId, expiresAt: expiries[0]!, referenceRaw: String(market.reference),
            priceRaw, tickSize: "1000", checkpoint: stamp,
            registryRead: { start: { checkpoint: stamp, ledgerMs: stamp }, endLedgerMs: stamp } }];
        }
      })
    } });
    const other = await connectTestClient({ readService, predictUrl, simulation: { simulationViews } });
    const call = async (name: string, args: Record<string, unknown>) => {
      const response = await client.callTool({ name, arguments: args });
      expect(response.isError, JSON.stringify(response.content)).not.toBe(true);
      return (response.structuredContent as { data: { mode: string; result: string; game: { gameId: string } } }).data;
    };
    const start = "session_start_predict_simulation", enter = "session_enter_predict_simulation";
    const check = "session_check_predict_simulation", read = "read_get_predict_simulation";
    const terms = { principalRaw: "12000000", allowanceRaw: "5000000", roundLimitRaw: "6000000" };
    const clock = vi.spyOn(Date, "now").mockImplementation(() => host);
    try {
      expect((await client.callTool({ name: start, arguments: { ...terms, allowanceRaw: "12000001" } })).isError).toBe(true);
      const { gameId } = (await call(start, terms)).game;
      expect((await other.client.callTool({ name: read, arguments: { gameId } })).isError).toBe(true);
      const locate = { name: "read_get_predict_url", arguments: { gameId } };
      expect((await client.callTool(locate)).structuredContent).toMatchObject({
        data: { url: predictUrl + "/simulation/" + gameId, display: expect.stringContaining("Anyone local") }
      });
      expect(textPayload(await other.client.callTool(locate))).toMatchObject({
        error: { details: { reason: "simulation_unavailable" } }
      });
      const view = (id: string, at?: string) => simulationViews.get(id)?.view(id, at);
      expect(view(gameId, expiresAt)).toMatchObject({ availableRaw: "12000000", pending: null, settled: null });
      const target = { gameId, expiresAt };
      const observe = "session_wait_predict_simulation";
      expect(textPayload(await other.client.callTool({ name: observe, arguments: { gameId } })))
        .toMatchObject({ error: { details: { reason: "simulation_unavailable" } } });
      // Observing and deciding to sit out leaves the same round open to reconsideration.
      expect(await call(observe, { gameId })).toMatchObject({ waitOutcome: "status_reached", market: { current: { expiresAt } } });
      const choice = { ...target, marketId: market.id, referenceRaw: String(market.reference), side: "DOWN", budgetRaw: "5000000" };
      expect((await call(enter, { ...choice, budgetRaw: "6000001" })).result).toBe("round_limit");
      expect((await call(enter, { ...choice, budgetRaw: "5000001" })).result).toBe("loss_limit");
      expect((await call(enter, { ...choice, referenceRaw: "1" })).result).toBe("market_changed");
      expect((await call(enter, { ...choice, budgetRaw: "1" })).result).toBe("estimate_unavailable");
      const entries = await Promise.all([call(enter, choice), call(enter, choice)]);
      expect(entries.map(r => r.result).sort()).toEqual(["already_filled", "filled"]);
      expect((await call(enter, { ...choice, side: "UP" }))).toMatchObject({ mode: "virtual", result: "choice_conflict",
        game: { outstandingRiskRaw: "4995850", availableRaw: "7004150", capacityRaw: "4150", round: { side: "DOWN" } } });
      expect(view(gameId, expiresAt)).toMatchObject({ pendingCount: 1,
        pending: { side: "DOWN", costRaw: "4995850", winningPayoutRaw: "9130000" }, settled: null });
      const overlap = (await call(start, { ...terms, allowanceRaw: "11000000" })).game;
      const reversed = (await call(start, { ...terms, allowanceRaw: "11000000" })).game;
      expect((await call(enter, { ...choice, gameId: reversed.gameId })).result).toBe("filled");
      const first = { ...choice, gameId: overlap.gameId };
      expect((await call(enter, first)).result).toBe("filled");
      const earlier = { ...market };
      market.id = "0x" + "d".repeat(64);
      market.opens += 60000n;
      market.expires += 60000n;
      host = 121000;
      now = 121000n;
      const next = { ...choice, marketId: market.id, expiresAt: new Date(180000).toISOString(), budgetRaw: "6000000" };
      expect((await call(enter, { ...next, gameId: reversed.gameId })).result).toBe("filled");
      expect(await call(enter, { ...next, gameId: overlap.gameId })).toMatchObject({ result: "filled",
        game: { pendingCount: 2, outstandingRiskRaw: "10994500", capacityRaw: "5500", availableRaw: "1005500" } });
      expect(await call(check, target)).toMatchObject({ result: "pending",
        settlementCheck: { marketId: earlier.id, expiresAt, priceRaw: null, checkpoint: "125000",
          registryRead: { start: { ledgerMs: "125000", checkpoint: "125000" }, endLedgerMs: "125000" } },
        game: { round: { observation: { endCheckpoint: "61001" }, settlement: null } } });
      checkedAt++;
      priceRaw = String(market.reference);
      expect(await call(check, target)).toMatchObject({ result: "settled", game: { confirmedNetRaw: "4134150",
        availableRaw: "16134150", capacityRaw: "9134150", outstandingRiskRaw: "0", round: { outcome: "DOWN", payoutRaw: "9130000" } } });
      expect((await call(check, target)).result).toBe("already_settled");
      expect(view(gameId, expiresAt)).toMatchObject({ pending: null,
        settled: { expiresAt, side: "DOWN", outcome: "DOWN", netRaw: "4134150" } });
      host = 125001;
      // Even a new game cannot enter the old market after its result was observed.
      const selected = { ...market };
      Object.assign(market, earlier);
      now = 61001n;
      const fresh = (await call(start, terms)).game;
      expect(await call(enter, { ...choice, gameId: fresh.gameId })).toMatchObject({
        result: "entry_unavailable", game: { pendingCount: 0, round: null, outstandingRiskRaw: "0" }
      });
      Object.assign(market, selected);
      host = 126000;
      now = 126000n;
      const second = (await call(start, terms)).game;
      // At 0.545 per unit, 10.97 units cost 5.97865 plus the 0.02 order fee.
      expect(await call(enter, next)).toMatchObject({ result: "filled", game: {
        outstandingRiskRaw: "5998650", capacityRaw: "3135500", availableRaw: "10135500" } });
      // An independently verified result can arrive behind a later entry.
      expect(await call(check, { gameId: overlap.gameId, expiresAt })).toMatchObject({ result: "settled",
        game: { pendingCount: 1, outstandingRiskRaw: "5998650", confirmedNetRaw: "4134150" } });
      const newer = (await call(start, { ...terms, allowanceRaw: "11000000" })).game;
      expect((await call(enter, { ...next, gameId: newer.gameId })).result).toBe("filled");
      Object.assign(market, earlier);
      now = 61001n;
      expect(await call(enter, { ...choice, gameId: newer.gameId })).toMatchObject({ result: "entry_unavailable",
        game: { round: null, pendingCount: 1, outstandingRiskRaw: "5998650" } });
      Object.assign(market, selected);
      expect((await call("session_end_predict_simulation", { gameId })).game).toMatchObject({ status: "ended", pendingCount: 1 });
      expect((await call(enter, { ...next, expiresAt: new Date(240000).toISOString() })).result).toBe("game_ended");
      // An early host clock cannot reopen a closed ledger window.
      now = 165000n;
      expect((await call(enter, { ...next, gameId: second.gameId, budgetRaw: "5000000" })).result).toBe("entry_closed");
      expect((await call(read, { gameId: second.gameId })).game).toMatchObject({ outstandingRiskRaw: "0", round: null });
      // Provider still open. The read crosses the last admissible millisecond
      // (180000 expiry less 15000 no-trade window and 800 pricing delay).
      now = 126000n;
      host = 164199;
      advanceDuringRead = 1;
      expect(await call(enter, { ...next, gameId: second.gameId, budgetRaw: "5000000" })).toMatchObject({
        result: "entry_unavailable", game: { pendingCount: 0, outstandingRiskRaw: "0", round: null }
      });
      advanceDuringRead = 0;
      host = 185000;
      const late = { gameId, expiresAt: next.expiresAt };
      checkedAt = 185000n;
      expect(await call(check, late)).toMatchObject({ result: "settlement_unavailable", settlementCheck: null });
      lookupId = market.id;
      priceRaw = null;
      expect(await call(check, late)).toMatchObject({ result: "pending", settlementCheck: { checkpoint: "185000" } });
      const otherLate = { ...late, gameId: overlap.gameId };
      expect((await call(check, otherLate)).result).toBe("pending");
      checkedAt++;
      priceRaw = String(market.reference + 1n);
      const results = await Promise.all([call(check, late), call(check, late)]);
      expect(results.map(r => r.result).sort()).toEqual(["already_settled", "settled"]);
      expect(await call(read, late)).toMatchObject({ game: { status: "ended", pendingCount: 0, outstandingRiskRaw: "0",
        confirmedNetRaw: "-1864500", capacityRaw: "3135500", availableRaw: "10135500",
        round: { outcome: "UP", payoutRaw: "0", netRaw: "-5998650" } } });
      expect(view(gameId, late.expiresAt)).toMatchObject({ status: "ended", confirmedNetRaw: "-1864500",
        settled: { expiresAt: late.expiresAt, side: "DOWN", outcome: "UP", payoutRaw: "0" } });
      host = 245001;
      checkedAt = 245000n;
      priceRaw = null;
      expect((await call(check, otherLate)).result).toBe("pending");
      checkedAt++;
      priceRaw = String(market.reference + 1n);
      expect((await call(check, { ...late, gameId: newer.gameId })).result).toBe("settled");
      // Recording an older win later changes the totals but cannot displace the more recent loss.
      expect((await call(check, { ...late, gameId: reversed.gameId })).result).toBe("settled");
      expect(view(reversed.gameId)).toMatchObject({confirmedNetRaw:"-5998650",nextPendingExpiry:expiresAt,
        settled:{expiresAt:late.expiresAt,outcome:"UP"}});
      lookupId = earlier.id;
      priceRaw = String(earlier.reference);
      expect((await call(check, { expiresAt, gameId: reversed.gameId })).result).toBe("settled");
      const followed = simulationViews.get(reversed.gameId)!.view(reversed.gameId,undefined,[expiresAt,late.expiresAt]);
      expect(followed?.confirmations).toEqual([
        {expiresAt,side:"DOWN",outcome:"DOWN",payoutRaw:"9130000",netRaw:"4134150"},
        {expiresAt:late.expiresAt,side:"DOWN",outcome:"UP",payoutRaw:"0",netRaw:"-5998650"}
      ]);
      expect((await call(read,{gameId:reversed.gameId,expiresAt})).game).not.toHaveProperty("confirmations");
      expect(view(reversed.gameId)).toMatchObject({confirmedNetRaw:"-1864500",pendingCount:0,
        settled:{expiresAt:late.expiresAt,outcome:"UP"}});
      lookupId = market.id;
      priceRaw = String(market.reference + 1n);
      now = 186000n;
      market.id = "0x" + "e".repeat(64);
      market.opens += 60000n;
      market.expires += 60000n;
      const third = { ...choice, marketId: market.id, expiresAt: new Date(240000).toISOString() };
      for (const game of [overlap, newer]) {
        expect((await call(enter, { ...third, gameId: game.gameId })).result).toBe("entry_unavailable");
      }
      // A fresh session has no prior observation to expose the lagging provider.
      const independent = await other.client.callTool({ name: start, arguments: terms });
      const isolated = (independent.structuredContent as { data: { game: { gameId: string } } }).data.game;
      expect((await other.client.callTool({ name: enter, arguments: { ...third, gameId: isolated.gameId } }))
        .structuredContent).toMatchObject({ data: { result: "entry_unavailable", game: { round: null } } });
      // Let a valid late result return only after invalidating its original generation.
      checkedAt++;
      hold = true;
      const checking = client.callTool({ name: check, arguments: otherLate });
      await waiting.promise;
      generation.abort();
      generation = new AbortController();
      resume.resolve();
      expect((await checking).isError).toBe(true);
      expect((await client.callTool({ name: read, arguments: otherLate })).isError).toBe(true);
      expect((await client.callTool({ name: read, arguments: { gameId } })).isError).toBe(true);
      expect(view(gameId)).toBeUndefined();
      expect(view(isolated.gameId)).toBeDefined();
      const replacement = (await call(start, terms)).game;
      expect((await call(enter, { ...third, gameId: replacement.gameId })).result).toBe("entry_unavailable");
      now = 245001n;
      Object.assign(market, { id: "0x" + "f".repeat(64), opens: 240000n, expires: 300000n });
      host = 284199;
      expect((await call(enter, { ...choice, marketId: market.id, expiresAt: new Date(300000).toISOString(),
        gameId: replacement.gameId })).result).toBe("filled");
    } finally { clock.mockRestore(); await other.server.close(); await server.close(); }
    expect(simulationViews.size).toBe(0);
  });

  it("shares one wallet-free Predict observation with the fixed local read route", async () => {
    const { sample, market, gates, latest } = predictFixture();
    let now = 61_001n;
    const readService = createTestReadService({ predictSource: () => ({
      clock: async () => ({ time: now, checkpoint: 20n }), sample: async () => sample
    }) });
    const http = createServer();
    await new Promise<void>(resolve => http.listen(0, "127.0.0.1", resolve));
    const origin = "http://127.0.0.1:" + (http.address() as AddressInfo).port;
    const predictUrl = origin + "/predict";
    http.on("request", createReviewRequestHandler({
      logger: { info() {}, warn() {}, error() {} },
      predict: { url: predictUrl, read: readService.readDeepbookPredict.bind(readService) }
    }));
    const { client, server } = await connectTestClient({ readService, predictUrl });
    try {
      expect(client.getInstructions()).toContain("Explicit screen request only: read_get_predict_url");
      const locator = await client.callTool({ name: "read_get_predict_url", arguments: {} });
      expect(locator.structuredContent).toMatchObject({ data: { url: predictUrl, display: expect.stringContaining("inspect the rendered BTC view") } });
      const name = "read_get_deepbook_predict";
      const read = async (amount = "5") => {
        const { structuredContent } = await client.callTool({ name, arguments: { amount } });
        const { data: { userAnswerUse, ...observation }, ...envelope } = structuredContent as {
          data: { userAnswerUse: { canAnswer: string[]; cannotAnswer: string[] } };
        };
        const { canAnswer, cannotAnswer } = userAnswerUse;
        for (const guidance of [
          "Use entry.status and notices for mint entry. Pricing can close before entry.pricingCutoff, even when entry.previewPricingTime is unavailable.",
          "Use notices for the scope of pauses and queue limits. A comparison reason about spare market cash applies to that budget."
        ]) {
          expect(canAnswer).toContain(guidance);
          expect(cannotAnswer).not.toContain(guidance);
        }
        expect(cannotAnswer).toContain("Admission, fill or payment");
        expect(canAnswer).not.toContain("Admission, fill or payment");
        return { ...envelope, data: observation };
      };
      expect((await client.callTool({ name, arguments: { amount: "18446744073709.551616" } })).isError).toBe(true);
      const api = origin + "/api/predict?amount=5";
      const headers = { "x-sui-mcp-predict": "1" };
      expect((await fetch(api)).status).toBe(403);
      expect((await fetch(api, { headers: { ...headers, origin: "https://evil.example" } })).status).toBe(403);
      expect((await fetch(api + "&amount=1", { headers })).status).toBe(400);
      expect((await fetch(api, { headers, method: "POST" })).status).toBe(404);
      const response = await fetch(api, { headers });
      const data = await response.json();
      const busy = await fetch(api, { headers });
      expect(busy.status).toBe(429);
      expect(Number(busy.headers.get("retry-after"))).toBeGreaterThan(0);
      const mcp = await read();
      expect(mcp).toEqual({ ok: true, data });
      // 9.13 contracts × (0.50 premium + 0.05 fee − 0.005 subsidy) + 0.02 order fee.
      expect(data).toMatchObject({ entry: { status: "within_window" }, previous: { outcome: "DOWN" },
        spot: { freshness: "fresh", sourceTime: "1970-01-01T00:01:01.001Z", differenceFromReferenceUsd: { display: "10" } },
        comparison: { up: { estimatedCostUsdc: { raw: "4995850" },
          winningPayoutUsdc: { display: "9.13" } } } });
      latest.source_timestamp_ms = "61000";
      expect(await read()).toMatchObject({ data: { spot: null } });
      latest.value.feed_update_timestamp_us = "61000000";
      latest.value.price_magnitude = "44999999";
      sample.protocol!.tradingPaused = true;
      expect(await read()).toMatchObject({ data: { entry: { status: "unavailable" },
        notices: [expect.stringContaining("pause changed")], comparison: { up: { status: "unavailable" } },
        spot: { differenceFromReferenceUsd: { display: "-0.001" } } } });
      gates.refusal = "paused";
      gates.protocol.tradingPaused = true;
      expect(await read()).toMatchObject({ data: { entry: { status: "paused" },
        notices: ["The protocol trading pause is active."] } });
      sample.protocol = { tradingPaused: false, frozen: true };
      expect(await read()).toMatchObject({ data: { entry: { status: "unavailable" },
        notices: [expect.stringContaining("pause changed")], comparison: { down: { status: "unavailable" } } } });
      gates.protocol = { tradingPaused: false, frozen: true };
      expect(await read()).toMatchObject({ data: { entry: { status: "paused" }, notices: ["The protocol is frozen."] } });
      gates.protocol.frozen = sample.protocol.frozen = false;
      gates.refusal = null;
      sample.noTrade = 20_000n;
      expect(await read()).toMatchObject({ data: { entry: { status: "unavailable", pricingCutoff: null },
        notices: expect.arrayContaining([expect.stringContaining("no-trade window changed")]),
        comparison: { down: { status: "unavailable" } }, previous: { outcome: "DOWN" } } });
      sample.noTrade = gates.noTrade;
      // The 99.98 USDC mint budget at a 0.15 minimum requires
      // ceil(99,980,001 × 17 / 3) + 1 raw USDC in spare market cash.
      market.min = 150_000_000n;
      market.max = 850_000_000n;
      sample.fees = { ...sample.fees!, minEntryProbability: market.min, maxEntryProbability: market.max };
      gates.spareCash = 500_000_000n;
      const cash = { status: "unavailable", reason: expect.stringContaining("spare cash") };
      expect(await read("100")).toMatchObject({ data: { entry: { status: "within_window" },
        notices: [], comparison: { up: cash, down: cash } } });
      gates.spareCash = 566_553_340n;
      expect(await read("100")).toMatchObject({ data: { comparison: { up: { status: "estimated" },
        down: { status: "estimated" } } } });
      gates.refusal = "queue-full";
      expect(await read("100")).toMatchObject({ data: { entry: { status: "restricted" },
        notices: [expect.stringContaining("mint queue is full")], comparison: { up: { status: "unavailable" } } } });
      gates.refusal = null;
      sample.prices = { up: 0.4, down: 0.6 };
      sample.feeBands = [400_000_000n, 600_000_000n, 1_200_000_000n];
      expect(await read()).toMatchObject({ data: { comparison: {
        up: { status: "unavailable", reason: expect.stringContaining("multiplier") }, down: { status: "estimated" }
      } } });
      sample.feeBands = null;
      expect(await read()).toMatchObject({ data: { comparison: { down: { status: "unavailable" } } } });
      sample.current = { ...market, reference: null };
      expect(await read()).toMatchObject({ data: { entry: { status: "reference_pending" } } });
      sample.current = { ...market, paused: true };
      gates.mintPaused = true;
      gates.refusal = "paused";
      expect(await read()).toMatchObject({ data: { entry: { status: "paused" },
        notices: ["Minting is paused for this market."] } });
      gates.refusal = null;
      gates.mintPaused = false;
      sample.current = market;
      // A previously queued tick can reach a tightened cutoff even
      // while this policy's delay alone would still fit.
      now = 103_960n;
      gates.heads = { nextId: 1n, resolveHead: 0n, lastTauMs: 105_000n, lastCommittedTauMs: 0n };
      expect(await read()).toMatchObject({ data: { entry: { status: "closed", previewPricingTime: "1970-01-01T00:01:45.000Z" } } });
      now = 104_200n;
      gates.heads = { nextId: 0n, resolveHead: 0n, lastTauMs: 0n, lastCommittedTauMs: 0n };
      expect(await read()).toMatchObject({ data: { entry: { status: "closed", previewPricingTime: "1970-01-01T00:01:45.000Z" },
        current: { settlement: "unsettled" }, spot: { freshness: "stale" } } });
      sample.gates = null;
      sample.prices = null;
      sample.fees = null;
      expect(await read()).toMatchObject({ data: { entry: { status: "closed", previewPricingTime: null } } });
      now = 104_600n;
      expect(await read()).toMatchObject({ data: { entry: { status: "closed", queueId: null,
        pricingCutoff: "1970-01-01T00:01:45.000Z", previewPricingTime: null },
        previous: { outcome: "DOWN" }, notices: expect.arrayContaining([expect.stringContaining("Queue conditions")]),
        comparison: { up: { status: "unavailable" } } } });
      // Cutoff 105001 falls between ticks. At 104250 + 800 the two
      // channels round to 105000 and 105050 respectively.
      sample.noTrade = 14_999n;
      now = 104_250n;
      expect(await read()).toMatchObject({ data: { entry: { status: "unavailable", previewPricingTime: null } } });
      sample.policy!.pythChannel = 2;
      expect(await read()).toMatchObject({ data: { entry: { status: "closed", previewPricingTime: null } } });
      sample.current = "longer";
      sample.previous = { ...market, opens: 0n, expires: 60_000n };
      expect(await read()).toMatchObject({ data: { current: null, entry: { status: "no_market" },
        previous: { settlement: "pending", outcome: null } } });
    } finally {
      http.closeAllConnections();
      await new Promise<void>(resolve => http.close(() => resolve()));
      await server.close();
    }
  });

  it("exposes server instructions through initialize", async () => {
    const { client, server } = await connectTestClient();
    try {
      expect(client.getInstructions()).toBe(SERVER_INSTRUCTIONS);
      expect(client.getInstructions()).toContain("mainnet-only");
      expect(client.getInstructions()).toContain("read_get_predict_url (right pane)");
      expect(client.getInstructions()).toMatch(/Real games only: .*session_check_predict_rounds.*Confirmed game\/round USDC net: read_list_predict_rounds.*Real recurring: verify authorized in-chat heartbeat per BTC open/);
      expect(client.getInstructions()).toContain("general P&L");
      expect(client.getInstructions()).toContain("For pair charts use poolName alone. Use poolId only for a user-specified ID.");
      const chart = (await client.listTools()).tools.find(tool => tool.name === "ui_open_chart");
      expect(chart?.inputSchema.properties).toMatchObject({
        poolName: { description: expect.stringContaining("Market name for a pair chart") },
        poolId: { description: expect.stringContaining("Exact onchain pool ID specified by the user") }
      });
      expect(client.getInstructions()).toContain("Ordinary MCP tools return evidence or internal cards");
      expect(client.getInstructions()).toContain("never signing authority, bytes or signatures");
      expect(client.getInstructions()).toContain("Only user card input and wallet approval authorize WalletConnect");
      expect(client.getInstructions()).toContain("Request status is separate from chain success/failure");
      expect(client.getInstructions()).toContain("toolAvailability.requiredToolsAvailable");
      expect(client.getInstructions()).toContain("Missing toolAvailability means this build cannot answer");
      expect(client.getInstructions()).toContain("Inventory/quotes require a separate user request");
      expect(client.getInstructions()).toContain("userAnswerUse.answerFields");
      expect(client.getInstructions()).toContain("active account context");
      expect(client.getInstructions()).toContain("suimcp://docs/agent-behavior");
      expect(client.getInstructions()).toContain("Virtual (strategy files: read suimcp://docs/workspace) or real?");
    } finally {
      await server.close();
    }
  });

  it("marks response-local answer source status unusable when a required tool is missing", () => {
    expect(toolAvailability([TOOL_NAMES.readGetServerStatus, "missing.tool"], new Set([TOOL_NAMES.readGetServerStatus]))).toMatchObject({
      requiredTools: expect.arrayContaining([
        { name: TOOL_NAMES.readGetServerStatus, available: true },
        { name: "missing.tool", available: false }
      ]),
      missingRequiredTools: ["missing.tool"],
      requiredToolsAvailable: false,
      unavailableReason: "required_tool_missing_from_current_server_build"
    });
  });

  it("exposes only product-facing resources", async () => {
    const { client, server } = await connectTestClient();
    try {
      const result = await client.listResources();
      const uris = result.resources.map((resource) => resource.uri).sort();

      expect(uris).toEqual([
        "suimcp://docs/agent-behavior",
        "suimcp://docs/mcp-setup",
        "suimcp://docs/mcp-tools",
        "suimcp://docs/readme",
        "suimcp://docs/wallet-connection",
        "suimcp://docs/workspace",
        "suimcp://protocols/deepbook-margin",
        "suimcp://protocols/deepbook-v3",
        "ui://sui-mcp/account.html",
        "ui://sui-mcp/chart.html",
        "ui://sui-mcp/connect.html",
        "ui://sui-mcp/disconnect.html",
        "ui://sui-mcp/receipt.html",
        "ui://sui-mcp/review.html",
        "ui://sui-mcp/settings.html"
      ]);

      for (const expectedResource of MCP_RESOURCES) {
        const listedResource = result.resources.find((resource) => resource.uri === expectedResource.uri);
        expect(listedResource).toMatchObject({
          name: expectedResource.name,
          title: expectedResource.title,
          description: expectedResource.description
        });
        const resource = await client.readResource({ uri: expectedResource.uri });
        const firstContent = resource.contents[0];
        expect(firstContent).toBeDefined();
        expect(firstContent).toMatchObject({
          uri: expectedResource.uri,
          mimeType: "text/markdown"
        });
        const text = firstContent && "text" in firstContent ? firstContent.text : "";
        expect(text.length).toBeGreaterThan(0);
        if (expectedResource.uri === "suimcp://docs/workspace") {
          expect(text).toContain(`Sui MCP ${SERVER_VERSION} · \`suimcp://docs/workspace\``);
          const management = "skills/system/sui-mcp-predict/SKILL.md";
          const templates = [...text.matchAll(/^`([^`\n]+)`\n\n```markdown\n([\s\S]*?)^```$/gm)];
          expect(templates.map(match => match[1])).toEqual(["AGENTS.md", management]);
          expect(text.split("\n").filter(line => line.startsWith("```"))).toHaveLength(4);
          const [root, skill] = templates.map(match => match[2]!);
          for (const template of [root, skill]) {
            expect(template).toContain(`Sui MCP ${SERVER_VERSION}`);
            expect(template).toContain(expectedResource.uri);
            expect(template).toContain("skills/user/predict/");
            expect(template).toContain("records/predict/");
          }
          expect(root).toMatch(/^<!-- sui-mcp-predict begin -->\n[\s\S]*\n<!-- sui-mcp-predict end -->\n$/);
          expect(root).toContain(management);
          const header = skill!.match(/^---\nname: ([a-z0-9]+(?:-[a-z0-9]+)*)\ndescription: ([^\n]{1,1024})\n---\n/);
          expect(header?.[1]).toBe(management.split("/").at(-2));
          expect(header?.[1]?.length).toBeLessThanOrEqual(64);
          expect(header?.[2]?.trim()).toBeTruthy();
          expect(skill).toContain("suimcp://docs/agent-behavior");
          expect(skill).toContain("skills/user/predict/<name>/SKILL.md");
          // Delegated design needs a public observation before a game exists.
          const design = skill!.match(/^## Design a strategy\n([\s\S]*?)^## /m)?.[1];
          expect(design).toBeDefined();
          const observation = new RegExp(`\\b${TOOL_NAMES.readGetDeepbookPredict}\\b`);
          expect(unnegatedClaims(design!, management, observation)).not.toHaveLength(0);
        }
        if (expectedResource.uri === "suimcp://docs/mcp-tools") {
          expect(text).toMatch(/session_wait_predict_simulation[\s\S]*afterExpiry[\s\S]*timed_out/);
          expect(text).toMatch(/session_enter_predict_simulation[\s\S]*Only `filled` creates a position/);
          const status = text.slice(text.indexOf("`statusCategory` is the one current decision"));
          expect(status).toMatch(/closed Predict strategy\s+proposal[\s\S]*?Never request a replacement\.\s+A direct order requires a separate user request/);
        }
        if (expectedResource.uri === "suimcp://docs/agent-behavior") {
          expect(text).toMatch(/session_wait_predict_simulation[\s\S]*SKIP needs no submission[\s\S]*Only one fill is possible/);
          expect(text).toMatch(/session_start_predict_simulation[\s\S]*session_check_predict_simulation[\s\S]*session_end_predict_simulation/);
          expect(text).toMatch(/at each BTC market opening[\s\S]*current\.opensAt[\s\S]*saved recurrence targets those openings/);
          expect(text).toMatch(/each wake inspect the exact automation by ID[\s\S]*If any is uncertain, suspend decisions/);
          expect(text).toMatch(/session_check_predict_strategy[\s\S]*strategyReason[\s\S]*Stop the exact heartbeat separately/);
          const answer = text.split("\n").find(line => line.includes("How much profit did I make?"));
          expect(answer).toMatch(/virtual game, use `read_get_predict_simulation`.*settled virtual USDC net/i);
          expect(answer).toMatch(/selected Predict game with real orders.*read_list_predict_rounds.*confirmed USDC net/i);
          expect(text).toMatch(/For a real game change,.*\n`predictPreparation` proposal to Settings/);
          expect(answer).toMatch(/general profit.*not Sui MCP surfaces/i);
        }
      }
    } finally {
      await server.close();
    }
  });

  it("exposes prompts without claiming unsupported signing support", async () => {
    const { client, server } = await connectTestClient();
    try {
      const result = await client.listPrompts();
      expect(result.prompts.map((prompt) => prompt.name).sort()).toEqual([
        "inspect-supported-sui-actions",
        "prepare-reviewable-sui-action",
        "swap",
        "swap-deep"
      ]);
      const status = await client.callTool({ name: TOOL_NAMES.readGetServerStatus });
      const catalog = (status.structuredContent as { data: { prompts: { count: number; names: string[] } } }).data.prompts;
      expect(catalog.count).toBe(4);
      expect([...catalog.names].sort()).toEqual(result.prompts.map((prompt) => prompt.name).sort());
      // Adapter prompt surfaces take exactly one free-text intent argument;
      // the static prompts stay zero-argument. No prompt claims signing
      // support.
      for (const prompt of result.prompts) {
        if (prompt.name === "swap") {
          // The current single adapter provides the bare action shorthand.
          expect((prompt.arguments ?? []).map((argument) => argument.name)).toEqual(["intent"]);
        } else if (prompt.name === "swap-deep") {
          expect((prompt.arguments ?? []).map((argument) => argument.name)).toEqual(["intent"]);
        } else {
          expect(prompt.arguments ?? []).toEqual([]);
        }
      }

      const surfacePrompt = await client.getPrompt({
        name: "swap-deep",
        arguments: { intent: "10 sui to usdc" }
      });
      const surfaceText = surfacePrompt.messages
        .map((message) => (message.content.type === "text" ? message.content.text : ""))
        .join("\n");
      expect(surfaceText).toContain('intent: "10 sui to usdc"');
      expect(surfaceText).toContain("action_start_review");
      expect(surfaceText).toContain("never contains signing data, transaction bytes, or signing readiness");
      expect(surfaceText).toContain("request status is separate from server-verified chain execution facts");

      const prompt = await client.getPrompt({ name: "prepare-reviewable-sui-action" });
      const text = prompt.messages
        .map((message) => (message.content.type === "text" ? message.content.text : ""))
        .join("\n");
      expect(text).toContain("never contains signing data, transaction bytes, or signing readiness");
      expect(text).toContain("request status is separate from server-verified chain execution facts");
      expect(text).toContain("read-only local review and never become signing material");
      expect(text).not.toContain("Safe to sign");
    } finally {
      await server.close();
    }
  });

  it("reports server status as a read-only tool", async () => {
    const { client, server } = await connectTestClient();
    try {
      const result = await client.callTool({ name: TOOL_NAMES.readGetServerStatus });
      const content = result.content as Array<{ type: string; text?: string }>;
      const firstContent = content[0];
      expect(firstContent).toBeDefined();
      expect(firstContent?.type).toBe("text");
      const payload = JSON.parse(firstContent?.type === "text" ? (firstContent.text ?? "") : "");
      expect(payload).toMatchObject({
        ok: true,
        data: {
          packageName: PACKAGE_NAME,
          version: SERVER_VERSION,
          evidencePolicy: {
            version: EVIDENCE_POLICY.version,
            releaseGate: "intent_evidence_v1",
            requiredFirstCheck: true,
            requiredStatusFields: [
              "packageName",
              "version",
              "evidencePolicy.version",
              "network",
              "implementedToolsCount"
            ],
            gates: expect.arrayContaining([
              "server_status_version_check",
              "natural_language_settlement_asset_group_evidence",
              "sdk_sot_no_duplicate_registry_or_amount_parser",
              "requested_account_inference_policy",
              "wallet_balance_snapshot_not_receipt_proof",
              "deepbook_quote_no_fiat_or_route_inference",
              "general_pnl_unsupported"
            ])
          },
          network: "mainnet",
          runtime: "local_stdio",
          transport: "grpc_graphql",
          implementedToolsCount: Object.values(TOOL_NAMES).length,
          protocolsTool: TOOL_NAMES.readListSupportedProtocols,
          resources: {
            count: MCP_RESOURCES.length + Object.keys(CARD_RESOURCE_URIS).length,
            uris: [...MCP_RESOURCES.map((r) => r.uri), ...Object.values(CARD_RESOURCE_URIS)],
            items: expect.arrayContaining(MCP_RESOURCES.map(({name, uri, title, description}) => ({name, uri, title, description})))

          }
        }
      });
      const data = payload.data as {
        failClosedTools: string[];
        implementedTools: string[];
        implementedToolsCount: number;
      };
      expect(payload.data.packageName).toBe(PACKAGE_NAME);
      const limitations = (payload.data.limitations as string[] | undefined)?.join("\n") ?? "";
      expect(limitations).toContain(DEEPBOOK_SOURCE_OWNER_RUNTIME_WORDING.chainCandleData);
      expect(limitations).toContain(DEEPBOOK_SOURCE_OWNER_RUNTIME_WORDING.chainCandleReferences);
      expect(limitations).toContain(DEEPBOOK_SOURCE_OWNER_RUNTIME_WORDING.chartCandles);
      expect(limitations).toContain(DEEPBOOK_SOURCE_OWNER_RUNTIME_WORDING.pinnedSdkSnapshots);
      expect(limitations).toContain(DEEPBOOK_SOURCE_OWNER_RUNTIME_WORDING.usdcNotFiatUsdAndNotPeg);
      expect(limitations).not.toMatch(
        /official Indexer[\s\S]{0,120}(owns|provides|supports|returns|is used for)\s+(orderbook|mid-price|quote|account inventory)/i
      );
      expect(limitations).not.toMatch(/DeepBook source owner contract[\s\S]{0,120}FlowX/i);
      expect(data.implementedToolsCount).toBe(data.implementedTools.length);
      expect(data.failClosedTools).not.toContain(TOOL_NAMES.readQuoteDeepbookAction);
      expect(data.failClosedTools).not.toContain(TOOL_NAMES.readQuoteDeepbookDisplayAmount);
      expect(data.implementedTools).toContain(TOOL_NAMES.readQuoteDeepbookAction);
      expect(data.implementedTools).toContain(TOOL_NAMES.readQuoteDeepbookDisplayAmount);
      expect(data.implementedTools).toEqual(
        expect.arrayContaining([
          TOOL_NAMES.readListDeepbookTokens,
          TOOL_NAMES.readGetDeepbookMidPrice,
          TOOL_NAMES.readGetDeepbookUsdcPriceHistory,
          TOOL_NAMES.readQuoteDeepbookDisplayAmount,
          TOOL_NAMES.readSummarizeDeepbookAccountInventory,
          TOOL_NAMES.readClassifyWalletAssets,
          TOOL_NAMES.readListSettlementAssetGroups,
          TOOL_NAMES.readSummarizeSettlementAssetGroupParity,
          TOOL_NAMES.readPreviewIntentEvidence,
          TOOL_NAMES.settingsCreateLocalSettingsSession,
          TOOL_NAMES.settingsGetLocalSettings,
          TOOL_NAMES.sessionWaitWalletConnectionCard,
          TOOL_NAMES.sessionGetInteractionStatus,
          TOOL_NAMES.sessionWaitExecutionResult,
        ])
      );
    } finally {
      await server.close();
    }
  });

  it("keeps server status tool lists in sync with registered MCP tools", async () => {
    const { client, server } = await connectTestClient();
    try {
      const status = textPayload(await client.callTool({ name: TOOL_NAMES.readGetServerStatus })) as {
        data: { failClosedTools: string[]; implementedTools: string[]; implementedToolsCount: number };
      };
      const registeredToolNames = (await client.listTools()).tools.map((tool) => tool.name).sort();
      const reportedToolNames = [
        ...status.data.implementedTools,
        ...status.data.failClosedTools
      ].sort();

      expect(new Set(status.data.implementedTools).size).toBe(status.data.implementedTools.length);
      expect(status.data.implementedToolsCount).toBe(status.data.implementedTools.length);
      expect(new Set(status.data.failClosedTools).size).toBe(status.data.failClosedTools.length);
      for (const failClosedTool of status.data.failClosedTools) {
        expect(status.data.implementedTools).not.toContain(failClosedTool);
      }
      expect(reportedToolNames).toEqual(registeredToolNames);
      for (const name of registeredToolNames) expect(name).not.toMatch(/^read[._](list_flowx_pools|quote_flowx_swap)$/);
    } finally {
      await server.close();
    }
  });

  it("marks lifecycle writes and intent evidence annotations according to product authority", async () => {
    const { client, server } = await connectTestClient();
    try {
      const tools = await client.listTools();
      const toolsByName = new Map(tools.tools.map((tool) => [tool.name, tool]));

      for (const toolName of [
        TOOL_NAMES.sessionOpenWalletConnectionCard,
        TOOL_NAMES.sessionGetWalletConnectionCard,
        TOOL_NAMES.sessionWaitWalletConnectionCard,
        TOOL_NAMES.sessionGetInteractionStatus,
        TOOL_NAMES.sessionGetReviewStatus,
        TOOL_NAMES.sessionGetExecutionResult,
        TOOL_NAMES.sessionWaitExecutionResult
      ]) {
        expect(toolsByName.get(toolName)?.annotations).toMatchObject({
          readOnlyHint: false,
          openWorldHint: ![TOOL_NAMES.sessionOpenWalletConnectionCard, TOOL_NAMES.sessionGetWalletConnectionCard, TOOL_NAMES.sessionWaitWalletConnectionCard].some((name) => name === toolName)
        });
      }

      for (const name of [TOOL_NAMES.settingsCreateLocalSettingsSession, TOOL_NAMES.readListPredictRounds, TOOL_NAMES.sessionCheckPredictStrategy, TOOL_NAMES.sessionCheckPredictRounds]) {
        const description = toolsByName.get(name)?.description;
        expect(description?.length).toBeLessThanOrEqual(180);
        expect(description).not.toMatch(/\b(always|never|must|should|critical|important)\b/i);
      }
      expect(toolsByName.get(TOOL_NAMES.sessionWaitPredictSimulation)?.annotations).toMatchObject({ readOnlyHint: true, openWorldHint: true });
      expect(toolsByName.get(TOOL_NAMES.sessionCheckPredictStrategy)?.annotations).toMatchObject({readOnlyHint:false,openWorldHint:true});
      expect(toolsByName.get(TOOL_NAMES.settingsCreateLocalSettingsSession)).toMatchObject({
        annotations: { readOnlyHint: false, openWorldHint: true },
        inputSchema: { properties: {
          predictView: { description: expect.stringMatching(/Only the user.*challenge.*card.*out of chat/i) },
          predictPreparation: { description: expect.stringMatching(/USDC millionths.*start, resume and update.*mainnet/i) }
        } }
      });
      expect(toolsByName.get(TOOL_NAMES.settingsGetLocalSettings)?.annotations).toMatchObject({
        readOnlyHint: true, openWorldHint: false
      });
      expect(toolsByName.get(TOOL_NAMES.readSummarizeWalletAssets)?.annotations).toMatchObject({
        readOnlyHint: false,
        openWorldHint: true
      });
      expect(toolsByName.get(TOOL_NAMES.readClassifyWalletAssets)?.annotations).toMatchObject({
        readOnlyHint: false,
        openWorldHint: true
      });
      expect(toolsByName.get(TOOL_NAMES.readPreviewIntentEvidence)?.annotations).toMatchObject({
        readOnlyHint: false,
        openWorldHint: true
      });
      expect(JSON.stringify(toolsByName.get(TOOL_NAMES.readPreviewIntentEvidence)?.inputSchema)).toContain(
        "targetAssetSelectionSource"
      );
      expect(JSON.stringify(toolsByName.get(TOOL_NAMES.readPreviewIntentEvidence)?.inputSchema)).toContain(
        "user_explicit"
      );
      expect(toolsByName.get(TOOL_NAMES.readListSettlementAssetGroups)?.annotations).toMatchObject({
        readOnlyHint: true,
        openWorldHint: false
      });
      expect(toolsByName.get(TOOL_NAMES.readSummarizeSettlementAssetGroupParity)?.annotations).toMatchObject({
        readOnlyHint: true,
        openWorldHint: true
      });
      expect(toolsByName.get(TOOL_NAMES.readSummarizeDeepbookAccountInventory)?.annotations).toMatchObject({
        readOnlyHint: false,
        openWorldHint: true
      });
      expect(toolsByName.get(TOOL_NAMES.readQuoteDeepbookDisplayAmount)?.annotations).toMatchObject({
        readOnlyHint: true,
        openWorldHint: true
      });

      expect(toolsByName.get(TOOL_NAMES.accountGetActiveAccount)?.annotations).toMatchObject({
        readOnlyHint: true,
        openWorldHint: false
      });
    } finally {
      await server.close();
    }
  });

  it("exposes local settings tools through MCP", async () => {
    const f = await settingsWorkflowFixture();
    const { client, server } = await connectTestClient({ activityStore: f.wallet.activity, localSettings: f.localSettings,
      cards: { store: f.cards }, workflow: f.wallet.workflow });
    try {
      const tools = await client.listTools();
      const settingsTools = tools.tools.filter((tool) => tool.name.startsWith("settings_"));
      expect(settingsTools.map((tool) => tool.name).sort()).toEqual([
        TOOL_NAMES.settingsCreateLocalSettingsSession,
        TOOL_NAMES.settingsGetLocalSettings
      ].sort());
      for (const tool of settingsTools) {
        expect(tool.description).not.toMatch(/must|should|always/i);
      }

      expect(tools.tools.find((tool) => tool.name === TOOL_NAMES.settingsCreateLocalSettingsSession)?._meta).toMatchObject({ ui: { resourceUri: CARD_RESOURCE_URIS.settings } });
      const created = await f.wallet.run(() => client.callTool({ name: TOOL_NAMES.settingsCreateLocalSettingsSession }));
      const createdPayload = textPayload(created) as { ok: boolean; data: unknown };
      expect(createdPayload.ok).toBe(true);
      expect(cardSnapshotSchema.parse(createdPayload.data)).toMatchObject({ kind: "settings", state: "ready", input: {}, data: { phase: "draft" } });
      expect(JSON.stringify(createdPayload)).not.toMatch(/settingsUrl|openTarget|settingsSessionId|permission/);
      expect(created._meta?.[CARD_METADATA_KEY]).toHaveProperty("permission");
      for (const name of [CARD_TOOLS.act, CARD_TOOLS.readSettingsFile]) {
        expect(tools.tools.find((tool) => tool.name === name)?._meta).toMatchObject({ ui: { visibility: ["app"] } });
      }
      expect(f.wallet.sign).not.toHaveBeenCalled(); expect(f.wallet.connect).not.toHaveBeenCalled();

      const current = await f.wallet.run(() => client.callTool({ name: TOOL_NAMES.settingsGetLocalSettings }));
      expect(textPayload(current)).toMatchObject({
        ok: true,
        data: {
          suiGrpcUrl: {
            storedValue: "https://fullnode.mainnet.sui.io:443",
            effectiveValue: "https://fullnode.mainnet.sui.io:443",
            source: "builtin_default"
          }
        }
      });
    } finally {
      await server.close();
      f.close();
    }
  });

  it("reports env-overridden local settings metadata through MCP", async () => {
    const { client, server } = await connectTestClient({
      localSettings: await createDefaultLocalSettings({
        env: { SUI_MCP_GRPC_URL: "https://override.sui.provider:9443" }
      })
    });
    try {
      const current = await client.callTool({ name: TOOL_NAMES.settingsGetLocalSettings });
      expect(textPayload(current)).toMatchObject({
        ok: true,
        data: {
          suiGrpcUrl: {
            storedValue: "https://fullnode.mainnet.sui.io:443",
            effectiveValue: "https://override.sui.provider:9443",
            source: "environment",
            pendingStoredValue: "https://fullnode.mainnet.sui.io:443",
            appliesAfter: "mcp_server_restart"
          }
        }
      });
    } finally {
      await server.close();
    }
  });

  it("maps local settings repository and endpoint value failures deterministically", async () => {
    const failingStoreErrors: Array<{ error: Error; reason: string }> = [
      {
        error: new PreferencesStoreError("malformed_json", "Malformed local setting JSON", { key: "suiGrpcUrl" }),
        reason: "malformed_json"
      },
      {
        error: new PreferencesStoreError("invalid_value", "suiGrpcUrl setting value must be a string", {
          key: "suiGrpcUrl"
        }),
        reason: "invalid_value"
      },
      {
        error: new PreferencesStoreError("unknown_key", "Unknown local setting key", { key: "unexpected" }),
        reason: "unknown_key"
      },
      {
        error: new PreferencesStoreError("not_recorded", "Local setting was not recorded", { key: "suiGrpcUrl" }),
        reason: "not_recorded"
      },
      {
        error: new SuiEndpointError("invalid_url", "Sui gRPC URL must include only scheme, host, and explicit port"),
        reason: "invalid_url"
      }
    ];

    for (const { error, reason } of failingStoreErrors) {
      const { client, server } = await connectTestClient({
        localSettings: {
          async getLocalSettings() {
            throw error;
          },
          async setSuiGrpcUrl() {
            throw error;
          },
          async resetSuiGrpcUrl() {
            throw error;
          },
          async setSuiGraphqlUrl() {
            throw error;
          },
          async resetSuiGraphqlUrl() {
            throw error;
          }
        }
      });
      try {
        const calls = [{ name: TOOL_NAMES.settingsGetLocalSettings }];
        for (const call of calls) {
          const current = await client.callTool(call);
          expect(textPayload(current)).toMatchObject({
            ok: false,
            error: {
              kind: "internal_error",
              details: { reason }
            }
          });
        }
      } finally {
        await server.close();
      }
    }
  });

  it("exposes live read-only tools through MCP", async () => {
    const walletFixture = await walletWorkflowFixture();
    try { await walletFixture.run(async () => {
    let observation = "2026-05-11T00:00:00.000Z";
    const { client, server } = await connectTestClient({ activityStore: walletFixture.activity, workflow: walletFixture.workflow,
      readService: createTestReadService({ now: () => new Date(observation) }) });
    try {
      const tools = await client.listTools();
      const deepbookReadToolNames = new Set<string>([
        TOOL_NAMES.readListDeepbookPools,
        TOOL_NAMES.readListDeepbookTokens,
        TOOL_NAMES.readInspectDeepbookOrderbook,
        TOOL_NAMES.readGetDeepbookMidPrice,
        TOOL_NAMES.readGetDeepbookUsdcPriceHistory,
        TOOL_NAMES.readQuoteDeepbookAction,
        TOOL_NAMES.readSummarizeDeepbookAccountInventory
      ]);
      expect(tools.tools.map((tool) => tool.name)).toEqual(expect.arrayContaining([...deepbookReadToolNames]));
      for (const tool of tools.tools.filter((item) => deepbookReadToolNames.has(item.name))) {
        expect(tool.description).not.toMatch(/must|should|always/i);
      }

      const pendingWallet = await client.callTool({
        name: TOOL_NAMES.readSummarizeWalletAssets,
        arguments: {}
      });
      expect(JSON.parse((pendingWallet.content as Array<{ text?: string }>)[0]?.text ?? "")).toMatchObject({
        ok: false,
        error: {
          kind: "active_account_not_set",
          details: { action: "provide_account" }
        }
      });
      const pendingClassification = await client.callTool({
        name: TOOL_NAMES.readClassifyWalletAssets,
        arguments: {}
      });
      expect(textPayload(pendingClassification)).toMatchObject({
        ok: false,
        error: {
          kind: "active_account_not_set",
          details: { action: "provide_account" }
        }
      });
      const explicitWallet = await client.callTool({
        name: TOOL_NAMES.readSummarizeWalletAssets,
        arguments: { account: replacementWalletAccount }
      });
      expect(textPayload(explicitWallet)).toMatchObject({
        ok: true,
        data: {
          status: "ok",
          account: replacementWalletAccount,
          userAnswerUse: {
            canAnswer: expect.arrayContaining(["current_coin_balance_snapshot"]),
            cannotAnswer: expect.arrayContaining([
              "payment_coverage_or_shortfall",
              "usd_denominated_settlement_asset_balance_total"
            ]),
            answerFields: expect.arrayContaining(["balances[].display"]),
            followUp: {
              tool: TOOL_NAMES.readPreviewIntentEvidence,
              inputFields: ["account"],
              answerFields: ["responseSummary"]
            }
          },
          quantitySemantics: {
            kind: "sui_wallet_balance_snapshot",
            currentBalanceSnapshot: true,
            transactionReceiptProofAvailable: false,
            transactionBalanceDeltaAvailable: false,
            acquisitionSourceAvailable: false,
            objectProvenanceAvailable: false,
            notFor: expect.arrayContaining(["transaction_receipt_proof", "specific_transaction_balance_delta"])
          },
          balances: []
        }
      });
      const explicitClassification = await client.callTool({
        name: TOOL_NAMES.readClassifyWalletAssets,
        arguments: { account: replacementWalletAccount }
      });
      expect(textPayload(explicitClassification)).toMatchObject({
        ok: true,
        data: {
          status: "ok",
          account: replacementWalletAccount,
          userAnswerUse: {
            canAnswer: expect.arrayContaining(["current_coin_balance_classification"]),
            cannotAnswer: expect.arrayContaining([
              "payment_coverage_or_shortfall",
              "usd_denominated_settlement_asset_balance_total"
            ]),
            answerFields: expect.arrayContaining(["classifiedAssets[].classification"])
          },
          quantitySemantics: {
            kind: "sui_wallet_balance_snapshot",
            transactionHistoryAvailable: false,
            transactionReceiptProofAvailable: false
          },
          classifiedAssets: []
        }
      });
      const pendingIntentEvidence = await client.callTool({
        name: TOOL_NAMES.readPreviewIntentEvidence,
        arguments: {
          intentKind: "cover_payment_like_amount",
          denomination: "dollar",
          requiredDisplayAmount: "1"
        }
      });
      expect(textPayload(pendingIntentEvidence)).toMatchObject({
        ok: false,
        error: {
          kind: "active_account_not_set",
          details: { action: "provide_account" }
        }
      });
      const pendingDeepbookAccount = await client.callTool({
        name: TOOL_NAMES.readSummarizeDeepbookAccountInventory,
        arguments: {}
      });
      expect(textPayload(pendingDeepbookAccount)).toMatchObject({
        ok: false,
        error: {
          kind: "active_account_not_set",
          details: { reason: "connected_account_required", followUp: { tool: TOOL_NAMES.sessionGetInteractionStatus } }
        }
      });
      await walletFixture.connectSession({ topic: "inventory-source", grants: suiGrants([walletAccount]), expiresAt: new Date(walletFixture.now().getTime() + 60000).toISOString() });
      const wallet = await client.callTool({
        name: TOOL_NAMES.readSummarizeWalletAssets,
        arguments: {}
      });
      expect(JSON.parse((wallet.content as Array<{ text?: string }>)[0]?.text ?? "")).toMatchObject({
        ok: true,
        data: {
          status: "ok",
          fetchedAt: "2026-05-11T00:00:00.000Z",
          quantitySemantics: {
            kind: "sui_wallet_balance_snapshot",
            transactionReceiptProofAvailable: false
          }
        }
      });
      const settlementFamilies = await client.callTool({
        name: TOOL_NAMES.readListSettlementAssetGroups,
        arguments: {}
      });
      expect(textPayload(settlementFamilies)).toMatchObject({
        ok: true,
        data: {
          status: "ok",
          assetGroups: [
            {
              id: "SUI_USD_SETTLEMENT_ASSETS",
              aliases: expect.arrayContaining(["dollar", "stablecoins"]),
              includedAssets: expect.arrayContaining([expect.objectContaining({ symbol: "USDC" })]),
              evidenceSources: {
                sdk: DEEPBOOK_PINNED_SDK_METADATA_SOURCE.sdk,
                registry: DEEPBOOK_PINNED_SDK_METADATA_SOURCE.registry,
                unitSource: DEEPBOOK_PINNED_SDK_METADATA_SOURCE.unitSource
              }
            }
          ]
        }
      });
      const settlementParity = await client.callTool({
        name: TOOL_NAMES.readSummarizeSettlementAssetGroupParity,
        arguments: { denomination: "dollar" }
      });
      expect(textPayload(settlementParity)).toMatchObject({
        ok: true,
        data: {
          status: "ok",
          denomination: "dollar",
          assetGroupId: "SUI_USD_SETTLEMENT_ASSETS",
          referenceAsset: {
            symbol: "USDC",
            role: "measurement_reference_not_settlement_choice"
          },
          userAnswerUse: {
            canAnswer: expect.arrayContaining(["settlement_asset_group_internal_parity_statistics"]),
            cannotAnswer: expect.arrayContaining(["settlement_token_selection", "payment_coverage_or_shortfall"]),
            answerFields: expect.arrayContaining(["responseSummary"]),
            preconditionFields: expect.arrayContaining(["toolAvailability"]),
            diagnosticOnlyFields: expect.not.arrayContaining(["toolAvailability"])
          },
          toolAvailability: {
            statusTool: TOOL_NAMES.readGetServerStatus,
            packageName: PACKAGE_NAME,
            version: SERVER_VERSION,
            evidencePolicyVersion: EVIDENCE_POLICY.version,
            network: "mainnet",
            implementedToolsCount: Object.values(TOOL_NAMES).length,
            requiredTools: expect.arrayContaining([
              { name: TOOL_NAMES.readGetServerStatus, available: true },
              { name: TOOL_NAMES.readListSettlementAssetGroups, available: true },
              { name: TOOL_NAMES.readSummarizeSettlementAssetGroupParity, available: true }
            ]),
            missingRequiredTools: [],
            requiredToolsAvailable: true,
            unavailableReason: null
          },
          quantitySemantics: {
            kind: "settlement_asset_group_parity_snapshot",
            allowedUse: "settlement_asset_group_internal_parity_evidence",
            settlementTokenSelectionAvailable: false,
            fiatUsdCashOutAvailable: false
          },
          assets: expect.arrayContaining([
            expect.objectContaining({
              symbol: "USDC",
              status: "reference_asset",
              priceInReferenceAsset: 1
            })
          ]),
          statistics: {
            status: "available",
            sampleCount: 7,
            unavailableAssetCount: 0,
            parityDirection: "reference_asset_per_group_asset"
          },
          responseSummary: {
            questionKind: "settlement_asset_group_parity",
            conclusionKind: "parity_statistics_available",
            referenceAssetRole: "measurement_reference_not_settlement_choice",
            min: expect.objectContaining({ priceInReferenceAsset: expect.any(Number) }),
            max: expect.objectContaining({ priceInReferenceAsset: expect.any(Number) }),
            mean: expect.objectContaining({ priceInReferenceAsset: expect.any(Number) }),
            median: expect.objectContaining({ priceInReferenceAsset: expect.any(Number) })
          },
          unsupportedClaims: expect.arrayContaining(["settlement_token_selection", "fiat_usd_cash_out"])
        }
      });
      const classified = await client.callTool({
        name: TOOL_NAMES.readClassifyWalletAssets,
        arguments: {}
      });
      expect(textPayload(classified)).toMatchObject({
        ok: true,
        data: {
          status: "ok",
          fetchedAt: "2026-05-11T00:00:00.000Z",
          userAnswerUse: {
            canAnswer: expect.arrayContaining(["current_coin_balance_classification"]),
            cannotAnswer: expect.arrayContaining([
              "complete_portfolio_inventory",
              "usd_denominated_settlement_asset_balance_total"
            ])
          },
          quantitySemantics: {
            kind: "sui_wallet_balance_snapshot",
            transactionReceiptProofAvailable: false
          },
          classifiedAssets: [],
          uninspectedAssetClasses: [
            { assetClass: "staked_or_locked_asset" },
            { assetClass: "deepbook_balance_manager_or_open_order" },
            { assetClass: "lp_vault_or_position" },
            { assetClass: "nft_or_object_asset" }
          ]
        }
      });
      const intentEvidence = await client.callTool({
        name: TOOL_NAMES.readPreviewIntentEvidence,
        arguments: {
          intentKind: "cover_payment_like_amount",
          denomination: "dollar",
          requiredDisplayAmount: "1"
        }
      });
      expect(textPayload(intentEvidence)).toMatchObject({
        ok: true,
        data: {
          status: "ok",
          fetchedAt: "2026-05-11T00:00:00.000Z",
          intent: {
            intentKind: "cover_payment_like_amount",
            denomination: "dollar",
            requiredDisplayAmount: "1"
          },
          userAnswerUse: {
            canAnswer: expect.arrayContaining(["usd_denominated_payment_shortfall"]),
            cannotAnswer: expect.arrayContaining(["settlement_token_selection", "route_dependent_payment_support"]),
            answerFields: expect.arrayContaining([
              "responseSummary",
              "responseSummary.amountsUsedForAnswer",
              "responseSummary.shortfallDisplayAmount"
            ]),
            conclusionRuleFields: expect.arrayContaining([
              "responseSummary.doNotCallQuoteToolsForThisQuestion",
              "responseSummary.doNotUseForConclusion",
              "responseSummary.excludedFromConclusion"
            ]),
            preconditionFields: expect.arrayContaining(["toolAvailability"]),
            diagnosticOnlyFields: expect.not.arrayContaining(["toolAvailability"])
          },
          toolAvailability: {
            statusTool: TOOL_NAMES.readGetServerStatus,
            packageName: PACKAGE_NAME,
            version: SERVER_VERSION,
            evidencePolicyVersion: EVIDENCE_POLICY.version,
            network: "mainnet",
            implementedToolsCount: Object.values(TOOL_NAMES).length,
            requiredTools: expect.arrayContaining([
              { name: TOOL_NAMES.readGetServerStatus, available: true },
              { name: TOOL_NAMES.readListSettlementAssetGroups, available: true },
              { name: TOOL_NAMES.readPreviewIntentEvidence, available: true }
            ]),
            missingRequiredTools: [],
            requiredToolsAvailable: true,
            unavailableReason: null
          },
          quantitySemantics: {
            kind: "sui_intent_evidence_report",
            transactionBuildingAvailable: false,
            signingReadinessAvailable: false,
            routeRecommendationAvailable: false
          },
          aggregate: {
            status: "available",
            requiredRawAmount: "1000000",
            currentRawAmount: "0",
            shortfallRawAmount: "1000000"
          },
          settlementAssetCoverage: {
            status: "shortfall_in_settlement_asset_balance",
            requiredDisplayAmount: "1",
            currentDisplayAmount: "0",
            shortfallDisplayAmount: "1"
          },
          responseEvidence: {
            mode: "settlement_asset_only",
            primaryEvidenceFields: ["responseSummary"],
            supportedResponseClaims: [
              "settlement_asset_coverage_status",
              "settlement_asset_shortfall",
              "required_user_choices",
              "unsupported_inferences"
            ]
          },
          responseSummary: {
            questionKind: "payment_coverage",
            conclusionKind: "shortfall_in_settlement_asset_balance",
            coverageBasis: "settlement_asset_wallet_balance_only",
            assetGroupId: "SUI_USD_SETTLEMENT_ASSETS",
            currentDisplayAmount: "0",
            requiredDisplayAmount: "1",
            shortfallDisplayAmount: "1",
            excludedFromConclusion: expect.arrayContaining([
              "separate_quote_tool_results",
              "assets_outside_settlement_group",
              "route_dependent_payment_support"
            ])
          },
          blockedReasons: [],
          candidateConversions: [],
          unsupportedClaims: expect.arrayContaining([
            "settlement_token_selection",
            "payment_execution_readiness",
            "signing_readiness"
          ])
        }
      });

      const inferredTargetEvidence = await client.callTool({
        name: TOOL_NAMES.readPreviewIntentEvidence,
        arguments: {
          intentKind: "cover_payment_like_amount",
          denomination: "dollar",
          requiredDisplayAmount: "1",
          targetAssetSymbol: "USDC"
        }
      });
      expect(textPayload(inferredTargetEvidence)).toMatchObject({
        ok: false,
        error: {
          kind: "input_invalid",
          details: { field: "targetAssetSelectionSource", requiredWith: "targetAssetSymbol" }
        }
      });

      const selectedTargetEvidence = await client.callTool({
        name: TOOL_NAMES.readPreviewIntentEvidence,
        arguments: {
          intentKind: "cover_payment_like_amount",
          denomination: "dollar",
          requiredDisplayAmount: "1",
          targetAssetSymbol: "USDC",
          targetAssetSelectionSource: "user_explicit"
        }
      });
      expect(textPayload(selectedTargetEvidence)).toMatchObject({
        ok: true,
        data: {
          intent: {
            targetAssetSymbol: "USDC",
            targetAssetSelectionSource: "user_explicit"
          },
          selectedTarget: {
            symbol: "USDC",
            selectionSource: "user_explicit",
            currentDisplayAmount: "0",
            shortfallDisplayAmount: "1"
          },
          responseEvidence: {
            mode: "selected_target_context",
            primaryEvidenceFields: [
              "responseSummary",
              "selectedTarget",
              "candidateConversions",
              "requiredUserChoices"
            ]
          }
        }
      });

      const balanceTotalIntentEvidence = await client.callTool({
        name: TOOL_NAMES.readPreviewIntentEvidence,
        arguments: {
          intentKind: "summarize_settlement_asset_group_balance",
          denomination: "dollar"
        }
      });
      expect(textPayload(balanceTotalIntentEvidence)).toMatchObject({
        ok: true,
        data: {
          status: "ok",
          intent: {
            intentKind: "summarize_settlement_asset_group_balance",
            denomination: "dollar"
          },
          aggregate: {
            status: "available",
            currentRawAmount: "0",
            currentDisplayAmount: "0"
          },
          settlementAssetCoverage: {
            status: "balance_total_only",
            currentDisplayAmount: "0"
          },
          responseEvidence: {
            mode: "settlement_asset_only",
            primaryEvidenceFields: ["responseSummary"],
            supportedResponseClaims: ["current_settlement_asset_total", "required_user_choices", "unsupported_inferences"]
          },
          responseSummary: {
            questionKind: "settlement_asset_group_balance_total",
            conclusionKind: "current_settlement_asset_total",
            coverageBasis: "settlement_asset_wallet_balance_only",
            currentDisplayAmount: "0",
            requiredDisplayAmount: null,
            shortfallDisplayAmount: null
          },
          requiredUserChoices: [],
          candidateConversions: []
        }
      });

      const quote = await client.callTool({
        name: TOOL_NAMES.readQuoteDeepbookAction,
        arguments: { poolKey: "DEEP_SUI", direction: "base_to_quote", amountRaw: "10" }
      });
      expect(JSON.parse((quote.content as Array<{ text?: string }>)[0]?.text ?? "")).toMatchObject({
        ok: true,
        data: {
          status: "ok",
          source: { method: "getQuoteQuantityOut" }
        }
      });

      const displayQuote = await client.callTool({
        name: TOOL_NAMES.readQuoteDeepbookDisplayAmount,
        arguments: { poolKey: "SUI_USDC", direction: "base_to_quote", amountDisplay: "10" }
      });
      const displayQuotePayload = textPayload(displayQuote) as { data: { quote: unknown } };
      expect(displayQuotePayload).toMatchObject({
        ok: true,
        data: {
          status: "ok",
          pool: { poolKey: "SUI_USDC", base: "SUI", quote: "USDC" },
          inputAmount: {
            display: "10",
            raw: "10000000000",
            asset: { symbol: "SUI", unitSource: DEEPBOOK_SCALAR_UNIT_SOURCE }
          },
          source: { method: "getQuoteQuantityOut" },
          userAnswerUse: {
            canAnswer: expect.arrayContaining(["indicative_deepbook_pool_quote_for_explicit_source_input"]),
            cannotAnswer: expect.arrayContaining(["payment_coverage", "payment_shortfall", "final_min_out"]),
            answerFields: expect.arrayContaining(["quote.quoteOut", "rawQuote.directionalOutput"]),
            followUp: {
              tool: TOOL_NAMES.readPreviewIntentEvidence,
              answerFields: ["responseSummary"]
            }
          },
          rawQuote: {
            kind: "deepbook_quote_raw_u64",
            sourceMoveFunction: "pool::get_quote_quantity_out",
            returnValueSourceMoveFunction: "pool::get_quantity_out",
            directionalOutput: { raw: "1000000", symbol: "USDC" },
            boundary: {
              outputBeforeSlippagePolicy: true,
              notFor: [
                "final_min_out",
                "transaction_building",
                "signing_data",
                "signing_readiness",
                "price_impact",
                "mid_price_slippage",
                "quote_vs_mid_slippage",
                "effective_price",
                "venue_comparison",
                "best_route",
                "route_recommendation",
                "fiat_usd_cash_out",
                "external_market_price_conversion",
                "external_market_lookup",
                "usd_peg_assumption",
                "bank_cash_out_estimate",
                "profit_or_pnl",
                "cost_basis"
              ]
            }
          },
          quantitySemantics: {
            kind: "deepbook_quote_display_amount",
            inputAmountKind: "display_source_amount_converted_to_raw_u64",
            allowedUse: "indicative_deepbook_pool_quote",
            rawAmountAvailable: true,
            rawEvidenceField: "rawQuote",
            paymentCoverageAvailable: false,
            shortfallContributionAvailable: false,
            routeDependentPaymentSupportAvailable: false,
            requiresIntentEvidenceForCoverage: true,
            canUseForPaymentAnswer: false,
            canUseForShortfallAnswer: false,
            doNotCombineWithPaymentAnswer: true,
            requiredPaymentAnswerTool: "read_preview_intent_evidence",
            paymentAnswerUseBlockedReason: "quote_output_is_price_reference_not_payment_answer",
            requiredPaymentAnswerField: "responseSummary",
            fiatUsdCashOutAvailable: false,
            externalMarketPriceConversionAvailable: false,
            externalMarketLookupAvailable: false,
            usdPegAssumptionAvailable: false,
            bankCashOutEstimateAvailable: false,
            profitAndLossAvailable: false,
            costBasisAvailable: false,
            priceImpactAvailable: false,
            midPriceSlippageAvailable: false,
            venueComparisonAvailable: false,
            routeRecommendationAvailable: false,
            notFor: [
              "signing",
              "funding",
              "payment_coverage",
              "shortfall_contribution",
              "route_dependent_payment_support",
              "route_liquidity",
              "min_out",
              "liquidity_verdict",
              "price_impact",
              "mid_price_slippage",
              "quote_vs_mid_slippage",
              "effective_price",
              "venue_comparison",
              "best_route",
              "route_recommendation",
              "transaction_building",
              "fiat_usd_cash_out",
              "external_market_price_conversion",
              "external_market_lookup",
              "usd_peg_assumption",
              "bank_cash_out_estimate",
              "profit_or_pnl",
              "cost_basis"
            ]
          }
        }
      });
      expect(displayQuotePayload.data.quote).toEqual({ baseOut: "0", quoteOut: "1", deepRequired: "0" });
      expect(displayQuotePayload.data.quote).not.toHaveProperty("baseQuantity");
      expect(displayQuotePayload.data.quote).not.toHaveProperty("quoteQuantity");

      const deepbookAccountDiscovery = await client.callTool({
        name: TOOL_NAMES.readSummarizeDeepbookAccountInventory,
        arguments: {}
      });
      expect(textPayload(deepbookAccountDiscovery)).toMatchObject({
        ok: true,
        data: {
          status: "ok",
          detailStatus: "manager_discovery_only",
          account: walletAccount,
          managerAddresses: [deepbookManagerAddress],
          source: { methods: ["getBalanceManagerIds"] },
          userAnswerUse: {
            canAnswer: ["active_account_deepbook_balance_manager_discovery"],
            cannotAnswer: expect.arrayContaining(["deepbook_pool_account_inventory_when_detailStatus_is_not_available"]),
            preconditionFields: ["detailStatus"],
            answerFields: expect.arrayContaining(["managerAddresses", "detailStatus"])
          }
        }
      });

      const deepbookAccountDetail = await client.callTool({
        name: TOOL_NAMES.readSummarizeDeepbookAccountInventory,
        arguments: { poolKey: "SUI_USDC", managerAddress: deepbookManagerAddress }
      });
      const deepbookAccountDetailPayload = textPayload(deepbookAccountDetail) as {
        data: { userAnswerUse: { cannotAnswer: string[] } };
      };
      expect(deepbookAccountDetailPayload).toMatchObject({
        ok: true,
        data: {
          status: "ok",
          detailStatus: "available",
          userAnswerUse: {
            canAnswer: expect.arrayContaining(["deepbook_pool_account_inventory_when_pool_and_manager_are_supplied"]),
            preconditionFields: ["detailStatus"],
            cannotAnswer: expect.arrayContaining(["current_wallet_coin_balance", "funding_source"]),
            answerFields: expect.arrayContaining(["accountSummary", "lockedBalances"]),
            followUp: {
              tool: TOOL_NAMES.readSummarizeWalletAssets,
              answerFields: ["balances"]
            }
          },
          quantitySemantics: {
            kind: "deepbook_display_number",
            rawAmountAvailable: false,
            notFor: ["signing", "funding", "route_liquidity", "withdrawal_readiness", "transaction_building"]
          },
          accountSummary: {
            epoch: "42",
            settledBalances: { base: 4, quote: 5, deep: 6 },
            owedBalances: { base: 7, quote: 8, deep: 9 },
            unclaimedRebates: { base: 1, quote: 2, deep: 3 }
          },
          lockedBalances: { base: 10, quote: 11, deep: 12 },
          openOrderIds: ["100", "101"],
          openOrderCount: 2,
          openOrderIdsTruncated: false
        }
      });
      expect(deepbookAccountDetailPayload.data.userAnswerUse.cannotAnswer).not.toContain(
        "deepbook_pool_account_inventory_when_detailStatus_is_not_available"
      );

      const tokens = await client.callTool({ name: TOOL_NAMES.readListDeepbookTokens });
      expect(textPayload(tokens)).toMatchObject({
        ok: true,
        data: {
          source: "@mysten/deepbook-v3 mainnetCoins",
          tokens: expect.arrayContaining([
            expect.objectContaining({ symbol: "SUI", poolKeys: expect.arrayContaining(["SUI_USDC"]) }),
            expect.objectContaining({ symbol: "USDC" }),
            expect.objectContaining({ symbol: "DEEP" })
          ])
        }
      });

      const midPrice = await client.callTool({
        name: TOOL_NAMES.readGetDeepbookMidPrice,
        arguments: { poolKey: "SUI_USDC" }
      });
      expect(textPayload(midPrice)).toMatchObject({
        ok: true,
        data: {
          status: "ok",
          poolKey: "SUI_USDC",
          base: "SUI",
          quote: "USDC",
          priceDirection: "quote_per_base",
          priceType: "deepbook_mid_price",
          source: {
            method: "midPrice",
            precision: "deepbook_v3_to_fixed_9_js_number"
          },
          userAnswerUse: {
            canAnswer: ["deepbook_pool_mid_price_context"],
            cannotAnswer: expect.arrayContaining([
              "payment_coverage_or_shortfall",
              "price_impact",
              "transaction_building",
              "signing_data_or_readiness"
            ]),
            answerFields: expect.arrayContaining(["price", "fetchedAt"]),
            followUp: {
              tool: TOOL_NAMES.readPreviewIntentEvidence,
              answerFields: ["responseSummary"]
            }
          },
          priceSemantics: {
            kind: "deepbook_mid_price_snapshot",
            externalMarketLookupAvailable: false,
            usdPegAssumptionAvailable: false,
            notFor: expect.arrayContaining([
              "price_impact",
              "venue_comparison",
              "fiat_usd_cash_out",
              "external_market_lookup",
              "usd_peg_assumption",
              "transaction_building",
              "signing_data",
              "signing_readiness"
            ])
          }
        }
      });

      observation = officialSource("pool_registry").fetchedAt;
      const priceHistory = await client.callTool({
        name: TOOL_NAMES.readGetDeepbookUsdcPriceHistory,
        arguments: {
          poolName: "SUI_USDC",
          start: "2026-06-26T19:40:00.000Z",
          end: "2026-06-26T20:10:00.000Z"
        }
      });
      expect(textPayload(priceHistory)).toMatchObject({
        ok: true,
        data: {
          status: "ok",
          requested: {
            selector: { kind: "pool_name", value: "SUI_USDC" },
            range: {
              start: "2026-06-26T19:40:00.000Z",
              end: "2026-06-26T20:10:00.000Z",
              timeZone: "UTC",
              interval: "15m",
              intervalDurationMs: 900000,
              maxBars: 1008,
              requestedCandleSlots: 2
            }
          },
          pair: {
            poolName: "SUI_USDC",
            quoteAsset: {
              symbol: "USDC",
              coinType: DEEPBOOK_CANDLE_CANONICAL_USDC_COIN_TYPE,
              decimals: 6
            },
            priceConvention: "USDC_PER_BASE"
          },
          candleAvailability: "available",
          barCount: 2,
          source: {
            kind: DEEPBOOK_CANDLE_SOURCE_BASE.kind,
            baseUrl: "https://deepbook-indexer.mainnet.mystenlabs.com",
            poolList: {
              url: "https://deepbook-indexer.mainnet.mystenlabs.com/get_pools"
            },
            candles: {
              poolName: "SUI_USDC",
              interval: "15m"
            },
            chainRecomputedBySuiMcp: true
          },
          userAnswerUse: {
            canAnswer: expect.arrayContaining([DEEPBOOK_ANSWER_USE.poolUsdcCandleHistory]),
            cannotAnswer: expect.arrayContaining([
              "fiat_usd_cash_out",
              "usd_peg_assumption",
              "signing_data_or_readiness"
            ]),
            answerFields: expect.arrayContaining(["bars", "source.candles", "responseSummary"])
          },
          quantitySemantics: {
            kind: "deepbook_pool_fill_candles",
            allowedUse: DEEPBOOK_ANSWER_USE.poolUsdcCandleHistory,
            source: DEEPBOOK_CANDLE_SOURCE_BASE.kind,
            quoteAsset: "USDC",
            priceConvention: "USDC_PER_BASE",
            usdcIsFiatUsd: false,
            usdPegGuaranteeAvailable: false,
            chainRecomputedBySuiMcp: true,
            liveQuoteAvailable: false,
            historicalMidPriceAvailable: false,
            routeRecommendationAvailable: false,
            transactionBuildingAvailable: false,
            signingReadinessAvailable: false,
            profitAndLossAvailable: false,
            costBasisAvailable: false,
            notFor: expect.arrayContaining([
              "fiat_usd_cash_out",
              "usd_peg_assumption",
              "historical_mid_price",
              "live_quote",
              "route_recommendation",
              "best_route",
              "transaction_building",
              "signing_data",
              "signing_readiness",
              "profit_or_pnl",
              "cost_basis"
            ])
          },
          responseSummary: {
            sourceStatement: DEEPBOOK_CANDLE_RESPONSE_TEXT.sourceStatement,
            usdcDisclaimer: DEEPBOOK_CANDLE_RESPONSE_TEXT.usdcDisclaimer,
            candleMeaning: "Each candle aggregates finalized DeepBook fills for the identified Sui mainnet pool and UTC interval.",
            excludedFromConclusion: expect.arrayContaining(["fiat_usd_cash_out", "usd_peg_assumption"])
          },
          unsupportedClaims: expect.arrayContaining([
            "fiat_usd_cash_out",
            "usd_peg_assumption",
            "route_recommendation",
            "best_route",
            "transaction_building",
            "signing_readiness",
            "profit_or_pnl",
            "cost_basis",
          ])
        }
      });
      const priceHistoryPayload = textPayload(priceHistory) as {
        data: {
          bars: Array<{ start: string; open: string }>;
        };
      };
      expect(priceHistoryPayload.data.bars[0]).toMatchObject({
        start: "2026-06-26T19:45:00.000Z",
        open: "0.69846"
      });

      const priceAtTime = await client.callTool({
        name: TOOL_NAMES.readGetDeepbookUsdcPriceAtTime,
        arguments: {
          poolName: "SUI_USDC",
          targetTime: "2026-06-26T16:55:00.000Z"
        }
      });
      expect(textPayload(priceAtTime)).toMatchObject({
        ok: true,
        data: {
          status: "ok",
          target: {
            targetTime: "2026-06-26T16:55:00.000Z",
            searchWindow: { maxDistanceMinutes: 360 }
          },
          pair: { poolName: "SUI_USDC", priceConvention: "USDC_PER_BASE" },
          match: {
            kind: "exact_bucket",
            distanceMinutes: 0,
            representativePrice: {
              field: "matchedCandle.close",
              value: "0.69316",
              quoteAsset: "USDC",
              baseAssetSymbol: "SUI",
              priceConvention: "USDC_PER_BASE"
            }
          },
          matchedCandle: {
            start: "2026-06-26T16:45:00.000Z",
            end: "2026-06-26T17:00:00.000Z",
            close: "0.69316"
          },
          userAnswerUse: {
            canAnswer: expect.arrayContaining(["representative_close_price_for_the_matched_candle"]),
            cannotAnswer: expect.arrayContaining(["global_market_price", "profit_or_pnl", "signing_data_or_readiness"]),
            answerFields: expect.arrayContaining(["match.representativePrice", "matchedCandle.close", "responseSummary"])
          },
          quantitySemantics: {
            kind: "deepbook_pool_fill_candles",
            usdcIsFiatUsd: false,
            chainRecomputedBySuiMcp: true,
            liveQuoteAvailable: false,
            globalMarketPriceAvailable: false
          },
          responseSummary: {
            usdcDisclaimer: DEEPBOOK_CANDLE_RESPONSE_TEXT.usdcDisclaimer
          },
          unsupportedClaims: expect.arrayContaining(["fiat_usd_cash_out", "usd_peg_assumption"])
        }
      });

      const orderbook = await client.callTool({
        name: TOOL_NAMES.readInspectDeepbookOrderbook,
        arguments: { poolKey: "DEEP_SUI", ticks: 5 }
      });
      expect(JSON.parse((orderbook.content as Array<{ text?: string }>)[0]?.text ?? "")).toMatchObject({
        ok: true,
        data: {
          status: "ok",
          userAnswerUse: {
            canAnswer: expect.arrayContaining(["deepbook_pool_orderbook_context_at_fetchedAt"]),
            cannotAnswer: expect.arrayContaining(["indicative_quote_for_a_source_amount"]),
            answerFields: expect.arrayContaining(["level2TicksFromMid"])
          },
          source: { methods: ["midPrice", "poolBookParams", "getLevel2TicksFromMid"] }
        }
      });
    } finally {
      await server.close();
    }
    }); } finally { walletFixture.close(); }
  });

  it("fails DeepBook token listing closed when pinned scalar metadata is invalid", async () => {
    const { client, server } = await connectTestClient({
      readService: createTestReadService({ deepbookCoins: deepbookCoinsWithInvalidSuiScalar() })
    });
    try {
      const result = await client.callTool({ name: TOOL_NAMES.readListDeepbookTokens });
      expect(textPayload(result)).toMatchObject({
        ok: false,
        error: {
          kind: "registry_miss",
          details: {
            symbol: "SUI",
            scalar: 12
          }
        }
      });
    } finally {
      await server.close();
    }
  });

  it("maps DeepBook mid-price read failures through MCP", async () => {
    const unavailableClient = await connectTestClient({
      readService: createTestReadService({
        deepbook: {
          async midPrice() {
            return 0;
          }
        }
      })
    });
    try {
      const unavailable = await unavailableClient.client.callTool({
        name: TOOL_NAMES.readGetDeepbookMidPrice,
        arguments: { poolKey: "SUI_USDC" }
      });
      expect(textPayload(unavailable)).toMatchObject({
        ok: false,
        error: {
          kind: "quote_unavailable",
          details: { poolKey: "SUI_USDC", source: "midPrice" }
        }
      });

      // The orderbook read keeps the levels it did receive and names no price.
      const book = textPayload(await unavailableClient.client.callTool({
        name: TOOL_NAMES.readInspectDeepbookOrderbook,
        arguments: { poolKey: "SUI_USDC", ticks: 5 }
      })) as { ok: boolean; data: { level2TicksFromMid: unknown; userAnswerUse: { canAnswer: string[]; answerFields: string[] } } };
      expect(book).toMatchObject({ ok: true, data: { level2TicksFromMid: { bid_prices: [1], ask_prices: [3] } } });
      expect(book.data).not.toHaveProperty("midPrice");
      expect(book.data.userAnswerUse.canAnswer).toEqual(["deepbook_pool_orderbook_context_at_fetchedAt"]);
      expect(book.data.userAnswerUse.answerFields).not.toContain("midPrice");

      const unknown = await unavailableClient.client.callTool({
        name: TOOL_NAMES.readGetDeepbookMidPrice,
        arguments: { poolKey: "UNKNOWN_POOL" }
      });
      expect(textPayload(unknown)).toMatchObject({
        ok: false,
        error: {
          kind: "registry_miss",
          details: { poolKey: "UNKNOWN_POOL" }
        }
      });
    } finally {
      await unavailableClient.server.close();
    }

    const internalErrorClient = await connectTestClient({
      readService: createTestReadService({
        deepbook: {
          async midPrice() {
            throw new Error("network down");
          }
        }
      })
    });
    try {
      const failed = await internalErrorClient.client.callTool({
        name: TOOL_NAMES.readGetDeepbookMidPrice,
        arguments: { poolKey: "SUI_USDC" }
      });
      expect(textPayload(failed)).toMatchObject({
        ok: false,
        error: {
          kind: "internal_error",
          details: { message: "Read service call failed" }
        }
      });
    } finally {
      await internalErrorClient.server.close();
    }
  });

  it("maps DeepBook display quote read failures through MCP without active account context", async () => {
    const { client, server } = await connectTestClient();
    try {
      const unknown = await client.callTool({
        name: TOOL_NAMES.readQuoteDeepbookDisplayAmount,
        arguments: { poolKey: "UNKNOWN_POOL", direction: "base_to_quote", amountDisplay: "10" }
      });
      expect(textPayload(unknown)).toMatchObject({
        ok: false,
        error: {
          kind: "registry_miss",
          details: { poolKey: "UNKNOWN_POOL" }
        }
      });

      const invalidAmount = await client.callTool({
        name: TOOL_NAMES.readQuoteDeepbookDisplayAmount,
        arguments: { poolKey: "SUI_USDC", direction: "base_to_quote", amountDisplay: "0" }
      });
      expect(textPayload(invalidAmount)).toMatchObject({
        ok: false,
        error: {
          kind: "input_invalid",
          details: { field: "amountDisplay" }
        }
      });
    } finally {
      await server.close();
    }
  });

  it("exposes local review activity read tools through MCP", async () => {
    const { client, server, sessions, activityStore } = await connectTestClient();
    try {
      const tools = await client.listTools();
      const toolNames = tools.tools.map((tool) => tool.name);
      expect(toolNames).toEqual(
        expect.arrayContaining([
          TOOL_NAMES.readListReviewActivity,
          TOOL_NAMES.readSummarizeReviewFunnel,
          TOOL_NAMES.readGetReviewSessionDetail
        ])
      );
      const reviewActivityToolNames = new Set<string>([
        TOOL_NAMES.readListReviewActivity,
        TOOL_NAMES.readSummarizeReviewFunnel,
        TOOL_NAMES.readGetReviewSessionDetail
      ]);
      for (const tool of tools.tools.filter((item) => reviewActivityToolNames.has(item.name))) {
        expect(tool.description).not.toMatch(/must|should|always/i);
      }

      const noActive = await client.callTool({ name: TOOL_NAMES.readListReviewActivity, arguments: {} });
      expect(textPayload(noActive)).toMatchObject({
        ok: false,
        error: { kind: "active_account_not_set" }
      });
      await seedCurrentReadAccount(activityStore, walletAccount, new Date("2026-05-11T00:00:03.000Z"));
      const { session: reviewSession } = await sessions.createReviewSession([reviewPlan], new Date("2026-05-11T00:01:00.000Z"));
      await sessions.recordWalletConnected(reviewSession.id, walletAccount, new Date("2026-05-11T00:01:02.000Z"));
      const reviewState: ReviewState = {
        reviewSessionId: reviewSession.id,
        planId: reviewPlan.id,
        account: walletAccount,
        status: "ready_for_wallet_review",
        checks: [],
        updatedAt: "2026-05-11T00:01:03.000Z"
      };
      await sessions.recordReviewState(reviewSession.id, reviewState, new Date("2026-05-11T00:01:03.000Z"));

      const list = await client.callTool({ name: TOOL_NAMES.readListReviewActivity, arguments: {} });
      expect(textPayload(list)).toMatchObject({
        ok: true,
        data: {
          dataScope: {
            account: walletAccount,
            recordCount: 1
          },
          accountSource: "active_account_context",
          userAnswerUse: {
            canAnswer: expect.arrayContaining(["local_review_session_rows_for_the_selected_account"]),
            cannotAnswer: expect.arrayContaining(["sui_wallet_transaction_history", "signing_data_or_readiness"]),
            answerFields: expect.arrayContaining(["activities[].reviewStatus"]),
            followUp: {
              tool: TOOL_NAMES.readGetReviewSessionDetail,
              inputFields: ["activities[].reviewSessionId", "activities[].account"],
              answerFields: ["session", "planJson", "intentJson", "stateSnapshots", "transitions", "requests"]
            }
          },
          lowSampleWarning: true,
          lowSampleThreshold: 5,
          activities: [
            {
              reviewSessionId: reviewSession.id,
              reviewStatus: "ready_for_wallet_review",
              snapshotCount: 1
            }
          ]
        }
      });

      const summary = await client.callTool({
        name: TOOL_NAMES.readSummarizeReviewFunnel,
        arguments: { account: walletAccount.toUpperCase() }
      });
      expect(textPayload(summary)).toMatchObject({
        ok: true,
        data: {
          accountSource: "explicit_filter",
          userAnswerUse: {
            canAnswer: expect.arrayContaining(["local_review_lifecycle_counts_for_the_selected_account"]),
            answerFields: ["summary"]
          },
          dataScope: {
            account: walletAccount,
            recordCount: 1
          },
          summary: {
            total: 1,
            opened: 0,
            walletConnected: 1,
            stateComputed: 1
          }
        }
      });

      const detail = await client.callTool({
        name: TOOL_NAMES.readGetReviewSessionDetail,
        arguments: { reviewSessionId: reviewSession.id }
      });
      expect(textPayload(detail)).toMatchObject({
        ok: true,
        data: {
          dataScope: {
            account: walletAccount,
            recordCount: 1
          },
          lowSampleWarning: true,
          userAnswerUse: {
            canAnswer: expect.arrayContaining(["stored_local_review_session_plan_and_lifecycle_detail"]),
            cannotAnswer: expect.arrayContaining([
              "chain_execution_result_without_execution_field",
              "transaction_execution_guarantee",
              "signing_data_or_readiness"
            ]),
            answerFields: expect.arrayContaining(["stateSnapshots", "transitions"]),
            followUp: {
              tool: TOOL_NAMES.sessionGetReviewStatus,
              inputFields: ["session.reviewSessionId"],
              answerFields: ["status", "pollingStatus", "reviewState"]
            }
          },
          session: {
            reviewSessionId: reviewSession.id,
            planId: reviewPlan.id
          },
          intentJson: {
            from: "SUI",
            to: "USDC",
            amount: "1"
          },
          truncated: {
            activities: false,
            snapshots: false,
            transitions: false
          }
        }
      });
    } finally {
      await server.close();
    }
  });

  it("exposes user-requested Sui activity tools without claiming complete wallet history", async () => {
    const { client, server, activityStore } = await connectTestClient();
    try {
      const tools = await client.listTools();
      const toolNames = tools.tools.map((tool) => tool.name);
      expect(toolNames).toEqual(
        expect.arrayContaining([
          TOOL_NAMES.readInspectSuiTransaction,
          TOOL_NAMES.readScanSuiAccountActivity,
          TOOL_NAMES.readSummarizeSuiActivityScan,
          TOOL_NAMES.readScanSuiFunctionActivity,
          TOOL_NAMES.readSummarizeSuiFunctionActivityScan,
          TOOL_NAMES.readSummarizeSuiAccountActivity,
          TOOL_NAMES.readGetAccountAssetTimeline
        ])
      );
      const activityToolNames = new Set<string>([
        TOOL_NAMES.readInspectSuiTransaction,
        TOOL_NAMES.readScanSuiAccountActivity,
        TOOL_NAMES.readSummarizeSuiActivityScan,
        TOOL_NAMES.readScanSuiFunctionActivity,
        TOOL_NAMES.readSummarizeSuiFunctionActivityScan,
        TOOL_NAMES.readSummarizeSuiAccountActivity,
        TOOL_NAMES.readGetAccountAssetTimeline
      ]);
      for (const tool of tools.tools.filter((item) => activityToolNames.has(item.name))) {
        expect(tool.description).not.toMatch(/must|should|always/i);
        expect(tool.description).not.toMatch(/signing|transaction building|route recommendation/i);
      }
      const storedSummaryTool = tools.tools.find((tool) => tool.name === TOOL_NAMES.readSummarizeSuiAccountActivity);
      expect(JSON.stringify(storedSummaryTool?.inputSchema)).not.toMatch(/kind|function|functionScan/);
      expect(tools.tools.find((tool) => tool.name === TOOL_NAMES.readScanSuiAccountActivity)?.description)
        .toMatch(/requested-account facts/);
      expect(tools.tools.find((tool) => tool.name === TOOL_NAMES.readSummarizeSuiActivityScan)?.description)
        .toMatch(/requested-account facts/);

      await seedCurrentReadAccount(activityStore, walletAccount, new Date("2026-05-11T00:00:00.000Z"));
      const digestLookup = await client.callTool({
        name: TOOL_NAMES.readInspectSuiTransaction,
        arguments: { digest: "5".repeat(44) }
      });
      expect(textPayload(digestLookup)).toMatchObject({
        ok: true,
        data: {
          source: {
            transport: "graphql",
            method: "Query.transaction"
          },
          userAnswerUse: {
            canAnswer: expect.arrayContaining(["one_sui_transaction_digest_status_and_context"]),
            cannotAnswer: expect.arrayContaining(["complete_wallet_history", "profit_or_pnl"]),
            answerFields: expect.arrayContaining(["transaction.requestedAccountEffect", "transaction.details"])
          },
          quantitySemantics: {
            kind: "sui_activity_raw_amounts",
            displayConversionRequires: "verified_coin_metadata_decimals",
            notFor: expect.arrayContaining(["display_conversion_without_verified_decimals", "profit_or_pnl"])
          },
          transaction: {
            digest: "5".repeat(44),
            sender: walletAccount,
            requestedAccountEffect: {
              account: walletAccount,
              scope: "requested_account",
              role: "sender",
              sentByAccount: true,
              balanceChangeEvidence: "account_balance_changes_returned",
              accountBalanceChangeInferencePolicy: "use_returned_account_balance_changes",
              balanceChangeCompleteness: "complete",
              balanceChanges: [
                {
                  index: 0,
                  coinType: "0x2::sui::SUI",
                  amountRaw: "-1000",
                  direction: "decrease"
                }
              ],
              coinFlows: [{ coinType: "0x2::sui::SUI", increaseRaw: "0", decreaseRaw: "1000", netRaw: "-1000" }],
              limitations: []
            },
            compact: {
              factScope: "transaction",
              requestedAccountScoped: false,
              moveCallTargets: [`${cetusPackage}::pool::swap`],
              balanceChanges: [{ coinType: "0x2::sui::SUI", amountRaw: "-1000", direction: "decrease" }],
              objectChangeCounts: { created: 0, mutated: 0, deleted: 0 },
              eventTypes: [],
              gasNetCostRaw: "115",
              detailTruncated: false,
              protocolMatches: [
                expect.objectContaining({
                  protocolId: "cetus-clmm",
                  declaredAction: "swap",
                  matchBasis: "direct_move_call"
                })
              ]
            },
            details: {
              moveCalls: [{ target: `${cetusPackage}::pool::swap` }],
              balanceChanges: [{ owner: walletAccount, amountRaw: "-1000" }],
              gas: { netGasCostRaw: "115" }
            }
          },
          persistence: {
            stored: true,
            account: walletAccount,
            relationship: "sent"
          }
        }
      });

      const scan = await client.callTool({
        name: TOOL_NAMES.readScanSuiAccountActivity,
        arguments: { relationship: "affected" }
      });
      const scanText = (scan.content as Array<{ text?: string }>)[0]?.text ?? "";
      expect(scanText.indexOf('"requestedAccountTransactionFacts"')).toBeGreaterThan(-1);
      expect(scanText.indexOf('"requestedAccountTransactionFacts"')).toBeLessThan(
        scanText.indexOf('"transactions"')
      );
      const scanTransactionsIndex = scanText.indexOf('"transactions"');
      const scanRowRequestedAccountEffectIndex = scanText.indexOf(
        '"requestedAccountEffect"',
        scanTransactionsIndex
      );
      expect(scanRowRequestedAccountEffectIndex).toBeGreaterThan(scanTransactionsIndex);
      expect(scanText).not.toContain('"details"');
      expect(scanText).not.toContain('"compact"');
      expect(textPayload(scan)).toMatchObject({
        ok: true,
        data: {
          account: walletAccount,
          accountKnown: true,
          relationship: "affected",
          userAnswerUse: {
            canAnswer: expect.arrayContaining(["bounded_requested_account_activity_page"]),
            cannotAnswer: expect.arrayContaining(["complete_wallet_history", "profit_or_pnl"]),
            answerFields: expect.arrayContaining(["requestedAccountTransactionFacts"]),
            followUp: {
              tool: TOOL_NAMES.readInspectSuiTransaction,
              inputFields: ["transactions[].detailLookup.digest", "transactions[].detailLookup.account"],
              answerFields: ["transaction"]
            }
          },
          requestedAccount: {
            account: walletAccount,
            relationship: "affected",
            sentCount: 1,
            affectedOnlyCount: 0,
            balanceChangeCompleteness: "complete",
            coinFlows: [
              {
                coinType: "0x2::sui::SUI",
                increaseRaw: "0",
                decreaseRaw: "1000",
                netRaw: "-1000",
                transactionCount: 1
              }
            ]
          },
          quantitySemantics: {
            kind: "sui_activity_raw_amounts",
            displayConversionRequires: "verified_coin_metadata_decimals",
            notFor: expect.arrayContaining(["display_conversion_without_verified_decimals", "profit_or_pnl"])
          },
          requestedAccountTransactionFacts: [
            {
              digest: "5".repeat(44),
              requestedAccount: walletAccount,
              accountScope: "requested_account",
              accountRole: "sender",
              sentByAccount: true,
              accountBalanceChangeEvidence: "account_balance_changes_returned",
              accountBalanceChangeInferencePolicy: "use_returned_account_balance_changes",
              accountBalanceChangeCompleteness: "complete",
              accountBalanceChanges: [
                {
                  index: 0,
                  coinType: "0x2::sui::SUI",
                  amountRaw: "-1000",
                  direction: "decrease"
                }
              ],
              accountCoinFlows: [
                {
                  coinType: "0x2::sui::SUI",
                  increaseRaw: "0",
                  decreaseRaw: "1000",
                  netRaw: "-1000"
                }
              ],
              accountEffectLimitations: [],
              requestedAccountEffect: {
                account: walletAccount,
                scope: "requested_account",
                role: "sender",
                sentByAccount: true,
                balanceChangeEvidence: "account_balance_changes_returned",
                accountBalanceChangeInferencePolicy: "use_returned_account_balance_changes",
                balanceChangeCompleteness: "complete",
                balanceChanges: [
                  {
                    index: 0,
                    coinType: "0x2::sui::SUI",
                    amountRaw: "-1000",
                    direction: "decrease"
                  }
                ],
                coinFlows: [{ coinType: "0x2::sui::SUI", increaseRaw: "0", decreaseRaw: "1000", netRaw: "-1000" }],
                limitations: []
              },
              transactionContext: expect.objectContaining({
                factScope: "transaction",
                requestedAccountScoped: false,
                moveCallTargets: [`${cetusPackage}::pool::swap`],
                objectChangeCounts: { created: 0, mutated: 0, deleted: 0 },
                gasNetCostRaw: "115",
                detailTruncated: false
              }),
              detailLookup: {
                tool: TOOL_NAMES.readInspectSuiTransaction,
                digest: "5".repeat(44),
                account: walletAccount
              }
            }
          ],
          windowComplete: null,
          transactions: [
            expect.objectContaining({
              digest: "5".repeat(44),
              requestedAccountEffect: {
                account: walletAccount,
                scope: "requested_account",
                role: "sender",
                sentByAccount: true,
                balanceChangeEvidence: "account_balance_changes_returned",
                accountBalanceChangeInferencePolicy: "use_returned_account_balance_changes",
                balanceChangeCompleteness: "complete",
                balanceChanges: [
                  {
                    index: 0,
                    coinType: "0x2::sui::SUI",
                    amountRaw: "-1000",
                    direction: "decrease"
                  }
                ],
                coinFlows: [{ coinType: "0x2::sui::SUI", increaseRaw: "0", decreaseRaw: "1000", netRaw: "-1000" }],
                limitations: []
              },
              transactionContext: expect.objectContaining({
                factScope: "transaction",
                requestedAccountScoped: false,
                moveCallTargets: [`${cetusPackage}::pool::swap`],
                protocolMatches: [
                  expect.objectContaining({
                    protocolId: "cetus-clmm",
                    declaredAction: "swap",
                    matchBasis: "direct_move_call"
                  })
                ]
              })
            })
          ],
          persistence: {
            stored: true,
            scan: {
              account: walletAccount,
              relationship: "affected",
              storedCount: 1
            }
          }
        }
      });
      const scanPayload = textPayload(scan) as { data: { transactions: Array<Record<string, unknown>> } };
      expect(scanPayload.data.transactions[0]).not.toHaveProperty("details");
      expect(scanPayload.data.transactions[0]).not.toHaveProperty("compact");
      expect(scanPayload.data.transactions[0]?.transactionContext).not.toHaveProperty("balanceChanges");

      const scanSummary = await client.callTool({
        name: TOOL_NAMES.readSummarizeSuiActivityScan,
        arguments: { relationship: "affected" }
      });
      const scanSummaryText = (scanSummary.content as Array<{ text?: string }>)[0]?.text ?? "";
      expect(scanSummaryText.indexOf('"requestedAccountTransactionFacts"')).toBeGreaterThan(-1);
      expect(scanSummaryText.indexOf('"requestedAccountTransactionFacts"')).toBeLessThan(
        scanSummaryText.indexOf('"transactions"')
      );
      const scanSummaryPayload = textPayload(scanSummary) as { data: { transactions: Array<Record<string, unknown>> } };
      expect(scanSummaryPayload).toMatchObject({
        ok: true,
        data: {
          account: walletAccount,
          accountKnown: true,
          relationship: "affected",
          userAnswerUse: {
            canAnswer: expect.arrayContaining(["deterministic_summary_over_returned_normalized_rows"]),
            answerFields: expect.arrayContaining(["analysis", "requestedAccountTransactionFacts"])
          },
          requestedAccount: {
            account: walletAccount,
            relationship: "affected",
            sentCount: 1,
            affectedOnlyCount: 0,
            balanceChangeCompleteness: "complete",
            coinFlows: [
              {
                coinType: "0x2::sui::SUI",
                increaseRaw: "0",
                decreaseRaw: "1000",
                netRaw: "-1000",
                transactionCount: 1
              }
            ]
          },
          requestedAccountTransactionFacts: [
            expect.objectContaining({
              digest: "5".repeat(44),
              accountBalanceChangeEvidence: "account_balance_changes_returned",
              accountBalanceChangeInferencePolicy: "use_returned_account_balance_changes",
              accountBalanceChangeCompleteness: "complete",
              accountBalanceChanges: [
                {
                  index: 0,
                  coinType: "0x2::sui::SUI",
                  amountRaw: "-1000",
                  direction: "decrease"
                }
              ],
              accountCoinFlows: [
                { coinType: "0x2::sui::SUI", increaseRaw: "0", decreaseRaw: "1000", netRaw: "-1000" }
              ],
              requestedAccountEffect: expect.objectContaining({
                scope: "requested_account",
                role: "sender",
                balanceChangeEvidence: "account_balance_changes_returned",
                accountBalanceChangeInferencePolicy: "use_returned_account_balance_changes",
                coinFlows: [{ coinType: "0x2::sui::SUI", increaseRaw: "0", decreaseRaw: "1000", netRaw: "-1000" }]
              }),
              transactionContext: expect.objectContaining({
                factScope: "transaction",
                requestedAccountScoped: false,
                moveCallTargets: [`${cetusPackage}::pool::swap`],
                detailTruncated: false
              }),
              detailLookup: {
                tool: TOOL_NAMES.readInspectSuiTransaction,
                digest: "5".repeat(44),
                account: walletAccount
              }
            })
          ],
          analysis: {
            overview: {
              transactionCount: 1,
              analyzedTransactionCount: 1,
              statusCounts: { success: 1, failure: 0, unknown: 0 },
              relationshipCounts: { affected: 1, sent: 0 }
            },
            moveCallTargets: [{ target: `${cetusPackage}::pool::swap`, count: 1 }],
            protocols: [{ protocolId: "cetus-clmm", displayName: "Cetus CLMM", count: 1 }],
            coinFlows: [
              {
                coinType: "0x2::sui::SUI",
                increaseRaw: "0",
                decreaseRaw: "1000",
                netRaw: "-1000",
                transactionCount: 1
              }
            ],
            gas: {
              transactionCount: 1,
              netGasCostRaw: "115",
              netGasCost: expect.objectContaining({
                netCostRaw: "115",
                display: "0.000000115",
                displayUnit: "SUI"
              })
            },
            limitations: expect.arrayContaining(["window_latest_only"])
          },
          transactions: [
            expect.objectContaining({
              digest: "5".repeat(44),
              requestedAccountEffect: {
                account: walletAccount,
                scope: "requested_account",
                role: "sender",
                sentByAccount: true,
                balanceChangeEvidence: "account_balance_changes_returned",
                accountBalanceChangeInferencePolicy: "use_returned_account_balance_changes",
                balanceChangeCompleteness: "complete",
                balanceChanges: [
                  {
                    index: 0,
                    coinType: "0x2::sui::SUI",
                    amountRaw: "-1000",
                    direction: "decrease"
                  }
                ],
                coinFlows: [{ coinType: "0x2::sui::SUI", increaseRaw: "0", decreaseRaw: "1000", netRaw: "-1000" }],
                limitations: []
              },
              transactionContext: expect.objectContaining({
                factScope: "transaction",
                requestedAccountScoped: false,
                protocolMatches: [
                  expect.objectContaining({
                    protocolId: "cetus-clmm"
                  })
                ]
              }),
              detailLookup: {
                tool: TOOL_NAMES.readInspectSuiTransaction,
                digest: "5".repeat(44),
                account: walletAccount
              }
            })
          ],
          persistence: {
            stored: true
          }
        }
      });
      expect(scanSummaryPayload.data.transactions[0]).not.toHaveProperty("details");
      expect(scanSummaryPayload.data.transactions[0]).not.toHaveProperty("compact");
      expect(scanSummaryPayload.data.transactions[0]?.transactionContext).not.toHaveProperty("balanceChanges");

      const functionScan = await client.callTool({
        name: TOOL_NAMES.readScanSuiFunctionActivity,
        arguments: { function: `${cetusPackage}::pool::swap` }
      });
      expect(textPayload(functionScan)).toMatchObject({
        ok: true,
        data: {
          account: walletAccount,
          accountKnown: true,
          function: `${cetusPackage}::pool::swap`,
          relationship: "sent",
          requestedAccount: {
            account: walletAccount,
            relationship: "sent",
            sentCount: 1,
            affectedOnlyCount: 0,
            balanceChangeCompleteness: "complete",
            coinFlows: [
              {
                coinType: "0x2::sui::SUI",
                increaseRaw: "0",
                decreaseRaw: "1000",
                netRaw: "-1000",
                transactionCount: 1
              }
            ]
          },
          requestedAccountTransactionFacts: [
            expect.objectContaining({
              digest: "5".repeat(44),
              accountBalanceChangeEvidence: "account_balance_changes_returned",
              accountBalanceChangeInferencePolicy: "use_returned_account_balance_changes",
              requestedAccountEffect: expect.objectContaining({
                scope: "requested_account",
                role: "sender",
                sentByAccount: true,
                balanceChangeEvidence: "account_balance_changes_returned",
                accountBalanceChangeInferencePolicy: "use_returned_account_balance_changes"
              }),
              transactionContext: expect.objectContaining({
                factScope: "transaction",
                moveCallTargets: [`${cetusPackage}::pool::swap`]
              })
            })
          ],
          transactions: [
            expect.objectContaining({
              digest: "5".repeat(44),
              transactionContext: expect.objectContaining({
                factScope: "transaction",
                moveCallTargets: [`${cetusPackage}::pool::swap`],
                protocolMatches: [
                  expect.objectContaining({
                    protocolId: "cetus-clmm",
                    declaredAction: "swap"
                  })
                ]
              })
            })
          ],
          persistence: {
            stored: true,
            scan: {
              account: walletAccount,
              kind: "function_scan",
              relationship: "sent",
              storedCount: 1
            }
          }
        }
      });
      const functionScanPayload = textPayload(functionScan) as { data: { transactions: Array<Record<string, unknown>> } };
      expect(functionScanPayload.data.transactions[0]).not.toHaveProperty("details");
      expect(functionScanPayload.data.transactions[0]).not.toHaveProperty("compact");
      expect(functionScanPayload.data.transactions[0]?.transactionContext).not.toHaveProperty("balanceChanges");

      const functionSummary = await client.callTool({
        name: TOOL_NAMES.readSummarizeSuiFunctionActivityScan,
        arguments: { function: `${cetusPackage}::pool::swap` }
      });
      const functionSummaryPayload = textPayload(functionSummary) as { data: { transactions: Array<Record<string, unknown>> } };
      expect(functionSummaryPayload).toMatchObject({
        ok: true,
        data: {
          account: walletAccount,
          accountKnown: true,
          function: `${cetusPackage}::pool::swap`,
          relationship: "sent",
          requestedAccount: {
            account: walletAccount,
            relationship: "sent",
            sentCount: 1,
            affectedOnlyCount: 0,
            balanceChangeCompleteness: "complete",
            coinFlows: [
              {
                coinType: "0x2::sui::SUI",
                increaseRaw: "0",
                decreaseRaw: "1000",
                netRaw: "-1000",
                transactionCount: 1
              }
            ]
          },
          requestedAccountTransactionFacts: [
            expect.objectContaining({
              digest: "5".repeat(44),
              accountBalanceChangeEvidence: "account_balance_changes_returned",
              accountBalanceChangeInferencePolicy: "use_returned_account_balance_changes",
              requestedAccountEffect: expect.objectContaining({
                scope: "requested_account",
                role: "sender",
                sentByAccount: true,
                balanceChangeEvidence: "account_balance_changes_returned",
                accountBalanceChangeInferencePolicy: "use_returned_account_balance_changes"
              }),
              transactionContext: expect.objectContaining({
                factScope: "transaction",
                moveCallTargets: [`${cetusPackage}::pool::swap`]
              })
            })
          ],
          analysis: {
            overview: {
              transactionCount: 1,
              relationshipCounts: { affected: 0, sent: 1 }
            },
            moveCallTargets: [{ target: `${cetusPackage}::pool::swap`, count: 1 }]
          },
          transactions: [
            expect.objectContaining({
              digest: "5".repeat(44),
              detailLookup: {
                tool: TOOL_NAMES.readInspectSuiTransaction,
                digest: "5".repeat(44),
                account: walletAccount
              }
            })
          ],
          persistence: {
            stored: true
          }
        }
      });
      expect(functionSummaryPayload.data.transactions[0]).not.toHaveProperty("details");
      expect(functionSummaryPayload.data.transactions[0]).not.toHaveProperty("compact");
      expect(functionSummaryPayload.data.transactions[0]?.transactionContext).not.toHaveProperty("balanceChanges");

      const summary = await client.callTool({
        name: TOOL_NAMES.readSummarizeSuiAccountActivity,
        arguments: { account: walletAccount }
      });
      expect(textPayload(summary)).toMatchObject({
        ok: true,
        data: {
          status: "ok",
          source: {
            transport: "local_db",
            method: "stored_normalized_facts"
          },
          userAnswerUse: {
            canAnswer: expect.arrayContaining(["stored_local_normalized_activity_summary_for_the_selected_account"]),
            cannotAnswer: expect.arrayContaining(["live_latest_activity", "profit_or_pnl"]),
            answerFields: expect.arrayContaining(["summary", "analysis", "transactions"]),
            followUp: {
              tool: TOOL_NAMES.readSummarizeSuiActivityScan,
              inputFields: ["dataScope.account"],
              answerFields: ["requestedAccountTransactionFacts", "analysis"]
            }
          },
          dataScope: {
            account: walletAccount
          },
          summary: {
            transactionCount: 1
          },
          analysis: {
            overview: {
              transactionCount: 1,
              analyzedTransactionCount: 1
            },
            protocols: [
              expect.objectContaining({
                protocolId: "cetus-clmm",
                count: 1
              })
            ]
          },
          transactions: expect.arrayContaining([
            expect.objectContaining({
              digest: "5".repeat(44),
              compact: expect.objectContaining({
                factScope: "transaction",
                moveCallTargets: [`${cetusPackage}::pool::swap`],
                balanceChanges: [{ coinType: "0x2::sui::SUI", amountRaw: "-1000", direction: "decrease" }],
                gasNetCostRaw: "115",
                detailTruncated: false,
                protocolMatches: [
                  expect.objectContaining({
                    protocolId: "cetus-clmm",
                    declaredAction: "swap",
                    matchBasis: "direct_move_call"
                  })
                ]
              }),
              details: expect.objectContaining({
                moveCalls: [expect.objectContaining({ target: `${cetusPackage}::pool::swap` })],
                balanceChanges: [expect.objectContaining({ owner: walletAccount, amountRaw: "-1000" })],
                gas: { netGasCostRaw: "115" }
              }),
              detailLookup: {
                tool: TOOL_NAMES.readInspectSuiTransaction,
                digest: "5".repeat(44),
                account: walletAccount
              }
            })
          ])
        }
      });
    } finally {
      await server.close();
    }
  });

  it("returns stored account asset timeline evidence without claiming balances or complete wallet history", async () => {
    const { client, server, activityStore } = await connectTestClient();
    try {
      await seedCurrentReadAccount(activityStore, walletAccount, new Date("2026-06-26T19:40:00.000Z"));

      const scanNeeded = await client.callTool({
        name: TOOL_NAMES.readGetAccountAssetTimeline,
        arguments: {
          account: walletAccount,
          start: "2026-06-26T19:40:00.000Z",
          end: "2026-06-26T20:10:00.000Z"
        }
      });
      expect(textPayload(scanNeeded)).toMatchObject({
        ok: true,
        data: {
          status: "scan_needed",
          balanceStatus: "unavailable_no_balance_anchor",
          netFlowBars: [],
          scanNeeded: {
            tool: TOOL_NAMES.readScanSuiAccountActivity,
            account: walletAccount,
            relationship: "affected",
            // The timeline excludes its end and the scan includes its own.
            fromTimestamp: "2026-06-26T19:40:00.000Z",
            toTimestamp: "2026-06-26T20:09:59.999Z"
          },
          userAnswerUse: {
            canAnswer: expect.not.arrayContaining([
              "stored_account_asset_net_flow_timeline_for_selected_account",
              "deepbook_usdc_token_denominated_reference_candles_for_supported_assets"
            ]),
            answerFields: expect.not.arrayContaining(["netFlowBars", "usdcReferences"]),
            cannotAnswer: expect.arrayContaining([
              "complete_wallet_history",
              "held_balances_without_balanceBars",
              "profit_or_pnl",
              "signing_data_or_readiness"
            ])
          }
        }
      });

      const unknownAccount = await client.callTool({
        name: TOOL_NAMES.readGetAccountAssetTimeline,
        arguments: {
          account: `0x${"c".repeat(64)}`,
          start: "2026-06-26T19:40:00.000Z",
          end: "2026-06-26T20:10:00.000Z"
        }
      });
      const unknownAccountPayload = textPayload(unknownAccount) as {
        data: { scanNeeded?: unknown };
      };
      expect(unknownAccountPayload).toMatchObject({
        ok: true,
        data: {
          status: "account_not_known",
          coverage: {
            accountKnown: false,
            coverageStatus: "no_stored_scans"
          },
          netFlowBars: [],
          limitations: expect.arrayContaining(["account_not_known"]),
          userAnswerUse: {
            canAnswer: expect.not.arrayContaining([
              "stored_account_asset_net_flow_timeline_for_selected_account",
              "deepbook_usdc_token_denominated_reference_candles_for_supported_assets"
            ]),
            answerFields: expect.not.arrayContaining(["netFlowBars", "usdcReferences"])
          }
        }
      });
      expect(unknownAccountPayload.data.scanNeeded).toBeUndefined();

      await activityStore.recordExternalActivityScan({
        scanId: "timeline_scan", continuity: { sourceLower: activityIndexGenesis, rootScanId: "timeline_scan" },
        kind: "account_scan",
        account: walletAccount,
        relationship: "affected",
        fromTimestamp: "2026-06-26T19:40:00.000Z",
        toTimestamp: "2026-06-26T20:09:59.999Z",
        limit: 100,
        ...activityEndpoint,
        chainIdentifier: "mainnet-chain",
        fetchedAt: "2026-06-26T20:10:01.000Z",
        hasMore: false,
        sourceUpperTimestamp: "2026-12-01T00:00:00.000Z", sourceUpperCheckpoint: "10000000",
        windowComplete: true,
        transactions: [
          {
            digest: "7".repeat(44),
            relationship: "affected",
            checkpoint: "1000",
            timestamp: "2026-06-26T19:45:00.000Z",
            status: "success",
            details: {
              ...transactionDetails,
              balanceChanges: [
                ...transactionDetails.balanceChanges,
                { index: 1, owner: walletAccount, coinType: DEEPBOOK_CANDLE_CANONICAL_USDC_COIN_TYPE,
                  amountRaw: "673", direction: "increase" }
              ]
            }
          }
        ]
      });

      const timeline = await client.callTool({
        name: TOOL_NAMES.readGetAccountAssetTimeline,
        arguments: {
          account: walletAccount,
          start: "2026-06-26T19:40:00.000Z",
          end: "2026-06-26T20:10:00.000Z"
        }
      });

      expect(textPayload(timeline)).toMatchObject({
        ok: true,
        data: {
          status: "ok",
          source: {
            transport: "local_db",
            method: "stored_normalized_facts"
          },
          coverage: {
            coverageStatus: "complete",
            coverageEvidence: {
              completeAffectedAccountScanIds: ["timeline_scan"]
            }
          },
          sourceTransactions: {
            storedTransactionCount: 1,
            returnedTransactionCount: 1,
            truncated: false,
            detailAvailability: {
              detailAvailability: "all"
            }
          },
          balanceStatus: "unavailable_no_balance_anchor",
          balanceBars: [],
          netFlowBars: [
            {
              bucketStart: "2026-06-26T19:45:00.000Z",
              bucketEnd: "2026-06-26T20:00:00.000Z",
              coinType: "0x2::sui::SUI",
              increaseRaw: "0",
              decreaseRaw: "1000",
              netRaw: "-1000",
              transactionCount: 1
            },
            {
              bucketStart: "2026-06-26T19:45:00.000Z", bucketEnd: "2026-06-26T20:00:00.000Z",
              coinType: DEEPBOOK_CANDLE_CANONICAL_USDC_COIN_TYPE,
              increaseRaw: "673", decreaseRaw: "0", netRaw: "673", transactionCount: 1
            }
          ],
          quantitySemantics: {
            kind: "sui_account_asset_timeline_raw_net_flows",
            balanceBarsAvailable: false,
            notFor: expect.arrayContaining([
              "held_balance_without_balance_anchor",
              "complete_wallet_history",
              "fiat_usd_cash_out",
              "usd_peg_assumption",
              "profit_or_pnl",
              "cost_basis",
              "signing_data_or_readiness"
            ])
          },
          usdcReferences: {
            status: "partial",
            quoteAsset: "USDC",
            usdcIsFiatUsd: false,
            usdPegGuaranteeAvailable: false,
            chainRecomputedBySuiMcp: true,
            coinReferences: [
              expect.objectContaining({
                coinType: "0x2::sui::SUI",
                status: "available",
                range: { start: "2026-06-26T19:45:00.000Z", end: "2026-06-26T20:00:00.000Z" },
                barReferences: [
                  expect.objectContaining({
                    bucketStart: "2026-06-26T19:45:00.000Z",
                    bucketEnd: "2026-06-26T20:00:00.000Z",
                    status: "available"
                  })
                ]
              }),
              expect.objectContaining({
                coinType: DEEPBOOK_CANDLE_CANONICAL_USDC_COIN_TYPE,
                status: "unsupported_asset",
                range: { start: "2026-06-26T19:45:00.000Z", end: "2026-06-26T20:00:00.000Z" }
              })
            ],
            responseSummary: {
              usdcDisclaimer: DEEPBOOK_CANDLE_RESPONSE_TEXT.usdcDisclaimer
            }
          },
          userAnswerUse: {
            canAnswer: expect.arrayContaining([
              "stored_account_asset_net_flow_timeline_for_selected_account",
              "deepbook_usdc_token_denominated_reference_candles_for_supported_assets"
            ]),
            cannotAnswer: expect.arrayContaining([
              "complete_wallet_history",
              "held_balances_without_balanceBars",
              "fiat_usd_cash_out",
              "usd_peg_assumption",
              "profit_or_pnl",
              "cost_basis",
              "signing_data_or_readiness"
            ])
          }
        }
      });
    } finally {
      await server.close();
    }
  });

  it("carries a stored scan's unconfirmed-relation exclusions to the timeline's coverage and limitations", async () => {
    const { client, server, activityStore } = await connectTestClient();
    try {
      await seedCurrentReadAccount(activityStore, walletAccount, new Date("2026-06-26T19:40:00.000Z"));
      await activityStore.recordExternalActivityScan({ scanId: "excluded_scan", kind: "account_scan", account: walletAccount, relationship: "affected",
        fromTimestamp: "2026-06-26T19:40:00.000Z", toTimestamp: "2026-06-26T20:10:00.000Z", limit: 100, ...activityEndpoint,
        chainIdentifier: "mainnet-chain", fetchedAt: "2026-06-26T20:10:01.000Z", hasMore: false, windowComplete: null,
        unconfirmedRelationCount: 2, transactions: [] });
      const timeline = await client.callTool({ name: TOOL_NAMES.readGetAccountAssetTimeline,
        arguments: { account: walletAccount, start: "2026-06-26T19:40:00.000Z", end: "2026-06-26T20:10:00.000Z" } });
      expect(textPayload(timeline)).toMatchObject({ ok: true, data: {
        coverage: { scanCount: 1, limitations: expect.arrayContaining(["unconfirmed_relation_rows_not_stored"]) },
        limitations: expect.arrayContaining(["unconfirmed_relation_rows_not_stored"]) } });
    } finally {
      await server.close();
    }
  });

  it("does not list stored transaction details as an all-row answer field for mixed stored rows", async () => {
    const mixedDetailsSource: SuiTransactionActivitySource = {
      ...createTestTransactionActivitySource(),
      async scanAccount() {
        return {
          transactions: [
            {
              digest: "6".repeat(44),
              sender: walletAccount,
              checkpoint: "124",
              timestamp: "2026-05-10T00:01:00.000Z",
              status: "success",
              details: transactionDetails
            },
            {
              digest: "5".repeat(44),
              sender: walletAccount,
              checkpoint: "123",
              timestamp: "2026-05-10T00:00:00.000Z",
              status: "success"
            }
          ],
          hasMore: false
        };
      }
    };
    const { client, server, activityStore } = await connectTestClient({
      transactionActivitySource: mixedDetailsSource
    });
    try {
      await seedCurrentReadAccount(activityStore, walletAccount, new Date("2026-05-11T00:00:00.000Z"));
      await client.callTool({
        name: TOOL_NAMES.readScanSuiAccountActivity,
        arguments: { relationship: "sent" }
      });

      const summary = textPayload(
        await client.callTool({
          name: TOOL_NAMES.readSummarizeSuiAccountActivity,
          arguments: { account: walletAccount }
        })
      ) as {
        data: {
          userAnswerUse: { answerFields: string[]; canAnswer: string[]; cannotAnswer: string[] };
          transactions: Array<Record<string, unknown>>;
        };
      };

      expect(summary).toMatchObject({
        ok: true,
        data: {
          transactionDetailAvailability: {
            totalTransactions: 2,
            withDetails: 1,
            withoutDetails: 1,
            detailAvailability: "some",
            allReturnedTransactionsHaveDetails: false
          },
          userAnswerUse: {
            answerFields: expect.arrayContaining(["summary", "analysis", "transactions", "transactionDetailAvailability"]),
            canAnswer: expect.arrayContaining(["stored_transaction_context_for_some_returned_rows"]),
            cannotAnswer: expect.arrayContaining(["stored_transaction_context_for_all_returned_rows_without_all_details"])
          },
          summary: {
            transactionCount: 2
          }
        }
      });
      expect(summary.data.userAnswerUse.answerFields).not.toEqual(
        expect.arrayContaining(["transactions[].compact", "transactions[].details"])
      );
      expect(summary.data.transactions.some((transaction) => "details" in transaction)).toBe(true);
      expect(summary.data.transactions.some((transaction) => !("details" in transaction))).toBe(true);
    } finally {
      await server.close();
    }
  });

  it("keeps provider execution error text out of live, stored and summary activity results", async () => {
    const marker = "PROVIDER-PRIVATE-MARKER", digest = "6".repeat(44);
    const executionError = { message: `MoveAbort ${marker} at /var/node/private`, abortCodeRaw: "7", package: "0x2", module: "pool", function: "swap" };
    const row = { digest, sender: walletAccount, checkpoint: "126", timestamp: "2026-05-10T00:03:00.000Z", status: "failure" as const,
      details: { ...transactionDetails, executionError } };
    const source: SuiTransactionActivitySource = {
      ...createTestTransactionActivitySource(),
      async getTransaction() { return row; },
      async scanAccount() { return { transactions: [row], hasMore: false }; }
    };
    const { client, server, activityStore } = await connectTestClient({ transactionActivitySource: source });
    try {
      await seedCurrentReadAccount(activityStore, walletAccount, new Date("2026-05-11T00:00:00.000Z"));
      const neutral = { message: PUBLIC_EXECUTION_ERROR_MESSAGE, abortCodeRaw: "7", package: "0x2", module: "pool", function: "swap" };
      const inspected = textPayload(await client.callTool({ name: TOOL_NAMES.readInspectSuiTransaction, arguments: { digest } })) as {
        data: { transaction: { details: { executionError: unknown }; compact: { executionError: unknown } } } };
      expect(inspected.data.transaction.details.executionError).toEqual(neutral);
      expect(inspected.data.transaction.compact.executionError).toEqual(neutral);
      const analysed = await client.callTool({ name: TOOL_NAMES.readSummarizeSuiActivityScan, arguments: { account: walletAccount } });
      expect((textPayload(analysed) as { data: { analysis: { failures: unknown[] } } }).data.analysis.failures).toEqual([{ ...neutral, count: 1 }]);
      const stored = await client.callTool({ name: TOOL_NAMES.readSummarizeSuiAccountActivity, arguments: { account: walletAccount } });
      const storedRow = (textPayload(stored) as { data: { transactions: Array<{ details?: { executionError: unknown } }> } }).data.transactions[0]!;
      expect(storedRow.details?.executionError).toEqual(neutral);
      for (const result of [inspected, textPayload(analysed), textPayload(stored)]) expect(JSON.stringify(result)).not.toContain(marker);
      // The private stored record keeps what the provider returned.
      const record = await activityStore.summarizeExternalActivity({ account: walletAccount });
      expect(record.transactions[0]?.details?.executionError).toEqual(executionError);
    } finally {
      await server.close();
    }
  });

  it("groups execution failures by observed structured facts through scans, summaries and a Settings backup round trip", async () => {
    // Every row fails with the same abort code, package, module and function.
    // Rows 1 and 2 differ only in provider text. The others differ in identifier,
    // instruction offset or source line, and the last returned none of those.
    const shared = { abortCodeRaw: "7", package: "0x2", module: "pool", function: "swap" };
    const failures = [
      { digest: "1".repeat(44), text: "PROVIDER-TEXT-ONE", facts: { identifier: "EInsufficient", instructionOffset: 12, sourceLineNumber: 9 } },
      { digest: "2".repeat(44), text: "PROVIDER-TEXT-TWO", facts: { identifier: "EInsufficient", instructionOffset: 12, sourceLineNumber: 9 } },
      { digest: "3".repeat(44), text: "PROVIDER-TEXT-THREE", facts: { identifier: "EInsufficient", instructionOffset: 7, sourceLineNumber: 9 } },
      { digest: "4".repeat(44), text: "PROVIDER-TEXT-FOUR", facts: { identifier: "EInsufficient", instructionOffset: 12, sourceLineNumber: 40 } },
      { digest: "6".repeat(44), text: "PROVIDER-TEXT-FIVE", facts: { identifier: "EPaused", instructionOffset: 12, sourceLineNumber: 9 } },
      { digest: "7".repeat(44), text: "PROVIDER-TEXT-SIX", facts: {} }
    ];
    // Same shape as the GraphQL mapping: a field it did not read is an undefined key.
    const rows = failures.map(({ digest, text, facts }, index) => ({ digest, sender: walletAccount, checkpoint: String(200 + index),
      timestamp: `2026-05-10T00:0${index}:00.000Z`, status: "failure" as const,
      details: { ...transactionDetails, executionError: { message: text, ...shared,
        identifier: undefined, instructionOffset: undefined, sourceLineNumber: undefined, ...facts } } }));
    const source: SuiTransactionActivitySource = {
      ...createTestTransactionActivitySource(),
      async getTransaction(digest) { return structuredClone(rows.find((row) => row.digest === digest) ?? null); },
      async scanAccount() { return { transactions: structuredClone(rows), hasMore: false }; },
      async scanFunction() { return { transactions: structuredClone(rows), hasMore: false }; }
    };
    const neutral = PUBLIC_EXECUTION_ERROR_MESSAGE;
    // Count first, then the observed fields; an absent field sorts first and offsets compare as numbers.
    const expectedFailures = [
      { message: neutral, ...shared, identifier: "EInsufficient", instructionOffset: 12, sourceLineNumber: 9, count: 2 },
      { message: neutral, ...shared, count: 1 },
      { message: neutral, ...shared, identifier: "EInsufficient", instructionOffset: 7, sourceLineNumber: 9, count: 1 },
      { message: neutral, ...shared, identifier: "EInsufficient", instructionOffset: 12, sourceLineNumber: 40, count: 1 },
      { message: neutral, ...shared, identifier: "EPaused", instructionOffset: 12, sourceLineNumber: 9, count: 1 }
    ];
    const rowErrors = (message: string) => Object.fromEntries(failures.map(({ digest, facts }) => [digest, { message, ...shared, ...facts }]));
    type Row = { digest: string; transactionContext?: { executionError?: unknown }; compact?: { executionError?: unknown };
      details?: { executionError?: unknown } };
    type Payload = { data: { analysis: { failures: unknown[]; overview: { statusCounts: unknown } }; transactions: Row[];
      requestedAccountTransactionFacts?: Row[]; persistence?: { stored: boolean }; transaction?: Row } };
    const byDigest = (items: Row[], field: "transactionContext" | "compact" | "details") =>
      Object.fromEntries(items.map((row) => [row.digest, row[field]?.executionError]));
    async function backupBytes(f: Awaited<ReturnType<typeof settingsWorkflowFixture>>) {
      const card = await f.create();
      expect((await f.download(card)).error).toBeUndefined();
      let ready = await f.read(card);
      await vi.waitFor(async () => { ready = await f.read(card); expect((ready.snapshot.data as SettingsView).download?.availability).toBe("available"); });
      return readFile(join(f.wallet.directory, ".settings-staging", `${(ready.snapshot.data as SettingsView).file!.fileId}.download`));
    }
    const exportedDetails = (bytes: Buffer) => Object.fromEntries((JSON.parse(bytes.toString()) as {
      data: { externalActivityTransactions: Array<{ digest: string; detail_json: string | null }> } })
      .data.externalActivityTransactions.map((row) => [row.digest, JSON.parse(row.detail_json!)]));

    const origin = await settingsWorkflowFixture();
    const first = await connectTestClient({ activityStore: origin.wallet.activity, transactionActivitySource: source, scanIdPrefix: "origin_scan" });
    const target = await settingsWorkflowFixture();
    let restored: Awaited<ReturnType<typeof connectTestClient>> | undefined;
    try {
      const call = async (f: typeof origin, client: Client, name: string, args: Record<string, unknown>) => {
        const result = await f.wallet.run(() => client.callTool({ name, arguments: args }));
        expect(JSON.stringify(result)).not.toContain("PROVIDER-TEXT");
        return textPayload(result) as Payload;
      };
      await origin.wallet.run(() => seedCurrentReadAccount(origin.wallet.activity, walletAccount, new Date("2026-05-11T00:00:00.000Z")));

      const liveScan = await call(origin, first.client, TOOL_NAMES.readSummarizeSuiActivityScan, { account: walletAccount });
      expect(liveScan.data.persistence?.stored).toBe(true);
      expect(liveScan.data.analysis.overview.statusCounts).toEqual({ success: 0, failure: 6, unknown: 0 });
      expect(liveScan.data.analysis.failures).toEqual(expectedFailures);
      expect(byDigest(liveScan.data.transactions, "transactionContext")).toEqual(rowErrors(neutral));
      expect(byDigest(liveScan.data.requestedAccountTransactionFacts!, "transactionContext")).toEqual(rowErrors(neutral));
      const functionScan = await call(origin, first.client, TOOL_NAMES.readSummarizeSuiFunctionActivityScan,
        { function: "0x2::pool::swap", account: walletAccount });
      expect(functionScan.data.analysis.failures).toEqual(expectedFailures);
      expect(byDigest(functionScan.data.transactions, "transactionContext")).toEqual(rowErrors(neutral));
      const inspected = await call(origin, first.client, TOOL_NAMES.readInspectSuiTransaction, { digest: failures[2]!.digest, account: walletAccount });
      expect(inspected.data.transaction?.compact?.executionError).toEqual(rowErrors(neutral)[failures[2]!.digest]);
      expect(inspected.data.transaction?.details?.executionError).toEqual(rowErrors(neutral)[failures[2]!.digest]);
      const stored = await call(origin, first.client, TOOL_NAMES.readSummarizeSuiAccountActivity, { account: walletAccount });
      expect(stored.data.analysis.failures).toEqual(expectedFailures);
      expect(byDigest(stored.data.transactions, "compact")).toEqual(rowErrors(neutral));
      expect(byDigest(stored.data.transactions, "details")).toEqual(rowErrors(neutral));

      // Real scoped Settings export: the backup withholds every provider text and keeps each structured fact.
      const exported = await backupBytes(origin);
      expect(exported.toString()).not.toContain("PROVIDER-TEXT");
      const archive = JSON.parse(exported.toString()) as unknown;
      expect(Buffer.from(JSON.stringify(archive))).toEqual(exported); // The import below uploads these exact bytes.
      const firstExport = exportedDetails(exported);
      expect(Object.fromEntries(Object.entries(firstExport).map(([digest, detail]) => [digest, detail.executionError]))).toEqual(rowErrors(""));

      await confirmSettingsRecords(target, archive);
      restored = await connectTestClient({ activityStore: target.wallet.activity, transactionActivitySource: source, scanIdPrefix: "restored_scan" });
      const restoredSummary = await call(target, restored.client, TOOL_NAMES.readSummarizeSuiAccountActivity, { account: walletAccount });
      expect(restoredSummary.data.analysis.failures).toEqual(expectedFailures);
      expect(byDigest(restoredSummary.data.transactions, "compact")).toEqual(rowErrors(neutral));

      // The identical live read fills the source text of the restored records.
      const reread = await call(target, restored.client, TOOL_NAMES.readSummarizeSuiActivityScan, { account: walletAccount });
      expect(reread.data.persistence?.stored).toBe(true);
      expect(reread.data.analysis.failures).toEqual(expectedFailures);
      const merged = await call(target, restored.client, TOOL_NAMES.readSummarizeSuiAccountActivity, { account: walletAccount });
      expect(merged.data.analysis.failures).toEqual(expectedFailures);
      expect(byDigest(merged.data.transactions, "details")).toEqual(rowErrors(neutral));
      const records = await target.wallet.run(() => target.wallet.activity.summarizeExternalActivity({ account: walletAccount }));
      expect(Object.fromEntries(records.transactions.map((row) => [row.digest, row.details?.executionError])))
        .toEqual(Object.fromEntries(failures.map(({ digest, text, facts }) => [digest, { message: text, ...shared, ...facts }])));

      // Re-export through Settings carries the same details as the first export.
      const again = await backupBytes(target);
      expect(again.toString()).not.toContain("PROVIDER-TEXT");
      expect(exportedDetails(again)).toEqual(firstExport);
    } finally {
      await first.server.close(); await restored?.server.close();
      await origin.close(); await target.close();
    }
  });

  it.each([true, false])("names the continued page of a saved scan before and after a restore only with its proof (%s)", async (proved) => {
    const from = "2026-05-10T02:00:00.000Z", to = "2026-05-10T04:00:00.000Z";
    const fact = (hour: number) => ({ digest: String(hour).repeat(44), sender: walletAccount, checkpoint: String(hour),
      timestamp: `2026-05-10T0${hour}:00:00.000Z`, status: "success" as const });
    const sourceRange = { first: activityIndexGenesis, last: { checkpoint: "4", timestamp: to } };
    // Without its source range the first page can still be continued, but proves no window.
    const source: SuiTransactionActivitySource = { ...createTestTransactionActivitySource(),
      async scanAccount({ cursor }) {
        return cursor ? { transactions: [fact(2), fact(1)], hasMore: false, sourceRange }
          : { transactions: [fact(4), fact(3)], hasMore: true, cursor: "older", ...(proved ? { sourceRange } : {}) };
      } };
    type Page = { data: { windowComplete: boolean; continuationCursor?: string; persistence: { scan: { scanId: string; continuity?: unknown } } } };
    const origin = await settingsWorkflowFixture(), target = await settingsWorkflowFixture();
    const first = await connectTestClient({ activityStore: origin.wallet.activity, transactionActivitySource: source, scanIdPrefix: "origin_scan" });
    let restored: Awaited<ReturnType<typeof connectTestClient>> | undefined;
    try {
      const scan = async (f: typeof origin, client: Client, cursor?: string) => textPayload(await f.wallet.run(() => client.callTool({
        name: TOOL_NAMES.readScanSuiAccountActivity, arguments: { account: walletAccount, fromTimestamp: from, toTimestamp: to,
          ...(cursor === undefined ? {} : { cursor }) } }))) as Page;
      await origin.wallet.run(() => seedCurrentReadAccount(origin.wallet.activity, walletAccount, new Date("2026-05-11T00:00:00.000Z")));
      const opening = await scan(origin, first.client);
      expect(opening.data.windowComplete).toBe(false);
      const continued = await scan(origin, first.client, opening.data.continuationCursor);

      const archive: unknown = JSON.parse(JSON.stringify(await origin.wallet.run(() => origin.localData.exportLocalData())));
      await confirmSettingsRecords(target, archive);
      const coverage = await target.wallet.run(() => target.wallet.activity.getExternalActivityCoverage({ account: walletAccount, from, to }));
      expect(coverage.coverageStatus).toBe(proved ? "complete" : "partial");
      const saved = coverage.scans.find((record) => record.scanId === continued.data.persistence.scan.scanId)!;
      // The saved first page remains the starting point of its continuation in the restored profile.
      restored = await connectTestClient({ activityStore: target.wallet.activity, transactionActivitySource: source, scanIdPrefix: "restored_scan" });
      const resumed = await scan(target, restored.client, opening.data.continuationCursor);
      for (const { windowComplete, record } of [
        { windowComplete: continued.data.windowComplete, record: continued.data.persistence.scan },
        { windowComplete: saved.windowComplete, record: saved },
        { windowComplete: resumed.data.windowComplete, record: resumed.data.persistence.scan }
      ]) {
        expect(windowComplete).toBe(proved);
        if (proved) expect(record.continuity).toMatchObject({ rootScanId: "origin_scan_1", predecessorScanId: "origin_scan_1" });
        else expect(record.continuity).toBeUndefined();
      }
    } finally {
      await first.server.close(); await restored?.server.close();
      await origin.close(); await target.close();
    }
  });

  it("carries a scanned row's own account and digest into the registered detail tool", async () => {
    // One transfer: the sender loses 10 and the receiver gains 10. The receiver's
    // row must lead to the receiver's effect and storage, not the sender's.
    const receiver = `0x${"b".repeat(64)}`, digest = "7".repeat(44);
    const row = {
      digest, sender: walletAccount, checkpoint: "125", timestamp: "2026-05-10T00:02:00.000Z", status: "success" as const,
      details: { ...transactionDetails, balanceChanges: [
        { index: 0, owner: walletAccount, coinType: "0x2::sui::SUI", amountRaw: "-10", direction: "decrease" as const },
        { index: 1, owner: receiver, coinType: "0x2::sui::SUI", amountRaw: "10", direction: "increase" as const }
      ] }
    };
    const source: SuiTransactionActivitySource = {
      ...createTestTransactionActivitySource(),
      async getTransaction() { return row; },
      async scanAccount() { return { transactions: [row], hasMore: false }; }
    };
    const { client, server, activityStore } = await connectTestClient({ transactionActivitySource: source });
    try {
      // Both are known wallet accounts; the sender is the active one.
      await seedCurrentReadAccount(activityStore, receiver, new Date("2026-05-10T23:59:00.000Z"));
      await seedCurrentReadAccount(activityStore, walletAccount, new Date("2026-05-11T00:00:00.000Z"));
      const scan = textPayload(await client.callTool({
        name: TOOL_NAMES.readScanSuiAccountActivity, arguments: { account: receiver, relationship: "affected" }
      })) as { data: { userAnswerUse: { followUp: { tool: string; inputFields: string[] } }; transactions: Array<{ detailLookup: Record<string, string> }> } };
      // The next input is taken from the response itself, exactly as published.
      const { followUp } = scan.data.userAnswerUse;
      const lookup = scan.data.transactions[0]!.detailLookup;
      expect(lookup.tool).toBe(followUp.tool);
      const next = Object.fromEntries(followUp.inputFields.map((field) => {
        const key = field.replace("transactions[].detailLookup.", "");
        return [key, lookup[key]];
      }));
      expect(next).toEqual({ digest, account: receiver });
      const inspected = textPayload(await client.callTool({ name: followUp.tool, arguments: next })) as {
        data: { transaction: { requestedAccountEffect: Record<string, unknown> }; persistence: Record<string, unknown> }
      };
      expect(inspected.data.transaction.requestedAccountEffect).toMatchObject({
        account: receiver, coinFlows: [{ coinType: "0x2::sui::SUI", increaseRaw: "10", decreaseRaw: "0", netRaw: "10" }]
      });
      expect(inspected.data.persistence).toMatchObject({ stored: true, account: receiver, relationship: "affected" });
      // Control: the digest alone keeps its standalone meaning and selects the
      // stored sender, which is the switch the paired handoff prevents.
      const digestOnly = textPayload(await client.callTool({ name: followUp.tool, arguments: { digest } })) as typeof inspected;
      expect(digestOnly.data.transaction.requestedAccountEffect).toMatchObject({ account: walletAccount });
    } finally {
      await server.close();
    }
  });

  it("hands a review history row's own account and session to the detail tool", async () => {
    const { client, server, sessions, activityStore } = await connectTestClient();
    const other = `0x${"c".repeat(64)}`;
    try {
      // The review account is known; another known account is the active one.
      await seedCurrentReadAccount(activityStore, walletAccount, new Date("2026-05-11T00:00:02.000Z"));
      await seedCurrentReadAccount(activityStore, other, new Date("2026-05-11T00:00:03.000Z"));
      const { session } = await sessions.createReviewSession([reviewPlan], new Date("2026-05-11T00:01:00.000Z"));
      await sessions.recordWalletConnected(session.id, walletAccount, new Date("2026-05-11T00:01:02.000Z"));
      const list = textPayload(await client.callTool({
        name: TOOL_NAMES.readListReviewActivity, arguments: { account: walletAccount }
      })) as { data: { userAnswerUse: { followUp: { tool: string; inputFields: string[] } }; activities: Array<Record<string, string>> } };
      const { followUp } = list.data.userAnswerUse;
      const row = list.data.activities[0]!;
      const next = Object.fromEntries(followUp.inputFields.map((field) => {
        const key = field.replace("activities[].", "");
        return [key, row[key]];
      }));
      // The same row supplies both values; the active account is someone else.
      expect(next).toEqual({ reviewSessionId: session.id, account: walletAccount });
      const detail = textPayload(await client.callTool({ name: followUp.tool, arguments: next })) as {
        ok: boolean; data: { session: Record<string, unknown>; dataScope: Record<string, unknown> }
      };
      expect(detail).toMatchObject({ ok: true, data: { session: { reviewSessionId: session.id }, dataScope: { account: walletAccount } } });
      // Control: without the row's account the detail uses the active account
      // and does not return another account's history.
      const unbound = textPayload(await client.callTool({ name: followUp.tool, arguments: { reviewSessionId: session.id } })) as { ok: boolean };
      expect(unbound.ok).toBe(false);
    } finally {
      await server.close();
    }
  });

  it("refuses swap review creation when its wallet service dependency is absent", async () => {
    const { client, server } = await connectTestClient();
    try {
      const result = await client.callTool({
        name: TOOL_NAMES.actionStartReview,
        arguments: {
          intent: {
            type: "swap",
            from: { symbol: "SUI", amount: "1" },
            to: { symbol: "USDC" },
            maxSlippageBps: 50,
            protocol: "deep"
          }
        }
      });
      // A swap review is account-bound; with no connected account the tool must
      // refuse instead of creating a hollow proposal that can never compute.
      expect(textPayload(result)).toMatchObject({
        ok: false,
        error: { kind: "wallet_unavailable", details: { action: "check_exact_wallet_account", reason: "wallet_unavailable" } }
      });
    } finally {
      await Promise.allSettled([client.close(), server.close()]);
    }
  });

  it("reports blocked execution waits as user action required through MCP", async () => {
    const { client, server, sessions, activityStore } = await connectTestClient({ sessionTtlMs: durableFixtureSessionTtlMs });
    try {
      await seedCurrentReadAccount(activityStore, walletAccount, new Date("2026-05-11T00:00:03.000Z"));
      const { session: reviewSession } = await sessions.createReviewSession([reviewPlan], new Date("2026-05-11T00:01:00.000Z"));
      await sessions.recordWalletConnected(reviewSession.id, walletAccount, new Date("2026-05-11T00:01:02.000Z"));
      await sessions.recordReviewState(
        reviewSession.id,
        {
          reviewSessionId: reviewSession.id,
          planId: reviewPlan.id,
          account: walletAccount,
          status: "blocked",
          blockedReason: "producer_stage_missing",
          adapterLifecycle: {
            stageCatalogId: "deepbook_swap_review_v1",
            adapterId: "deepbook-swap",
            protocol: "DeepBookV3",
            actionKind: "swap",
            completedStages: [
              "intent_normalized",
              "pool_resolved",
              "quote_evidence_fetched",
              "quote_policy_derived"
            ],
            missingStages: [
              "transaction_material_build_or_verify",
              "digest_commitment",
              "object_ownership",
              "human_readable_review",
              "review_time_simulation"
            ]
          },
          checks: [],
          updatedAt: "2026-05-11T00:01:03.000Z"
        },
        new Date("2026-05-11T00:01:03.000Z")
      );

      const waited = await client.callTool({
        name: TOOL_NAMES.sessionWaitExecutionResult,
        arguments: { reviewSessionId: reviewSession.id, timeoutMs: 1 }
      });
      expect(textPayload(waited)).toMatchObject({
        ok: true,
        data: {
          waitOutcome: "status_reached",
          reviewSessionId: reviewSession.id,
          status: "blocked",
          statusCategory: "user_action_required"
        }
      });
    } finally {
      await server.close();
    }
  });

  it("exposes active account tools through MCP", async () => {
    const { client, server, activityStore } = await connectTestClient();
    try {
      const empty = await client.callTool({ name: TOOL_NAMES.accountGetActiveAccount });
      expect(JSON.parse((empty.content as Array<{ text?: string }>)[0]?.text ?? "")).toMatchObject({
        ok: true,
        data: { status: "none" }
      });
      await seedCurrentReadAccount(activityStore, walletAccount, new Date("2026-05-11T00:00:03.000Z"));

      const active = await client.callTool({ name: TOOL_NAMES.accountGetActiveAccount });
      expect(JSON.parse((active.content as Array<{ text?: string }>)[0]?.text ?? "")).toMatchObject({
        ok: true,
        data: {
          status: "set",
          account: walletAccount,
          source: "wallet_connection",
          setAt: "2026-05-11T00:00:03.000Z",
          boundary: "read_context_only_not_signing_authorization"
        }
      });

      for (const name of ["account_clear_active_account", "account.clear_active_account"]) {
        await expect(client.callTool({ name })).rejects.toMatchObject({
          code: -32602, message: `Tool ${name} not found`
        });
      }
      expect(await activityStore.getActiveAccount()).toMatchObject({ address: walletAccount });

    } finally {
      await server.close();
    }
  });

  it("logs unexpected read service failures without leaking provider details to tool output", async () => {
    const logger = { error: vi.fn() };
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const activityStore = new TestSqliteActivityStore();
    const sessions = new InMemorySessionStore({
      activityStore,
      logger,
      validateAdapterLifecycle: validateSupportedAdapterLifecycle
    });
    const server = createMcpServer({
      sessions,
      activityStore,
      localSettings: new InMemoryLocalSettingsService(),
      logger,
      readService: new SuiReadService({
        network: "mainnet",
        chainIdentifier: "4c78adac",
        coinMetadataCache: new MemoryCoinMetadataCache(),
        deepbookFactory: () => {
          throw new Error("not used");
        },
        client: {
          core: {
            async listBalances() {
              throw new Error("provider quota exceeded");
            }
          },
          stateService: coinInfoService(async () => ({ coinMetadata: null }))
        }
      }),
      transactionActivityService: new TransactionActivityService({
        activityStore,
        source: createTestTransactionActivitySource()
      })
    });
    const client = new Client({ name: "test-client", version: "0.0.0" }, { capabilities: { extensions: { [EXTENSION_ID]: { mimeTypes: [RESOURCE_MIME_TYPE] } } } });

    try {
      await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
      await seedCurrentReadAccount(activityStore, walletAccount, new Date("2026-05-11T00:00:03.000Z"));
      const result = await client.callTool({
        name: TOOL_NAMES.readSummarizeWalletAssets,
        arguments: { account: walletAccount }
      });
      const payload = JSON.parse((result.content as Array<{ text?: string }>)[0]?.text ?? "");
      expect(payload).toMatchObject({
        ok: false,
        error: { kind: "internal_error", details: { message: "Read service call failed" } }
      });
      // Logs keep the failure kind, never the provider's exception text.
      expect(logger.error).toHaveBeenCalledWith("read service call failed", { errorClass: "Error" });
      expect(JSON.stringify(logger.error.mock.calls)).not.toContain("provider quota exceeded");
      expect(JSON.stringify(result)).not.toContain("provider quota exceeded");
    } finally {
      await Promise.allSettled([server.close(), client.close()]);
    }
  });

  it("maps coin metadata cache failures to a typed MCP error without leaking the raw cause", async () => {
    const readService = new SuiReadService({
      network: "mainnet",
      chainIdentifier: "4c78adac",
      coinMetadataCache: {
        async getCoinMetadata() {
          return { status: "miss" };
        },
        async setCoinMetadata() {
          throw new Error("cache write failed");
        }
      },
      now: () => new Date("2026-05-11T00:00:00.000Z"),
      deepbookFactory: () => {
        throw new Error("not used");
      },
      client: {
        core: {
          async listBalances() {
            return {
              balances: [{ coinType: "0x2::sui::SUI", balance: "100", coinBalance: "100", addressBalance: "100" }],
              hasNextPage: false,
              cursor: null
            };
          }
        },
        stateService: coinInfoService(async () => ({ coinMetadata: { decimals: 9, name: "Sui", symbol: "SUI" } }))
      }
    });
    const { client, server, activityStore } = await connectTestClient({ readService });

    try {
      await seedCurrentReadAccount(activityStore, walletAccount, new Date("2026-05-11T00:00:03.000Z"));
      const result = await client.callTool({
        name: TOOL_NAMES.readSummarizeWalletAssets,
        arguments: { account: walletAccount }
      });
      expect(textPayload(result)).toMatchObject({
        ok: false,
        error: {
          kind: "metadata_cache_unavailable",
          details: { resource: "coin_metadata_cache", operation: "write" }
        }
      });
      expect(JSON.stringify(textPayload(result))).not.toContain("cache write failed");
    } finally {
      await Promise.allSettled([server.close(), client.close()]);
    }
  });

  it("maps activity store failures to MCP error payloads instead of handler rejections", async () => {
    const logger = { error: vi.fn() };
    const activityStore = new TestSqliteActivityStore();
    const getActiveAccount = vi
      .spyOn(activityStore, "getActiveAccount")
      .mockRejectedValue(new Error("local database unavailable"));
    const serverWithLogger = createMcpServer({
      sessions: new InMemorySessionStore({
        activityStore,
        logger,
        validateAdapterLifecycle: validateSupportedAdapterLifecycle
      }),
      activityStore,
      localSettings: new InMemoryLocalSettingsService(),
      logger,
      readService: createTestReadService(),
      transactionActivityService: new TransactionActivityService({
        activityStore,
        source: createTestTransactionActivitySource()
      })
    });

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const replacementClient = new Client({ name: "test-client", version: "0.0.0" }, { capabilities: { extensions: { [EXTENSION_ID]: { mimeTypes: [RESOURCE_MIME_TYPE] } } } });
    try {
      await Promise.all([serverWithLogger.connect(serverTransport), replacementClient.connect(clientTransport)]);

      const getResult = await replacementClient.callTool({
        name: TOOL_NAMES.accountGetActiveAccount,
        arguments: {}
      });
      expect(textPayload(getResult)).toMatchObject({
        ok: false,
        error: { kind: "internal_error", details: { message: "Activity store call failed" } }
      });

      const walletAssetsResult = await replacementClient.callTool({
        name: TOOL_NAMES.readSummarizeWalletAssets,
        arguments: {}
      });
      expect(textPayload(walletAssetsResult)).toMatchObject({
        ok: false,
        error: { kind: "internal_error", details: { message: "Activity store call failed" } }
      });

      const interactionStatusResult = await replacementClient.callTool({
        name: TOOL_NAMES.sessionGetInteractionStatus,
        arguments: {}
      });
      expect(textPayload(interactionStatusResult)).toMatchObject({
        ok: false,
        error: { kind: "internal_error", details: { message: "Activity store call failed" } }
      });

      for (const name of ["account_clear_active_account", "account.clear_active_account"]) {
        await expect(replacementClient.callTool({ name, arguments: {} })).rejects.toMatchObject({
          code: -32602, message: `Tool ${name} not found`
        });
      }
      expect(logger.error).toHaveBeenCalledWith("activity store call failed", { errorClass: "Error" });
      expect(JSON.stringify(logger.error.mock.calls)).not.toContain("local database unavailable");
    } finally {
      getActiveAccount.mockRestore();
      await Promise.allSettled([serverWithLogger.close(), replacementClient.close()]);
    }
  });

  it("returns a fixed public reason for exceptions a handler throws, keeping only class and code in the log", async () => {
    const logger = { error: vi.fn() };
    const activityStore = new TestSqliteActivityStore();
    const server = createMcpServer({
      sessions: new InMemorySessionStore({ activityStore, logger, validateAdapterLifecycle: validateSupportedAdapterLifecycle }),
      activityStore, localSettings: new InMemoryLocalSettingsService(), logger, readService: createTestReadService(),
      transactionActivityService: new TransactionActivityService({ activityStore, source: createTestTransactionActivitySource() })
    });
    // Synthetic, identifiable values standing in for SDK, SQLite or endpoint text.
    const sentinel = "SYNTHETIC-PRIVATE-7f3a https://user:pass@private.example/path";
    // Registered through the same server API as product tools, so the boundary applies.
    server.registerTool("fixture_throws", { inputSchema: z.object({ kind: z.enum(["error", "coded", "value", "ok"]) }) }, async ({ kind }) => {
      if (kind === "error") throw new Error(sentinel);
      if (kind === "coded") throw Object.assign(new TypeError(sentinel), { code: "SQLITE_BUSY" });
      if (kind === "value") throw sentinel;
      return okToolResult({ echoed: "ok" });
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test-client", version: "0.0.0" });
    try {
      await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
      for (const [kind, diagnostic] of [["error", { errorClass: "Error" }], ["coded", { errorClass: "TypeError", code: "SQLITE_BUSY" }], ["value", { errorClass: "string" }]] as const) {
        const result = await client.callTool({ name: "fixture_throws", arguments: { kind } });
        expect(result.isError).toBe(true);
        expect(textPayload(result)).toEqual({ ok: false, error: { kind: "internal_error", details: { message: TOOL_HANDLER_FAILURE_MESSAGE } } });
        expect(JSON.stringify(result)).not.toContain("SYNTHETIC-PRIVATE-7f3a");
        expect(logger.error).toHaveBeenLastCalledWith("tool handler failed", { tool: "fixture_throws", ...diagnostic });
      }
      // A successful response passes through unchanged.
      expect(textPayload(await client.callTool({ name: "fixture_throws", arguments: { kind: "ok" } }))).toEqual({ ok: true, data: { echoed: "ok" } });
      expect(JSON.stringify(logger.error.mock.calls)).not.toContain("SYNTHETIC-PRIVATE-7f3a");
      expect(JSON.stringify(logger.error.mock.calls)).not.toContain("private.example");
    } finally {
      await Promise.allSettled([server.close(), client.close()]);
    }
  });

  it("maps session store failures to MCP error payloads instead of handler rejections", async () => {
    const logger = { error: vi.fn() };
    const activityStore = new TestSqliteActivityStore();
    // Account-bound prepare needs an active account to reach the (mocked)
    // session store call this test exercises.
    await seedCurrentReadAccount(activityStore, walletAccount, new Date("2026-05-11T00:00:00.000Z"));
    const sessions = new InMemorySessionStore({
      activityStore,
      logger,
      validateAdapterLifecycle: validateSupportedAdapterLifecycle
    });


    const getReview = vi
      .spyOn(sessions, "getReviewSession")
      .mockRejectedValue(new Error("session database unavailable"));

    const listReviews = vi
      .spyOn(sessions, "reviewSessionIds")
      .mockImplementation(() => { throw new Error("session database unavailable"); });
    const createReview = vi
      .spyOn(sessions, "createReviewSession")
      .mockRejectedValue(new Error("session database unavailable"));
    const server = createMcpServer({
      sessions,
      activityStore,
      localSettings: new InMemoryLocalSettingsService(),
      logger,
      readService: createTestReadService(),
      transactionActivityService: new TransactionActivityService({
        activityStore,
        source: createTestTransactionActivitySource()
      })
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test-client", version: "0.0.0" }, { capabilities: { extensions: { [EXTENSION_ID]: { mimeTypes: [RESOURCE_MIME_TYPE] } } } });

    try {
      await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

      for (const call of [
        { name: TOOL_NAMES.sessionGetInteractionStatus, arguments: {} },
        { name: TOOL_NAMES.sessionGetReviewStatus, arguments: { reviewSessionId: "review" } },
        { name: TOOL_NAMES.sessionGetExecutionResult, arguments: { reviewSessionId: "review" } },
        {
          name: TOOL_NAMES.sessionWaitExecutionResult,
          arguments: { reviewSessionId: "review", timeoutMs: 1 }
        },
        {
          name: TOOL_NAMES.actionCreateProposalReview,
          arguments: {
            proposal: {
              type: "payment",
              id: "payment_1",
              source: { kind: "mcp_server", name: "external-payments" },
              network: "sui:mainnet",
              createdAt: "2026-05-24T23:59:00.000Z",
              purpose: "Pay invoice",
              payment: {
                amount: { amountDisplay: "100", symbol: "USDC" },
                recipient: { address: walletAccount }
              }
            }
          }
        }
      ]) {
        const result = await client.callTool(call);
        expect(textPayload(result)).toMatchObject({
          ok: false,
          error: { kind: "internal_error", details: call.name === TOOL_NAMES.actionCreateProposalReview
            ? { reason: "Card service unavailable." } : { message: "Session store call failed" } }
        });
      }
      expect(logger.error).toHaveBeenCalledWith("session store call failed");
    } finally {
      getReview.mockRestore();
      listReviews.mockRestore();
      createReview.mockRestore();
      await Promise.allSettled([server.close(), client.close()]);
    }
  });
});

it.each(["missing_selection", "disconnected", "expired", "pending_disconnect", "sdk_missing", "different_account", "cleared", "unavailable", "workflow_absent", "database_error"] as const)("keeps asset recovery usable for each input contract after %s", async (condition) => {
  const f = await walletWorkflowFixture();
  const readService = createTestReadService();
  const inventory = vi.spyOn(readService, "summarizeDeepbookAccountInventory");
  let finishDisconnect: (() => void) | undefined;
  let connectionId: string | undefined;
  try { await f.run(async () => {
    if (condition !== "missing_selection") connectionId = (await f.approve()).connection.connectionId;
    const approved = f.transport.session("fixture-topic");
    if (condition === "disconnected") f.notify();
    if (condition === "sdk_missing") vi.spyOn(f.transport, "session").mockReturnValue(undefined);
    if (condition === "different_account") vi.spyOn(f.transport, "session").mockReturnValue({ ...approved!, grants: suiGrants([replacementWalletAccount]) });
    if (condition === "expired") vi.spyOn(f.transport, "session").mockReturnValue({ ...approved!, expiresAt: new Date(f.now().getTime() - 1).toISOString() });
    if (condition === "unavailable") vi.spyOn(f.transport, "session").mockImplementation(() => { throw new Error("PRIVATE SDK FAILURE"); });
    if (["sdk_missing", "different_account", "expired", "unavailable"].includes(condition)) f.observe();
    if (condition === "cleared") await seedReadAddressCleared(f.activity);
    if (condition === "database_error") vi.spyOn(f.activity, "getActiveAccount").mockRejectedValue(new Error("PRIVATE DB FAILURE"));
    if (condition === "pending_disconnect") {
      const pending = new Promise<void>((resolve) => { finishDisconnect = resolve; });
      vi.mocked(f.transport.disconnect).mockImplementationOnce(() => pending);
      const card = await f.createDisconnection(); await f.act(card, { action: "disconnect", connectionId });
    }
    const { client, server } = await connectTestClient({ activityStore: f.activity, readService,
      ...(condition === "workflow_absent" ? {} : { workflow: f.workflow }) });
    try {
      const result = await client.callTool({ name: TOOL_NAMES.readSummarizeDeepbookAccountInventory, arguments: {} });
      expect(result.isError).toBe(true);
      const error = (textPayload(result) as { error: { kind: string; details: Record<string, any> } }).error;
      const unavailable = condition === "unavailable" || condition === "workflow_absent";
      expect(error.kind).toBe(condition === "database_error" ? "internal_error" : unavailable ? "wallet_unavailable" : ["missing_selection", "cleared"].includes(condition) ? "active_account_not_set" : "input_invalid");
      expect(error.details.field).toBeUndefined(); expect(error.details.action).not.toBe("provide_account");
      expect(JSON.stringify(error)).not.toMatch(/Please provide a Sui address|PRIVATE SDK FAILURE|PRIVATE DB FAILURE/);
      expect(inventory).not.toHaveBeenCalled();
      if (condition === "cleared") expect(error.details.message).toContain("The saved read address was cleared in Settings");
      if (!unavailable && condition !== "database_error") {
        expect(error.details.followUp).toMatchObject({ tool: TOOL_NAMES.sessionGetInteractionStatus,
          answerFields: ["walletAvailability", "connection", "pendingWalletConnections", "assetReadAccount"] });
        const tools = (await client.listTools()).tools;
        expect(tools.some((tool) => tool.name === error.details.followUp.tool)).toBe(true);
        const state = (textPayload(await client.callTool({ name: error.details.followUp.tool, arguments: {} })) as { data: unknown }).data;
        for (const field of error.details.followUp.answerFields) expect(state).toHaveProperty(field);
        expect(tools.find((tool) => tool.name === TOOL_NAMES.readSummarizeDeepbookAccountInventory)!.inputSchema.properties).not.toHaveProperty("account");
      }
      for (const [name, args] of [
        [TOOL_NAMES.readSummarizeWalletAssets, { account: walletAccount }],
        [TOOL_NAMES.readClassifyWalletAssets, { account: walletAccount }],
        [TOOL_NAMES.readPreviewIntentEvidence, { account: walletAccount, intentKind: "cover_payment_like_amount", denomination: "dollar", requiredDisplayAmount: "1000" }]
      ] as const) expect(textPayload(await client.callTool({ name, arguments: args }))).toMatchObject({ ok: true });
      if (condition === "missing_selection") {
        await f.approve();
        expect(textPayload(await client.callTool({ name: TOOL_NAMES.readSummarizeDeepbookAccountInventory, arguments: {} }))).toMatchObject({ ok: true, data: { account: f.account } });
        expect(inventory).toHaveBeenCalledOnce();
      }
      expect(f.sign).not.toHaveBeenCalled(); expect(f.submit).not.toHaveBeenCalled();
    } finally { await client.close(); await server.close(); }
  }); } finally {
    if (finishDisconnect) {
      finishDisconnect();
      await vi.waitFor(() => expect(f.run(() => f.records.connection(connectionId!)?.sdkPending)).toBe(false));
    }
    inventory.mockRestore(); f.close();
  }
});


it("asks for an explicit address across activity reads after Clear without changing the live wallet", async () => {
  const f = await walletWorkflowFixture();
  try { await f.run(async () => {
    const { connection } = await f.approve();
    const { client, server, sessions } = await connectTestClient({ activityStore: f.activity, workflow: f.workflow });
    try {
      const { session } = await sessions.createReviewSession([reviewPlan], f.now());
      await sessions.recordWalletConnected(session.id, f.account, f.now());
      await seedReadAddressCleared(f.activity);
      const current = f.records.currentConnection();
      const calls: Array<{ name: string; arguments: Record<string, unknown> }> = [
        { name: TOOL_NAMES.readListReviewActivity, arguments: {} },
        { name: TOOL_NAMES.readSummarizeReviewFunnel, arguments: {} },
        { name: TOOL_NAMES.readGetReviewSessionDetail, arguments: { reviewSessionId: session.id } },
        { name: TOOL_NAMES.readScanSuiAccountActivity, arguments: {} },
        { name: TOOL_NAMES.readSummarizeSuiActivityScan, arguments: {} },
        { name: TOOL_NAMES.readScanSuiFunctionActivity, arguments: { function: "0x2::coin::transfer" } },
        { name: TOOL_NAMES.readSummarizeSuiFunctionActivityScan, arguments: { function: "0x2::coin::transfer" } },
        { name: TOOL_NAMES.readSummarizeSuiAccountActivity, arguments: {} },
        { name: TOOL_NAMES.readGetAccountAssetTimeline, arguments: {
          start: "2026-06-26T19:40:00.000Z", end: "2026-06-26T20:10:00.000Z"
        } }
      ];
      for (const call of calls) {
        expect(textPayload(await client.callTool(call))).toMatchObject({ ok: false,
          error: { kind: "active_account_not_set", details: { action: "provide_account" } } });
        const explicit = textPayload(await client.callTool({ ...call, arguments: { ...call.arguments, account: f.account } }));
        expect(explicit).toMatchObject({ ok: true, data: call.name === TOOL_NAMES.readGetAccountAssetTimeline
          ? { account: f.account, coverage: { accountSource: "explicit_filter" } }
          : { accountSource: "explicit_filter" } });
      }
      expect(f.records.currentConnection()).toEqual(current);
      expect(f.workflow.resolveReviewTarget()).toEqual({ status: "available", connectionId: connection.connectionId, account: f.account });
      expect(f.transport.disconnect).not.toHaveBeenCalled(); expect(f.sign).not.toHaveBeenCalled(); expect(f.submit).not.toHaveBeenCalled();
    } finally { await client.close(); await server.close(); }
  }); } finally { f.close(); }
});

it("normalizes UTC inputs across all ten read tools before strict domain validation", async () => {
  const store = new TestSqliteActivityStore();
  await store.seedReadAccount(walletAccount, new Date("2026-06-26T00:00:00.000Z"));
  const { client, server } = await connectTestClient({ activityStore: store,
    readService: createTestReadService({ now: () => new Date(officialSource("pool_registry").fetchedAt) }) });
  const start = "2026-06-26T19:40:00", end = "2026-06-26T20:10:00";
  const scope = { from: `${start}.000Z`, to: `${end}.000Z` };
  const calls = [
    { name: TOOL_NAMES.readGetDeepbookUsdcPriceHistory,
      input: { poolName: "SUI_USDC", start: `${start}Z`, end: `${end}Z`, interval: "15m" },
      expected: { requested: { range: { start: `${start}.000Z`, end: `${end}.000Z`, interval: "15m" } } } },
    { name: TOOL_NAMES.readGetDeepbookUsdcPriceAtTime,
      input: { poolName: "SUI_USDC", targetTime: `${start}Z` },
      expected: { target: { targetTime: `${start}.000Z` } } },
    ...[TOOL_NAMES.readListReviewActivity, TOOL_NAMES.readSummarizeReviewFunnel, TOOL_NAMES.readSummarizeSuiAccountActivity]
      .map((name) => ({ name, input: { account: walletAccount, from: `${start}Z`, to: `${end}Z` }, expected: { dataScope: scope } })),
    ...[TOOL_NAMES.readScanSuiAccountActivity, TOOL_NAMES.readScanSuiFunctionActivity,
      TOOL_NAMES.readSummarizeSuiActivityScan, TOOL_NAMES.readSummarizeSuiFunctionActivityScan]
      .map((name) => ({ name, input: { account: walletAccount, fromTimestamp: `${start}Z`, toTimestamp: `${end}Z`,
        ...(name === TOOL_NAMES.readScanSuiFunctionActivity || name === TOOL_NAMES.readSummarizeSuiFunctionActivityScan
          ? { function: "0x2::coin::transfer" } : {}) },
        expected: { persistence: { stored: true, scan: { fromTimestamp: scope.from, toTimestamp: scope.to } } } })),
    { name: TOOL_NAMES.readGetAccountAssetTimeline,
      input: { account: walletAccount, start: `${start}Z`, end: `${end}Z` },
      expected: { requestedRange: scope } }
  ];
  try {
    // Tool discovery also exercises the pinned SDK's JSON Schema conversion.
    const names = (await client.listTools()).tools.map((tool) => tool.name);
    for (const call of calls) {
      expect(names).toContain(call.name);
      expect(textPayload(await client.callTool({ name: call.name, arguments: call.input })), call.name)
        .toMatchObject({ ok: true, data: call.expected });
    }
  } finally { await client.close(); await server.close(); }
});

it("keeps reversed read ranges rejected after fractional seconds are normalized", async () => {
  const store = new TestSqliteActivityStore();
  await store.seedReadAccount(walletAccount);
  const { client, server } = await connectTestClient({ activityStore: store });
  const from = "2026-06-26T19:40:00.9Z", to = "2026-06-26T19:40:00.1Z";
  try {
    for (const call of [
      { name: TOOL_NAMES.readGetDeepbookUsdcPriceHistory, input: { poolName: "SUI_USDC", start: from, end: to } },
      { name: TOOL_NAMES.readListReviewActivity, input: { account: walletAccount, from, to } },
      { name: TOOL_NAMES.readScanSuiAccountActivity, input: { account: walletAccount, fromTimestamp: from, toTimestamp: to } },
      { name: TOOL_NAMES.readGetAccountAssetTimeline, input: { account: walletAccount, start: from, end: to } }
    ]) {
      expect(textPayload(await client.callTool({ name: call.name, arguments: call.input })), call.name)
        .toMatchObject({ ok: false, error: { kind: "input_invalid" } });
    }
  } finally { await client.close(); await server.close(); }
});

it("reports an unrecorded wallet session through the review gateway without creating another review or financial effect", async () => {
  const f = await walletWorkflowFixture();
  try { await f.run(async () => {
    const { connection } = await f.approve(), ready = await f.prepare(connection.connectionId);
    const { client, server } = await connectTestClient({ activityStore: f.activity, workflow: f.workflow,
      sessions: f.sessions, cards: { store: f.cards } });
    const createSession = vi.spyOn(f.sessions, "createReviewSession"), createCard = vi.spyOn(f.cards, "create");
    try {
      const originalReview = f.sessions.readReviewSession(ready.session.id);
      expect(originalReview).toMatchObject({ status: "ready_for_wallet_review", walletConnectionId: connection.connectionId, account: f.account });
      f.notify({ topic: "unrecorded-gateway-session", grants: suiGrants([f.account]), expiresAt: connection.expiresAt });
      expect(f.runtime.availability().status).toBe("available");
      expect(f.records.isUsableConnection(connection.connectionId)).toBe(true);
      const result = await client.callTool({ name: TOOL_NAMES.actionStartReview, arguments: { intent: {
        type: "swap", from: { symbol: "SUI", amount: "1" }, to: { symbol: "USDC" }, maxSlippageBps: 50, protocol: "deep"
      } } });
      expect(result.isError).toBe(true);
      expect(textPayload(result)).toMatchObject({ ok: false, error: { kind: "input_invalid",
        details: { reason: "connection_state_unconfirmed", action: "check_exact_wallet_account" } } });
      expect(createSession).not.toHaveBeenCalled(); expect(createCard).not.toHaveBeenCalled();
      expect(f.sessions.readReviewSession(ready.session.id)).toEqual(originalReview);
      expect(f.records.currentRequest(ready.session.id)).toBeUndefined();
      expect(f.quote).toHaveBeenCalledOnce(); expect(f.connect).toHaveBeenCalledOnce();
      expect(f.transport.disconnect).not.toHaveBeenCalled(); expect(f.sign).not.toHaveBeenCalled(); expect(f.submit).not.toHaveBeenCalled();
    } finally { createSession.mockRestore(); createCard.mockRestore(); await client.close(); await server.close(); }
  }); } finally { f.close(); }
});

it("resumes one market read on its owning MCP connection and never replays a lost handle", async () => {
  const market = createTestDeepbookCandleSource();
  const readPools = market.fetchPools.bind(market);
  const started = Promise.withResolvers<void>(), gate = Promise.withResolvers<void>();
  const source = vi.spyOn(market, "fetchPools").mockImplementation(async (...args) => {
    started.resolve(); await gate.promise; return readPools(...args);
  });
  const service = createTestReadService({ deepbookCandleSource: market, now: () => new Date(officialSource("pool_registry").fetchedAt) });
  const { client, server } = await connectTestClient({readService:service});
  const second = await connectTestClient({readService:service});
  const name = TOOL_NAMES.readGetDeepbookUsdcPriceHistory;
  try {
    const { tools } = await client.listTools();
    for (const [tool, times] of [
      [name, { start: "2026-06-26T00:00:00Z", end: "2026-06-26T01:00:00Z" }],
      [TOOL_NAMES.readGetDeepbookUsdcPriceAtTime, { targetTime: "2026-06-26T00:00:00Z" }]
    ] as const) {
      const wireSchema = tools.find(entry => entry.name === tool)!.inputSchema;
      const published = z.fromJSONSchema(wireSchema as Parameters<typeof z.fromJSONSchema>[0]);
      expect(published.safeParse({ ...times, poolId: officialPoolFixture().pool_id.toUpperCase() }).success).toBe(true);
      expect(published.safeParse({ ...times, poolId: "0x" + "zz".repeat(32) }).success).toBe(false);
    }
    const input = {poolName:"SUI_USDC", start:"2026-06-26T00:00:00Z", end:"2026-06-26T01:00:00Z"};
    const reading = client.callTool({name,arguments:input});
    await started.promise;
    const equivalent = client.callTool({name,arguments:{...input,poolName:"sui_usdc",interval:"15m"}});
    const first = await reading;
    const pending = z.object({data:z.object({status:z.literal("running"),requestId:z.uuid(),nextRead:z.object({
      tool:z.literal(name),arguments:z.object({requestId:z.uuid()})
    })})}).parse(first.structuredContent).data;
    expect(pending.nextRead.arguments.requestId).toBe(pending.requestId);
    expect((await equivalent).structuredContent).toMatchObject({data:{status:"running",requestId:pending.requestId}});
    const poll = {name, arguments:pending.nextRead.arguments};
    expect((await second.client.callTool(poll)).structuredContent).toMatchObject({data:{status:"request_unavailable"}});
    expect((await client.callTool({...poll,name:TOOL_NAMES.readGetDeepbookUsdcPriceAtTime})).structuredContent).toMatchObject({data:{status:"request_unavailable"}});
    expect((await client.callTool({name,arguments:{...input,...poll.arguments}})).isError).toBe(true);
    gate.resolve();
    const result = await client.callTool(poll);
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({ok:true,data:{status:expect.not.stringMatching(/running|request_unavailable/)}});
    expect((await client.callTool(poll)).structuredContent).toEqual(result.structuredContent);
    expect(source).toHaveBeenCalledTimes(1);
  } finally {
    gate.resolve(); await client.close(); await server.close(); await second.client.close(); await second.server.close();
  }
}, 12000);

it("binds a new timeline to the current account and resumes an earlier account only by handle", async () => {
  const service = createTestReadService();
  const readerForRequest = service.priceHistoryReaderForRequest.bind(service);
  const gate = Promise.withResolvers<void>();
  const read = vi.spyOn(service,"priceHistoryReaderForRequest").mockImplementation((...args) => {
    const reader = readerForRequest(...args);
    return async input => { await gate.promise; return reader(input); };
  });
  const {client,server,activityStore} = await connectTestClient({readService:service});
  const name = TOOL_NAMES.readGetAccountAssetTimeline;
  const input = {start:"2026-06-26T19:40:00.000Z",end:"2026-06-26T20:10:00.000Z"};
  try {
    await seedCurrentReadAccount(activityStore,walletAccount);
    await activityStore.recordExternalActivityScan({
      scanId:"pending", continuity:{sourceLower:activityIndexGenesis,rootScanId:"pending"}, account:walletAccount, kind:"account_scan", relationship:"affected",
      fromTimestamp:input.start,toTimestamp:input.end,limit:1,...activityEndpoint,chainIdentifier:"mainnet-chain",
      fetchedAt:input.end,hasMore:false,windowComplete:true,sourceUpperTimestamp:input.end,sourceUpperCheckpoint:"123",
      transactions:[{digest:"7".repeat(44),relationship:"affected",checkpoint:"123",timestamp:input.start,status:"success",details:transactionDetails}]
    });
    const pending = await client.callTool({name,arguments:input});
    const {requestId} = z.object({data:z.object({status:z.literal("running"),requestId:z.uuid()})}).parse(pending.structuredContent).data;
    await seedReadAddressCleared(activityStore);
    expect((await client.callTool({name,arguments:input})).isError).toBe(true);
    await seedCurrentReadAccount(activityStore,replacementWalletAccount);
    expect((await client.callTool({name,arguments:input})).structuredContent).toMatchObject({data:{account:replacementWalletAccount,netFlowBars:[]}});
    gate.resolve();
    expect((await client.callTool({name,arguments:{requestId}})).structuredContent).toMatchObject({data:{account:walletAccount,netFlowBars:[{coinType:"0x2::sui::SUI"}]}});
  } finally {
    gate.resolve();read.mockRestore();await client.close();await server.close();
  }
},12000);

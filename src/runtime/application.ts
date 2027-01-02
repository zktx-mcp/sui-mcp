import type { PredictSimulation } from "../core/session/predictSimulation.js";
import { predictStream } from "../core/read/predictStream.js";
import { confirmOrderWindow } from "../core/read/predictOrder.js";
import { observePredictOrder } from "../core/read/predictOrderHistory.js";
import { prepareRuntimeDatabase } from "./prepareRuntimeDatabase.js";
import { DeepbookChartIndexer } from "../core/read/deepbookChartIndexer.js";
import { withRpcDeadline } from "../core/suiEndpoint.js";
import { createRuntimeReviewComposition } from "./reviewComposition.js";
import { acquireDataDirectoryOwner } from "./shared/ownerLease.js";
import { readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { WalletSdkProcess } from "./walletSdkProcess.js";
import { WALLETCONNECT_PROJECT_ID } from "./walletConnectConfig.js";
import { WalletWorkflow } from "../core/session/walletWorkflow.js";
import { SettingsWorkflow, PREDICT_BOUNDARY_TIMEOUT_MS } from "../core/session/settingsWorkflow.js";
import { SettingsFileStore } from "../core/session/settingsFileStore.js";
import { randomUUID } from "node:crypto";
import { SqliteActivityStore } from "../core/activity/sqliteActivityStore.js";
import { validateSealedBackup } from "./localBackupWorker.js";
import { validateSupportedAdapterLifecycle } from "../adapters/adapterLifecycleValidators.js";
import { ADAPTER_PROMPT_SURFACES } from "../adapters/adapterPromptSurfaces.js";
import { TransactionActivityService } from "../core/activity/transactionActivityService.js";
import { createSuiReadService } from "../core/read/readService.js";
import { predictAccountIdentity } from "../core/read/predictAccountIdentity.js";
import { predictClock, readPredictSlots } from "../core/read/deepbookPredict.js";
import { accountBalance, predictWrapperState, readPredictExposure, readPredictFunds } from "../core/read/predictFunds.js";
import { mainnetPredictSource, predictReadClient } from "../core/read/deepbookPredict.js";
import { ordered, PREDICT_PAGE } from "../core/read/predictObservation.js";
import { verifySuiChainReceipt } from "../core/action/suiChainReceiptVerifier.js";
import { readPublicChainReceipt } from "../core/action/suiChainReceiptReader.js";
import { createMcpServer } from "../mcp/server.js";
import { PRODUCT_DISPLAY_NAME, SERVER_NAME, SERVER_NETWORK, SERVER_VERSION } from "../mcp/serverInfo.js";
import { createReviewRequestHandler } from "../review-server/server.js";
import { DEFAULT_SUI_GRAPHQL_URL, DEFAULT_SUI_GRPC_URL, composeRuntimeConfig, type BootConfig } from "./config.js";
import { ChainCandleSource } from "../core/read/chainCandleSource.js";
import { RuntimeLocalSettingsService } from "./localSettingsService.js";
import type { Logger } from "./logger.js";
import { verifyMainnetGraphqlEndpoint, verifyMainnetGrpcEndpoint } from "./suiEndpoint.js";
import { GraphqlSuiTransactionActivitySource } from "./suiTransactionGraphqlSource.js";

import type { CardStore } from "../core/session/cardSessionStore.js";
import { createCardStore } from "../mcp-ui/readCards.js";
import { createDeepbookUsdcChartService } from "../core/read/deepbookUsdcChartService.js";
import { RuntimeDataAccess } from "./shared/dataAccess.js";
import { createInternalMcpHandler } from "./shared/mcpHttp.js";
import type { SharedApplication } from "./shared/server.js";

export async function createRuntimeApplication(bootConfig: BootConfig, logger: Logger, ownerId: string = randomUUID(),
  openDatabase = prepareRuntimeDatabase(bootConfig.activityDatabasePath)): Promise<SharedApplication> {
  const access = new RuntimeDataAccess();
  const owner = new AbortController();
  const ownership = acquireDataDirectoryOwner(bootConfig.activityDatabasePath);
  let walletRuntime: WalletSdkProcess | undefined;
  let activityStore: SqliteActivityStore | undefined;
  let cards: CardStore | undefined;
  let workflow: WalletWorkflow | undefined;
  let settings: SettingsWorkflow | undefined;
  let marketSource: ChainCandleSource | undefined;
  let chart: ReturnType<typeof createDeepbookUsdcChartService> | undefined;
  try {
    const store = new SqliteActivityStore({
      databasePath: bootConfig.activityDatabasePath, openDatabase,
      guardDatabase: access.guardDatabase,
      validateAdapterLifecycle: validateSupportedAdapterLifecycle
    });
    activityStore = store;
    const preferencesRepository = store.createPreferencesRepository();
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
    const localSettings = new RuntimeLocalSettingsService({
      preferencesRepository,
      env: process.env,
      defaultSuiGrpcUrl: DEFAULT_SUI_GRPC_URL,
      defaultSuiGraphqlUrl: DEFAULT_SUI_GRAPHQL_URL,
      bootSuiGrpcUrl: config.suiGrpcUrl,
      bootSuiGraphqlUrl: config.suiGraphqlUrl
    });
    // The submission procedure runs these current checks itself: the actual
    // Sui mainnet identity of the submission endpoint, and the wallet run that
    // is current when the stored session is looked up.
    const workflowRecords = store.createWalletWorkflowStore(ownerId, () => new Date(), () => walletRuntime?.snapshot(), {
      verifyNetwork: async signal => {
        if (await readChainIdentifier(signal) !== config.expectedChainIdentifier) throw new Error("Sui mainnet verification failed.");
      },
      currentRun: () => {
        if (!walletRuntime) throw new Error("The wallet service is unavailable.");
        return walletRuntime.bind();
      }
    });
    const localData = store.createLocalDataService({
      advanceRequestDeadlines: (now) => workflowRecords.advanceRequestDeadlines(now),
      // Outcomes and Connect answers or removal results this owner holds but
      // has not saved yet; reset and restore wait for them.
      hasUnsavedWalletOutcome: () => workflowRecords.hasUnsavedSignatureOutcome() || !!workflow?.hasHeldConnectionWork(),
      onDataReplaced: () => { access.dataReplaced(); workflow?.dataReplaced(); settings?.dataReplaced(); chart?.clearCache(); marketSource?.reset(); },
      suiGrpcUrl: DEFAULT_SUI_GRPC_URL,
      suiGraphqlUrl: DEFAULT_SUI_GRAPHQL_URL,
      verifySuiGrpcUrl: async (url) => {
        await verifyMainnetGrpcEndpoint({
          url, signal: owner.signal,
          expectedChainIdentifier: config.expectedChainIdentifier
        });
      },
      verifySuiGraphqlUrl: async (url) => {
        await verifyMainnetGraphqlEndpoint({
          url, signal: owner.signal,
          expectedChainIdentifier: config.expectedChainIdentifier
        });
      }
    });
    marketSource = new ChainCandleSource(suiClient, config.graphqlUrl, config.grpcUrl);
    const readService = createSuiReadService({
      client: suiClient,
      network: config.network,
      chainIdentifier,
      coinMetadataCache: store.createCoinMetadataCache(),
      predictSource: mainnetPredictSource(config.grpcUrl),
      deepbookCandleSource: marketSource
    });
    const readChainIdentifier = async (signal?: AbortSignal) => {
      const response = await withRpcDeadline(8_000, abort =>
        suiClient.ledgerService.getServiceInfo({}, { timeout: 8_000, abort }).response,
        signal ? AbortSignal.any([signal, owner.signal]) : owner.signal);
      if (!response.chainId) throw new Error("The Sui endpoint did not report its chain identifier.");
      return response.chainId;
    };
    const chainReceiptVerifier = (input: Parameters<typeof verifySuiChainReceipt>[1]) =>
      verifySuiChainReceipt(
        {
          client: suiClient, readChainIdentifier, includeDisplay: true,
          network: config.network,
          expectedChainIdentifier: config.expectedChainIdentifier
        },
        input
      );
    const publicChainReceiptReader = (input: Parameters<typeof readPublicChainReceipt>[1]) =>
      readPublicChainReceipt(
        {
          client: suiClient,
          network: config.network,
          expectedChainIdentifier: config.expectedChainIdentifier,
          readChainIdentifier,
          verifiedOrderEnqueue: (digest,sender) => workflowRecords.verifiedOrderEnqueue(digest,sender),
          reviewedFunding: (digest, sender) => workflowRecords.reviewedFunding(digest, sender),
          reviewedOutputGuard: (digest, sender) => workflowRecords.reviewedOutputGuard(digest, sender),
          resolveCoinUnit: (coinType) => readService.resolveCoinUnit(coinType)
        },
        input
      );
    const { sessions, computation: reviewComputationDeps } = createRuntimeReviewComposition({ store, logger, ownerId,
      client: suiClient, grpcUrl: config.grpcUrl, chainIdentifier, expectedChainIdentifier: config.expectedChainIdentifier, readService });
    const predictUrl = new URL(PREDICT_PAGE, `http://${config.reviewHost}:${config.reviewPort}`).href;
    const marketReadLifetime = () => AbortSignal.any([owner.signal, marketSource!.signal]);
    const observeFunds = async <T>(reader: (client: ReturnType<typeof predictReadClient>, account: string, signal: AbortSignal) => Promise<T>,
      account: string, requestSignal: AbortSignal) => {
      const lifetime = AbortSignal.any([marketReadLifetime(), requestSignal]);
      const signal = AbortSignal.any([lifetime, AbortSignal.timeout(8_000)]);
      const observation = await reader(predictReadClient(config.grpcUrl, signal), account, signal);
      lifetime.throwIfAborted();
      return observation;
    };
    const simulationViews = new Map<string, PredictSimulation>();
    const httpHandler = createReviewRequestHandler({
      logger,
      predict: {
        url: predictUrl,
        stream: predictStream(config.grpcUrl,marketReadLifetime),
        simulation(gameId, expiresAt, follow) {
          access.assertCurrent();
          return simulationViews.get(gameId)?.view(gameId, expiresAt, follow);
        },
        saved(proof,page) {
          access.assertCurrent();
          return workflow && store.predictRounds.readPrivate(proof,page,workflow);
        },
        async read(input, signal) {
          access.assertCurrent();
          const result = await readService.readDeepbookPredict(input, AbortSignal.any([marketReadLifetime(), signal]));
          access.assertCurrent();
          return result;
        }
      }
    });
    const cardRecords = store.createCardRecordStore();
    let metadata: { description: string; homepage: string } | undefined;
    try {
      metadata = JSON.parse(await readFile(new URL("../../package.json", import.meta.url), "utf8")) as {
        description: string; homepage: string;
      };
    } catch {
      logger.error("WalletConnect initialization unavailable", { stage: "initialization_failed" });
    }
    walletRuntime = new WalletSdkProcess({ projectId: WALLETCONNECT_PROJECT_ID, dataDirectory: dirname(bootConfig.activityDatabasePath),
      ...(metadata ? { metadata: { name: PRODUCT_DISPLAY_NAME, description: metadata.description, url: metadata.homepage } } : {}) });
    workflow = new WalletWorkflow({ records: workflowRecords, sessions, ownerId,
      runtime: walletRuntime, computation: reviewComputationDeps, verifyReceipt: chainReceiptVerifier, signatureClient: suiClient,
      assertCurrent: access.assertCurrent, bindExternalEvent: (work) => access.bind(work), logger,
      invocationMarks: () => access.invocationMarks(),
      confirmOrder: (terms,ownerSignal) => withRpcDeadline(8000, signal =>
        confirmOrderWindow(predictReadClient(config.grpcUrl,signal),terms,signal),ownerSignal).catch(() => false),
      observeOrder: (order,digest,ownerSignal) => {
        const signal = AbortSignal.any([ownerSignal, AbortSignal.timeout(8000)]);
        return observePredictOrder(predictReadClient(config.grpcUrl,signal),order,digest,signal);
      },
      checkPredictWrapper: (account, ownerSignal) => withRpcDeadline(8000, async signal => {
        await predictClock(suiClient, signal);
        return predictWrapperState(suiClient, account, signal);
      }, ownerSignal).catch(() => "unavailable" as const),
      readPostFundingBalance: (account, ownerSignal) => withRpcDeadline(8000, async signal => {
        const balance = await accountBalance(suiClient, account, signal);
        const time = await predictClock(suiClient, signal);
        return balance ? { account, wrapperId: predictAccountIdentity(account).wrapperId, availableUsdcRaw: balance.raw,
          observedAt: new Date(Number(time.time)).toISOString() } : undefined;
      }, ownerSignal),
      submitTransaction: (transaction, signature) => suiClient.core.executeTransaction({ transaction, signatures: [signature] })
    });
    const settingsRecords = store.createSettingsWorkflowStore(ownerId);
    settings = new SettingsWorkflow({ records: settingsRecords, files: new SettingsFileStore(dirname(bootConfig.activityDatabasePath)),
      predictClock: () => withRpcDeadline(PREDICT_BOUNDARY_TIMEOUT_MS, signal =>
        predictClock(predictReadClient(config.grpcUrl,signal),signal),marketReadLifetime()),
      readPredictExposure: account => observeFunds(readPredictExposure, account, owner.signal),
      activity: store, localData, validateUpload: validateSealedBackup, preferences: preferencesRepository, wallet: workflow, assertCurrent: access.assertCurrent, runMaintenance: (work) => access.run(work),
      resolveEndpoint: (input) => localSettings.resolveEndpointChange(input),
      verifyEndpoint: (input) => localSettings.prepareEndpointChange(input),
      interruptRun: (runId) => workflowRecords.invalidateWalletRun("wallet_service_restarted", new Date(), runId),
      readFacts: async () => localData.readWithCounts(() => {
        const context = workflow!.currentConnectionContext(), account = store.getActiveAccountSync();
        const observedAt = context.walletObservation?.observedAt;
        return { server: { name: SERVER_NAME, version: SERVER_VERSION, network: SERVER_NETWORK },
          localSettings: localSettings.getLocalSettingsSync((key) => preferencesRepository.getLocalSettingSync(key)),
          ...(account ? { readAddress: account.address, readConnectionId: account.connectionId } : {}),
          assetReadAccount: context.assetReadAccount, walletAvailability: context.walletAvailability,
          ...(context.connectionReconciliationRequired ? { connectionReconciliationRequired: true as const } : {}),
          ...(observedAt ? { observedAt } : {}) };
      }) });
    settings.recoverOwner();
    await workflow.start();

    chart = createDeepbookUsdcChartService({ source: marketSource, indexer: new DeepbookChartIndexer(() => marketSource!.signal), assertCurrent: access.assertCurrent });
    cards = createCardStore({ readService, publicChainReceiptReader, chart, records: cardRecords, ownerId, assertCurrent: access.assertCurrent, logger, workflow, settings });
    const transactionActivityService = new TransactionActivityService({
        activityStore: store,
        source: new GraphqlSuiTransactionActivitySource({
          url: config.graphqlUrl,
          expectedChainIdentifier: config.expectedChainIdentifier
        })
      });
    const mcp = createInternalMcpHandler(() => createMcpServer({
      marketReadLifetime,
      predictUrl, simulationViews,
      predictHistory: request => {
        const signal = AbortSignal.any([marketReadLifetime(),request,AbortSignal.timeout(8000)]);
        const client = predictReadClient(config.grpcUrl,signal);
        const clock = () => predictClock(client,signal);
        return { clock, async read(expiries) {
          const start = await clock();
          const slots = await readPredictSlots(client,expiries.map(at => BigInt(Date.parse(at))),signal);
          const end = await clock();
          if (!ordered(start,end)) throw Error("Stale market lookup.");
          return slots.map((slot,i) => {
            const expiresAt = expiries[i]!, checkpoint = String(end.checkpoint);
            const registryRead = {start:{checkpoint:String(start.checkpoint),ledgerMs:String(start.time)},endLedgerMs:String(end.time)};
            if (slot === "unavailable") return null;
            if (typeof slot === "string") return {kind:slot,expiresAt,checkpoint,registryRead};
            if (slot.settlement !== null && end.time < slot.expires) return null;
            return { kind:"market" as const, expiresAt,checkpoint,registryRead,marketId:slot.id,tickSize:String(slot.tickSize),
              referenceRaw:slot.reference === null ? null : String(slot.reference),priceRaw:slot.settlement === null ? null : String(slot.settlement) };
          });
        }};
      },
      predictFunds: (account, signal) => observeFunds(readPredictFunds, account, signal),
      assertCurrent: access.assertCurrent,
      cards: { store: cards! },
      workflow,
      promptSurfaces: ADAPTER_PROMPT_SURFACES,
      sessions,
      activityStore: store,
      readService,
      transactionActivityService,
      localSettings,
      logger
    }), (work) => access.invocation(work));

    access.ready();
    void access.run(() => settings!.cleanupAfterOwnerChange()).catch(() => {
      try { logger.error("Temporary settings file cleanup is incomplete", { stage: "settings_file_cleanup" }); } catch { /* Stored cleanup facts remain authoritative. */ }
    });
    return {
      handleMcp: (request, response) => access.run(() => mcp.handle(request, response)),
      handleHttp: (request, response) => access.run(() => httpHandler(request, response)),
      async close() {
        owner.abort(); workflow?.stop(); cards?.stop(); chart?.clearCache();
        try { await settings!.close(); }
        finally { access.close(); try { await walletRuntime!.close(); } finally { try { await mcp.close(); } finally { marketSource?.close(); store.close(); ownership.close(); } } }
      }
    };
  } catch (error) {
    workflow?.stop(); access.close(); cards?.stop();
    try { await walletRuntime?.close(); } finally { marketSource?.close(); activityStore?.close(); ownership.close(); }
    throw error;
  }
}

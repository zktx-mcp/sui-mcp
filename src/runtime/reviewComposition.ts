import { verifyPredictProjection } from "../adapters/deepbook/predictFundingReview.js";
import { verifyInstalledMinimum } from "../adapters/reviewAdapters.js";
import { validateSupportedAdapterLifecycle } from "../adapters/adapterLifecycleValidators.js";
import type { SqliteActivityStore } from "../core/activity/sqliteActivityStore.js";
import type { ReviewComputationDeps } from "../core/review/reviewComputation.js";
import { LocalSessionStore, type LocalSessionStoreOptions } from "../core/session/sessionStore.js";
import { createRuntimeReviewDependencies } from "./reviewDependencies.js";

/**
 * Review sessions, private review artifacts and local transaction material for
 * one SQLite database. The product runtime and the mainnet read smoke both use
 * this composition, so the material producers and the session store's
 * pre-storage and re-read verification use the same material store and
 * verifiers. It creates no wallet runtime, card permission or submission path.
 */
export function createRuntimeReviewComposition(options: {
  store: SqliteActivityStore;
  logger: LocalSessionStoreOptions["logger"];
  ownerId?: string | undefined;
} & Omit<Parameters<typeof createRuntimeReviewDependencies>[0], "materialStore" | "game">): {
  sessions: LocalSessionStore;
  computation: ReviewComputationDeps;
} {
  const { store, logger, ownerId, ...network } = options;
  const materialStore = store.createTransactionMaterialStore();
  const sessions = new LocalSessionStore({
    verifyPredict: verifyPredictProjection,
    verifySwapMinimum: verifyInstalledMinimum,
    activityStore: store,
    transactionMaterialStore: materialStore,
    logger,
    validateAdapterLifecycle: validateSupportedAdapterLifecycle,
    sessions: store.createSessionRecordStore(),
    artifacts: store.createPrivateReviewArtifactStore(),
    ...(ownerId === undefined ? {} : { ownerId })
  });
  return { sessions, computation: createRuntimeReviewDependencies({ ...network, materialStore, game: (account, selection, reviewSessionId) => store.predictGame(account,selection,reviewSessionId) }) };
}

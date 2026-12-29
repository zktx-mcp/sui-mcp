import { createDeepbookSwapTransactionMaterialDigestProducer } from "../../src/adapters/deepbook/deepbookTransactionMaterialProducer.js";
import type { GrpcTypes } from "@mysten/sui/grpc";
import type { DeepbookSwapReviewQuoteSource } from "../../src/adapters/deepbook/deepbookReviewEvidence.js";
import { validateSupportedAdapterLifecycle } from "../../src/adapters/adapterLifecycleValidators.js";
import { buildSupportedReviewAdapters } from "../../src/adapters/reviewAdapters.js";
import { createDeepbookSwapHumanReadableReviewProducer } from "../../src/adapters/deepbook/deepbookHumanReviewProducer.js";
import { createTransactionObjectOwnershipProducer, type TransactionObjectOwnershipObjectSource } from "../../src/core/action/transactionObjectOwnershipProducer.js";
import { createReviewTimeSimulationProducer, type ReviewTimeSimulationClient } from "../../src/core/action/reviewTimeSimulationEvidence.js";
import { producePtbVisualizationArtifact } from "../../src/core/action/ptbVisualizationProducer.js";
import type { LocalTransactionMaterialStore } from "../../src/core/session/transactionMaterialStore.js";
import { fixtureObjectReference, isFixtureSharedObject, recordTestTransactionMaterial } from "./transactionMaterial.js";

// Review computation over one caller-supplied material store. Quote, object,
// epoch/balance and simulation responses are synthetic sources; transaction
// building (real SDK), digest, funding, ownership, human review, simulation
// verification and contract assembly are the product code. This does not
// establish mainnet results, wallet acceptance or adapter-build success.
export function createFixtureReviewComputation(options: {
  materialStore: LocalTransactionMaterialStore;
  chainIdentifier: string;
  sourceAccount: () => string;
  simulation: ReviewTimeSimulationClient;
  quoteSource: DeepbookSwapReviewQuoteSource;
  availableDeepRaw?: string | undefined;
  addressBalance?: boolean | undefined;
  nodeExpiration?: GrpcTypes.TransactionExpiration | undefined;
}) {
  const { materialStore, chainIdentifier } = options;
  let lastBytes: Uint8Array | undefined;
  const objectSource: TransactionObjectOwnershipObjectSource = {
    async getObject({ objectId }) {
      const shared = isFixtureSharedObject(objectId);
      return { object: { objectId, ...fixtureObjectReference,
        owner: shared ? { $kind: "Shared", Shared: { initialSharedVersion: "1" } }
          : { $kind: "AddressOwner", AddressOwner: options.sourceAccount() },
        type: shared ? "0x2::clock::Clock" : "0x2::coin::Coin<0x2::sui::SUI>" } };
    }
  };
  const computation = { validateAdapterLifecycle: validateSupportedAdapterLifecycle,
    adapters: buildSupportedReviewAdapters({ deepbook: {
      deepbookQuoteSource: options.quoteSource,
      deepbookDeepBalanceSource: async () => options.availableDeepRaw ?? "25000",
      gasFeePolicySource: async () => ({ enabled: false, additionalTakerFeeRaw: "1000000" }),
      deepbookTransactionMaterialProducer: async (input) => {
        const material = await recordTestTransactionMaterial({ swap: input, materialStore, reviewSessionId: input.reviewSessionId,
          planId: input.plan.id, account: input.account, now: input.now, expiresAt: new Date(input.quotePolicy.expiresAt), includeSharedObject: true,
          addressBalance: options.addressBalance, nodeExpiration: options.nodeExpiration });
        lastBytes = materialStore.getTransactionMaterial(material.handle, input.now)!.transactionBytes;
        return { status: "completed" as const, evidence: material.handle, ...(material.guardCommand !== undefined ? { guardCommand: material.guardCommand } : {}), checks: [] };
      },
      deepbookTransactionMaterialDigestProducer: createDeepbookSwapTransactionMaterialDigestProducer({ materialStore }),
      transactionObjectOwnershipProducer: createTransactionObjectOwnershipProducer({ materialStore,
        fundingSource: { getCurrentSystemState: async () => ({ systemState: { epoch: "1" } }),
          getBalance: async ({ coinType }) => ({ balance: { coinType, addressBalance: "2000000000" } }) },
        objectSource,
        network: "mainnet", chainIdentifier, expectedChainIdentifier: chainIdentifier }),
      deepbookHumanReadableReviewProducer: createDeepbookSwapHumanReadableReviewProducer(),
      reviewTimeSimulationProducer: createReviewTimeSimulationProducer({ client: options.simulation, materialStore,
        network: "mainnet", chainIdentifier, expectedChainIdentifier: chainIdentifier }),
      ptbVisualizationProducer: (input) => producePtbVisualizationArtifact({ materialStore, ...input })
    } }) };
  return { computation, objectSource, lastBytes: () => lastBytes };
}

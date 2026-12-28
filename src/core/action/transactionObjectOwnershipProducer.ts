import { describeTransactionFunding, readTransactionFunding, TransactionFundingError, type TransactionFundingSource, type TransactionFundingEvidence } from "./transactionFunding.js";
import { Transaction } from "@mysten/sui/transactions";
import type { BlockedReason, RefreshReason, ReviewCheck } from "./types.js";
import {
  mapTransactionObjectOwnershipEvidenceToContractDraft,
  parseTransactionObjectOwnershipEvidence,
  readTransactionObjectUses,
  TRANSACTION_OBJECT_OWNERSHIP_EVIDENCE_VERSION,
  type TransactionObjectOwnership,
  type TransactionObjectOwnershipEvidence,
  type TransactionObjectOwnershipFact,
  type TransactionObjectReference,
  type TransactionObjectUse
} from "./transactionObjectOwnershipEvidence.js";
import {
  failReviewCheck,
  passReviewCheck
} from "./reviewCheckResults.js";
import { parseSuiAddress } from "../suiAddress.js";
import {
  isStaleLocalTransactionMaterialError,
  verifyLocalTransactionMaterialArtifacts,
  type LocalTransactionMaterialDigestCommitment,
  type LocalTransactionMaterialHandle,
  type LocalTransactionMaterialStore
} from "../session/transactionMaterialStore.js";

export type TransactionObjectOwnershipProducerInput = {
  materialHandle: LocalTransactionMaterialHandle;
  materialDigest: LocalTransactionMaterialDigestCommitment;
  now: Date;
};

export type TransactionObjectOwnershipProducerOutcome =
  | {
      status: "completed";
      evidence: TransactionObjectOwnershipEvidence;
      checks: ReviewCheck[];
    }
  | {
      status: "blocked";
      blockedReason: BlockedReason;
      checks: [ReviewCheck, ...ReviewCheck[]];
    }
  | {
      status: "refresh_required";
      refreshReason: RefreshReason;
      checks: [ReviewCheck, ...ReviewCheck[]];
    };

export type TransactionObjectOwnershipProducer = (
  input: TransactionObjectOwnershipProducerInput
) => TransactionObjectOwnershipProducerOutcome | Promise<TransactionObjectOwnershipProducerOutcome>;

export type TransactionObjectOwnershipProducerOptions = {
  materialStore: Pick<LocalTransactionMaterialStore, "getTransactionMaterial">;
  objectSource: TransactionObjectOwnershipObjectSource;
  fundingSource?: TransactionFundingSource;
  network: "mainnet";
  chainIdentifier: string;
  expectedChainIdentifier: string;
};

export type TransactionObjectOwnershipObjectSource = {
  getObject(input: {
    objectId: string;
  }): Promise<{ object: SuiObjectRead }>;
};

type SuiObjectRead = {
  objectId: string;
  version: string;
  digest: string;
  owner: SuiObjectOwnerLike;
  type: string;
};

type SuiObjectOwnerLike =
  | { $kind: "AddressOwner"; AddressOwner: string }
  | { $kind: "ObjectOwner"; ObjectOwner: string }
  | { $kind: "Shared"; Shared: { initialSharedVersion: string } }
  | { $kind: "Immutable"; Immutable: true }
  | { $kind: "ConsensusAddressOwner"; ConsensusAddressOwner: { startVersion: string; owner: string } }
  | { $kind: "Unknown" }
  | Record<string, unknown>;

export function createTransactionObjectOwnershipProducer(
  options: TransactionObjectOwnershipProducerOptions
): TransactionObjectOwnershipProducer {
  return async (input) => {
    if (options.network !== "mainnet" || options.chainIdentifier !== options.expectedChainIdentifier) {
      return {
        status: "blocked",
        blockedReason: "network_mismatch",
        checks: [
          failReviewCheck(
            "transaction_object_ownership_network_mismatch",
            "Object ownership network",
            "Object ownership evidence requires a verified Sui mainnet object source and matching mainnet chain identifier.",
            "network"
          )
        ]
      };
    }

    let materialHandle: LocalTransactionMaterialHandle;
    let materialDigest: LocalTransactionMaterialDigestCommitment;
    try {
      const verified = await verifyLocalTransactionMaterialArtifacts({
        materialStore: options.materialStore,
        transactionMaterial: input.materialHandle,
        transactionMaterialDigest: input.materialDigest,
        now: input.now
      });
      materialHandle = verified.transactionMaterial;
      materialDigest = verified.transactionMaterialDigest;
    } catch (error) {
      const check = failReviewCheck(
        "transaction_object_ownership_material_unavailable",
        "Object ownership material",
        "Object ownership evidence was not produced because the stored local transaction material was unavailable, stale, or not bound to its internal digest.",
        "adapter"
      );
      // The material store's structured failure decides refresh versus block.
      if (isStaleLocalTransactionMaterialError(error)) {
        return {
          status: "refresh_required",
          refreshReason: "quote_stale",
          checks: [check]
        };
      }
      return {
        status: "blocked",
        blockedReason: "object_resolution_failed",
        checks: [check]
      };
    }

    const material = options.materialStore.getTransactionMaterial(materialHandle, input.now);
    if (!material) {
      return {
        status: "refresh_required",
        refreshReason: "quote_stale",
        checks: [
          failReviewCheck(
            "transaction_object_ownership_material_unavailable",
            "Object ownership material",
            "Object ownership evidence was not produced because the stored local transaction material was unavailable or expired; refresh the review evidence before continuing.",
            "adapter"
          )
        ]
      };
    }

    let objectUses: TransactionObjectUse[];
    let funding: TransactionFundingEvidence;
    try {
      const transactionData = Transaction.from(material.transactionBytes).getData();
      const description = describeTransactionFunding(transactionData, materialHandle.account, options.chainIdentifier);
      funding = await readTransactionFunding(description, options.fundingSource);
      objectUses = readTransactionObjectUses(transactionData.inputs, description);
    } catch (error) {
      if (error instanceof TransactionFundingError) return fundingBlocked(error);
      return {
        status: "blocked",
        blockedReason: "object_resolution_failed",
        checks: [
          failReviewCheck(
            "transaction_object_ownership_refs_unavailable",
            "Object ownership refs",
            "Transaction funding and object ownership could not be verified because the stored material has invalid or unsupported account, gas, withdrawal, expiration or object references.",
            "adapter"
          )
        ]
      };
    }

    if (objectUses.length === 0) {
      return {
        status: "blocked",
        blockedReason: "object_resolution_failed",
        checks: [
          failReviewCheck(
            "transaction_object_ownership_refs_empty",
            "Object ownership refs",
            "Object ownership evidence requires at least one resolved transaction object reference.",
            "adapter"
          )
        ]
      };
    }
    const facts: TransactionObjectOwnershipFact[] = [];
    let referenceMismatch = false;
    for (const use of objectUses) {
      let object: SuiObjectRead;
      try {
        object = (await options.objectSource.getObject({ objectId: use.objectId })).object;
      } catch {
        return objectReadBlocked();
      }
      if (parseSuiAddress(object.objectId) !== use.objectId) {
        return objectReadBlocked();
      }
      const fact = classifyObjectOwnership({
        ...use,
        owner: object.owner,
        objectType: object.type,
        account: materialHandle.account
      });
      const problem = objectReferenceProblem(use.reference, object);
      if (!fact || problem === "unreadable") {
        return objectReadBlocked();
      }
      if (problem === "mismatch") referenceMismatch = true;
      facts.push(fact);
    }

    // An owner read for another version says nothing about the version this
    // transaction names, so the mismatch is reported before ownership is judged.
    if (referenceMismatch) {
      return {
        status: "refresh_required",
        refreshReason: "quote_stale",
        checks: [
          failReviewCheck(
            "transaction_object_reference_mismatch",
            "Object references",
            "The Sui mainnet read returned a different reference for an object than the one in the prepared transaction. Nothing was signed or submitted. Retry to prepare a new transaction.",
            "network"
          )
        ]
      };
    }

    const invalidFact = facts.find((fact) => !isAcceptableOwnershipFact(fact));
    if (invalidFact) {
      const blockedReason: BlockedReason = "object_resolution_failed";
      return {
        status: "blocked",
        blockedReason,
        checks: [
          failReviewCheck(
            "transaction_object_ownership_unverified",
            "Object ownership",
            "An object's ownership could not be confirmed, or an account-owned transaction or gas object belongs to a different account.",
            invalidFact.roles.includes("gas_object") ? "wallet" : "adapter"
          )
        ]
      };
    }

    let evidence: TransactionObjectOwnershipEvidence;
    try {
      evidence = parseTransactionObjectOwnershipEvidence({
        evidenceVersion: TRANSACTION_OBJECT_OWNERSHIP_EVIDENCE_VERSION,
        materialId: materialHandle.materialId,
        reviewSessionId: materialHandle.reviewSessionId,
        planId: materialHandle.planId,
        account: materialHandle.account,
        transactionDigest: materialDigest.transactionDigest,
        funding,
        objectCount: facts.length,
        objects: facts,
        verifiedAt: input.now.toISOString(),
        expiresAt: materialHandle.expiresAt
      });
    } catch {
      return objectReadBlocked();
    }
    const contractMapping = mapTransactionObjectOwnershipEvidenceToContractDraft(evidence);
    if (contractMapping.status === "unsupported") {
      return {
        status: "blocked",
        blockedReason: "object_resolution_failed",
        checks: [
          failReviewCheck(
            "transaction_object_ownership_contract_mapping_unsupported",
            "Object ownership contract mapping",
            `The object ownership checks could not be used for this transaction review. Reported reason: “${contractMapping.reason}”.`,
            contractMapping.roles.includes("gas_object") ? "wallet" : "adapter"
          )
        ]
      };
    }

    return {
      status: "completed",
      evidence,
      checks: [
        passReviewCheck(
          "transaction_object_ownership_verified",
          "Object ownership",
          "Checked the transaction objects against Sui mainnet. The gas objects and account-owned coins belong to the connected account; shared or immutable protocol objects are recorded separately. These ownership checks do not authorize wallet approval or guarantee execution.",
          "wallet"
        )
      ]
    };
  };
}

// Compares the reference in the transaction bytes with this mainnet read. An
// incomplete read shows neither agreement nor a mismatch. Whether an object that
// is not shared may fill a shared input is decided by the ownership rule.
function objectReferenceProblem(reference: TransactionObjectReference, object: SuiObjectRead): "mismatch" | "unreadable" | undefined {
  if (reference.kind === "exact_version") {
    if (!object.version || !object.digest) return "unreadable";
    return object.version === reference.version && object.digest === reference.digest ? undefined : "mismatch";
  }
  if (!isRecord(object.owner) || object.owner.$kind !== "Shared") return undefined;
  const initialSharedVersion = isRecord(object.owner.Shared) ? object.owner.Shared.initialSharedVersion : undefined;
  if (!initialSharedVersion) return "unreadable";
  return initialSharedVersion === reference.initialSharedVersion ? undefined : "mismatch";
}

function classifyObjectOwnership(input: TransactionObjectUse & {
  owner: SuiObjectOwnerLike;
  objectType: string;
  account: string;
}): TransactionObjectOwnershipFact | undefined {
  if (!isRecord(input.owner) || typeof input.owner.$kind !== "string") {
    return undefined;
  }
  if (typeof input.objectType !== "string") {
    return undefined;
  }

  if (input.owner.$kind === "AddressOwner") {
    const ownerAccount = parseSuiAddress(
      typeof input.owner.AddressOwner === "string" ? input.owner.AddressOwner : ""
    );
    if (!ownerAccount) {
      return undefined;
    }
    return {
      objectId: input.objectId,
      roles: input.roles,
      reference: input.reference,
      ownership: ownerAccount === input.account ? "owned_by_account" : "not_owned_by_account",
      ownerKind: "AddressOwner",
      ownerAccount,
      objectType: input.objectType,
      source: "stored_transaction_data_and_mainnet_object_read"
    };
  }

  if (input.owner.$kind === "Shared") {
    return ownershipFact(input, "shared_object", "Shared");
  }

  if (input.owner.$kind === "Immutable") {
    return ownershipFact(input, "immutable_object", "Immutable");
  }

  if (input.owner.$kind === "ObjectOwner") {
    return ownershipFact(input, "object_owner", "ObjectOwner");
  }

  if (input.owner.$kind === "ConsensusAddressOwner") {
    return ownershipFact(input, "consensus_address_owner", "ConsensusAddressOwner");
  }

  if (input.owner.$kind === "Unknown") {
    return ownershipFact(input, "unknown_owner", "Unknown");
  }

  return undefined;
}

function ownershipFact(
  input: TransactionObjectUse & { objectType: string },
  ownership: TransactionObjectOwnership,
  ownerKind: string
): TransactionObjectOwnershipFact {
  return {
    objectId: input.objectId,
    roles: input.roles,
    reference: input.reference,
    ownership,
    ownerKind,
    objectType: input.objectType,
    source: "stored_transaction_data_and_mainnet_object_read"
  };
}

function isAcceptableOwnershipFact(fact: TransactionObjectOwnershipFact): boolean {
  if (fact.ownership === "unknown_owner" || fact.ownership === "object_owner" || fact.ownership === "consensus_address_owner") {
    return false;
  }
  if (fact.roles.includes("gas_object")) {
    return fact.ownership === "owned_by_account";
  }
  if (fact.roles.includes("imm_or_owned_object") || fact.roles.includes("receiving_object")) {
    return fact.ownership === "owned_by_account" ||
      (fact.roles.includes("imm_or_owned_object") && fact.ownership === "immutable_object");
  }
  return fact.roles.every((role) => role === "shared_object")
    ? fact.ownership === "shared_object" || fact.ownership === "immutable_object"
    : false;
}

// Expiration, chain and balance failures keep distinct reasons and check ids so
// an ended epoch limit is never reported as missing funds or a failed source read.
function fundingBlocked(error: TransactionFundingError): TransactionObjectOwnershipProducerOutcome {
  const blockedReason: BlockedReason = error.kind === "insufficient_balance" || error.kind === "insufficient_gas" ? error.kind
    : error.kind === "chain_mismatch" ? "network_mismatch" : "object_resolution_failed";
  const source = error.kind === "unavailable" || error.kind === "chain_mismatch" ? "network"
    : error.kind === "insufficient_balance" || error.kind === "insufficient_gas" ? "wallet" : "adapter";
  return { status: "blocked", blockedReason,
    checks: [failReviewCheck("transaction_funding_" + error.kind, "Transaction funding", error.message, source)] };
}

function objectReadBlocked(): TransactionObjectOwnershipProducerOutcome {
  return {
    status: "blocked",
    blockedReason: "object_resolution_failed",
    checks: [
      failReviewCheck(
        "transaction_object_ownership_read_failed",
        "Object ownership read",
        "Object ownership evidence was not produced because a transaction object owner could not be read or classified from mainnet object state.",
        "network"
      )
    ]
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

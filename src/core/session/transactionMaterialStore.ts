import { randomUUID } from "node:crypto";
import { Transaction, TransactionDataBuilder, type TransactionData } from "@mysten/sui/transactions";
import { z } from "zod";
import type { UnknownRecord } from "../action/types.js";
import {
  normalizedSuiAddressSchema,
  parseSuiAddress,
  suiTransactionDigestSchema
} from "../suiAddress.js";

export const LOCAL_TRANSACTION_MATERIAL_KINDS = [
  "deepbook_swap_transaction_data", "deepbook_predict_funding_transaction_data", "deepbook_predict_order_transaction_data"
] as const;

export const LOCAL_TRANSACTION_MATERIAL_SOURCES = [
  "sui_mcp_built",
  "sui_mcp_verified"
] as const;

export type LocalTransactionMaterialKind = (typeof LOCAL_TRANSACTION_MATERIAL_KINDS)[number];
export type LocalTransactionMaterialSource = (typeof LOCAL_TRANSACTION_MATERIAL_SOURCES)[number];

export type LocalTransactionMaterialHandle = {
  materialId: string;
  reviewSessionId: string;
  planId: string;
  account: string;
  kind: LocalTransactionMaterialKind;
  source: LocalTransactionMaterialSource;
  createdAt: string;
  expiresAt: string;
};

export type LocalTransactionMaterialDigestCommitment = {
  materialId: string;
  reviewSessionId: string;
  planId: string;
  account: string;
  kind: LocalTransactionMaterialKind;
  source: LocalTransactionMaterialSource;
  digestKind: "sui_transaction_digest";
  transactionDigest: string;
  computedAt: string;
  expiresAt: string;
};

export type LocalTransactionMaterialRecord = LocalTransactionMaterialHandle & {
  transactionBytes: Uint8Array;
  redactedDiagnostics?: UnknownRecord | undefined;
};

const localTransactionMaterialKindSchema = z.enum(LOCAL_TRANSACTION_MATERIAL_KINDS);
const localTransactionMaterialSourceSchema = z.enum(LOCAL_TRANSACTION_MATERIAL_SOURCES);
const isoUtcStringSchema = z.string().refine((value) => {
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString() === value;
}, "Expected ISO 8601 UTC timestamp");

export const localTransactionMaterialHandleSchema = z.object({
  materialId: z.string().min(1),
  reviewSessionId: z.string().min(1),
  planId: z.string().min(1),
  account: normalizedSuiAddressSchema,
  kind: localTransactionMaterialKindSchema,
  source: localTransactionMaterialSourceSchema,
  createdAt: isoUtcStringSchema,
  expiresAt: isoUtcStringSchema
}).superRefine((value, ctx) => {
  if (Date.parse(value.expiresAt) <= Date.parse(value.createdAt)) {
    ctx.addIssue({
      code: "custom",
      path: ["expiresAt"],
      message: "expiresAt must be after createdAt"
    });
  }
});

export const localTransactionMaterialDigestCommitmentSchema = z.object({
  materialId: z.string().min(1),
  reviewSessionId: z.string().min(1),
  planId: z.string().min(1),
  account: normalizedSuiAddressSchema,
  kind: localTransactionMaterialKindSchema,
  source: localTransactionMaterialSourceSchema,
  digestKind: z.literal("sui_transaction_digest"),
  transactionDigest: suiTransactionDigestSchema,
  computedAt: isoUtcStringSchema,
  expiresAt: isoUtcStringSchema
});

export function parseLocalTransactionMaterialHandle(
  value: LocalTransactionMaterialHandle
): LocalTransactionMaterialHandle {
  return localTransactionMaterialHandleSchema.parse(value);
}

export function parseLocalTransactionMaterialDigestCommitment(
  value: LocalTransactionMaterialDigestCommitment
): LocalTransactionMaterialDigestCommitment {
  return localTransactionMaterialDigestCommitmentSchema.parse(value);
}

function parseLocalTransactionMaterialArtifacts(
  value: {
    transactionMaterial: LocalTransactionMaterialHandle;
    transactionMaterialDigest: LocalTransactionMaterialDigestCommitment;
  },
  now = new Date()
): {
  transactionMaterial: LocalTransactionMaterialHandle;
  transactionMaterialDigest: LocalTransactionMaterialDigestCommitment;
} {
  const transactionMaterial = parseLocalTransactionMaterialHandle(value.transactionMaterial);
  const transactionMaterialDigest = parseLocalTransactionMaterialDigestCommitment(value.transactionMaterialDigest);
  const materialCreatedAtMs = Date.parse(transactionMaterial.createdAt);
  const materialExpiresAtMs = Date.parse(transactionMaterial.expiresAt);
  const digestComputedAtMs = Date.parse(transactionMaterialDigest.computedAt);
  const nowMs = now.getTime();
  if (!Number.isFinite(nowMs)) {
    throw new LocalTransactionMaterialStoreError("now must be a valid Date");
  }
  if (materialCreatedAtMs > nowMs) {
    throw new LocalTransactionMaterialStoreError("transaction material createdAt must not be in the future");
  }
  if (materialExpiresAtMs <= nowMs) {
    throw new LocalTransactionMaterialStoreError("transaction material must not be expired", "expired");
  }
  if (digestComputedAtMs < materialCreatedAtMs || digestComputedAtMs > nowMs) {
    throw new LocalTransactionMaterialStoreError("transaction material digest computedAt must be between createdAt and now");
  }
  if (digestComputedAtMs >= materialExpiresAtMs) {
    throw new LocalTransactionMaterialStoreError("transaction material digest must be computed before material expiry");
  }
  if (
    !sameMaterialIdentity(transactionMaterial, transactionMaterialDigest) ||
    transactionMaterialDigest.kind !== transactionMaterial.kind ||
    transactionMaterialDigest.source !== transactionMaterial.source
  ) {
    throw new LocalTransactionMaterialStoreError("transaction material digest must match the material handle");
  }
  return { transactionMaterial, transactionMaterialDigest };
}

// A single preparation or a fresh inspection of stored evidence. Only the
// handle and commitment belong in PrivateReviewArtifacts.
export type VerifiedTransactionMaterial = {
  transactionMaterial: LocalTransactionMaterialHandle;
  transactionMaterialDigest: LocalTransactionMaterialDigestCommitment;
  transactionBytes: Uint8Array;
  transactionData: TransactionData;
};

// Transaction.getDigest() hashes a rebuild. Check that the SDK accepts this
// wallet PTB (including restricted calls) and that nothing changes or is lost
// before computing the digest of the actual bytes.
export async function readWalletTransaction(bytes: Uint8Array) {
  const transaction = Transaction.from(bytes);
  const rebuilt = await transaction.build();
  if (!Buffer.from(rebuilt).equals(bytes)) throw new Error("Wallet transaction bytes differ from the decoded transaction");
  return { transactionDigest: TransactionDataBuilder.getDigestFromBytes(bytes), transactionData: transaction.getData() };
}

type MaterialReader = Pick<LocalTransactionMaterialStore, "getTransactionMaterial">;

async function readStoredTransaction(store: MaterialReader, handle: LocalTransactionMaterialHandle, now: Date) {
  const material = store.getTransactionMaterial(handle, now);
  if (!material) throw new LocalTransactionMaterialStoreError("transaction material is unavailable", "unavailable");
  const { transactionBytes } = material;
  try {
    return { transactionBytes, ...await readWalletTransaction(transactionBytes) };
  } catch {
    throw new LocalTransactionMaterialStoreError("transaction material bytes cannot produce a Sui transaction digest");
  }
}

export async function commitLocalTransactionMaterial(
  store: MaterialReader, handle: LocalTransactionMaterialHandle, now: Date
): Promise<VerifiedTransactionMaterial> {
  const { transactionDigest, ...reading } = await readStoredTransaction(store, handle, now);
  const { materialId, reviewSessionId, planId, account, kind, source, expiresAt } = handle;
  const parsed = parseLocalTransactionMaterialArtifacts({
    transactionMaterial: handle,
    transactionMaterialDigest: {
      materialId, reviewSessionId, planId, account, kind, source, expiresAt,
      digestKind: "sui_transaction_digest", transactionDigest, computedAt: now.toISOString()
    }
  }, now);
  return { ...parsed, ...reading };
}

export async function verifyLocalTransactionMaterialArtifacts(value: {
  materialStore: MaterialReader;
  transactionMaterial: LocalTransactionMaterialHandle;
  transactionMaterialDigest: LocalTransactionMaterialDigestCommitment;
  now?: Date | undefined;
}): Promise<VerifiedTransactionMaterial> {
  const now = value.now ?? new Date();
  const parsed = parseLocalTransactionMaterialArtifacts(value, now);
  const { transactionDigest, ...reading } = await readStoredTransaction(value.materialStore, parsed.transactionMaterial, now);
  if (transactionDigest !== parsed.transactionMaterialDigest.transactionDigest) {
    throw new LocalTransactionMaterialStoreError("transaction material digest does not match stored transaction bytes");
  }
  return { ...parsed, ...reading };
}

// The store checks handle identity and expiration. A changed BLOB under
// the same handle also invalidates this preparation, without another decode.
export function isCurrentTransactionMaterial(store: MaterialReader, verified: VerifiedTransactionMaterial, now: Date): boolean {
  const stored = store.getTransactionMaterial(verified.transactionMaterial, now);
  return !!stored && Buffer.from(verified.transactionBytes).equals(stored.transactionBytes);
}

// Quote and review evidence share these fields. Only evidence derived from
// the committed transaction also has to match its digest and creation time.
type MaterialIdentity = Pick<LocalTransactionMaterialHandle, "materialId" | "reviewSessionId" | "planId" | "account" | "expiresAt">;

export function sameMaterialIdentity(handle: LocalTransactionMaterialHandle, other: MaterialIdentity): boolean {
  return handle.materialId === other.materialId && handle.reviewSessionId === other.reviewSessionId &&
    handle.planId === other.planId && handle.account === other.account && handle.expiresAt === other.expiresAt;
}

export function assertTransactionEvidenceBinding(
  { transactionMaterial, transactionMaterialDigest }: Pick<VerifiedTransactionMaterial, "transactionMaterial" | "transactionMaterialDigest">,
  evidence: MaterialIdentity & { transactionDigest: string }, observedAt: string, now: Date, subject: string
): void {
  if (!sameMaterialIdentity(transactionMaterial, evidence) || evidence.transactionDigest !== transactionMaterialDigest.transactionDigest) {
    throw new Error(`${subject} evidence must match material and digest identity`);
  }
  const nowMs = now.getTime(), observed = Date.parse(observedAt), expires = Date.parse(transactionMaterial.expiresAt);
  if (!Number.isFinite(nowMs)) throw new Error("now must be a valid Date");
  if (observed < Date.parse(transactionMaterial.createdAt) || observed > nowMs || observed >= expires) {
    throw new Error(`${subject} observation must be between material creation, now, and material expiry`);
  }
  if (expires <= nowMs) throw new Error(`${subject} evidence must not be expired`);
}

export type StoreLocalTransactionMaterialInput = {
  preparationId?: string | undefined;
  reviewSessionId: string;
  planId: string;
  account: string;
  kind: LocalTransactionMaterialKind;
  source: LocalTransactionMaterialSource;
  transactionBytes: Uint8Array;
  expiresAt: Date;
  redactedDiagnostics?: UnknownRecord | undefined;
};

export interface LocalTransactionMaterialStore {
  recordTransactionMaterial(
    input: StoreLocalTransactionMaterialInput,
    now?: Date
  ): LocalTransactionMaterialHandle;
  getTransactionMaterial(
    handle: LocalTransactionMaterialHandle,
    now?: Date
  ): LocalTransactionMaterialRecord | undefined;
  deleteTransactionMaterial(handle: LocalTransactionMaterialHandle): void;
  deleteReviewSessionTransactionMaterials(reviewSessionId: string): void;
}

// `expired` and `unavailable` mean the stored material is past its quote
// deadline or no longer held, so a fresh review can rebuild it. Every other
// failure is `invalid`: the material or its binding cannot be trusted.
export type LocalTransactionMaterialFailure = "expired" | "unavailable" | "invalid";

export class LocalTransactionMaterialStoreError extends Error {
  constructor(message: string, readonly failure: LocalTransactionMaterialFailure = "invalid") {
    super(message);
  }
}

// Consumers decide refresh versus block from the structured failure, never
// from the message text.
export function isStaleLocalTransactionMaterialError(error: unknown): boolean {
  return error instanceof LocalTransactionMaterialStoreError && error.failure !== "invalid";
}

// Validate the store input and build the stored record (with cloned bytes). Shared
// by every LocalTransactionMaterialStore implementation so validation never drifts
// between the in-memory and SQLite backends.
export function buildTransactionMaterialRecord(
  input: StoreLocalTransactionMaterialInput,
  now: Date = new Date()
): LocalTransactionMaterialRecord {
  const account = parseSuiAddress(input.account);
  if (!account) {
    throw new LocalTransactionMaterialStoreError("Invalid transaction material account");
  }
  if (!input.reviewSessionId) {
    throw new LocalTransactionMaterialStoreError("reviewSessionId is required");
  }
  if (!input.planId) {
    throw new LocalTransactionMaterialStoreError("planId is required");
  }
  if (!LOCAL_TRANSACTION_MATERIAL_KINDS.includes(input.kind)) {
    throw new LocalTransactionMaterialStoreError("Invalid transaction material kind");
  }
  if (!LOCAL_TRANSACTION_MATERIAL_SOURCES.includes(input.source)) {
    throw new LocalTransactionMaterialStoreError("Invalid transaction material source");
  }
  if (input.transactionBytes.byteLength === 0) {
    throw new LocalTransactionMaterialStoreError("transactionBytes must not be empty");
  }
  const createdAt = now.toISOString();
  const expiresAt = input.expiresAt.toISOString();
  if (Date.parse(expiresAt) <= Date.parse(createdAt)) {
    throw new LocalTransactionMaterialStoreError("expiresAt must be after createdAt");
  }
  return {
    materialId: `txmat_${randomUUID()}`,
    reviewSessionId: input.reviewSessionId,
    planId: input.planId,
    account,
    kind: input.kind,
    source: input.source,
    createdAt,
    expiresAt,
    transactionBytes: cloneBytes(input.transactionBytes),
    ...(input.redactedDiagnostics === undefined
      ? {}
      : { redactedDiagnostics: structuredClone(input.redactedDiagnostics) })
  };
}

// Project the public (redacted) handle out of a stored record.
export function toMaterialHandle(
  record: LocalTransactionMaterialRecord
): LocalTransactionMaterialHandle {
  return {
    materialId: record.materialId,
    reviewSessionId: record.reviewSessionId,
    planId: record.planId,
    account: record.account,
    kind: record.kind,
    source: record.source,
    createdAt: record.createdAt,
    expiresAt: record.expiresAt
  };
}

export class InMemoryLocalTransactionMaterialStore implements LocalTransactionMaterialStore {
  private readonly records = new Map<string, LocalTransactionMaterialRecord>();

  recordTransactionMaterial(
    input: StoreLocalTransactionMaterialInput,
    now = new Date()
  ): LocalTransactionMaterialHandle {
    const record = buildTransactionMaterialRecord(input, now);
    this.records.set(record.materialId, record);
    return toMaterialHandle(record);
  }

  getTransactionMaterial(
    handle: LocalTransactionMaterialHandle,
    now = new Date()
  ): LocalTransactionMaterialRecord | undefined {
    const record = this.records.get(handle.materialId);
    if (!record) {
      return undefined;
    }
    if (Date.parse(record.expiresAt) <= now.getTime()) {
      this.records.delete(handle.materialId);
      return undefined;
    }
    if (!sameHandle(record, handle)) {
      return undefined;
    }
    return {
      ...record,
      transactionBytes: cloneBytes(record.transactionBytes),
      ...(record.redactedDiagnostics === undefined
        ? {}
        : { redactedDiagnostics: structuredClone(record.redactedDiagnostics) })
    };
  }

  deleteTransactionMaterial(handle: LocalTransactionMaterialHandle): void {
    const stored = this.records.get(handle.materialId);
    if (stored && sameHandle(stored, handle)) this.records.delete(handle.materialId);
  }
  deleteReviewSessionTransactionMaterials(reviewSessionId: string): void {
    for (const [materialId, record] of this.records) {
      if (record.reviewSessionId === reviewSessionId) {
        this.records.delete(materialId);
      }
    }
  }
}

export function sameHandle(
  record: LocalTransactionMaterialHandle,
  handle: LocalTransactionMaterialHandle
): boolean {
  return sameMaterialIdentity(handle, record) && record.kind === handle.kind &&
    record.source === handle.source && record.createdAt === handle.createdAt;
}

function cloneBytes(bytes: Uint8Array): Uint8Array {
  return new Uint8Array(bytes);
}

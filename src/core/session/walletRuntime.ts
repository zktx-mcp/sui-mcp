import { z } from "zod";
import { SUI_MAINNET_WALLET_CHAIN, walletRunIdSchema, walletStartStageSchema, type WalletAvailability, type WalletSession, type WalletTransport, type WalletUnavailableReason } from "./walletConnection.js";
import { walletGrantsSchema, walletGrantRevisionsSchema, type WalletChainId } from "./chainAccounts.js";

export { walletRunIdSchema, walletStartStageSchema } from "./walletConnection.js";
export type WalletStartStage = z.infer<typeof walletStartStageSchema>;
export const walletSessionSchema = z.object({
  topic: z.string().min(1), grants: walletGrantsSchema, expiresAt: z.string().datetime(), walletName: z.string().optional()
}).strict();
const observationIdentity = { topic: z.string().min(1), lifecycleRevision: z.number().int().positive(), grantRevisions: walletGrantRevisionsSchema };
export const walletSessionObservationSchema = z.discriminatedUnion("status", [
  z.object({ ...observationIdentity, status: z.literal("present"), session: walletSessionSchema }).strict(),
  z.object({ ...observationIdentity, status: z.enum(["absent", "unusable"]) }).strict()
]);
// Private session revisions fence stale responses; they are not a signature or card authorization.
export const suiWalletRevisionSchema = z.object({ chainId: z.literal(SUI_MAINNET_WALLET_CHAIN),
  lifecycleRevision: z.number().int().positive(), grantRevision: z.number().int().nonnegative() });
export type SuiWalletRevision = z.infer<typeof suiWalletRevisionSchema>;
// deadlineAt is the parent's original signing deadline for this attempt. The
// SDK child never starts a new deadline; it may only refuse to dispatch.
export type WalletSigningInput = SuiWalletRevision & { topic: string; account: string; transactionBytesBase64: string; deadlineAt: string };
export const WALLET_SIGN_NOT_DISPATCHED_REASONS = ["cancelled", "deadline_passed"] as const;
export type WalletSignNotDispatchedReason = typeof WALLET_SIGN_NOT_DISPATCHED_REASONS[number];
export type WalletSessionObservation = z.infer<typeof walletSessionObservationSchema>;
export const walletObservationSchema = z.object({
  runId: walletRunIdSchema, sequence: z.number().int().positive(), observedAt: z.string().datetime()
}).strict();
export const walletSnapshotSchema = walletObservationSchema.extend({ sessions: z.array(walletSessionObservationSchema) }).strict();
export type WalletSnapshot = z.infer<typeof walletSnapshotSchema>;
export type WalletObservation = z.infer<typeof walletObservationSchema>;

export class WalletRunInterruptedError extends Error {
  constructor(readonly runId: string) { super("The wallet service run ended. This operation will not be repeated."); }
}
// The parent never handed this sign command to the SDK child: the run was not
// current or its channel refused the send. Still an interrupted run for every
// existing reader; only the signing workflow uses the narrower fact.
export class WalletCommandNotSentError extends WalletRunInterruptedError {
  constructor(runId: string) { super(runId); this.message = "The approval request was not sent to the wallet service."; }
}
// Only the SDK child can confirm that it did not call the wallet request.
export class WalletSignNotDispatchedError extends Error {
  constructor(readonly reason: WalletSignNotDispatchedReason) {
    super(reason === "cancelled" ? "The wallet approval request was cancelled before it was sent to the wallet."
      : "The signing deadline passed before the approval request was sent to the wallet.");
  }
}
export class WalletReplacementFailedError extends Error {
  constructor(readonly runId: string) { super("The wallet service restart could not be confirmed."); }
}
// `replay`: the runtime delivers its run's ready snapshot again because the
// earlier delivery could not be saved (see WalletRuntime.synchronize). It is
// the same observation, saved and published through the same path as the SDK
// child's own ready event; only the child's event carries that event's own
// retained-session check. A replay leaves that check to its caller's purpose.
export type WalletRuntimeEvent =
  | { type: "stage"; runId: string; stage: WalletStartStage }
  | { type: "snapshot"; runId: string; snapshot: WalletSnapshot; previous?: WalletSnapshot; ready: boolean; replay?: true }
  | { type: "lost"; runId: string; reason: WalletUnavailableReason }
  | { type: "exit"; runId: string };

export type SigningTiming = (field: "signingRequestedAt" | "walletRespondedAt", at: string) => void;

// One captured SDK run. Methods never retarget themselves after recovery.
export interface WalletRun {
  readonly runId: string;
  assertCurrent(): void;
  connect(chains: readonly WalletChainId[], operationId: string): ReturnType<WalletTransport["connect"]>;
  disconnect(topic: string, operationId: string): Promise<void>;
  checkSession(topic: string, operationId: string, chainId?: WalletChainId): Promise<WalletSessionObservation>;
  sign(input: WalletSigningInput, operationId: string, timing?: SigningTiming): Promise<SuiWalletRevision & { transactionBytes: string; signature: string }>;
  // Ask the SDK child not to dispatch a sign command already sent for this
  // operation. The pending sign reply alone says whether dispatch happened.
  cancelSign?(operationId: string): void;
}

export interface WalletRuntime {
  readonly runId: string;
  availability(): WalletAvailability;
  snapshot(): WalletSnapshot | undefined;
  // Delivers the current run's unsaved ready snapshot again, marked `replay`.
  synchronize(): void;
  start(listener: (event: WalletRuntimeEvent) => void): void;
  bind(): WalletRun;
  publishReady(runId: string): void;
  fence(runId: string): void;
  block(reason: WalletUnavailableReason): void;
  replace(runId: string, beforeStart: (nextRunId: string) => void): Promise<void>;
  fail(reason: WalletUnavailableReason): void;
  dataReplaced(): void;
  close(): Promise<void>;
}

// Low-level SDK inspection distinguishes invalid/expired sessions from a
// successful lookup proving absence. Source errors must be thrown.
export type WalletSessionInspection = { topic: string; status: "present"; session: WalletSession } |
  { topic: string; status: "absent" | "unusable" };

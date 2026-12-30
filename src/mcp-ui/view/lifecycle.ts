import { App } from "@modelcontextprotocol/ext-apps";
import { CallToolResultSchema } from "@modelcontextprotocol/core";
import { ProtocolErrorCode, SdkErrorCode, type CallToolResult } from "@modelcontextprotocol/client";
import { button } from "../../../review-app/src/ui/ui.js";
import { automaticWorkflowActionSchema, workflowActionSchema, workflowViewSchema } from "../../core/session/workflowView.js";
import { LOCAL_SETTLEMENT_REASONS, CARD_STOP_EFFECTS, type CardStopEffect } from "../../core/session/workflowState.js";
import { transactionRequestStatusSchema } from "../../core/session/transactionRequest.js";
import { settingsViewSchema, settingsDraftSchema, type SettingsDraft } from "../../core/session/settingsOperation.js";
import { settingsUploadMessageBudget } from "../../core/session/settingsFileProtocol.js";
import { CARD_METADATA_KEY, CARD_DISPLAY_METADATA_KEY, WALLET_DISPLAY_METADATA_KEY, SETTINGS_FILE_METADATA_KEY, settingsFileDisplaySchema, type SettingsFileDisplay, CARD_RESOURCE_PREFIX, CARD_TOOLS,
  cardReferenceSchema, cardSnapshotSchema, cardReceiptDisplaySchema, cardWalletDisplaySchema, cardInputRequiredSchema,
  type CardKind, type CardReference, type CardSnapshot, type CardReceiptDisplay, type CardWalletDisplay } from "../contracts.js";
import "../../../review-app/public/ui.css";
import "./style.css";

declare const __SUI_MCP_VERSION__: string;
type ChartReadFailure = "unavailable" | "temporary" | "unsupported" | "denied" | "cancelled" | "failed";

function classifyChartReadFailure(error: unknown): ChartReadFailure {
  const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
  if (code === ProtocolErrorCode.MethodNotFound || code === SdkErrorCode.MethodNotSupportedByProtocolVersion ||
      code === SdkErrorCode.CapabilityNotSupported) return "unsupported";
  if (error instanceof Error && error.name === "AbortError") return "cancelled";
  if (code === SdkErrorCode.ClientHttpAuthentication || code === SdkErrorCode.ClientHttpForbidden ||
      (error instanceof Error && (error.name === "NotAllowedError" || error.name === "SecurityError"))) return "denied";
  if (code === SdkErrorCode.RequestTimeout || code === SdkErrorCode.SendFailed) return "temporary";
  return "failed";
}

export type CardDisplayRecovery = { message: string; retry: () => void };
export type CardConfirmation = "disconnect";
export type CardContent = {
  node: HTMLElement; mount?: () => void; dispose?: () => void;
  statusText?: () => string;
  update?: (snapshot: CardSnapshot, context: CardViewContext) => boolean;
  pending?: () => boolean;
  selectionRecovery?: { label: string; retry: () => void };
  displayRecovery?: () => CardDisplayRecovery | undefined;
  visibleConfirmation?: () => CardConfirmation | undefined;
};
export type SettingsViewTransport = {
  act(input: Record<string, unknown>, fileTransfer?: boolean): Promise<CardSnapshot>;
  readCurrent(): Promise<CardSnapshot>;
  uploadChunkLimit(operationId: string, fileId: string): number;
  setFileTransferActive(active: boolean): void;
  readFile(input: { operationId: string; fileId: string; offset: number; attemptId: string }): Promise<SettingsFileDisplay>;
  download(filename: string, base64: string, attemptId: string, operationId: string, fileId: string):
    Promise<{ isError?: boolean | undefined; unsupported?: true } | { skipped: "not_sent" | "inactive" }>;
};
type NonImportSettingsDraft = SettingsDraft & { kind: Exclude<SettingsDraft["kind"], "import_local_data"> };
export type SettingsCommandProgress =
  | { kind: "selection_response"; cardId: string; operationId: string; draft: NonImportSettingsDraft }
  | { kind: "preparation_response"; cardId: string; operationId: string; draft: NonImportSettingsDraft }
  | { kind: "backup_check_response"; cardId: string; operationId: string; fileId: string; action: "settings_prepare" | "settings_seal_upload" };
export type CardViewContext = { automaticPaused: boolean; onDisplayChange?: () => void; settings?: SettingsViewTransport | undefined;
  settingsCommandProgress?: SettingsCommandProgress | undefined; wallet?: CardWalletDisplay | undefined };
export type CardGuidanceContext = {
  confirmed: boolean; readOnly: boolean; recoveryNeeded: boolean;
  approvalUnresolved: boolean; automaticPaused: boolean;
  commandPending?: { phase: "confirming" | "sending"; action: string } | undefined;
  visibleConfirmation?: CardConfirmation | undefined;
};
export function walletCommandGuidance(context: CardGuidanceContext): string | undefined {
  const pending = context.commandPending;
  if (!pending) return undefined;
  if (pending.phase === "confirming") return "Checking the current selection…";
  if (pending.action === "request_signature") return "Waiting for a response… Ask in chat to check the status of this same transaction request. Do not request approval again while its outcome is unknown.";
  return "Waiting for a response… You can ask in chat to check this same request.";
}
export type CardRenderer = {
  title: string;
  titleFor?: (snapshot: CardSnapshot) => string;
  guidance?: (snapshot: CardSnapshot | undefined, context: CardGuidanceContext) => string | undefined;
  controls(snapshot: CardSnapshot, submit: (input: Record<string, unknown>) => void, display?: CardReceiptDisplay, wallet?: CardWalletDisplay, context?: CardViewContext): HTMLElement | CardContent;
  result(snapshot: CardSnapshot, display?: CardReceiptDisplay, act?: (input: Record<string, unknown>) => void, wallet?: CardWalletDisplay, context?: CardViewContext): CardContent;
};
function object(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}
function isNonImportSettingsDraft(draft: SettingsDraft): draft is NonImportSettingsDraft {
  return draft.kind !== "import_local_data";
}
// View-only communication facts; backend preparation and permission stay separate.
function settingsCommandProgress(basis: CardSnapshot, current: CardSnapshot, input: Record<string, unknown>): SettingsCommandProgress | undefined {
  if (basis.kind !== "settings" || current.kind !== "settings" || basis.cardId !== current.cardId || current.state !== "ready") return undefined;
  const before = settingsViewSchema.safeParse(basis.data), after = settingsViewSchema.safeParse(current.data);
  if (!before.success || !after.success) return undefined;
  const prior = before.data, next = after.data;
  const draft = next.draft;
  if (input.action === "settings_select" && prior.operationId === next.operationId) {
    const selected = settingsDraftSchema.safeParse(input.draft);
    if (selected.success && isNonImportSettingsDraft(selected.data) &&
        (current.revision === basis.revision || sameJson(selected.data, draft))) {
      return { kind: "selection_response", cardId: current.cardId, operationId: next.operationId, draft: selected.data };
    }
  }
  if (!draft || !prior.draft || prior.operationId !== next.operationId || input.operationId !== next.operationId ||
      JSON.stringify(prior.draft) !== JSON.stringify(draft)) return undefined;
  if (isNonImportSettingsDraft(draft)) {
    return input.action === "settings_prepare" ? { kind: "preparation_response", cardId: current.cardId,
      operationId: next.operationId, draft } : undefined;
  }
  const fileId = next.file?.fileId;
  if (!fileId || !prior.file?.fileId || prior.file.fileId !== fileId ||
      input.action !== "settings_prepare" && input.action !== "settings_seal_upload" ||
      input.action === "settings_seal_upload" && input.fileId !== fileId) return undefined;
  return { kind: "backup_check_response", cardId: current.cardId, operationId: next.operationId, fileId, action: input.action };
}
function jsonKeys(value: Record<string, unknown>): string[] {
  return Object.keys(value).filter((key) => value[key] !== undefined);
}
export function sameJson(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (Array.isArray(left) || Array.isArray(right)) return Array.isArray(left) && Array.isArray(right) &&
    left.length === right.length && left.every((value, index) => sameJson(value, right[index]));
  const a = object(left), b = object(right);
  if (!a || !b) return false;
  const keys = jsonKeys(a);
  return keys.length === jsonKeys(b).length &&
    keys.every((key) => Object.hasOwn(b, key) && sameJson(a[key], b[key]));
}
function unwrap(result: unknown, allowCarrier = true): Record<string, unknown> {
  const record = object(result);
  if (!record) throw new Error("The app did not provide a usable card response.");
  const inconsistent = () => new Error("The app provided inconsistent card response information.");
  let payload: Record<string, unknown> | undefined;
  const acceptPayload = (value: unknown) => {
    const next = object(value);
    if (!next || typeof next.ok !== "boolean") throw inconsistent();
    if (payload && !sameJson(payload, next)) throw inconsistent();
    payload = next;
  };
  if (record.structuredContent !== undefined) acceptPayload(record.structuredContent);
  let carrier: Record<string, unknown> | undefined, carrierEntry: unknown;
  if (Array.isArray(record.content)) for (const entry of record.content) {
    const text = object(entry);
    if (text?.type !== "text" || typeof text.text !== "string") continue;
    let parsed: Record<string, unknown> | undefined;
    try { parsed = object(JSON.parse(text.text)); } catch { continue; }
    if (!parsed) continue;
    if (parsed.ok !== undefined) acceptPayload(parsed);
    else if (Array.isArray(parsed.content)) {
      if (!allowCarrier || carrier) throw inconsistent();
      const checked = CallToolResultSchema.safeParse(parsed);
      if (!checked.success) throw inconsistent();
      carrier = unwrap(checked.data, false);
      carrierEntry = entry;
      if (carrier.structuredContent !== undefined) acceptPayload(carrier.structuredContent);
    }
  }
  const metadata: Record<string, unknown> = Object.create(null);
  let hasMetadata = false;
  for (const value of [record._meta, carrier?._meta]) {
    if (value === undefined) continue;
    const next = object(value);
    if (!next) throw inconsistent();
    for (const key of jsonKeys(next)) {
      const item = next[key];
      if (Object.hasOwn(metadata, key) && !sameJson(metadata[key], item)) throw inconsistent();
      metadata[key] = item;
    }
    hasMetadata = true;
  }
  if (record.isError !== undefined && typeof record.isError !== "boolean" ||
      carrier?.isError !== undefined && record.isError !== undefined && carrier.isError !== record.isError) throw inconsistent();
  if ((record.isError === true || carrier?.isError === true) && payload?.ok === true) throw inconsistent();
  return { ...carrier, ...record,
    ...(carrier ? { content: [...(Array.isArray(record.content) ? record.content.filter((entry) => entry !== carrierEntry) : []),
      ...(Array.isArray(carrier.content) ? carrier.content : [])] } : {}),
    ...(payload ? { structuredContent: payload } : {}), ...(hasMetadata ? { _meta: metadata } : {}) };
}
function matchingDisplay(snapshot: CardSnapshot | undefined, display: CardReceiptDisplay): boolean {
  const request = object(object(snapshot?.data)?.request);
  return !!snapshot && (snapshot.kind === "receipt" || snapshot.kind === "review") && display.cardId === snapshot.cardId &&
    display.revision === snapshot.revision &&
    display.transactionDigest === (snapshot.kind === "receipt" ? snapshot.input.digest : request?.transactionDigest) &&
    (snapshot.kind !== "review" || display.attemptId === request?.attemptId);
}
function linkedCardId(result: Record<string, unknown>): string | undefined {
  let id: string | undefined;
  for (const item of Array.isArray(result.content) ? result.content : []) {
    const link = object(item);
    let uri: string | undefined;
    if (link?.type === "resource_link" && typeof link.uri === "string" && link.uri.startsWith(CARD_RESOURCE_PREFIX)) uri = link.uri;
    if (link?.type === "text" && typeof link.text === "string") {
      const match = /^\[Resource link: card_([A-Za-z0-9_-]+)\] (suimcp:\/\/cards\/([A-Za-z0-9_-]+)) \(Saved data for this exact card\.\)$/.exec(link.text);
      if (!match && link.text.startsWith("[Resource link:") && link.text.includes(CARD_RESOURCE_PREFIX)) {
        throw new Error("The saved card links could not be matched to one card.");
      }
      if (match) {
        if (match[1] !== match[3]) throw new Error("The saved card links could not be matched to one card.");
        uri = match[2];
      }
    }
    if (uri === undefined) continue;
    const candidate = uri.slice(CARD_RESOURCE_PREFIX.length);
    if (!candidate || encodeURIComponent(candidate) !== candidate || (id !== undefined && candidate !== id) ||
        (link?.type === "resource_link" && typeof link.name === "string" && link.name.startsWith("card_") && link.name !== `card_${candidate}`)) {
      throw new Error("The saved card links could not be matched to one card.");
    }
    id = candidate;
  }
  return id;
}
function responseParts(result: Record<string, unknown>) {
  const payload = object(result.structuredContent);
  const inputRequired = payload?.ok === true ? cardInputRequiredSchema.safeParse(payload.data) : undefined;
  const error = object(object(payload?.error)?.details);
  const value = inputRequired?.success ? undefined : payload?.ok === true ? object(payload.data)?.card ?? payload.data : error?.snapshot;
  const snapshot = value === undefined ? undefined : cardSnapshotSchema.parse(value);
  if (snapshot?.kind === "settings") settingsViewSchema.parse(snapshot.data);
  const privateValue = object(result._meta)?.[CARD_DISPLAY_METADATA_KEY];
  const display = privateValue === undefined ? undefined : cardReceiptDisplaySchema.parse(privateValue);
  if (display && !matchingDisplay(snapshot, display)) {
    throw new Error("Transaction details do not match this saved result.");
  }
  const walletValue = object(result._meta)?.[WALLET_DISPLAY_METADATA_KEY];
  const wallet = walletValue === undefined ? undefined : cardWalletDisplaySchema.parse(walletValue);
  if (wallet && (!snapshot || snapshot.kind !== "connect" || wallet.cardId !== snapshot.cardId || wallet.revision !== snapshot.revision ||
      wallet.connectionId !== object(object(snapshot.data)?.operation)?.connectionId)) throw new Error("The connection QR code does not match this card.");
  return { snapshot, display, wallet, errorKind: object(payload?.error)?.kind, inputRequired: inputRequired?.success ? inputRequired.data : undefined,
    error: typeof error?.message === "string" ? error.message : typeof error?.reason === "string" ? error.reason : undefined,
    retrySameReport: error?.retrySameReport === true };
}

// A browser's monotonic clock can pause during sleep. Measure the backend's
// relative intervals on both clocks so a wall-clock rollback cannot add time.
type ClockSample = { monotonic: number; wall: number };
function timeSample(): ClockSample { return { monotonic: performance.now(), wall: Date.now() }; }
function deadlineAfter(start: ClockSample, duration: number, prior?: ClockSample): ClockSample {
  return { monotonic: Math.min(prior?.monotonic ?? Infinity, start.monotonic + duration),
    wall: Math.min(prior?.wall ?? Infinity, start.wall + duration) };
}
function timeLeft(deadline: ClockSample, at = timeSample()): number {
  return Math.min(deadline.monotonic - at.monotonic, deadline.wall - at.wall);
}

// Server evaluation happens between dispatch and receipt. Dispatch is
// the conservative estimate used for controls. Receipt supplies only a cap
// on future estimates, never a fresh period of authority.
type InputDeadline = { target: string; remaining: number; estimate: ClockSample; cap: ClockSample };
function inputDeadline(previous: InputDeadline | undefined, target: string, remaining: number,
  sent: ClockSample, received: ClockSample, authenticatedRead: boolean): InputDeadline {
  if (previous && previous.target !== target) throw new Error("The time limit belongs to a different selection.");
  if (previous && remaining > previous.remaining) throw new Error("The returned time limit is out of date. Check status again.");
  const cap = deadlineAfter(received, remaining, previous?.cap);
  // Keep an earlier estimate until a new authenticated read starts after
  // that estimate elapsed. A reply to an older request cannot unlock it.
  const correcting = previous && authenticatedRead && timeLeft(previous.estimate, sent) <= 0;
  const estimate = deadlineAfter(sent, remaining, correcting ? cap : previous?.estimate ?? cap);
  return { target, remaining, estimate, cap };
}

// A user stop is bound to the card, review, attempt, digest, reviewed revision
// and the effect displayed at the click. A later click binds its own display.
export type StopSelection = { cardId: string; reviewSessionId: string; attemptId: string; digest: string;
  reviewRevision: number; effect: CardStopEffect };
// One typed decision for direct and post-confirmation stop dispatch. Only
// `dispatch` sends, and it carries the snapshot whose revision was checked.
export type StopAdmission = { kind: "dispatch"; basis: CardSnapshot } | { kind: "already_handled" } |
  { kind: "new_selection_needed"; effect?: CardStopEffect | undefined } | { kind: "cannot_confirm" };
function cardStopEffect(value: unknown): CardStopEffect | undefined { return CARD_STOP_EFFECTS.find((effect) => effect === value); }
function stopFacts(card: CardSnapshot | undefined) {
  const data = object(card?.data), request = object(data?.request);
  const status = transactionRequestStatusSchema.safeParse(request?.requestStatus);
  if (!card || card.kind !== "review" || !data || !request || !status.success || typeof request.attemptId !== "string" ||
      typeof request.transactionDigest !== "string" || typeof request.reviewRevision !== "number" ||
      typeof request.reviewSessionId !== "string") return undefined;
  // The effect the server offers for this card's stop (open card), or the one
  // its own admitted stop committed (closed card). Never inferred from status.
  return { card, data, status: status.data, stopEffect: cardStopEffect(data.stopEffect),
    identity: { cardId: card.cardId, reviewSessionId: request.reviewSessionId,
      attemptId: request.attemptId, digest: request.transactionDigest, reviewRevision: request.reviewRevision } };
}
export function stopSelection(displayed: CardSnapshot | undefined): StopSelection | undefined {
  const facts = stopFacts(displayed), effect = facts?.stopEffect;
  return facts && effect && facts.card.state !== "closed" ? { ...facts.identity, effect } : undefined;
}
export function stopAdmission(selection: StopSelection, current: CardSnapshot | undefined): StopAdmission {
  const facts = stopFacts(current);
  if (!facts) return { kind: "cannot_confirm" };
  const same = facts.identity;
  if (same.cardId !== selection.cardId || same.reviewSessionId !== selection.reviewSessionId || same.attemptId !== selection.attemptId ||
      same.digest !== selection.digest || same.reviewRevision !== selection.reviewRevision) return { kind: "new_selection_needed" };
  if (facts.card.state === "closed") {
    // Only this card's own cancelled closure, recording the same committed
    // effect, proves admission. Natural completion, another card's stop or an
    // automatic-check flag set earlier does not.
    return facts.card.reason === "cancelled" && facts.stopEffect === selection.effect ? { kind: "already_handled" } : { kind: "new_selection_needed" };
  }
  const effect = facts.stopEffect;
  if (effect !== selection.effect) return { kind: "new_selection_needed", effect };
  const allowed = Array.isArray(facts.data.allowedActions) && facts.data.allowedActions.includes("stop_waiting");
  return allowed ? { kind: "dispatch", basis: facts.card } : { kind: "new_selection_needed", effect };
}
function stopNotice(admission: Exclude<StopAdmission, { kind: "dispatch" }>): string {
  if (admission.kind === "already_handled") return "This card's stop was already recorded. Nothing more was sent.";
  if (admission.kind === "cannot_confirm") return "The current state of this request could not be confirmed, so nothing was sent. Check status before trying again.";
  return admission.effect === "result_observation"
    ? "This request moved past wallet approval before the stop was sent, so nothing was sent. The current state is shown. To stop checking the result, choose Stop checking result."
    : admission.effect === "card_wait"
    ? "Automatic result checks were stopped from another card before this stop was sent, so nothing was sent. The current state is shown. To stop waiting on this card, choose Stop waiting on this card."
    : "The request changed before this stop was sent, so nothing was sent. The current state is shown.";
}
// An open Review card whose previous lookup, or whose observed wallet answer,
// has not been saved offers a status read. That read never starts a lookup,
// preparation, signature or submission.
function lookupSettlementPending(card: CardSnapshot | undefined): boolean {
  const next = object(object(card?.data)?.nextStep);
  return !!card && card.kind === "review" && card.state !== "closed" && next?.kind === "check_status" &&
    LOCAL_SETTLEMENT_REASONS.includes(String(next.reason));
}

export function startCard(kind: CardKind, renderer: CardRenderer): void {
  const root = document.getElementById("app");
  if (!root) throw new Error("Card root is unavailable.");
  const heading = document.createElement("h1"); heading.textContent = renderer.title;
  const status = document.createElement("p"); status.className = "ui-note"; status.setAttribute("role", "status");
  if (kind === "chart") { status.textContent = "Opening chart…"; status.classList.add("chart-loading"); }
  const issue = document.createElement("p"); issue.className = "ui-error"; issue.setAttribute("role", "alert");
  const notice = document.createElement("p"); notice.className = "ui-note card-guidance";
  const content = document.createElement("section");
  const actions = document.createElement("div"); actions.className = "card-actions";
  const progressHint = document.createElement("div"); progressHint.className = "card-progress-hint"; progressHint.hidden = true;
  root.replaceChildren(heading, status, issue, content, notice, progressHint, actions);
  const app = new App({ name: "sui-mcp-card", version: __SUI_MCP_VERSION__ }, {}, { autoResize: true, strict: true });
  const lifetime = new AbortController();
  const business = kind === "connect" || kind === "disconnect" || kind === "review";
  const settings = kind === "settings", interactive = business || settings;
  let settingsFileTransfer = false;

  // `notBefore` delays the one follow-up read of a Review whose state reply
  // arrived after its own check time. Input stays locked while it waits.
  type Confirmation = { status: "unconfirmed" | "confirmed" } |
    { status: "needed"; afterRead: number; automatic: boolean; deadline?: boolean; notBefore?: ClockSample } |
    // purpose survives the failure: a failed status-only read is retried only as status-only.
    { status: "read_failed"; message: string; chartFailure?: ChartReadFailure; purpose?: "status_only" } |
    { status: "rejected"; message: string };
  type ReadOutcome = { kind: "accepted"; snapshot: CardSnapshot; id: number } |
    { kind: "ignored" | "failed" | "disposed"; id: number };
  // `status_only` reads current state and may settle local records, but the
  // server never starts a lookup for it. Same-purpose reads share one flight.
  type ReadPurpose = "current" | "status_only";
  // Why a read was requested, kept apart from its purpose and from whether
  // it may run after a failed read (`explicit`). Polling and a return to view
  // are automatic observation: a reply that another read adopted while they
  // waited already satisfies them, and the next regular read is scheduled from
  // that reply's `pollAfterMs`. A user's status check, a display recovery and
  // a check before input or file delivery wait for a read of their own.
  type ReadTrigger = "poll" | "visibility" | "user_check" | "pre_input";
  type ReadFlight = { id: number; purpose: ReadPurpose; promise: Promise<ReadOutcome> };
  type CommandFlight = { input: Record<string, unknown>; basis: CardSnapshot; phase: "confirming" | "sending"; stop?: StopSelection | undefined };
  type Disposition = "active" | "observed" | "past";
  // retrySameReport: the server refused this exact report without recording it
  // because a shared slot was held; the same report may be sent again.
  type FailedCommand = { input: Record<string, unknown>; basis: CardSnapshot; message: string; delivery: "unknown" | "rejected"; data?: unknown;
    disposition: Disposition; retryRequired: boolean; stop?: StopSelection | undefined; retrySameReport?: true };

  let reference: CardReference | undefined, cardId: string | undefined;
  let boundInput: CardSnapshot["input"] | undefined;
  let snapshot: CardSnapshot | undefined, display: CardReceiptDisplay | undefined, creatingDisplay: CardReceiptDisplay | undefined;
  let walletDisplay: CardWalletDisplay | undefined;
  let connected = false, initialized = false;
  let creating: unknown, inputRequest: string | undefined;
  let confirmation: Confirmation = { status: "unconfirmed" };
  let openingError: string | undefined, displayError: string | undefined, selectionNotice: string | undefined;
  let failedCommand: FailedCommand | undefined, commandFlight: CommandFlight | undefined;
  let automation: "continue" | "paused" = "continue";
  // One requested read that has not started. Its purpose and trigger stay
  // together until it starts; only a request for the same purpose joins it,
  // and an explicit request only upgrades its trigger. `settle` hands over the
  // started read's result (or none when the frame ends first).
  type PendingRead = { purpose: ReadPurpose; explicit: boolean; started: Promise<ReadOutcome | undefined>;
    settle(work: Promise<ReadOutcome | undefined>): void };
  let reading: ReadFlight | undefined, pendingRead: PendingRead | undefined;
  let readSerial = 0, observedAt = timeSample();
  let deadline: InputDeadline | undefined;
  let orderApproval: InputDeadline | undefined;
  let reviewCheckAt: ClockSample | undefined;
  // One Review input period and revision. A late reply can earn one follow-up
  // read only after this frame had confirmed that Review as usable.
  let reviewUsable: string | undefined, reviewFollowUp: string | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined, expiryTimer: ReturnType<typeof setTimeout> | undefined;
  let lifetimeTimer: ReturnType<typeof setTimeout> | undefined;
  let recovery: HTMLButtonElement | undefined;
  let displayedView: CardContent | undefined, renderedKey: string | undefined, attemptedKey: string | undefined;
  // The snapshot the current controls were rendered from. A click binds it.
  let displayedSnapshot: CardSnapshot | undefined;
  let displayedInput = false;

  // A command's delivery is distinct from its result and present relevance.
  // These predicates consume stored facts; they never write workflow state.
  function classifyFailedCommand(): Disposition | undefined {
    if (!failedCommand || !snapshot) return undefined;
    const { input, basis } = failedCommand, data = object(snapshot.data), prior = object(basis.data);
    const request = object(data?.request), review = object(data?.review);
    const oldRequest = object(prior?.request);
    const sameRequest = !!request && request.attemptId === oldRequest?.attemptId;
    if (!business) return snapshot.state === "running" || snapshot.reason === "completed" ? failedCommand.delivery === "rejected" ? "past" : "observed" :
      snapshot.state === "closed" ? "past" : "active";
    if ((kind === "connect" || kind === "disconnect") && typeof input.operationId === "string") {
      const currentOperation = object(data?.operation)?.operationId === input.operationId ? object(data?.operation) : undefined;
      if (input.action === "stop_connection") {
        if (currentOperation?.endReason === "user_stopped") return "observed";
        if (currentOperation && currentOperation.status !== "running") return "past";
      } else if (currentOperation) return "observed";
    }
    if (input.walletRunId && input.walletRunId !== object(data?.walletAvailability)?.walletRunId && input.walletRunId !== data?.acceptedWalletRunId) return "past";
    switch (input.action) {
      case "connect":
        break;
      case "prepare_review":
        if (typeof review?.reviewRevision === "number" && typeof input.reviewRevision === "number" && review.reviewRevision > input.reviewRevision) {
          return review.account === input.account ? "observed" : "past";
        }
        break;
      case "request_signature":
        if (request?.account === input.account && request?.reviewRevision === input.reviewRevision) return "observed";
        if (typeof review?.reviewRevision === "number" && typeof input.reviewRevision === "number" && review.reviewRevision > input.reviewRevision) return "past";
        if (!request && review && review.reviewRevision === input.reviewRevision && review.account === input.account &&
            review.status === "refresh_required" && object(review.state)?.refreshReason === "review_evidence_stale" &&
            Array.isArray(data?.allowedActions) && data.allowedActions.includes("prepare_review")) return "past";
        break;
      case "cancel":
        if (snapshot.reason === "cancelled") return "observed";
        break;
      case "disconnect":
      case "stop_connection":
        break;
      case "stop_waiting": {
        // Judge this delivery by the effect it was bound to, not by a later
        // click, natural completion or a stop made from another card.
        const admission = failedCommand.stop ? stopAdmission(failedCommand.stop, snapshot) : undefined;
        if (admission?.kind === "already_handled") return "observed";
        if (admission?.kind === "new_selection_needed") return "past";
        break;
      }
      case "read_result":
        if (sameRequest && (data?.observe === true || request?.requestStatus === "completed")) return "observed";
        if (sameRequest && ["stopped", "request_failed"].includes(String(request?.requestStatus))) return "past";
        break;
    }
    if (failedTargetEnded()) return "past";
    // Ending command authority is not ending an admitted request or lookup.
    if (typeof data?.actionRemainingMs === "number" && data.actionRemainingMs <= 0) return "past";
    if (["connect", "disconnect", "cancel", "prepare_review", "request_signature"].includes(String(input.action)) &&
        (snapshot.state !== "ready" || review?.status === "expired")) return "past";
    return "active";
  }
  function failedTargetEnded(): boolean {
    const selection = workflowActionSchema.safeParse(failedCommand?.input);
    const parsed = workflowViewSchema.safeParse(snapshot?.data);
    if (!selection.success || !parsed.success) return false;
    const input = selection.data, data = parsed.data;
    // A current exact-operation read can prove absence. Changed preconditions
    // then retire that input; present desired state never proves its admission.
    const absent = "operationId" in input && !!snapshot && snapshot.state === "ready" && snapshot.input.operationId === input.operationId && data.kind !== "review" && !data.operation;
    if (input.action === "connect") return data.kind === "connect" && absent && JSON.stringify([...input.chains].sort()) !== JSON.stringify([...data.requestedChains].sort());
    if (input.action === "prepare_review" || input.action === "request_signature") return data.kind !== "review" ||
      data.reviewTarget?.connectionId !== input.connectionId || data.reviewTarget?.account !== input.account;
    if (input.action !== "disconnect" || data.kind !== "disconnect") return false;
    const target = data.connection?.connectionId === input.connectionId ? data.connection : undefined;
    return !target ? absent : absent && target.disconnectImpact?.impactId !== input.impactId ||
      data.nextStep.reason === "no_session_to_disconnect" || data.nextStep.reason === "connection_target_changed";
  }

  function reconcileFailedCommand(): void {
    if (!failedCommand) return;
    const next = classifyFailedCommand();
    // Remember facts about this attempt, not a frozen copy of wallet state. A
    // removed account returning does not turn its earlier failure into a new one.
    if (next && failedCommand.disposition !== "observed" && (next !== "active" || failedCommand.disposition === "active")) {
      failedCommand.disposition = next;
    }
    // Another card reaching the requested condition is not our admission. It
    // may make the error historical but cannot authorize another automatic send.
    if (failedCommand.disposition === "observed") failedCommand.retryRequired = false;
  }
  function retryTarget() {
    if (snapshot?.reason === "cancelled") return undefined;
    const current = automaticWorkflowActionSchema.safeParse(object(snapshot?.data)?.automaticAction);
    return failedCommand?.retryRequired && current.success && failedCommand.input.action === current.data.action ? current.data : undefined;
  }
  function commandLabel(command: Pick<CommandFlight, "input" | "basis" | "stop">): string {
    const stopEffect = command.stop?.effect ?? cardStopEffect(object(command.basis.data)?.stopEffect);
    const labels: Record<string, string> = {
      connect: "connection request", prepare_review: "review update", request_signature: "wallet approval request",
      read_result: "transaction status check", cancel: "cancellation request", stop_connection: "request to stop connecting",
      stop_waiting: stopEffect === "approval_wait" ? "request to stop wallet approval"
        : stopEffect === "card_wait" ? "request to stop waiting on this card" : "request to stop checking the result",
      disconnect: "wallet disconnect request"
    };
    return business ? labels[String(command.input.action)] ?? "request" : "data request";
  }
  function historyMessage(disposition: Disposition | undefined): string | undefined {
    if (disposition !== "past" || !failedCommand) return undefined;
    const label = commandLabel(failedCommand);
    const followUp = failedCommand.input.action === "read_result" && object(object(snapshot?.data)?.request)?.requestStatus === "outcome_unknown"
      ? " To check this transaction again, ask to open its result in chat." : "";
    const message = failedCommand.message;
    return `Message from an earlier ${label}: “${message}”${followUp}`;
  }

  // All effect consumers share this decision. In particular, lack of input
  // authority must not erase an outstanding confirmation or observation.

  function decide() {
    const data = object(snapshot?.data), download = settings ? object(data?.download) : undefined;
    const terminal = snapshot?.state === "closed";
    const fileActions = Array.isArray(download?.allowedFileActions) ? download.allowedFileActions : [];
    const downloadActive = !terminal && download?.availability === "available" && !download.localSave;
    const transferRemaining = downloadActive && deadline ? timeLeft(deadline.estimate) : undefined;
    const permitted = terminal ? [] : [...(Array.isArray(data?.allowedActions) ? data.allowedActions : []),
      ...fileActions.filter((action) => action === "settings_report_download" || !deadline || timeLeft(deadline.estimate) > 0)];
    const reviewInput = kind === "review" && data?.mode === "review" && !data.request && !!reference && snapshot?.state === "ready";
    const reviewPeriodElapsed = reviewInput && deadline !== undefined && timeLeft(deadline.estimate) <= 0;
    const checkIn = reviewInput && reviewCheckAt ? timeLeft(reviewCheckAt) : transferRemaining;
    const reviewCheckDue = checkIn !== undefined && checkIn <= 0;
    const visible = document.visibilityState !== "hidden";
    const ended = lifetime.signal.aborted || confirmation.status === "rejected";
    // A delayed timer must not leave stale controls usable, even for one click.
    const current = confirmation.status === "confirmed" && !reviewCheckDue;
    const disposition = failedCommand?.disposition;
    const activeFailure = disposition === "active";
    const retryRequired = failedCommand?.retryRequired === true;
    const approvalUnresolved = failedCommand?.input.action === "request_signature" && disposition === "active";
    const paused = automation === "paused";
    const displayPending = displayedView?.pending?.() === true;
    const partialDisplayFailure = displayedView?.displayRecovery?.();
    const available = current && visible && !ended && !displayError && !displayPending && !reviewPeriodElapsed && !!reference;
    const inputEnabled = available && !commandFlight && !settingsFileTransfer && (!interactive || !(reading && (activeFailure || retryRequired || paused)));
    const automatic = automaticWorkflowActionSchema.safeParse(data?.automaticAction);
    const localSave = settings ? object(download?.localSave) : undefined;
    const observation = !!snapshot && !terminal && (interactive ? data?.observe === true || localSave?.status === "saving" : snapshot.state === "running");
    // A visibility or explicit read before the follow-up time is that follow-up.
    const followUpWait = confirmation.status === "needed" && confirmation.notBefore ? timeLeft(confirmation.notBefore) : undefined;
    const followUpPending = followUpWait !== undefined && followUpWait > 0;
    const read = !!cardId && connected && !ended && !reading && visible &&
      (pendingRead?.explicit === true || confirmation.status !== "read_failed" &&
        (pendingRead !== undefined || confirmation.status === "needed" && confirmation.automatic && !followUpPending));
    const auto = visible && available && !openingError && !reading && !pendingRead && !commandFlight &&
      !retryRequired && !approvalUnresolved && !paused && business && automatic.success && permitted.includes(automatic.data.action)
      ? automatic.data : undefined;
    const restore = object(data?.restoreCheck);
    const settingsInputBlocked = settings && available && snapshot?.state === "ready" && !snapshot.input.backupDelivery &&
      !commandFlight && !settingsFileTransfer && !data?.result && data?.observe !== true &&
      (data?.predictView ? !permitted.includes("settings_authorize_predict_view") : data?.predictPreparation ? !permitted.includes("settings_confirm_predict_preparation") :
        restore?.status === "cannot_restore" && ["operation_busy", "wallet_request_unsettled"].includes(String(restore.reason)) ||
        !permitted.includes("settings_select") || !permitted.includes("settings_download_backup") || data?.phase === "prepared" && !permitted.includes("settings_confirm") ||
        data?.phase === "draft" && object(data.draft)?.kind !== undefined && object(data.draft)?.kind !== "import_local_data" && !permitted.includes("settings_prepare"));
    let recover: "read" | "retry" | "selection" | "status" | undefined;
    if (!ended && cardId) {
      if (confirmation.status === "read_failed") {
        // The server's status_only mode never starts a lookup, so retrying it is safe;
        // turning it into an ordinary read could start one.
        if (confirmation.purpose === "status_only") recover = "status";
        else if (!confirmation.chartFailure || confirmation.chartFailure === "temporary") recover = "read";
      } else if (openingError || confirmation.status === "unconfirmed") recover = "read";
      else if (confirmation.status === "needed") { if (!confirmation.automatic && kind !== "chart") recover = "read"; }
      else if (displayError || partialDisplayFailure) recover = "read";
      else if (!terminal && settings && ["pending", "failed"].includes(String(data?.temporaryFileCleanup))) recover = "read";
      else if (!terminal && (localSave?.status === "saving" || localSave?.status === "needs_consent" && !permitted.includes("settings_store_backup") ||
          localSave?.status === "failed" && localSave.failure === "not_published" && !download?.endReason && !permitted.includes("settings_store_backup"))) recover = "read";
      else if (settingsInputBlocked) recover = "read";
      else if (!reference) { if (kind !== "chart" && snapshot?.state !== "closed") recover = "read"; }
      else if (!terminal && object(data?.progress)?.status === "unavailable") recover = "read";
      else if (!terminal && object(data?.walletAvailability)?.status === "initializing" && object(data?.walletAvailability)?.stage === "state_sync") recover = "read";
      // The same open card can settle an earlier lookup without starting one.
      else if (lookupSettlementPending(snapshot)) recover = "status";
      else if (!terminal && !paused && retryTarget()) recover = "retry";
      else if (activeFailure) {
        if (!interactive && inputEnabled && snapshot?.state === "ready" && displayedInput && displayedView?.selectionRecovery) recover = "selection";
        else if (!observation && !(paused && permitted.length > 0) &&
          !(failedCommand?.input.action === "prepare_review" && permitted.includes("prepare_review") && data?.automaticAction === undefined) && business) recover = "read";
      }
    }
    const remaining = business ? data?.actionRemainingMs : snapshot?.inputRemainingMs;
    if (recover === "retry" && reviewPeriodElapsed) recover = "read";
    const nextRead = terminal ? undefined : business ? data?.nextStateReadAfterMs : settings && deadline ? timeLeft(deadline.estimate, observedAt) : undefined;
    const timed = !terminal && (business ? permitted.length > 0 : snapshot?.state === "ready");
    const intervals = [timed ? remaining : undefined, nextRead].filter((value): value is number => typeof value === "number" && Number.isFinite(value) && value > 0);
    const canObserve = !ended && (!!reference || (!interactive && snapshot?.state === "running")) &&
      visible && !inputRequest && !openingError && confirmation.status !== "read_failed";
    const review = object(data?.review);
    const reviewUpdatePending = reviewInput && !ended && !openingError && !displayError && !activeFailure && !retryRequired && !paused &&
      confirmation.status !== "read_failed" && (displayPending || commandFlight?.input.action === "prepare_review" || review?.preparing === true ||
        automatic.success && automatic.data.action === "prepare_review" ||
        confirmation.status === "needed" && review?.status === "ready_for_wallet_review");
    return { current, inputEnabled, permitted, disposition, read, auto, recover, paused, partialDisplayFailure, settingsInputBlocked,
      reviewUpdatePending,
      reviewCommandDeliveryFailed: activeFailure && failedCommand?.input.action === "prepare_review",
      reviewHint: reviewPeriodElapsed ? undefined : reviewUpdatePending ? (displayPending || review?.preparing || commandFlight?.input.action === "prepare_review" ? "Updating review…" : "Checking status…") :
        reviewInput && object(review?.state)?.refreshReason === "review_evidence_stale" ? "Review details are out of date." : undefined,
      errors: [confirmation.status === "rejected" ? confirmation.message : confirmation.status === "read_failed"
        ? kind === "chart" ? confirmation.message : `This card's status could not be checked. Reported message: “${confirmation.message}”` : undefined,
        openingError && confirmation.status !== "rejected" ? `This card could not be opened. Reported message: “${openingError}”` : undefined,
        activeFailure && failedCommand ? `Message for this ${commandLabel(failedCommand)}: “${failedCommand.message}”` : undefined,
        displayError, partialDisplayFailure?.message],
      note: [selectionNotice, historyMessage(disposition)].filter(Boolean).join(" "),
      expiryAfterMs: canObserve && confirmation.status === "confirmed" && (checkIn !== undefined || intervals.length)
        ? checkIn ?? timeLeft(deadlineAfter(observedAt, Math.min(...intervals))) : undefined,
      poll: canObserve && (observation || confirmation.status === "needed" && !confirmation.automatic),
      followUpAfterMs: !ended && visible && !reading && followUpPending ? followUpWait : undefined,
      deadlineDue: reviewCheckDue, lifetimeAt: !ended && visible && reviewInput ? deadline?.estimate : undefined
    };
  }
  type Decision = ReturnType<typeof decide>;
  function recoveryLabel(d: Decision): string | undefined {
    return d.recover === "retry" ? failedCommand?.input.action === "connect" ? "Retry connection" : "Retry review"
      : d.recover === "selection" ? displayedView?.selectionRecovery?.label
      : d.recover === "read" ? (kind === "chart" ? "Retry" : "Check status") : d.recover === "status" ? "Check status" : undefined;
  }
  // The frame owns confirmation/recovery; renderers describe the domain and
  // the selection they actually display. Neither description grants authority.
  function currentGuidance(d: Decision): string {
    if (lifetime.signal.aborted) return "";
    const recoveryNeeded = d.errors.some(Boolean) || d.recover !== undefined ||
      !!snapshot && !reference && snapshot.state !== "closed" || snapshot?.state === "closed" && snapshot.reason !== "completed";
    const recoveryInstruction = d.errors.some(Boolean) || confirmation.status !== "confirmed" || d.recover === "retry" || d.settingsInputBlocked;
    if (confirmation.status === "read_failed" && confirmation.chartFailure && confirmation.chartFailure !== "temporary") return "";
    if (recoveryNeeded && recoveryInstruction && confirmation.status !== "rejected") {
      if (reading || d.read) return "Checking status…";
      const label = recoveryLabel(d);
      if (d.recover === "selection" && label) return `Use ${label} to try the current selection again.`;
      if (kind === "chart" && label === "Retry") return "";
      if (label) return label === "Check status" ? displayError || d.partialDisplayFailure
        ? "Use Check status to read this card and try displaying it again." : "Use Check status to read this card again."
        : label === "Retry connection" ? "Use Retry connection to try connecting your wallet again."
        : "Use Retry review to try again with the displayed wallet and account.";
    }
    return renderer.guidance?.(snapshot, { confirmed: d.current, readOnly: !reference, recoveryNeeded,
      visibleConfirmation: displayedView?.visibleConfirmation?.(),
      commandPending: interactive && commandFlight && d.current && !d.errors.some(Boolean) &&
        (commandFlight.phase === "confirming" || snapshot?.state === "ready" &&
          !object(snapshot.data)?.request && !object(object(snapshot.data)?.review)?.preparing)
        ? { phase: commandFlight.phase, action: String(commandFlight.input.action) } : undefined,
      approvalUnresolved: failedCommand?.input.action === "request_signature" && d.disposition === "active" || commandFlight?.input.action === "request_signature",
      automaticPaused: d.paused }) ?? "";
  }
  function canSubmit(d = decide()): boolean { return d.inputEnabled && snapshot?.state === "ready" && displayedInput; }
  function canAct(input?: Record<string, unknown>, d = decide()): boolean {
    return snapshot?.state !== "closed" && interactive && d.inputEnabled && (input ? d.permitted.includes(input.action) : d.permitted.length > 0);
  }
  function canSendFileInput(input: Record<string, unknown>): boolean {
    const d = decide();
    if (!settings || !settingsFileTransfer || !reference || commandFlight || reading || displayError || lifetime.signal.aborted) return false;
    if (input.action === "settings_report_download") {
      const data = object(snapshot?.data), download = object(data?.download);
      return confirmation.status === "confirmed" && data?.operationId === input.operationId &&
        object(data?.file)?.fileId === input.fileId && download?.currentAttemptId === input.attemptId;
    }
    return d.current && ["settings_begin_upload", "settings_upload_chunk", "settings_seal_upload", "settings_retry_download",
      "settings_cancel_download", "settings_store_backup"].includes(String(input.action)) && d.permitted.includes(input.action);
  }
  function updateChrome(d: Decision): void {
    const workflow = object(snapshot?.data);
    const feedback = content.querySelector<HTMLElement>(".review-action-feedback");
    const primaryAction = content.querySelector<HTMLButtonElement>(".review-primary-action");
    // These are the existing lifecycle indicators, moved rather than copied.
    // Other card surfaces keep the ordinary status/error placement.
    if (feedback) {
      const timeRow = content.querySelector<HTMLElement>(".review-lifetime");
      if (timeRow) { timeRow.append(progressHint); feedback.prepend(issue); }
      else feedback.prepend(progressHint, issue);
      feedback.append(notice);
    }
    else { root!.insertBefore(issue, content); root!.insertBefore(progressHint, actions); root!.insertBefore(notice, progressHint); }
    issue.className = feedback ? "ui-note" : "ui-error";
    let message: string;
    if (snapshot) {
      heading.textContent = renderer.titleFor?.(snapshot) ?? renderer.title;
      message = confirmation.status === "rejected" ? "Card unavailable" :
        kind === "chart" && d.errors.some(Boolean) ? "" :
        !d.current && snapshot.state === "ready" ? (feedback ? "" : !lifetime.signal.aborted && (reading || d.read) ? "Checking whether actions are available in this card…" : "Actions are unavailable until this card's status is checked.") :
        kind === "chart" && snapshot.state === "ready" && commandFlight?.phase === "sending" ? "Sending chart request…" :
        displayedView?.statusText ? displayedView.statusText() :
        kind === "chart" && snapshot.state === "running" ? "Loading chart data…" :
        !interactive && snapshot.state === "running" ? "Reading the requested data…" :
        !reference && snapshot.state !== "closed" ? "View only." :
        interactive ? (object(workflow?.progress)?.status === "unavailable" ? "Current progress is unavailable. The last recorded state is shown." :
          !workflow?.request && snapshot.state === "closed" && ["expired", "server_restarted", "cancelled"].includes(snapshot.reason ?? "")
            ? "This card no longer accepts actions." : "") :
        snapshot.reason === "completed" ? "" : snapshot.error ??
        (snapshot.reason === "expired" ? "The time to make a selection has ended." :
          snapshot.reason === "server_restarted" ? "This request ended when Sui MCP restarted." : "");
    } else message = inputRequest ? "" : confirmation.status === "read_failed" ? "Card status unavailable" : openingError || confirmation.status === "rejected" ? "Card unavailable" : kind === "chart" ? "Opening chart…" : "Opening card…";
    if (status.textContent !== message) status.textContent = message;
    const waitingForChart = kind === "chart" && !d.errors.some(Boolean) && !inputRequest &&
      (!snapshot || (snapshot.state === "running" && workflow?.status !== "preview"));
    status.className = waitingForChart ? "ui-note chart-loading" : "ui-note";
    if (kind === "chart") {
      const slot = content.querySelector<HTMLElement>(".chart-status-slot");
      if (slot && waitingForChart) {
        if (!slot.contains(status)) slot.append(status);
      } else if (status.parentElement !== root) root!.insertBefore(status, issue);
    }
    status.hidden = !status.textContent;
    issue.textContent = [...new Set(d.errors.filter(Boolean))].join(" ");
    issue.hidden = !issue.textContent;
    const reviewStatus = content.querySelector<HTMLElement>(".review-status");
    if (reviewStatus) {
      const reserveStatusSpace = !!feedback && (d.reviewUpdatePending || !!issue.textContent);
      if (reserveStatusSpace) reviewStatus.classList.add("review-status--reserved");
      else reviewStatus.classList.remove("review-status--reserved");
      reviewStatus.setAttribute("aria-hidden", String(reserveStatusSpace));
    }
    const materialStatus = content.querySelector<HTMLElement>(".review-material-status");
    if (materialStatus) materialStatus.textContent = materialStatus.dataset.previous === "true" || !d.current || d.reviewUpdatePending
      ? materialStatus.dataset.previousLabel ?? "" : materialStatus.dataset.currentLabel ?? "";
    notice.textContent = [d.note, currentGuidance(d)].filter(Boolean).join(" ");
    notice.hidden = !notice.textContent;
    if (displayedInput) for (const control of content.querySelectorAll<HTMLInputElement | HTMLButtonElement | HTMLSelectElement>("input, button, select")) {
      if (!interactive || control.tagName !== "BUTTON" || control.dataset.cardAction !== undefined) control.disabled = interactive ? !canAct(undefined, d) : !canSubmit(d);
    }
    if (interactive) for (const control of content.querySelectorAll<HTMLButtonElement>("[data-card-action]")) control.disabled = !canAct({ action: control.dataset.cardAction }, d);
    if (settings) for (const control of content.querySelectorAll<HTMLButtonElement>("[data-settings-file-action]")) {
      control.disabled = control.dataset.settingsLocalBlocked === "true" ||
        !(settingsFileTransfer ? canSendFileInput({ action: control.dataset.cardAction }) : canAct({ action: control.dataset.cardAction }, d));
    }
    if (primaryAction && (d.reviewUpdatePending || primaryAction.dataset.cardAction === "request_signature" && d.reviewCommandDeliveryFailed || primaryAction.dataset.cardAction === undefined)) primaryAction.disabled = true;
    if (recovery) recovery.disabled = !!commandFlight || !!reading;
  }
  function release(dispose: (() => void) | undefined): void {
    try { dispose?.(); }
    catch { displayError = "The card display could not be closed cleanly. Its stored information is unchanged."; }
  }
  function render(retryFailed: boolean): void {
    if (!snapshot || lifetime.signal.aborted) return;
    // A creating response is a display snapshot, never input authority.
    if (snapshot.state === "ready" && confirmation.status !== "confirmed") {
      // Retire local response progress without creating input from an
      // unconfirmed snapshot. Existing controls remain locked by the lifecycle.
      if (settings && displayedView?.update) {
        try { displayedView.update(snapshot, { automaticPaused: automation === "paused", settings: settingsTransport,
          settingsCommandProgress: undefined, onDisplayChange: () => publish() }); }
        catch { displayError = "This card could not be displayed. Its stored information is unchanged."; }
      }
      return;
    }
    // Workflow projections include referenced connection/account facts. Those
    // may change while this already-consumed card's own revision stays fixed.
    // Remaining milliseconds affect timers, not the displayed content identity.
    const projection = interactive ? { ...object(snapshot.data), actionRemainingMs: undefined, orderApprovalRemainingMs: undefined, nextStateReadAfterMs: undefined,
      ...(settings && object(snapshot.data)?.download ? { download: { ...object(object(snapshot.data)?.download), remainingMs: undefined } } : {}) } : undefined;
    const settingsProgress = settings && commandFlight?.phase === "sending" && confirmation.status === "confirmed"
      ? settingsCommandProgress(commandFlight.basis, snapshot, commandFlight.input) : undefined;
    const chartProgress = snapshot.kind === "chart" && snapshot.state === "running" ? object(snapshot.data) : undefined;
    const chartUpdate = chartProgress?.status === "preview" ? chartProgress.candleCount : chartProgress?.reason;
    const key = `${chartUpdate}:${automation === "paused"}:${JSON.stringify(settingsProgress)}:${snapshot.revision}:${reference !== undefined}:${display !== undefined}:${walletDisplay !== undefined}:${JSON.stringify(projection)}`;
    // An unchanged projection still displays the same facts for this snapshot.
    if (key === renderedKey) { displayedSnapshot = snapshot; return; }
    if (key === attemptedKey && !retryFailed) return;
    attemptedKey = key;
    const previousNodes = [...content.children];
    const openDetails = new Set([...content.querySelectorAll<HTMLDetailsElement>("details")]
      .filter((item) => item.open).map((item) => item.querySelector("summary")?.textContent));
    let candidate: ReturnType<CardRenderer["result"]> | undefined;
    let nextInput = false;
    let inserted = false;
    try {
      const context: CardViewContext = { automaticPaused: automation === "paused", onDisplayChange: () => publish(), wallet: walletDisplay,
        ...(settings ? { settings: settingsTransport, settingsCommandProgress: settingsProgress } : {}) };
      if (displayedView?.update?.(snapshot, context)) {
        renderedKey = key; displayedSnapshot = snapshot; displayError = undefined; return;
      }
      if (snapshot.state === "ready" && reference) {
        const controls = renderer.controls(snapshot, (input) => { void submit(input); }, display, walletDisplay, context);
        candidate = "node" in controls ? controls : { node: controls };
        nextInput = true;
      } else if ((kind === "chart" && snapshot.state === "running") ||
          ((interactive || snapshot.reason === "completed") && snapshot.data !== undefined)) {
        candidate = renderer.result(snapshot, display, reference && snapshot.reason !== "cancelled" ? (input) => { void submit(input); } : undefined, walletDisplay, context);
      }
      content.replaceChildren(...(candidate ? [candidate.node] : [])); inserted = true;
      candidate?.mount?.();
      for (const item of content.querySelectorAll<HTMLDetailsElement>("details")) {
        if (openDetails.has(item.querySelector("summary")?.textContent)) item.open = true;
      }
    } catch {
      if (inserted) content.replaceChildren(...previousNodes);
      release(candidate?.dispose);
      displayError = "This card could not be displayed. Its stored information is unchanged.";
      return;
    }
    const previousDispose = displayedView?.dispose;
    displayedView = candidate;
    displayedInput = nextInput;
    renderedKey = key; displayedSnapshot = snapshot;
    displayError = undefined;
    release(previousDispose);
  }
  function acceptSnapshot(next: CardSnapshot, details: CardReceiptDisplay | undefined, source: "preview" | "read" | "action",
    wallet?: CardWalletDisplay, requestStartedAt = timeSample(), readId?: number): boolean {
    if (lifetime.signal.aborted || confirmation.status === "rejected") return false;
    if (next.kind !== kind || next.cardId !== cardId) {
      confirmation = { status: "rejected", message: "The returned information does not match this card." };
      throw new Error("The returned information does not match this card.");
    }
    const data = object(next.data), request = object(data?.request), execution = object(request?.execution);
    const automatic = data?.automaticAction === undefined ? undefined : automaticWorkflowActionSchema.safeParse(data.automaticAction);
    if (automatic && !automatic.success) throw new Error("This card could not start the next step.");
    // Same-card successful history is not an identity or transport failure.
    // Admission may have fixed a previously empty Chart input in the meantime.
    if (snapshot && next.revision < snapshot.revision) return false;
    if (snapshot?.state === "closed" && confirmation.status === "confirmed" && !sameJson(next, snapshot)) throw new Error("The completed card result cannot change.");
    if (boundInput && [...new Set([...Object.keys(boundInput), ...Object.keys(next.input)])]
        .some((key) => JSON.stringify(next.input[key]) !== JSON.stringify(boundInput![key]))) {
      confirmation = { status: "rejected", message: "The returned information does not match this card." };
      throw new Error("The returned information does not match this card.");
    }
    if ((kind === "review" && ((object(data?.review)?.reviewSessionId !== undefined && object(data?.review)?.reviewSessionId !== next.input.reviewSessionId) ||
        (request && (request.reviewSessionId !== next.input.reviewSessionId ||
          (next.input.attemptId !== undefined && request.attemptId !== next.input.attemptId))) ||
        (execution && (execution.reviewSessionId !== request?.reviewSessionId || execution.attemptId !== request?.attemptId || execution.txDigest !== request?.transactionDigest)) ||
        (object(data?.receipt)?.status === "found" && object(object(data?.receipt)?.receipt)?.txDigest !== request?.transactionDigest))) ||
        (kind === "receipt" && data?.status === "found" && object(data.receipt)?.txDigest !== next.input.digest)) {
      confirmation = { status: "rejected", message: "The saved result does not match the information requested in this card." };
      throw new Error(confirmation.message);
    }
    // Read-card inputs become fixed after admission; workflow targets are fixed
    // when created. A ready read form can still accept the user's first choice.
    if (!boundInput && (business || next.state !== "ready")) boundInput = { ...next.input };
    const current = source !== "preview";
    const fresh = source === "read" && (confirmation.status !== "needed" || readId! > confirmation.afterRead);
    if (current && reference && next.state !== "closed") {
      const download = settings ? object(data?.download) : undefined;
      const received = timeSample();
      if (download?.availability === "available" && typeof download.remainingMs === "number") {
        const key = JSON.stringify([next.cardId, data?.operationId, object(data?.file)?.fileId, download.expiresAt]);
        deadline = inputDeadline(deadline, key, download.remainingMs, requestStartedAt, received, fresh);
      } else if (kind === "review" && data?.mode === "review" && !request && next.state === "ready" &&
          typeof data.actionRemainingMs === "number" && Number.isFinite(data.actionRemainingMs) && data.actionRemainingMs >= 0) {
        const key = JSON.stringify([next.cardId, next.input.reviewSessionId, next.expiresAt, object(object(data.review)?.plan)?.id,
          object(data.reviewTarget)?.connectionId, object(data.reviewTarget)?.account]);
        deadline = inputDeadline(deadline, key, data.actionRemainingMs, requestStartedAt, received, fresh);
        const revision = JSON.stringify([key, object(data.review)?.reviewRevision]);
        if (orderApproval?.target !== revision) orderApproval = undefined;
        if (typeof data.orderApprovalRemainingMs === "number") {
          orderApproval = inputDeadline(orderApproval, revision, data.orderApprovalRemainingMs, requestStartedAt, received, fresh);
        }
        const hint = data.nextStateReadAfterMs;
        reviewCheckAt = deadlineAfter(requestStartedAt, typeof hint === "number" && hint > 0 ? hint : data.actionRemainingMs, deadline.estimate);
        if (orderApproval && data.orderApprovalRemainingMs !== undefined) {
          reviewCheckAt = deadlineAfter(orderApproval.estimate, 0, reviewCheckAt);
        }
      }
    }
    if (!snapshot || next.revision !== snapshot.revision) { display = undefined; walletDisplay = undefined; }
    snapshot = next;
    reconcileFailedCommand();
    if (current) observedAt = timeSample();
    if (fresh) {
      const confirmingDeadline = confirmation.status === "needed" && confirmation.deadline;
      const confirmationBeforeReadFailed = confirmation.status === "read_failed";
      const reviewKey = kind === "review" && data?.mode === "review" && !request && next.state === "ready" && deadline
        ? JSON.stringify([deadline.target, object(data.review)?.reviewRevision]) : undefined;
      confirmation = { status: "confirmed" };
      if ((confirmingDeadline || confirmationBeforeReadFailed) && decide().deadlineDue) {
        // A reply can arrive after the check time it carries. Once per usable
        // Review, read again that long after receipt, within the original
        // input estimate. The wait keeps input locked and grants nothing.
        const hint = data?.nextStateReadAfterMs;
        if (confirmingDeadline && reviewKey && reviewUsable === reviewKey && reviewFollowUp !== reviewKey &&
            typeof hint === "number" && Number.isFinite(hint) && hint > 0 && deadline && timeLeft(deadline.estimate) > 0) {
          reviewFollowUp = reviewKey;
          confirmation = { status: "needed", afterRead: readSerial, automatic: true, deadline: true,
            notBefore: deadlineAfter(timeSample(), hint, deadline.estimate) };
        } else confirmation = { status: "read_failed", message: reviewKey
          ? "Status replies arrived after this review's next check time, so its remaining time could not be confirmed. Check status again."
          : "The remaining time could not be confirmed. Check status again." };
      } else if (reviewKey && !decide().deadlineDue) reviewUsable = reviewKey;
      openingError = undefined;
    }
    if (details) display = details;
    walletDisplay = wallet;
    return true;
  }
  function clearTimers(): void {
    if (timer !== undefined) clearTimeout(timer);
    if (expiryTimer !== undefined) clearTimeout(expiryTimer);
    if (lifetimeTimer !== undefined) clearTimeout(lifetimeTimer);
    timer = undefined; expiryTimer = undefined; lifetimeTimer = undefined; progressHint.hidden = true;
  }
  function updateRecovery(d: Decision): void {
    const label = recoveryLabel(d);
    if (recovery?.textContent !== label) {
      recovery?.remove(); recovery = undefined;
      if (label) {
        recovery = button(label, () => {
          if (reading || commandFlight || lifetime.signal.aborted) return;
          const decision = decide();
          if (decision.recover === "selection" && canSubmit(decision)) displayedView?.selectionRecovery?.retry();
          else if (decision.recover === "retry") { const target = retryTarget(); if (target) void confirmAndSubmit(target); }
          else if (decision.recover === "status") void requestRead(true, "status_only", "user_check");
          else void recoverDisplay();
        });
      }
    }
    const primary = content.querySelector<HTMLButtonElement>(".review-primary-action");
    const slot = content.querySelector<HTMLElement>(".review-primary-slot");
    if (primary) primary.hidden = !!recovery && !!slot;
    if (recovery) {
      recovery.disabled = !!reading || !!commandFlight;
      if (slot) { recovery.classList.add("review-recovery-action"); slot.append(recovery); }
      else { recovery.classList.remove("review-recovery-action"); actions.append(recovery); }
    }
  }
  async function recoverDisplay(): Promise<void> {
    const view = displayedView, failure = view?.displayRecovery?.();
    if (kind === "chart" && confirmation.status === "confirmed" && !displayError && failure) {
      failure.retry();
      publish();
      return;
    }
    const result = await requestRead(true, "current", "user_check");
    // A successful current read retries a failed whole render in publish(). A
    // partial resource needs this explicit intent, not every poll or visibility
    // read. Replacement/disposal must not retry the previous view's resource.
    if (result?.kind === "accepted" && snapshot === result.snapshot && confirmation.status === "confirmed" &&
        !lifetime.signal.aborted && document.visibilityState !== "hidden" && !displayError &&
        view === displayedView && failure && view?.displayRecovery?.() === failure) {
      failure.retry();
      publish();
    }
  }
  function publish(retryRender = false): void {
    if (inputRequest) {
      const message = document.createElement("p"); message.className = "ui-note"; message.textContent = inputRequest;
      content.replaceChildren(message);
    } else render(retryRender);
    let d = decide();
    // A visibility read and an overdue condition check share one request.
    // Establish the confirmation before dispatching either effect.
    if (d.deadlineDue && d.expiryAfterMs !== undefined) {
      requireConfirmation(true);
      d = decide();
    }
    updateChrome(d); clearTimers();
    updateRecovery(d);
    if (lifetime.signal.aborted || confirmation.status === "rejected") return;
    if (d.expiryAfterMs !== undefined) expiryTimer = setTimeout(() => { requireConfirmation(decide().deadlineDue); publish(); }, Math.max(0, d.expiryAfterMs));
    else if (d.followUpAfterMs !== undefined) expiryTimer = setTimeout(() => publish(), d.followUpAfterMs);
    if (d.reviewHint && !issue.textContent) {
      progressHint.replaceChildren(); progressHint.textContent = d.reviewHint;
      progressHint.setAttribute("role", "status"); progressHint.hidden = false;
    }
    const remaining = content.querySelector<HTMLElement>(".review-time-remaining");
    if (remaining && d.lifetimeAt !== undefined) {
      const inputEnds = d.lifetimeAt;
      const approval = object(snapshot?.data)?.orderApprovalRemainingMs !== undefined ? orderApproval?.estimate : undefined;
      const duration = (ms: number) => {
        const seconds = Math.ceil(ms / 1000);
        return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
      };
      const tick = () => {
        if (lifetime.signal.aborted) return;
        const now = timeSample(), left = Math.max(0, timeLeft(inputEnds, now));
        const approvalLeft = approval && Math.min(left, timeLeft(approval, now));
        remaining.textContent = left > 0 ? `Review expires in ${duration(left)}` : "Review time elapsed";
        if (approvalLeft !== undefined) remaining.textContent += approvalLeft > 0
          ? ` · Order approval window ${duration(approvalLeft)}` : " · Order approval window elapsed";
        if (left > 0) lifetimeTimer = setTimeout(() => {
          // On wake the countdown can run before the longer expiry timer.
          if (d.expiryAfterMs !== undefined && reviewCheckAt && timeLeft(reviewCheckAt) <= 0) publish();
          else tick();
        }, Math.min(1000, left));
        else { const expired = decide(); updateChrome(expired); updateRecovery(expired); }
      };
      tick();
    }
    if (d.poll && snapshot) {
      const left = timeLeft(deadlineAfter(observedAt, snapshot.pollAfterMs));
      timer = setTimeout(() => { requestRead(false, "current", "poll"); }, left > 0 ? left : snapshot.pollAfterMs);
    }
    if (d.read) {
      // The requested read keeps its own purpose. A read started only for the
      // frame's automatic confirmation is an ordinary current read.
      const pending = pendingRead; pendingRead = undefined;
      startRead(pending?.purpose ?? "current");
      pending?.settle((reading as ReadFlight | undefined)?.promise ?? Promise.resolve(undefined));
    }
    else if (d.auto) timer = setTimeout(() => { const current = decide().auto; if (current) void sendCommand(current, "automatic"); }, 0);
  }
  function requireConfirmation(deadline = false): void {
    if (confirmation.status !== "rejected" && confirmation.status !== "read_failed") {
      confirmation = { status: "needed", afterRead: readSerial, automatic: true, deadline };
    }
  }
  // Every caller names the purpose and trigger; there is no internal default.
  function requestRead(explicit: boolean, purpose: ReadPurpose, trigger: ReadTrigger): Promise<ReadOutcome | undefined> {
    if (lifetime.signal.aborted || confirmation.status === "rejected" || !cardId || !connected) return Promise.resolve(undefined);
    // After a different read ends, decide again whether this one is still
    // needed; a settled lookup needs no separate status read, and automatic
    // observation is satisfied by the reply that read adopted.
    const afterOther = (work: Promise<ReadOutcome | undefined>) => work.then((outcome) => {
      if (lifetime.signal.aborted) return outcome;
      if (purpose === "status_only" && !lookupSettlementPending(snapshot)) return outcome;
      if ((trigger === "poll" || trigger === "visibility") && outcome?.kind === "accepted") return outcome;
      return requestRead(explicit, purpose, trigger);
    });
    if (reading) {
      if (reading.purpose === purpose) {
        if (decide().deadlineDue && confirmation.status === "confirmed") publish();
        return reading.promise;
      }
      return afterOther(reading.promise);
    }
    if (confirmation.status === "read_failed" && (!explicit || (confirmation.chartFailure && confirmation.chartFailure !== "temporary"))) return Promise.resolve(undefined);
    // A pending read for another purpose is neither replaced nor merged.
    if (pendingRead && pendingRead.purpose !== purpose) return afterOther(pendingRead.started);
    if (pendingRead) pendingRead.explicit ||= explicit;
    else {
      let settle!: (work: Promise<ReadOutcome | undefined>) => void;
      const started = new Promise<Promise<ReadOutcome | undefined>>((resolve) => { settle = resolve; }).then((work) => work);
      pendingRead = { purpose, explicit, started, settle };
    }
    publish();
    return (reading as ReadFlight | undefined)?.promise ?? Promise.resolve(undefined);
  }
  async function readFromHost<T>(read: () => Promise<T>): Promise<T> {
    try { return await read(); }
    catch (error) {
      // Retry a transport interruption once. This only re-reads an existing
      // card; it cannot repeat a selection, price lookup or wallet operation.
      if (kind !== "chart" || lifetime.signal.aborted || document.visibilityState === "hidden") throw error;
      if (classifyChartReadFailure(error) !== "temporary") throw error;
      return read();
    }
  }
  function startRead(purpose: ReadPurpose): void {
    const id = ++readSerial, requestStartedAt = timeSample();
    // Install the complete single-flight handle before a Host call can re-enter.
    const work = Promise.resolve().then(async (): Promise<ReadOutcome> => {
      let toolFailure: ChartReadFailure | undefined;
      try {
        let next: CardSnapshot, details: CardReceiptDisplay | undefined, wallet: CardWalletDisplay | undefined;
        if (reference) {
          const target = reference;
          const response = await readFromHost(() => app.callServerTool({ name: CARD_TOOLS.read,
            arguments: { ...target, ...(purpose === "status_only" ? { mode: "status_only" } : {}) } }, { signal: lifetime.signal }));
          const result = responseParts(unwrap(response));
          if (result.errorKind === "input_invalid") toolFailure = "unavailable";
          if (result.errorKind === "request_aborted") toolFailure = "cancelled";
          if (!result.snapshot) throw new Error(result.error ?? "Saved card data is unavailable.");
          if (result.error) throw new Error(result.error);
          next = result.snapshot; details = result.display; wallet = result.wallet;
        } else {
          const uri = `${CARD_RESOURCE_PREFIX}${encodeURIComponent(cardId!)}`;
          const saved = await readFromHost(() => app.readServerResource({ uri }, { signal: lifetime.signal }));
          const item = saved.contents.find((entry) => entry.uri === uri && "text" in entry);
          if (!item || !("text" in item)) throw new Error("Saved card data is unavailable.");
          next = cardSnapshotSchema.parse(JSON.parse(item.text));
          const prior = display ?? creatingDisplay; details = prior && matchingDisplay(next, prior) ? prior : undefined;
        }
        if (lifetime.signal.aborted || confirmation.status === "rejected") return { kind: "disposed", id };
        const accepted = acceptSnapshot(next, details, "read", wallet, requestStartedAt, id);
        creatingDisplay = undefined;
        if (!accepted && confirmation.status === "needed" && id > confirmation.afterRead) {
          // This required read really ran but lost the revision race. Keep its
          // obligation, using the existing next observation or explicit read.
          confirmation = { ...confirmation, automatic: false };
        }
        publish(accepted);
        return accepted && confirmation.status === "confirmed" ? { kind: "accepted", snapshot: next, id } : { kind: "ignored", id };
      } catch (error) {
        if (lifetime.signal.aborted) return { kind: "disposed", id };
        if (confirmation.status !== "rejected") {
          const message = error instanceof Error ? error.message : "Saved card data could not be read. The last displayed result is unchanged.";
          if (kind === "chart") {
            const chartFailure = toolFailure ?? classifyChartReadFailure(error);
            const method = reference ? CARD_TOOLS.read : "resources/read";
            const messages: Record<ChartReadFailure, string> = {
              unavailable: "This chart is unavailable with the current reference. Ask in chat for a new chart.",
              temporary: "Couldn’t refresh this chart.",
              unsupported: `This connection cannot use ${method} to read this chart. Reopen the chart with a compatible connection.`,
              denied: "Access to this chart was denied.",
              cancelled: "Reading this chart was cancelled.",
              failed: `${message} Ask in chat for a new chart.`
            };
            confirmation = { status: "read_failed", chartFailure, message: messages[chartFailure] };
          } else confirmation = { status: "read_failed", message, ...(purpose === "status_only" ? { purpose } : {}) };
        }
        return { kind: "failed", id };
      }
    });
    // Teardown already published the frame's final state; a read that ends
    // after it renders nothing more.
    const flight: ReadFlight = { id, purpose, promise: work.finally(() => { if (reading === flight) reading = undefined; if (!lifetime.signal.aborted) publish(); }) };
    reading = flight;
    publish();
  }
  async function call(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    return unwrap(await app.callServerTool({ name, arguments: args }, { signal: lifetime.signal }));
  }
  function targetStillCurrent(input: Record<string, unknown>, before: CardSnapshot, current: CardSnapshot): boolean {
    const parsed = workflowViewSchema.safeParse(current.data);
    if (!parsed.success || !parsed.data.allowedActions.some((action) => action === input.action)) return false;
    const data = parsed.data, prior = object(before.data);
    if (input.walletRunId && input.walletRunId !== data.walletAvailability.walletRunId) return false;
    if (input.action === "connect") return data.kind === "connect" && JSON.stringify(input.chains) === JSON.stringify(data.requestedChains);
    if (input.action === "prepare_review" || input.action === "request_signature") return data.kind === "review" && data.review.reviewRevision === input.reviewRevision &&
      data.reviewTarget?.account === input.account && data.reviewTarget?.connectionId === input.connectionId;
    if (input.action === "disconnect") return data.kind === "disconnect" && data.connection?.connectionId === input.connectionId &&
      data.connection?.disconnectImpact?.impactId === input.impactId;
    if (input.action === "stop_connection") return data.kind === "connect" && data.operation?.operationId === input.operationId && data.operation?.status === "running";
    return JSON.stringify(before.input) === JSON.stringify(current.input) &&
      (data.kind !== "review" || data.request?.attemptId === object(prior?.request)?.attemptId && data.review.reviewRevision === object(prior?.review)?.reviewRevision);
  }
  // The one stop selection check, used for direct and post-confirmation
  // dispatch. It runs with no await between the check and the send.
  async function dispatchStop(input: Record<string, unknown>, selection: StopSelection): Promise<void> {
    const admission = stopAdmission(selection, snapshot);
    if (admission.kind === "dispatch" && admission.basis === snapshot && canAct(input)) {
      await sendCommand(input, "user", admission.basis, selection);
      return;
    }
    // Nothing is sent. The current state is shown; a different stop is
    // left to the user's explicit choice.
    selectionNotice = stopNotice(admission.kind === "dispatch" ? { kind: "cannot_confirm" } : admission);
  }
  async function confirmAndSubmit(input: Record<string, unknown>, stop?: StopSelection): Promise<void> {
    if (!snapshot || reading || !canAct(input)) return;
    const flight: CommandFlight = { input, basis: snapshot, phase: "confirming", stop };
    commandFlight = flight;
    const result = await requestRead(false, "current", "pre_input");
    if (commandFlight !== flight) return;
    commandFlight = undefined;
    const confirmed = result?.kind === "accepted" && snapshot === result.snapshot && confirmation.status === "confirmed" &&
      !lifetime.signal.aborted && document.visibilityState !== "hidden";
    if (stop) {
      // Re-evaluate after the read; the checked snapshot is the one sent with.
      if (confirmed) await dispatchStop(input, stop);
      else if (confirmation.status !== "read_failed" && confirmation.status !== "rejected" && !lifetime.signal.aborted) selectionNotice = stopNotice({ kind: "cannot_confirm" });
    } else if (result?.kind === "accepted" && confirmed && targetStillCurrent(input, flight.basis, result.snapshot) && canAct(input)) {
      await sendCommand(input);
    } else if (confirmation.status !== "read_failed" && confirmation.status !== "rejected" && !lifetime.signal.aborted) {
      selectionNotice = "The card state changed. Check the current selection before trying again.";
    }
    publish();
  }
  async function submit(input: Record<string, unknown>): Promise<void> {
    if (decide().deadlineDue) { publish(); return; }
    if (business && input.action === "stop_waiting") {
      // Bind this click to the effect displayed now. The App input stays
      // `{ action: "stop_waiting" }`; the server checks the card revision.
      const selection = stopSelection(displayedSnapshot);
      if (!selection) { selectionNotice = stopNotice({ kind: "new_selection_needed" }); publish(); return; }
      if (failedCommand?.disposition === "active" || failedCommand?.retryRequired || automation === "paused") await confirmAndSubmit(input, selection);
      else { await dispatchStop(input, selection); publish(); }
      return;
    }
    if (business && (failedCommand?.disposition === "active" || failedCommand?.retryRequired || automation === "paused")) await confirmAndSubmit(input);
    else await sendCommand(input);
  }
  function recordCommandFailure(flight: CommandFlight, message: string, delivery: FailedCommand["delivery"]): void {
    failedCommand = { input: flight.input, basis: flight.basis, message, delivery, disposition: "active",
      retryRequired: flight.input.action === "connect" || flight.input.action === "prepare_review", stop: flight.stop };
    reconcileFailedCommand();
    if (["cancel", "disconnect", "stop_connection", "stop_waiting"].includes(String(flight.input.action))) automation = "paused";
    if (interactive || delivery === "unknown") requireConfirmation();
  }
  async function sendCommand(input: Record<string, unknown>, origin: "user" | "automatic" | "file" = "user",
    checked?: CardSnapshot, stop?: StopSelection): Promise<void> {
    if (!snapshot || !reference || (origin === "file" ? !canSendFileInput(input) : interactive ? !canAct(input) : !canSubmit())) return;
    // A checked snapshot must still be current; its revision goes with the input.
    if (checked && checked !== snapshot) return;
    const flight: CommandFlight = { input, basis: snapshot, phase: "sending", stop };
    commandFlight = flight; automation = "continue";
    if (origin === "user" || failedCommand?.disposition !== "past") failedCommand = undefined;
    selectionNotice = undefined;
    publish();
    try {
      const requestStartedAt = timeSample();
      const result = responseParts(await call(interactive ? CARD_TOOLS.act : CARD_TOOLS.submit, { ...reference, revision: flight.basis.revision, input }));
      if (lifetime.signal.aborted || confirmation.status === "rejected") return;
      if (!result.snapshot) throw new Error(result.error ?? "The request could not be confirmed.");
      if (result.error) {
        recordCommandFailure(flight, result.error, "rejected");
        if (failedCommand && result.retrySameReport && input.action === "settings_report_download") failedCommand.retrySameReport = true;
      }
      acceptSnapshot(result.snapshot, result.display, "action", result.wallet, requestStartedAt);
    } catch (error) {
      if (!lifetime.signal.aborted && confirmation.status !== "rejected") {
        recordCommandFailure(flight, error instanceof Error ? error.message : "The request could not be confirmed.", "unknown");
        if (failedCommand) failedCommand.data = object(error)?.data;
      }
    } finally {
      if (commandFlight === flight) commandFlight = undefined;
      publish();
    }
  }
  const settingsTransport: SettingsViewTransport = {
    uploadChunkLimit(operationId, fileId) {
      if (!reference) return 0;
      return settingsUploadMessageBudget({ jsonrpc: "2.0", id: Number.MAX_SAFE_INTEGER, method: "tools/call",
        params: { name: CARD_TOOLS.act, arguments: { ...reference, revision: Number.MAX_SAFE_INTEGER,
          input: { action: "settings_upload_chunk", operationId, fileId, offset: Number.MAX_SAFE_INTEGER, chunkBase64: "" } } } }) ?? 0;
    },
    async readCurrent() {
      let result = await requestRead(true, "current", "pre_input");
      // An overdue read can be followed by a single confirmation. A coalesced
      // pre-send check needs the outcome of that newer read, too.
      if (result?.kind === "ignored" && reading && reading.id > result.id) result = await reading.promise;
      if (result?.kind !== "accepted" || result.snapshot !== snapshot) throw new Error("The current Settings selection could not be checked. Use Check status before continuing.");
      return result.snapshot;
    },
    async act(input, fileTransfer = false) {
      // `delivery` tells callers whether the server refused this exact input,
      // the reply was lost, or nothing was sent.
      if (decide().deadlineDue && input.action !== "settings_report_download") publish();
      if (fileTransfer ? !canSendFileInput(input) : !canAct(input)) throw Object.assign(new Error("This Settings action is unavailable until its current status has been checked."), { delivery: "not_sent" as const });
      await sendCommand(input, fileTransfer ? "file" : "user");
      if (lifetime.signal.aborted) throw Object.assign(new Error("This card closed before the request finished. Reopen the same conversation to check its status."), { delivery: "unknown" as const });
      if (failedCommand?.input === input) {
        const error = new Error(failedCommand.message) as Error & { data?: unknown; delivery?: FailedCommand["delivery"]; retrySameReport?: true };
        error.data = failedCommand.data; error.delivery = failedCommand.delivery;
        if (failedCommand.retrySameReport) error.retrySameReport = true;
        throw error;
      }
      if (!snapshot) throw new Error("The current Settings status could not be checked.");
      return snapshot;
    },
    setFileTransferActive(active) { settingsFileTransfer = active; publish(); },
    async readFile(input) {
      if (!reference || !cardId || !decide().current || lifetime.signal.aborted) throw new Error("Backup read permission is unavailable.");
      const response = await call(CARD_TOOLS.readSettingsFile, { ...reference, ...input });
      const value = settingsFileDisplaySchema.parse(object(response._meta)?.[SETTINGS_FILE_METADATA_KEY]);
      if (value.cardId !== cardId || value.operationId !== input.operationId || value.fileId !== input.fileId || value.offset !== input.offset || value.attemptId !== input.attemptId) throw new Error("The backup response does not match this card's selected file.");
      return value;
    },
    download: async (filename, base64, attemptId, operationId, fileId) => {
      const sameAttempt = () => {
        const data = object(snapshot?.data), download = object(data?.download);
        return !!reference && !lifetime.signal.aborted && snapshot?.state === "running" &&
          data?.operationId === operationId && object(data.file)?.fileId === fileId &&
          download?.currentAttemptId === attemptId && !download.hostReport && !download.localSave && download.availability === "available";
      };
      if (!sameAttempt()) return { skipped: "inactive" };
      // No Host request has been dispatched. Recheck only the admission
      // identity if time ran out while encoding the verified snapshot.
      if (!deadline || !decide().current || document.visibilityState === "hidden" || timeLeft(deadline.estimate) <= 0) {
        if (document.visibilityState !== "hidden" && confirmation.status !== "read_failed") await requestRead(true, "current", "pre_input");
        return { skipped: sameAttempt() ? "not_sent" : "inactive" };
      }
      try {
        const response = await app.downloadFile({ contents: [{ type: "resource", resource: {
          uri: `file:///${encodeURIComponent(filename)}`, mimeType: "application/json", blob: base64
        } }] }, { signal: lifetime.signal });
        return { isError: response.isError };
      } catch (error) {
        // Only this method response establishes non-support, not a product
        // guard or the result of a different MCP call.
        if (error && typeof error === "object" && "code" in error && error.code === -32601) return { unsupported: true };
        throw error;
      }
    }
  };
  async function initialize(): Promise<void> {
    if (!connected || creating === undefined || initialized) return;
    initialized = true;
    try {
      const result = unwrap(creating);
      const meta = object(result._meta);
      if (result._meta !== undefined && !meta) throw new Error("This card cannot accept actions with the access information provided by the app.");
      const rawReference = meta?.[CARD_METADATA_KEY];
      if (rawReference !== undefined) {
        const privateResult = cardReferenceSchema.safeParse(rawReference);
        if (!privateResult.success) throw new Error("This card cannot accept actions with the access information provided by the app.");
        reference = privateResult.data;
      }
      const initial = responseParts(result);
      if (initial.inputRequired) {
        if (initial.inputRequired.kind !== kind || reference) throw new Error("The app provided inconsistent card input information.");
        inputRequest = initial.inputRequired.message;
        publish();
        return;
      }
      const linkedId = linkedCardId(result);
      const ids = [initial.snapshot?.cardId, reference?.cardId, linkedId].filter((id): id is string => id !== undefined);
      if (!ids.length) throw new Error(initial.error ?? "Card data is unavailable.");
      if (ids.some((id) => id !== ids[0]) || (initial.snapshot && initial.snapshot.kind !== kind)) {
        confirmation = { status: "rejected", message: "The returned information does not match this card." }; throw new Error(confirmation.message);
      }
      cardId = ids[0];
      const preview = initial.snapshot;
      if (preview && (business || preview.state !== "ready")) boundInput = { ...preview.input };
      creatingDisplay = initial.display;
      // A stale creating snapshot never replaces a current public read. With
      // permission, keep the existing preview and authenticated-read behavior.
      if (preview && reference) acceptSnapshot(preview, initial.display, "preview", initial.wallet);
      requireConfirmation();
      publish();
    } catch (error) {
      if (lifetime.signal.aborted) return;
      openingError = error instanceof Error ? error.message : "Card data could not be read.";
      publish();
    }
  }
  app.ontoolresult = (result: CallToolResult) => {
    if (creating === undefined) { creating = result; void initialize(); return; }
    try {
      const first = responseParts(unwrap(creating)).snapshot ?? snapshot;
      const next = responseParts(unwrap(result)).snapshot;
      if (first && next && (first.cardId !== next.cardId || first.kind !== next.kind)) throw new Error("The app returned a different card.");
      // Replayed creating responses do not overwrite the current DB revision.
    } catch {
      confirmation = { status: "rejected", message: "The returned information does not match this card." };
      publish();
    }
  };
  app.onhostcontextchanged = (context) => { if (context.theme) document.documentElement.dataset.theme = context.theme; };
  const onVisibility = () => {
    if (document.visibilityState !== "hidden" && (reference || (!interactive && snapshot?.state === "running")) &&
        initialized && confirmation.status !== "read_failed" && snapshot?.state !== "closed") requestRead(false, "current", "visibility");
    else publish();
  };
  document.addEventListener?.("visibilitychange", onVisibility);
  app.onteardown = async () => {
    if (lifetime.signal.aborted) return {};
    lifetime.abort();
    commandFlight = undefined;
    // A read that never started ends with the frame.
    const pending = pendingRead; pendingRead = undefined; pending?.settle(Promise.resolve(undefined));
    document.removeEventListener?.("visibilitychange", onVisibility);
    const dispose = displayedView?.dispose; displayedView = undefined; release(dispose);
    publish();
    return {};
  };
  void app.connect().then(() => {
    if (lifetime.signal.aborted) return;
    connected = true; document.documentElement.dataset.theme = app.getHostContext()?.theme ?? "light";
    void initialize();
  }).catch(() => { if (!lifetime.signal.aborted) { openingError = "Could not connect this card to the app."; publish(); } });
}

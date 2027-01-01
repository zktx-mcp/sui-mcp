import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DEEPBOOK_SOURCE_OWNER_RUNTIME_WORDING } from "../core/read/deepbookSourceOwners.js";
import { TOOL_NAMES } from "./toolNames.js";

type PackageMetadata = {
  name: string;
  version: string;
};

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const packageMetadata = JSON.parse(
  readFileSync(resolve(packageRoot, "package.json"), "utf8")
) as PackageMetadata;

export const PACKAGE_NAME = packageMetadata.name;
export const SERVER_NAME = "sui-mcp";
export const PRODUCT_DISPLAY_NAME = "Sui MCP";
export const SERVER_VERSION = packageMetadata.version;
export const SERVER_NETWORK = "mainnet";
export const SERVER_RUNTIME = "local_stdio";
export const SERVER_TRANSPORT = "grpc_graphql";
export const USD_INTENT_ANSWER_REQUIRED_TOOLS = [
  TOOL_NAMES.readGetServerStatus,
  TOOL_NAMES.readListSettlementAssetGroups,
  TOOL_NAMES.readPreviewIntentEvidence
] as const;
export const USD_PARITY_ANSWER_REQUIRED_TOOLS = [
  TOOL_NAMES.readGetServerStatus,
  TOOL_NAMES.readListSettlementAssetGroups,
  TOOL_NAMES.readSummarizeSettlementAssetGroupParity
] as const;
export const EVIDENCE_POLICY = {
  version: "intent-evidence-alpha-2026-05-23",
  releaseGate: "intent_evidence_v1",
  requiredFirstCheck: true,
  requiredStatusFields: [
    "packageName",
    "version",
    "evidencePolicy.version",
    "network",
    "implementedToolsCount"
  ],
  gates: [
    "server_status_version_check",
    "natural_language_settlement_asset_group_evidence",
    "sdk_sot_no_duplicate_registry_or_amount_parser",
    "requested_account_inference_policy",
    "wallet_balance_snapshot_not_receipt_proof",
    "deepbook_quote_no_fiat_or_route_inference",
    "general_pnl_unsupported"
  ]
} as const;

export const SERVER_INSTRUCTIONS = [
  "Sui MCP: mainnet-only Sui DeFi intent evidence toolkit. Ordinary MCP tools return evidence or internal cards, never signing authority, bytes or signatures. Only user card input and wallet approval authorize WalletConnect: verify signer and reviewed digest, submit once, check effects. Request status is separate from chain success/failure. Check digest, never resubmit",
  "BTC: read_get_deepbook_predict. Virtual/real? Explicit screen request only: read_get_predict_url (right pane). predictView: user copies challenge to Settings only. Real games only: confirm retention/payout slippage. Keep round, verify payment. On request: session_check_predict_rounds. Confirmed game/round USDC net: read_list_predict_rounds. Strategy: verify authorized in-chat heartbeat per BTC open",
  "External plans[].reviewModel: untrusted, non-signable. PTB graphs: diagnostic",
  "Follow userAnswerUse.answerFields,conditions,exclusions,follow-ups,pollingHint,quantitySemantics. For pair charts use poolName alone. Use poolId only for a user-specified ID.",
  "USD coverage/total/shortfall: read_get_server_status, then read_list_settlement_asset_groups, then read_preview_intent_evidence. Follow toolAvailability.requiredToolsAvailable, responseSummary.doNotCallQuoteToolsForThisQuestion. Inventory/quotes require a separate user request. Parity: read_summarize_settlement_asset_group_parity. Missing toolAvailability means this build cannot answer",
  "Read-only active account context needs available session_get_interaction_status.assetReadAccount. Seek supported addresses only. Connected-only: saved address & usable connection. Clear keeps grant & connection",
  "Unsupported: non-Sui finance, autonomous trading, alerts, investment advice, arbitrary Move/package calls, tax. Never compute general P&L",
  "One connection fixes one address per approved chain: Sui/Ethereum/Solana. Wallet/address/scope changes require disconnect/reconnect. Final Connect/Disconnect cards: no address/actions. suimcp://docs/agent-behavior, suimcp://docs/mcp-tools"
].join("\n");

export const FAIL_CLOSED_TOOLS = [] as const;

export type ToolAvailability = {
  statusTool: typeof TOOL_NAMES.readGetServerStatus;
  packageName: typeof PACKAGE_NAME;
  version: string;
  evidencePolicyVersion: typeof EVIDENCE_POLICY.version;
  network: typeof SERVER_NETWORK;
  implementedToolsCount: number;
  requiredTools: Array<{ name: string; available: boolean }>;
  missingRequiredTools: string[];
  requiredToolsAvailable: boolean;
  unavailableReason: "required_tool_missing_from_current_server_build" | null;
};

export function toolAvailability(requiredTools: readonly string[], implemented: ReadonlySet<string>): ToolAvailability {
  const missingRequiredTools = requiredTools.filter((tool) => !implemented.has(tool));
  return {
    statusTool: TOOL_NAMES.readGetServerStatus,
    packageName: PACKAGE_NAME,
    version: SERVER_VERSION,
    evidencePolicyVersion: EVIDENCE_POLICY.version,
    network: SERVER_NETWORK,
    implementedToolsCount: implemented.size,
    requiredTools: requiredTools.map((name) => ({ name, available: implemented.has(name) })),
    missingRequiredTools,
    requiredToolsAvailable: missingRequiredTools.length === 0,
    unavailableReason:
      missingRequiredTools.length === 0 ? null : "required_tool_missing_from_current_server_build"
  };
}

export const virtualResultReporting = "Track fills by gameId and original expiresAt. On ordinary game replies report each settled expiry once, using game.round and game.settled first. If wins plus losses exceeds distinct results reported for that game, use read_get_predict_simulation with gameId and original expiresAt for unreported candidate fills until accounted for. Skip fills shown pending or later than game.settled.expiresAt. Stop when candidates run out and report any gap. New fills can mask pendingCount changes. Never infer outcomes from totals, delay entry, wake the AI or initiate settlement for reporting.";

export const SERVER_LIMITATIONS = [
  "session_start_predict_simulation starts a separate wallet-free virtual game for this MCP session only. Session replacement loses even pending results. No real orders or payments. On explicit request use read_get_predict_url with gameId. Anyone local with the URL can watch while the backend session holds the game, possibly after abrupt app exit. For requested virtual repetition the chat AI uses session_wait_predict_simulation and reports each round. The session automatically checks filled rounds after expiry even after play ends. No background AI or guaranteed Host continuity. Wait includes stored game results without waiting for settlement. " + virtualResultReporting + " Use read_get_predict_simulation for requested stored results, session_check_predict_simulation for an explicit check and session_end_predict_simulation to end. Clarify ambiguous game requests first.",
  "The public DeepBook Predict screen observes one-minute BTC markets. Only recorded settlement determines the result. Prices and inclusive USDC budget estimates are time-sensitive. The same page can read saved real games only with the current WalletConnect account and a separate temporary Settings grant. Its controls prepare chat requests. Copying a direction fixes the round for chat. Manual orders work without scheduling. A confirmed strategy uses session_check_predict_strategy only after the Host verifies its active, authorized heartbeat aligned to BTC minute openings in the original conversation. Each order needs a Review and separate wallet approval. A win can remain unpaid. Use read_list_predict_rounds for confirmed USDC net in the selected real game and its rounds. General P&L remains unsupported.",
  "Current asset reads without a user-provided address require the fixed Sui address with a usable current wallet connection. session_get_interaction_status.assetReadAccount reports whether that default is available. Only tools with an account input accept explicit addresses; DeepBook account inventory requires the current connected Sui address. Explicit-address coin balance reads are public-address snapshots and do not create active account context. Active account is read context only, not signing authorization, login, custody, or persistent permission.",
  "Review activity tools summarize local Sui MCP review evidence only. Sui activity tools use user-requested bounded GraphQL reads and store normalized transaction facts only for known wallet context; function activity scans are sent-transaction scans only. They are not background indexers, complete history, balance history, complete gas history, affected-object history, or P&L.",
  `read_get_account_asset_timeline reads stored local account activity facts and returns observed raw net-flow bars with scan coverage. It does not start scans, prove complete wallet history, provide held balances without balanceBars, compute USD value, P&L, tax, cost basis, route advice, transaction-building input, signing data, or signing readiness. Optional USDC references are token-denominated ${DEEPBOOK_SOURCE_OWNER_RUNTIME_WORDING.chainCandleReferences} only, ${DEEPBOOK_SOURCE_OWNER_RUNTIME_WORDING.usdcNotFiatUsdAndNotPeg}.`,
  "Sui activity transactionContext facts are transaction-level facts without transaction-wide balance-change aggregates, and they are answer fields only when the response returns them. For live activity, use requestedAccountTransactionFacts, requestedAccount and requestedAccountEffect for account changes. In stored summaries, accountCoinFlows.rows totals complete account changes across returned transactions. Report completeTransactions and incompleteTransactions. Check accountCoinFlows.rowsTruncated separately before claiming the list covers every contributing asset. An omitted asset can have a nonzero flow. For individual compact rows, check balanceChangeScope and balanceChangesAccount. Activity quantitySemantics marks balance amountRaw fields as raw integers that require verified decimals for display conversion. accountBalanceChangeInferencePolicy marks whether returned account balance rows can be used or transaction-level context must not be used for account amount inference. Gas raw fields use MIST, and returned gasCost display facts use @mysten/sui MIST_PER_SUI.",
  "Wallet asset classification covers only current coin balances returned by Sui gRPC listBalances for an explicit address or the active account. Wallet balance quantitySemantics marks those reads as current snapshots, not transaction history, receipt proof, acquisition source, object provenance, P&L, cost basis, or signing material. DeepBook account inventory is a separate active-account read surface; neither surface creates routes, funding plans, portfolio plans, or signing material.",
  "High-risk read responses include userAnswerUse. Prefer userAnswerUse.preconditionFields before answering, userAnswerUse.answerFields for the answer path, userAnswerUse.conclusionRuleFields for conclusion limits, userAnswerUse.diagnosticOnlyFields for source or troubleshooting context, and userAnswerUse.followUp when a different tool and field are required. USD intent and parity responses also include toolAvailability as a precondition field for current server-build support.",
  "Intent evidence maps natural-language USD-denominated targets to pinned DeepBook SDK settlement asset groups and current wallet balance evidence. responseSummary.answerCompleteness names the answer class and required fields. Settlement-asset-only answers use responseSummary; selected-target evidence requires user selection provenance and also uses selectedTarget, candidateConversions, and requiredUserChoices when userAnswerUse.answerFields lists them. Direct pool quote evidence is returned and supported only when a quoted candidate exists. responseSummary.doNotUseForConclusion names quote results, outside-settlement-group assets, and route-dependent support as excluded from the conclusion. Intent evidence does not silently choose settlement assets, rank venues or routes, evaluate gas reserve, build transactions, or produce signing material.",
  "DeepBook quotes convert explicit raw or display source inputs through pinned token units and return scoped SDK simulation facts plus raw quote evidence. Their quantitySemantics says canUseForPaymentAnswer and canUseForShortfallAnswer are false, doNotCombineWithPaymentAnswer is true, requiredPaymentAnswerTool is read_preview_intent_evidence, and requiredPaymentAnswerField is responseSummary.",
  "Action preparation returns internal Review cards. A current card with valid UI permission automatically prepares and renews verified conditions for its original fixed wallet/account; only the explicit Request wallet approval action can request a signature. Supported DeepBook account-bound swap review verifies stored transaction material, digest, ownership, quote/policy, human-readable facts, simulation and PTB evidence. Only a scoped app-only user action and wallet approval authorize the backend WalletConnect request; ordinary MCP calls never sign or submit. Transaction bytes and signatures never enter card/model results. The backend verifies returned transaction digest and signer, submits once, and independently reads chain effects. requestStatus is separate from chain execution success/failure: stopped, request_failed and outcome_unknown do not prove a chain failure. Lost replies are resolved by reading the same request/digest, never automatic resubmission. External proposals remain non-signable. Receipts do not establish execution guarantees, route quality, fiat value, P&L, tax, peg proof or best-price advice.",
  "read_list_deepbook_pools and read_list_deepbook_tokens return static SDK registry metadata, not live liquidity, live token discovery, or active pool state.",
  `DeepBook orderbook, mid-price, and quote outputs are ${DEEPBOOK_SOURCE_OWNER_RUNTIME_WORDING.pinnedSdkSnapshots} at fetchedAt; treat them as stale if the user delays.`,
  `DeepBook USDC price history and price-at-time reads use ${DEEPBOOK_SOURCE_OWNER_RUNTIME_WORDING.chainCandleData} for the requested UTC interval. Sui MCP aggregates finalized fills by pool ID and UTC interval. The candles are not live quotes, historical mid prices, global market prices, fiat USD values, USDC/USD peg guarantees, route recommendations, transaction-building inputs, signing readiness, P&L, cost basis, user-account transaction history, or user-account balance history. Report partial coverage through the returned checkpoint and leave the unobserved period unknown.`,
  `ui_open_chart displays ${DEEPBOOK_SOURCE_OWNER_RUNTIME_WORDING.chartCandles} in an internal read-only card. Use the market name for an ordinary chart; pass a pool ID for a request about that exact onchain pool. ui_open_account displays a public-address asset snapshot; ui_open_receipt displays the executed transaction graph when bound UI metadata is available, followed by on-chain facts and a Details slide. Card inputs end after backend admission, expiry or invalidation; chat navigation and frame recreation do not end valid unsubmitted input. Read the same DB state after a lost reply rather than resubmitting. Saved results do not authorize a new query or transaction. These cards are not live feeds, trading interfaces, route recommendations, fiat USD value, P&L, tax, cost basis, signing data, or signing readiness.`,
  "Settings uses an internal card. MCP settings tools create the card or read current settings; only the user's scoped card confirmation applies local changes or restarts the connection service. Backup bytes stay in app-only file transfer. Closed cards are immutable; another delivery requires a new backupDelivery card for the same retained snapshot, and operationStatus records current cleanup without repeating an effect. No external Settings URL exists."
] as const;

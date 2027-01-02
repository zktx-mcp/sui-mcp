# Sui MCP

Ask your AI app about Sui mainnet balances, DeepBook prices or a transaction result. **No wallet is needed for public reads.** Sui MCP runs on your computer and contacts network services.

## Install from npm

Use [Node.js 24 with npm](https://nodejs.org/en/download) and an app that can run a local Model Context Protocol (MCP) server.

**Already using Sui MCP?** Keep your data and backups. Upgrading from Sui MCP 0.10.x on npm requires a new folder. [Follow the update steps before installing](docs/MCP_SETUP.md#updating-an-existing-sui-mcp-installation).

1. Run `npm view @zktx.io/sui-mcp@0.11.1 version` in a terminal. If it returns `0.11.1`, install the scoped package below. Otherwise [check availability](docs/MCP_SETUP.md#npm-command-returns-404) before proceeding. The unscoped package belongs to another project.

   ```sh
   npm install -g @zktx.io/sui-mcp@0.11.1
   ```

2. Add a local **stdio** server in your app. Set both name and command to `sui-mcp`. Leave arguments and environment empty for a new installation. [Codex](docs/MCP_SETUP.md#codex) · [Claude Desktop](docs/MCP_SETUP.md#claude-desktop) · [Claude Code](docs/MCP_SETUP.md#claude-code) · [Cursor](docs/MCP_SETUP.md#cursor) · [Antigravity](docs/MCP_SETUP.md#antigravity-app)

3. Reload the app and try this question in a new chat.

   > Show the Sui MCP package, server name, version and network. Is the DeepBook Predict market tool registered? Which USDC trading pairs are in the DeepBook pool list?

Expect `@zktx.io/sui-mcp`, `sui-mcp`, `0.11.1` and `mainnet` from `read_get_server_status`, with `read_get_deepbook_predict` in `implementedTools`. The pairs come from the built-in list via `read_list_deepbook_pools`. Live prices require a separate read. [Troubleshooting](docs/MCP_SETUP.md#troubleshooting)

## Try it

- Ask which coins a public Sui address holds or whether its supported stablecoins could cover a payment. No payment is sent.
- Ask for the DeepBook SUI/USDC mid price. For a chart, use an app with MCP Apps support. These apps can also show balances in an Account card and receipt facts by transaction ID (digest) in an internal Receipt card.
- Ask about the current one-minute BTC/USD market on [DeepBook Predict](docs/MCP_SETUP.md#deepbook-predict). You can play with virtual USDC without a wallet. Virtual games last only for the MCP session and never place real orders.
- To reuse your own simulation strategies, open a folder in Codex or Claude Code and ask the agent to [set up a Predict workspace](docs/MCP_SETUP.md#predict-simulation-workspace). Both apps can use the same files. No strategy is included.
- To review a swap, [connect a wallet](docs/MCP_SETUP.md#3-optionally-connect-your-wallet-for-asset-reads) and ask to review 10 SUI for USDC with 0.5% maximum slippage. Check the account, spend, minimum output, fees and gas. You can stop here.

**Transactions use real funds.** Only choose **Request wallet approval** if you intend to proceed. Approve each exact transaction in your wallet. The backend verifies the transaction and signer before submitting once. The assistant and card never receive executable transaction bytes or signatures. If a submission reply is lost, Sui MCP checks the same transaction on Sui mainnet. Check the independently verified chain result before acting. Never resend to resolve uncertainty.

**DeepBook Predict simulation** · The chart and game results below use synthetic data.

![One-minute BTC/USD chart showing a virtual USDC position, the reference price and time remaining until cutoff](https://raw.githubusercontent.com/zktx-mcp/sui-mcp/main/docs/images/predict-simulation.png)

## Limits and privacy

- Sui MCP never holds your wallet’s private keys, takes custody or trades autonomously. External proposals are for inspection only. Review cannot guarantee safety or execution.
- A quote is an estimate. You choose the tokens. Sui MCP does not rank venues, choose routes or recommend a best price. Never combine separate quotes to calculate payment coverage or a shortfall.
- USDC and USDT can diverge from fiat USD. Bank cash-out, general profit and loss, taxes and cost basis are unsupported.
- Local records can include addresses, reviews and [limited activity scans](docs/TRANSACTION_ACTIVITY_LOG.md). Keep recovery phrases, private keys and pairing codes out of chat.

## Guides

[Setup and troubleshooting](docs/MCP_SETUP.md) · [Tool reference](docs/MCP_TOOLS.md) · [AI answer guide](docs/AGENT_BEHAVIOR.md) · [Wallet connections](docs/WALLET_CONNECTION.md)

[Agent setup](docs/MCP_SETUP.md#ask-an-agent-to-set-it-up) · [Using multiple apps](docs/MCP_SETUP.md#using-multiple-apps) · [Settings and backups](docs/MCP_SETUP.md#local-settings) · [Real Predict orders](docs/MCP_SETUP.md#direct-predict-orders)

<details>
<summary>Document map, tool details and contributor references</summary>

Runtime-facing MCP resources currently include these files from the running installation. [Check the registered tools](docs/MCP_SETUP.md#1-confirm-the-running-server) before using the linked guides.

- `README.md`: Public entry document: product purpose, current release boundary, setup path, and documentation map.
- `docs/MCP_SETUP.md`: Setup guide: installation, MCP client connection, first-use flow, settings, and troubleshooting.
- `docs/MCP_TOOLS.md`: API reference: tool contracts, response fields, statuses, follow-up fields, and output boundaries.
- `docs/AGENT_BEHAVIOR.md`: Answer playbook: user-question flows, tool selection, and response wording boundaries.
- `docs/WORKSPACE.md`: Install or update the shared Predict simulation workspace and manage personal strategy skills.
- `docs/WALLET_CONNECTION.md`: Wallet connection reference: active read context, private SDK ownership and user-approved transaction requests.
- `protocols/deepbook-v3.md`: Protocol reference only; use MCP tool responses and read_list_supported_protocols for current support.
- `protocols/deepbook-margin.md`: Protocol reference only; no margin MCP read tools or signable actions are exposed in this release.

For supported operations, check `read_get_server_status` and `read_list_supported_protocols`. [DeepBook](protocols/deepbook-v3.md) and [margin](protocols/deepbook-margin.md) notes describe the protocols. The tool `read_get_deepbook_mid_price` reports a snapshot for one pool.

For USD-denominated coverage, balance totals and shortfalls, check `read_get_server_status` first. Use `read_preview_intent_evidence.responseSummary` and the fields listed in `userAnswerUse.answerFields`. [How to interpret the response](docs/AGENT_BEHAVIOR.md#current-release-evidence)

The account-bound DeepBook swap review uses [protocol-agnostic adapter contracts](docs/SIGNABLE_ADAPTER_CONTRACT.md) to bind the displayed amounts and simulation to the same transaction. [Transaction diagrams](docs/SIGNABLE_ADAPTER_CONTRACT.md#ptb-renderer-status) let you switch between labels and raw addresses. A label does not establish trust.

The package includes [SQLite storage details](docs/LOCAL_DB_ARCHITECTURE.md), [SDK references](docs/SDK_API.md) and a [guide to manual maintainer and developer utilities](docs/UTILITY_INDEX.md). Utility entries are not MCP tools unless they explicitly name an MCP tool. Scripts run from a source checkout are not packaged product commands.

These contributor references live in the source repository. AI client answer behavior must be mirrored in runtime-facing instructions, resources, prompts, schemas, or returned evidence fields.

- [AGENTS.md](https://github.com/zktx-mcp/sui-mcp/blob/main/AGENTS.md) covers the development contract. [PRODUCT.md](https://github.com/zktx-mcp/sui-mcp/blob/main/PRODUCT.md) defines product requirements.
- [Frontend policy](https://github.com/zktx-mcp/sui-mcp/blob/main/docs/FRONTEND_POLICY.md) covers card design. The [intent](https://github.com/zktx-mcp/sui-mcp/blob/main/docs/golden-scenarios/INTENT_EVIDENCE_MATRIX.md) and [behavior](https://github.com/zktx-mcp/sui-mcp/blob/main/docs/golden-scenarios/BEHAVIOR_MATRIX.md) scenarios cover answer checks.

</details>

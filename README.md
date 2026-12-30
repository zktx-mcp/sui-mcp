# Sui MCP

Ask your AI app what a Sui address holds, how a token price has changed, or what happened in a transaction. Sui MCP runs on your computer and reads the Sui blockchain. **You can start without connecting a wallet.**

If you want to swap tokens on DeepBook, an exchange on Sui, you can check the amounts and fees before deciding. **You approve each swap in your own wallet.** Sui MCP never holds your wallet’s private keys, takes custody of your funds or trades on its own.

## What can I ask?

Replace the bracketed text with a public address or transaction ID.

| Ask in chat | What you can check |
| --- | --- |
| “Which coins does [Sui address] hold?” | Current coin balances for that address. |
| “Could the stablecoins at [Sui address] cover a $100 payment?” | Which supported tokens count toward the target and any shortfall. No payment is sent. |
| “Show me the SUI/USDC chart on DeepBook for the last week.” | Price and volume over time, in apps with card support. |
| “Check DeepBook Predict.” | A wallet-free snapshot of the one-minute BTC market. Ask to [open Predict](docs/MCP_SETUP.md#deepbook-predict) for an updating view in supported apps. |
| “Did [transaction ID] succeed? What did it cost?” | The outcome, balance changes and network fee reported by Sui. |
| “How much USDC might I get for 10 SUI on DeepBook?” | An estimate for that amount. A quote does not start a trade. |

Some AI apps show **interactive cards** in chat. The Account card shows balances. The internal Receipt card looks up receipt facts by transaction ID (called a digest). You can also ask about balances and transactions in plain text.

## Install

Use an AI app that can run a local **Model Context Protocol (MCP)** server. MCP lets the app call tools on your computer. For a new installation, get [Node.js 24 LTS with npm](https://nodejs.org/en/download).

**1. Check availability.** This guide covers **0.10.2**. Run this in Terminal or PowerShell.

```sh
npm view @zktx.io/sui-mcp@0.10.2 version
```

Continue only if it prints `0.10.2`. If npm returns 404, [check the available release](docs/MCP_SETUP.md#published-package-setup) and use its guide, for example [0.10.1](https://github.com/zktx-mcp/sui-mcp/blob/v0.10.1/docs/MCP_SETUP.md).

> **Already installed?** Follow the [update steps](docs/MCP_SETUP.md#updating-an-existing-sui-mcp-installation) first. Resolve pending wallet requests and check unconfirmed transactions by their original digest. Stop Sui MCP in every app and wait for the shared server to exit.
>
> - **0.10.0 or 0.10.1** — Keep your folder and backups. They use the same `sui-mcp.local-data.3` format as 0.10.2.
> - **0.9.5 or earlier** — 0.10.2 cannot open that database or import its backups. [Preserve the old folder before starting with an empty one](docs/MCP_SETUP.md#database-format-mismatch). An update never requires deleting your records.

The source build supports [recurring strategy proposals](docs/MCP_SETUP.md#recurring-predict-proposals) in a compatible chat and [direct BTC orders](docs/MCP_SETUP.md#direct-predict-orders) with one wallet approval per order. Review the total USDC limit, conditional payout floor and separate SUI gas. Ask for the order result again to check later payment. On the same Predict screen, choose **Show my games** and confirm read access in Settings to see saved rounds and remaining loss allowance.

This build uses `sui-mcp.local-data.7`. Preserve any `.4`, `.5` or `.6` folder and backups with their matching build. Keep any published 0.10.2 profile and its backups for that release. Set `SUI_MCP_DATA_DIR` to a new empty directory for the source build and reconnect your wallet there.

**2. Install the [official npm package](https://www.npmjs.com/package/@zktx.io/sui-mcp).** Include `@zktx.io/`. The unscoped npm package `sui-mcp` belongs to another project.

```sh
npm install -g @zktx.io/sui-mcp@0.10.2
```

**3. Connect your app.** Add a local MCP server named `sui-mcp` in your app’s settings (choose `stdio` if asked). Set the command to `sui-mcp` and leave arguments and environment variables empty for the default setup. Your app starts the server.

[Codex](docs/MCP_SETUP.md#codex) · [Claude Desktop](docs/MCP_SETUP.md#claude-desktop) · [Claude Code](docs/MCP_SETUP.md#claude-code) · [Cursor](docs/MCP_SETUP.md#cursor) · [Antigravity](docs/MCP_SETUP.md#antigravity-app) · [Ask an agent to set it up](docs/MCP_SETUP.md#ask-an-agent-to-set-it-up)

**4. Check the connection.** Start a new chat and ask this question.

> What Sui MCP package, server name, version and network are you using? Then list the DeepBook trading pairs.

The app should call `read_get_server_status` and report `@zktx.io/sui-mcp`, `sui-mcp`, `0.10.2` and `mainnet`. The trading pairs come from a built-in list. To check card support separately, try the chart question above and look for the chart in your app.

If tools are missing, [check the registration and startup log](docs/MCP_SETUP.md#server-does-not-appear-in-the-client). If your assistant cannot see the log, share only the error line after removing private details. An empty tool list alone cannot diagnose a [database mismatch](docs/MCP_SETUP.md#database-format-mismatch).

## How a swap works

1. In an app with **MCP Apps** card support, ask to [connect your wallet](docs/MCP_SETUP.md#3-optionally-connect-your-wallet-for-asset-reads) through WalletConnect. Connecting alone gives no permission to trade.
2. Ask “Review a swap of 10 SUI for USDC on DeepBook with 0.5% maximum slippage.” This example limits how far the USDC amount can fall below the quote. Check the account, expected spend, estimated output, minimum output and fees. You can stop here.
3. To proceed, choose **Request wallet approval** on the Review card, then check and approve the exact transaction in your wallet. Sui MCP checks that the signed transaction and signer match your review before submitting it once. The assistant and card never receive executable transaction bytes or signatures.
4. Check the receipt for the independently verified chain result. If the submission reply is lost, Sui MCP checks the same transaction on Sui mainnet. An unknown outcome does not mean failure. Do not resend the swap to find out.

[Wallet help and approvals](docs/WALLET_CONNECTION.md#transaction-approval) · [Using several apps](docs/MCP_SETUP.md#using-multiple-apps) · [Settings and backups](docs/MCP_SETUP.md#local-settings)

## Limits and privacy

- Financial actions are limited to Sui mainnet, where swaps use real funds. External payment and action proposals are for inspection only. A review cannot guarantee safety or execution.
- You choose the tokens. Sui MCP does not rank venues, choose routes or recommend a best price. A quote cannot guarantee a minimum amount or execution. Never combine separate quotes to calculate payment coverage or a shortfall.
- USDC and USDT are tokens. Their prices can move away from one US dollar. Sui MCP can report confirmed USDC net results for a selected Predict game and its rounds. Bank cash-out, general profit and loss, taxes and cost basis remain unsupported.
- Public reads contact network services. Local records can include addresses, reviews and [requested activity scans](docs/TRANSACTION_ACTIVITY_LOG.md). These scans cover a limited range. Never paste a private key, recovery phrase or wallet pairing code into chat.

## Guides

[Setup and troubleshooting](docs/MCP_SETUP.md) · [Tool reference](docs/MCP_TOOLS.md) · [AI answer guide](docs/AGENT_BEHAVIOR.md) · [Wallet connections](docs/WALLET_CONNECTION.md)

<details>
<summary>Document map, tool details and contributor references</summary>

Runtime-facing MCP resources currently include these documents, which connected AI apps can read.

- `README.md`: Public entry document: product purpose, current release boundary, setup path, and documentation map.
- `docs/MCP_SETUP.md`: Setup guide: installation, MCP client connection, first-use flow, settings, and troubleshooting.
- `docs/MCP_TOOLS.md`: API reference: tool contracts, response fields, statuses, follow-up fields, and output boundaries.
- `docs/AGENT_BEHAVIOR.md`: Answer playbook: user-question flows, tool selection, and response wording boundaries.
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

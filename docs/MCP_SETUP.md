# MCP Setup

This is the setup guide for Sui MCP clients. It owns installation, MCP client connection, first-use flow, local settings, and troubleshooting.

It does not define tool field contracts or response wording. Use `docs/MCP_TOOLS.md` for the MCP API reference and `docs/AGENT_BEHAVIOR.md` for the answer playbook.

## Choose your installation

| Installation | Launch command | Data and capabilities |
| --- | --- | --- |
| [Published npm package](#published-package-setup) | `sui-mcp` | `sui-mcp.local-data.3`. Public reads, activity, cards and wallet-approved DeepBook swaps. No Predict tools. |
| [Source checkout with Predict](#developer-checkout-setup) | `node` with the absolute path to the built script | `sui-mcp.local-data.7`. Adds one-minute BTC markets, games, funding and individually approved orders. |

Both report `@zktx.io/sui-mcp` version `0.10.2`. [Check the running tools](#1-confirm-the-running-server) in each app. Apps that read MCP resources receive the documents from the installation they run.

**Already installed?** [Follow the update steps first](#updating-an-existing-sui-mcp-installation). Resolve outstanding requests, stop the shared server and keep each format's data and backups separate. Switching formats requires an empty folder on first use.

- [Install with npm](#published-package-setup)
- Choose your app: [Codex](#codex), [Claude Desktop](#claude-desktop), [Claude Code](#claude-code), [Cursor](#cursor), or [Antigravity App](#antigravity-app)
- [Try it without a wallet](#first-use-flow)
- [Use several apps together](#using-multiple-apps)
- [Troubleshooting](#troubleshooting)

## Requirements

- For a new installation, choose [Node.js 24 LTS with npm](https://nodejs.org/en/download). An existing Node 22 LTS installation also satisfies the package's runtime requirements.
- Install the AI app you want to use. It must support running a local MCP server. MCP (Model Context Protocol) lets the app call Sui MCP's tools.
- Allow network access to npm for installation and Sui mainnet services for reads. Default Sui endpoints are built in; no API key or endpoint configuration is needed for the default path.

Open Terminal on macOS/Linux, or PowerShell on Windows, and check:

```sh
node --version
npm --version
```

Look for `v24.x` or `v22.x` and an npm version number. If either command is missing, install Node.js and reopen the terminal. Run the global npm install from any folder. Build a checkout from its project root.

Interactive cards require the app's MCP Apps support. A local stdio connection alone does not establish card support. Clients without it can use ordinary read tools, including public-address reads, but cannot run Connect, Disconnect, Review or Settings workflows. The wallet-free text example below works without cards.

## Published Package Setup

For public reads and swaps, install once with npm and register the command in each app. For Predict, go directly to [Developer Checkout Setup](#developer-checkout-setup).

### Install once with npm

Check that the version described by this guide is available:

```sh
npm view @zktx.io/sui-mcp@0.10.2 version
```

Continue below only when the result is `0.10.2`. On a 404, run `npm view @zktx.io/sui-mcp@latest version` and use the guide for the version it returns, such as [0.10.1](https://github.com/zktx-mcp/sui-mcp/blob/v0.10.1/docs/MCP_SETUP.md), [0.10.0](https://github.com/zktx-mcp/sui-mcp/blob/v0.10.0/docs/MCP_SETUP.md) or [0.9.5](https://github.com/zktx-mcp/sui-mcp/blob/v0.9.5/docs/MCP_SETUP.md). To check why 0.10.2 is unavailable, see [version availability](#npm-command-returns-404). The optional [developer checkout](#developer-checkout-setup) runs a source build.

Install the published package:

```sh
npm install -g @zktx.io/sui-mcp@0.10.2
```

Install once in the Node/npm environment your apps use, then register each app separately. `-g` makes the executable available across projects; it does not automatically configure every app or grant access to other operating-system users. The installed version stays in place until you explicitly update it.

Use the full scoped name `@zktx.io/sui-mcp`: the unscoped npm package `sui-mcp` is a different project that can expose the same executable name. The package supplies a command named `sui-mcp`; use that command in the app configurations below. No runtime arguments, environment variables, repository path, database installation or WalletConnect project ID are needed for default setup.

If installation reports a permission error, see [Global installation permission error](#global-installation-permission-error). If the app cannot find the installed command, see [Command not found](#command-not-found).

### Ask an agent to set it up

Tell the agent which app you use and which published version you want. For example:

> Set up the published Sui MCP package for **[my app]**. Check the available version of `@zktx.io/sui-mcp` on npm and use the matching setup guide. Preserve my other MCP servers. If my data format is incompatible, explain the options and preserve my data unless I explicitly choose deletion. If Sui MCP is already registered, inspect that registration and follow the update instructions before replacing anything. If the tool is missing, check the local app’s Sui MCP startup log or ask me for its error line. After the app reloads, call `read_get_server_status` in that same app and report the returned package, version and network. If you cannot make the call, tell me how to run it and leave the running version unconfirmed.

## Codex

The app examples use the global npm command. Menu labels vary by version. Card display and file transfer depend on the current connection. For the source checkout, use the [checkout command, arguments and data folder](#developer-checkout-setup) in the same registration.

Codex Desktop, CLI and IDE integrations on the same Codex host share MCP configuration. You can configure the desktop app without installing the CLI separately.

In Codex Desktop, open **Settings → MCP servers** and add a local stdio server named `sui-mcp`. Set **Command** to `sui-mcp` and leave arguments and environment variables empty on a fresh install. Enable the entry and use the [first-use status check](#1-confirm-the-running-server) in a new chat. If you already have that entry, edit it in place. To configure it in a file instead, use the steps below.

1. Open `~/.codex/config.toml` in a plain-text editor; create the folder/file if it does not exist. On macOS, Finder → Go → Go to Folder accepts `~/.codex`. On Windows, the default file is `%USERPROFILE%\.codex\config.toml`.
2. Add the following table. If it already exists, update it instead of adding another one. Keep unrelated configuration in the file.

```toml
[mcp_servers.sui-mcp]
command = "sui-mcp"
```

3. If the server was previously disabled, enable its entry in MCP settings. Save the configuration and fully restart Codex once to load it; an additional Refresh is not needed after that restart. Do this between tasks because restarting or refreshing can interrupt an active session.
4. In a new chat, use the [first question](#first-use-flow) below to confirm the running package and version. Seeing a configuration entry alone does not confirm that the server started.

If you already use Codex CLI, this command is an alternative to editing TOML, not an additional step:

```sh
codex mcp add sui-mcp -- sui-mcp
```

Run `codex mcp list` or use `/mcp` inside the terminal UI to inspect configured servers. No custom timeout values are required for the normal global-install configuration. See the [official Codex MCP guide](https://developers.openai.com/codex/mcp) for configuration options.

## Claude Desktop

1. Open the desktop app's Settings → Developer → Edit Config. This is the desktop app configuration, not the web account settings.
2. Add `sui-mcp` under `mcpServers` in `claude_desktop_config.json`. For an otherwise empty configuration, use:

```json
{
  "mcpServers": {
    "sui-mcp": {
      "command": "sui-mcp"
    }
  }
}
```

If `mcpServers` already contains other entries, add only the `sui-mcp` member and a comma between members. Keep other servers and settings; do not replace the entire file. JSON does not allow comments or trailing commas.

The configuration file is normally at:

- macOS: `~/Library/Application Support/Claude/claude_desktop_config.json`
- Windows: `%APPDATA%\Claude\claude_desktop_config.json`

3. Save the file, fully quit Claude Desktop and reopen it.
4. Start a new chat and use the [first question](#first-use-flow) below. The app may ask you to allow tool use. A successful server-status response confirms the connection.

If the server does not appear, the MCP logs are normally at `~/Library/Logs/Claude` on macOS or `%APPDATA%\Claude\logs` on Windows. General connection logs use `mcp.log`; the server's stderr is in `mcp-server-sui-mcp.log`. The [official local-server walkthrough](https://modelcontextprotocol.io/docs/develop/connect-local-servers) illustrates the Developer configuration screen.

## Claude Code

With Claude Code installed, run this in a terminal:

```sh
claude mcp add --transport stdio --scope user sui-mcp -- sui-mcp
```

The user scope makes this registration available across your projects. Use `--scope local` for only the current project, or `--scope project` to share a `.mcp.json` registration with a project. Choose one scope. The `--` separates the registration options and name from the server command.

Start a new Claude Code session. Use `/mcp` to inspect the connection, then ask the [first question](#first-use-flow). You can also inspect the registration with:

```sh
claude mcp get sui-mcp
```

After a configuration change, restart the session so it starts the new command. See the [official Claude Code MCP guide](https://code.claude.com/docs/en/mcp) for scope and connection details.

## Cursor

1. Open or create `~/.cursor/mcp.json` for a user-wide registration. On Windows, this is normally `%USERPROFILE%\.cursor\mcp.json`. For only one project, use that project's `.cursor/mcp.json` instead; you do not need both.
2. Add this configuration, preserving any other members already in `mcpServers`:

```json
{
  "mcpServers": {
    "sui-mcp": {
      "type": "stdio",
      "command": "sui-mcp"
    }
  }
}
```

3. Save and restart Cursor. Open its MCP management view (Customize → MCP in current versions), check that `sui-mcp` is enabled, and allow the connection if prompted.
4. Start a **local** Agent chat and ask the [first question](#first-use-flow). A returned server status confirms startup. Cursor's hosted Cloud Agents do not read your computer's `~/.cursor/mcp.json`. If local startup fails, inspect the server's error in the MCP management view or the MCP Logs channel in Output.

See the [official Cursor MCP guide](https://cursor.com/docs/mcp) if your version presents these settings differently.

## Antigravity App

1. Add the following entry to the shared global MCP configuration, `~/.gemini/config/mcp_config.json`. If the file already contains `mcpServers`, add only the `sui-mcp` member. Keep a single registration for this server.

   ```json
   {
     "mcpServers": {
       "sui-mcp": {
         "command": "sui-mcp"
       }
     }
   }
   ```

2. In **Antigravity App**, open **Settings → Customizations → Installed MCP Servers**. Refresh the list and enable `sui-mcp`. In **Antigravity IDE**, the configuration editor is under the agent panel's **… → MCP Servers → Manage MCP Servers → View raw config**. [Google's MCP setup guide](https://antigravity.google/docs/ide-mcp)
3. In a new chat ask for the [running package and version](#1-confirm-the-running-server). To check card display separately, ask for the SUI/USDC Chart. Look for the card in the app. If the tool returns `ui_unavailable`, report that result for this connection. Ask the user before offering a separate visualization.

## First Use Flow

### 1. Confirm the running server

After registering your app, paste this into a new chat, not a terminal:

```text
Use Sui MCP to show its package name, server name, version and network.
```

The app should call `read_get_server_status`. Confirm `packageName` is `@zktx.io/sui-mcp`, `serverName` is `sui-mcp`, `version` is `0.10.2` and `network` is `mainnet`. These are the expected identifiers, not a sample observation. If the version differs, use [Updating an Existing Sui MCP Installation](#updating-an-existing-sui-mcp-installation) rather than assuming the new installation replaced a running server.

Both builds use these identifiers. Ask the app to check `implementedTools` in the same response. The checkout described here lists `read_get_deepbook_predict`, `read_get_predict_url` and `session_check_predict_strategy`. Published 0.10.2 has none of them. If the tools differ from what you expect, check the actual command, arguments and data folder in every app. Stop all connections before changing builds. A version match alone cannot identify the executable.

### 2. Try a read without connecting a wallet

```text
Use Sui MCP to list the available DeepBook pools on Sui mainnet.
```

The app should call `read_list_deepbook_pools` and return pool names and trading assets from its installed DeepBook SDK. This confirms that the app can call a Sui MCP tool and display its text result. The pool lookup itself reads static package data. Live prices and inline cards have separate checks.

If you want to try an interactive read card in an MCP Apps-capable app, ask:

```text
Show a DeepBook SUI/USDC price chart in Sui MCP.
```

Look for the read-only Chart card inside the app. It may show progress before candles appear. A visible card reporting unavailable market data confirms rendering and tells you that the data request failed. A returned card ID alone cannot confirm rendering. An app without the required card support can still use the text read above. No wallet connection or signing is needed.

### 3. Optionally connect your wallet for asset reads

This is separate from installation. Use an app that can display MCP Apps cards and a wallet that supports WalletConnect for the requested networks.

The initial network selection is Sui. To request Ethereum and/or Solana addresses as well, first ask "Open my Sui MCP Settings card", choose Wallet networks, select the networks and choose Save networks. These choices apply only to the next connection. Other-chain addresses do not enable other-chain financial actions.

Then ask:

```text
Connect my wallet using Sui MCP.
```

The internal Connect card checks current state and displays a QR for its one request. Scan it with your wallet and approve the connection. This is connection approval, not transaction approval. A completed card shows its fixed result without addresses, QR or further controls.

Ask "Show my current Sui MCP connection and wallet balances". The agent reads `session_get_interaction_status` and, when its Sui read context is usable, `read_summarize_wallet_assets`. A wallet can approve only a subset of requested networks; only valid returned addresses are usable. Change wallet, address or approved networks by asking to disconnect, confirming the separate Disconnect card, and requesting a new connection.

You can instead supply a Sui public address for a tool that accepts `account`; connecting a wallet is not required for that explicit-address read. DeepBook account inventory requires the current connected Sui read address and does not accept an explicit address input.

### For agents

Use the user's request to select subsequent read tools; do not run a tool checklist as installation work. `read_classify_wallet_assets` classifies coin balances, `read_preview_intent_evidence` handles supported USD-denominated questions, `read_summarize_deepbook_account_inventory` reads connected-account inventory, and the Sui activity tools provide bounded activity reads. For saved review evidence, use `read_list_review_activity`, `read_summarize_review_funnel` or `read_get_review_session_detail`.

Before evidence-policy checks, record `packageName`, `version`, `evidencePolicy.version`, `network` and the returned numeric `implementedToolsCount` from `read_get_server_status`; do not hand-count the tool array. Use `session_get_interaction_status.assetReadAccount` to determine whether implicit asset reads are usable; `account_get_active_account` alone reports stored read context, not a usable connection. Read/wait on a connection card only by its returned `cardId`. Settings and wallet changes require the user's scoped card actions. Follow [MCP Tools](MCP_TOOLS.md) and [Agent Behavior](AGENT_BEHAVIOR.md) for exact contracts and question flows.

## Using Multiple Apps

You can use Sui MCP from several local apps at the same time, for example Codex and Claude Desktop on the same computer under the same operating-system user. Install the npm package once or build the checkout once. Register the same installation in each app under `sui-mcp`; you do not need a separate server installation or wallet pairing per app.

With default settings, the apps automatically use the same local backend, data folder, saved settings and one current wallet connection. A connection made or disconnected in one app affects the current connection seen by the others. There is still only one connection with one fixed address per approved chain, not one wallet connection per app. Completed cards keep their original results; another app's actions do not reopen or rewrite them. Transaction approval is required for every transaction.

All participating apps must use the same build, package release and configuration. For a checkout, reuse the same absolute script path and dedicated data folder in each app. Use identical data directory, port and [endpoint overrides](#advanced-runtime-settings) across participating apps, including which variables are unset. A fresh npm installation needs no overrides. An incompatible running backend is refused rather than replaced. This sharing is local to the computer/user, not a remote or cloud connection.

When updating the package or applying stored endpoint changes, stop Sui MCP in all participating apps and let the shared backend exit before reopening them. Closing one chat or one app may leave the backend running for the others. Follow [Updating an Existing Sui MCP Installation](#updating-an-existing-sui-mcp-installation); an ordinary second-app registration does not require reinstalling the package or repeating a completed connection test.

## Default Setup

No Sui endpoint setup is required for the default path. The runtime creates a local SQLite database automatically, stores default Sui mainnet gRPC and GraphQL endpoints there on first start, and uses those endpoints for read-only mainnet tools.

If you want a custom Sui gRPC or GraphQL provider, or local data controls, configure them after the MCP server is connected by asking your AI client to create a Settings card:

- "Show my Sui MCP local settings."
- "Open my Sui MCP Settings card."

The tool opens an internal card; use its scoped controls in the chat app. No external URL is returned. Custom endpoint changes apply after the MCP server restarts. Advanced temporary environment overrides are documented in [Advanced Runtime Settings](#advanced-runtime-settings).

DeepBook orderbook, raw-quantity quote, and display-amount quote reads use an internal mainnet SDK simulation sender placeholder.

They do not require wallet connection.

This placeholder is only the sender value required by DeepBook SDK simulation reads. It is not a user's wallet, signing authorization, or fake user liquidity.

Reads that require a current fixed wallet address use `session_open_wallet_connection_card`. Tools with an `account` input also accept an explicit Sui address without a wallet connection.

## Key terms

- Sui: the mainnet blockchain whose DeFi state this project reads.
- MCP: Model Context Protocol, the tool-calling interface used by AI clients.
- DeepBook: Sui's onchain order book protocol.
- SDK: Software Development Kit, a version-pinned library dependency used by this repository.
- gRPC and GraphQL: Sui SDK transports used by this runtime for mainnet reads.
- WalletConnect: the backend's transport for wallet-approved connections and individual transaction requests.
- stdio: standard input/output, the local transport used by MCP clients to talk to this server.
- `@zktx.io`: the npm package scope. `zktx-mcp` is the GitHub organization. Sui MCP is the product; `sui-mcp` is the MCP server name and executable command.

Each MCP request, including its envelope and metadata, must fit within the
internal transport's 4 MiB request-body limit. Card messages have a separate
64 KiB budget; Restore uploads keep their 16 MiB file limit by sending smaller
messages. See [MCP Tools](MCP_TOOLS.md) for request and error semantics.

## Developer Checkout Setup

For DeepBook Predict, build the source tree containing this guide. If obtaining a copy from the [source repository](https://github.com/zktx-mcp/sui-mcp), select a revision that includes Predict before cloning or downloading its archive. The default branch may lack these tools.

Check that your copy contains `src/predict/view.ts`, `src/core/session/predictStrategy.ts` and `package-lock.json` before building for Predict. A public branch can have the same package version and different tools. If these files are missing, use the source revision that includes Predict. Installing the published package cannot add it.

Use Node.js 24 with npm, network access for dependencies and Sui mainnet, and a local stdio client. Node.js 22.12 or later in 22.x and Node.js 26 or later also satisfy the build and test tools’ Node ranges. The package runtime declares Node.js 22 or newer.

1. If switching installations, [finish outstanding work and stop all participating apps](#updating-an-existing-sui-mcp-installation). Keep the published data folder and backups intact. Choose an unused absolute path outside the source tree and let Sui MCP create its private data directory. If you provide an existing directory for first use, it must be empty. On macOS and Linux it must belong to your OS user with no group or other permissions. Keep that path for subsequent launches. Use a separate directory for each incompatible format.
2. Open a terminal in the source folder containing `package.json` and `package-lock.json`. Install dependencies including development packages, build, then print the absolute Node executable and script paths.

   ```sh
   npm install --include=dev
   npm run build
   node -p "process.execPath"
   node -p "require('node:path').resolve('dist/runtime/start.js')"
   ```

3. In the [app configuration](#codex), add or edit one local stdio server named `sui-mcp`. Set **Command** to the first path, **Arguments** to the second path as one argument, and **Environment** to `SUI_MCP_DATA_DIR` with your dedicated absolute directory. Replace all example paths. Use forward slashes or escaped backslashes in Windows JSON strings.

   For a JSON client, the entry under `mcpServers` looks like this.

   ```json
   {
     "sui-mcp": {
       "command": "/absolute/path/to/node",
       "args": ["/absolute/path/to/sui-mcp/dist/runtime/start.js"],
       "env": { "SUI_MCP_DATA_DIR": "/absolute/path/to/sui-predict-data" }
     }
   }
   ```

   For Codex, use the equivalent server table.

   ```toml
   [mcp_servers.sui-mcp]
   command = "/absolute/path/to/node"
   args = ["/absolute/path/to/sui-mcp/dist/runtime/start.js"]

   [mcp_servers.sui-mcp.env]
   SUI_MCP_DATA_DIR = "/absolute/path/to/sui-predict-data"
   ```

4. Save and reload each app with those same paths and shared port. The app launches Node directly. Keep standard output free of shell messages. [Check the tools and list pools](#first-use-flow), then ask for [DeepBook Predict status](#deepbook-predict) without a wallet. A fresh profile needs a new wallet connection only for wallet-dependent features.

To return to npm, settle outstanding work, stop all connections and restore the published command and its own data path in every app. Remove the checkout argument. If the published installation used the default folder, remove the checkout data override. Never import backups across formats.

## Commands

These `npm run` scripts run from a local checkout. They are developer and maintainer scripts, not MCP tools or packaged product commands:

```bash
npm install
npm run typecheck
npm run build
npm test
npm run release:check
npm run generate:deepbook-registry
npm run smoke:mainnet
```

`npm run generate:deepbook-registry` writes `registry/generated/deepbook-mainnet.json`, which is ignored by Git because generated registry data must include provenance and should be regenerated from the pinned SDK.

## Install from the MCP Registry

If the MCP Registry lists `io.github.zktx-mcp/sui-mcp` version `0.10.2`, select that entry and check that its stdio package is `@zktx.io/sui-mcp@0.10.2`. After registration, confirm the running version with `read_get_server_status`.

## Download on demand (npx)

If you prefer npx to a global install, [confirm 0.10.2 is available on npm](#published-package-setup) before replacing the global command in your app registration with this exact-version launch configuration.

```json
{
  "command": "npx",
  "args": ["-y", "@zktx.io/sui-mcp@0.10.2"]
}
```

For Codex, the equivalent is:

```toml
[mcp_servers.sui-mcp]
command = "npx"
args = ["-y", "@zktx.io/sui-mcp@0.10.2"]
```

This downloads the requested published package as needed. On native Windows clients that require the command shim, use `cmd` as the command and `["/c", "npx", "-y", "@zktx.io/sui-mcp@0.10.2"]` as its arguments. A cold cache can exceed the app's startup timeout. The global install avoids per-launch package resolution. Keep the exact version in every app's configuration.

## Switching the Installed Package

### Updating an Existing Sui MCP Installation

**Before changing builds**, resolve wallet prompts and check unconfirmed transactions in the original installation. Keep the review ID, attempt ID and digest for each unresolved transaction. Never resend to find out what happened. Stop Sui MCP in every app and wait for the shared backend to exit before switching.

**Switching between npm and the Predict checkout?** Follow [Developer Checkout Setup](#developer-checkout-setup) for the command and dedicated data path in either direction. Keep each folder and its backups with the matching build. The numbered steps below apply only to published npm upgrades.

**Updating from 0.10.0 or 0.10.1?** Keep your existing data folder and backups. Published versions 0.10.0, 0.10.1 and 0.10.2 use `sui-mcp.local-data.3`. Skip step 3 when updating among those published releases. You still need to stop the shared backend because all connected apps must run the same package release.

**Updating the published package from 0.9.5 or earlier?** Version 0.10.2 cannot open that folder or import its backups. It refuses the incompatible database at startup and leaves it unchanged. Follow step 3 to preserve the old records or explicitly discard them.

1. [Check that npm has the exact version you intend to install](#published-package-setup). Keep the existing installation if the target version is unavailable.
2. Confirm that all participating apps have released the shared backend. Closing just a chat or window can leave the old process running.
3. **For a database format change**, move the entire old Sui MCP data folder aside to keep it, or delete that folder if you explicitly choose to discard its contents. To read the preserved records, use an older Sui MCP release that supports their format. On restart the server creates a fresh, empty folder at the same path. If you prefer to leave the old folder in place, point every participating app to the same empty directory instead. See [folder locations and deletion effects](#database-format-mismatch).
4. For a global install, run `npm install -g @zktx.io/sui-mcp@0.10.2` once and keep the `sui-mcp` launch command. If you use npx, update the exact package version in each registration.
5. Reopen the connections. In each app [confirm the running version](#1-confirm-the-running-server) with `read_get_server_status`. Expect `@zktx.io/sui-mcp`, `sui-mcp`, `0.10.2` and `mainnet`. A fresh data folder starts with default settings. Reapply any custom endpoints or networks you use there and connect a wallet when needed.

**Optional: use a different data location.** Only change the registration if you want Sui MCP to use a different path. Replace `/absolute/path/to/sui-data` below with the same absolute path in each app. On Windows, for example, use `C:/local-data/sui-data`. The folder name is yours to choose. Preserve the other settings.

- **Claude Desktop, Cursor and Antigravity:** Merge this member into the existing `mcpServers.sui-mcp` entry. If it already has an `env` object, add the variable there.

  ```json
  {
    "env": {
      "SUI_MCP_DATA_DIR": "/absolute/path/to/sui-data"
    }
  }
  ```

- **Codex:** Set the environment variable in the server's MCP settings or in its existing TOML configuration. Add the table only if it is absent.

  ```toml
  [mcp_servers.sui-mcp.env]
  SUI_MCP_DATA_DIR = "/absolute/path/to/sui-data"
  ```

- **Claude Code:** Use `claude mcp get sui-mcp` to identify the existing scope. For a user registration in `~/.claude.json` or a project registration in `.mcp.json`, merge the same JSON `env` member into that server. Local-scope registrations are under the project's entry in `~/.claude.json`. If you are adding a **new** user registration to share the upgraded backend, use:

  ```sh
  claude mcp add --transport stdio --scope user sui-mcp --env "SUI_MCP_DATA_DIR=/absolute/path/to/sui-data" -- sui-mcp
  ```

If startup reports a [database format mismatch](#database-format-mismatch), check which data directory the failing app actually uses. Reinstalling npm leaves the database intact. Deleting old data or settings requires a separate choice by the user.

For agents reading stored activity, 0.10.2 returns account amounts under `accountCoinFlows.rows`. Its transaction counts describe the completeness of the returned transactions, and `rowsTruncated` describes the list of asset types. Live scan `analysis.coinFlows` remains transaction-wide. [Activity tool contracts](MCP_TOOLS.md)

### Switching from a Different Package

Use these steps when selecting Sui MCP instead of a different package.
Confirm the requested version is available before changing your client configuration.
Sui MCP starts with a new database and private WalletConnect store in its own
data directory. It does not discover, read, import or convert a previous
package's database or backup. Existing connections, saved cards, transaction
history and endpoint settings are not transferred. Configure endpoints if needed
and connect your wallet through a new card. Existing blockchain transactions
are unaffected and must never be resubmitted as an installation step.

Fully quit every app using the service and wait for its shared backend to exit
before starting the new package. A client using a different service identity,
package version or data directory is refused while that backend owns the port.
If a transaction request is in progress, inspect its state and coordinate a safe
restart first. A previous wallet pairing can remain in the wallet app; remove
an unwanted pairing there rather than assuming new local storage disconnected it.

Replace the old registration instead of adding a second one. Use
`sui-mcp` as the default registration name. Install `@zktx.io/sui-mcp@0.10.2`
globally and register the `sui-mcp` command, or use the exact-version
[npx alternative](#download-on-demand-npx). A client-defined alias does not change the package,
server identity or permissions. Remove obsolete runtime environment overrides. If you set
`SUI_MCP_DATA_DIR`, choose a new empty directory; never point it at another
package's database or private WalletConnect store. Keep the same new directory
and `SUI_MCP_REVIEW_PORT` in every participating client.

After restarting the clients, call `read_get_server_status` in each. Check
`packageName`, `version` and `serverName`: they must identify the intended npm
package and version, with `serverName` equal to `sui-mcp`. Read `session_get_interaction_status` to confirm the new empty wallet state. This check does not require signing
or submitting a transaction. Prior conversation cards are not current controls;
open cards through the new registration.

### Data and resource identifiers

Sui MCP uses `SUI_MCP_DATA_DIR` and `SUI_MCP_REVIEW_PORT` for local configuration.
The default application directory is `sui-mcp`, the database is `sui-mcp.sqlite`,
and the private WalletConnect store is in that same data directory. These values
select the current installation; no previous-package aliases are supported.
Card addresses use `suimcp://` and `ui://sui-mcp/`; see
[MCP Tools](MCP_TOOLS.md#resources).

## DeepBook Predict

These instructions, including personal games, direct orders and recurring proposals, apply to the [Predict source checkout](#developer-checkout-setup). The published npm package at 0.10.2 does not include these tools.

For a wallet-free public read, check that your connected server lists `read_get_deepbook_predict` and
`read_get_predict_url`. Ask for Predict status for a single result, or ask to
open Predict in the app's right-hand built-in browser. The browser must be
able to reach the same computer's local Sui MCP port. No extra installation
or wallet is needed. If the app cannot display the page, status still works.

For a wallet-free simulation, check for `session_start_predict_simulation`.
In ordinary chat, specify virtual USDC principal, allowed loss and maximum
per round. Ask for the current market, choose UP or DOWN and a total budget,
then ask for that round's settlement, virtual balance and game end.
For repeated virtual play, check for `session_wait_predict_simulation`.
Give the chat AI your strategy, the choices it can make, when to stop and
what to report each round. Your app can interrupt the run or delay messages
during a wait. Stopping repetition leaves the game open until you end it or
the session ends. No user
project folder is needed. Keep the same MCP connection throughout. A backend
restart or reconnection loses the game even if the chat remains open.
See [Virtual Predict games](MCP_TOOLS.md#virtual-predict-games).

Ask to watch your virtual game in the built-in browser. The AI uses the
game ID from chat. No code, wallet or Settings confirmation is needed.
Anyone on this computer with the exact URL can watch while the backend
session holds the game. An abrupt app exit can leave viewing available
if the backend never receives the close request.

**Virtual USDC** shows available funds after pending costs, settled net
and outstanding risk. Select it for the earliest pending expiry and
details. A matching fill shows its side, cost including fees and gross
payout if it wins. **Won** or **Lost** refers to the settled bet with
the latest expiry. Older results recorded late still update the totals.
The session checks unresolved fills automatically after expiry, even
after game end. Results can arrive after the next decision. Ask in chat for
a stored result or an explicit check. Settlement never wakes the AI.
**Record** and **Win rate** include every settled fill. The confirmed
streak pauses at the first unresolved fill and updates in round order.
The chip shows virtual USDC cost. The chart shows USD per BTC. Select
**Virtual USDC** for exact figures when amounts are rounded (≈) or
smaller than one cent (<). **Last bets** highlights the final five seconds
to estimated cutoff only while the window is still confirmed. **No more
bets** means the market read confirmed closure. The estimated clock shows
minutes and seconds to cutoff or expiry. **Public
view** returns to the market comparison. Pausing or closing the screen
does not end the game or stop the AI.

While visible, the chart follows public Pyth BTC/USD observations from
DeepBook’s PropBook events on the configured Sui mainnet gRPC endpoint.
Open views share the event subscription. The chart shows the most recent
84 seconds, including earlier rounds and periods without a one-minute
market. The dashed opening line separates dimmed history from the
current round.
The gold dashed reference runs from the opening to expiry.
Cutoff and expiry lines move with the time axis.
Countdown estimates can lag. Only the market read confirms entry terms.

**Live** uses the protocol freshness limit. A fast device clock can
cause early expiry. **Market stale** applies to the separate market read.
**Last** marks an interrupted price or one whose freshness has expired
or cannot be verified. **Snapshot** shows the separate
market read and its freshness at that read. **Last point** shows the
UTC time of a retained observation. Gaps mark breaks in observation.
History and chart motion cannot establish a fill, outcome or payout.
Saved fill movement requires consecutive fresh live observations after
the fill becomes visible.

Choose **Previous** to see that round’s expiry, reference and settlement.
**Earlier · stale** identifies a retained result. When a market status
has an arrow, select it to read the notices. Press Escape to dismiss.

On the public screen, enter a USDC budget to see the minimum premium and order fee and compare
estimated costs and gross payouts. This does not place an order.
After selecting UP or DOWN, **Fixed terms** (**Fixed** in compact views)
reopens that selection for copying even if the displayed round has changed.

Other local programs can also request this public data. **Pause** stops
public market and price updates. Choose **Resume** to restart them.
If market reads fail, check that Sui MCP is running and choose
**Retry market**. When both reads fail, **Retry** restarts
both. If the endpoint cannot stream prices, market snapshots remain
available. Choose **Retry prices** after a connection failure.
Reopen the view after changing the server port.

### Show my games

**Show my games** on the public screen is for saved real games only.

Use the existing WalletConnect connection and its saved Sui read address.
Choose **Show my games** on the Predict screen. Copy the **chat request**
into chat to open the viewing card. Paste the **browser challenge** directly
from your screen into that Settings card. Never send it in chat or use a
code someone gives you. Check the wallet, viewing scope and deadline.
Choose **Allow reading games**, then **Reload saved results** on Predict.
If copying is unavailable, select the text and copy it manually.

Choose an existing game or enter the starting principal, allowed loss and amount to retain in the Predict account in USDC. A game control prepares a
request to copy to chat. Confirm the change in Settings and reload the
saved results. **Stop game** suspends new orders. **Resume game** opens
a new revision. **End game permanently** closes that game. Changes stop
pending approvals. Submitted orders remain on chain. Withdrawal requires
a separate review.

**Back to round** or Escape keeps the game selected while viewing access
lasts. The Games button shows the status of a selected local game.
**All games** clears the selection.
**Hide my games** clears private viewing access in this browser view.

For an open game, select UP or DOWN with a budget, enter the winning
payout tolerance in basis points and choose **Prepare review request**.
Copy the pending request to chat to start Review. If the game changes or
pricing is no longer confirmed, discard any outdated copy. Check the
latest saved results and choose again before sending a new request.

While the screen is visible, it checks saved results for the selected
local game even during **Pause** or while you browse older rounds. The
chart uses recorded fills for this minute across game revisions. A saved
fill does not verify continued ownership. A partial attempt list limits
the display to a summary. Reload to update the history in the dialog.

The arrow shows how the price moved between fresh samples. A mint arc
expands for movement toward the recorded direction. A broken amber arc
contracts for movement against it. Check the label and outer ring for the
spot's location relative to the reference. For example, a rising price can
still be below the reference. With fills on both sides, the label names
the direction the move favors. Reduced motion keeps the text and shapes.
Only settlement decides the round. Check each order for payment.

**Check round history** prepares a chat request for the selected page of
market observations. **Check this order** prepares a payment check for
the selected attempt. Send the chosen request, then reload saved results.
Check the reported time, coverage and storage outcome. A later payment
updates the same round. The displayed loss allowance includes outstanding
risk and differs from the funds available in the Predict account.

Hiding or closing the screen leaves games unchanged. If access expires,
the connection changes or Sui MCP restarts, authorize the screen again.
A restart never repeats an order. When the browser or card is unavailable,
ask for saved rounds in chat with the game ID and wallet address.

## Direct Predict orders

Use the [Predict checkout](#developer-checkout-setup) with its dedicated data folder and a mainnet wallet connection. Keep folders and backups from `sui-mcp.local-data.3`, `.4`, `.5` or `.6` with the matching installation. The checkout uses `sui-mcp.local-data.7`. Restoring a compatible backup replaces local risk records. Imported games and orders are history only.

1. Ask for Predict funds. Check the wallet's SUI for gas, available Predict USDC and other access to the account. For a new account, you can create it alone or include the first USDC deposit in the same transaction. For an existing account, request a deposit if needed. Each funding transaction requires its own Review and wallet approval before you place an order.
2. State the game’s starting principal, maximum loss and how much USDC to leave in the Predict account on each order. Say zero explicitly if no reserve is needed. Confirm in Settings. The loss limit uses confirmed results across edits and holds back outstanding risk. Other apps can still spend from this account.
3. Enter a total USDC budget on the Predict page and select UP or DOWN. Copy the fixed terms to chat, or identify the exact BTC round in chat. Name the game and choose a percentage tolerance for the quoted gross payout if you win.
4. Check the reference, expiry, fee cap, maximum spend, winning payout floor and remaining approval time in Review. To proceed, select **Request wallet approval** on the card, then approve the exact transaction in your mobile wallet. A late reply can miss the round. Select a new round explicitly if needed.
5. Ask for the result of that order. Check again after expiry for market settlement and payment. A successful transaction can still lead to a refund with a retained fee. A losing fill can pay zero. Missing events, skipped payments and parked funds remain unresolved until the relevant evidence arrives.

## Recurring Predict proposals

Use the [Predict checkout](#developer-checkout-setup). Direct orders work without a strategy or schedule. For recurring checks the
Host needs current-conversation scheduling aligned to UTC minute openings, a conversation identity on tool
calls, access to Sui MCP during scheduled turns, and interactive cards.
A schedule can run while the window is closed. A busy or unavailable Host
can miss a market or delay a report.

1. Prepare a game as above. In the same chat describe your rules, what the AI may decide, the fee-inclusive order and round limits you want, and your winning payout tolerance or explicit permission to choose it. Ask to see the saved rules or change them in chat. Confirm each change in Settings. Limits apply to manual orders in this game too.
2. Ask for a check at the opening of every one-minute BTC market and a report after each round here. Have the Host check the saved schedule against the market's UTC opening times. A timer started partway through a minute can miss every entry window. If the Host cannot confirm this alignment or run the tools here, recurring decisions cannot proceed.
3. Review each proposed order. Select **Request wallet approval** and approve in your mobile wallet, cancel the Review, or let the window expire. A closed proposal cannot be replaced or moved to the next market. A direct order needs your own separate request. Check the saved rounds for missed messages, decisions and late payments.
4. Ask to stop or end the game and confirm in Settings. Check separately that the Host stopped the matching schedule. Closing the window or pausing the schedule alone does not revoke a pending wallet request. After a restart, confirm the strategy again before resuming checks. Review any withdrawal to the connected wallet separately.

## Wallet Connection Boundary

An active account is read context, not login, ownership proof or transaction
permission. Explicit public-address reads do not set it. Connect and Review use
internal MCP Apps views; there is no external wallet/review page or browser
signer. A client without a card surface can use ordinary reads but cannot start
these UI workflows. See [Wallet Connection](WALLET_CONNECTION.md).

The package includes Sui MCP's WalletConnect project identifier. Wallet
connection requires no project ID setting and offers no project ID override.
The identifier is public, not a wallet credential. Installations share that
project's Relay service limits; service availability is not guaranteed by a
local configuration value. Only the backend owner starts its isolated SDK child, and
clients use the same product identifier when identifying that shared backend.
Do not paste pairing URIs or UI permission values into chat.

Sui MCP allows one current wallet connection across the shared data folder,
with one fixed address per returned requested chain. Settings selects requested
Sui, Ethereum and Solana mainnet networks; financial actions remain Sui-only.
Change wallet, address or approved scope by disconnecting and reconnecting.
An unexpected SDK session is not adopted or listed as another product choice.
Remove it in the wallet app and check status before new pairing or financial input.
The product never silently chooses or remotely removes an unexpected session.

Connection service restart belongs to Settings, not Connect. If an operation
is unresponsive or the service is unavailable, ask to open Settings and use
Troubleshooting. Inspect the affected run/requests and confirm Restart
connection service. The backend waits for its old SDK child to exit and a new
run to become ready; it does not restart the parent or another app. If startup
itself remains pending, open a new Settings card for another explicit restart;
the prior pending startup is recorded as superseded. If that confirmation itself
cannot be saved, the prior startup is recorded as failed instead, and a new
check is needed before restarting. A known failure stays a failure. No read, timeout or reopened frame initiates another restart.

If Settings or the parent service cannot be reached, fully quit all apps using
Sui MCP, then reopen them. Closing a peer or window can leave the owner alive.
Stop the participating MCP connections and wait for the shared parent backend
to exit before applying stored endpoint or installation changes. Client disable
and refresh controls can be used when they release every participating process;
otherwise fully quit the apps. Closing a peer or window alone can leave the
owner running. Reopen the connections and verify the intended server identity.
Restart connection service replaces only the SDK child and does not apply parent
configuration.

Restarting does not cancel a transaction on Sui or confirm remote disconnection.
Check retained connections in your wallet app. Saved results and the known
digests of submitted transactions remain available after restart. Nothing is resent automatically.
An unsubmitted transaction needs a fresh Review and explicit wallet approval.
In the Predict checkout, a closed strategy proposal cannot be replaced. A direct order requires
a separate request. Normal initialization is not a failure warning.

All clients sharing a data folder must use the same package release and the same
local data format. Private parent/child and peer authentication bind the package
identity, and an app joins a running backend only when both store the same
format. Stop the old MCP connections and confirm the backend has exited before
starting the updated installation; an incompatible owner is refused.
The product database names its own format, and the runtime also compares its
structure with the current one. It checks the private SDK storage structure
directly.

Proceeding from Review to submission requires an explicit card action and individual wallet approval. The
backend uses Sui sign-only requests, verifies returned bytes/digest/signer and
submits once. Wallet support must be confirmed through its normal sign-only
flow; an advertised namespace or rejected request is not sufficient. Account,
Receipt and Chart do not sign or submit.

## Internal read cards

Ask the AI client to show an account asset card, a transaction result card, or a DeepBook USDC chart. The corresponding tools are `ui_open_account`, `ui_open_receipt`, and `ui_open_chart`. A compatible connection displays the card inside the app. If the tool returns `ui_unavailable`, explain that this connection could not open the requested card. Get the user's agreement before providing a text answer or a separate visualization. After changing the app or its MCP settings, use a new connection to check its card capability.

A card accepts one read selection. Moving between chats or recreating its frame does not close valid unsubmitted input. After the server accepts the selection or its input period expires, the original input stays closed. Request a new card for a different selection. A server restart ends unfinished cards without repeating their queries; completed results remain readable. If a reply is lost, use the same card’s saved-state recovery before starting another request. These read cards do not connect a wallet, sign or submit transactions. Cards do not provide clipboard or copy-button features.

## Local data format

First-time npm installations automatically create the default data folder and database with built-in mainnet endpoints and initial Sui connection scope. No data-directory override or custom endpoint is required. Wallet-dependent features require a connection; public-address reads do not.

A mismatched existing database is refused before writes; incompatible databases and backups are not migrated or converted. The published 0.10.2 package uses `sui-mcp.local-data.3`. The Predict-enabled source checkout uses `sui-mcp.local-data.7`. Each installation accepts only its own database and backup format. A database with different table, constraint or field definitions also requires an empty data folder. Startup leaves existing files and their committed records in place. Follow [Database format mismatch](#database-format-mismatch) to preserve the old files or explicitly choose a fresh start. Environment overrides keep their existing precedence. See [Local DB Architecture](LOCAL_DB_ARCHITECTURE.md) for the current format, backup scope and card-result retention. Card results do not expire with the input period and can increase DB size. Reset/import removes them along with the affected local data; it is not a card-only space cleanup operation.

## Local Settings

Beginner setup uses the built-in Sui mainnet gRPC and GraphQL endpoints. You do not need to copy an endpoint into Claude, Codex, Cursor, or another MCP client.

To inspect settings or change stored endpoints, ask your AI client:

- "Show my Sui MCP local settings."
- "Open my Sui MCP Settings card."

Settings groups Address for viewing assets, Wallet networks, Local records,
Troubleshooting and Advanced settings. Each card lets you make one change and
keeps its result:

- clear the saved Sui address used for implicit reads, without disconnecting the
  wallet, changing its fixed addresses or cancelling transaction requests;
- choose Sui, Ethereum and/or Solana mainnet networks for new wallet connections;
- back up records saved on this computer;
- restore a Sui MCP backup, replacing the current local records and settings;
- delete local records and saved settings;
- check or restart the wallet connection service;
- select a custom Sui network address or return to a built-in default.

For the Predict checkout, backups exclude virtual games and include real game revisions, strategy text, decisions and order records. Protect the file as private data. Replacement can erase unresolved local exposure records. Imported games are history only. Viewing permissions and live strategy bindings do not transfer.

Backups include chain-qualified address history, reviews, transaction and activity
records, requested wallet networks and Sui endpoint settings. They do not contain
the current connection, an active-account selection, read-address suppression or
wallet approvals. Restoring records does not reconnect a wallet or activate a
saved address. A transaction result that came from a backup is marked as imported
history, not as a result this installation checked. Transactions on Sui are not cancelled by a restore or reset.
Internal request IDs and file hashes appear in Details. Advanced settings names
the Sui node connection as gRPC and the activity-data connection as GraphQL.
Network addresses set in the app launch configuration take priority over values
saved in Settings; remove the relevant launch setting before restarting to use
the saved value.

Settings validation rules:

- Choose a backup file no larger than 16 MiB. The card shows file transfer and Checking backup while Sui MCP checks it automatically, then shows Restore available or Cannot restore with the reason. A file still being received is not a failed backup. These initial checks do not contact network addresses from the backup.
- Restore local records is your final confirmation. Sui MCP then checks the backup's network addresses before changing any data. Back from the confirmation clears that preparation and keeps a valid complete file. Returning from an input page to a section and using Resume preserves the selection and file. A change to local records requires a fresh check. Check backup again checks that same file when needed; Change backup file lets you choose another. Choosing or checking a file never restores it automatically.
- If Sui MCP rejects the backup's format or mainnet network settings, use Change backup file. Back and Check backup again cannot clear that rejection. If a network service is temporarily unreachable, you can check the backup again and make a new restore confirmation; network access is still checked before any records change.
- If another Settings operation or an unsettled wallet request temporarily blocks the change, Check status reads the same card again without repeating its action.
- Restoring or resetting can delete records whose transaction results were not confirmed and cannot cancel a transaction on Sui. It remains blocked while a wallet/transaction response is pending or the initial transaction-result waiting period has not ended, including after automatic result checks are stopped.
- Choose Download backup in Local records once. Sui MCP prepares and checks the backup internally, then asks the app to save it. There is no separate Create backup step. For supported downloads, the app controls the destination and Sui MCP keeps no permanent extra copy; Suggested file name is not a confirmed save path.
- If the download function explicitly reports that it is unsupported, the same backup is saved in `<SUI_MCP_DATA_DIR>/backups/` instead. Backup saved shows its actual Folder and File name. This file remains after restarting or replacing local data; temporary cleanup does not delete it. This choice depends on the function response, not the app name. Other errors do not silently change the destination.
- If an earlier attempt may already have saved a copy, a new delivery card offers Save a local copy with that warning. Retry save needs a new delivery card and a proven `not_published` failure. While saving or checking an uncertain result, Check status checks the same request without creating another file.
- An accepted download request does not prove that the file was saved. If delivery fails or cannot be confirmed, ask for a new delivery card for that backup. Its Retry download sends the same snapshot within the original thirty-minute period; the ended card has no retry controls. An unconfirmed earlier request may already have saved a copy. Cancel download stops further transfer and cleans the temporary snapshot; it does not close a save dialog or delete a saved file. Reopening a card never starts another download automatically.
- The thirty-minute transfer period starts when the snapshot is ready and is not extended by reads or retries. App acknowledgment, cancellation, expiry, server restart or local-data replacement ends private retention. A local save admitted before the deadline finishes its file work and records the result before cleanup; a restart can verify an already published file but never create a missing one. If temporary cleanup was not confirmed at completion, ask for a new Settings status card for that operation. It checks current cleanup without repeating the action, and the original result stays fixed. Existing saved local backup files are left intact. A backup larger than the 16 MiB restore limit is identified as such and is not silently truncated.
- Import accepts only the current backup format and required field structure. Required settings and activity fields must be present; missing fields are not filled from defaults.
- Current-format backups can contain `function_scan` provenance. Unsupported formats and scan-kind values are rejected rather than partially imported.
- Endpoint chain-identifier verification runs only when the user confirms the replace-only import.
- A custom gRPC endpoint must be an `http` or `https` URL with an explicit port and no credentials, path, query string, or fragment.
- A custom GraphQL endpoint must be an `https` URL with no credentials, query string, or fragment.
- The runtime verifies custom endpoints report the expected Sui mainnet chain identifier before saving them, including when an endpoint comes from an imported local data backup. The GraphQL endpoint is also verified lazily on first Sui activity tool use after process start.
- Endpoint changes apply after the shared parent server exits and restarts; use the connection stop/reopen procedure above.

## Advanced Runtime Settings

Temporary endpoint overrides take precedence over saved addresses without changing SQLite. Set them in the app’s **Sui MCP server registration**. Starting a separate server in a terminal leaves the app’s environment unchanged. All apps sharing the backend must supply exactly the same overrides, even when an override matches a default.

### Recover a failed endpoint

1. Stop Sui MCP in every participating app and wait for the shared backend to exit. Keep the existing command, arguments, data directory and port. Use one app that supports Settings cards for recovery. Leave the other connections stopped.
2. In that app’s server environment, set the variable for the failing service to its built-in mainnet address. Use `SUI_MCP_GRPC_URL` for a failing Sui node at startup or `SUI_MCP_GRAPHQL_URL` for a failing activity service. The examples show both entries. Merge only the needed entries into the existing environment, preserving any `SUI_MCP_DATA_DIR` and unrelated settings.

   For JSON clients, merge these keys into the server’s `env` object.

   ```json
   {
     "SUI_MCP_GRPC_URL": "https://fullnode.mainnet.sui.io:443",
     "SUI_MCP_GRAPHQL_URL": "https://graphql.mainnet.sui.io/graphql"
   }
   ```

   For Codex, add the keys under the existing environment table or create it once.

   ```toml
   [mcp_servers.sui-mcp.env]
   SUI_MCP_GRPC_URL = "https://fullnode.mainnet.sui.io:443"
   SUI_MCP_GRAPHQL_URL = "https://graphql.mainnet.sui.io/graphql"
   ```

3. Restart that app and ask for the [Settings card](#local-settings). Under **Advanced settings**, expand **Details** to check **Network address in use**. For the affected service, confirm **Use default network address** or save a working mainnet address. Check the saved result. For a temporary outage you can leave the saved address unchanged and keep the override until the provider recovers.
4. Stop all participating connections again and wait for the backend to exit. Remove the temporary entries from the server environment in every app where set. Preserve the original data path and other settings. Reopen the apps with matching configurations.
5. Open **Advanced settings → Details** in a fresh Settings card and compare **Saved network address** with **Network address in use**. Retry the affected read. GraphQL verification occurs on the first activity request.

`SUI_MCP_DATA_DIR` stays outside SQLite because the database path must be known before the database opens. Change it in the app registration only when deliberately selecting a different data folder.

For local-data changes during normal operation, use the confirmed Settings
actions. For incompatible-data startup recovery or an explicitly chosen empty
profile, follow [Database format mismatch](#database-format-mismatch). Installing
or updating the package does not authorize deleting local data. Do not remove
database files while the shared backend is running or a transaction request is
unresolved.

Resetting, importing or replacing that database does not disconnect approvals
in your wallet app. Private SDK sessions are stored separately, and the backend
does not restore a connection without its product database record. If an old
connection is no longer listed in Sui MCP, remove it from the connected-app
list in your wallet app. Removing local data cannot cancel a transaction on Sui.

### Fixed review server port

`SUI_MCP_REVIEW_PORT` selects the authenticated shared backend port
(1–65535, default 8765). Clients for the same data folder must use the same port
and configuration. A second runtime owner for that folder is refused even on a
different port. No client forces a peer backend to stop. The parent can end only
its own SDK child, whose separate storage lease prevents overlapping SDK writers.
The port is not a browser-wallet authorization origin.

## Packed Package Testing

`npm run release:check` checks synchronized release metadata, typechecks, tests,
builds, and verifies the actual npm tarball and bundled licenses. It installs the
tarball in a temporary directory and runs that installed binary to check MCP
initialization, tools, document/card resources, the internal Settings card and
assets, and the isolated SDK child. It confirms that Connect rejects restart
input, ordinary model calls start no pairing, and the SDK keeps its exclusive
storage lease until shutdown. Runtime startup requires reachable Sui mainnet endpoints; a startup
failure leaves dependent checks unverified. The check uses an isolated data
directory and port, ends the child process before cleanup, and does not use your
stored wallet sessions, pair a wallet, sign, submit, reset data, or publish to npm.
See [Utility Index](UTILITY_INDEX.md#release-package-check) for prerequisites.

## Current Release Limitations

- Product-facing behavior is mainnet-only.
- Current asset reads without an explicit address require the saved Sui read address to belong to a usable current wallet connection. An explicit address works only for tools that accept `account`; DeepBook account inventory instead needs the saved Sui read address and a usable current connection. Saved result reads remain available.
- Account-bound DeepBook review requires all evidence stages. The internal
  Review card then allows an explicit WalletConnect request under user control.
  Requests and observed chain results are separate; missing results remain
  unknown and are not resubmitted automatically.
- External proposals remain non-signable. `blocked` refers to that review's
  unmet evidence requirements, not to a hidden fallback signing path.
- The `npx` and global-install client configs require a published version of
  `@zktx.io/sui-mcp`. A developer checkout or packed tarball tests local
  changes; its existence does not establish public package availability.

## Mainnet Read Smoke

Run this optional manual check when a release or provider diagnosis needs mainnet read evidence; it is not a mandatory predecessor of `release:check`. Normal setup does not require setting `SUI_MCP_GRPC_URL`; this environment variable is an operator override for the smoke process.

```bash
export SUI_MCP_GRPC_URL="https://fullnode.mainnet.sui.io:443"
export SUI_MCP_GRAPHQL_URL="https://graphql.mainnet.sui.io/graphql" # optional override; default is the built-in mainnet GraphQL endpoint
export SUI_MCP_SMOKE_ADDRESS="0x..."
export SUI_MCP_SMOKE_DEEPBOOK_POOL_KEY="DEEP_SUI"
export SUI_MCP_SMOKE_QUOTE_AMOUNT="1000000000" # raw base-coin units for base_to_quote; the DEEP_SUI base coin is DEEP (6 decimals), so 1000000000 = 1,000 DEEP
# Optional: export SUI_MCP_SMOKE_INSPECT_DIGEST="..."
# Optional: export SUI_MCP_SMOKE_INSPECT_RANDOM_LATEST="true"
# Optional: export SUI_MCP_SMOKE_FUNCTION_TARGET="0x...::module::function"
npm run build
npm run smoke:mainnet
```

The smoke script calls read-only MCP tools against mainnet:

- wallet assets;
- DeepBook orderbook;
- raw-quantity DeepBook quote;
- `read_scan_sui_account_activity` for `SUI_MCP_SMOKE_ADDRESS` with limit 5;
- `read_summarize_sui_activity_scan` for the explicit `SUI_MCP_SMOKE_ADDRESS` with limit 5.

When `SUI_MCP_SMOKE_FUNCTION_TARGET` is set to a full `package::module::function`, it also calls:

- `read_scan_sui_function_activity` for `SUI_MCP_SMOKE_ADDRESS` with limit 5;
- `read_summarize_sui_function_activity_scan` for the explicit `SUI_MCP_SMOKE_ADDRESS` with limit 5.

All four activity calls supply the address explicitly and require
`accountSource: "explicit_filter"`. The smoke checks the full address against
the returned account. It omits that address from the result file and standard
output. These calls do not use or establish saved read context.

The raw-quantity DeepBook quote smoke path does not call the display-amount quote.
It calls `read_quote_deepbook_action` with `SUI_MCP_SMOKE_QUOTE_AMOUNT`. Only the
optional account-bound review requests a display-amount quote, for
`SUI_MCP_SMOKE_SWAP_AMOUNT_DISPLAY`, directly from the read service.
Without the complete optional swap input group, account-bound transaction-material
computation is not run. The optional account-bound review smoke uses the same
producer and records its actual evidence stages and `reviewReady`; read-only
smoke success alone does not prove that stage ran, that the review was ready, or
that a wallet will accept the transaction.

Empty account or function activity pages are valid smoke outcomes. They are recorded with `rowCount: 0` and `emptyAccepted: true`.

When `SUI_MCP_SMOKE_FUNCTION_TARGET` is unset, function activity smoke is recorded as not run with `notRunReason: "missing_env"`.

The smoke result file records tool names, environment-variable presence, activity status, row counts, source method, window/order flags, persistence status, whether a function target was present, evidence-boundary metrics, and the `accountBoundSwapReview` summary described in [Optional account-bound review smoke](#optional-account-bound-review-smoke). A step is listed in `tools` only after its own response passes the smoke checks; `attemptedTools` lists every tool call that was started. The run stops at the first failed step, and the summaries of steps that passed before it stay in the failure record. When a tool returns an error, the diagnostic names the tool and includes a plain `error.kind` when available. It omits the response body.

Recorded metrics include:

- `fullDetailsReturned`;
- `compactReturned`;
- `compactBalanceChangeRowCount`;
- `compactAggregatedBalanceChangeRowCount`;
- `transactionContextCount`;
- `requestedAccountTransactionFactCount`;
- `requestedAccountTransactionFactBalanceChangeRowCount`;
- `requestedAccountEffectBalanceChangeRowCount`;
- `requestedAccountEffectTruncatedTransactionCount`;
- `requestedAccountCoinFlowCount`;
- `analysisCoinFlowCount`.

The result file does not store raw GraphQL payloads, transaction bytes, signatures, raw transaction details, or compact transaction aggregates.

Activity scan and summary smoke paths fail if full transaction details or compact transaction aggregates are returned.

It does not call DeepBook account inventory tools.

If `SUI_MCP_SMOKE_INSPECT_DIGEST` is set, it also calls `read_inspect_sui_transaction` for that digest and the smoke address.

If `SUI_MCP_SMOKE_INSPECT_RANDOM_LATEST=true` is set and `SUI_MCP_SMOKE_INSPECT_DIGEST` is unset, it samples one digest from the latest GraphQL transaction page and inspects that digest without an account argument.

It is not part of CI or `release:check`.
`SUI_MCP_SMOKE_ADDRESS` must be a 32-byte hex Sui address, for example `0x` followed by 64 hex characters.
`SUI_MCP_SMOKE_FUNCTION_TARGET` is optional. When set, it must be a full Sui function target in `package::module::function` form; package-only, package-and-module-only, bare function names, and generic/type-argument forms fail the optional function activity smoke path.
`SUI_MCP_SMOKE_INSPECT_DIGEST` is optional. Use a digest whose sender or returned balance-change owner is `SUI_MCP_SMOKE_ADDRESS` to exercise the stored digest-lookup path; otherwise the lookup can still return `ok` with `persistence.stored: false`.
`SUI_MCP_SMOKE_INSPECT_RANDOM_LATEST=true` checks current transaction-read shape without pinning a specific user address and without exercising the stored relation path.

### Optional account-bound review smoke

To include a read-only swap review, set `SUI_MCP_SMOKE_SWAP_PROTOCOL` to
`deep` and provide `SUI_MCP_SMOKE_SWAP_FROM_SYMBOL`,
`SUI_MCP_SMOKE_SWAP_TO_SYMBOL` and `SUI_MCP_SMOKE_SWAP_AMOUNT_DISPLAY` together.
A partial group is a configuration error. The last value is a display amount
such as `1` for 1 SUI, separate from the raw `SUI_MCP_SMOKE_QUOTE_AMOUNT`.
The script uses 50 bps unless you set `SUI_MCP_SMOKE_SWAP_MAX_SLIPPAGE_BPS`.

The session store and review computation use the product's runtime composition
and share one transaction material store and its evidence checks. The temporary
database supplies known-account history for that explicit address. It does not create a current
wallet connection, saved read context or proof of ownership. This check can
involve mainnet simulation but never wallet pairing, signing or submission.

Check the timestamped JSON result file. The top-level `ok` describes
the whole run. For example, if a later activity read fails, the command exits
with code 1 and records `ok: false` while retaining the earlier review result.

Read `accountBoundSwapReview.status` to see how far the review got.

- `not_reached` means an earlier step failed. `not_run` means the optional input group was absent.
- `completed` means storage and verified read-back agreed. Check `reviewReady` at `readBackAt`. A blocked or refresh-required review has `reviewReady: false`.
- `failed` includes the review error category. For `review_verification_failed`, check `verificationStage` and, if present, `materialDeadlineReached`. An elapsed deadline alone cannot explain a failed check.

Readiness at that time grants no approval or signing authority. See the
[smoke report fields and failure examples](UTILITY_INDEX.md#optional-account-bound-review-smoke).

## Troubleshooting

### Global installation permission error

If npm reports `EACCES` while writing its global installation directory, use a Node version manager or select a user-writable npm prefix as described in [npm's global installation permission guidance](https://docs.npmjs.com/resolving-eacces-permissions-errors-when-installing-packages-globally). Retry the exact-version install, then ensure the app can find the executable. The [npx configuration](#download-on-demand-npx) is also available for a published version. Running Sui MCP requires only your ordinary user account.

### Command not found

If the app reports that `sui-mcp` cannot be found, fully reopen it after installing Node.js and the package. Apps must be able to find Node.js and npm's global executables in their `PATH` (the list of folders used to locate commands).

Find the installed executable in a terminal:

```sh
# macOS / Linux
command -v sui-mcp
```

```powershell
# Windows PowerShell
where.exe sui-mcp
```

If no path is returned, check `npm list -g @zktx.io/sui-mcp --depth=0` in the Node/npm environment used for installation. If the terminal finds it but the app does not, use the returned absolute executable path as the registration's `command` and ensure the app can also find Node.js. This is an environment repair, not a required custom installation location. See [npm's executable location rules](https://docs.npmjs.com/cli/v11/configuring-npm/folders#executables).

On native Windows, if the app cannot launch the npm command shim directly, use `cmd /c`. Inside a JSON server entry, use:

```json
{
  "command": "cmd",
  "args": ["/c", "sui-mcp"]
}
```

The corresponding Codex table is:

```toml
[mcp_servers.sui-mcp]
command = "cmd"
args = ["/c", "sui-mcp"]
```

If another package owns the global `sui-mcp` command, use the scoped, exact-version [npx alternative](#download-on-demand-npx) instead. Confirm the package identity through `read_get_server_status`; the executable name alone is not proof of which package is running.

### Server does not appear in the client

- Confirm the registration uses the configuration format and file location for your app, and that its server entry is enabled.
- For the global npm install, follow [Command not found](#command-not-found) if the app cannot launch the executable. No source build is needed.
- Only for a developer checkout, confirm the command uses the absolute built file path and that `npm run build` completed after source changes.
- Restart the MCP client so it relaunches the stdio process.
- Read the app's MCP error or server stderr to distinguish a missing executable from a runtime startup failure.
- For Claude Desktop, check the MCP logs under `~/Library/Logs/Claude` or `%APPDATA%\Claude\logs`.

### Runtime exits on startup

A bootstrap failure exits with code 1 and a `fatal runtime error` diagnostic on
stderr, including a safe stage and reason. An MCP initialization response alone
does not mean backend startup succeeded. An app may show only `Server
disconnected` or `Transport closed`; read its MCP server log for the diagnostic
reason. A foreign or incompatible port owner,
private data ownership/permission failure, and mainnet endpoint failure are
reported separately. Use the same installed runtime and configuration in all
clients; the runtime does not replace an incompatible listener automatically.
Normal client input closure exits with code 0 after cleanup. SIGINT/SIGTERM keep
codes 130/143. Cleanup failure is reported and makes a normal closure fail; it
cannot erase an earlier fatal or signal exit. SDK service unavailability is a
separate condition and does not by itself shut down the parent read service.

- If the reason says the review port is held by a foreign or incompatible runtime, identify the process using that port. If it is an older Sui MCP instance, disable its MCP connection or fully quit the app that owns it, then reopen the participating apps with the same package release, data directory and port. Closing a window alone may not stop that instance. If another application owns the port, use an available shared port in all participating Sui MCP clients. Do not delete local data or assign a different port to each app to bypass the conflict.
- If a stored custom endpoint fails, [recover the endpoint through the app registration](#recover-a-failed-endpoint).
- For a gRPC override, check the scheme, host and explicit port. For GraphQL, use HTTPS and retain the service path. See [endpoint rules](#local-settings).
- If the startup chain identifier guard fails, use a Sui mainnet gRPC endpoint. If a Sui activity tool fails its GraphQL chain identifier guard, use a Sui mainnet GraphQL endpoint.
- If the reason says `Local database format does not match this runtime`, use [Database format mismatch](#database-format-mismatch).

### Database format mismatch

The startup error `Local database format does not match this runtime` means Sui MCP refused to open the database before writing to it. The folder has a different format or schema from the runtime you launched. Published 0.10.2 expects `sui-mcp.local-data.3`, and the Predict-enabled source checkout expects `sui-mcp.local-data.7`. The old database and its committed records are unchanged, and reinstalling the package leaves them in place. There is no conversion or partial import.

An empty tool list by itself does not show this cause. Use the startup error to confirm it.

1. In the previous installation, resolve outstanding wallet requests and recheck any unconfirmed submission by its original digest. This version cannot read or finish that work. Then stop Sui MCP in every participating app and wait for the shared backend to exit.
2. Locate the **old Sui MCP data folder**. If the old installation used `SUI_MCP_DATA_DIR`, that setting identifies the folder. Otherwise use your platform’s default:

   | Platform | Default Sui MCP data folder |
   | --- | --- |
   | macOS | `~/Library/Application Support/sui-mcp` |
   | Windows | `%APPDATA%\sui-mcp` |
   | Linux | `$XDG_DATA_HOME/sui-mcp`, or `~/.local/share/sui-mcp` when `XDG_DATA_HOME` is unset |

3. Choose what happens to the old records:
   - **Keep them:** Move or rename the entire old folder to an unused location. Keeping it together preserves the database, its companion files and backups for use with a compatible Sui MCP release. To leave it exactly where it is, set the [optional per-app data path](#updating-an-existing-sui-mcp-installation) to the same empty directory in every app instead. A backup in another format cannot be imported.
   - **Discard them:** Delete only that old Sui MCP folder. This removes its activity history, saved cards, addresses, network and endpoint settings, WalletConnect sessions and keys, and backups stored inside it. An agent may delete it only when the user explicitly chooses to discard those records.
4. Reopen the apps with the same data path and review port. Sui MCP creates a fresh database automatically. Existing default registrations need no edits if you moved or deleted the old folder.
5. Ask for the [running package and version](#1-confirm-the-running-server) in each app. Wallet-dependent features require a new connection in the fresh profile.

Deleting local files does not reverse blockchain transactions or remove a
pairing still shown in your wallet app. Remove an unwanted pairing in the wallet
itself. Do not resend a transaction to reconstruct local history. Backups stored
outside the deleted folder remain untouched, and incompatible backups still
cannot be imported.

### Tool calls return `active_account_not_set`

For tools with an `account` input, provide an explicit Sui address in chat. DeepBook account inventory has no address input and needs the current connected Sui address. When a new connection is wanted:

1. Open a Connect card using `session_open_wallet_connection_card` with empty input.
2. The card prepares the QR after confirming current state.
3. Scan it and approve the Sui mainnet connection in your wallet.
4. Read or wait on that `cardId`, then inspect current addresses through `session_get_interaction_status`. See [Session Tools](MCP_TOOLS.md#session-tools) for exact-operation reads and [Wallet Connection](WALLET_CONNECTION.md#one-connection-fixed-addresses) for fixed network results.
5. Confirm connection availability with `session_get_interaction_status`. Stored read context alone is not sufficient for current asset reads. If Settings cleared the read address, that does not mean the wallet disconnected; the same connection does not automatically restore the address.

If the user supplied a specific Sui address for `read_summarize_wallet_assets` or `read_classify_wallet_assets`, pass that address as `account` instead of creating a wallet connection session.

### NPM command returns 404

A 404 means the requested package or version could not be retrieved from the
selected registry. Confirm the exact name and version, for example with
`npm view @zktx.io/sui-mcp@0.10.2 version --registry=https://registry.npmjs.org`.
A new version may not have been published or become visible yet; a mistyped name
or an alternate/private registry can also explain the response. Check the
publication result and registry configuration before retrying. Do not assume
that the package exists solely because a local checkout builds successfully.
Developer Checkout Setup or `npm run release:check` can test local changes;
neither substitutes for public publication.

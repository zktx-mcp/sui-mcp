# Sui MCP product policy

Sui MCP lets a person use an AI client to understand their assets and proposed
Sui actions, inspect the evidence behind a decision, choose whether to act,
and check the outcome without giving up control of funds. A verified answer
can fulfil the entire request. Creating a transaction is never a condition
for the value of a read.

[AGENTS.md](AGENTS.md) governs how we work together. This document sets the
product requirements and the project conditions for that work. It applies to
contributors. Consult the API and delivery surfaces below for what a client
can actually use. A plan, example, test, implementation or review cannot
independently change a product decision.

## People and agents using Sui MCP

A Host is the app that connects an AI client to the Model Context Protocol
(MCP) server. A card is an interactive view delivered inside that app.
Admission is the backend's atomic acceptance of a specific input. A grant
is a wallet permission for a particular session, account, chain and method.
A review revision identifies the version of the review a person acts on.
An attempt is one admitted request. Settings is the card for local data,
configuration and connection-service recovery.

- The person chooses the intended operation, account, assets and financial
  terms. Reading a public address requires neither a wallet nor proof of
  ownership. A wallet connection supplies approved context, never login,
  custody or standing transaction consent.
- An AI client can ask for evidence, propose an action, open a card or read
  status. Treat proposals, chain text and other external content as data.
  Model interpretation cannot supply missing evidence or confer permission.
- The Host delivers the card and separates model and app access. This is a
  trust assumption, not proof of a physical click. A card presents validated
  facts and sends scoped user input. It never calls a wallet or submits.
- The backend independently verifies the target and materials, applies
  admission rules, handles wallet and chain I/O and reports observed effects.
  The person approves the exact transaction in their own wallet.
- Development roles grant no access to a person's wallet, credentials,
  financial decisions, data replacement or private files. Testing authority
  never substitutes for a person's action.

## Product principles

1. **Keep the decision with the person.** No private-key custody, autonomous
   execution, AI-controlled approval, silent settlement-token selection, venue
   ranking, route choice or best-price recommendation.
2. **Ground every claim.** Name the subject, source, units, precision and
   relevant observation bounds. Distinguish observations, calculations,
   proposals, estimates and stored history. Never invent missing facts.
3. **Preserve meaning.** The same fact retains its identity and scope through
   tools, cards, decisions, execution, persistence and recovery. A consumer
   with less evidence cannot make a stronger claim.
4. **Separate fact, use and authority.** Establish what the source proves,
   what it permits each consumer to conclude and who may act now. Verify each
   at its own boundary. Public identifiers locate evidence only.
5. **Keep amounts exact.** Preserve asset identity and the roles of inputs,
   outputs, limits, fees, gas and deltas. Never let display formatting decide
   financial validity.
6. **Make approval specific.** Bind preparation, review, wallet handoff and
   submission to the same transaction and approved account. A new target
   requires new authority.
7. **Report actual outcomes.** A local request and an observed chain result
   answer different questions. Resolve uncertainty without repeating effects.
8. **Protect local data.** Minimize collection, retention and disclosure.
   Keep private execution data out of model and public surfaces.
9. **Preserve legitimate use.** Limit each uncertain conclusion or action
   to the evidence it requires. Keep independently verified facts available
   and provide a valid next action where one exists.
10. **Make the result understandable.** A person and an AI client should
    be able to tell what happened, what remains unknown and what decision
    belongs to the person from the surfaces available to each.
11. **Extend by contract.** Share protocol-neutral responsibilities. Express
    adapter-specific requirements without making one implementation the rule.
12. **Use capabilities consistently.** Equivalent verified functions have
    the same authority and recovery rules across Hosts.
13. **Keep safeguards proportionate.** Protect against reachable failures
    and misuse at actual trust boundaries. Require evidence before adding
    new machinery. Never mask a broken promise by rejecting valid requests.
14. **Keep decisions maintainable.** Preserve one owner for each judgment.
    Make alternate implementations, storage and consumers accountable to it.

### Deciding tradeoffs

Reject options that violate user authority, truthful and exact financial
evidence, the prohibition on unauthorized effects, confidentiality or
protection against unauthorized data loss. Among options satisfying these
constraints and the agreed requirements, compare in order. A later criterion
breaks a tie only.

1. Can the person accomplish the intended supported task correctly?
2. Can both the person and the AI understand the facts, limits and outcome?
3. Does normal use remain reliable, including recovery from interruption?
4. Which option improves usability, accessibility and consistency?
5. Which is easier to maintain, extend and operate?

For unresolved choices or a conflict among mandatory conditions, bring the
specific situation, evidence, alternatives and costs to the owner under
AGENTS.md §2. Explain which user outcome is constrained. Do not implement
a new product rule by default or widen permissions to remove a blocker.

## Architecture and evidence

Preserve evidence and answer quality, adapter breadth and the trustworthiness
of execution. Prefer an improvement serving several of these aims when the
current goal needs it and the higher priorities are met.

The server is local-first. Stdio clients reach a shared authenticated
loopback backend that owns the live database and wallet service. External
reads and wallet communication still reach other services. Make the source
and exposure clear. Keep privileged decisions in the backend.

| Question | Authority and limits |
|---|---|
| What did the person request? | Explicit choices and the accepted target. The model may propose an interpretation. Resolve material ambiguity with the person. |
| Which source supports a claim? | Verify the actual chain, asset and observation scope. Distinguish registry metadata, indexed reads, simulations, local records and independent chain effects. |
| Can this fact support this use? | Domain validation at the point of use. The [adapter contract](docs/SIGNABLE_ADAPTER_CONTRACT.md) separates evidence requirements from consumer requirements. |
| May an effect start? | Current eligibility and atomic admission for the bound operation. An observed revocation can stop work even before its record is durable. Only a positive current grant can authorize it. |
| What persisted? | Committed state of this operation. Preserve outstanding local obligations until their exact disposition is established. A callback or a nested write alone proves no commit. |
| What executed? | An independently verified chain outcome for that transaction. Local requests, wallet responses and submission acknowledgements alone cannot establish it. |

### Current product scope

Financial activity is Sui mainnet only. WalletConnect is the sole connection
and signing transport. One current connection fixes one address per approved
mainnet (Sui, Ethereum or Solana). Settings selects the next connection's
networks, initially Sui. Changing wallet, address or network scope requires
disconnection and a new connection. Address history grants no active context.
Other-chain addresses confer no asset reads, bridge, signing or execution.
Do not retarget a prepared review on reconnection.

External payment and action proposals remain untrusted, non-signable review
context. They create no executable material or payment capability. Supporting
execution would require a separate product decision, independent mainnet
resolution and building or verifying material inside Sui MCP before any
wallet request. Keep unsupported actions clearly unsupported. Do not add
unimplemented intent types or frame the product around competitions,
event tracks, prizes or judging.

### DeepBook Predict

A round is a one-minute BTC/USD market identified by its market ID and
expiry. A real Predict game groups a person's orders, limits and results
across rounds and revisions. Keep game state separate from a chat, browser
view, wallet session and Host schedule.

- **Public observation.** Allow wallet-free snapshots and, on explicit
  request, a local view in the Host's built-in browser. Distinguish the
  market read from the shared stream of verified BTC spot observations.
  Mark gaps and stale data. History can span rounds and periods without a
  market. Keep references, entry conditions, deadlines and fills tied to
  their own round. Neither interpolation nor a countdown supplies evidence.
  Only recorded settlement above the reference gives UP. Equality or a
  lower settlement gives DOWN. Estimates establish neither odds nor payment.
- **Virtual play.** A virtual Predict game is a wallet-free simulation in
  ordinary chat using virtual USDC and actual mainnet markets, quotes and
  fees. It requires no project folder. Never invent prices, liquidity or
  results. Label fills, balances and performance as virtual. Never convert
  play into real approvals, orders, deposits or withdrawals. The simulation
  excludes queue execution, market impact, gas and actual payments.
  - Require the person's explicit principal, allowed principal loss and
    per-round maximum. Check the selected market's entry conditions and
    deadline at decision time. Allow at most one confirmed UP or DOWN fill
    per game and round. Reject late entries and entries without a current
    public estimate for that side. Never move a choice to another round.
  - Enforce the round maximum, available virtual balance and remaining loss
    capacity separately. Reserve the estimated cost including fees for
    unresolved fills. Remaining capacity is allowed loss plus settled virtual
    net less outstanding risk, floored at zero. Settled gains can be reused.
  - Apply only the original market's official settlement, once per fill.
    The live MCP session automatically checks unresolved fills after expiry
    with bounded retry frequency, independent of chat calls and viewing.
    Keep the outcome unresolved and the cost reserved on delay or failed
    verification. Ending a game permanently stops new entries. Automatic
    and explicit settlement checks continue in the same session, including
    for the final fill.
  - Include the stored game snapshot on every successful virtual wait reply.
    Never delay a market decision for settlement or wake the AI for a result.
    Count all settled fills for wins, losses, win rate and net. Count consecutive
    wins in expiry order up to the first unresolved fill and recalculate when
    it settles. Skipping or refusing an entry creates no fill.
  - Keep game state and control in the originating MCP session, separate
    from real records and backups. On explicit request, allow read-only
    viewing of that game in the local chart. Anyone on the same machine
    with the exact URL can watch while the backend session holds the game.
    The URL gives no access to other games or real account data. Explain
    that the session can end before the chat and that reconnecting cannot
    recover even pending rounds.

**Optional Predict simulation workspace.** On request the person's agent
installs or updates the workspace in their opened project using the running
server's workspace resource and authorized project file operations. Keep
project writes outside the MCP backend. The root orientation locates the
files in new conversations. Keep it separate from contributor instructions.
Preserve existing documents, personal files and unrelated content. Compare
managed content before use and obtain explicit approval for differences
before replacing it. A package update alone never changes a project.

Codex and Claude Code explicitly read the root `AGENTS.md` orientation
and one shared management skill under `skills/system/`. Require both
managed texts to match and `skills/user/predict/` to exist before any
strategy or record operation, including after setup in the same request.
Keep one original per personal strategy there. Supply no default strategy.
Support creating, listing, inspecting, editing, copying, deleting, running,
evaluating and improving strategies through that skill. Select by natural
language without individual app registration. When the person selects one
strategy, read and apply only that personal strategy. Use multiple strategies
only as explicitly requested. Clarify ambiguity and retain mandatory runtime
guidance and safety rules. Workspace strategies are for simulation only.

Save virtual records as Markdown only on request. Create `records/predict/`
on the first requested save if needed. Allow later conversations
to use saved observations for evaluation and improvement. Distinguish the
rules used, source, observation time, game, round, units and gaps from
current verification. Records never restore a game or confer authority.

The following rules govern real Predict games and account access.

- **Personal viewing.** Require the current connection and saved Sui read
  address plus temporary, screen-specific permission confirmed in Settings.
  Keep the browser verifier and challenge out of chat and URLs. Recheck
  permission on private reads and hide private data on visibility loss.
  The page can prepare requests for chat. It cannot change a game, place
  orders, request signatures or initiate payment checks.
- **Funds and limits.** Separate wallet balances, available Predict USDC,
  delegated access, observed queue exposure and local limits. Require one
  Review selection and wallet approval per exact funding transaction.
  Support account creation alone,
  creation with an initial deposit in one transaction, deposits to an
  existing account and withdrawals to the connected owner. Settings confirms
  the game’s principal, allowed loss, retained USDC and any spending limits. This moves no funds
  and cannot constrain another app. Reserve unresolved risk at admission.
  Across revisions, remaining loss capacity is allowed loss plus confirmed
  net less outstanding risk, floored at zero. Enforce available funds after
  retention and any order and round caps separately, including fees and
  both directions. A game change stops pending approvals. Stopping allows
  explicit resumption. Ending is permanent. Neither cancels submitted orders.
- **Orders.** Bind the game revision, account, market, expiry, reference,
  direction, fee-inclusive USDC limit, fee cap, retained balance, pricing
  cutoff and conditional payout floor to the reviewed terms. Apply the
  tolerance to the quoted gross winning payout. A losing fill can pay
  zero and a refund can retain a fee. Account for SUI gas separately.
  Check current eligibility again at admission. Never roll an order forward.
- **Recurring proposals.** Direct orders require no schedule. For recurring
  choices, confirm the person's rules and delegated discretion in Settings.
  Require the original conversation, current game revision and connection.
  The Host separately verifies the authorized schedule at UTC minute
  openings and its continued scope on each wake. Suspend choices on
  uncertainty. Preserve one strategy decision per game and expiry, including
  skips and closure reasons. Never replace a closed proposal or convert it
  to a direct order. Each order requires individual approval. Stop the
  matching schedule separately. Restart cannot renew authority.
- **Results.** Distinguish chain execution, enqueue, fill, refund, market
  outcome and attributable payment. Check the original attempt for late
  payment. Report confirmed USDC net only for the selected game and its
  rounds, including terminal returns before parking. Keep parked funds at
  risk until delivered. Preserve coverage limits, unknowns, and separate
  gas. Stored results cannot prove chat delivery. Restored games and orders
  are history only. Exclude viewing grants and live strategy bindings from
  backups.

### Intent and financial evidence

Resolve supported natural-language asset groups from the pinned registry
without forcing users to speak in raw amounts or contract names. Require
`read_get_server_status` in runtime-facing guidance before USD-denominated
coverage, balance-total or shortfall answers. The [answer playbook](docs/AGENT_BEHAVIOR.md)
requires the current evidence policy and the relevant tools. Each evidence response must still explain its own facts
and limits without borrowing meaning from the status response. Expose the supported group,
required choices and response-local basis for the answer. No USDC, USDT
or other settlement asset is fiat USD, a bank cash-out amount or evidence
of a peg. Fiat cash-out, general P&L, tax and cost-basis support require a separate
product decision and are outside current and immediate review scope.

A quote alone cannot establish payment coverage, shortfall, funding,
route support, final minimum output, price impact, slippage, execution or
signing readiness. Any such claim needs independent supporting evidence
in the same response from a reviewed implementation. Never combine unrelated
quotes to manufacture it.

### Markets and adapters

Sui MCP uses protocol-agnostic adapter contracts. Extensibility across Sui
DeFi protocols remains a core product boundary. DeepBook is the current concrete
protocol surface. It provides scoped conversion, price, orderbook,
account inventory, swap review and Predict evidence. Concrete tools, SDK calls, registry
fields, and implemented adapter details may name DeepBook. Product-level plans
and new evidence producer work must still use shared adapter contracts;
a single installed adapter must not turn shared code into a custom-only path.
Wallet and Sui balance reads describe held assets. DeepBook facts must not become
route choice, liquidity readiness, price-impact claims, funding readiness,
payment readiness, best-price advice, or signing readiness unless response-local
fields explicitly support those conclusions.

Do not introduce names of other DeFi protocols into public docs, runtime
guidance, MCP resources, roadmap labels, or product copy during development
unless there is an approved concrete implementation or support decision for that
protocol. Use generic terms such as "protocol adapter", "first swap adapter",
"supported action adapter", or "account-bound swap review" until a protocol is
actually implemented or explicitly approved. DeepBook is a current exception
because it is implemented, but it must not become a custom-only design shortcut.

The activity classifier's `compact.protocolMatches` records scoped matches.
Existing transaction-activity classifier research notes may name protocols only
inside that implemented `compact.protocolMatches` evidence boundary. Those names
must not be copied into runtime guidance, MCP resources, roadmap labels, product
copy, adapter plans, route support, wallet inventory support, transaction
building, signing readiness, or execution claims without a separate approved
implementation or support decision.

Prefer read-only coverage first. When several adapters support the same action, ask the user to choose. Never infer support from a research note or a registry entry.

## Numeric, Financial, And Protocol Honesty

Numeric and unit safety:

- Treat raw token amounts, display amounts, decimals, slippage, bps, quote
  quantities, min-out values, gas, and balance deltas as safety-critical data.
- Do not infer token decimals from token symbols, memory, UI convention, or
  common ecosystem defaults. Use a verified source of truth such as pinned SDK
  metadata or verified mainnet onchain metadata.
- Keep raw amounts as integer strings or `BigInt` values. Do not use floating
  point `number` arithmetic for token balances or signable quantities.
- Keep display amounts presentation-only and label them as display data. Do not
  feed display strings back into signing, quoting, or review-time simulation
  without an explicit raw conversion step.
- Formatting may strip trailing fractional zeros for readability, but it must
  not use exponent notation or silently round away raw precision.

Financial and protocol honesty:

- Treat every balance, quote, fee, rebate, stake, locked amount, price, route
  quantity, and derived value as financial information. It must have a clear
  source, unit, precision boundary, and product meaning.
- Derived numbers must be honest about how they were produced. Do not hide
  rounding, precision loss, simulation assumptions, registry lookups,
  display-only conversion, cache age, or unavailable raw amounts.
- Separate raw integers, display amounts, simulated values, indicative quotes,
  cached registry metadata, and live onchain state in types, docs, and
  user-facing explanations.
- Use protocol terms as the protocol defines them. For DeepBook and future DeFi
  integrations, prefer the pinned SDK source, official protocol documentation,
  verified smart contract source, or mainnet onchain evidence over invented
  wording.
- Do not rename, reinterpret, or simplify protocol concepts in a way that
  changes their meaning.
- If a protocol, SDK, or contract source does not define a term, quantity,
  status, or behavior clearly enough, mark it as unsupported, unavailable, or
  requiring verification. Do not fill the gap with imagination or confident
  prose.

## Network Policy

Product specs, public docs, UX copy, product-facing AI/tool responses,
registries, and signable actions are mainnet-only.

Allowed as product functionality:

- mainnet packages;
- mainnet token types;
- mainnet pools or markets;
- mainnet execution data.

Not allowed as product functionality:

- testnet-only actions;
- planned-mainnet actions;
- faucet-only assets;
- fake liquidity;
- demo-only flows.

Internal experiments may use testnet, but they must not appear in product docs,
registries, UX copy, product-facing AI/tool responses, or supported-action
lists. Agents may discuss testnet or WIP surfaces only as unsupported internal
context or direct analysis, never as available product functionality.

Do not silently substitute mainnet assets, pools, package IDs, or protocol
objects. Resolved assets, pools, packages, and functions must be shown
explicitly in the review layer.

Mainnet guards must verify both declared network configuration and the actual
connected chain identifier. Do not rely on a string literal such as
`network: "mainnet"` alone.

## Registry And Generated Files

- Markdown files are explanatory references for AI and humans.
- JSON registries are local policy, allowlists, aliases, and known metadata.
- Prefer official SDKs, official RPC endpoints, official deployment registries,
  or direct mainnet onchain inspection for live state.
- Do not treat local JSON as live liquidity, live balances, live quotes, or
  final execution truth.
- Generated registry files should include generation source, network, timestamp,
  and generator script when practical.
- Do not hand-edit generated files unless they are explicitly marked as manual.
- If generated registry data changes, update related docs or state why no doc
  change is needed.

## SDK And CLI Source Of Truth

Code must use the pinned SDK and verified mainnet sources before introducing
local logic:

- DeepBook mainnet asset and pool metadata comes from `@mysten/deepbook-v3`
  `mainnetCoins` and `mainnetPools`.
- Display-to-raw conversions use pinned Sui SDK utilities such as `parseToUnits`
  and `parseToMist` when applicable.
- Wallet coin balances come from Sui SDK `client.core.listBalances`.
- DeepBook quote evidence comes from the pinned DeepBook SDK quote path or the
  existing SDK-backed simulation adapter.
- Do not reimplement SDK registries, parsers, quote APIs, or protocol math under
  local helper names when the pinned SDK already owns that source of truth.
- Sui CLI can be used only as read-only/debug verification evidence through
  reviewed allowlisted utilities. It is not runtime authority,
  transaction-building input, signing material, signing readiness, or wallet
  authorization evidence.

## Review, wallet approval and execution

Avoid language that implies absolute safety. A review explains the proposed effects before authorization. It cannot
guarantee safety or execution. Require deterministic checks, never opaque
AI risk scores. Preserve the public state enums when changing labels.
Use `Ready for your review`, `Review needs updating` and `Review blocked`
to describe review information only.

1. Independently construct or verify the account-bound transaction inside
   the backend. Bind the exact material, digest, ownership, applicable quote and policy,
   human-readable facts, programmable transaction block (PTB) visualization
   and simulation to the review. Preserve both supported DeepBook swap
   directions and their funding checks.
2. Require explicit user selection on the current permitted app card.
   Atomically admit an attempt for the selected account, connection,
   review revision, plan and digest before requesting a signature. Ordinary
   model-facing tools and review-session replies never authorize execution.
3. Ask the wallet to sign only that transaction. Verify returned bytes by
   digest and verify the signature against the admitted signer. Recheck
   current network, wallet session, grant, deadlines, interruption and
   target at the required steps. Consume submission authority once.
   Keep executable transaction bytes and signatures exclusively within
   the private backend and connected wallet, with only the following
   disclosures by the backend to the configured Sui node. The node may
   receive transaction bytes for simulation, the transaction and
   signature for submission, and for zkLogin verification the bytes,
   corresponding signature and address per signing zkLogin member.
   Only the private backend may send signing material to the wallet.
   Check ordinary signatures locally. Never expose executable bytes or
   signatures in model responses, card display state, public backups or logs.
4. The backend checks Sui mainnet before submitting at most once.
   Only independently read chain effects establish execution success or
   failure. If the reply is lost, read the same digest.
   Never infer chain failure from a stop, timeout or missing result.
   Reopening, reconnecting and recovery cannot renew an approval.

### Plans and review state

Keep account-independent planning separate from account-bound review.

- `ActionPlan` describes proposed terms independently of wallet verification.
  Constructing a proposal requires no assumption about a wallet. Opening a
  transaction Review requires a usable current Sui account and fixes its
  connection before preparation. External proposals stay non-signable.
- `ReviewState`: wallet/account-bound verification result.
- Adapters that need original user intent captured for local activity analysis
  should put the sanitized intent object at `ActionPlan.adapterData.requestedIntent`.
- Adapter data and review evidence must never include session tokens, token
  hashes, URL fragment tokens, private keys, transaction bytes, signatures,
  seeds, or mnemonics.
- Do not put wallet-specific checks such as balances, gas result, transaction
  simulation result, or before/after balances into account-independent plans.
- Do not assume wallet balances, gas availability, or coin selection before
  wallet connection.
- Recompute account-bound checks after wallet connection in the review layer.
- Use full transaction simulation for review-time effects, gas, object changes,
  and balance changes.
- For Sui SDK v2 code, review-time simulation uses the public Sui gRPC
  `transactionExecutionService.simulateTransaction` with `checks: ENABLED`
  and `doGasSelection: true`. Send the stored transaction BCS and require
  identical returned BCS and an effects digest matching the stored material.
  Mock-gas simulation and rewritten transactions are not review evidence.
- Treat dev-inspection/debug simulation as separate from review-time transaction
  simulation; do not present debug inspection as signing readiness.

## Session Store Rule

For the current implementation, the MCP layer and review layer must share the
same authoritative session store.

The shared runtime uses SQLite as the authoritative source for card and live
session state. Store methods commit admission, revision changes and results;
MCP, HTTP and View consumers do not keep independent copies of that state.
In-memory fixtures may model external dependencies in tests, but do not prove
SQLite admission, rollback or restart guarantees. Frame recreation and chat
navigation are not state transitions.

Execution results belong to an exact `reviewSessionId` and `attemptId`. A
review explicitly references its current attempt, and earlier attempts remain
readable history. Do not use ambiguous global "latest result" semantics.

Card permissions are short-lived, scoped to the card and target, and carried
only in host UI metadata. Reads never create approval, pairing or a signature
request. Frame recreation is not an input transition. Its state read may
reconcile existing deadlines and wallet records without starting a new
operation. Only the backend owns admission, request deadlines and chain
observation. Settings permissions remain in UI metadata and scoped app-only inputs, never URLs, model responses or logs. File bytes use only app-only file-transfer inputs/UI metadata. Same-operation cleanup and verification of an existing backup may resume without reapplying data, creating a backup or restarting the SDK.

Required invariants:

- Store methods own state transitions. HTTP and MCP layers should map store
  results and errors, not reimplement transition rules.
- Public status fields must be derived through shared mapping code. Do not
  hand-map equivalent status concepts separately in HTTP and MCP.
- Idempotency checks must compare all identity fields needed for correctness,
  such as `reviewSessionId`, `planId`, status, and `txDigest`.
- A successful state-changing response must reflect the state actually stored
  after the operation.
- Do not leak session or domain details before token validation. After token
  validation succeeds, lifecycle and domain errors should be specific unless a
  different security decision is documented in code or tests.

## Hosts, cards and local operations

Use verified function capabilities and actual protocol results across Hosts.
A Host capability never grants user or card authorization.
Normalize equivalent response formats once. Missing advertisement proves
non-support only where the contract requires it. Exact method-not-found
applies only to that method and connection. Distinguish cancellation,
permission denial, invalid input, timeout and uncertain delivery. Never
cache a Host-wide verdict by application name. Agree on a fallback's
effect, result, destination, handoff, lifetime and cleanup before use. Do not silently
change destinations or repeat a possibly delivered effect.

Apply settings, replace data or restart the connection service only on
explicit confirmation with current app permission, operation, target and
revision. Ordinary MCP access may read settings or open the card. No URL
or HTTP mutation fallback. Follow [Frontend Policy](docs/FRONTEND_POLICY.md)
for card delivery, accessibility, display and recovery.

## Local data, resources and compatibility

Retain only the local records required for the supported purpose. Activity
lookups are bounded and user-requested. No background history index or
complete-wallet claims. Distinguish chain reads from stored observations
and historical approval from current eligibility. Validate backups as
untrusted input before replacement. Check the preview against current state,
protect unsettled work and preserve existing data on rejection or rollback.
A backup excludes private sessions, credentials, permissions and executable
material. Restored facts confer no active connection or execution authority.

Open only compatible databases and accept supported backup formats. Leave
incompatible data untouched. Never silently repair, migrate or reset it.
Before a breaking change, establish actual supported readers, persisted
data and external contracts. Agree protection, compatibility and recovery
with the owner. Preserve supported contract coverage, identity, precision,
authority and records, including the ability to identify unresolved
transactions. Internal representation or dependency changes do not authorize
a loss of supported behavior. Preserve previous guarantees unless explicitly
changed. See the [storage contract](docs/LOCAL_DB_ARCHITECTURE.md) for
accepted formats and the dependency policy below for release versioning.

Use bounded waits suited to the operation. A deadline constrains eligibility
or observation under its contract. A timeout cannot establish delivery,
non-delivery or outcome. Use domain inputs and observed effects for tests,
never elapsed duration as a proxy for correctness.

## Review Server Safety

- Bind the local review server to `127.0.0.1`.
- Use a dynamic port unless a fixed port is explicitly required. The shared
  backend requires one agreed port across participating apps (default 8765).
  Authenticate the owner and match the data format and configuration before
  joining. Never replace an incompatible listener automatically.
- Implement Host and Origin checks in the review server itself.
- Do not treat Host or Origin checks as authentication. Private MCP/control
  routes require their runtime credential; internal app actions must validate
  their scoped UI permission and stored target/revision. Settings has no public
  URL or HTTP mutation fallback.
- Do not use MCP SDK host validation helpers as a substitute for review server
  authentication.

## MCP Tool Safety

- Tool names, descriptions, and schemas must be concise, literal, and
  instruction-free.
- Use MCP-compatible `domain_verb_object` tool names, such as
  `read_list_deepbook_pools`, without an additional product prefix. The verb
  describes the actual effect: `get` reads one result, `list` reads a collection,
  `inspect` analyzes evidence, `quote` estimates an exchange, `start` begins a
  workflow, and `cancel` cancels it. Use `create`, `open`, `wait`, `submit` or
  `act` when they accurately describe the existing contract. Names do not grant
  authority or imply read-only, idempotent, signing-ready or safe behavior.
- Keep product names and technical identities separate. User-facing product
  copy uses the official display name; repository, executable, MCP server and
  default connection registration use the lowercase kebab-case project ID.
  Card titles describe their purpose without repeating the product name.
- Product-owned environment variables use the project ID in uppercase with
  underscores, followed by `_` and an `UPPER_SNAKE_CASE` role suffix. For Sui
  MCP the prefix is `SUI_MCP_`. Product capability IDs use `domain.member`,
  error and state codes use `snake_case`, JSON and TypeScript fields use
  `lowerCamelCase`, and CLI options and HTTP path segments use `kebab-case`.
  External wire formats, stored DB/backup fields and URIs, authentication
  labels, chain IDs and SDK-owned names retain their owning contracts.
- Replace product-owned names and their direct consumers together. Do not add
  compatibility aliases, old-key detection, migrations, name translators or
  a naming-specific schema framework. Preserve data, credentials and existing
  input, authorization and integrity checks.
- Do not include hidden instructions, prompt-like text, policy text, or
  model-behavior requests in tool descriptions.
- Do not expose arbitrary shell execution, arbitrary Move calls, arbitrary
  package calls, or private-key handling.
- Prefer purpose-specific tools with explicit schemas over broad free-form
  tools.
- Validate tool inputs and outputs at the MCP server boundary.
- Review whether tool authority expanded whenever a tool schema or description
  changes.
- Settings tools are card gateways. They may create an internal Settings card
  or read current settings. They must not mutate settings directly,
  execute transactions, sign, create custody, or produce signing material.
- For stdio MCP servers, stdout is reserved for valid MCP JSON-RPC messages.
  Send logs to stderr or a file. Do not use `console.log` in stdio server code.
- Successful MCP tool output should use `structuredContent` plus a text JSON
  fallback when the SDK supports structured output. MCP error responses use
  `isError: true` with a text JSON fallback because the pinned SDK skips
  output-schema validation for error results.

## MCP API Response Clarity

The response-local `userAnswerUse` guide identifies permitted claims,
conditions, diagnostic fields and follow-ups. A work label or a feature
name never replaces these conditions.

Design and review MCP API responses as standalone evidence.

Assume a connected AI client, coding agent, reviewer, or human operator may see
one tool response without reading the rest of the repository, prior chat, or
another tool response.

Every public MCP response shape should make these points clear from that
response alone:

- what question or operation this response can support;
- what source produced the facts, including network, SDK, transport, snapshot
  time, and unit source when relevant;
- which returned fields may be used in a user-facing answer;
- which returned fields are diagnostic, price-only, display-only, or otherwise
  not answer amounts;
- which claims are unsupported by this response;
- whether any required user choice is still missing;
- whether a follow-up tool is required, and exactly which tool and field should
  be used.

Keep API responsibilities isolated.

A field in one tool response must not require hidden knowledge of another tool
to understand its own meaning.

Cross-tool references are allowed only as explicit follow-up guidance, for
example: this quote result is a price estimate only; for payment amount or
shortfall answers, call `read_preview_intent_evidence` and use
`responseSummary`.

Do not make a different API response necessary just to understand whether the
current response is safe to use for a conclusion. If a response cannot support a
conclusion, say that in the response itself with a plain field name and a plain
reason.

For API implementation work:

- inspect every status branch, success branch, error branch, and optional field
  in the affected response;
- prefer a small response-local summary or use-guidance object over scattered
  negative flags when the result is meant to guide AI answers;
- keep raw facts, display amounts, price estimates, wallet-balance amounts,
  transaction facts, and execution/session state in separate fields;
- use ordinary field names such as `amountsUsedForAnswer`,
  `separateQuoteOutputs`, `canUseForPaymentAnswer`, or
  `requiredPaymentAnswerField` when those names describe the behavior directly;
- avoid field names whose meaning depends on product memory, such as unexplained
  `contract`, `coverage`, `gate`, `readiness`, `evidence`, or `support` wording.

Report a blocking API finding for the builder to address when

- the response can be misunderstood after being copied without surrounding
  documentation;
- the response mixes price estimates, wallet balances, transaction facts, or
  execution state into one conclusion without naming which fields are used;
- the response tells an AI client not to use a value but does not identify the
  field that should be used instead;
- the response points to another tool without explaining what the current tool
  result does and does not mean by itself;
- the response requires prior chat, hidden product vocabulary, or a separate
  document to avoid an unsafe user-facing answer.

## Development and acceptance here

Use the original checkout on `main`. Do not create branches. Check the
branch before testing or committing. Before reporting status, plans,
readiness or remaining work, inspect the current checkout in that turn.
Use `git status --short --branch`, `git diff --stat`, `git diff --name-only`,
staged changes and `git ls-files --others --exclude-standard`. Identify the
actual base and new files and check the active agreement. Check final status
and account for unexpected files. Do not disturb unrelated changes.

Product goals describe user capabilities. Preserve the agreed name in
the plan, assignments, reviews, commits and reports. Keep a first adapter or
implementation target separate. Never rename work to hide missing scope.
Read the source of each relevant contract. When official documentation and the installed SDK disagree, follow
the pinned SDK source for implementation and document the discrepancy.
Verify the protocol requirement separately. Do not invent compliant behavior.

### Working material and review copies

- Read the active agreement in `.WORK/WORK.md` when present. It holds
  current assignments, permissions, exceptions, evidence and open work.
  It cannot grant its own authority. Use AGENTS.md for roles, access,
  independent judgment, handoff forms and closure.
- The private plan is `.WORK/plan.md`. Its glossary defines terms in the
  owner's language. The implementation map is `.WORK/pipelines.md`. Trace
  actual callers and effects, keep the map current and follow the relevant
  design and test references. Keep the plan and map in Korean and agent
  briefs and reports in English, preserving owner quotes. Keep private
  evidence in `.WORK/design/`. A missing private file is not an instruction
  to guess its contents.
- Transfer only within authorized scope. A cross-family review copy needs
  the complete agreed subject and originals, including required private
  material within permission. Exclude real app data, credentials, secrets
  and live wallet stores. If necessary evidence cannot be shared, report
  the limit and resolve access before claiming review. Keep the base, diff
  and new files identifiable. Never commit the copy. Verify the returned
  changes in the owner's checkout. Name the authorized operator and location
  separately for transfer and commit in the active agreement.
- Keep both root policies in English in the source repository. Apply the
  owner-designated general policy verbatim. Adopt revisions only by
  explicit agreement here. A revision elsewhere has no automatic effect.
  Check policy changes under AGENTS.md §8,
  including both directions of obligation transfer. Preserve required originals
  and decisions privately. Keep temporary authority out of tracked material.
  No other document grants competing development authority.

### Files, downloads and preservation

- Apply AGENTS.md §8 before obtaining files or accessing installations.
  Identify source, size and purpose of downloads for approval. Keep private
  inputs and research in restricted local storage outside Git. Limit access
  and transfers to the authorized parties and scope. Never ship personal
  data, private originals, copied specifications or sample material. Use
  approved, licensed dependencies and preserve required notices.
- English is the repository language. Other writing systems are allowed
  only in essential synthetic test inputs and their expected results when
  the behavior depends on that script. Do not publish real user examples.

### Verification and real use

- For stateful or API work, inspect or record the relevant combinations
  of inputs and states in a test, report or private plan. Define the
  authoritative decision and required outcomes before editing. Cover
  failure cases and inspect alternate paths across stores, MCP, HTTP,
  cards, adapters, wallet and documentation. Include invalid permission,
  missing target, wrong plan, expiry, finality, exact retries, conflicting
  duplicates and mismatched action data where applicable.
- For all work, avoid case-specific bypasses. Never invent live
  balances, quotes, transactions, liquidity, package IDs, wallet state or
  support. Never hardcode a bypass or change policies, product contracts,
  tests, fixtures, snapshots, generated files, package metadata or source
  just to make a check pass. Identify remaining technical debt and its reason.
- Verify ordinary inputs, refusals and the next valid action through actual
  consumers. Use isolated fixtures and temporary SQLite. For a running
  installation use a disposable data directory and an independent port
  without disturbing a user's existing server. Use controlled wallet,
  provider and transport inputs for development. Never infer delivery or
  correctness from elapsed time or the number of passing cases.
- Independent real use under AGENTS.md §6 exercises supported workflows
  in the intended client with disposable material. Public-only trials use
  the permitted README, public guides and the installed interface. Verify
  both what the AI receives and what the person sees and can actually do.
  An isolated test of a human interface does not authorize operating a
  person's real account or device. Reserve real pairing, approvals and
  funded actions for the person under a separate explicit agreement.
  For owner scenarios give the goal, expected effects, risks and limits.
  Test doubles cannot establish live wallet or Host behavior.
- For a full review, start at shared decisions and follow their consumers
  through the backend, adapters, stores, transport, cards, runtime guidance
  and delivery. Include the tests themselves. Report the first wrong
  decision and its reach. Compare each agreed requirement with implementation
  and verification, identifying missing, weakened or unverified guarantees.
  In-scope defects and missing required checks prevent completion.
- Inspect `package.json` for the actual commands. Use `npm install` under
  the agreed access rules. Select local checks under AGENTS.md §6.
  Inspect untracked files separately. For release preparation, verify
  affected artifacts and delivery paths, including changes to packaging
  or installation. Keep required CI and release checks. Internal policy
  work that also changes tests or shipped material needs the affected
  product checks.
- When the full local suite is due under AGENTS.md §6, run
  `git diff --check HEAD`, `npm run typecheck`,
  `npm test -- --no-file-parallelism` and `npm run build` in sequence.
- At the release boundary run `npm run release:check` on the matching
  artifact with network and loopback access. This includes whole-project
  checks, a package inspection and installed startup. Verify actual Host
  handoff at the applicable delivery boundary. `npm run smoke:mainnet`
  is a separate manual read with the required environment and permission.
  Neither check authorizes a financial transaction or publication.

### Reduction Detection

When a change is framed as refactor, cleanup, alignment, simplification, or
documentation synchronization, check whether supported behavior, tool authority,
or a user-facing claim became smaller.

Inspect git history when tool names, response fields, status values, runtime
guidance, public docs, tests, golden scenarios, or supported-claim lists are
removed, renamed, or narrowed.

If history shows prior behavior, classify the current work as restoration,
replacement, or intentional removal before reviewing it as new functionality. Do
not accept "new feature" framing until the prior behavior has been accounted
for. If a removal is intentional, cite the user decision, issue, commit, or
source evidence that changed the requirement.

A passing test is not proof that the tested behavior is intended. For tests that
prevent unsafe or unsupported behavior, read the test body and state what it
prevents from returning before treating it as stale or necessary.

Documentation and tests can narrow together, so agreement between them is not
enough. Compare code, tests, docs, runtime outputs, and history across the same
boundary.

For `userAnswerUse` and golden-document tests, verify semantic polarity instead
of string presence alone. A test that reads a document fixture must distinguish
allowed-answer text from forbidden, diagnostic, or exclusion text, and it must
fail when required section markers are missing.

When findings reveal structural problems, describe how the feature would be
designed from scratch with no legacy constraints. Start from type dependencies
and explicit separation of boundaries and responsibilities.

## Utility Script Rule

- Utility scripts should expose concrete reusable state inspection or reporting
  functionality.
- Keep utility scripts separate from the core review and signing flow.
- Avoid hidden side effects.
- Document inputs, outputs, and assumptions in `docs/UTILITY_INDEX.md`.
- Prefer read-only utility scripts unless a write action is explicitly required.
- Sui CLI based utilities must allowlist concrete read or debug commands, record
  the observed `sui --version`, and reject arbitrary shell commands, arbitrary
  Move calls, package calls, key handling, signing, execution, or config
  mutation unless a separate reviewed plan explicitly owns that write boundary.
- Treat Sui CLI replay, trace, and gas-profile output as development/debug
  evidence. Do not present it as review-time simulation, transaction-building
  input, signing material, signing readiness, or wallet authorization evidence.

## Dependency Policy

- Pin Sui, DeepBook, MCP, and wallet-related dependencies to explicit versions
  during active development.
- Commit the lockfile.
- Do not upgrade SDKs casually.
- When changing the published package or MCP server release version, update all
  release metadata in the same change: `package.json`, root/package entries in
  `package-lock.json`, and `server.json` top-level and package versions.
- Before completing a release-version change, search committed repository
  surfaces excluding `node_modules/`, `dist/`, `.git/`, and `.WORK/` for the old
  release version and classify any remaining matches as dependency versions,
  fixture data, or stale release metadata.
- When changing an SDK or wallet-related dependency version, update pinned
  version documentation such as `docs/SDK_API.md` when that dependency is listed
  there.
- If an SDK is upgraded, re-run adapter, review, signing, and
  registry-generation checks.

## Publication

Keep release metadata, dependency notices and verified artifacts consistent.
Only the owner controls release and external publication. The publication
workflow uses the checked package for npm and registers stable releases in
the MCP Registry. Keep an explicit package allowlist. Exclude development
policies, local work, private settings, credentials, sources and test
material from the package and from MCP resources. Verify the installed
artifact, including bundled card notices, against the intended release.
Operational instructions must describe the capability actually shipped.
Distinguish the published package from a source checkout even when their
versions match. Identify features by the running tool registrations and
contracts. Use the database and backup format checks for compatibility.
Keep incompatible profiles separate and preserve unresolved transaction
references before switching.

## Documentation review

Do a first-reader pass on policy, public docs, UI and runtime guidance.
Distinguish implemented behavior, proposed future work, unmet requirements
for the current release and permanent exclusions. Keep plans and development
history private. Public and runtime material describes current behavior,
applicable upgrade instructions and unsupported boundaries only.
Do not publish development records without specific authority.

Public examples, screenshots, release material and routine work reports must
not expose complete real wallet account addresses, including test accounts.
Use shortened addresses for presentation and deliberately synthetic account
values for new or revised executable examples and fixtures. Remove linked
transaction identifiers or encoded address inputs from public examples when
they reveal the same real account. Keep illustrative data clearly labelled;
do not present synthetic data as observed mainnet evidence. Show a complete
real account address in a work report only when the user explicitly requests
it. These publication and reporting rules do not change runtime API fields,
exact account bindings, onchain evidence or transaction-target verification.

If the intended meaning depends on prior chat, hidden context, vague shorthand,
or local assumptions, rewrite it.

Remove wording that is ambiguous, overly broad, contradictory, likely to make a
reader overclaim product support, skip required verification, or optimize for
size instead of quality.

Write and review documents so a third-party reader with no Sui MCP
background can understand and use the content without guessing.

Use ordinary industry terms when they exist. Do not introduce project-specific
terms, internal shorthand, or product labels when a plain description can say
the same thing. If such a term is unavoidable because it is an existing API
field, type name, command, or documented product surface, define it in plain
language at first use and state exactly what it does and does not mean.

Do not use words whose meaning can change based on when the reader sees them,
which previous conversation they remember, or which nearby paragraph they
connect them to. Replace context-dependent wording with explicit source, time,
state, actor, tool, field, and unsupported-use statements.

Do not rely on phrases that invite the reader or an AI client to fill gaps with
imagination, such as unexplained "policy", "boundary", "gate", "support",
"coverage", "readiness", "evidence", or "review" wording. Either replace the
phrase with a concrete description or define the exact source, allowed use, and
unsupported use.

For MCP-facing documentation and runtime guidance, assume the connected AI
client may follow wording literally. Prefer concrete tool names, response
fields, and allowed conclusions over abstract warnings. If the document says an
AI must not use a value for a conclusion, also identify the field that should be
used instead.

## Documentation Ownership

Use this single responsibility schema when editing documentation:

| Document | Owns | Must not own or claim |
| --- | --- | --- |
| `README.md` | Public first-entry document for product purpose, current release boundary, setup path, and documentation map. | Detailed tool contracts, user-question workflows, internal planning history, or release-review matrices. |
| `AGENTS.md` | General development contract, collaboration, independent judgment, permissions and process. | Project-specific product decisions or runtime AI instructions. |
| `PRODUCT.md` | Sui MCP product requirements, priorities, acceptance and project conditions. | General collaboration procedures, tool schemas or runtime-only instructions. |
| `docs/MCP_SETUP.md` | Installation, MCP client connection, first-use flow, local settings, and troubleshooting. | Long API behavior rules, field contracts, response wording rules, or user-question playbooks. |
| `docs/MCP_TOOLS.md` | MCP API reference for tool contracts, response fields, statuses, follow-up fields, and output boundaries. | Installation procedures or user-question playbooks. |
| `docs/AGENT_BEHAVIOR.md` | Answer playbook for user-question flows, tool selection, and response wording. | Tool schemas, field contracts, response-field definitions, or install procedures. |
| `docs/WORKSPACE.md` | Project installation and update instructions, root orientation and shared management skill templates. | MCP client setup, simulation tool contracts, answer playbook, personal strategy choices or game state. |
| `docs/WALLET_CONNECTION.md` | Approved wallet connections, active-account read context, private SDK persistence and the distinction between connection and per-transaction approval. | Login, authentication, custody, authority to approve a transaction, full review/API contracts or setup ownership. |
| `docs/TRANSACTION_ACTIVITY_LOG.md` | Local transaction activity storage, scan, and summary boundaries. | Complete wallet history, P&L, route recommendations, transaction-building input, signing data, or signing readiness. |
| `docs/UTILITY_INDEX.md` | Manual utility and source-checkout script boundaries, including the distinction between utilities, MCP tools, and packaged product commands. | Promotion of utility scripts as MCP tools, review-time simulation, packaged product commands, transaction builders, signing-readiness signals, or wallet authorization evidence. |
| `docs/LOCAL_DB_ARCHITECTURE.md`, `docs/SDK_API.md`, and other architecture or evidence notes | Specific implementation boundaries, pinned source facts, storage facts, and source-verification notes. | Future support presented as current product functionality. |
| `docs/FRONTEND_POLICY.md` | Review-app frontend implementation policy and local UI boundary rules for coding agents. | Backend API contracts, MCP tool contracts, or user setup flow ownership. |
| `docs/golden-scenarios/*.md` | Release-review scenario matrices, golden answer shapes, allowed conclusions, and forbidden conclusions. | MCP API contracts or replacement definitions for response fields. |
| `protocols/*.md` | Protocol references and promotion-gate research notes only. | Runtime registries, supported-protocol lists, live liquidity sources, route recommendations, signing-readiness signals, or support declarations. |
| `docs/SIGNABLE_ADAPTER_CONTRACT.md` | Evidence and consumer requirements for signable adapters. | Product support announcements, execution guarantees or user consent. |
| `.WORK/` | Private work agreements, plans, implementation map and evidence. | Permanent policy or product-facing rules. |

Do not remove all repetition. These repeated boundaries are allowed when they
protect readers on separate surfaces:

- the top-level boundary against autonomous execution, private-key signing or
  custody, venue ranking, route choice, silent settlement-token selection, fiat
  cash-out, general P&L and signing-readiness claims; user-approved wallet signing and
  independently verified backend submission are distinct supported operations;
- the core answer path that `read_preview_intent_evidence.responseSummary` and
  response-local `userAnswerUse.answerFields` identify fields for
  USD-denominated coverage, balance-total, and shortfall answers;
- the safety rule that separate DeepBook quote outputs are price estimates and
  must not be combined into payment coverage or shortfall conclusions.

Do remove or rewrite duplication when it creates conflicting authority:

- The API reference and answer playbook must not define the same tool contract
  in different words. Tool contracts belong in the API reference; question flows
  belong in the answer playbook.
- API field meanings must not be reinterpreted in prose. If a document says a
  field cannot support a conclusion, it must name the response field that should
  be used instead when one exists.
- Protocol Markdown must not read as a runtime registry, supported-protocol
  list, live liquidity source, route recommendation source, or signing-readiness
  signal.
- Setup documentation must not copy long API behavior rules. It should link to
  the API reference and answer playbook after the first-use setup flow.

## Instruction Surface Ownership

Development rule surfaces are for contributors and coding agents.
The two root policies govern development. Technical documents describe
their respective contracts. Tests check conformance. Clients do not
reliably read them at runtime.

MCP-injected or runtime-facing agent surfaces include server instructions
in `src/mcp/serverInfo.ts`, prompts, tools, response fields and resources
registered in `src/mcp/resources.ts`. The README lists the registered files.
When a behavior must influence AI client answers, put the actionable guidance in
a runtime-facing surface and guard it with tests. A development rule alone
cannot teach or enforce the behavior. Keep tool descriptions concise,
literal and instruction-free.

<!-- END OF PRODUCT.md -->

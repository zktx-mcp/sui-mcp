# Local DB Architecture

Sui MCP uses a local SQLite database for durable product state that must survive MCP server restarts. The database stores account read context, Sui MCP review activity evidence, live review and session state shared across local AI clients, and user-requested bounded Sui activity facts. It is not a custody store, background indexer, complete wallet-history store, or raw transaction archive. Private per-request authority records enforce one admitted transaction; they do not grant standing wallet approval or hold the user's signing key.

This document is for maintainers and contributors who change local state, import/export behavior, activity queries, or review evidence storage. Product users normally need only the README and `docs/MCP_SETUP.md`.

The current format stores each observed transaction once per Sui account and digest. Each scan-to-digest observation records its own origin and whether detail was available, absent, or too large to retain. A complete ledger reading supplies the stored balance changes and replaces the earlier list. An incomplete reading does not replace a complete one. Public backup and replacement include these links and their account ownership. Private candidate transaction material is tied to an active preparation. The public request field `submissionAdmittedAt` records when SQLite consumed permission for a submission attempt.

## Runtime Boundary

The process that binds the configured loopback port initializes these local components. Other stdio processes authenticate that server and forward their calls; they do not open SQLite:

- a local SQLite store;
- a mainnet guard for the configured Sui gRPC endpoint;
- the shared private HTTP transport on `127.0.0.1`;
- authenticated internal MCP sessions, reached by each client through a stdio forwarder.

The GraphQL endpoint is also mainnet-guarded when it is saved through settings, imported from a local-data backup, or first used by Sui activity tools.

Stdout is reserved for MCP JSON-RPC messages. Logs go to stderr.

## Local Data

The runtime creates a local SQLite file for account read context and Sui MCP review activity evidence. Users do not install a database server separately.

Override the app data directory only when needed:

```bash
export SUI_MCP_DATA_DIR="/path/to/local/app-data"
```

The stored active account is for reading wallet state only. It does not let the toolkit sign transactions on your behalf.

User-requested bounded transaction scans can store normalized facts only when a transaction is related to a known local wallet. This product does not run a background or complete wallet history indexer.

The default Sui mainnet gRPC and GraphQL endpoints are stored in the local SQLite settings table on first run.

To inspect settings or change local data, ask for the internal Settings card. Ordinary MCP creates an unsubmitted card or reads settings; scoped app-only user input applies changes. Endpoint changes, data replacement and service restart require their concrete impact confirmation. No external page or Settings HTTP API exists.

Endpoint changes apply after the MCP server restarts.

## Engine

The runtime uses the `better-sqlite3` npm package for normal SQLite file semantics and incremental writes. Users do not install a separate database server.

The package targets Node.js `>=22`. Node 22 or 24 LTS is recommended.

`better-sqlite3` is an npm dependency, not a separate product database installation. The pinned version is `13.0.3`. It includes prebuilt Node-API binaries for macOS, Linux (glibc and musl), and Windows on x64 and arm64. Other platform targets require a compatible native build. The release check verifies that the driver can be imported, can create an in-memory database, and also works after installing the packed tarball.

## File Location

This storage contract describes the [Predict checkout](MCP_SETUP.md#developer-checkout-setup).
Published npm 0.10.2 uses `sui-mcp.local-data.3` and has no Predict records.
The builds share a version string but cannot exchange databases or backups.
[Preserve the existing profile before switching](MCP_SETUP.md#updating-an-existing-sui-mcp-installation).

The default data directory name is `sui-mcp` on each supported operating
system. Sui MCP uses the `SUI_MCP_DATA_DIR` override and the
`sui-mcp.local-data.7` format identifier. Material source enum values
`sui_mcp_built` and `sui_mcp_verified` identify backend-built or
backend-verified material. The database, a backup file and the shared server all
carry the same format identifier, and any other value is refused. This installation
uses its own data directory and does not discover or convert another package's
data. A new installation starts with empty state.


On first start, the runtime creates a SQLite file named `sui-mcp.sqlite` under the operating system's app data directory for Sui MCP.

The optional override is:

```bash
export SUI_MCP_DATA_DIR="/path/to/local/app-data"
```

Product docs, MCP responses, and tool outputs must not reveal a user's absolute database path. Use placeholders in documentation.

## Open Policy

The writable product database connection applies:

```sql
PRAGMA journal_mode=WAL;
PRAGMA synchronous=NORMAL;
PRAGMA foreign_keys=ON;
```

A joining client authenticates the existing owner using the profile identity and format. New owners inspect the committed SQLite catalog before acquiring the profile lease. Inspection keeps its working data in process memory. New directories receive a fully initialized database before the runtime creates a control credential.

Virtual Predict games use a private in-memory SQLite database per backend
MCP session. Game terms,
lifecycle, virtual fills and settlement evidence belong to individual games.
An in-memory directory lets local viewers with a game's exact URL read
its virtual results. The backend discards the directory entries and their
session database on observed session closure, data replacement or shutdown.
An abrupt app exit may leave the backend session open. Neither the games
nor the directory enters the profile or backups.

Writes use SQLite's normal file-backed engine. On first startup the runtime publishes a newly initialized database in an empty profile directory. An existing empty database file causes startup to stop. An existing file is checked read-only before opening for writes: its table, column, constraint, index and trigger definitions must match the current schema. The schema names its own format in the constraint on `settings_control.data_format`, so a database whose stored JSON has another meaning is refused even when its tables are otherwise the same. The identifier changes whenever a stored field, or the meaning of a stored JSON value, changes. The runtime does not migrate, repair or silently reset another format.

On a first installation, the runtime creates the default data directory and database automatically; `SUI_MCP_DATA_DIR` is optional. An incompatible existing database remains untouched. Follow [Database format mismatch](MCP_SETUP.md#database-format-mismatch) to preserve it or explicitly choose a fresh start. Product reset during normal operation is a separate confirmed Settings action.

WAL mode can create companion files next to the main database, such as `sui-mcp.sqlite-wal` and `sui-mcp.sqlite-shm`. Backups and manual moves should keep those files together with the main database while the MCP server is stopped. Avoid placing `SUI_MCP_DATA_DIR` in cloud-synchronized folders such as iCloud Drive, Dropbox, or similar sync roots because WAL companion files can be copied out of order.

## Tables

- `accounts`: normalized `(chain_id, address)` identities and first/last use timestamps for supported mainnets.
- `review_sessions`: review session header, current status, full action plan JSON, and materialized requested intent JSON when present.
- `review_state_snapshots`: append-only account-bound `ReviewState` snapshots with status and reason columns for queryability.
- `review_status_transitions`: append-only review lifecycle timing for funnel and review-timing analysis.
- `review_requests`: admitted attempts, immutable review evidence and independent request status.
- `review_executions`: verified chain success/failure, keyed by `attempt_id` and bound to review session, account, plan and digest. Wallet rejection and uncertainty never create a chain failure row. A failure keeps what was observed: the error kind, failed command, and when available the abort location and code and the failed call. It does not store a cause or the SDK's error text. Every read derives the published cause from these facts and the same attempt's admitted review. `origin` records whether this installation verified the result (`verified_here`) or restored it from a backup (`imported`). The code that writes the row sets it; a backup cannot carry or assign it.
- `external_activity_scans`: user-requested digest lookups, bounded account scans, or sent-function scans, including request window, endpoint host, a hash of the full endpoint URL, chain identifier, continuation metadata, coverage signals, and internal scan-kind provenance. `predecessor_scan_id` records which saved page a scan continued. `continuity_json` holds only what the page itself proves and exists only when the page proves its place in the flow. A page without that proof can be continued but never completes a window.
- `external_activity_transactions`: normalized Sui transaction facts linked to a known local account and the first/last scan that observed them. The optional detail JSON stores typed facts such as capped Move call targets, raw balance changes, object changes, event summaries, gas raw cost fields, execution errors, and truncation flags when GraphQL returns them. Each stored detail JSON value is capped at 64 KiB.
- `external_activity_observations`: one row per scan and transaction digest, linked to the scan by `scan_id` and to the stored transaction by `(account_id, digest)`. Its `detail_status` records whether detail was available, missing, or exceeded the size limit for that observation. A second scan of the same transaction can add an observation while preserving a single transaction row. Public backups retain these links.
- `local_settings`: allowlisted local settings. The keys are `suiGrpcUrl`, `suiGraphqlUrl` and `walletConnectionChains`, stored as JSON. Endpoints apply after restart; requested networks apply only to new connections.
- `coin_metadata_cache`: account-independent positive cache for Sui coin metadata used only to format wallet balance display amounts. Rows are keyed by normalized coin type and verified mainnet chain identifier, expire after 24 hours, and are excluded from local data export/import. Only a coin type and decimals the mainnet node stated are kept. For a coin in the pinned DeepBook registry, decimals that differ from the registry are not kept. Read or write failures for this cache block affected wallet unit reads with `metadata_cache_unavailable`; they are not reported as unavailable token decimals.

The following live session tables hold runtime session state in the shared database so the shared backend can serve cards and sessions created by participating clients (see [Shared local server](#shared-local-server)):

- `live_review_sessions`: the live review session record — status, bound
  account, preparation/Sui grant revision, current attempt reference,
  plan/review-state JSON, timestamps, revision and write-contract marker —
  keyed by session id.
- `live_private_review_artifacts`: per-session private review evidence (the transaction-material handle, its digest commitment, and derived evidence), cascade-deleted with its review session.
- `live_transaction_materials`: locally built unsigned transaction bytes stored as a BLOB behind a redacted handle, with a TTL; retained for the admitted request. Terminal request cleanup removes only material still owned by that revision, preserving newer preparation. Owner replacement deletes old private material while retaining immutable review and chain-result evidence.
- `live_wallet_connections`: connection history and at most one current row, enforced by nullable `current_slot` (NULL or 1) and UNIQUE. The row owns its admission `data_epoch`, private topic, immutable requested scope/`chainResults`, current grants, per-chain grant revisions and `read_address_cleared`. Fixed addresses use chain/address identity, not replaceable public account IDs.
- `wallet_connection_operations`: at most one Connect/Disconnect operation per card (unique card_id), exact input, owner/run/data epoch, deadline, immutable result and pending SDK settlement. Operation identity is distinct from connection identity.
- `live_read_cards`: public card state with private permission hash, scope, operation and CAS revision.
- `settings_operations`: one draft/upload/preparation/admission/result identity per ordinary Settings card; read-only status and new backup-delivery cards reference that operation rather than duplicating it, with owner/data epoch, user-data revision, fingerprint and SDK supersession facts. Wallet network saving binds the selected and previously displayed networks, applies the setting and records its result atomically. A download stores its typed snapshot lifetime and per-attempt delivery reports in private `preparation_json`, separately from the immutable result. Updating delivery never reserializes a terminal `result_json`.
- `settings_files`: private file identity, original operation, upload/export role, generated paths, lengths/hash, chunk reservation and seal/invalidation/cleanup state. `cleanup_operation_id` separately names the operation responsible for cleanup; replacement can transfer that responsibility without changing the file identity, public path or input eligibility.
- `settings_control`: current data epoch/user-data revision, one final-operation slot, one file-I/O reservation and the SDK input block owner. These are semantic state/authority facts, not release-version counters.

These live tables are distinct from the append-only review evidence tables above: the evidence tables remain the durable activity/audit record, while the live tables hold the in-flight session state that the review server serves.

Database columns use snake_case. MCP and HTTP JSON fields use camelCase, so the database `review_session_id` column stores the same review-session identity exposed as `reviewSessionId` in API responses.

Table relationships:

- `accounts` has an id primary key and unique `(chain_id,address)`. Sui financial history references Sui account rows; another chain cannot become a Sui history or signer target. There is no mutable per-chain default selector.
- `review_state_snapshots`, `review_status_transitions`, and `review_executions` point to `review_sessions.id` through `review_session_id` and can also point to `accounts.id` through `account_id`.
- `external_activity_scans.account_id` points to `accounts.id`. It records which known local account the user-requested lookup or scan was scoped to.
- `external_activity_transactions.account_id` points to `accounts.id`, and `first_scan_id` / `last_scan_id` point to `external_activity_scans.scan_id`. `known_sender_account_id` points to `accounts.id` only when the sender is also a known local account. Non-known party account addresses are not stored; normalized detail JSON keeps account-owner and event-sender fields only when they match the known local account.
- `coin_metadata_cache` is account-independent and is keyed by coin type plus chain identifier.
- `local_settings` is independent local configuration and does not point to account or review rows.

The database does not create background transaction indexing tables. Complete external transaction history, raw GraphQL payloads, transaction bytes, signatures, BCS payloads, non-known party account addresses, and arbitrary transaction payloads are not product surfaces of this database. Server-read chain receipt evidence is normalized execution-result JSON for a reviewed signed transaction digest; it is not raw BCS, transaction bytes, wallet signatures, or a complete transaction-history index.

`external_activity_scans.kind` records the lookup category as `account_scan`,
`digest_lookup`, or `function_scan`. Stored scan rows keep their recorded kind;
the database does not infer missing function targets from `account_scan` rows.

The `live_review_sessions` table stores a monotonically increasing `revision`
and `write_contract_version: "shared_sqlite_review_session_v1"`. Insert and
update triggers reject revision-unaware writers: inserts must use
`revision = 0` and the current write-contract marker, and updates must increase
the revision by exactly one and keep the current write-contract marker.

Reset/import are explicitly confirmed Settings operations. They validate the
current backup shape and imported mainnet endpoints, check current prepared
impact and reject unsettled wallet/transaction work. A request still awaiting
approval before its deadline is unsettled even after the wallet service exited
and its pending flag cleared, and so is a signing outcome the running owner
observed but could not save yet. A wallet connection answer the running owner
received, its owed or in-flight session removal and that removal's unsaved
result keep their Connect operation's pending flag through the wallet service's
exit and a later run's ready state until the result is stored, and the guard
also reads the owner's held copy directly. Before preparing and before confirming,
Settings saves owed local records in their own commits; no wallet, chain or
network work is started by that step. A saved record changes the user data
revision, so a confirmation prepared before it is refused for a fresh check.
One SQLite transaction
replaces user data, clears coin metadata and other live authorities, advances
data epoch and preserves the applying operation's read-only card/result. It
never recreates that result from a callback after deleting it. Rollback
preserves the prior data, permissions and admission state.
The private `live_wallet_connections` service journal remains because replacing
user data does not end SDK sessions. It cannot restore old card permissions or
transaction authority and is not imported from a backup. Reset/import advance the data generation and restore no active wallet context.
The retained connection is available for cleanup only; a new explicit connection
is required for new financial input. Outstanding connection SDK callbacks also block replacement.

User-data and wallet/request writers invalidate affected preparations and
increment their active card revision in the same transaction; they never update a closed card. The trigger and `settings_back`
reuse one SQL transition: a complete, sealed, non-invalidated upload belonging
to that operation returns to sealed; other preparations return to draft. Old
confirmations cannot apply. Backup checking and final I/O still verify physical content;
a manifest alone is not proof of a valid file.

Settings operation writes atomically invalidate an upload when its input is
replaced, its draft changes away from import, or its use ends. The file keeps its
identity and cleanup owner until physical cleanup succeeds. Back that preserves
an eligible selected upload does not invalidate it. Filesystem cleanup runs after
the stored effect/result; cleanup failure cannot repeat that effect or replace
its immutable result.

A `download_backup` admission consumes one card input and captures one local-data
snapshot in the same SQLite transaction. The export role and exact generated
`.settings-staging/<fileId>.download` namespace identify its private file; an
export role or display name alone is insufficient. File bytes are not stored
in operation JSON or nested in exported local data. Physical write, fsync, length and SHA checks
finish before the snapshot becomes available; readiness does not end its card.
Delivery attempts bind their owning card IDs in the existing journal. The card
closes with its Host report, verified local publication, expiry, failure or Cancel.
A new explicit delivery uses a new card, the exact same file and original TTL.
Late reports update the domain journal without altering an ended card.

An exact unsupported download report can atomically reserve final/file I/O and
admit local publication of that same snapshot. An earlier possibly handled
attempt instead records a pending local-copy decision. Explicit consent/retry
uses a distinct save-attempt identity and compare-and-set predecessor, without
creating another snapshot. Application names and absent capability advertisement
do not authorize this effect.

The private `download.localSave` journal in `preparation_json` records its source
manifest, fixed `backups/<operationId>.json` destination, attempt/consent and
physical source device/inode as decimal strings. The verified source identity
is committed before exclusive same-volume hard-link publication. The source and
target must name the recorded file and pass size/SHA checks before `saved` is
committed. Existing destinations are never overwritten or removed. Private
unlink follows that result and actual descriptor closure; the final file has
no automatic expiry. Private cleanup validates the exact `.download` row identity and never removes
a user backup.

Unknown file effects remain `saving`, retaining their source and reservations.
A failed DB result write retains the ended physical outcome for settlement.
A missing target is distinct from one that could not be read. Only a verified
absent target with a valid source permits an explicit retry within the original
period. Recovery after owner exit verifies an existing source-bound target only;
an absent or mismatching artifact is not regenerated. The new owner inherits
settlement responsibility without restoring the old card's action permission.
A committed saved result remains a past fact when its private file is gone.

The fixed thirty-minute transfer period begins at physical readiness, independently
of the original input expiry. The owner schedules its earliest live transfer
deadline; current DB time, owner and epoch decide expiry. An abandoned frame does
not own cleanup. A failed already-due journal cannot create a zero-delay loop or
cancel another snapshot's future deadline. Status reads and owner recovery can
retry cleanup. Current-generation access rejects stale callbacks after replacement.

Private staging files survive as cleanup journal entries when cards are
invalidated. Reset/import invalidate uploads and private downloads and transfer
cleanup ownership without changing file identity. Existing public backup files
remain unchanged. Acknowledgment, explicit cancellation, expiry, source failure
or owner restart ends private retention, except that an already-admitted local
publication retains the evidence needed to settle its result first. Its final
reservation blocks competing Settings application and data replacement until
physical I/O and result settlement end. Active descriptor reads/writes finish
before deletion; new ranges and retries are refused once authority ends.
`temporaryFileCleanup` includes physical cleanup and settlement of the operation's
ended I/O reservation. Stored results remain readable during pending cleanup,
including when expiry persistence fails; input remains closed and the failed
cleanup stays visible. Another operation's reservation is never released.

An explicit same-result read may finish its cleanup or verify an existing
published export, never regenerate a backup, repeat Host delivery, reapply data
or replace an SDK run. Files/permissions/SDK credentials/private transaction
material are excluded from public backups. Clearing the saved read address does
not invalidate account-independent coin metadata or disconnect the wallet.

Non-terminal review session expiry is recorded lazily when the session is read or mutated after its TTL. Review-session expiry has no background worker; private download retention uses the separate owner timer described above.

## Shared local server

Exactly one parent runtime owner per data directory binds the configured loopback port and creates the shared product services and SQLite stores. Other clients authenticate the listener before sending control credentials and forward MCP messages to it. The authentication covers database identity, the package release version, the local data format, configuration (including WalletConnect project configuration) and server instance. Proof and subsequent dispatch use the same TCP connection. Host/Origin validation is separate from authentication; neither protects against a malicious process running as the same OS user.

The private `runtime-control.key` file is separate from UI permissions and wallet credentials and is excluded from product backups. Stdio closure and process signals close the owned server. No client signals a peer backend. The parent may terminate only its own SDK child. A peer can acquire the port after it becomes free. Failed calls are not replayed automatically. MCP framing, cancellation and EOF handling start before backend acquisition; wallet SDK readiness does not block parent service startup.

All state-writing MCP callers use this owner, including reads that save activity, metadata or chain results. An asynchronous operation carries the current data generation. Access after replacement or shutdown is refused, preventing a late response from writing into replacement data. Each HTTP dispatch, each JSON-RPC message the shared handler accepts from it (one HTTP request may carry several) and each bound callback holds its own generation; a message starts at its dispatch's generation, never at a newer global one. A reset or import advances only the generation of the message that performed it, so that caller can finish its own response, while a sibling message of the same request, the dispatch itself and work bound before the replacement keep the old generation and are refused even if they started a statement earlier. Per-message marks are separate from this data ownership. Live review transitions retain revision/CAS and SQLite transactions. No network wait is held inside a database transaction.

### Read cards

`live_read_cards` owns the card kind (account, receipt, chart, connect, disconnect, review or settings), permission hash, backend owner, revision, original/accepted input, state/reason and saved result or scoped workflow operation reference. Domain request state remains in its existing journal. At closure, a typed public
result is saved atomically in live_read_cards.result_json. A database trigger
rejects updates to closed rows. Domain callbacks skip them; closed reads return
only that saved result, not current wallet or Settings projections. Connect and
Disconnect terminal results exclude addresses and QR data. Admission and result writes use conditional updates. Expiry is applied by the backend to unsubmitted input; a View timer only requests state. Frame recreation and chat navigation perform no close transition. The backend rejects late writes after local data replacement or owner changes, and recovery closes unfinished cards without repeating their source query.

The same record contains a model-safe result and, for receipts, separately validated UI-only input values and PTB display data. They are projections of one source read. They are not activity evidence or serialized signing material. Public saved resources exclude the private partition, and product backups exclude card records and permission hashes entirely.

Input TTL is not a result-retention deadline. Completed results survive restart and remain until explicit local data reset/import; there is no automatic age-based deletion or per-card size cap. Existing query limits still apply. DB size can therefore grow with usage. Reset/import affects other local data too and must retain its explicit confirmation and failure-atomicity contract.

A new Chart reads its candle source. Concurrent requests can share the same in-progress candle read. Once it ends, only the saved card keeps its price and volume result for reopening in that conversation. Market directory observations stay in memory for market selection and outage recovery.

### Wallet and request ownership

The same product DB stores `review_requests` per attempt, with a unique review
session/revision admission, immutable reviewed state/account/digest, request
status and signature/submission timestamps. `review_sessions.current_attempt_id`
selects the current attempt explicitly. `review_executions` is keyed by attempt,
contains only verified chain success/failure, and cannot stand in for wallet
rejection or an unknown outcome. Public history and live request transitions
commit together with card admission or closure. Old attempts remain readable. The most recent unsuccessful digest read records its kind and time under the same attempt. Endpoint denial and a different chain stop automatic observation; an explicit same-digest read can recover after the endpoint has been repaired.

`live_request_authority` holds owner, wallet connection revision, submission
permission, pending callback flags and backend deadlines. `live_wallet_connections`
holds verified public connection facts and a private SDK topic reference.
`live_execution_details` holds optional receipt display details separately from
public history. `live_review_sessions` binds preparation to a connection revision;
a connection change invalidates unadmitted review data. None of these private
live tables is exported or restored by public backup.

`live_transaction_materials` contains private unsigned bytes bound to the review.
Admission freezes the transaction for that request; delayed signatures cannot
substitute a later quote or material. The backend rechecks digest and signer
before submission. Card/model results and public activity never include bytes
or signatures. The OS-user-only data directory is 0700 and DB files are 0600.

A separate `runtime-owner.sqlite` holds a process-lifetime SQLite exclusive lock,
so two ports cannot create two product database owners for one data directory.
The SDK child separately holds `walletconnect/runtime-owner.sqlite`; another SDK
writer cannot start until the prior process exits and releases that lock. Private
SDK sessions/keys use `walletconnect/sessions.sqlite` with a current-only format.
Pinned SDK request/history/message queues and unknown namespaces are volatile.
Neither file is part of public data backup. SDK state is not business authority;
restore reconciles only existing known connection records and never replays a
financial request or restores cleared read context.

SDK execution has a separate `walletRunId`. Every wallet command, observation
and response binds that run, an operation and the parent's data generation.
Typed private IPC carries transaction bytes and signatures only between backend
processes. The child opens only SDK storage and performs wallet transport calls;
product database access, verification and submission stay in the parent. This
process split isolates failures; it is not an OS security sandbox.
Ordinary reads use the last confirmed SDK snapshot; wallet-dependent commands
perform a current session check. After digest, signer and mainnet verification,
the parent performs a final session check before the synchronous submission CAS
and dispatch. A later remote event is not presumed already known.

Connect accepts no service-restart input; Settings owns that operation. Parent
recovery closes old card input and settles interrupted management outcomes without
replaying effects. Pending SDK work is released only after actual child exit or
confirmed acquisition of its private store by a new child. Parent verification,
submission and lookup retain their independent completion guards.

Recovery evaluates the one current slot against a fresh SDK run, including rows
from a previous owner or data generation. Missing exact topics require the SDK
session check before absence is recorded. Confirmed absence plus settled I/O
releases occupancy; a stale connected row is not a permanent lock. A valid approved
current-generation session can regain usage. Terminal, unusable or older-generation
sessions receive cleanup ownership only, allowing exact Disconnect without granting
financial authority. Immutable results and read-address suppression remain intact.
Unknown SDK sessions are never adopted and block new pairing/financial inputs.

Fixed identity is `(chainId, normalizedAddress)`. Import/reset account-ID reuse
cannot retarget private connections. Public backups contain address history,
records and settings, excluding selectors, private grants, operations and authority.
Data replacement increments the generation and does not activate restored accounts.
The retained private session can be disconnected without rewriting its old epoch.
Settings Clear saved read address changes only `read_address_cleared`; reconciling
the same session does not reset it. Another explicit connection supplies new facts.

The store reads the current supervisor snapshot inside evaluation and atomic
admission. Missing inspection is not an empty service. `canDisconnect` qualifies
the current exact target, while `usableConnectionId` qualifies its transaction
usage. Reconciliation notices reveal no private topic. Pending approval publication
is not reported as an unexpected session. Current slot transfer, new connection,
operation and card admission commit or roll back together before SDK I/O.

Management admission publishes its exact operation and affected current card
facts atomically. Scoped grant/impact revisions reject conflicting input,
while an unrelated chain update does not reject a still-valid Sui target.
Publication failure rolls back admission before SDK I/O. A reconnection cannot
retarget a bound Review. Grant changes invalidate only the affected chain. Admission consumes the card's one operation. Its final result closes input;
no later connection state can attach another effect.

After an SDK approval arrives, its exact operation, connection, run and data
generation own private topic retention before success publication. Retention
grants cleanup ownership only. Connection approval, immutable chain results,
address history and the operation's success result then commit in one transaction.
A failed success publication rolls those public effects back without discarding
the retained cleanup target. A duplicate response for the same completed operation
and topic reads its saved result without changing addresses or read suppression.
An unrelated topic is neither adopted nor disconnected.

If cleanup ownership cannot yet be recorded, the workflow retains the private
response and cleanup-only write in its existing per-operation pending writes.
Its callback is not settled merely because the response arrived. Once retention
and cleanup are resolved, database retries never repeat remote disconnection or
retry failed success publication. Unconfirmed remote removal remains an exact
cleanup target for explicit Disconnect; it is not successful absence or financial
authority. Owner/run/data-generation changes fence the old callback. If no topic
could be retained before the parent exits, recovery cannot infer its ownership:
the resulting unrecorded session blocks new pairing and financial input.

Service-loss authority revocation is retained against its SDK run and data
generation until it commits. Current wallet-state reads retry that database
write; they do not start another SDK process. Repeated reads after a successful
repair do not repeat the transition. Unrelated stored transaction results and
already dispatched chain observation remain independent of that write.
The supervisor's explicit replacement primitive requires fencing and actual
child exit before a new run. Its user entry point is a scoped, explicitly
prepared and confirmed Settings card; ordinary model calls cannot replace it.

If a completed callback's flag write fails, the owner retains its exact operation
identity as completion evidence. A current state read can retry that database
write without another network request. Connection cleanup also checks the
admitted card/run, so a late pairing cleanup cannot clear a later disconnect's
flag. Data replacement discards old completion evidence; it cannot be applied to
replacement records. A genuinely unfinished callback is never treated as ended
merely because a service restart or deadline was observed.

Review reads bind their target before asynchronous inspection and check it again
inside SQLite evaluation. Management cards bind their explicit attempt, consumed
Review cards bind their admitted operation, and ID-only tools bind the session's
current attempt. Live review input still requires current wallet eligibility.
Saved request reads do not advance unrelated request deadlines or connection
expiry, or require other operations' callback repairs. Their own completed
callback repair may remain pending without hiding recorded results. A new chain
lookup requires its own prior lookup callback to be settled; account-busy and
data-replacement guards retain all pending flags until their actual work ends.
The target session/card's own required expiry writes still propagate errors.
This is not availability during an unreadable database or a bypass of authority
revocation failures.

Connection facts and workflow maintenance have separate internal contracts.
`readConnectionFacts(at)` collects the current recorded connection, current-run SDK presence,
pending work and read-address provenance from one SQLite read snapshot. The
shared qualification projection computes eligibility from those
facts; they do not update requests, expire connections or repair callbacks.
Settings general facts use this diagnostic path and stored counts, so another
request's refused deadline write does not prevent opening or reading Settings.
Creating a card and checking its own permission, input expiry or cleanup retain
their own writes. Stored counts are not a promise about a later deletion impact.

`reconcileAndEvaluate` requires a current-wallet or server-bound review purpose.
Current wallet consumers use `reconcileConnectionContext`; exact request reads
retain their narrower target. Reset/import preparation and final admission still
settle deadlines and compare the current impact in their transaction. Snapshot
memory may precede its DB publication: initializing/state_sync does not grant
account use or establish an unrecorded-connection removal diagnosis. Only a
published available run can qualify that guidance; missing guidance does not
prove that the SDK is empty.

Successful reset/import invalidates pending SDK startup or recovery in the old
data generation and ends that child without automatically starting another.
Rejected or rolled-back replacement does not change the run or generation.
Existing financial pending guards apply before replacement. SDK sessions whose
product records were removed, failed or stopped cannot restore authority.

Stored snapshot readers do not reconcile expiry, call the wallet or observe the
chain. Current-state operations bind asynchronous evidence verification to the
review revision, material identity and exact verified bytes. A short synchronous
transaction samples its decision time, reconciles expiry and collects related
card, account, connection and request facts together. Projections consume that
evaluated state without a clock or I/O. Changed evidence requiring another
verification ends the read with a conflict; it is not retried in an internal
loop. Wallet availability is runtime information, not a persisted request state;
public backup and funnel counts exclude it.

Both `submitting` and `awaiting_chain_result` retain the initial observation
window in the session, account-busy and data-replacement guards, even when all
callback flags are clear. A failed post-submission write cannot strand the
known digest. Callback completion and chain completion remain separate facts.
Current Review evaluation also reads whether an unconsumed, unexpired original
input exists. Historical review status alone does not make an interaction pending.

Preparation IDs in the workflow execution set describe only currently running
computations; they hold no results or authority. If a current owner's stored
preparation has no running computation, current reads use the existing failure
writer to settle it. Pending disconnect cards with a settled SDK callback are
reconciled from the available SDK session or closed as unconfirmed failures.
These reads never repeat preparation, connection, signing or submission. Raw
history/export readers do not perform this reconciliation.

`ReviewSession.preparationId` identifies an admitted preparation awaiting a
stored outcome; the field alone does not prove that computation is still
running. `ReviewSession.preparationError`, stored in `live_review_sessions.preparation_error`,
is a saved review message: it can record a failed preparation or invalidation
caused by a wallet connection change. Its presence does not prove that a
computation ran. The View labels it Earlier review message and keeps it distinct
from current wallet-availability guidance and a command delivery failure. These
fields describe different facts; none grants action or retry authority.

Signature admission independently checks the current material handle, expiry,
bytes, digest and review binding inside its transaction. Displayed actions are
not admission authority. An admitted attempt keeps its fixed review facts and
request deadlines; subsequent quote expiry does not cancel that request.
Revision-specific evidence validity does not remove session/account pending-work
or data-replacement protections. Mandatory activity rows commit with the state;
optional event-log failures do not roll back that commit or repeat an operation.

Review preparation checks the immutable bound account against the current fixed
connection and explicit app input before writing preparation state. Saved read
context suppression does not alter that target. A target mismatch is a current
restriction, not a stored preparation error or an activity transition.

Request interruption consumes both its internal origin and the request phase.
Before submission, user stopping, wallet change and requested disconnection
record distinct safe reasons with the terminal transition. After submission,
only explicit user stopping sets `observation_stopped`; wallet changes and
disconnect requests preserve that flag, the lookup deadline and pending work.
They cannot silently release account-busy protection or restart an observation
the user stopped. Existing deadline, owner-recovery and data-replacement rules
remain separate. Cards and model results report the current request and observation. A confirmed chain result clears the current observation and its recovery instruction. Earlier transition reasons remain in activity history and public backups.

Wallet dependency failure keeps guarded DB reads, local deadline reconciliation
and independent receipt observation available. Only a healthy wallet dependency
can admit new wallet work or continue a signature toward submission. After
dispatch, result recording and pending-flag settlement require the current DB
generation, owner and exact operation, not a working wallet SDK. Pending flags
remain set until the corresponding asynchronous work actually settles. A DB
failure is reported as a storage failure, never as an empty successful snapshot.

Reset/import checks SDK/signature/submission/initial-observation settlement
inside the same DB transaction as replacement, including after asynchronous
endpoint verification. Rejection preserves data and authority. Completed local
unknown-outcome records may be removed after the explicit warning; removing
records cannot cancel a transaction. A generation change rejects late writes.

The wallet store advances expired signature and initial-observation deadlines
through the same request transition writer used by the workflow. Explicit
current-wallet reconciliation settles current wallet work. A server-bound review
read settles its own request target unless it depends on current wallet work;
it does not use an unrelated completed request as a reason for global maintenance.
Reset/import preparation settles deadlines before calculating its impact, and
final admission settles them again and compares the current impact in the same
transaction as replacement, even when no View is open.

General Settings facts and stored local-data counts use the diagnostic read
contract; they do not advance live requests. Creating or reading a card still
checks that card's own permission, input expiry and operation cleanup. Expiry
does not clear pending SDK/submission/lookup callbacks. Stored activity queries
and public backup export also read recorded facts without advancing live
requests or treating imported history as authority. Replacement warnings do not
claim an earlier stored-counts snapshot is the number being deleted now.

Workflow `pendingOperation` is derived from the current connection's one running
or SDK-pending operation, carrying its identity, action, status and settlement
flag. It uses the same read transaction as the card result. This summary creates
no new persisted state or authority. A completed disconnect with pending
settlement stays completed; only a running disconnect is in progress. Connection
updates preserve the original operation result and card input lifetime.

### Current format and backups

The runtime accepts one current SQLite structure, checked against its table, column, constraint, index and trigger definitions before writes. There is no migration registry or older-format decoder. All clients sharing a data directory must use the same package release and format.

Each confirmation appends an immutable `predict_preparations` revision. It records the wallet and canonical Predict identities, starting principal, allowed loss, retained USDC and open, stopped or ended state. The latest local open revision governs admission. Changing the game stops unsubmitted approvals. Each order attempt retains that revision and its exact terms in `review_requests.review_state_json`. Only one submitted order can own a transaction digest.

Optional `rules` on a revision record fee-inclusive order and round limits, the person's instructions, AI discretion and winning payout tolerance. `live_predict_bindings` scopes the confirmed strategy to the originating conversation, backend, wallet run and connection. Settings checks the wallet run again at confirmation. A draft from an earlier run requires a new card. Bindings stay out of backups. Order evidence includes the enforceable limits and revision identity. Instructions and discretion remain with the game revision.

`predict_decisions` binds one observed UTC market slot per game across revisions. It stores observation evidence, a deadline when available, the choice and its reason, and a Review reference for a proposal. The referenced plan owns the selection. Its Review and first card commit with the choice. Loss of the original connection or closure of the Review card preserves the first end of unanswered input, including an earlier deadline. Exports retain these reasons. Validation checks the decision against its observation, revision limits, plan, earliest reviewed deadline and any admitted request. It checks each order plan against its decision link or the direct order contract. Imported records are historical.

Each open revision has a `predict_intervals` row. The first and last observed checkpoint and ledger time are nullable. Observations require the same open revision before and after the read. Only consecutive open revisions share continuous coverage. Local timestamps never extend it.

`predict_markets` holds the verified slot or market and its settlement by evidence origin and expiry. Market identity is unique within that origin. Local games share market facts. Restoring history preserves grouping and keeps future local observations separate. Both market and order checks validate the same settlement against affected attempts before commit. Request reads project the shared settlement into submitted successful orders. A receipt may include verified gas components. Viewing grants and recent invocation outcomes exist only in memory.

The request’s `predict_order_json` holds timing, queue coverage, attributable events and a separate balance observation. A unique index binds each market and record ID to one placement. The local `predict_game_totals` projection applies changes in reconciled net results and outstanding risk in the same transaction as each request change. Admission reads these totals for the current game. A round ceiling additionally checks all same-market attempts on both sides, using verified spending or the unresolved reservation once per attempt. Backups exclude the projection. Restoration rebuilds it from the validated attempts across all revisions. Unresolved submissions remain reserved. Parked funds cannot increase spending capacity. Backup validation checks revision references, digest ownership, event identities and order relationships. At each strategy proposal and order admission in recorded transition order, prior verified costs and unresolved reservations establish a lower bound on spending under that revision’s limit. The archive cannot establish when every release became known. Replacement counts include game revisions and order attempts within transaction requests. A replacement can remove records of unresolved exposure without changing anything on Sui.

A restored preparation is historical. Reconnecting the same wallet grants no permission to change it. Successful funding receipts preserve observed custody events and the wallet balance changes used to verify a withdrawal. The verified execution is saved before a later balance read. A new result card can show that observation with its own time. A card closed earlier retains the facts it displayed.

A current backup carries `format`, `network`, `exportedAt` and its product data. Its `format` must be exactly `sui-mcp.local-data.7`. Import rejects a different format, unknown or missing fields, invalid references or invalid raw quantities. Missing settings or activity arrays are not filled from defaults. Supported `function_scan` provenance remains part of the current format. A file is offered for download only when the same rules accept it for import. Validation failure leaves current data intact.

A failed execution leaves in the backup as it was observed. A backup that states `minimumReceiveFailure`, an execution `origin` or another derived conclusion is rejected. After import, the same rule derives the cause from the restored review and observation, and the result is marked `imported`. A scan keeps the endpoint host and a hash of the full endpoint URL, so a restored page can be continued only against the endpoint that returned it. A restored scan completes a window only when its pages, their recorded order and their source bounds prove it.

The first Review opening is recorded once, at or after its creation time even if the local clock moves backwards. The header and opening event use the same timestamp. Restore checks each review header against its recorded transitions and state snapshots in insertion order. A quote can expire within the same review revision. An admission must precede the reviewed expiry. Its mainnet receipt can arrive later. Each admitted request retains its revision and recorded signature-verification and submission times. Local transition times within one request are nondecreasing in stored order. Equal timestamps are valid. The completion transition owns the local recording time shown in the execution. The execution row and its result carry that same time, and restore rejects a record whose times differ. The chain receipt retains its own observation time. A stopped request can have no submission, and a recovered request can have an unknown outcome. These records remain public history after restore. They convey no wallet permissions.

With a new empty data directory, the runtime stores the built-in mainnet endpoints and initial Sui connection scope automatically. Custom endpoint configuration is optional; environment overrides retain their existing precedence. Wallet-dependent features require a new connection, while public-address reads do not. Empty local history does not imply an absence of on-chain transactions. Existing DB and backup files are not deleted by startup.

## Boundaries

The active account is the current connection's saved Sui read context. It is not signing authorization, login, custody or proof of ownership. Settings can suppress this context without changing the connection's fixed address or requests. Changing the wallet address requires disconnecting and reconnecting. Accounts retained in history are not current choices.

NDJSON event logs remain optional audit/debug logs. They are not the product activity source of truth. User-facing activity summaries read from SQLite. Event log write failures do not fail product session transitions or SQLite evidence writes.

Raw session tokens are not stored in SQLite. Live session records store token hashes for validation; this private state is separate from activity evidence and product backups. The activity-store evidence input types do not accept session token material, and review evidence JSON is checked with the same forbidden-field-name policy used for MCP output. Transaction bytes, signatures, serialized signing material, token-hash/session-token-like fields, seeds, mnemonics, and private-key-like field names are rejected before write. External proposal ingestion also rejects recognized Sui private-key strings, valid English BIP39 mnemonic phrases, obvious sensitive markers, and suspicious raw secret-like payloads before storing the sanitized requested intent. Generic asset metadata such as token symbols remains allowed.

The local settings table is not a secret store. It stores only allowlisted local preferences such as the Sui mainnet gRPC and GraphQL endpoints. It must not store database paths, tokens, credentials, private keys, mnemonics, seeds, or arbitrary API keys. Environment overrides such as `SUI_MCP_GRPC_URL` and `SUI_MCP_GRAPHQL_URL` can temporarily supersede stored endpoints without mutating the database.

Review intent capture follows one adapter convention: if an adapter wants the original requested intent materialized for activity queries, it must place that object at `ActionPlan.adapterData.requestedIntent`. The full `plan_json` remains the canonical action plan, and `intent_json` is only the query-friendly copy of that adapter-supplied intent.

### Private funding evidence

Ownership and simulation private artifacts use their own evidence formats
(`transaction-object-ownership-v3`, `review-time-simulation-v2`) to
bind transaction funding to the stored material. They cover real coin objects,
address withdrawals, gas reservations, and their observed balance/epoch facts.
Ownership evidence also names the exact version and digest, or the initial shared
version, of every object in the stored bytes. Evidence that names another
reference or another set of objects is rejected when it is read.
They are deeply copied and revalidated before admission, and are excluded from
public backup.

For a `Validity` transaction, both private funding descriptions retain the
epoch bounds, chain identifier, nonce and optional proposer list with its
committee epoch. A `ValidDuring` record keeps its own format. The ownership
evidence also records the epoch observed during preparation. See the
[SDK expiration checks](SDK_API.md#transaction-expiration) for the supported
forms and limits.

The runtime and the optional account-bound review smoke each use one material
store for computation and session verification within their own database.
When a live, unadmitted review needs verification, the session store recomputes
the transaction digest from the stored bytes and compares the decoded funding
terms with the private evidence. Re-reading the review does not fetch a new
epoch or extend the quote deadline.

Owner recovery removes private material; a new review recomputes funding proof. Historical public reviews,
admitted request facts, chain results and backup remain readable. Reading history
does not re-query funding or confer new signing authority.

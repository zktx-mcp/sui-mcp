# Signable Adapter and PTB Visualization Contract

This document defines the contract boundary for wallet-review adapters.
For the transaction types available in a running installation, see [MCP Tools](MCP_TOOLS.md#action-tools).

The backend builds local account-bound DeepBook transaction material and
binds its Sui digest to verified review evidence. An explicit permitted Review selection admits the wallet request.
The person approves the exact transaction in the wallet. Returned bytes and
signer must match the admission before submission. No model or card receives
transaction bytes or signatures.

The source-level schema for this contract lives in
`src/core/action/signableAdapterContract.ts`.

## Review evidence

The contract schema is implemented in TypeScript and Zod, and the runtime
DeepBook swap, Predict funding and Predict order reviews emit it. When an account-bound review
completes every evidence stage (local unsigned transaction material, internal
digest commitment, object ownership, action-specific terms, human-readable
review facts and review-time simulation), the review layer assembles those
private artifacts into a schema-validated `TransactionReviewData` and
publishes it as `transactionReviewData` only in the `ready_for_wallet_review`
state. Missing or invalid required evidence blocks approval. Swaps require
quote and policy provenance. A swap contract emission failure reports
`blockedReason: "wallet_review_contract_emit_missing"`. A missing diagram
alone leaves an emitted swap contract intact. Predict funding and orders
require both the contract and diagram. If either is unavailable at assembly,
the result is `refresh_required` with `review_update_failed` and the
`predict_contract` check.

If a stored swap failure's private evidence later becomes invalid, current state
retains the failure reason and stage provenance with `evidenceValidity:
"invalidated"` and removes the material-derived public summaries. Fresh
computation still validates every required summary; invalidation does not permit
a ready contract or wallet admission. Earlier recorded snapshots remain history.

`reviewedTransactionDigest` is a hash only. Private bytes travel directly from
the backend to the wallet through WalletConnect after atomic admission; there
is no browser handoff endpoint. The adapter contract itself never signs or
executes. The platform owns request authority and verified chain outcomes.

## Checks before wallet approval

This contract defines the data checks required before wallet admission; it does
not authorize a signature request. Only a permitted Review card action requests a wallet signature.
Submission requires individual approval in the wallet and backend checks.
The term signable adapter identifies this transaction-review contract, not a
claim that every displayed proposal is eligible for signing.

The backend binds review, simulation and wallet handoff to one transaction commitment.

- The commitment is a digest (hash) of the exact serialized transaction bytes
  that will be signed, represented as the Sui transaction digest. The commitment
  is a hash only; raw transaction bytes remain a prohibited output and must never
  appear in MCP or review responses.
- `humanReadableReview` must be derived from the transaction identified by that
  commitment.
- The review-time `simulation` must have been run against the transaction with
  that same commitment.
- Any bytes handed to the wallet must hash to that same commitment.

Review, simulation and handoff must have the same digest. If any is missing or differs,
the contract is invalid and signing stays blocked.

### Transaction byte lifecycle

The signable bytes must have exactly one origin and one handoff path, so an
adapter cannot display a commitment while signing different bytes through a side
channel:

- Origin: the bytes are produced only inside Sui MCP's review layer (the
  signable adapter), from material Sui MCP independently built or verified.
  They are never accepted from an external MCP or AI-client proposal.
- Storage: the bytes live only in the local review-server session keyed by
  `reviewSessionId`. They never appear in an MCP tool response or in the
  review-API JSON an AI client reads; those surfaces carry the commitment hash
  only.
- Only the backend sends bytes to the wallet for signing through WalletConnect.
  The configured Sui node also receives bytes for review simulation, signed
  material for submission and the required verification inputs for
  [zkLogin](WALLET_CONNECTION.md#transaction-approval). No browser signer or
  MCP response carries bytes or signatures.
- Binding: before requesting a signature, recompute the stored bytes' digest
  and require equality with both reviewed producers. Verify the returned bytes'
  digest and selected account's signature again before one backend submission.
- Admission: one request per review session/revision, consumed atomically with
  the card selection and public history. A different card cannot duplicate the
  request. Recomputing while signature/submission callbacks or initial chain
  observation remain unsettled is refused. Local timeout or stop does not prove
  remote cancellation or callback cleanup.
- Results: request status and chain success/failure are separate. Unknown
  outcomes retain the known digest and may be read again, never resubmitted.
  A later explicit reviewed revision has a new attempt while prior facts remain.

The DeepBook swap adapter requests a DEEP-fee quote first. A positive quoted fee can be allocated from the DEEP balance available after reserving any DEEP input principal. For a quote with zero DEEP allocation, a DEEP output, or insufficient available DEEP, it obtains an input-fee quote and builds with a zero-DEEP coin. The final quote supplies the principal, expected input spend and return, expected output, fee treatment and observation time. The Review shows a separate fee allocation only when the builder supplies a fee coin with positive value. An input-inclusive fee has no itemized amount. Gas is assessed separately.

The public quote and the account-bound Review date each quote when its final raw response arrives. The 30-second window for a new approval starts at that instant for the selected fee mode. Waiting for a fee-policy or account read consumes the remaining time.

Swap policy evidence v3 binds these facts to the material. The requested tolerance in basis points sets the raw minimum to `expected − floor(expected × bps / 10000)`. The adapter evaluates the selected quote after receipt and the 30-second deadline is exclusive. The installed adapter verifies its enforcement method against the decoded final transaction, including the payment asset and destination, principal, positive output floor, fee cap, and return of change. The minimum failure display requires a matching digest and guarded command or the precise protocol abort. Preserve the observed outcome when optional details fail validation. Public historical reviews retain the values recorded when prepared.

Predict account funding uses `predict_funding_review` without a market quote. Creation with an initial deposit binds both actions to one transaction. The shared contract binds the selected account, reviewed digest, gas, ownership and checks-enabled simulation. The funding review carries the existing wrapper exposure observed for this same account. A USDC movement carries the exact raw transfer quantity. Creation alone carries the gas budget. The movement and destination come from the verified transaction commands, and the output policy is `not_required_for_action`.

A `predict_order_review` binds one game revision, owner, wrapper, internal account, market, direction and account quote to the reviewed digest. The MCP request supplies proposed amounts and tolerance without establishing user authorship. The quote and request tolerance determine the adapter's floor. Card input and wallet approval remain separate. Its conditional floor is the first whole lot at or above the quoted gross winning payout reduced by the chosen basis points. The signed transaction caps the desk fee, checks the retained balance and passes the remaining budget and floor to `enqueue_exact_cost`. A checked read of the returned record enforces the strict pricing cutoff. Ownership, simulation and final material verification apply before wallet dispatch. SUI gas is separate. The floor applies only to a winning fill. Later queue evidence determines actual delivery.

For the installed swap adapter, `slippageOrMinOut.enforcement` identifies the checked output coin, recipient, raw floor, split command and exact reviewed digest. The quote supplies the expected amount. The adapter verifies the finalized commands and compares the selected account's simulated net changes after separating network gas. An installed swap review without this evidence is refused with `swap_output_guard_missing`.

`enforcement` freezes the two conditions that can show a missed minimum. One is the failure of the split command. The other is `protocolAbort`, the protocol's own lower-bound abort with its command, package, module, function and code. Review-time simulation reports `minimum_output_not_met`, and a verified receipt states `minimumReceiveFailure`, only when the observed failure of the same transaction matches one of them. An observed call other than the approved one rules it out. A failed call that the source did not return does not. A matching digest alone never states the cause. Receipts store the observed facts, and the cause is derived from them and this frozen evidence at each read.

This gate is enforced at the contract-schema layer. `transactionReviewDataSchema`
requires a `reviewedTransactionDigest` (the Sui transaction digest of the
transaction that will be signed, validated with the pinned SDK source of truth
`isValidTransactionDigest`; a digest only, never raw bytes) and binds
`humanReadableReview.transactionDigest` and `simulation.transactionDigest` to it
through a `superRefine` invariant (reusing the `requireEqual` cross-field helper)
that rejects any contract whose three commitments are missing, malformed, or
unequal (`src/core/action/signableAdapterContract.ts`,
`test/signableAdapterContract.test.ts`).

The private `prepareReviewedTransaction` session-store operation verifies stored
material and the reviewed digest. `WalletWorkflow` and its SQLite owner admit
the exact account/revision, verify wallet response bytes and signature, submit
once and record independently read receipt facts. Public output never gains
signing authority. Internal preparation is distinct from final user admission.

## Adapter Contract

A wallet-review adapter that returns this contract must regenerate or
independently verify action material inside Sui MCP before any wallet
handoff exists. External MCP or AI-client proposals remain untrusted structured
input and cannot become transaction-building authority.

The adapter contract requires these fields:

- `inputProvenance`: where the request came from, when it was captured, and why
  it remains untrusted until the local review layer regenerates and verifies it.
- `sourceReferences`: source metadata for pinned SDK registries, verified mainnet
  onchain metadata, wallet reads, quote evidence, simulation, validated request
  facts, or explicit user choices. A `sourceReferences` record is not itself a
  value-bearing fact. It identifies where a typed evidence claim came from.
- `evidenceClaims`: typed value-bearing claims for every safety-critical fact
  used by the payload. Each claim has a `factKind`, a `sourceEvidenceId` pointing
  to `sourceReferences[].id`, and the value fields required for that fact. The
  schema validates the claim against the safety-critical fact matrix and then
  validates that payload fields match their referenced claim values.
- `rawQuantities`: raw integer strings plus normalized Sui coin type, verified
  decimals, and unit source. `amountClaimId` must point to a
  `raw_quantity_amount` claim whose role, raw amount, and normalized coin type
  match the payload. Unit `unitClaimId` must point to a `unit_metadata` claim
  whose decimals, normalized coin type, and metadata source match the payload.
  Display amounts remain presentation-only.
- `gas`: review-time simulation evidence for gas quantities or a concrete
  unresolved reason. `gasBudgetRaw` and `gasUsedRaw` must point to
  `raw_quantity_amount` claims with `gas_budget` and `gas_used` roles, the Sui
  gas coin type, and raw MIST units. An unresolved gas status must point to a
  `gas_unresolved_status` claim. Gas object ownership must point to
  `object_ownership` claims whose ownership status is `owned_by_account`.
  `gasUsedRaw` is the nonnegative net simulation cost. If storage rebates exceed
  costs, omit this optional unsigned quantity and its claim; do not clamp it to
  zero. The verified gas budget remains available, and the review simulation
  retains the exact cost/rebate components and signed balance changes.
- `expiry`: review-time expiry status. `current` and `expired` require
  `checkedAt`, `expiresAt`, and `evidenceClaimId`; `current` requires
  `expiresAt` after `checkedAt`, and `expired` requires `expiresAt` at or before
  `checkedAt`. The referenced `expiry_status` claim must match the payload and
  must reference a `sourceReferences` record with `checkedAt` and `expiresAt`.
  `not_provided` and `not_applicable` must omit `expiresAt`, include
  `evidenceClaimId` and `reason`, and reference an `expiry_status` claim backed
  by `checkedAt` and `expiryStatus`.
- `slippageOrMinOut`: quote-linked max slippage and minimum-output policy when
  quote evidence is used. `quoteEvidenceClaimId` must point to a `quote_min_out`
  claim whose `quoteEvidenceId` and `minOutRaw` match the payload.
  `policySource: "user_explicit"` requires a separate `policyEvidenceClaimId`
  pointing to a `slippage_policy` claim backed by `user_explicit_choice` fields
  including `maxSlippageBps` and `userSelection`.
  `policySource: "adapter_policy_from_quote_evidence"` requires
  `policyEvidenceClaimId` pointing to a `slippage_policy` claim backed by quote
  evidence fields including `maxSlippageBps` and `minOutRaw`. If `minOutRaw` or
  `maxSlippageBps` appears in the payload, it must have the matching typed claim;
  stale or missing status does not make an unclaimed scalar safe to use.
  `minOutRaw` must also match a `rawQuantities[]` entry with role
  `minimum_output` so the raw integer has normalized coin type and verified
  decimals.
- `objectOwnership`: account-bound object ownership or shared-object facts. Each
  object must point to an `object_ownership` claim whose object id, owner account,
  and ownership status match the payload.
- `simulation`: the public Sui gRPC `transactionExecutionService.simulateTransaction`
  with validation checks enabled, identical returned transaction BCS and matching
  effects digest. The required normalized evidence fields are `effects`,
  `balanceChanges`, `objectTypes`, and `transaction`. The simulation payload must point to a `simulation_result`
  claim whose provider, status, required fields, missing fields, and failure
  reason match the payload.
- `humanReadableReview`: the fields a human must see before wallet
  authorization, matching the review-model concepts already exposed for
  non-signable proposal review.
- `outputBoundary`: the MCP and review UI exposure limit. Human-readable review,
  PTB visualization artifacts, diagnostics, and status checks are allowed.
  The required prohibited set is executable transaction material, serialized
  transaction material, wallet signature requests, private-key material, wallet
  authorization, signing data, signing readiness, and payment execution
  readiness. Each contract must include the whole prohibited set.

## Safety-Critical Fact Matrix

`SAFETY_CRITICAL_FACT_MATRIX` in `src/core/action/signableAdapterContract.ts`
is the contract's validation source of truth.

It defines the required source kind and source fields for these fact kinds:

- `raw_quantity_amount`, keyed by role: input, expected output, minimum output,
  gas budget, gas used, fee, and balance delta;
- `unit_metadata`, keyed by metadata source;
- `gas_unresolved_status`;
- `expiry_status`, keyed by status;
- `quote_min_out`;
- `slippage_policy`, keyed by policy source;
- `object_ownership`;
- `simulation_result`.

Payload fields do not cite `sourceReferences` records directly as proof. They cite
typed evidence claims, and those claims cite `sourceReferences` records. The schema
rejects payload values that do not match their typed claims.

## Consumer Invariant Matrix

`CONSUMER_INVARIANT_MATRIX` in
`src/core/action/signableAdapterContract.ts` defines extra requirements for
payload fields that consume typed claims. It is separate from
`SAFETY_CRITICAL_FACT_MATRIX`.

`SAFETY_CRITICAL_FACT_MATRIX` answers whether a typed claim has the required
source kind and source fields. `CONSUMER_INVARIANT_MATRIX` answers whether that
claim is valid for a specific payload use.

Current consumer invariants are:

- `gas.gasBudgetClaimId` must reference a `raw_quantity_amount` claim with role
  `gas_budget`, matching raw amount, and Sui gas coin type. The raw unit is MIST.
- `gas.gasUsedClaimId` must reference a `raw_quantity_amount` claim with role
  `gas_used`, matching raw amount, and Sui gas coin type. The raw unit is MIST.
- `gas.gasObjects[].ownershipClaimId` must reference an `object_ownership` claim
  with matching object id, matching owner account, and
  `ownership: "owned_by_account"`.

The current contract does not prove that a gas object is a `Coin<SUI>` object
type because the object-ownership claim does not carry object type evidence.
An adapter must not use object ownership alone as gas coin type evidence.

## PTB Visualization Artifact

The PTB visualization contract is for explaining a locally generated
transaction shape before wallet authorization. It is not wallet handoff.

The artifact may contain:

- `generatedAt`;
- `source`, including adapter id, plan id when available, source kind, renderer
  name, package name, and version;
- Mermaid `flowchart` text;
- diagnostics from the adapter, renderer, schema, or simulation;
- `unsupportedUse`, including transaction-building input, wallet authorization,
  signing data, signing readiness, payment execution readiness, and route
  recommendation;
- `executableMaterial.included: false`.

The artifact must not contain executable transaction material. Mermaid text and
diagnostic messages are screened for executable-material terms and long encoded
payloads.

## PTB Renderer Status

The pinned renderer dependency is `@zktx.io/ptb-model@0.5.0`. Review and
Receipt share `src/core/action/ptbGraph.ts`, which converts inputs and commands
into a Mermaid `flowchart` with `rawTransactionToIR` and
`transactionIRToMermaid`. Receipt uses the program read from the chain.
A missing diagram leaves the recorded result intact.

Review uses the decoded transaction bound to the commitment and checks
that the stored bytes still match. A mismatch declines the artifact.
When the backend saves or rechecks the review, the digest of the stored
bytes is recomputed to match the bound transaction material commitment.
No AI or model supplies the graph. The artifact passes
`ptbVisualizationArtifactSchema` screening before exposure and accompanies the
emitted wallet review contract as `reviewState.ptbVisualization`. PTB
visualization stays visualization-only evidence: it is not a runtime
transaction builder, not wallet handoff, and not a signing-readiness surface.

The producer emits the Mermaid flowchart as two parallel streams. `mermaid.text`
keeps raw package addresses for audit and copy. `mermaid.namedText` is a second
relabeled stream produced by `applyContractNamesToMermaid`
(`src/core/action/ptbGraph.ts`,
`src/core/action/contractNameRegistry.ts`): it labels registered packages
(`@deepbook/core`; the Sui framework `std`/`sui`/`sui_system`) and well-known
objects (`SuiSystemState`, `Clock`, `Random`, `DenyList`, `CoinRegistry`,
`AccumulatorRoot`) while keeping the raw addresses available. These names are a
display label, not a safety, ownership, or trust signal, and the renderer does not perform a fresh Move Registry lookup or verify
current package identity from a display label.

## Adapter Registration And Stage Vocabulary

Review adapters register through `ReviewAdapterDescriptor` entries in
`src/adapters/reviewAdapters.ts` (`buildSupportedReviewAdapterDescriptors`).
A descriptor supplies the adapter id, protocol, action kind, stage catalog id,
and the evidence computer; action-plan factories live in the adapter module
and are wired by the MCP layer. The platform keeps the
safety gates non-delegable: the typed evidence claim matrices, the commitment
equality gate, the adapter lifecycle validator registry
(`src/adapters/adapterLifecycleValidators.ts`), and the digest-gated byte
handoff all run outside adapter code. `src/core` contains no adapter imports;
a source-policy test enforces that boundary.

Stage vocabulary is a cross-adapter contract. Every stage catalog that reports
public review evidence must use these stage ids for these concepts, because the
core review-state schema binds public fields to them:

- `transaction_material_build_or_verify`: local unsigned material exists.
- `digest_commitment`: the Sui transaction digest is bound to the material.
- `object_ownership`: object ownership evidence is verified.
- `human_readable_review`: required before `reviewState.humanReadableReview`.
- `review_time_simulation`: required before `reviewState.simulation`.

Adapter acceptance gate: a new protocol enters as read-only tools or
non-signable proposal review first. A signable adapter is accepted only when it
produces every required evidence stage from independently built or verified
material, passes `transactionReviewDataSchema` without placeholder
values, and fails closed when any evidence is missing. Protocol names stay out
of public docs, runtime guidance, and MCP resources until a concrete
implementation or support decision exists.

## Verification

Tests must keep this contract in place before any adapter can use it:

- schema tests for required provenance, source-of-truth, raw quantity, gas,
  expiry, slippage or minimum output, object ownership, simulation, and
  human-readable review fields;
- tests that reject duplicate `sourceReferences[].id` and `evidenceClaims[].id`
  values;
- tests that reject every payload claim reference that does not resolve to a
  typed `evidenceClaims[].id`;
- tests that reject every `evidenceClaims[].sourceEvidenceId` that does not
  resolve to a `sourceReferences[].id`;
- tests that reject safety-critical claims whose source references resolve to the
  wrong source kind or to records missing the required fields for that claim;
- tests that reject payload values whose raw amounts, decimals, gas quantities,
  expiry values, minimum output, slippage policy, object ownership, or simulation
  status do not match their typed evidence claims;
- tests that reject metadata-only records as raw amount evidence and reject
  user-explicit slippage policy claims without explicit user-choice evidence;
- tests that reject raw signable quantity assets without normalized Sui coin
  types;
- tests that reject min-out or slippage scalar fields when they do not have typed
  evidence claims;
- tests that reject `minOutRaw` when it does not match a `rawQuantities[]` entry
  with role `minimum_output`;
- tests that require `gasBudgetRaw` and `gasUsedRaw` to use
  `raw_quantity_amount` claims with gas roles, the Sui gas coin type, and raw
  MIST units, or require unresolved gas status to use a `gas_unresolved_status`
  claim;
- tests that reject gas object references backed by object-ownership claims whose
  ownership status is not `owned_by_account`;
- tests that require every mandatory prohibited output boundary and every
  mandatory PTB unsupported-use boundary;
- tests that reject `current` or `expired` expiry status without timestamp
  evidence, source evidence, matching source fields, and the required
  `checkedAt`/`expiresAt` time relationship;
- tests that reject `not_provided` or `not_applicable` expiry status when it
  includes an `expiresAt` timestamp or omits the reason and source evidence for
  why timestamp evidence is unavailable;
- tests that require failed or unavailable simulation evidence to include a
  concrete `failureReason`;
- tests that reject display amounts, exponent notation, or floating-point values
  as raw quantities;
- tests that reject PTB visualization artifacts containing executable-material
  terms or long encoded payloads;
- MCP/review output tests using the shared forbidden-field-name policy;
- documentation tests that keep PTB visualization described as visualization
  only, not transaction material, signing readiness, or payment execution
  readiness.

## Transaction funding and ownership

The supported swap adapters retain the SDK's coin-object and address-balance
selection. The private ownership evidence verifies the stored transaction's
sender, gas payer, real object references, address withdrawals, and gas funding
against the reviewed account and verified mainnet source. The same description
must match the checks-enabled simulation and the material rechecked for admission.

`transaction-object-ownership-v3` records the reference of every real object as
the stored bytes name it: the exact version and digest, or the initial shared
version of a shared object. The mainnet read must return the same reference
before its owner is accepted. A different reference returns `refresh_required`
with `quote_stale` and the check `transaction_object_reference_mismatch`. An
unreadable or incomplete object read is `object_resolution_failed`. A simulation
result, successful or failed, is used only when it names the reviewed digest and
returns exactly the submitted bytes.

An empty gas payment array means address-balance gas; it is not missing gas
evidence. It requires a `ValidDuring` or `Validity` epoch window bound to mainnet. It also
requires enough address SUI to cover both explicit SUI withdrawals and the gas budget.
The [SDK build and funding checks](SDK_API.md#transaction-expiration) run in
sequence. An empty, duplicate or out-of-order proposer list fails during the
DeepBook build with `deepbook_transaction_material_build_failed`. For a built
transaction, the `Validity` window, nonce and `allowedProposers` restriction
stay unchanged in the bytes and private evidence. The funding check applies
the restriction only at its own epoch. It rejects timestamp bounds, windows
wider than two epochs, another chain or an uncovered observation epoch with
a specific `transaction_funding_*` check. The node checks committee and gas-price
limits during checks-enabled simulation.

A gas reservation
reference is an address-balance reservation, not a Coin<SUI> object. Its account,
asset, chain, amount and epoch are verified; any real gas coins alongside it
retain their ownership/type checks. Explicit address withdrawals and reservations
are summed per coin type without counting the gas budget twice. Observed balances
are review-time facts, not locked funds or execution guarantees.

Only real gas coins produce `gas.gasObjects` and object-ownership claims. The
public optional field remains absent when no such objects are used. Private
funding evidence is required in either case; omitting all funding checks does not
produce a valid review. The existing human review evidence explains the funding
form without publishing private artifacts or creating signing authority.

Different gas owners, sponsor withdrawals, unsupported reservation formats, and
unverified funding remain blocked. The gas funding method leaves each
adapter’s required amount, ownership, human review, simulation, wallet
approval and digest checks intact. Swaps and Predict orders also retain
their respective quote checks.

The current review producer uses `client.transactionExecutionService.simulateTransaction`.
A stored public record identifies the provider that produced its evidence; reading
that record does not select a simulation fallback or create new funding proof.
Returned BCS is compared privately and is never added to evidence, cards, backups or logs.

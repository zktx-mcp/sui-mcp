import { Client, InMemoryTransport, type CallToolResult } from "@modelcontextprotocol/client";
import { McpServer } from "@modelcontextprotocol/server";
import { EXTENSION_ID, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import { registerSettingsTools } from "../src/mcp/tools/settings/index.js";
import { registerPredictFundsTools } from "../src/mcp/tools/read/predictFunds.js";
import { registerActionTools } from "../src/mcp/tools/action/prepareSuiActionReview.js";
import { join } from "node:path";
import { registerSessionStatusTools } from "../src/mcp/tools/session/statusTools.js";
import { registerExecutionResultTools } from "../src/mcp/tools/session/executionResultTools.js";
import { cardSnapshotSchema, CARD_METADATA_KEY } from "../src/mcp-ui/contracts.js";
import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { bcs } from "@mysten/sui/bcs";
import { GrpcTypes } from "@mysten/sui/grpc";
import { normalizeSuiAddress, SUI_TYPE_ARG } from "@mysten/sui/utils";
import { AccountWrapper, accountEvents, getAccountConfig } from "@mysten/deepbook-v3/account";
import { MAINNET_CONFIG as cfg, deriveQueueId, delayedExecutionConfigMoveCalls,
  expiryMarketMoveCalls, queueEvents, POS_INF_TICK } from "@mysten/deepbook-v3/predict";
import { predictReviewComputer, predictOrderIntent, predictOrderPlan } from "../src/adapters/deepbook/predictFundingReview.js";
import { verifyPredictOrder } from "../src/adapters/deepbook/predictOrderCommands.js";
import { validateSupportedAdapterLifecycle } from "../src/adapters/adapterLifecycleValidators.js";
import { createTransactionObjectOwnershipProducer } from "../src/core/action/transactionObjectOwnershipProducer.js";
import { createReviewTimeSimulationProducer } from "../src/core/action/reviewTimeSimulationEvidence.js";
import { minimumWinningQuantity, reviewedOrder } from "../src/core/action/predictOrder.js";
import { validateBackupBytes } from "../src/core/activity/localDataValidation.js";
import * as markets from "../src/core/read/deepbookPredict.js";
import { addressFundingSource } from "../src/core/read/walletBalance.js";
import { predictAccountIdentity } from "../src/core/read/predictAccountIdentity.js";
import { observePredictOrder } from "../src/core/read/predictOrderHistory.js";
import { confirmOrderWindow } from "../src/core/read/predictOrder.js";
import { GAME_PAGE_SIZE, SqlitePredictPreparations } from "../src/core/session/sqlitePredictPreparations.js";
import { commitLocalTransactionMaterial } from "../src/core/session/transactionMaterialStore.js";
import { WalletUserRejectedError } from "../src/core/session/walletConnection.js";
import { reconcileOrder } from "../src/core/session/predictOrderAccounting.js";
import type { SettingsView } from "../src/core/session/settingsOperation.js";
import { settingsWorkflowFixture, confirmSettingsRecords, connectPredictReads } from "./fixtures/settingsWorkflow.js";
import { deferred, walletWorkflowFixture } from "./fixtures/walletWorkflow.js";
import { predictFixture } from "./fixtures/predict.js";
import { BUILD_CHAIN, createDeepbookBuildClient } from "./fixtures/deepbookBuildClient.js";
import { createSuccessfulReviewTimeSimulationClient } from "./fixtures/reviewTimeSimulation.js";
import { reviewRenderer } from "../src/mcp-ui/view/review.js";
import { attemptStatus } from "../src/predict/games.js";
import { installCardDocument } from "./fixtures/cardDom.js";

it("requires explicit tolerance and rounds a conditional floor upward in whole lots", () => {
  expect(minimumWinningQuantity(10_010_000n,123)).toBe(9_890_000n);
  expect(minimumWinningQuantity(10_010_000n,0)).toBe(10_010_000n);
  expect(minimumWinningQuantity(10_010_000n,9999)).toBe(10_000n);
  const intent = { type: "predict_order", preparationId: randomUUID(), revision: 1, marketId: predictFixture().market.id,
    side: "DOWN", budgetUsdc: "5", referenceRaw: "45000000000000", expiresAt: new Date(120000).toISOString() };
  expect(predictOrderIntent.safeParse(intent).success).toBe(false);
  expect(predictOrderIntent.safeParse({ ...intent, slippageBps: 0 }).success).toBe(true);
  expect(predictOrderIntent.safeParse({ ...intent, slippageBps:0, expiresAt:"1970-01-01T00:02:00.0001Z" }).success).toBe(false);
});

const { orderDesk, queueRegistry, protocolConfig, oracleRegistry } = cfg.objects;
const btc = cfg.underlyings.BTC;
if (!orderDesk || !queueRegistry || !btc || !cfg.packages.predictOrdersV1 || !cfg.packages.predictOrders) {
  throw Error("Missing mainnet BTC order deployment");
}
const queuePrefix = cfg.packages.predictOrdersV1 + "::queue_events::";
const accountConfig = getAccountConfig("mainnet");
const marketId = predictFixture().market.id, queueId = deriveQueueId(queueRegistry,marketId);
const registry = [orderDesk,protocolConfig,oracleRegistry,btc.pythFeed,btc.blockScholesValueStore,
  btc.blockScholesSviStore,normalizeSuiAddress("0x6"),normalizeSuiAddress("0xacc")];
const policy = delayedExecutionConfigMoveCalls.DelayedExecutionPolicy.serialize({
  delay_ms: 800n, stall_timeout_ms: 5000n, stuck_threshold_ms: 1500n, gap_wait_ms: 2000n, pyth_price_buffer_ms: 0n,
  pyth_channel: 3, svi_max_age_ms: 60000n, mint_capacity: 100n, sell_capacity: 100n, per_account_cap: 5n,
  order_fee: 20000n, min_sell_quantity: 10000n, settle_refund_batch: 450n, settle_payout_batch: 900n
}).toBytes();
const quote = expiryMarketMoveCalls.MintQuote.serialize({ quantity: 10010000n, entry_probability: 490000000n, premium: 4904900n,
  trading_fee: 80000n, fee_incentive_subsidy: 10000n, builder_fee: 0n, penalty_fee: 0n, inventory_impact_charge: 2000n, all_in_cost: 4976900n }).toBytes();

function event(eventType: string, sender: string, value: Uint8Array) { return { eventType, sender, contents: { value } }; }
function transaction(digest: string, checkpoint: bigint, sender: string, events: ReturnType<typeof event>[]) {
  return { digest, checkpoint, transactionIndex: 1n, transaction: { sender },
    effects: { status: { success: true }, transactionDigest: digest, eventsDigest: "present" }, events: { events } };
}
function placement(account: string, digest: string, newBalance: bigint) {
  const { accountId } = predictAccountIdentity(account);
  const zero = { magnitude: 0n, is_negative: false };
  const placed = queueEvents.OrderEnqueued.serialize({ expiry_market_id: marketId, record_id: 7n, account_id: accountId, kind: 2,
    request: { lower_tick: 45000n, higher_tick: POS_INF_TICK, quantity: 0n, max_premium: 0n, max_cost: 4980000n, min_quantity: 9890000n,
      max_probability: 0n, min_probability: 0n, min_proceeds: 0n },
    position: { order_id: 0n, root_id: 0n, opened_at_ms: 0n },
    timing: { placed_at_ms: 64000n, earliest_price_ms: 64800n, tau_ms: 64800n, deadline_ms: 69800n, cutoff_ms: 105000n, pyth_channel: 3 },
    vol: { pyth_source_id: 1, bs_spot: 1n, bs_forward: 1n, svi_a: zero, svi_b: 1n, svi_rho: zero, svi_m: zero,
      svi_sigma: 1n, bs_spot_source_timestamp_ms: 63000n, bs_forward_source_timestamp_ms: 63000n, svi_source_timestamp_ms: 63000n },
    budget: 4980000n, order_fee: 20000n, cash_need: 0n, subsidy_bound: 0n, builder_code_id: null, referrer_account_id: null,
    source_record_id: null, market_cash: 0n, required_cash: 0n, waiting_cash_need: 0n, onchain_timestamp_ms: 64000n }).toBytes();
  const debit = accountEvents.Withdrawn.serialize({ account_id: accountId, coin_type: cfg.quoteCoinType.slice(2), amount: 5000000n, new_balance: newBalance }).toBytes();
  return transaction(digest,6n,account,[event(accountConfig.accountPackageId + "::account_events::Withdrawn",account,debit),
    event(queuePrefix + "OrderEnqueued",account,placed)]);
}

// These restores check Predict history. settingsWorkflow.test.ts covers the same
// validation across the worker boundary.
const restoreFixture = () => settingsWorkflowFixture({
  validateUpload: async bytes => validateBackupBytes(bytes,validateSupportedAdapterLifecycle) });

it.each(["strategy","strategy recovery","strategy deadline","opposing","payment","refund","declined","late","settings","revised","balance","fee","unknown","obsolete","interrupted"] as const)(
  "binds a WalletConnect order from reviewed bytes to the recorded game and keeper evidence (%s)", async scenario => {
  let client: ReturnType<typeof createDeepbookBuildClient>;
  const f = await walletWorkflowFixture({ confirmOrder: (t,signal) => confirmOrderWindow(client,t,signal),
    observeOrder: (o,d,signal) => observePredictOrder(client,o,d,signal) });
  const setup = scenario.startsWith("strategy") ? await settingsWorkflowFixture({existingWallet:f}) : undefined;
  const mcp = new McpServer({ name: "predict-fixture", version: "1" });
  const host = new Client({ name: "predict-host", version: "1" },
    { capabilities: { extensions: { [EXTENSION_ID]: { mimeTypes: [RESOURCE_MIME_TYPE] } } } });
  try {
    const { account } = f, identity = predictAccountIdentity(account), { wrapperId,accountId } = identity;
    const mutableSharedIds = [marketId, queueId, wrapperId];
    const shared = [...registry, ...mutableSharedIds];
    client = createDeepbookBuildClient({ expectedChainIdentifier: BUILD_CHAIN, sharedObjectIds: shared, mutableSharedIds });
    const { connection } = await f.approve(), connectionId = connection.connectionId;
    const db = f.run(() => f.activity.createSettingsWorkflowStore(f.ownerId)).db;
    const games = new SqlitePredictPreparations(db);
    let preparationId:string = randomUUID();
    const prepare = (change: Parameters<typeof games.confirm>[0]["change"]) =>
      f.run(() => games.confirm({ ...identity, connectionId, change }, preparationId,f.now()));

    const update = () => prepare({ kind: "update", preparationId, revision: 1, allowanceRaw: "20000000" });
    const { market,gates,sample,latest } = predictFixture();
    if (setup) {
      latest.source_timestamp_ms = "61000";
      latest.value.feed_update_timestamp_us = "61000000";
    }
    vi.spyOn(markets,"predictMarkets").mockResolvedValue({ current: { ...market,tickSize: 1000000000n },previous: null } as never);
    vi.spyOn(markets,"readMarketQueue").mockImplementation(async () => ({ ...gates, queueId, refusal: { mint: null },
      protocol: { ...gates.protocol,noTradeWindowMs: gates.noTrade }, desk: { policy: sample.policy } }) as never);
    let time = 61000n, checkpoint = 5n, balance = setup ? 30000000n : 7000000n;
    const bag = { id: normalizeSuiAddress("0x98"), size: 0n };
    const content = AccountWrapper.serialize({ id: wrapperId, account: { account_id: accountId, owner: account, receive_address: wrapperId,
      balances: bag, settlements: bag, referrer_account_id: null, referrer_receive_address: null } }).toBytes();
    vi.spyOn(client.ledgerService,"getServiceInfo").mockImplementation(() => ({ response: Promise.resolve({
      chainId: BUILD_CHAIN, timestamp: { seconds: time/1000n,nanos: 0 }, checkpointHeight: checkpoint }) }) as never);
    vi.spyOn(client.core,"getObject").mockImplementation(async ({ objectId }) => ({ object: { objectId,
      type: accountConfig.accountPackageId + "::account::AccountWrapper",owner: { $kind: "Shared" },content } }) as never);
    vi.spyOn(client.core,"simulateTransaction").mockImplementation(async ({ transaction }) => {
      if (transaction instanceof Uint8Array) throw Error("Expected read transaction");
      const calls = transaction.getData().commands.map(c => c.MoveCall?.function);
      if (calls.length > 2) expect(calls).toEqual(["load_live_pricer","quote_mint_exact_cost_for_account","policy"]);
      const values = calls.length > 2 ? [new Uint8Array(),quote,policy] : [new Uint8Array(),bcs.u64().serialize(balance).toBytes()];
      return { $kind: "Transaction",commandResults: values.map(bytes => ({ returnValues: [{ bcs: bytes }] })) } as never;
    });
    const materialStore = f.run(() => f.activity.createTransactionMaterialStore());
    const options = { materialStore, network: "mainnet" as const, chainIdentifier: BUILD_CHAIN, expectedChainIdentifier: BUILD_CHAIN };
    const ownership = createTransactionObjectOwnershipProducer({ ...options, fundingSource: addressFundingSource(client), objectSource: { async getObject({ objectId }) {
      return { object: { objectId,digest: "7".repeat(44),version: "1",owner: shared.includes(objectId) ? { $kind: "Shared",Shared:{initialSharedVersion:"1"} }
        : { $kind: "AddressOwner", AddressOwner: account }, type: shared.includes(objectId) ? "0x2::clock::Clock" : "0x2::coin::Coin<" + SUI_TYPE_ARG + ">" } };
    } } });
    const source = createSuccessfulReviewTimeSimulationClient(account,{ balanceChanges: [{ address: account,coinType: SUI_TYPE_ARG,amount: "-130" }] });
    f.computation.adapters = { ...f.computation.adapters, deepbook_predict_order: predictReviewComputer({ clientForRead: () => client,
      materialStore,ownership,simulate: createReviewTimeSimulationProducer({ ...options,client: source }),
      game: (a,s,id) => f.activity.predictGame(a,s,id) }) };
    const deps = { sessions:f.sessions, activityStore:f.activity, workflow:f.workflow, logger:f.logger, cards:{store:f.cards} };
    let slot = 1, rollover = false, sameCheckpoint = false, later = false;
    if (setup) {
      registerSettingsTools(mcp,{...deps,localSettings:setup.localSettings,cards:{store:setup.cards}});
      registerPredictFundsTools(mcp,{...deps,predictHistory:()=>({
        clock:async () => ({time:301000n,checkpoint:12n}),
        read:async expiries => expiries.map(expiresAt => {
          const n = Date.parse(expiresAt)/60000-1;
          return {kind:"market",marketId:n===1 ? marketId : normalizeSuiAddress("0x"+n),expiresAt,referenceRaw:String(market.reference),
            tickSize:"1000000000",priceRaw:String(market.reference+1n),checkpoint:"12",
            registryRead:{start:{checkpoint:"12",ledgerMs:"301000"},endLedgerMs:"301000"}};
        })
      }),readService:{ readDeepbookPredict:(input,signal,lock) => {
        const opens = BigInt(slot)*60000n;
        let read = 0;
        return markets.observePredict(() => ({
          clock:async () => {
            const crossed = rollover && read++ > 0;
            return {time:opens+(crossed ? 60000n : later ? 2000n : 1000n),
              checkpoint:BigInt(slot+4)+(later || crossed && !sameCheckpoint ? 1n : 0n)};
          },
          sample:async expires => ({...sample,current:{...market,opens,expires,id:slot===1 ? market.id : normalizeSuiAddress("0x"+slot)}})
        }),input,signal,lock);
      }}});
    }
    registerActionTools(mcp,deps);
    registerExecutionResultTools(mcp,deps);
    registerSessionStatusTools(mcp,deps);
    const [transport, peer] = InMemoryTransport.createLinkedPair();
    await f.run(() => mcp.connect(peer));
    await host.connect(transport);
    const call = (name:string,args:Record<string,unknown>,threadId="original-thread-id") =>
      f.run(() => host.callTool({name,arguments:args,_meta:{threadId}})) as Promise<CallToolResult>;
    function cardFrom(result:CallToolResult,review=false) {
      expect(result.isError,JSON.stringify(result.content)).toBeFalsy();
      const {data} = result.structuredContent as {data:{card:unknown}};
      return {snapshot:cardSnapshotSchema.parse(review ? data.card : data),
        permission:(result._meta![CARD_METADATA_KEY] as {permission:string}).permission};
    }
    const changeGame = async (predictPreparation:Record<string,unknown>) => {
      const card = cardFrom(await call("settings_create_local_settings_session",{predictPreparation}));
      const {operationId,predictPreparation:preview} = card.snapshot.data as SettingsView;
      expect(preview?.next.rules?.strategy?.slippageBps).toBe(123);
      expect((await setup!.act(card,{action:"settings_confirm_predict_preparation",operationId})).error).toBeUndefined();
      return preview!.next;
    };
    const start = {kind:"start",principalRaw:"30000000",allowanceRaw:"30000000",retainedRaw:"2000000",
      rules:{orderLimitRaw:"5000000",roundLimitRaw:"5000000",strategy:{instructions:"Skip the fourth round.",
        discretion:"Choose direction and spend up to the confirmed limits.",slippageBps:123}}};
    if (setup && scenario === "strategy recovery") {
      const draft = cardFrom(await call("settings_create_local_settings_session",{predictPreparation:start}));
      const operationId = (draft.snapshot.data as SettingsView).operationId;
      const restart = await setup.prepare({ kind:"restart_wallet_service" });
      await setup.confirm(restart);
      await vi.waitFor(async () => expect((await setup.read(restart)).snapshot.data).toMatchObject({result:{outcome:"completed"}}));
      expect(f.run(() => f.workflow.resolveReviewTarget(true))).toMatchObject({status:"available",account,connectionId});
      expect((await setup.read(draft)).snapshot.data).toMatchObject({allowedActions:["settings_cancel"],
        predictPreparation:{available:false,unavailableMessage:expect.stringContaining("earlier wallet service run")}});
      expect((await setup.act(draft,{action:"settings_confirm_predict_preparation",operationId})).error?.code).toBe("card_conflict");
      expect(f.run(() => games.list(account))).toEqual([]);
    }
    const prep = setup ? await changeGame(start) :
      prepare({ kind: "start",principalRaw: "100000000", allowanceRaw: "30000000", retainedRaw: "2000000",
        ...(scenario==="opposing" ? {rules:{orderLimitRaw:null,roundLimitRaw:"5000000",strategy:null}} : {}) });
    preparationId = prep.preparationId;
    const check = (revision:number,extra={},thread="original-thread-id") => call("session_check_predict_strategy",{preparationId,revision,...extra},thread);
    const finalInput = async (reviewSessionId:string) => {
      const status = await call("session_get_review_status",{reviewSessionId});
      expect(status.structuredContent).toMatchObject({data:{statusCategory:"final",orderReviewIssue:expect.stringContaining("cannot be replaced")}});
      const wait = await call("session_wait_execution_result",{reviewSessionId});
      expect(wait.structuredContent).toMatchObject({data:{statusCategory:"final",waitOutcome:"status_reached"}});
      const pending = await call("session_get_interaction_status",{});
      expect(pending.structuredContent).toMatchObject({data:{pendingReviewSessions:{items:expect.not.arrayContaining([
        expect.objectContaining({reviewSessionId})])}}});
    };
    if (setup) {
      expect((await f.run(() => host.callTool({name:"session_check_predict_strategy",arguments:{preparationId,revision:1}}))).isError).toBe(true);
      expect((await check(1,{},"different")).isError).toBe(true);
      const observed = await check(1);
      expect(observed.structuredContent,JSON.stringify(observed.content)).toMatchObject({data:{decision:{marketId,
        deadline:new Date(f.now().getTime()+43200).toISOString(),choice:{kind:"observed"}}}});
      if (scenario==="strategy") {
        later = true;
        expect((await check(1)).structuredContent).toMatchObject({data:{
          decision:{referenceRaw:"45000000000000",observation:{observedAt:new Date(61000).toISOString()}},
          snapshot:{observation:{observedAt:new Date(62000).toISOString()}},
          userAnswerUse:{canAnswer:expect.arrayContaining([expect.stringContaining("billionths of USD per BTC"),
            expect.stringContaining("spot.freshness"),expect.stringContaining("recorded settlement"),
            expect.stringContaining("later snapshot cannot replace")])}}});
        later = false;
      }
    }
    const intent = predictOrderIntent.parse({ type: "predict_order", preparationId,revision: 1,marketId,
      side: scenario === "balance" ? "DOWN" : "UP",referenceRaw: String(market.reference),
      expiresAt: new Date(120000).toISOString(),budgetUsdc: "5",slippageBps: 123 });
    const direct = scenario === "payment" ? {...intent,expiresAt:"1970-01-01T00:02:00Z"} : intent;
    const firstReason = "First round within budget";
    const proposal = setup ? {...direct,strategyReason:firstReason} : direct;
    if (setup) {
      expect((await call("action_start_review",{intent:proposal},"different")).isError).toBe(true);
      expect((await call("action_start_review",{intent:{...proposal,slippageBps:124}})).isError).toBe(true);
      expect((await call("action_start_review",{intent:{...proposal,budgetUsdc:"6"}})).isError).toBe(true);
    }
    const packet = await call("action_start_review",{intent:proposal});
    expect(packet.isError,JSON.stringify(packet.content)).toBeFalsy();
    const { data: initial } = packet.structuredContent as { data: { card: unknown; reviewSessionId: string } };
    const { permission } = packet._meta![CARD_METADATA_KEY] as { permission:string };
    const open = { snapshot:cardSnapshotSchema.parse(initial.card), permission };
    if (scenario === "strategy recovery") {
      const outcome = () => f.run(() => f.activity.predictRounds.report(account,{preparationId},f.workflow))!.rounds[0]!.decision;
      f.removeSession("fixture-topic");
      await vi.waitFor(() => expect(outcome()?.ended).toBe("interrupted"));
      const ended = await f.read(open);
      expect(ended.snapshot).toMatchObject({state:"closed",reason:"failed",data:{result:{message:expect.stringContaining("confirmed absent")}}});
      expect(ended.snapshot.error).toContain("cannot be replaced");
      f.advance(Date.parse(open.snapshot.expiresAt)-f.now().getTime()+1);
      expect(outcome()?.ended).toBe("interrupted");
      const backup = f.run(() => f.localData.exportLocalDataSync());
      const restored = await restoreFixture();
      try {
        await confirmSettingsRecords(restored, backup);
        const w = restored.wallet;
        expect(w.run(() => w.activity.predictRounds.report(account,{preparationId},w.workflow))!.rounds[0]!.decision)
          .toMatchObject({ended:"interrupted",attemptId:null});
      } finally { await restored.close(); }
      expect(f.sign).not.toHaveBeenCalled();
      return;
    }
    if (setup) {
      const duplicate = await call("action_start_review",{intent:proposal});
      expect(duplicate.isError).toBe(true);
      expect(JSON.stringify(duplicate.content)).toContain(initial.reviewSessionId);
      expect(duplicate._meta?.[CARD_METADATA_KEY]).toBeUndefined();
    }
    if (scenario === "obsolete") {
      const proposal = { reviewSessionId:initial.reviewSessionId, reviewRevision:0,
        plans:[{ actionKind:"predict_order",adapterData:{referenceRaw:"45000000000000",budgetRaw:"5000000",slippageBps:123} }] };
      const units = { canAnswer:expect.arrayContaining([expect.stringContaining("proposed terms only"),
        expect.stringContaining("billionths of USD per BTC"),expect.stringContaining("millionths of USDC"),
        expect.stringContaining("basis points")]) };
      const pending = await f.run(() => host.callTool({ name:"session_get_interaction_status", arguments:{} }));
      expect(pending.structuredContent).toMatchObject({data:{ pendingReviewSessions:{items:[proposal]},userAnswerUse:units }});
      for (const name of ["session_get_review_status","session_get_execution_result","session_wait_execution_result"]) {
        const reply = await f.run(() => host.callTool({name,arguments:{reviewSessionId:initial.reviewSessionId}}));
        expect(reply.structuredContent).toMatchObject({data:{...proposal,userAnswerUse:units}});
        expect(reply.structuredContent).not.toHaveProperty("data.reviewState.humanReadableReview");
        expect(reply.structuredContent).not.toHaveProperty("data.request");
        expect(reply.structuredContent).not.toHaveProperty("data.orderReviewIssue");
        expect(reply.structuredContent).not.toHaveProperty("data.userAnswerUse.answerFields",
          expect.arrayContaining(["reviewState.humanReadableReview.order"]));
      }
    }
    if (scenario==="strategy deadline") {
      expect(open.snapshot.data).toMatchObject({nextStateReadAfterMs:43200,automaticAction:{action:"prepare_review"}});
      time = 71000n;
      checkpoint = 6n;
    }
    expect((await f.act(open,{ action:"prepare_review",reviewRevision:0,account,connectionId })).error).toBeUndefined();
    const session = await vi.waitFor(async () => {
      const value = await f.run(() => f.sessions.getReviewSession(initial.reviewSessionId,f.now));
      expect(value?.status, JSON.stringify(value?.reviewState)).toBe("ready_for_wallet_review");
      return value!;
    });
    const card = await f.read(open);
    if (scenario==="strategy deadline") {
      expect(card.snapshot.data).toMatchObject({orderApprovalRemainingMs:33200,allowedActions:expect.arrayContaining(["request_signature"])});
      f.advance(33200);
      const closed = await f.read(card);
      expect(closed.snapshot).toMatchObject({state:"closed",reason:"expired",data:{allowedActions:[],review:{status:"refresh_required"}}});
      expect(closed.snapshot.data).not.toHaveProperty("automaticAction");
      await finalInput(session.id);
      expect((await f.act(card,{action:"prepare_review",reviewRevision:session.reviewRevision,account,connectionId})).error).toBeDefined();
      expect(f.run(() => f.activity.predictRounds.report(account,{preparationId},f.workflow))!.rounds[0]!.decision)
        .toMatchObject({ended:"expired",deadline:f.now().toISOString(),attemptId:null});
      expect(f.sign).not.toHaveBeenCalled();
      return;
    }
    const contract = session.reviewState!.transactionReviewData!;
    expect(contract.inputProvenance).not.toHaveProperty("userSelectionSource");
    expect(contract.sourceReferences.some(row => row.kind === "user_explicit_choice")).toBe(false);
    expect(contract.slippageOrMinOut).toMatchObject({ policySource:"adapter_policy_from_quote_evidence", maxSlippageSource:"action_request" });
    const t = reviewedOrder(session.reviewState)!;
    expect(t).toMatchObject({ selection:{expiresAt:"1970-01-01T00:02:00.000Z"}, minQuantityRaw:"9890000",maxCostRaw:"4980000",feeRaw:"20000",balanceRaw:setup ? "30000000" : "7000000" });
    const artifacts = f.run(() => f.activity.createPrivateReviewArtifactStore().get(session.id))!;
    const material = await f.run(() => commitLocalTransactionMaterial(materialStore,artifacts.transactionMaterial!,f.now()));
    const data = material.transactionData;
    expect(data.commands.map(c => c.MoveCall?.function)).toEqual(["policy","order_fee","checked_sub","destroy_some","load_account",
      "balance","checked_sub","destroy_some","generate_auth","enqueue_exact_cost","order","destroy_some","timing","tau_ms","checked_sub","destroy_some"]);
    expect(data.commands[9]?.MoveCall?.package).toBe(cfg.packages.predictOrders);
    expect(data.commands[8]?.MoveCall?.package).toBe(accountConfig.accountPackageIdLatest);
    expect(data.commands[10]?.MoveCall?.arguments[1]).toMatchObject({ Result:9 });
    const amount = (command: number, arg: number) => {
      const ref = data.commands[command]!.MoveCall!.arguments[arg]!;
      if (ref.$kind !== "Input") throw Error("Expected pure argument");
      return bcs.u64().parse(Buffer.from(data.inputs[ref.Input]!.Pure!.bytes,"base64"));
    };
    expect(data.gasData.owner).toBe(account);
    expect([amount(2,0),amount(6,1),amount(14,0)]).toEqual(["20000","7000000","104999"]);
    expect([10,11,12,13].map(i => amount(9,i))).toEqual([
      ...(intent.side === "UP" ? ["45000",String(POS_INF_TICK)] : ["0","45000"]), "4980000","9890000"]);
    const changed = structuredClone(data);
    changed.commands[9]!.MoveCall!.arguments.reverse();
    expect(() => verifyPredictOrder(changed,t,artifacts.transactionObjectOwnership!)).toThrow();
    installCardDocument();
    const view = reviewRenderer.controls(card.snapshot,() => {},undefined);
    expect(view.node.textContent).toContain("9.89 USDC");
    view.dispose?.();
    const input = { action:"request_signature",account,connectionId,reviewRevision:session.reviewRevision,clientClickAt:f.now().toISOString() };
    const request = () => f.run(() => f.records.currentRequest(session.id))!;
    const ledger = (p=prep) => f.run(() => games.ledger(p));
    if (scenario === "obsolete") {
      const status = () => f.run(() => host.callTool({ name:"session_get_review_status", arguments:{ reviewSessionId:session.id } }));
      const ready = await status();
      expect(ready.structuredContent).toMatchObject({ data:{ reviewState:{ humanReadableReview:{ order:{ selection:{
        referenceRaw:"45000000000000",budgetRaw:"5000000",slippageBps:123 } } } },
        userAnswerUse:{canAnswer:expect.arrayContaining([expect.stringContaining("billionths of USD"),
          expect.stringContaining("millionths of USDC"),expect.stringContaining("basis points"),
          expect.stringContaining("preparations[].ledger.capacityRaw")])} } });
      expect(card.snapshot.data).toMatchObject({ allowedActions:expect.arrayContaining(["request_signature"]),
        orderApprovalRemainingMs:Date.parse(t.approvalDeadline) - f.now().getTime() });
      update();
      const stale = await f.read(card);
      expect(stale.snapshot.data).toMatchObject({ allowedActions:["cancel"],nextStep:{ kind:"request_review",
        message:expect.stringContaining("current game settings") } });
      expect(stale.snapshot.data).not.toHaveProperty("orderApprovalRemainingMs");
      expect(stale.snapshot.data).not.toHaveProperty("checkedGameCapacityRaw");
      const staleView = reviewRenderer.controls(stale.snapshot,() => {},undefined);
      expect(staleView.node.textContent).toContain("Order unavailable");
      expect(staleView.node.textContent).not.toContain("Request wallet approval");
      staleView.dispose?.();
      expect((await status()).structuredContent).toMatchObject({ data:{orderReviewIssue:expect.stringContaining("new review")} });
      expect((await f.act(card,input)).error).toBeDefined();
      expect(f.sign).not.toHaveBeenCalled();
      expect(ledger().orders).toHaveLength(0);
      return;
    }
    if (scenario === "opposing") {
      const attempts = [];
      for (let i = 0; i <= GAME_PAGE_SIZE; i++) {
        const side = i % 2 ? "DOWN" : "UP";
        if (i === 1) prepare({kind:"update",preparationId,revision:1,allowanceRaw:"30000000",
          rules:{orderLimitRaw:null,roundLimitRaw:"15000000",strategy:null}});
        const chosen = i === 0 ? {card,session} : await f.prepare(connectionId,predictOrderPlan({...intent,revision:2,side,slippageBps:123+i*10},f.now()));
        if (i < 2) {
          const artifact = f.run(() => f.activity.createPrivateReviewArtifactStore().get(chosen.session.id))!;
          const bytes = await f.run(() => commitLocalTransactionMaterial(materialStore,artifact.transactionMaterial!,f.now()));
          f.chainRead.mockResolvedValue(await source.core.simulateTransaction({transaction:bytes.transactionBytes,checksEnabled:true,
            include:{transaction:true,effects:true,balanceChanges:true,objectTypes:true}}));
        } else f.sign.mockRejectedValueOnce(new WalletUserRejectedError());
        expect((await f.act(chosen.card,{...input,reviewRevision:chosen.session.reviewRevision})).error).toBeUndefined();
        const stored = () => f.run(() => f.records.currentRequest(chosen.session.id))!;
        await vi.waitFor(() => expect(stored().predictOrder?.status).toBe(i < 2 ? "enqueue_unconfirmed":"not_submitted"));
        attempts.push(stored().attemptId);
        f.advance(1);
      }
      const pages = [0,GAME_PAGE_SIZE].map(attemptOffset => f.run(() => f.activity.predictRounds.report(account,{preparationId,attemptOffset},f.workflow))!);
      for (const page of pages) {
        expect(page).toMatchObject({knownGasMist:"260",missingGas:0,outstandingRiskRaw:"10000000",capacityRaw:"20000000"});
        expect(page.rounds[0]).toMatchObject({attemptCount:11,participation:"unknown",knownGasMist:"260",outstandingRiskRaw:"10000000"});
      }
      const rows = pages.flatMap(p => p.rounds[0]!.attempts);
      expect(rows.map(a => a.attemptId)).toEqual(attempts.reverse());
      expect(rows.slice(-2).map(a => a.order.terms.selection.side)).toEqual(["DOWN","UP"]);
      const settled = {marketId,expiresAt:intent.expiresAt,referenceRaw:intent.referenceRaw,tickSize:t.tickSize,priceRaw:intent.referenceRaw,checkpoint:"99"};
      await f.run(() => f.activity.predictRounds.check(account,{preparationId},{
        clock:async () => ({time:120100n,checkpoint:98n}),read:async expiries => expiries.map(expiry => expiry === settled.expiresAt ? {kind:"market",...settled} : null)
      },f.access.assertCurrent));
      expect(request().predictOrder).toMatchObject({outcome:"DOWN",evidence:{settlement:settled},payoutRaw:null});
      const archive = f.run(() => f.localData.exportLocalDataSync());
      expect(archive.data.predictMarkets).toHaveLength(1);
      expect(archive.data.reviewRequests.every(r => !r.predict_order_json?.includes("settlement"))).toBe(true);
      // The second revision allowed both reservations and each later declined
      // attempt. Lower only its ceiling, keeping every reviewed copy consistent.
      archive.data.predictPreparations.find(p=>p.revision===2)!.rules!.roundLimitRaw = "5000000";
      const lower = (json:string) => {
        const state = JSON.parse(json);
        const game = state.humanReadableReview?.order?.preparation;
        if (game?.revision === 2) game.rules.roundLimitRaw = "5000000";
        return JSON.stringify(state);
      };
      for (const row of archive.data.reviewStateSnapshots) row.state_json = lower(row.state_json);
      for (const row of archive.data.reviewRequests) row.review_state_json = lower(row.review_state_json);
      expect(() => validateBackupBytes(Buffer.from(JSON.stringify(archive)),validateSupportedAdapterLifecycle))
        .toThrow(expect.objectContaining({details:{reason:"invalid_round_spending"}}));
      expect(f.submit).toHaveBeenCalledTimes(2);
      return;
    }
    if (scenario === "settings") {
      const waiting = deferred<void>(), observing = deferred<void>(), finish = deferred<void>();
      let confirm = false;
      const settings = await settingsWorkflowFixture({ existingWallet:f,predictClock:async () => {
        if (!confirm) return {time:61000n,checkpoint:61n};
        observing.resolve();
        await finish.promise;
        return {time:370000n,checkpoint:370n};
      } });
      try {
        const pending = await f.prepare(connectionId,predictOrderPlan(intent,f.now()));
        const end = await settings.create({ predictPreparation:{ kind:"end",preparationId,revision:1 } });
        const sign = f.sign.getMockImplementation()!;
        f.sign.mockImplementationOnce(async arg => { await waiting.promise; return sign(arg); });
        expect((await f.act(card,input)).error).toBeUndefined();
        await vi.waitFor(() => expect(f.sign).toHaveBeenCalledOnce());
        expect(ledger().outstandingRiskRaw).toBe("5000000");
        confirm = true;
        const closing = settings.act(end,{ action:"settings_confirm_predict_preparation",
          operationId:(end.snapshot.data as SettingsView).operationId });
        await observing.promise;
        const id = request().attemptId;
        expect(() => f.run(() => f.records.signingOpen(id,f.runtime.runId))).toThrow("no longer current");
        expect((await f.read(pending.card)).snapshot.data).toMatchObject({allowedActions:["cancel"],
          nextStep:{reason:"order_review_unavailable"}});
        finish.resolve();
        expect((await closing).error).toBeUndefined();
        expect(f.run(() => f.activity.predictRounds.report(account,{preparationId},f.workflow))!.rounds)
          .toContainEqual(expect.objectContaining({expiresAt:"1970-01-01T00:06:00.000Z",coverage:"whole"}));
        expect(request().requestStatus).toBe("stopped");
        expect((await f.read(pending.card)).snapshot.data).toMatchObject({allowedActions:["cancel"],
          nextStep:{reason:"order_review_unavailable"} });
        expect(ledger().outstandingRiskRaw).toBe("0");
        waiting.resolve();
        await vi.waitFor(() => expect(f.run(() => f.records.authority(request().attemptId)?.sdk_pending)).toBe(0));
        expect(f.submit).not.toHaveBeenCalled();
      } finally { finish.resolve(); waiting.resolve(); await settings.close(); }
      return;
    }
    if (scenario === "declined") f.sign.mockImplementationOnce(async arg => {
      arg.timing?.("signingRequestedAt", f.now().toISOString());
      f.advance(200);
      arg.timing?.("walletRespondedAt", f.now().toISOString());
      throw new WalletUserRejectedError();
    });
    if (scenario === "late" || scenario === "revised" || scenario === "balance" || scenario === "fee") {
      const sign = f.sign.getMockImplementation()!;
      f.sign.mockImplementationOnce(async arg => {
        const result = await sign(arg);
        if (scenario === "late") f.advance(43201);
        if (scenario === "revised") update();
        if (scenario === "balance") balance--;
        if (scenario === "fee") sample.policy!.orderFee++;
        return result;
      });
    }
    const chainResult = await source.core.simulateTransaction({ transaction: material.transactionBytes,checksEnabled:true,
      include: { transaction:true,effects:true,balanceChanges:true,objectTypes:true } });
    if (scenario === "interrupted") {
      const waiting = deferred<never>();
      f.sign.mockImplementationOnce(() => waiting.promise);
      expect((await f.act(card,input)).error).toBeUndefined();
      await vi.waitFor(() => expect(f.sign).toHaveBeenCalledOnce());
      const { attemptId } = request();
      const pending = f.run(() => f.localData.exportLocalDataSync());
      expect(f.run(() => f.activity.predictRounds.report(account,{preparationId},f.workflow))!.rounds[0]!.attempts[0])
        .toMatchObject({requestStatus:"awaiting_signature",requestProgress:"in_progress"});
      f.workflow.stop();
      waiting.reject(new WalletUserRejectedError());
      const next = await walletWorkflowFixture({ databasePath:join(f.directory,"activity.sqlite"), ownerId:"recovered-order" });
      try {
        const history = () => next.run(() => next.activity.listPredictPreparations(account,{preparationId}));
        expect(history()).toMatchObject([{ledger:{outstandingRiskRaw:"0",orders:[{attemptId,canCheckResult:true,
          requestStatus:"outcome_unknown",order:{status:"not_submitted"}}]}}]);
        const restored = await restoreFixture();
        try {
          await confirmSettingsRecords(restored,next.run(() => next.localData.exportLocalDataSync()));
          const w = restored.wallet;
          expect(w.run(() => w.activity.listPredictPreparations(account,{preparationId}))).toMatchObject([
            {ledger:{orders:[{attemptId,canCheckResult:false,requestStatus:"outcome_unknown"}]}}]);
          await confirmSettingsRecords(restored,pending);
          const imported = w.run(() => w.activity.predictRounds.report(account,{preparationId},w.workflow))!.rounds[0]!.attempts[0]!;
          expect(imported).toMatchObject({attemptId,requestStatus:"awaiting_signature",requestProgress:"not_resumable",
            executionStatus:null,canCheckResult:false,check:null,order:{status:"approval_pending"}});
          expect(attemptStatus(imported).textContent).toContain("Current work not resumable");
        } finally { await restored.close(); }
        next.chainRead.mockResolvedValue(chainResult);
        const check = await next.run(() => next.workflow.readReview(session.id,{kind:"explicit_result",attemptId}));
        expect(check?.request).toMatchObject({requestStatus:"completed",execution:{origin:"verified_here",status:"success"},
          predictOrder:{status:"not_submitted",payoutRaw:null}});
        expect(check?.orderCheck).toBeUndefined();
        const result = {attemptId,canCheckResult:false,requestStatus:"completed",executionStatus:"success",
          executionOrigin:"verified_here",order:{status:"not_submitted",payoutRaw:null}};
        expect(history()).toMatchObject([{ledger:{confirmedNetRaw:"0",orders:[result]}}]);
        const report = next.run(() => next.activity.predictRounds.report(account,{preparationId},next.workflow))!;
        expect(report).toMatchObject({confirmedNetRaw:"0",knownGasMist:"0",missingGas:0,
          rounds:[{participation:"unknown",attempts:[{...result,gasMist:null,receivedRaw:null}]}]});
        const text = attemptStatus(report.rounds[0]!.attempts[0]!).textContent;
        expect(text).toContain("Chain execution success");
        expect(text).toContain("no recorded submission");
        expect(f.submit).not.toHaveBeenCalled();
        expect(next.submit).not.toHaveBeenCalled();
      } finally { next.close(); }
      return;
    }
    const otherSide = scenario === "payment" || setup
      ? await f.prepare(connectionId,predictOrderPlan({ ...intent, side:"DOWN" },f.now())) : undefined;
    if (setup && otherSide) {
      const pending = await call("session_get_interaction_status",{},"different");
      const terms = {humanReadableReview:{order:{preparation:{rules:{orderLimitRaw:"5000000",roundLimitRaw:"5000000"}}}}};
      expect(pending.structuredContent).toMatchObject({data:{pendingReviewSessions:{items:expect.arrayContaining([
        expect.objectContaining({reviewSessionId:session.id}),expect.objectContaining({reviewSessionId:otherSide.session.id})])}}});
      for (const item of [session,otherSide.session]) expect(item.reviewState).toMatchObject(terms);
      for (const text of [start.rules.strategy.instructions,start.rules.strategy.discretion,firstReason])
        expect(JSON.stringify(pending)).not.toContain(text);
    }
    f.chainRead.mockResolvedValue(chainResult);
    if (scenario === "unknown") f.chainRead.mockRejectedValueOnce(Object.assign(Error("Unavailable"),{code:"PERMISSION_DENIED"}));
    f.submit.mockRejectedValueOnce(Error("Lost response"));
    expect((await f.act(card,input)).error).toBeUndefined();
    await vi.waitFor(() => expect(request().requestStatus).not.toBe("awaiting_signature"));
    await f.act(card,input);
    expect(f.sign).toHaveBeenCalledTimes(1);
    if (!["payment","refund","unknown","strategy"].includes(scenario)) {
      if (scenario === "declined") expect(request().predictOrder?.evidence).toMatchObject({
        clientClickAt:input.clientClickAt, signingRequestedAt:input.clientClickAt, walletRespondedAt:f.now().toISOString() });
      expect(f.submit).not.toHaveBeenCalled();
      expect(request().submissionAdmittedAt).toBeUndefined();
      expect(ledger().outstandingRiskRaw).toBe("0");
      return;
    }
    await vi.waitFor(() => expect(request().requestStatus).toBe(scenario === "unknown" ? "outcome_unknown" : "completed"));
    expect(f.submit).toHaveBeenCalledTimes(1);
    if (otherSide && setup) {
      expect((await f.act(otherSide.card,{...input,reviewRevision:otherSide.session.reviewRevision})).error).toBeDefined();
      expect(f.sign).toHaveBeenCalledOnce();
    } else if (otherSide) {
      const second = reviewRenderer.controls(otherSide.card.snapshot,() => {},undefined);
      try {
        const refreshed = await f.read(otherSide.card);
        expect(refreshed.snapshot.data).toMatchObject({ allowedActions:expect.arrayContaining(["request_signature"]),
          checkedGameCapacityRaw:"25000000",review:{reviewRevision:otherSide.session.reviewRevision,
            state:{humanReadableReview:{order:{capacityRaw:"30000000"}}}} });
        expect(second.update?.(refreshed.snapshot,{automaticPaused:false})).toBe(true);
        expect(second.node.textContent).toContain("Game loss capacity at review30 USDC");
        expect(second.node.textContent).toContain("Game loss capacity at last check25 USDC");
        expect(second.node.textContent).not.toContain("Current estimates");
      } finally { second.dispose?.(); }
    }
    if (scenario === "refund") {
      const duplicate = await f.prepare(connectionId,predictOrderPlan(intent,f.now()));
      expect(duplicate.card.snapshot.data).toMatchObject({ allowedActions:["cancel"], nextStep:{message:expect.stringContaining("earlier request")} });
      expect((await f.act(duplicate.card,{ ...input,reviewRevision:duplicate.session.reviewRevision })).error).toBeDefined();
      expect(f.sign).toHaveBeenCalledTimes(1);
      expect(ledger().orders).toHaveLength(1);
    }
    const next = setup ? await changeGame({kind:"update",revision:1,preparationId,allowanceRaw:"20000000"}) : update();
    if (setup) {
      expect(f.run(() => games.game(account,{...t.selection,revision:2,side:"DOWN",budgetRaw:"1"}))).toBeUndefined();
      for (slot=2;slot<=4;slot++) {
        f.advance(60000);
        const m = normalizeSuiAddress("0x"+slot), expiresAt = new Date((slot+1)*60000).toISOString();
        expect((await check(2)).structuredContent).toMatchObject({data:{decision:{marketId:m,expiresAt,choice:{kind:"observed"}}}});
        if (slot===4) {
          const skip = {marketId:m,expiresAt,reason:"Fourth round excluded"};
          expect((await check(2,{skip})).structuredContent).toMatchObject({data:{decision:{choice:{kind:"skip",reason:skip.reason}},
            snapshot:null,userAnswerUse:{canAnswer:expect.arrayContaining([expect.stringContaining("no new snapshot"),
              expect.stringContaining("spot.freshness"),expect.stringContaining("billionths of USD per BTC")])}}});
        } else {
          const intent = {...proposal,revision:2,marketId:m,expiresAt,strategyReason:"Round "+slot};
          const opened = cardFrom(await call("action_start_review",{intent}),true);
          if (slot===2) {
            const cancelled = await f.act(opened,{action:"cancel"});
            expect(cancelled.error).toBeUndefined();
            expect(cancelled.snapshot.data).toMatchObject({result:{message:expect.stringContaining("cannot be replaced")}});
            expect(reviewRenderer.guidance(cancelled.snapshot,{confirmed:true,readOnly:false,recoveryNeeded:false,
              approvalUnresolved:false,automaticPaused:false})).toContain("separate request");
            expect((await f.act(opened,{action:"prepare_review",reviewRevision:0,account,connectionId})).error?.message).toContain("cannot be replaced");
            expect((await call("action_start_review",{intent})).isError).toBe(true);
          } else {
            f.advance(43200);
            await finalInput(String(opened.snapshot.input.reviewSessionId));
            expect((await f.act(opened,{action:"prepare_review",reviewRevision:0,account,connectionId})).error).toBeDefined();
          }
        }
      }
      expect(f.submit).toHaveBeenCalledOnce();
    }
    expect(ledger(next)).toMatchObject({ capacityRaw:"15000000",outstandingRiskRaw:"5000000" });
    expect(f.run(() => games.game(account,t.selection))).toBeUndefined();
    const { transactionDigest: digest, attemptId } = request();
    let otherAttempt: string | undefined;
    if (scenario === "refund") {
      const otherGame = randomUUID();
      f.run(() => games.confirm({ ...identity, connectionId, change:{kind:"start",principalRaw:"10000000",
        allowanceRaw:"5000000",retainedRaw:"1000000"} },otherGame,f.now()));
      const second = await f.prepare(connectionId,predictOrderPlan({ ...intent,preparationId:otherGame },f.now()));
      const privateReview = f.run(() => f.activity.createPrivateReviewArtifactStore().get(second.session.id))!;
      const signedMaterial = await f.run(() => commitLocalTransactionMaterial(materialStore,privateReview.transactionMaterial!,f.now()));
      f.chainRead.mockResolvedValue(await source.core.simulateTransaction({ transaction:signedMaterial.transactionBytes,checksEnabled:true,
        include:{ transaction:true,effects:true,balanceChanges:true,objectTypes:true } }));
      expect((await f.act(second.card,{...input,reviewRevision:second.session.reviewRevision})).error).toBeUndefined();
      const secondRequest = () => f.run(() => f.records.currentRequest(second.session.id))!;
      await vi.waitFor(() => expect(secondRequest().requestStatus).toBe("completed"));
      expect(secondRequest().transactionDigest).not.toBe(digest);
      otherAttempt = secondRequest().attemptId;
    }
    const placementTx = placement(account,digest,balance-5000000n);
    const keeper = normalizeSuiAddress("0x91");
    const base = { account_id: accountId,expiry_market_id: marketId,record_id:7n,onchain_timestamp_ms:65000n };
    const cash = { market_cash:1n,required_cash:1n,waiting_cash_need:0n,sender:keeper,kind:2 };
    const parked = event(queuePrefix+"RecordFundsParked",keeper,queueEvents.RecordFundsParked.serialize({
      ...base, receive_address:wrapperId,amount:4980000n }).toBytes());
    const refund = event(queuePrefix+"QueuedOrderRefunded",keeper,queueEvents.QueuedOrderRefunded.serialize({
      ...base,...cash,reason:1,escrow_returned:4980000n,order_fee_returned:0n,subsidy_returned:0n,position_returned:false }).toBytes());
    // 1,000 lots at 10,000 units, with the reviewed UP range packed into the Move order ID.
    const positionId = (1000n << 100n) | (45000n << 70n) | (POS_INF_TICK << 40n) | 99n;
    const fill = event(queuePrefix+"QueuedOrderFilled",keeper,queueEvents.QueuedOrderFilled.serialize({ ...base,...cash,quantity:10000000n,
      amount:4970000n,trading_fee:70000n,builder_fee:0n,referral_fee:0n,order_fee:20000n,subsidy_used:0n,inventory_impact:0n,
      tau_ms:64800n,tick_ms:64800n,position:{order_id:positionId,root_id:positionId,opened_at_ms:64800n} }).toBytes());
    const paid = { ...base,order_id:positionId,payout:10000000n,onchain_timestamp_ms:121000n };
    const skip = event(queuePrefix+"OpenRecordPayoutSkipped",keeper,queueEvents.OpenRecordPayoutSkipped.serialize(paid).toBytes());
    const settle = event(queuePrefix+"OpenRecordSettled",keeper,queueEvents.OpenRecordSettled.serialize(paid).toBytes());
    const claim = event(queuePrefix+"RecordFundsClaimed",keeper,queueEvents.RecordFundsClaimed.serialize({
      ...base,receive_address:wrapperId,amount:4980000n }).toBytes());
    // A lookalike before placement must be ignored. The first keeper can be later in the same checkpoint.
    const transactions = [{ ...transaction("4".repeat(44),6n,keeper,[refund]),transactionIndex:0n },placementTx,
      { ...transaction("2".repeat(44),6n,keeper,scenario === "refund" ? [parked,refund] : [fill]),transactionIndex:2n },
      ...(scenario === "refund" ? [] : [transaction("5".repeat(44),7n,keeper,[skip])]),
      transaction("3".repeat(44),8n,keeper,scenario === "refund" ? [claim] : [settle])];
    const { transactionIndex, ...receipt } = placementTx;
    const get = vi.spyOn(client.ledgerService,"getTransaction").mockReturnValue({ response:Promise.resolve({ transaction:receipt }) } as never);
    let complete = false;
    const stream = vi.spyOn(client.ledgerService,"listTransactions").mockImplementation(({startCheckpoint,endCheckpoint}) => ({
      responses: (async function* () {
        const watermark = { cursor:Uint8Array.of(1),checkpoint:startCheckpoint };
        for (const tx of [...transactions].reverse()) if (tx.checkpoint >= startCheckpoint! && tx.checkpoint < endCheckpoint!)
          yield { transaction:tx,watermark };
        if (complete) yield { end:{ reason:GrpcTypes.QueryEndReason.CHECKPOINT_BOUND },watermark };
      })()
    }) as never);
    const callResult = (id: string) => f.run(() => host.callTool({ name:"session_get_execution_result",
      arguments:{ reviewSessionId:session.id,attemptId:id } }));
    expect((await callResult(randomUUID())).isError).toBe(true);
    const lookup = async () => {
      const packet = await callResult(attemptId);
      expect(packet.isError,JSON.stringify(packet.content)).toBeFalsy();
      const { data } = packet.structuredContent as { data: { request: ReturnType<typeof request>;
        orderCheck: import("../src/core/action/predictOrderHistory.js").OrderCheck } };
      expect(data.request.attemptId).toBe(attemptId);
      return data;
    };
    time = 121000n;
    checkpoint = 7n;
    balance = setup ? 25010000n : 2000000n;
    vi.spyOn(markets,"decodePredictMarket").mockReturnValue({ ...market, tickSize:1000000000n,settlement:market.reference + 1n });
    if (scenario === "unknown") {
      const saved = () => f.run(() => f.activity.predictRounds.report(account,{preparationId},f.workflow))!.rounds[0]!.attempts[0]!;
      const original = saved();
      expect(original).toMatchObject({requestStatus:"outcome_unknown",lastObservation:{kind:"access_denied"},executionStatus:null});
      f.chainRead.mockRejectedValueOnce(Object.assign(Error("Private lookup"),{code:"NOT_FOUND"}));
      f.run(() => db.exec("CREATE TEMP TRIGGER refuse_lookup BEFORE UPDATE OF observation_json ON review_requests BEGIN SELECT RAISE(ABORT,'Private failure'); END"));
      try {
        await callResult(attemptId);
        expect(saved()).toMatchObject({requestProgress:"settlement_pending",lookupIssue:expect.stringContaining("failure"),
          lastObservation:original.lastObservation,lookupFailure:null});
      } finally { f.run(() => db.exec("DROP TRIGGER refuse_lookup")); }
      await f.run(() => host.callTool({name:"session_get_review_status",arguments:{reviewSessionId:session.id}}));
      const stored = f.run(() => f.activity.predictRounds.report(account,{preparationId}))!.rounds[0]!.attempts[0]!;
      expect(stored).toMatchObject({reason:original.reason,lastObservation:original.lastObservation,
        lookupFailure:{reason:"result_not_saved",failedAt:f.now().toISOString()},requestProgress:null,check:null});
      const display = attemptStatus(stored).textContent;
      expect(display).toContain("access denied");
      expect(display).toContain("result not saved");
      expect(display).not.toContain("Private");
      get.mockReturnValueOnce({ response:Promise.resolve({}) } as never);
      const missing = await lookup();
      expect(saved()).toMatchObject({executionStatus:"success",lastObservation:null,lookupFailure:null,lookupIssue:null});
      expect(missing.orderCheck).toMatchObject({ placement:"unavailable",queue:"not_checked",market:"observed" });
      expect(missing.request.predictOrder).toMatchObject({ status:"enqueue_unconfirmed",won:null,parkedRaw:null });
    }
    if (scenario === "unknown") {
      const missingPosition = { ...transactions[1]!, transactionIndex:undefined };
      stream.mockImplementationOnce(() => ({responses:(async function* () {
        const watermark = { cursor:Uint8Array.of(9),checkpoint:6n };
        yield { transaction:missingPosition,watermark };
        yield { end:{ reason:GrpcTypes.QueryEndReason.CHECKPOINT_BOUND },watermark };
      })()}) as never);
    }
    const partial = await lookup();
    expect(get.mock.calls[0]![0].readMask?.paths).not.toContain("transaction_index");
    expect(partial).toMatchObject({orderCheck:{ queue:"incomplete",placement:"observed",persistence:"saved" },
      userAnswerUse:{ followUp:{tool:"session_get_execution_result",inputFields:["reviewSessionId","attemptId"]} }});
    expect(partial.request.predictOrder).toMatchObject({ status:"queued",outcome:"UP",won:null,parkedRaw:null,
      evidence:{ enqueue:{ recordId:"7" },events:[] } });
    expect(partial.request.predictOrder?.evidence.enqueue).not.toHaveProperty("transactionIndex");
    complete = true;
    const covered = await lookup();
    expect(covered.orderCheck).toMatchObject({queue:"through_tip",persistence:"saved"});
    if (scenario === "payment") {
      const repeated = await lookup();
      expect(repeated).toMatchObject({ orderCheck:{tip:"observed",placement:"stored",queue:"through_tip",
        market:"stored",balance:"observed",persistence:"unchanged"},
        userAnswerUse:{canAnswer:expect.arrayContaining([expect.stringContaining("unchanged can accompany success or failure"),
          expect.stringContaining("billionths of USD")])} });
      expect(repeated.request.predictOrder).toEqual(covered.request.predictOrder);
    }
    expect(covered.request.predictOrder?.evidence.enqueue?.transactionIndex).toBe(String(transactionIndex));
    expect(covered.request.predictOrder?.won).toBe(scenario === "refund" ? null : true);
    expect(request().predictOrder).toMatchObject(scenario === "refund" ? { status:"refunded",parkedRaw:"4980000",retainedFeeRaw:"20000" } :
      { status:"payment_skipped",outstandingRiskRaw:"4990000",payoutRaw:null });
    expect(ledger(next).capacityRaw).toBe(scenario === "refund" ? "15000000":"15010000");
    const round = () => f.run(() => f.activity.predictRounds.report(account,{preparationId},f.workflow))!.rounds.find(r=>r.expiresAt===intent.expiresAt)!;
    expect(round()).toMatchObject({ participation:"confirmed",outcome:"UP",confirmedNetRaw:scenario === "refund" ? "-20000":"0",
      attempts:[{attemptId,receivedRaw:scenario === "refund" ? "0":"10000",order:{payoutRaw:null}}] });
    f.advance(1200000);
    checkpoint = 8n;
    if (setup) balance = 35010000n;
    if (scenario === "unknown") {
      vi.spyOn(f.records,"saveOrderObservation").mockImplementationOnce(() => { throw Error("Synthetic write refusal"); });
      const failed = await lookup();
      expect(failed.orderCheck).toMatchObject({queue:"through_tip", persistence:"not_saved"});
      expect(failed.request.predictOrder?.payoutRaw).toBeNull();
      expect(round().attempts[0]?.check?.observation?.persistence).toBe("not_saved");
      expect(ledger(next).capacityRaw).toBe("15010000");
    }
    if (scenario === "payment") vi.mocked(client.core.simulateTransaction).mockRejectedValueOnce(new DOMException("Late balance","TimeoutError"));
    const final = await lookup();
    expect(final.orderCheck).toMatchObject({queue:"through_tip",persistence:"saved",balance:scenario === "payment" ? "unavailable" : "observed"});
    expect(final?.request?.predictOrder).toMatchObject({ status:scenario === "refund" ? "refunded":"settled",parkedRaw:"0",
      confirmedNetRaw:scenario === "refund" ? "-20000":"5010000",outstandingRiskRaw:"0" });
    expect(round()).toMatchObject({attemptCount:1,attempts:[{attemptId,totalCostRaw:scenario === "refund" ? "20000":"4990000",
      receivedRaw:scenario === "refund" ? "4980000":"10010000",check:{observation:{persistence:"saved"}}}]});
    expect(stream).toHaveBeenCalledTimes(scenario === "unknown" ? 4 : 3);
    if (scenario === "unknown") {
      f.refuseReads(/FROM review_requests/i);
      try {
        expect(f.run(() => games.game(account,{ ...t.selection, revision:next.revision }))).toMatchObject({ capacityRaw:"25010000" });
      } finally { f.refuseReads(undefined); }
      for (let i=0; i<GAME_PAGE_SIZE; i++) f.run(() => games.confirm({ ...identity,connectionId,
        change:{kind:"start",principalRaw:"1000000",allowanceRaw:"1000000",retainedRaw:"0"} },randomUUID(),f.now()));
      const page = f.run(() => f.activity.listPredictPreparations(account));
      expect(page).toHaveLength(GAME_PAGE_SIZE);
      expect(page.some(row => row.preparationId === preparationId)).toBe(false);
      const older = f.run(() => f.activity.listPredictPreparations(account,{ gameOffset:GAME_PAGE_SIZE }));
      expect(older).toMatchObject([{preparationId,ledger:{orders:[{attemptId,executionOrigin:"verified_here",canCheckResult:true}]}}]);
      expect(f.run(() => f.activity.listPredictPreparations(account,{preparationId}))).toEqual(older);
    }
    if (setup) {
      const before = new Date(360000).toISOString();
      const checked = await call("session_check_predict_rounds",{preparationId,before});
      expect(checked.structuredContent).toMatchObject({data:{report:{historyCheck:{persistence:"saved"}}}});
      const result = await call("read_list_predict_rounds",{preparationId,before});
      expect(result.structuredContent).toMatchObject({data:{report:{confirmedNetRaw:"5010000",rounds:[
        {outcome:"UP",decision:{choice:{kind:"skip",reason:"Fourth round excluded"}},attemptCount:0},
        {decision:{ended:"expired"},attemptCount:0},
        {decision:{ended:"cancelled"},attemptCount:0},
        {decision:{attemptId,choice:{kind:"review",reviewSessionId:initial.reviewSessionId}},attemptCount:1,confirmedNetRaw:"5010000"}
      ]}}});
      expect(f.run(() => games.game(account,{...t.selection,revision:2,budgetRaw:"10000"}))).toBeDefined();
      expect(f.run(() => games.game(account,{...t.selection,revision:2,budgetRaw:"10001"}))).toBeUndefined();
      const restored = await restoreFixture();
      try {
        const backup = f.run(() => f.localData.exportLocalDataSync());
        expect(JSON.stringify(backup)).not.toContain("original-thread-id");
        expect(backup.data.predictDecisions[0]!.spot).toMatchObject({freshness:"fresh",priceUsd:{display:"45010"},
          differenceFromReferenceUsd:{display:"10"}});
        const reject = (change:(data:typeof backup.data)=>void) => {
          const wrong = structuredClone(backup);
          change(wrong.data);
          expect(() => validateBackupBytes(Buffer.from(JSON.stringify(wrong)),validateSupportedAdapterLifecycle)).toThrow();
        };
        reject(data => { data.predictDecisions[0]!.marketId = normalizeSuiAddress("0x99"); });
        reject(data => { data.predictDecisions[0]!.choice = {kind:"skip",reason:"No proposal"}; });
        reject(data => {
          data.predictDecisions[0]!.choice = {kind:"skip",reason:"No proposal"};
          const row = data.reviewSessions.find(r => r.id===initial.reviewSessionId)!;
          row.plan_json = JSON.stringify({...JSON.parse(row.plan_json),title:predictOrderPlan(intent,f.now()).title});
        });
        reject(data => { data.predictDecisions[0]!.observation.startedAt = new Date(60000).toISOString(); });
        reject(data => { data.predictDecisions[0]!.deadline = data.reviewRequests[0]!.created_at; });
        reject(data => { data.predictPreparations.find(p=>p.revision===2)!.rules!.orderLimitRaw = "4999999"; });
        reject(data => { data.predictPreparations.find(p=>p.revision===2)!.rules!.roundLimitRaw = "4999999"; });
        reject(data => { data.predictDecisions[0]!.spot!.priceUsd.display = "45011"; });
        reject(data => { data.predictDecisions[0]!.spot!.differenceFromReferenceUsd!.raw = "-10000000000"; });
        reject(data => { data.predictDecisions[1]!.spot!.freshness = "fresh"; });
        await confirmSettingsRecords(restored,backup);
        const read = await connectPredictReads(restored);
        try {
          const history = await read.call("read_list_predict_rounds",{historicalAccount:account,preparationId,before});
          expect(history.structuredContent).toMatchObject({data:{report:{imported:true,rounds:[
            {decision:{choice:{kind:"skip"}}},{decision:{ended:"expired"}},{decision:{ended:"cancelled"}},
            {decision:{attemptId},attempts:[{canCheckResult:false}]}]}}});
        } finally { await read.close(); }
      } finally { await restored.close(); }
      rollover = true;
      sameCheckpoint = true;
      expect((await check(2)).structuredContent).toMatchObject({data:{decision:null,snapshot:{status:"source_unavailable"}}});
      sameCheckpoint = false;
      expect((await check(2)).structuredContent).toMatchObject({data:{decision:{expiresAt:before,choice:{kind:"closed"}}}});
      await changeGame({kind:"stop",preparationId,revision:2});
      expect((await check(2)).isError).toBe(true);
      return;
    }
    const evidence = request().predictOrder!.evidence;
    if (scenario === "payment") {
      const loss = structuredClone(evidence);
      loss.settlement!.priceRaw = t.selection.referenceRaw;
      loss.events = loss.events.filter(event => event.kind !== "OpenRecordPayoutSkipped");
      const last = loss.events.at(-1)!;
      if (last.kind !== "OpenRecordSettled") throw Error("Expected payout");
      last.payoutRaw = "0";
      expect(reconcileOrder(t,loss,digest,false,true,"success")).toMatchObject({ outcome:"DOWN",won:false,payoutRaw:"0",confirmedNetRaw:"-4990000" });
    }
    const archive = f.run(() => f.localData.exportLocalDataSync());
    const validate = () => validateBackupBytes(Buffer.from(JSON.stringify(archive)),validateSupportedAdapterLifecycle);
    expect(validate().data.predictPreparations.filter(p => p.preparationId === preparationId).map(p => p.revision)).toEqual([2,1]);
    expect(f.run(() => games.ledger(next,1))).toMatchObject({orders:[],capacityRaw:scenario === "refund" ? "19980000" : "25010000"});
    if (otherAttempt) {
      const other = archive.data.reviewRequests.find(row => row.attempt_id === otherAttempt)!;
      const duplicate = { ...evidence.enqueue!, digest:other.transaction_digest };
      delete duplicate.transactionIndex;
      other.predict_order_json = JSON.stringify({ enqueue:{...duplicate,recordId:"8"},events:[] });
      expect(validate).not.toThrow();
      other.predict_order_json = JSON.stringify({ enqueue:duplicate,events:[] });
      expect(validate).toThrow();
      other.predict_order_json = JSON.stringify({events:[]});
    }
    if (scenario === "payment") {
      expect(f.run(() => f.records.verifiedOrderEnqueue(digest,account))).toEqual(evidence.enqueue);
      const restored = await restoreFixture();
      try {
        await confirmSettingsRecords(restored, archive);
        const wallet = restored.wallet;
        expect(wallet.run(() => wallet.records.verifiedOrderEnqueue(digest,account))).toBeUndefined();
        const detail = await wallet.run(() => wallet.activity.getReviewSessionDetail({reviewSessionId:session.id,account}));
        expect(detail.requests).toMatchObject([{attemptId,predictOrder:{status:"settled",payoutRaw:"10000000"}}]);
        const reads = await connectPredictReads(restored);
        try {
          const rounds = await reads.call("read_list_predict_rounds",{historicalAccount:account,preparationId});
          expect(rounds.structuredContent).toMatchObject({data:{report:{imported:true,confirmedNetRaw:"5010000",historyCheck:null,
            rounds:[{expiresAt:"1970-01-01T00:02:00.000Z",outcome:"UP",participation:"confirmed",
              attempts:[{attemptId,executionStatus:"success",executionOrigin:"imported",check:null,canCheckResult:false,order:{payoutRaw:"10000000"}}]}]}}});
          const history = await reads.call("read_list_predict_preparations",{historicalAccount:account,preparationId});
          expect(history.structuredContent).toMatchObject({ data:{
            userAnswerUse:{ canAnswer:expect.arrayContaining([expect.stringContaining("billionths of USD"),
              expect.stringContaining("millionths of USDC"),expect.stringContaining("basis points")]) },
            preparations:[{ historical:true,imported:true,
            ledger:{ capacityRaw:"25010000",orders:[{ attemptId,executionOrigin:"imported",canCheckResult:false,order:{ status:"settled" } }] } }] } });
        } finally { await reads.close(); }
      } finally { await restored.close(); }
    }
    archive.data.reviewRequests.find(row => row.attempt_id === attemptId)!.predict_order_json = JSON.stringify({ ...evidence,events:[...evidence.events,evidence.events[0]] });
    expect(validate).toThrow();
  } finally { await host.close(); await mcp.close(); await setup?.close(); f.close(); vi.restoreAllMocks(); vi.unstubAllGlobals(); }
});

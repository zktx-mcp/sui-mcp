import { addressFundingSource } from "../src/core/read/walletBalance.js";
import { createMainnetGrpcClient } from "../src/core/suiEndpoint.js";
import { GrpcTypes } from "@mysten/sui/grpc";
import { AccountWrapper, getAccountConfig } from "@mysten/deepbook-v3/account";
import { queue } from "@mysten/deepbook-v3/predict";
import { getSessionsConfig, SessionsContract, SessionsData } from "@mysten/deepbook-v3/sessions";
import { bcs } from "@mysten/sui/bcs";
import { normalizeSuiAddress, SUI_TYPE_ARG } from "@mysten/sui/utils";
import { expect, it, vi } from "vitest";
import { coveredQueueFunds, predictUsdc, readPredictFunds } from "../src/core/read/predictFunds.js";
import { predictAccountIdentity } from "../src/core/read/predictAccountIdentity.js";
import { SuiReadService } from "../src/core/read/readService.js";
import { BUILD_CHAIN } from "./fixtures/deepbookBuildClient.js";
import { MemoryCoinMetadataCache } from "./fixtures/memoryCoinMetadataCache.js";

const account = normalizeSuiAddress("0xa");
const identity = predictAccountIdentity(account);

it("keeps available USDC and unexpired grants when registry authorization and covered market records are incomplete", async () => {
  let rows: GrpcTypes.Balance[] = [{ coinType: predictUsdc, balance: 70000000n }, { coinType: SUI_TYPE_ARG, balance: 0n }];
  const listReply = vi.fn(async (url: Parameters<typeof fetch>[0]) => {
    if (!String(url).endsWith("/sui.rpc.v2.StateService/ListBalances")) {
      throw new Error("Unexpected RPC method.");
    }
    const frame = (type: number, payload: Uint8Array) => {
      const header = Buffer.alloc(5);
      header[0] = type;
      header.writeUInt32BE(payload.length, 1);
      return Buffer.concat([header, payload]);
    };
    const payload = GrpcTypes.ListBalancesResponse.toBinary({ balances: rows });
    return new Response(Buffer.concat([frame(0, payload), frame(0x80, Buffer.from("grpc-status: 0\r\n"))]).toString("base64"),
      { headers: { "content-type": "application/grpc-web-text+proto" } });
  });
  const client = createMainnetGrpcClient("https://unused.invalid", listReply);
  const cfg = getAccountConfig("mainnet"), sessions = getSessionsConfig("mainnet");
  const pkg = sessions.sessionsPackageIdV1 ?? sessions.sessionsPackageId;
  const sdk = new SessionsContract(sessions);
  expect(identity).toEqual({ account, wrapperId: sdk.deriveAccountWrapperId(account), accountId: sdk.deriveAccountId(account) });
  const field = sdk.deriveSessionsFieldId(account);
  const bag = { id: normalizeSuiAddress("0x22"), size: 0n };
  const grant = normalizeSuiAddress("0xb");
  const wrapper = AccountWrapper.serialize({ id: identity.wrapperId, account: { owner: account, account_id: identity.accountId,
    receive_address: identity.wrapperId, balances: bag, settlements: bag, referrer_account_id: null, referrer_receive_address: null } }).toBytes();
  const grants = bcs.struct("grantField", { id: bcs.Address, name: bcs.bool(), value: SessionsData }).serialize({
    id: field, name: false, value: { sessions: { contents: [{ key: account, value: 100001n }, { key: grant, value: 100002n }] } }
  }).toBytes();
  let clockReads = 0, closingAvailable = true, closingCheckpoint = 51n;
  vi.spyOn(client.ledgerService, "getServiceInfo").mockImplementation(() => {
    const closing = ++clockReads % 2 === 0;
    if (closing && !closingAvailable) throw Error("No closing timestamp.");
    return { response: Promise.resolve({ chainId: BUILD_CHAIN, timestamp: { seconds: 100n, nanos: closing ? 1000000 : 0 }, checkpointHeight: closing ? closingCheckpoint : 50n }) } as never;
  });
  vi.spyOn(client.core, "getObject").mockImplementation(async ({objectId}) => {
    if (objectId === identity.wrapperId) return { object: { objectId, type: cfg.accountPackageId + "::account::AccountWrapper",
      owner: { $kind: "Shared" }, content: wrapper } } as never;
    if (objectId !== field) throw Error("Unexpected lookup.");
    return { object: { objectId, type: `0x2::dynamic_field::Field<${cfg.accountPackageId}::account::DataKey<${pkg}::sessions::SessionsApp>,${pkg}::sessions::SessionsData>`,
      owner: { ObjectOwner: identity.accountId }, content: grants } } as never;
  });
  vi.spyOn(client.core, "simulateTransaction").mockImplementation(async ({transaction}) => {
    if (transaction instanceof Uint8Array) throw Error("Unexpected bytes.");
    const fn = transaction.getData().commands.at(-1)?.MoveCall?.function;
    if (fn === "balance") return { $kind: "Transaction", commandResults: [{}, { returnValues: [{ bcs: bcs.u64().serialize(31000001n).toBytes() }] }] } as never;
    if (fn === "expiry_market_id") return { $kind: "Transaction", commandResults: Array(3).fill({ returnValues: [{ bcs: Uint8Array.of(0) }] }) } as never;
    throw Error("Authorization source unavailable.");
  });
  const funds = await readPredictFunds(client, account, new AbortController().signal);
  expect(funds).toMatchObject({ ...identity, wrapperStatus: "existing", availableUsdc: { raw: "31000001", display: "31.000001" },
    walletUsdc: { display: "70" }, walletGasSui: { raw: "0", display: "0" }, sessionsAppAuthorized: null,
    unexpiredGrants: [{ session: grant, expiresAtMs: "100002" }], coveredMarkets: [{ marketStatus: "absent" }, { marketStatus: "absent" }] });
  closingCheckpoint = 50n;
  expect(await readPredictFunds(client, account, new AbortController().signal)).toMatchObject({
    unexpiredGrants:null,ledgerTimeAtEndMs:null,availableUsdc:{raw:"31000001"}
  });
  closingAvailable = false;
  rows = [{ coinType: predictUsdc }, { coinType: SUI_TYPE_ARG, balance: 0n }];
  expect(await readPredictFunds(client, account, new AbortController().signal)).toMatchObject({
    unexpiredGrants: null, ledgerTimeAtEndMs: null, walletGasSui: { raw: "0", display: "0" }, walletUsdc: null, availableUsdc: { raw: "31000001" }
  });
  expect(listReply).toHaveBeenCalledTimes(3);
  // A single-page wallet summary has no partial-row representation.
  await expect(client.core.listBalances({ owner: account })).rejects.toThrow("without a coin type or total");
  const balanceRead = vi.spyOn(client.stateService, "getBalance");
  balanceRead.mockReturnValueOnce({ response: Promise.resolve({ balance: { coinType: predictUsdc, balance: 100n } }) } as never);
  const source = addressFundingSource(client);
  await expect(source.getBalance({ owner: account, coinType: predictUsdc })).rejects.toThrow("Wallet balance unavailable");
  balanceRead.mockReturnValueOnce({ response: Promise.resolve({ balance: { coinType: predictUsdc, balance: 100n, addressBalance: 0n } }) } as never);
  await expect(source.getBalance({ owner: account, coinType: predictUsdc })).resolves.toMatchObject({ balance: { addressBalance: "0" } });
  expect(funds.coverage).toContain("Account-wide tied-up funds are unknown");
});

it.each(["complete", "page unavailable", "conflicting SUI"] as const)(
  "reports a wallet holding only SUI through Predict and intent evidence (%s)", async (ending) => {
    const client = createMainnetGrpcClient("https://unused.invalid", async () => { throw Error("Unexpected RPC"); });
    vi.spyOn(client.ledgerService, "getServiceInfo").mockReturnValue({
      response: Promise.resolve({ chainId: BUILD_CHAIN, timestamp: { seconds: 120n, nanos: 0 }, checkpointHeight: 100n })
    } as never);
    vi.spyOn(client.core, "getObject").mockRejectedValue(new Error("Wrapper unavailable"));
    const raw = "9007199254740993";
    vi.spyOn(client.core, "listBalances").mockImplementation(async ({ cursor }) => {
      if (cursor && ending === "page unavailable") throw new Error("Second page unavailable");
      const balance = cursor ? "1000000000" : raw;
      const more = !cursor && ending !== "complete";
      return { balances: [{ coinType: SUI_TYPE_ARG, balance, coinBalance: balance, addressBalance: "0" }],
        hasNextPage: more, cursor: more ? "second" : null };
    });
    const funds = await readPredictFunds(client, account, new AbortController().signal);
    const service = new SuiReadService({ client, network: "mainnet", chainIdentifier: BUILD_CHAIN,
      coinMetadataCache: new MemoryCoinMetadataCache() });
    const intent = await service.previewIntentEvidence({ account, intentKind: "summarize_settlement_asset_group_balance", denomination: "dollar" });
    const usdc = intent.balances.find(asset => asset.coinType === predictUsdc);
    expect(funds.walletGasSui).toEqual(ending === "conflicting SUI" ? null : { raw, display: "9007199.254740993" });
    if (ending === "page unavailable") {
      expect(funds.walletUsdc).toBeNull();
      expect(usdc).toMatchObject({ walletBalanceEvidence: "unavailable" });
      expect(usdc).not.toHaveProperty("currentRawAmount");
      expect(usdc).not.toHaveProperty("currentDisplayAmount");
    } else {
      expect(funds.walletUsdc).toEqual({ raw: "0", display: "0" });
      expect(usdc).toMatchObject({ walletBalanceEvidence: "current_wallet_coin_balance_snapshot", currentRawAmount: "0", currentDisplayAmount: "0" });
    }
  }
);

it("excludes protocol subsidy and another account, and keeps parked cash separate from an open position", () => {
  const row = { account_id: identity.accountId, receive_address: identity.wrapperId, status: queue.ORDER_STATUS.PENDING,
    funds: 5000000n, escrow: { subsidy_reserved: 1000000n }, position: { order_id: 0n } };
  const ids = [30n, 31n, 32n, 33n];
  const records = [{ recordId: 30n, record: row }, null, { recordId: 32n, record: { ...row, account_id: account } },
    { recordId: 33n, record: { ...row, status: queue.ORDER_STATUS.OPEN, funds: 70n, position: { order_id: 42n } } }];
  expect(coveredQueueFunds(identity, ids, records)).toMatchObject([
    { recordId: "30", escrow: { raw: "4000000" }, parked: { raw: "0" }, positionOrderId: null },
    { recordId: "33", escrow: { raw: "0" }, parked: { raw: "70" }, positionOrderId: "42" }
  ]);
  expect(() => coveredQueueFunds(identity, ids, records.slice(1))).toThrow("Incomplete queue read");
});

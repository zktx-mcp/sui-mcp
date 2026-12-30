import { displayPredictUsdc, predictUsdc, predictUsdcDecimals } from "./predictUnits.js";
import type { PredictFundsObservation, PredictWrapperExposure } from "./predictFundsObservation.js";
import { AccountContract, AccountWrapper, accountRegistryMoveCalls, getAccountConfig } from "@mysten/deepbook-v3/account";
import { MAINNET_CONFIG, PredictClient, queue, type QueuedOrderView } from "@mysten/deepbook-v3/predict";
import { getSessionsConfig, SessionsContract } from "@mysten/deepbook-v3/sessions";
import { bcs } from "@mysten/sui/bcs";
import { ObjectError } from "@mysten/sui/client";
import type { SuiGrpcClient } from "@mysten/sui/grpc";
import { Transaction } from "@mysten/sui/transactions";
import { normalizeStructTag, SUI_DECIMALS, SUI_TYPE_ARG } from "@mysten/sui/utils";
import { scanBalancePages } from "./accountInventoryReader.js";
import { predictAccountIdentity } from "./predictAccountIdentity.js";
import { predictClock, predictMarkets, predictMinuteExpiry } from "./deepbookPredict.js";
import { ordered } from "./predictObservation.js";
import { formatRawAmount } from "./coinMetadata.js";

const deployment = getAccountConfig("mainnet");
const sessions = getSessionsConfig("mainnet");
const mainnetSessions = new SessionsContract(sessions);
const appType = (sessions.sessionsPackageIdV1 ?? sessions.sessionsPackageId) + "::sessions::SessionsApp";
export { predictUsdc } from "./predictUnits.js";
const usdc = (raw: bigint) => ({ raw: String(raw), display: displayPredictUsdc(String(raw)) });
const absent = (err: unknown, id: string) => err instanceof ObjectError && err.reason === "notFound" && err.objectId === id;

export async function predictWrapperState(client: SuiGrpcClient, account: string, signal: AbortSignal) {
  const { wrapperId, accountId } = predictAccountIdentity(account);
  try {
    const { object } = await client.core.getObject({ objectId: wrapperId, include: { content: true }, signal });
    if (object.objectId !== wrapperId || object.type !== deployment.accountPackageId + "::account::AccountWrapper" ||
        object.owner.$kind !== "Shared") return "unavailable";
    const wrapper = AccountWrapper.parse(object.content);
    return wrapper.id === wrapperId && wrapper.account.account_id === accountId && wrapper.account.owner === account &&
      wrapper.account.receive_address === wrapperId && AccountWrapper.serialize(wrapper).toBytes().length === object.content.length ? "existing" : "unavailable";
  } catch (error) {
    if (!absent(error, wrapperId)) return "unavailable";
    const tx = new Transaction();
    tx.setSender(account);
    const args = { config: deployment, arguments: { owner: account } };
    tx.add(accountRegistryMoveCalls.derivedExists(args));
    tx.add(accountRegistryMoveCalls.derivedWrapperExists(args));
    const read = await client.core.simulateTransaction({ transaction: tx, checksEnabled: false, include: { commandResults: true }, signal });
    return read.$kind === "Transaction" && read.commandResults.length === 2 && read.commandResults.every(c =>
      c.returnValues.length === 1 && c.returnValues[0]!.bcs.length === 1 && c.returnValues[0]!.bcs[0] === 0) ? "absent" : "unavailable";
  }
}

async function grantData(client: SuiGrpcClient, { account, accountId }: ReturnType<typeof predictAccountIdentity>, signal: AbortSignal) {
  const fieldId = mainnetSessions.deriveSessionsFieldId(account);
  try {
    const { object } = await client.core.getObject({ objectId: fieldId, include: { content: true }, signal });
    const sessionsType = (sessions.sessionsPackageIdV1 ?? sessions.sessionsPackageId) + "::sessions::SessionsData";
    const type = `0x2::dynamic_field::Field<${deployment.accountPackageId}::account::DataKey<${appType}>,${sessionsType}>`;
    if (object.objectId !== fieldId || normalizeStructTag(object.type) !== normalizeStructTag(type) ||
        object.owner.ObjectOwner !== accountId || bcs.Address.parse(object.content.slice(0,32)) !== fieldId) return null;
    return SessionsContract.decodeSessions(object.content);
  } catch (error) {
    return absent(error, fieldId) ? [] : null;
  }
}

export async function accountBalance(client: SuiGrpcClient, owner: string, signal: AbortSignal) {
  const tx = new Transaction();
  tx.setSender(owner);
  tx.add(new AccountContract(deployment).balance({ owner, coinType: predictUsdc }));
  const result = await client.core.simulateTransaction({ transaction: tx, checksEnabled: false, include: { commandResults: true }, signal });
  const balance = result.$kind === "Transaction" && result.commandResults.at(-1)?.returnValues[0]?.bcs;
  return balance && balance.length === 8 ? usdc(BigInt(bcs.u64().parse(balance))) : null;
}

async function sessionsAuthorized(client: SuiGrpcClient, owner: string, signal: AbortSignal) {
  const tx = new Transaction();
  tx.setSender(owner);
  tx.add(accountRegistryMoveCalls.isAppAuthorized({ config: deployment, arguments: {}, typeArguments: [appType] }));
  const result = await client.core.simulateTransaction({ transaction: tx, checksEnabled: false, include: { commandResults: true }, signal });
  const value = result.$kind === "Transaction" && result.commandResults.at(-1)?.returnValues[0]?.bcs;
  return value && value.length === 1 && value[0]! <= 1 ? Boolean(value[0]) : null;
}

async function walletInventory(client: SuiGrpcClient, owner: string, signal: AbortSignal) {
  const scan = await scanBalancePages(client, { owner, signal });
  const quantity = (coinType: string, decimals: number) => {
    const raw = scan.rawBalanceFor(coinType);
    return raw === undefined ? null : { raw, display: formatRawAmount(raw, decimals) };
  };
  return { walletUsdc: quantity(predictUsdc, predictUsdcDecimals), walletGasSui: quantity(SUI_TYPE_ARG, SUI_DECIMALS) };
}

type FundsRecord = Pick<QueuedOrderView["record"], "account_id" | "receive_address" | "status" | "funds"> & {
  escrow: Pick<QueuedOrderView["record"]["escrow"], "subsidy_reserved">;
  position: Pick<QueuedOrderView["record"]["position"], "order_id">;
};

export function coveredQueueFunds(identity: ReturnType<typeof predictAccountIdentity>, ids: bigint[],
  records: ({recordId: bigint; record: FundsRecord} | null)[]) {
  if (records.length !== ids.length) throw new Error("Incomplete queue read.");
  return records.flatMap((item, index) => {
    if (!item) return [];
    if (item.recordId !== ids[index]) throw new Error("Queue record changed.");
    const row = item.record;
    if (row.account_id !== identity.accountId) return [];
    if (row.receive_address !== identity.wrapperId || !Object.values(queue.ORDER_STATUS).some(status => status === row.status)) {
      throw new Error("Queue record identity or status unavailable.");
    }
    const escrowed = row.status === queue.ORDER_STATUS.PENDING || row.status === queue.ORDER_STATUS.COMMITTED ||
      row.status === queue.ORDER_STATUS.REFUND_DUE;
    if (escrowed && row.funds < row.escrow.subsidy_reserved) throw new Error("Unconfirmed escrow.");
    return [{ recordId: String(item.recordId), escrow: usdc(escrowed ? row.funds - row.escrow.subsidy_reserved : 0n),
      parked: usdc(escrowed ? 0n : row.funds), positionOrderId: row.position.order_id ? String(row.position.order_id) : null }];
  });
}

async function coveredRecords(client: SuiGrpcClient, identity: ReturnType<typeof predictAccountIdentity>, time: bigint, signal: AbortSignal) {
  const slots = await predictMarkets(client, predictMinuteExpiry(time), signal);
  const sdk = new PredictClient({ client, network: "mainnet" });
  const observed: NonNullable<PredictFundsObservation["coveredMarkets"]> = [];
  for (const slot of [slots.current, slots.previous]) {
    if (typeof slot !== "object") { observed.push({ marketStatus: slot }); continue; }
    const market = { marketId: slot.id, expiryMs: slot.expires, underlying: MAINNET_CONFIG.underlyings.BTC!.symbol };
    try {
      const q = await sdk.read.queue(market);
      if (q.queueId !== sdk.queueIdFor(slot.id) || q.marketId !== slot.id || q.expiryMs !== slot.expires) throw new Error("Market changed.");
      // Each id costs a Move call in the same read. Bound both payload and coverage.
      const first = q.heads.nextId > 32n ? q.heads.nextId - 32n : 0n;
      const ids = Array.from({ length: Number(q.heads.nextId - first) }, (_, i) => first + BigInt(i));
      const records = await sdk.read.orders(market, ids);
      const funds = coveredQueueFunds(identity, ids, records);
      observed.push({ marketId: slot.id, firstRecordId: String(first), endRecordIdExclusive: String(q.heads.nextId), funds });
    } catch { observed.push({ marketId: slot.id, marketStatus: "unavailable" }); }
  }
  return observed;
}

export async function readPredictFunds(client: SuiGrpcClient, account: string, signal: AbortSignal) {
  const stamp = await predictClock(client, signal);
  const inventory = await walletInventory(client, account, signal);
  return { ...await observePredictExposure(client, account, signal, stamp), ...inventory };
}

export async function readPredictExposure(client: SuiGrpcClient, account: string, signal: AbortSignal): Promise<PredictWrapperExposure> {
  return observePredictExposure(client, account, signal, await predictClock(client, signal));
}

async function observePredictExposure(client: SuiGrpcClient, account: string, signal: AbortSignal, stamp: Awaited<ReturnType<typeof predictClock>>) {
  const identity = predictAccountIdentity(account);
  const wrapperStatus = await predictWrapperState(client, account, signal).catch(() => "unavailable" as const);
  const availableUsdc = wrapperStatus === "existing" ? await accountBalance(client, account, signal).catch(() => null) : null;
  const sessionsAppAuthorized = wrapperStatus === "existing" ? await sessionsAuthorized(client, account, signal).catch(() => null) : null;
  const grants = wrapperStatus === "existing" ? await grantData(client, identity, signal) : null;
  const coveredMarkets = wrapperStatus === "existing" ? await coveredRecords(client, identity, stamp.time, signal).catch(() => null) : null;
  const end = await predictClock(client, signal).catch(() => null);
  const closing = end && ordered(stamp,end) ? end.time : null;
  return { ...identity, source: "Sui mainnet gRPC and pinned DeepBook deployment. Fields were observed during the read.",
    wrapperStatus, checkpointAtStart: String(stamp.checkpoint), ledgerTimeAtStartMs: String(stamp.time),
    ledgerTimeAtEndMs: closing === null ? null : String(closing), walletUsdc: null, walletGasSui: null, availableUsdc, sessionsAppAuthorized,
    unexpiredGrants: grants && closing !== null ? SessionsContract.activeSessions(grants, closing)
      .map(g => ({ session: g.session, expiresAtMs: String(g.expiresAtMs) })) : null, coveredMarkets,
    coverage: "Current and preceding BTC one-minute markets, up to the last 32 record IDs per market. Account-wide tied-up funds are unknown." } satisfies PredictFundsObservation;
}

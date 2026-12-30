import { MAINNET_CONFIG as mainnet, PredictClient, binaryRangeTicks, deriveQueueId, deskMoveCalls,
  delayedExecutionConfigMoveCalls, expiryMarketMoveCalls, loadLivePricer, queue, toOrdersConfig } from "@mysten/deepbook-v3/predict";
import type { SuiGrpcClient } from "@mysten/sui/grpc";
import { Transaction } from "@mysten/sui/transactions";
import { minimumWinningQuantity, orderTermsSchema, type OrderSelection, type PredictOrderTerms } from "../action/predictOrder.js";
import type { OrderPreparation } from "../session/predictPreparation.js";
import { predictClock, predictMarkets, readMarketQueue } from "./deepbookPredict.js";
import { ordered } from "./predictObservation.js";
import { accountBalance, predictWrapperState } from "./predictFunds.js";

const config = toOrdersConfig(mainnet), btc = mainnet.underlyings.BTC!;
export function orderCoordinates(s: OrderSelection, tickSize: bigint) {
  const ticks = binaryRangeTicks(BigInt(s.referenceRaw),s.side === "UP" ? "up" : "down",tickSize);
  return { queueId: deriveQueueId(config.queueRegistry,s.marketId), lowerTick: String(ticks.lowerTick), higherTick: String(ticks.higherTick) };
}
export function verifyOrderCoordinates(t: PredictOrderTerms) {
  const coords = orderCoordinates(t.selection, BigInt(t.tickSize));
  if (coords.queueId !== t.queueId || coords.lowerTick !== t.lowerTick || coords.higherTick !== t.higherTick)
    throw Error("Order market or direction mismatch.");
}

async function orderWindow(client: SuiGrpcClient, signal: AbortSignal, selection: OrderSelection, p: OrderPreparation) {
  const expiry = BigInt(Date.parse(selection.expiresAt));
  const { current: m } = await predictMarkets(client, expiry, signal);
  if (typeof m !== "object" || m.id !== selection.marketId || m.reference !== BigInt(selection.referenceRaw) ||
      !m.tickSize || m.paused || m.settlement !== null) throw Error("Selected BTC market unavailable.");
  const q = await readMarketQueue(new PredictClient({ client, network: "mainnet" }),m);
  if (!q || q.protocol.frozen || q.protocol.tradingPaused || q.mintPaused ||
      (q.refusal.mint && q.refusal.mint !== "past-cutoff")) throw Error("Queue unavailable.");
  if (await predictWrapperState(client,p.account,signal) !== "existing") throw Error("Account unavailable.");
  const available = await accountBalance(client,p.account,signal);
  const budget = BigInt(selection.budgetRaw), policy = q.desk.policy;
  if (!available || BigInt(available.raw) < budget + BigInt(p.retainedRaw) || policy.orderFee >= budget)
    throw Error("Insufficient spendable balance or budget.");
  const coordinates = orderCoordinates(selection,m.tickSize);
  if (coordinates.queueId !== q.queueId) throw Error("Queue mismatch.");
  return { coordinates, policy, balanceRaw: available.raw, tickSize: String(m.tickSize),
    async timing() {
      const { time, checkpoint } = await predictClock(client,signal);
      const preview = queue.previewTiming({ nowMs: time, expiryMs: expiry, noTradeWindowMs: q.protocol.noTradeWindowMs, heads: q.heads, policy });
      if (time < m.opens || time >= expiry || !preview.beforeCutoff || time + policy.delayMs >= preview.cutoffMs)
        throw Error("No approval window.");
      return { ledgerMs: String(time), checkpoint: String(checkpoint), tauMs: String(preview.tauMs),
        cutoffMs: String(preview.cutoffMs), delayMs: String(policy.delayMs) };
    } };
}
export async function confirmOrderWindow(client: SuiGrpcClient, t: PredictOrderTerms, signal: AbortSignal) {
  const current = await orderWindow(client,signal,t.selection,t.preparation);
  const timing = await current.timing();
  return current.tickSize === t.tickSize && current.policy.orderFee <= BigInt(t.feeRaw) &&
    ordered(t,timing) &&
    BigInt(timing.tauMs) < BigInt(t.cutoffMs) && BigInt(timing.ledgerMs) + current.policy.delayMs < BigInt(t.cutoffMs);
}

export function orderWindowDeadline(start:number, cutoff:bigint, delay:bigint, ledger:bigint) {
  return start + Number(cutoff - delay - ledger);
}

export async function quotePredictOrder(client: SuiGrpcClient, signal: AbortSignal, selection: OrderSelection,
  preparation: OrderPreparation, capacityRaw: string, expiresAt: string, clock: () => Date) {
  const w = await orderWindow(client,signal,selection,preparation);
  const fee = w.policy.orderFee, maxCost = BigInt(selection.budgetRaw) - fee;
  const tx = new Transaction(), market = selection.marketId;
  tx.setSender(preparation.account);
  const pricer = tx.add(loadLivePricer(config,{ expiryMarketId: market, ...btc }));
  tx.add(expiryMarketMoveCalls.quoteMintExactCostForAccount({ config, arguments: { market, wrapper: preparation.wrapperId,
    pricer, lowerTick: BigInt(w.coordinates.lowerTick), higherTick: BigInt(w.coordinates.higherTick), maxCost, minQuantity: 0n } }));
  tx.add(deskMoveCalls.policy({ config }));
  const result = await client.core.simulateTransaction({ transaction: tx, checksEnabled: false, include: { commandResults: true }, signal });
  if (result.$kind !== "Transaction") throw Error("Quote unavailable.");
  const q = expiryMarketMoveCalls.MintQuote.parse(result.commandResults[1]!.returnValues[0]!.bcs);
  const policy = delayedExecutionConfigMoveCalls.DelayedExecutionPolicy.parse(result.commandResults[2]!.returnValues[0]!.bcs);
  if (policy.order_fee !== fee) throw Error("Order fee changed.");
  const start = clock().getTime();
  const timing = await w.timing();
  const deadline = orderWindowDeadline(start,BigInt(timing.cutoffMs),BigInt(timing.delayMs),BigInt(timing.ledgerMs));
  return orderTermsSchema.parse({ route: "wallet_connect", selection, preparation, capacityRaw, balanceRaw: w.balanceRaw,
    ...w.coordinates, tickSize: w.tickSize, ...timing, approvalDeadline: new Date(Math.min(deadline,Date.parse(expiresAt))).toISOString(),
    feeRaw: String(fee), maxCostRaw: String(maxCost), minQuantityRaw: String(minimumWinningQuantity(q.quantity,selection.slippageBps)),
    quote: { quantity: String(q.quantity), premium: String(q.premium), tradingFee: String(q.trading_fee),
      subsidy: String(q.fee_incentive_subsidy), builderFee: String(q.builder_fee), penalty: String(q.penalty_fee),
      impact: String(q.inventory_impact_charge), cost: String(q.all_in_cost) } });
}

import {
  MAINNET_CONFIG as config, PredictClient, U64_MAX, cost, deskMoveCalls, expiryMarketMoveCalls,
  probabilityToRaw, protocolConfigMoveCalls, queue, rawToProbability, registryMoveCalls,
  toGeneratedConfig, usdcToRaw, type MarketQueueView
} from "@mysten/deepbook-v3/predict";
import { bcs } from "@mysten/sui/bcs";
import type { SuiGrpcClient } from "@mysten/sui/grpc";
import { Transaction } from "@mysten/sui/transactions";
import { z } from "zod";
import { SUI_MAINNET_CHAIN_IDENTIFIER, createMainnetGrpcClient, withRpcDeadline } from "../suiEndpoint.js";
import { formatRawAmount } from "./coinMetadata.js";
import { DEFAULT_DEEPBOOK_SIMULATION_SENDER } from "./readServiceTypes.js";
import { PREDICT_BUDGET_SYNTAX, predictObservationSchema, ordered, type PredictObservation } from "./predictObservation.js";

import { differenceUsd, spotFreshness } from "./predictSpot.js";

const btc = config.underlyings.BTC!;
const minute = 60_000n;
export const predictMinuteExpiry = (time:bigint) => (time / minute + 1n) * minute;
const precision = Math.log10(config.units.fixedPointScale);
const instant = (ms: bigint) => new Date(Number(ms)).toISOString();
const amount = (raw: bigint, decimals = config.units.quoteCoinDecimals) =>
  ({ raw: String(raw), decimals, display: formatRawAmount(String(raw), decimals) });

export const predictInputSchema = z.strictObject({
  amount: z.string().regex(PREDICT_BUDGET_SYNTAX).pipe(z.string().refine(text => {
    const raw = usdcToRaw(text);
    return raw > 0n && raw <= U64_MAX;
  }, "Use a positive USDC amount within u64 precision.")).optional()
});

type Stamp = { time: bigint; checkpoint: bigint };
type Market = {
  id: string; tickSize?: bigint; opens: bigint; expires: bigint; reference: bigint | null; settlement: bigint | null;
  paused: boolean; min: bigint; max: bigint; balance: bigint;
};
type Slot = Market | "longer" | "absent" | "unavailable";
type ProtocolPause = Pick<MarketQueueView["protocol"], "tradingPaused" | "frozen">;
type Gates = Pick<MarketQueueView, "queueId" | "heads" | "spareCash" | "mintPaused"> & {
  refusal: MarketQueueView["refusal"]["mint"]; subsidyRate: bigint;
  protocol: ProtocolPause; noTrade: bigint;
};
type Sample = {
  current: Slot; previous: Slot;
  gates: Gates | null; policy: queue.DelayedExecutionPolicy | null;
  noTrade: bigint | null; protocol: ProtocolPause | null;
  fees: cost.FeePolicy | null;
  feeBands: bigint[] | null;
  prices: { up: number; down: number } | null;
  feed: unknown;
  freshness: bigint | null;
};
export type PredictSource = (signal: AbortSignal) => {
  clock(): Promise<Stamp>;
  sample(expiry: bigint, compare: boolean): Promise<Sample>;
};

export async function predictClock(client: SuiGrpcClient, signal: AbortSignal): Promise<Stamp> {
  const info = await client.ledgerService.getServiceInfo({}, { abort: signal }).response;
  const t = info.timestamp;
  if (info.chainId !== SUI_MAINNET_CHAIN_IDENTIFIER || info.checkpointHeight == null || !t ||
      t.seconds <= 0n || t.nanos < 0 || t.nanos >= 1e9) throw new Error("Mainnet time unavailable.");
  return { time: t.seconds * 1000n + BigInt(Math.floor(t.nanos / 1e6)), checkpoint: info.checkpointHeight };
}

// Registry coordinates identify BTC and expiry, but a longer market can occupy
// that expiry instead. Skip only a verified longer slot when looking back.
export async function predictMarkets(client: SuiGrpcClient, expiry: bigint, signal: AbortSignal): Promise<Pick<Sample, "current" | "previous">> {
  const [current, previous, earlier] = await readPredictSlots(client,[expiry,expiry - minute,expiry - 2n * minute],signal);
  return { current: current!, previous: previous === "longer" ? earlier! : previous! };
}

export async function readPredictSlots(client: SuiGrpcClient, expiries: bigint[], signal: AbortSignal) {
  const tx = new Transaction();
  tx.setSender(DEFAULT_DEEPBOOK_SIMULATION_SENDER);
  for (const at of expiries) {
    tx.add(registryMoveCalls.expiryMarketId({ config: toGeneratedConfig(config),
      arguments: { propbookUnderlyingId: btc.propbookUnderlyingId, expiry: at } }));
  }
  const response = await client.core.simulateTransaction({
    transaction: tx, checksEnabled: false, include: { commandResults: true }, signal
  });
  if (response.$kind !== "Transaction") throw new Error("Registry unavailable.");
  const ids = expiries.map((_, i) => {
    const raw = response.commandResults[i]?.returnValues[0]?.bcs;
    if (!raw || !((raw.length === 33 && raw[0] === 1) || (raw.length === 1 && raw[0] === 0))) return;
    return bcs.option(bcs.Address).parse(raw);
  });
  const objectIds = ids.filter((id): id is string => !!id);
  const objects = objectIds.length
    ? await client.core.getObjects({ objectIds, include: { content: true }, signal })
      .then(result => result.objects, () => {
        // Registry None is independent of this batch. IDs still need objects.
        signal.throwIfAborted();
        return [];
      }) : [];
  const slot = (i: number): Slot => {
    const id = ids[i];
    if (id === null) return "absent";
    const object = objects.find(o => !(o instanceof Error) && o.objectId === id);
    return object && !(object instanceof Error) && id ? decodePredictMarket(object, id, expiries[i]!) : "unavailable";
  };
  return expiries.map((_,i) => slot(i));
}

export function decodePredictMarket(object: { objectId: string; type: string; content: Uint8Array }, id: string, expiry: bigint): Slot {
  if (object.objectId !== id || object.type !== config.packages.predictV1 + "::expiry_market::ExpiryMarket") return "unavailable";
  try {
    const m = expiryMarketMoveCalls.ExpiryMarket.parse(object.content);
    const e = m.strike_exposure;
    if (m.id !== id || e.expiry_market_id !== id || m.propbook_underlying_id !== btc.propbookUnderlyingId ||
        m.expiry !== expiry || !e.tick_size) return "unavailable";
    const duration = m.expiry - e.reference_tick_source_timestamp_ms;
    if (duration !== minute) return duration > minute ? "longer" : "unavailable";
    return { id, expires: m.expiry, opens: e.reference_tick_source_timestamp_ms, tickSize: e.tick_size,
      reference: e.reference_tick == null ? null : e.reference_tick * e.tick_size,
      settlement: e.settlement_price, paused: m.mint_paused, min: e.config.min_entry_probability,
      max: e.config.max_entry_probability, balance: m.fee_incentive_balance.value };
  } catch { return "unavailable"; }
}

export function predictOutcome(settlement: bigint, reference: bigint) {
  return settlement > reference ? "UP" as const : "DOWN" as const;
}

const digits = z.string().regex(/^\d{1,20}$/).transform(BigInt);
const spotDecimals = z.int().min(1).max(18);
const nativeSpot = z.object({
    source_timestamp_ms: digits,
    value: z.object({
      pyth_source_id: z.literal(1), price_is_negative: z.literal(false), price_magnitude: digits,
      exponent_is_negative: z.literal(true), exponent_magnitude: spotDecimals,
      feed_update_timestamp_us: digits
    })
  });
const feedSchema = z.object({
  id: z.literal(btc.pythFeed), propbook_underlying_id: z.literal(btc.propbookUnderlyingId),
  pyth_source_id: z.literal(1), lane: z.object({ latest: nativeSpot })
});

function readSpot(json: unknown) {
  const feed = feedSchema.safeParse(json);
  if (!feed.success) return null;
  return checkedSpot(feed.data.lane.latest);
}

export function rawSpot(input:unknown) {
  return checkedSpot(nativeSpot.parse(input));
}
function checkedSpot({source_timestamp_ms:time,value}:z.infer<typeof nativeSpot>) {
  // Propbook pyth_feed::new_raw_read rounds generation time up to a
  // millisecond. Exact settlement history uses a different envelope key.
  if (!time || time !== (value.feed_update_timestamp_us + 999n) / 1000n ||
      !value.price_magnitude || value.price_magnitude > U64_MAX) return null;
  return { time, raw: value.price_magnitude, decimals: value.exponent_magnitude };
}

// V6 copies the bands onto each market at creation. The SDK's feePolicy
// reads only the base terms. Only a complete listing can establish absence.
async function marketFeeBands(client: SuiGrpcClient, parentId: string, signal: AbortSignal) {
  const page = await client.core.listDynamicFields({ parentId, include: { value: true }, signal });
  if (page.hasNextPage) return null;
  const field = page.dynamicFields.find(f => f.name.type.endsWith("::protocol_config::FeeBandsKey"));
  if (!field) return [];
  if (field.$kind !== "DynamicField" || field.valueType !== "vector<u64>") return null;
  const bands = bcs.vector(bcs.u64()).parse(field.value.bcs).map(BigInt);
  return bands.length % 3 === 0 ? bands : null;
}

export async function readMarketQueue(sdk: PredictClient, market: Market) {
  const q = await sdk.read.queue({ underlying: btc.symbol, marketId: market.id, expiryMs: market.expires });
  return q && q.marketId === market.id && q.expiryMs === market.expires && q.queueId === sdk.queueIdFor(market.id) &&
    q.desk.id === config.objects.orderDesk && q.minEntryProbability === market.min ? q : null;
}

export function predictProtocol(object:{objectId:string; type:string; content:Uint8Array}) {
  if (object.objectId !== config.objects.protocolConfig ||
      object.type !== config.packages.predictV1 + "::protocol_config::ProtocolConfig") return;
  const protocol = protocolConfigMoveCalls.ProtocolConfig.parse(object.content);
  return protocol.id === object.objectId ? protocol : undefined;
}

async function sample(client: SuiGrpcClient, signal: AbortSignal, expiry: bigint, compare: boolean): Promise<Sample> {
  const slots = await predictMarkets(client, expiry, signal).catch(() => ({
    current: "unavailable" as const, previous: "unavailable" as const
  }));
  const result: Sample = {
    ...slots, gates: null, policy: null, protocol: null, noTrade: null,
    feed: null, freshness: null, fees: null, feeBands: null, prices: null
  };
  const market = slots.current;
  if (typeof market === "object") {
    const sdk = new PredictClient({ client, network: "mainnet" });
    const m = { underlying: btc.symbol, marketId: market.id, expiryMs: expiry, strike: "reference" as const };
    const q = await readMarketQueue(sdk, market).catch(() => null);
    if (q) {
      result.gates = {
        queueId: q.queueId, heads: q.heads, spareCash: q.spareCash,
        mintPaused: q.mintPaused, protocol: q.protocol,
        noTrade: q.protocol.noTradeWindowMs,
        refusal: q.refusal.mint, subsidyRate: q.protocol.feeIncentiveSubsidyRate
      };
      result.policy = q.desk.policy;
    }
    if (market.reference != null && market.settlement == null && result.gates) {
      result.prices = await sdk.read.price(m).catch(() => null);
      if (compare && result.prices) {
        result.fees = await sdk.read.feePolicy(m).catch(() => null);
        result.feeBands = await marketFeeBands(client, market.id, signal).catch(() => null);
      }
    }
  }
  // Read spot close to the closing clock. Protocol and desk can still supply
  // the timing terms even if the queue simulation itself failed.
  const objectIds = [btc.pythFeed, config.objects.protocolConfig];
  if (!result.policy && typeof market === "object") objectIds.push(config.objects.orderDesk!);
  const { objects } = await client.core.getObjects({ objectIds, include: { json: true, content: true }, signal })
    .catch(() => ({ objects: [] }));
  for (const o of objects) {
    if (o instanceof Error) continue;
    try {
      if (o.objectId === btc.pythFeed && o.type === config.packages.propbook + "::pyth_feed::PythFeed") {
        result.feed = o.json;
      } else if (o.objectId === config.objects.protocolConfig) {
        const protocol = predictProtocol(o);
        if (!protocol) continue;
        result.freshness = protocol.pricing_config.pyth_spot_freshness_ms;
        result.noTrade = protocol.no_trade_window_ms;
        result.protocol = { tradingPaused: protocol.trading_paused, frozen: protocol.frozen };
      } else if (o.objectId === config.objects.orderDesk &&
          o.type === config.packages.predictOrdersV1 + "::desk::OrderDesk") {
        const desk = deskMoveCalls.OrderDesk.parse(o.content);
        if (desk.id === o.objectId) result.policy = queue.policyFromBcs(desk.policy);
      }
    } catch { /* Retain the other independently decoded facts. */ }
  }
  return result;
}

export function predictReadClient(url: string, signal: AbortSignal, redirect?: RequestRedirect) {
  return createMainnetGrpcClient(url, (input, init) => fetch(input, {
    ...init, ...(redirect ? {redirect} : {}), signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal
  }));
}

export function mainnetPredictSource(url: string): PredictSource {
  return signal => {
    const client = predictReadClient(url, signal, "error");
    return {
      clock: () => predictClock(client, signal),
      sample: (expiry, compare) => sample(client, signal, expiry, compare)
    };
  };
}

function describeRound(slot: Slot, now: bigint): PredictObservation["current"] {
  if (typeof slot !== "object") return null;
  const { settlement, reference } = slot;
  return {
    marketId: slot.id, opensAt: instant(slot.opens), expiresAt: instant(slot.expires),
    referencePriceUsd: reference == null ? null : amount(reference, precision),
    settlementPriceUsd: settlement == null ? null : amount(settlement, precision),
    settlement: settlement != null ? "settled" : now >= slot.expires ? "pending" : "unsettled",
    outcome: settlement == null || reference == null ? null : predictOutcome(settlement, reference)
  };
}

// Both live reads and stored observations use the closing ledger time and
// the selected minute's reference for spot freshness and signed difference.
export function projectPredictSpot(spot: NonNullable<ReturnType<typeof readSpot>>, now: bigint, freshness: bigint | null,
  market: Pick<Market, "opens" | "reference"> | null): PredictObservation["spot"] {
  if (spot.time <= 0n || spot.time > now || spot.raw <= 0n || spot.raw > U64_MAX ||
      !spotDecimals.safeParse(spot.decimals).success || freshness != null && (freshness < 0n || freshness > U64_MAX)) return null;
  const status = spotFreshness(spot.time,now,freshness);
  const priceUsd = amount(spot.raw,spot.decimals);
  const differenceFromReferenceUsd = status === "fresh" && market?.reference != null && spot.time >= market.opens
    ? differenceUsd(priceUsd,amount(market.reference,precision)) : null;
  return { priceUsd, sourceTime: instant(spot.time), differenceFromReferenceUsd,
    freshnessLimitMs: freshness == null ? null : String(freshness), freshness: status };
}

type Estimate = NonNullable<PredictObservation["comparison"]>["up"];
const missing = (reason: string): Estimate => ({ status: "unavailable", reason });

function estimate(m: Market, sample: Sample, up: bigint, side: "up" | "down", now: bigint, budget: bigint): Estimate {
  const { policy, gates, fees } = sample;
  if (!fees || !policy || !gates || fees.minEntryProbability !== m.min || fees.maxEntryProbability !== m.max)
    return missing("Market fee terms unavailable.");
  if (fees.inventoryImpactMaxRate) return missing("Required inventory details unavailable.");
  const unitPrice = side === "up" ? up : BigInt(config.units.fixedPointScale) - up;
  if (unitPrice < m.min || unitPrice > m.max) return missing("Outside the entry price band.");
  const bands = sample.feeBands;
  if (!bands) return missing("Market fee bands could not be verified.");
  for (let i = 0; i < bands.length; i += 3) {
    if (unitPrice >= bands[i]! && unitPrice < bands[i + 1]!) {
      if (bands[i + 2] !== BigInt(config.units.fixedPointScale))
        return missing("The SDK estimate excludes this price's fee multiplier.");
      break;
    }
  }
  const available = budget - policy.orderFee;
  if (available < cost.MIN_PREMIUM) return missing("Budget below minimum premium plus order fee.");
  try {
    if (queue.cashNeedBudget(available, m.min) > gates.spareCash)
      return missing("This budget requires more spare cash than the market has.");
    const { raw } = cost.mintCostForBudget({
      fees, expiryMs: m.expires, nowMs: now, lotSize: BigInt(config.units.positionLotSize),
      probabilities: side === "up" ? { lowerUp: up, higherUp: null } : { lowerUp: null, higherUp: up },
      budget: available, builderCode: false, penaltyRate: 0n,
      feeIncentiveBalance: m.balance, feeIncentiveSubsidyRate: gates.subsidyRate
    });
    return {
      status: "estimated", premiumUsdc: amount(raw.premium), tradingFeeUsdc: amount(raw.tradingFee),
      subsidyUsdc: amount(raw.subsidy), estimatedCostUsdc: amount(raw.cost + policy.orderFee),
      winningPayoutUsdc: amount(raw.quantity, config.units.positionQuantityDecimals)
    };
  } catch {
    return missing("No estimate meets the budget, premium and payout limits.");
  }
}

function readUp(prices: Sample["prices"]): bigint | null {
  if (!prices) return null;
  try {
    const up = probabilityToRaw(prices.up), down = probabilityToRaw(prices.down);
    return rawToProbability(up) === prices.up && rawToProbability(down) === prices.down &&
      up + down === BigInt(config.units.fixedPointScale) ? up : null;
  } catch { return null; }
}

function observation(budget: bigint | null, reason: string): PredictObservation {
  return {
    subject: "DeepBook Predict BTC/USD · 1 minute",
    source: {
      network: "sui:mainnet", sdk: "@mysten/deepbook-v3/predict", transport: "grpc",
      predictPackage: config.packages.predict, ordersPackage: config.packages.predictOrders!,
      quoteCoinType: config.quoteCoinType, pythFeed: btc.pythFeed,
      estimateMethod: "Separate mainnet reads, not an atomic snapshot. Anonymous SDK costs at observation time. Total USDC budget includes the order fee. No builder fee, congestion charge or gas. Actual pricing can change. Gross payout assumes a winning fill."
    },
    status: "source_unavailable", observation: null, spot: null, current: null, previous: null,
    entry: {
      status: "unavailable", queueId: null, pricingCutoff: null, previewPricingTime: null, pricingDelayMs: null,
      noTradeWindowMs: null, orderFeeUsdc: null, minimumPremiumUsdc: amount(cost.MIN_PREMIUM), priceBand: null
    },
    comparison: budget == null ? null : { budgetUsdc: amount(budget), up: missing(reason), down: missing(reason) },
    notices: [reason]
  };
}

function derive(sample: Sample, start: Stamp, end: Stamp, budget: bigint | null): PredictObservation {
  const now = end.time;
  const { current: m, previous, freshness, policy, gates } = sample;
  const spot = readSpot(sample.feed);
  const result = observation(budget, "Current one-minute market unavailable.");
  result.status = "observed";
  result.observation = {
    startedAt: instant(start.time), startCheckpoint: String(start.checkpoint),
    observedAt: instant(now), endCheckpoint: String(end.checkpoint)
  };
  const { notices, entry, comparison } = result;
  notices.length = 0;
  if (spot) result.spot = projectPredictSpot(spot, now, freshness, typeof m === "object" ? m : null);
  if (!result.spot) notices.push("BTC Pyth price or source time unavailable.");
  else if (result.spot.freshness === "unknown") notices.push("Pyth freshness limit unavailable.");
  else if (result.spot.freshness === "stale") notices.push("Last BTC spot exceeds the Pyth freshness limit.");
  result.previous = describeRound(previous, now);
  if (!result.previous) notices.push("Previous one-minute market unavailable.");
  else if (!result.previous.referencePriceUsd) notices.push("Previous reference unavailable.");
  result.current = describeRound(m, now);
  if (typeof m === "string") {
    entry.status = m === "unavailable" ? "unavailable" : "no_market";
    notices.push(m === "longer" ? "A longer market occupies this expiry." :
      m === "absent" ? "No BTC market registered for this expiry." : "Current BTC market could not be verified.");
    return result;
  }
  entry.priceBand = { minimum: amount(m.min, precision), maximum: amount(m.max, precision) };
  entry.queueId = gates?.queueId ?? null;
  if (policy) {
    entry.pricingDelayMs = String(policy.delayMs);
    entry.orderFeeUsdc = amount(policy.orderFee);
  } else notices.push("Order fee and pricing delay unavailable.");
  // Keep the queue and the independent object observations separate until
  // both are available. A changed rule cannot support an entry estimate.
  const timingChanged = gates && sample.noTrade != null && gates.noTrade !== sample.noTrade;
  const protocol = sample.protocol ?? gates?.protocol;
  const mintChanged = gates && m.paused !== gates.mintPaused;
  const tradingChanged = gates && gates.protocol.tradingPaused !== protocol?.tradingPaused;
  const freezeChanged = gates && gates.protocol.frozen !== protocol?.frozen;
  const pauseChanged = mintChanged || tradingChanged || freezeChanged;
  if (timingChanged) notices.push("The no-trade window changed during the read. Refresh to verify the cutoff.");
  if (pauseChanged) notices.push("A minting or protocol pause changed during the read. Refresh to verify market conditions.");
  const noTrade = timingChanged ? null : sample.noTrade ?? gates?.noTrade;
  if (noTrade != null) entry.noTradeWindowMs = String(noTrade);
  let beforeCutoff: boolean | null = null;
  if (policy && noTrade != null) {
    const preview = gates && queue.previewTiming({
      nowMs: now, expiryMs: m.expires, noTradeWindowMs: noTrade, heads: gates.heads, policy
    });
    const cutoff = preview?.cutoffMs ?? queue.orderCutoffMs(m.expires, policy, noTrade);
    entry.pricingCutoff = instant(cutoff);
    if (preview) {
      entry.previewPricingTime = instant(preview.tauMs);
      beforeCutoff = preview.beforeCutoff;
    } else {
      // Invert plan_timing's floor to find the first tick at or above
      // cutoff. Queue adjustments can only push pricing later.
      try {
        const tick = queue.channelTickMs(policy.pythChannel);
        const firstExcludedTick = (cutoff + tick - 1n) / tick * tick;
        if (now + policy.delayMs >= firstExcludedTick) beforeCutoff = false;
      } catch {
        notices.push("The desk's pricing channel could not be verified.");
      }
    }
  } else notices.push("Pricing cutoff unavailable.");
  // read.queue's cutoff flag uses Date.now(). Only the closing ledger time
  // decides timing here. Keep the SDK's other, independent refusals.
  const refusal = gates?.refusal === "past-cutoff" ? null : gates?.refusal;
  const up = readUp(sample.prices);
  const down = up == null ? null : BigInt(config.units.fixedPointScale) - up;
  const restricted = up != null && down != null && (up < m.min || up > m.max) && (down < m.min || down > m.max);
  const paused = !pauseChanged && (m.paused || protocol?.tradingPaused || protocol?.frozen || refusal === "paused");
  if (m.reference == null) notices.push("The market has no recorded reference yet.");
  if (!gates) notices.push("Queue conditions could not be verified.");
  if (!mintChanged && m.paused) notices.push("Minting is paused for this market.");
  if (!tradingChanged && protocol?.tradingPaused) notices.push("The protocol trading pause is active.");
  if (!freezeChanged && protocol?.frozen) notices.push("The protocol is frozen.");
  if (refusal === "queue-full") notices.push("This market's mint queue is full (queue-full).");
  else if (refusal && refusal !== "paused") notices.push("Queue restriction (" + refusal + ").");
  if (restricted) notices.push("Both sides are outside the entry price band.");
  if (beforeCutoff === false && result.current?.settlement === "unsettled")
    notices.push("Pricing has closed for new orders. Settlement follows expiry.");
  if (up == null && m.reference != null && gates && !paused && !refusal && beforeCutoff)
    notices.push("Current contract prices unavailable.");
  entry.status = m.settlement != null || beforeCutoff === false ? "closed" :
    paused ? "paused" : pauseChanged || timingChanged ? "unavailable" :
    refusal || restricted ? "restricted" : m.reference == null ? "reference_pending" :
    beforeCutoff && up != null ? "within_window" : "unavailable";
  if (comparison && budget != null) {
    for (const side of ["up", "down"] as const) {
      comparison[side] = entry.status === "within_window" && up != null
        ? estimate(m, sample, up, side, now, budget)
        : missing("No current estimate. Check market and pricing conditions.");
    }
  }
  return result;
}

export async function observePredict(source: PredictSource | undefined, input: { amount?: string | undefined }, owner?: AbortSignal, lockMinute = false) {
  const { amount } = predictInputSchema.parse(input);
  const budget = amount == null ? null : usdcToRaw(amount);
  try {
    if (source) return await withRpcDeadline(8_000, async signal => {
      const reader = source(signal);
      let start = await reader.clock();
      for (let attempt = 0; attempt < 2; attempt++) {
        const expiry = predictMinuteExpiry(start.time);
        const sample = await reader.sample(expiry, budget != null);
        const end = await reader.clock();
        if (!ordered(start,end)) break;
        if (end.time < expiry) return predictObservationSchema.parse(derive(sample, start, end, budget));
        if (lockMinute) {
          const original = derive(sample,start,end,budget);
          original.entry.status = "closed";
          original.notices.push("The selected minute ended during observation. No successor was selected.");
          return predictObservationSchema.parse(original);
        }
        start = end;
      }
      return observation(budget, "Ledger time changed across the read. Refresh for a new observation.");
    }, owner);
  } catch { owner?.throwIfAborted(); }
  return observation(budget, "Mainnet observation unavailable. Retry to check the market.");
}

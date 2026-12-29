import type { PredictSource } from "../../src/core/read/deepbookPredict.js";
import { cost, MAINNET_CONFIG } from "@mysten/deepbook-v3/predict";

export function predictFixture() {
  const market = {
    id: "0x" + "a".repeat(64), opens: 60_000n, expires: 120_000n, reference: 45_000_000_000_000n,
    settlement: null, paused: false, min: 10_000_000n, max: 990_000_000n, balance: 1_000_000n
  };
  type Sample = Awaited<ReturnType<ReturnType<PredictSource>["sample"]>>;
  const latest = {
    source_timestamp_ms: "61001",
    value: { pyth_source_id: 1, price_is_negative: false, price_magnitude: "45010000",
      exponent_is_negative: true, exponent_magnitude: 3, feed_update_timestamp_us: "61000001" }
  };
  const gates: NonNullable<Sample["gates"]> = {
    queueId: "0x" + "c".repeat(64), refusal: "past-cutoff", subsidyRate: 100_000_000n,
    noTrade: 15_000n, protocol: { tradingPaused: false, frozen: false }, mintPaused: false,
    spareCash: 1_000_000_000n, heads: { nextId: 0n, resolveHead: 0n, lastTauMs: 0n, lastCommittedTauMs: 0n } };
  const sample: Sample = {
    current: market,
    previous: { ...market, id: "0x" + "b".repeat(64), opens: 0n, expires: 60_000n, settlement: market.reference },
    gates,
    policy: { delayMs: 800n, stallTimeoutMs: 5000n, pythChannel: 3, orderFee: 20_000n, stuckThresholdMs: 1500n,
      gapWaitMs: 2000n, pythPriceBufferMs: 0n, sviMaxAgeMs: 60_000n, mintCapacity: 100n, sellCapacity: 100n,
      perAccountCap: 5n, minSellQuantity: 10_000n, settleRefundBatch: 450n, settlePayoutBatch: 900n },
    noTrade: 15_000n, protocol: { tradingPaused: false, frozen: false }, fees: cost.SHIPPED_FEE_POLICY, feeBands: [],
    prices: { up: 0.5, down: 0.5 }, freshness: 2000n,
    feed: { id: MAINNET_CONFIG.underlyings.BTC!.pythFeed, propbook_underlying_id: 1, pyth_source_id: 1, lane: { latest } }
  };
  return { market, gates, sample, latest };
}

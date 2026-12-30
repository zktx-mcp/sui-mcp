import { z } from "zod";
import { makeCanonicalRawU64StringSchema } from "../numeric/rawU64.js";

type LedgerStamp = {checkpoint:bigint; time:bigint} | {checkpoint:string; ledgerMs:string};
export function ordered(first:LedgerStamp,last:LedgerStamp) {
  const start = "time" in first ? first.time : first.ledgerMs;
  const end = "time" in last ? last.time : last.ledgerMs;
  if (![first.checkpoint,start,last.checkpoint,end].every(v => /^\d+$/.test(String(v)))) return false;
  const a = BigInt(first.checkpoint), b = BigInt(last.checkpoint);
  return a === b ? BigInt(start) === BigInt(end) : a < b && BigInt(start) <= BigInt(end);
}

// One public shape for the MCP read and the browser. Prices are USD per BTC.
// The budget and both potential outcomes are denominated in the named USDC.
const value = z.strictObject({
  raw: z.string().regex(/^\d+$/),
  decimals: z.int().nonnegative(),
  display: z.string().regex(/^\d+(\.\d+)?$/)
});
const identifier = z.string().regex(/^0x[0-9a-f]{64}$/);
const timestamp = z.iso.datetime();
const checkpoint = makeCanonicalRawU64StringSchema("Predict checkpoint");
export const expirySchema = z.iso.datetime({ precision: 3 }).refine(v => Date.parse(v) > 0 && Date.parse(v) % 60000 === 0);
const round = z.strictObject({
  marketId: identifier,
  opensAt: timestamp,
  expiresAt: expirySchema,
  referencePriceUsd: value.nullable(),
  settlementPriceUsd: value.nullable(),
  settlement: z.enum(["unsettled", "pending", "settled"]),
  outcome: z.enum(["UP", "DOWN"]).nullable()
});
const estimate = z.union([
  z.strictObject({
    status: z.literal("estimated"),
    premiumUsdc: value,
    tradingFeeUsdc: value,
    subsidyUsdc: value,
    estimatedCostUsdc: value,
    winningPayoutUsdc: value
  }),
  z.strictObject({ status: z.literal("unavailable"), reason: z.string() })
]);

export const predictObservationSchema = z.strictObject({
  subject: z.literal("DeepBook Predict BTC/USD · 1 minute"),
  source: z.strictObject({
    network: z.literal("sui:mainnet"), sdk: z.literal("@mysten/deepbook-v3/predict"),
    transport: z.literal("grpc"), predictPackage: identifier, ordersPackage: identifier,
    pythFeed: identifier, quoteCoinType: z.string(), estimateMethod: z.string()
  }),
  status: z.enum(["observed", "source_unavailable"]),
  observation: z.strictObject({
    startedAt: timestamp, startCheckpoint: checkpoint,
    observedAt: timestamp, endCheckpoint: checkpoint
  }).refine(o => ordered({checkpoint:o.startCheckpoint,ledgerMs:String(Date.parse(o.startedAt))},
    {checkpoint:o.endCheckpoint,ledgerMs:String(Date.parse(o.observedAt))})).nullable(),
  spot: z.strictObject({
    priceUsd: value, sourceTime: timestamp, freshness: z.enum(["fresh", "stale", "unknown"]),
    differenceFromReferenceUsd: value.extend({
      raw: z.string().regex(/^-?\d+$/), display: z.string().regex(/^-?\d+(\.\d+)?$/)
    }).nullable(),
    freshnessLimitMs: z.string().nullable()
  }).nullable(),
  current: round.nullable(),
  previous: round.nullable(),
  entry: z.strictObject({
    status: z.enum(["no_market", "unavailable", "reference_pending", "paused", "restricted", "closed", "within_window"]),
    queueId: identifier.nullable(), pricingCutoff: timestamp.nullable(), previewPricingTime: timestamp.nullable(),
    pricingDelayMs: z.string().nullable(),
    noTradeWindowMs: z.string().nullable(), orderFeeUsdc: value.nullable(), minimumPremiumUsdc: value,
    priceBand: z.strictObject({ minimum: value, maximum: value }).nullable()
  }),
  comparison: z.strictObject({ budgetUsdc: value, up: estimate, down: estimate }).nullable(),
  notices: z.array(z.string())
});
export type PredictObservation = z.infer<typeof predictObservationSchema>;

export const PREDICT_PAGE = "/predict";
export const PREDICT_API = "/api/predict";
export const PREDICT_POLL_MS = 3_000;
export const PREDICT_GAMES = "/api/predict/games";
export const PREDICT_PROOF = "x-sui-predict-view";
export const PREDICT_SELECTION = "x-sui-predict-selection";
export const PREDICT_HEADER = "x-sui-mcp-predict";
export const PREDICT_BUDGET_SYNTAX = /^[0-9]{1,14}(\.[0-9]{1,6})?$/;

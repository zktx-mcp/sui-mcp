import { z } from "zod";
import { expirySchema, PREDICT_API, PREDICT_PAGE, predictObservationSchema } from "./predictObservation.js";

export const simulationTarget = z.strictObject({ gameId: z.uuid() });
export const simulationPage = PREDICT_PAGE + "/simulation/";
export const simulationApi = PREDICT_API + "/simulation/";
export const simulationExpiry = "x-sui-predict-expiry";

export const simulationFollow = "x-sui-predict-follow";
export const followLimit = 10;
export const followedExpiries = z.string().max(25 * followLimit - 1).transform(value => value.split(","))
  .pipe(z.array(expirySchema).max(followLimit)).refine(values => new Set(values).size === values.length);

export function simulationId(path: string, prefix: string) {
  if (!path.startsWith(prefix)) return;
  const id = path.slice(prefix.length);
  if (id === id.toLowerCase() && simulationTarget.shape.gameId.safeParse(id).success) return id;
}

export const money = z.string().regex(/^-?\d+$/);
const market = predictObservationSchema.shape.current.unwrap().shape;
const side = market.outcome.unwrap();
const fill = z.strictObject({
  expiresAt: expirySchema, marketId: market.marketId, referenceRaw: market.referencePriceUsd.unwrap().shape.raw,
  side, costRaw: money, winningPayoutRaw: money
});
export const simulationTotals = simulationTarget.extend({
  status: z.enum(["open","ended"]), confirmedNetRaw: money, outstandingRiskRaw: money,
  availableRaw: money, pendingCount: z.int(), nextPendingExpiry: expirySchema.nullable(),
  earliestPending: fill.nullable(),
  settled: z.strictObject({ expiresAt: expirySchema, side, outcome: side, payoutRaw: money, netRaw: money }).nullable(),
  wins: z.int().nonnegative(), losses: z.int().nonnegative(), winStreak: z.int().nonnegative(),
  winRateBps: z.int().min(0).max(10000).nullable()
});
export const simulationView = simulationTotals.extend({
  pending: fill.nullable(),
  confirmations: z.array(simulationTotals.shape.settled.unwrap()).max(followLimit)
});
export type SimulationView = z.infer<typeof simulationView>;

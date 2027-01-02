import { z } from "zod";
import { formatRawAmount } from "./coinMetadata.js";

export const PREDICT_STREAM = "x-sui-predict-stream";
export const TRAIL_MS = 180_000;
export const MAX_POINTS = 4096;

const point = z.strictObject({
  time: z.int().positive(), recorded: z.int().positive(), gap: z.boolean(),
  raw: z.string().regex(/^[1-9]\d{0,19}$/), decimals: z.int().min(1).max(18)
});
export type SpotPoint = z.infer<typeof point>;
export const spotFrame = z.discriminatedUnion("kind", [
  z.strictObject({kind:z.literal("history"), points:z.array(point).max(MAX_POINTS), partial:z.boolean(), active:z.boolean()}),
  z.strictObject({kind:z.literal("live"), point}),
  z.strictObject({kind:z.literal("clock"), ledger:z.int().positive(), limit:z.string().regex(/^\d{1,20}$/).nullable(),
    validFor:z.int().nonnegative()}),
  z.strictObject({kind:z.literal("interrupted")})
]);
export type SpotFrame = z.infer<typeof spotFrame>;

type Price = {raw:string; decimals:number};
export function scaledPrice(price:Price, decimals:number) {
  return BigInt(price.raw) * 10n ** BigInt(decimals - price.decimals);
}

export function differenceUsd(price:Price, reference:Price) {
  const decimals = Math.max(price.decimals,reference.decimals);
  const delta = scaledPrice(price,decimals) - scaledPrice(reference,decimals);
  const magnitude = formatRawAmount(String(delta < 0n ? -delta : delta),decimals);
  return {raw:String(delta),decimals,display:(delta < 0n ? "-" : "") + magnitude};
}

export function spotFreshness(time:bigint, now:bigint, limit:bigint|null) {
  return limit == null || time > now ? "unknown" : now - time <= limit ? "fresh" : "stale";
}

export function predictOutcome(price: bigint, reference: bigint) {
  return price > reference ? "UP" as const : "DOWN" as const;
}

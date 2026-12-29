import { SUI_DECIMALS } from "@mysten/sui/utils";
import { formatRawAmount } from "./coinMetadata.js";
import { predictUsdcDecimals } from "./predictUnits.js";
import { makeCanonicalRawU64StringSchema } from "../numeric/rawU64.js";
import { z } from "zod";

const address = z.string().regex(/^0x[0-9a-f]{64}$/);
const raw = z.string().regex(/^(0|[1-9]\d*)$/);
const quantity = (decimals: number) => z.strictObject({ raw: makeCanonicalRawU64StringSchema("amount"), display: z.string() })
  .refine(value => /^\d+$/.test(value.raw) && value.display === formatRawAmount(value.raw, decimals), "Displayed amount differs from its raw units.");
const usdc = quantity(predictUsdcDecimals);
const covered = z.union([
  z.strictObject({ marketId: address.optional(), marketStatus: z.enum(["longer","absent","unavailable"]) }),
  z.strictObject({ marketId: address, firstRecordId: raw, endRecordIdExclusive: raw,
    funds: z.array(z.strictObject({ recordId: raw, escrow: usdc, parked: usdc, positionOrderId: raw.nullable() })) })
]);
export const predictFundsObservationSchema = z.strictObject({
  account: address, wrapperId: address, accountId: address, wrapperStatus: z.enum(["existing","absent","unavailable"]), checkpointAtStart: raw,
  ledgerTimeAtStartMs: raw, ledgerTimeAtEndMs: raw.nullable(), walletUsdc: usdc.nullable(), walletGasSui: quantity(SUI_DECIMALS).nullable(), availableUsdc: usdc.nullable(),
  sessionsAppAuthorized: z.boolean().nullable(), unexpiredGrants: z.array(z.strictObject({ session: address, expiresAtMs: raw })).nullable(),
  coveredMarkets: z.array(covered).nullable(), coverage: z.string(), source: z.string()
});

export type PredictFundsObservation = z.infer<typeof predictFundsObservationSchema>;
export type PredictWrapperExposure = PredictFundsObservation & { walletUsdc: null; walletGasSui: null };

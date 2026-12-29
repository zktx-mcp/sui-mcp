import { predictDeployment } from "./predictDeployment.js";
import { formatRawAmount } from "./coinMetadata.js";

export const predictUsdc = predictDeployment.quoteCoinType;
export const predictUsdcDecimals = predictDeployment.quoteCoinDecimals;
export const displayPredictUsdc = (raw: string) => formatRawAmount(raw, predictUsdcDecimals);

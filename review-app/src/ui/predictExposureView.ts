import type { PredictFundsObservation } from "../../../src/core/read/predictFundsObservation.js";
import { row } from "./ui.js";

export function predictExposureRows(exposure: PredictFundsObservation | null) {
  if (!exposure || exposure.wrapperStatus === "unavailable") return [row("Existing Predict account", "Unavailable")];
  if (exposure.wrapperStatus === "absent") return [row("Existing Predict account", "Confirmed absent")];
  const rows = [row("Available Predict USDC", exposure.availableUsdc?.display ?? "Unavailable"),
    row("Sessions app authorization", exposure.sessionsAppAuthorized === null ? "Unavailable" : exposure.sessionsAppAuthorized ? "Authorized" : "Disabled"),
    row("Unexpired session grants", exposure.unexpiredGrants === null ? "Unavailable" : String(exposure.unexpiredGrants.length))];
  if (exposure.ledgerTimeAtEndMs) rows.push(row("Grant expiry checked at", "Ledger time " + exposure.ledgerTimeAtEndMs + " ms"));
  for (const grant of exposure.unexpiredGrants ?? []) rows.push(row(grant.session, "Expires at ledger time " + grant.expiresAtMs + " ms"));
  rows.push(row("Queue coverage", exposure.coverage));
  if (!exposure.coveredMarkets) rows.push(row("Queue records", "Unavailable"));
  for (const market of exposure.coveredMarkets ?? []) {
    if ("marketStatus" in market) { rows.push(row(market.marketId ?? "Market", market.marketStatus)); continue; }
    rows.push(row("Market " + market.marketId, "Record IDs [" + market.firstRecordId + ", " + market.endRecordIdExclusive + ")"));
    for (const record of market.funds) rows.push(row("Record " + record.recordId,
      record.escrow.display + " USDC in escrow, " + record.parked.display + " USDC parked" +
      (record.positionOrderId ? ", position " + record.positionOrderId : "")));
  }
  return rows;
}

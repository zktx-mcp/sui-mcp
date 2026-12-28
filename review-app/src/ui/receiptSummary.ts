import type { PublicChainReceipt } from "../../../src/core/action/suiChainReceiptReader.js";
import { signedRawToDisplay, suiAmount, typeName } from "../format.js";
import { t } from "../i18n/i18n.js";
import { section, monoShort, placeholder, row, statusBanner } from "./ui.js";
import type { SuiChainReceiptEffectsStatus } from "../../../src/core/action/suiChainReceiptEvidence.js";

// A cause is shown only when the server derived it from the reviewed
// transaction. A failed transaction received nothing, so no amount is implied.
export function failureReasonRows(status: SuiChainReceiptEffectsStatus): HTMLElement[] {
  return !status.success && status.minimumReceiveFailure ? [row("Failure reason", "The reviewed minimum receive condition was not met.")] : [];
}

// The same observed amounts and outcome lead both transaction result views.
export function receiptSummary(receipt: PublicChainReceipt): HTMLElement {
  const node = section();
  node.append(statusBanner(receipt.effectsStatus.success ? "success" : "failure",
    receipt.effectsStatus.success ? t.receipt.success : t.receipt.failure));
  node.append(...failureReasonRows(receipt.effectsStatus));
  if (receipt.balanceChanges.length === 0) node.append(placeholder(receipt.unavailableFields?.includes("balanceChanges") ? "Balance changes unavailable." : t.receipt.noBalanceChanges));
  for (const change of receipt.balanceChanges) {
    const amount = change.decimals === undefined ? `${change.amountRaw} raw units` :
      `${change.direction === "increase" ? "+" : ""}${signedRawToDisplay(change.amountRaw, change.decimals)}`;
    const item = row(change.symbol ?? typeName(change.coinType), amount);
    item.append(row("Coin type", change.coinType));
    if (change.address !== receipt.sender) item.append(row(t.receipt.account, monoShort(change.address)));
    node.append(item);
  }
  node.append(row("Network fee", receipt.gas ? suiAmount(receipt.gas.totalMist) : "Unavailable"));
  if (receipt.sender) node.append(row(t.receipt.sender, monoShort(receipt.sender)));
  return node;
}

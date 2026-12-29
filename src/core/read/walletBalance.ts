import { AsyncLocalStorage } from "node:async_hooks";
import type { SuiClientTypes } from "@mysten/sui/client";
import { GrpcTypes, type GrpcWebOptions, type SuiGrpcClient } from "@mysten/sui/grpc";
import { normalizeStructTag } from "@mysten/sui/utils";
import { parseCanonicalRawU64 } from "../numeric/rawU64.js";

// A partial inventory scan can retain other rows on a damaged page. Bind only
// the missing row indices to this SDK call. All quantities come from Core.
const missingListTotals = new AsyncLocalStorage<Set<number>>();

export async function scanWalletBalancePage(core: Pick<SuiGrpcClient["core"], "listBalances">, options: SuiClientTypes.ListBalancesOptions) {
  const missing = new Set<number>();
  const page = await missingListTotals.run(missing, () => core.listBalances(options));
  return { ...page, missing };
}

// Check the same ListBalances reply before Core converts an absent total to "0".
// The transport retains its usual status, cancellation and trailer handling.
export const requireBalanceTotals: NonNullable<GrpcWebOptions["interceptors"]>[number] = {
  interceptUnary(next, method, input, options) {
    if (method.O !== GrpcTypes.ListBalancesResponse) return next(method, input, options);
    const missing = missingListTotals.getStore();
    const decoder = Object.create(method.O) as typeof method.O;
    decoder.fromBinary = (bytes, binaryOptions) => {
      const page = GrpcTypes.ListBalancesResponse.fromBinary(bytes, binaryOptions);
      page.balances.forEach((row, index) => {
        if (row.coinType && row.balance !== undefined) return;
        if (!missing) throw new Error("Wallet balance list contains a row without a coin type or total.");
        missing.add(index);
      });
      return page;
    };
    return next({ ...method, O: decoder }, input, options);
  }
};

// The SDK's Core API substitutes zero for missing protobuf amounts. Financial
// decisions need the presence of the particular amount they use.
export async function readFundingBalanceRaw(client: SuiGrpcClient, owner: string, coinType: string,
  field: "balance" | "addressBalance", signal?: AbortSignal) {
  const { balance } = await client.stateService.getBalance({ owner, coinType }, signal ? { abort: signal } : {}).response;
  const amount = balance?.[field];
  if (!balance?.coinType || normalizeStructTag(balance.coinType) !== normalizeStructTag(coinType) || amount === undefined) {
    throw new Error("Wallet balance unavailable.");
  }
  return parseCanonicalRawU64(amount.toString(), field);
}

export function addressFundingSource(client: SuiGrpcClient) {
  return {
    getCurrentSystemState: () => client.core.getCurrentSystemState(),
    async getBalance({ owner, coinType }: { owner: string; coinType: string }) {
      const amount = await readFundingBalanceRaw(client, owner, coinType, "addressBalance");
      return { balance: { coinType, addressBalance: amount.toString() } };
    }
  };
}

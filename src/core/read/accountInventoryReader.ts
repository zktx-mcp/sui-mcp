import { scanWalletBalancePage } from "./walletBalance.js";
import type { SuiClientTypes } from "@mysten/sui/client";
import { normalizeCoinType, type CoinUnit, type WalletBalanceWithUnit } from "./coinMetadata.js";
import { unavailableUnit, withResolvedUnit } from "./walletReadHelpers.js";
import {
  MAX_WALLET_BALANCE_SCAN_PAGES,
  ReadServiceCacheError,
  type IntentEvidenceBlockedReason,
  type SuiReadCoreClient,
  type AccountInventorySummary,
  type AccountNft,
  type AccountObjectGroup,
  type WalletBalanceInput
} from "./readServiceTypes.js";

// Account inventory object scan: pages of listOwnedObjects to walk (50 objects per
// page) and the max NFTs to surface. A coin-heavy account may truncate before all
// objects are seen; the snapshot flags that rather than paging unbounded.
const ACCOUNT_OBJECT_SCAN_PAGES = 6;
const ACCOUNT_DISPLAY_LIMIT = 60;

export class AccountInventoryReader {
  constructor(private readonly client: SuiReadCoreClient,
    private readonly fetchedAt: () => string,
    private readonly resolveUnit: (coinType: string) => Promise<CoinUnit>) {}

  async summarizeAccountInventory(input: WalletBalanceInput): Promise<AccountInventorySummary> {
    const [walletSummary, identity, owned] = await Promise.all([
      this.#accountBalances(input.account, input.cursor ?? undefined),
      this.#resolveAccountName(input.account),
      this.#scanOwnedObjects(input.account)
    ]);
    const conflicts = walletSummary.conflictingTypes.size;
    const balancesIncompleteReason = conflicts ? "wallet_balance_conflict" as const : walletSummary.enumerationReason;
    return {
      status: "ok",
      account: input.account,
      fetchedAt: this.fetchedAt(),
      ...identity,
      balancePages: walletSummary.pages, observedBalanceTypes: walletSummary.observedBalances.size + conflicts,
      conflictingBalanceTypes: conflicts,
      balances: walletSummary.balances,
      ...(balancesIncompleteReason ? { balancesIncompleteReason,
        balancesIncompleteReasons: walletSummary.blockedReasons } : {}),
      ...(owned.reason ? { objectScanReason: owned.reason } : {}),
      objectScanStatus: owned.status, displayObjectCount: owned.displayCount, renderableDisplayCount: owned.renderableCount,
      displayObjectsTruncated: owned.renderableCount > owned.nfts.length, nfts: owned.nfts,
      objectGroups: owned.objectGroups,
      scannedObjects: owned.scanned,
      objectsTruncated: owned.truncated
    };
  }

  async #resolveAccountName(account: string): Promise<{ name: string | null; nameStatus: "found" | "absent" | "unavailable" }> {
    const resolve = this.client.core.defaultNameServiceName;
    if (!resolve) return { name: null, nameStatus: "unavailable" };
    try {
      const { data } = await resolve.call(this.client.core, { address: account });
      return data.name ? { name: data.name, nameStatus: "found" } : { name: null, nameStatus: "absent" };
    } catch (error) {
      const code = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
      return { name: null, nameStatus: code === 5 || code === "NOT_FOUND" ? "absent" : "unavailable" };
    }
  }

  // Enumerate owned objects (capped) and split them: Coin objects belong to the
  // balance view, objects carrying a Display name/image are NFTs, and the rest are
  // grouped by Move type. listOwnedObjects returns all three intermixed, so a
  // coin-heavy account may truncate before reaching every NFT.
  async #scanOwnedObjects(
    account: string
  ): Promise<{ nfts: AccountNft[]; objectGroups: AccountObjectGroup[]; scanned: number; truncated: boolean; displayCount: number; renderableCount: number; status: "complete" | "partial" | "unavailable"; reason?: AccountInventorySummary["objectScanReason"] }> {
    const nfts: AccountNft[] = [];
    const groups = new Map<string, number>();
    const core = this.client.core;
    const listOwnedObjects = core.listOwnedObjects;
    if (!listOwnedObjects) {
      return { nfts, objectGroups: [], scanned: 0, truncated: true, status: "unavailable", reason: "source_unavailable", displayCount: 0, renderableCount: 0 };
    }
    let cursor: string | undefined;
    const seenObjects = new Set<string>(), seenCursors = new Set<string>();
    let displayCount = 0, renderableCount = 0;
    let scanned = 0;
    let reason: AccountInventorySummary["objectScanReason"];
    for (let page = 0; page < ACCOUNT_OBJECT_SCAN_PAGES; page += 1) {
      let response;
      try {
        response = await listOwnedObjects.call(core, { owner: account, include: { display: true }, ...(cursor ? { cursor } : {}) });
      } catch {
        reason = "source_unavailable";
        break;
      }
      for (const object of response.objects ?? []) {
        if (seenObjects.has(object.objectId)) continue;
        seenObjects.add(object.objectId);
        scanned++;
        const type = object.type ?? "";
        if (/^0x0*2::coin::Coin</.test(type)) continue;
        const output = object.display?.output;
        const name = typeof output?.name === "string" ? output.name : undefined;
        const imageUrl = typeof output?.image_url === "string" ? output.image_url : undefined;
        if (output != null) {
          displayCount++;
          if (name || imageUrl) {
            renderableCount++;
            if (nfts.length < ACCOUNT_DISPLAY_LIMIT) nfts.push({ objectId: object.objectId, type, name, imageUrl });
          }
        } else {
          groups.set(type, (groups.get(type) ?? 0) + 1);
        }
      }
      if (!response.hasNextPage) {
        break;
      }
      cursor = response.cursor ?? undefined;
      if (!cursor || seenCursors.has(cursor)) { reason = "cursor_did_not_advance"; break; }
      seenCursors.add(cursor);
      if (page === ACCOUNT_OBJECT_SCAN_PAGES - 1) {
        reason = "page_limit";
      }
    }
    const objectGroups = [...groups.entries()]
      .map(([type, count]) => ({ type, count }))
      .sort((left, right) => right.count - left.count || left.type.localeCompare(right.type));
    const truncated = reason !== undefined;
    return { nfts, objectGroups, scanned, truncated, displayCount, renderableCount, reason, status: truncated ? (scanned ? "partial" : "unavailable") : "complete" };
  }

  // Display metadata is a separate read from the balance scan. When that read
  // fails, the confirmed raw row stays, with its display unit marked
  // unavailable, and the realized scan is not reported as incomplete. A failed
  // local metadata cache keeps its existing error kind on the row; any other
  // failure of that read is a failed metadata lookup.
  async #accountBalances(account: string, startCursor: string | undefined) {
    const scan = await scanBalancePages(this.client, { owner: account, ...(startCursor ? { cursor: startCursor } : {}) });
    // Drop coins whose total balance is zero — an emptied coin object or
    // accumulator residue is not a holding worth listing on the account page.
    const held = [...scan.observedBalances.values()].filter(balance => BigInt(balance.balance) !== 0n);
    const balances = await Promise.all(held.map(async (balance): Promise<WalletBalanceWithUnit> =>
      withResolvedUnit(balance, await this.resolveUnit(balance.coinType)
        .catch((error: unknown): CoinUnit => unavailableUnit(error instanceof ReadServiceCacheError
          ? "metadata_cache_unavailable" : "metadata_lookup_failed")))));
    return { ...scan, balances };
  }
}

// Raw amounts only, judged once for every use: a row without a resolvable coin
// type or an unsigned integer amount cannot be placed, so it is left out and
// the enumeration is not complete. Display units are the caller's own read.
export async function scanBalancePages(client: { core: Pick<SuiReadCoreClient["core"], "listBalances"> }, options: SuiClientTypes.ListBalancesOptions) {
  const balances = new Map<string, SuiClientTypes.Balance>(), conflicting = new Set<string>(), requested = new Set<string>();
  let cursor = options.cursor, pages = 0, enumerationReason: Exclude<IntentEvidenceBlockedReason, "wallet_balance_conflict"> | undefined;
  // Every reason a step of this scan observed. The single `enumerationReason`
  // below keeps its existing value; this list only stops a later step from
  // erasing an earlier one. It does not rank the reasons.
  const observedReasons = new Set<IntentEvidenceBlockedReason>();
  const observe = <Reason extends IntentEvidenceBlockedReason>(reason: Reason) => { observedReasons.add(reason); return reason; };
  while (pages < MAX_WALLET_BALANCE_SCAN_PAGES) {
    let page;
    try { page = await scanWalletBalancePage(client.core, { ...options, ...(cursor ? { cursor } : {}) }); }
    catch {
      enumerationReason = observe("wallet_balance_source_unavailable");
      break;
    }
    pages++;
    for (const [index, balance] of page.balances.entries()) {
      const type = page.missing.has(index) ? undefined : readableBalanceType(balance);
      if (type === undefined) {
        enumerationReason = observe("wallet_balance_source_unavailable");
        continue;
      }
      if (conflicting.has(type)) continue;
      const prior = balances.get(type);
      if (prior && (prior.balance !== balance.balance || prior.coinBalance !== balance.coinBalance || prior.addressBalance !== balance.addressBalance)) {
        // Recorded when this step observes it, so the list keeps scan order.
        observe("wallet_balance_conflict");
        conflicting.add(type);
        balances.delete(type);
      } else if (!prior) balances.set(type, balance);
    }
    if (!page.hasNextPage) break;
    if (cursor) requested.add(cursor);
    if (!page.cursor || requested.has(page.cursor)) { enumerationReason = observe("wallet_balance_pagination_did_not_advance"); break; }
    cursor = page.cursor;
    if (pages === MAX_WALLET_BALANCE_SCAN_PAGES) enumerationReason = observe("wallet_balance_page_limit_exceeded");
  }
  // `enumerationReason` says why rows may be missing. A conflict is about the
  // named coin type alone, so it is reported separately from it.
  const enumeratedAll = !options.cursor && enumerationReason === undefined;
  return {
    pages, observedBalances: balances, conflictingTypes: conflicting, enumerationReason,
    blockedReasons: [...observedReasons],
    rawBalanceFor(coinType: string): string | undefined {
      const type = normalizeCoinType(coinType);
      if (conflicting.has(type)) return undefined;
      return balances.get(type)?.balance ?? (enumeratedAll ? "0" : undefined);
    }
  };
}

function readableBalanceType(balance: SuiClientTypes.Balance): string | undefined {
  if (!/^\d+$/.test(balance.balance)) return undefined;
  try {
    return normalizeCoinType(balance.coinType);
  } catch {
    return undefined;
  }
}

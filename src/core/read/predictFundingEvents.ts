import { accountEvents, getAccountConfig } from "@mysten/deepbook-v3/account";
import type { SuiClientTypes } from "@mysten/sui/client";
import { normalizeStructTag } from "@mysten/sui/utils";
import type { FundingEvent } from "../action/predictFunding.js";

// A Move event's defining type identifies its emitter, including after package upgrades.
export function readFundingEvents(events: readonly SuiClientTypes.Event[] | undefined, account: string): FundingEvent[] | undefined {
  if (!events) return;
  const prefix = getAccountConfig("mainnet").accountPackageId + "::account_events::";
  const result: FundingEvent[] = [];
  try {
    for (const event of events) {
      if (!event.eventType.startsWith(prefix)) continue;
      const kind = event.eventType.slice(prefix.length);
      if (kind !== "AccountCreated" && kind !== "Deposited" && kind !== "Withdrawn") continue;
      if (event.sender !== account) return;
      if (kind === "AccountCreated") {
        const value = accountEvents.AccountCreated.parse(event.bcs);
        if (accountEvents.AccountCreated.serialize(value).toBytes().length !== event.bcs.length) return;
        result.push({ kind, owner: value.owner, wrapperId: value.wrapper_id, accountId: value.account_id, selfOwned: value.self_owned });
      } else {
        const value = accountEvents[kind].parse(event.bcs);
        if (accountEvents[kind].serialize(value).toBytes().length !== event.bcs.length) return;
        result.push({ kind, coinType: normalizeStructTag(value.coin_type), amountRaw: String(value.amount), accountId: value.account_id });
      }
    }
  } catch { return; }
  return result;
}

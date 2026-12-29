import { getAccountConfig } from "@mysten/deepbook-v3/account";
import { MAINNET_CONFIG } from "@mysten/deepbook-v3/predict";
import { bcs } from "@mysten/sui/bcs";
import type { Argument, TransactionData } from "@mysten/sui/transactions";
import { fromBase64, normalizeStructTag, normalizeSuiAddress } from "@mysten/sui/utils";
import type { PredictFundingTerms } from "../../core/action/predictFunding.js";
import type { TransactionObjectOwnershipEvidence } from "../../core/action/transactionObjectOwnershipEvidence.js";
import { predictAccountIdentity } from "../../core/read/predictAccountIdentity.js";

const cfg = getAccountConfig("mainnet");
function mismatch(): never { throw new Error("Predict funding commands differ from the selected movement."); }

export function verifyPredictFunding(data: TransactionData, terms: PredictFundingTerms, ownership: TransactionObjectOwnershipEvidence) {
  const { account, movement, coinType, amountRaw } = terms;
  const identity = predictAccountIdentity(account);
  if (data.sender !== account || data.gasData.owner !== account || identity.wrapperId !== terms.wrapperId ||
      identity.accountId !== terms.accountId || coinType !== MAINNET_CONFIG.quoteCoinType) mismatch();
  const used = new Set<number>();
  const input = (arg: Argument | undefined) => {
    if (arg?.$kind !== "Input") return mismatch();
    used.add(arg.Input);
    return data.inputs[arg.Input] ?? mismatch();
  };
  const shared = (arg: Argument | undefined, id: string) => {
    if (input(arg).Object?.SharedObject?.objectId !== normalizeSuiAddress(id)) mismatch();
  };
  const pure = (arg: Argument | undefined, length: number) => {
    const value = input(arg).Pure;
    if (!value) return mismatch();
    const bytes = fromBase64(value.bytes);
    return bytes.length === length ? bytes : mismatch();
  };
  const amount = (arg: Argument | undefined) => { if (bcs.u64().parse(pure(arg, 8)) !== amountRaw) mismatch(); };
  const recipient = (arg: Argument | undefined) => { if (bcs.Address.parse(pure(arg, 32)) !== account) mismatch(); };
  const result = (arg: Argument | undefined, index: number) => {
    if (!(arg?.$kind === "Result" && arg.Result === index || arg?.$kind === "NestedResult" && arg.NestedResult[0] === index && arg.NestedResult[1] === 0)) mismatch();
  };
  let index = 0;
  const move = (pkg: string, module: string, fn: string, count: number, typed = false) => {
    const call = data.commands[index++]?.MoveCall;
    if (!call || call.package !== normalizeSuiAddress(pkg) || call.module !== module || call.function !== fn ||
        call.arguments.length !== count || call.typeArguments.length !== Number(typed) ||
        typed && normalizeStructTag(call.typeArguments[0]!) !== coinType) return mismatch();
    return call.arguments;
  };
  const latest = cfg.accountPackageIdLatest ?? cfg.accountPackageId;
  const create = movement === "create" || movement === "create_and_deposit";
  const deposit = movement === "deposit" || movement === "create_and_deposit";
  let funded = -1;
  if (deposit) {
    let redeemed = -1;
    if (data.commands[index]?.MoveCall?.function === "redeem_funds") {
      redeemed = index;
      const [source] = move("0x2", "coin", "redeem_funds", 1, true);
      const withdrawal = input(source).FundsWithdrawal;
      if (!withdrawal?.withdrawFrom.Sender || normalizeStructTag(withdrawal.typeArg.Balance) !== coinType ||
          BigInt(withdrawal.reservation.MaxAmountU64) > BigInt(amountRaw)) mismatch();
    }
    const coins = new Set<string>();
    const coin = (arg: Argument | undefined) => {
      if (arg?.$kind !== "Input") {
        if (redeemed < 0) mismatch();
        result(arg, redeemed); return "redeemed";
      }
      const id = input(arg).Object?.ImmOrOwnedObject?.objectId;
      if (!id || !ownership.objects.some(o => o.objectId === id && o.ownerAccount === account &&
          normalizeStructTag(o.objectType) === normalizeStructTag(`0x2::coin::Coin<${coinType}>`))) return mismatch();
      return id;
    };
    let base: string | undefined;
    while (data.commands[index]?.MergeCoins) {
      const merge = data.commands[index++]!.MergeCoins!;
      const destination = coin(merge.destination);
      if (base !== undefined && base !== destination) mismatch();
      base = destination;
      for (const arg of merge.sources) {
        const source = coin(arg);
        if (coins.has(source) || source === base) mismatch();
        coins.add(source);
      }
    }
    funded = index;
    const split = data.commands[index++]?.SplitCoins;
    if (!split || split.amounts.length !== 1) mismatch();
    const splitBase = coin(split.coin);
    if (base !== undefined && splitBase !== base || coins.has(splitBase) ||
        redeemed >= 0 && splitBase !== "redeemed" && !coins.has("redeemed")) mismatch();
    amount(split.amounts[0]);
    const cleanup = data.commands[index]?.MoveCall;
    if (cleanup?.function === "send_funds" || cleanup?.function === "destroy_zero") {
      const send = cleanup.function === "send_funds";
      const [source, to] = move("0x2", "coin", cleanup.function, send ? 2 : 1, true);
      if (coin(source) !== splitBase) mismatch();
      if (send) recipient(to);
    }
  }
  const wrapper = index;
  if (create) shared(move(latest, "account_registry", "new", 1)[0], cfg.accountRegistry);
  if (movement !== "create") {
    const auth = index;
    move(latest, "account", "generate_auth", 0);
    const custody = index;
    const [target, proof, value, root, clock] = move(latest, "account", deposit ? "deposit_funds" : "withdraw_funds", 5, true);
    if (create) result(target, wrapper); else shared(target, terms.wrapperId);
    result(proof, auth); shared(root, "0xacc"); shared(clock, "0x6");
    if (deposit) result(value, funded);
    else {
      amount(value);
      const [withdrawn, owner] = move("0x2", "coin", "send_funds", 2, true);
      result(withdrawn, custody); recipient(owner);
    }
  }
  if (create) result(move(latest, "account", "share", 1)[0], wrapper);
  if (index !== data.commands.length || used.size !== data.inputs.length) mismatch();
}

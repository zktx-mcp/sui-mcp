import { AccountContract, getAccountConfig } from "@mysten/deepbook-v3/account";
import { MAINNET_CONFIG, toOrdersConfig, queueTx, queueMoveCalls, orderQueueMoveCalls } from "@mysten/deepbook-v3/predict";
import { Transaction, type TransactionArgument, type TransactionData } from "@mysten/sui/transactions";
import { isDeepStrictEqual } from "node:util";
import { orderMinimum, type PredictOrderTerms } from "../../core/action/predictOrder.js";
import type { TransactionObjectOwnershipEvidence } from "../../core/action/transactionObjectOwnershipEvidence.js";
import { verifyOrderCoordinates } from "../../core/read/predictOrder.js";
import { predictUsdc } from "../../core/read/predictUnits.js";

const config = toOrdersConfig(MAINNET_CONFIG);
export function buildPredictOrder(t: PredictOrderTerms) {
  verifyOrderCoordinates(t);
  const tx = new Transaction(), p = t.preparation;
  tx.setSender(p.account);
  const requireAtLeast = (total: TransactionArgument, required: TransactionArgument) => {
    const headroom = tx.moveCall({ target: "0x1::u64::checked_sub", arguments: [total, required] });
    tx.moveCall({ target: "0x1::option::destroy_some", typeArguments: ["u64"], arguments: [headroom] });
  };
  tx.add(queueTx.assertOrderFeeAtMost(config, BigInt(t.feeRaw)));
  const balance = tx.add(new AccountContract(getAccountConfig("mainnet")).balance({ owner: p.account, coinType: predictUsdc }));
  requireAtLeast(balance, tx.pure.u64(BigInt(t.selection.budgetRaw) + BigInt(p.retainedRaw)));
  const recordId = tx.add(queueTx.enqueueExactCost(config, { expiryMarketId: t.selection.marketId, wrapperId: p.wrapperId,
    lowerTick: BigInt(t.lowerTick), higherTick: BigInt(t.higherTick), maxCostRaw: BigInt(t.maxCostRaw),
    minQuantityRaw: BigInt(t.minQuantityRaw), ...MAINNET_CONFIG.underlyings.BTC! }));
  const option = tx.add(queueMoveCalls.order({ config, arguments: { queue: t.queueId, recordId } }));
  const view = tx.moveCall({ target: "0x1::option::destroy_some",
    typeArguments: [config.predictOrdersPackageId + "::order_queue::OrderView"], arguments: [option] });
  const timing = tx.add(orderQueueMoveCalls.timing({ config, arguments: { view } }));
  const tau = tx.add(orderQueueMoveCalls.tauMs({ config, arguments: { timing } }));
  requireAtLeast(tx.pure.u64(BigInt(t.cutoffMs) - 1n),tau);
  return tx;
}

export function verifyPredictOrder(data: TransactionData, terms: PredictOrderTerms, ownership: TransactionObjectOwnershipEvidence) {
  const expected = buildPredictOrder(terms).getData();
  const mutable = new Set([terms.queueId,terms.selection.marketId,terms.preparation.wrapperId]);
  const index = orderMinimum(terms,ownership.transactionDigest).enforcement.commandIndex;
  if (data.sender !== expected.sender || data.gasData.owner !== expected.sender ||
      data.commands[index]?.MoveCall?.function !== "enqueue_exact_cost" || data.commands.length !== expected.commands.length ||
      data.inputs.length !== expected.inputs.length) throw Error("Order material mismatch.");
  // Input type hints are absent from transaction BCS. Compare the full Move graph
  // including package, type arguments and all result edges in BCS form.
  for (const [i,command] of expected.commands.entries()) {
    const a = command.MoveCall!, b = data.commands[i]?.MoveCall;
    const args = (call: typeof a) => call.arguments.map(arg => arg.$kind === "Input" ? { Input: arg.Input } : arg);
    if (!b || a.package !== b.package || a.module !== b.module || a.function !== b.function ||
        !isDeepStrictEqual(a.typeArguments,b.typeArguments) || !isDeepStrictEqual(args(a),args(b))) throw Error("Order call mismatch.");
  }
  for (const [i,input] of expected.inputs.entries()) {
    const actual = data.inputs[i]!;
    if (input.Pure) {
      if (actual.Pure?.bytes !== input.Pure.bytes) throw Error("Order value mismatch.");
      continue;
    }
    const id = input.UnresolvedObject?.objectId ?? input.Object?.SharedObject?.objectId;
    const shared = actual.Object?.SharedObject;
    const fact = ownership.objects.find(o => o.objectId === id);
    if (!id || !shared || shared.objectId !== id || shared.mutable !== mutable.has(id) ||
        fact?.ownership !== "shared_object" || fact.reference.kind !== "shared" ||
        fact.reference.initialSharedVersion !== String(shared.initialSharedVersion) || fact.reference.mutable !== shared.mutable)
      throw Error("Order object mismatch.");
  }
}

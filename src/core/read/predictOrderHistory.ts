import { isDeepStrictEqual } from "node:util";
import { getAccountConfig, accountEvents } from "@mysten/deepbook-v3/account";
import { MAINNET_CONFIG, queueEvents, queue } from "@mysten/deepbook-v3/predict";
import type { GrpcTypes, SuiGrpcClient } from "@mysten/sui/grpc";
import { normalizeStructTag } from "@mysten/sui/utils";
import { unavailableOrderCheck, type OrderEvidence, type OrderResult, type QueueFact } from "../action/predictOrderHistory.js";
import type { PredictOrderTerms } from "../action/predictOrder.js";
import { reconcileOrder } from "../session/predictOrderAccounting.js";
import { grpcHistoryTransactions } from "./deepbookChainHistory.js";
import { decodePredictMarket, predictClock } from "./deepbookPredict.js";
import { ordered } from "./predictObservation.js";
import { accountBalance, predictUsdc } from "./predictFunds.js";

const queuePrefix = MAINNET_CONFIG.packages.predictOrdersV1 + "::queue_events::";
const withdrawal = getAccountConfig("mainnet").accountPackageId + "::account_events::Withdrawn";
const fields = ["transaction.sender","effects.status.success","effects.transaction_digest","effects.events_digest",
  "events.events.sender","events.events.contents"];
type Enqueue = NonNullable<OrderEvidence["enqueue"]>;

function successful(tx: GrpcTypes.ExecutedTransaction) {
  if (!tx.digest || tx.effects?.transactionDigest !== tx.digest || tx.checkpoint === undefined ||
      tx.effects.status?.success === undefined || !tx.transaction?.sender ||
      (!!tx.effects.eventsDigest !== !!tx.events?.events.length)) throw Error("Incomplete transaction.");
  return tx.effects.status.success;
}

function parse<T>(layout: { parse(bytes: Uint8Array): T; serialize(value: NoInfer<T>): { toBytes(): Uint8Array } }, event: GrpcTypes.Event) {
  const bytes = event.contents?.value;
  if (!bytes) throw Error("Missing event contents.");
  const decoded = layout.parse(bytes);
  if (layout.serialize(decoded).toBytes().length !== bytes.length) throw Error("Invalid event payload.");
  return decoded;
}

function eventPosition(tx: GrpcTypes.ExecutedTransaction, eventIndex: number,
  v: { account_id: string; expiry_market_id: string; record_id: bigint; onchain_timestamp_ms: bigint }) {
  return { digest: tx.digest!, checkpoint: String(tx.checkpoint), eventIndex,
    marketId: v.expiry_market_id, accountId: v.account_id, recordId: String(v.record_id), timestampMs: String(v.onchain_timestamp_ms) };
}

export function readOrderEnqueue(tx: GrpcTypes.ExecutedTransaction, digest: string, terms: PredictOrderTerms): Enqueue {
  const p = terms.preparation;
  if (!successful(tx) || tx.digest !== digest || tx.transaction?.sender !== p.account) throw Error("Order transaction mismatch.");
  let debit: { withdrawalIndex: number; withdrawnRaw: string } | undefined;
  let enqueue: Enqueue | undefined;
  for (const [index,event] of (tx.events?.events ?? []).entries()) {
    if (!event.eventType || event.sender !== p.account) throw Error("Missing event identity.");
    if (event.eventType === withdrawal) {
      const value = parse(accountEvents.Withdrawn,event);
      if (debit || value.account_id !== p.accountId || normalizeStructTag(value.coin_type) !== predictUsdc)
        throw Error("Order withdrawal mismatch.");
      debit = { withdrawalIndex: index, withdrawnRaw: String(value.amount) };
    }
    if (event.eventType !== queuePrefix + "OrderEnqueued") continue;
    const v = parse(queueEvents.OrderEnqueued,event), r = v.request;
    if (!debit || enqueue || v.kind !== queue.ORDER_KIND.EXACT_COST || v.builder_code_id != null || v.source_record_id != null)
      throw Error("Unexpected order placement.");
    enqueue = { ...eventPosition(tx,index,v), ...debit, kind: "OrderEnqueued", sender: p.account,
      budgetRaw: String(v.budget), feeRaw: String(v.order_fee), maxCostRaw: String(r.max_cost), minQuantityRaw: String(r.min_quantity),
      lowerTick: String(r.lower_tick), higherTick: String(r.higher_tick), placedAtMs: String(v.timing.placed_at_ms),
      tauMs: String(v.timing.tau_ms), cutoffMs: String(v.timing.cutoff_ms) };
  }
  if (!enqueue) throw Error("Enqueue event unavailable.");
  reconcileOrder(terms,{ enqueue,events: [] },digest,false,true,"success");
  return enqueue;
}

function queueFact(tx: GrpcTypes.ExecutedTransaction, index: number, event: GrpcTypes.Event, e: Enqueue): QueueFact | undefined {
  if (tx.transactionIndex === undefined) throw Error("Queue position missing.");
  const transactionIndex = String(tx.transactionIndex);
  if (!event.eventType) throw Error("Incomplete queue event.");
  if (!event.eventType.startsWith(queuePrefix)) return;
  if (event.sender !== tx.transaction?.sender) throw Error("Event sender mismatch.");
  const kind = event.eventType.slice(queuePrefix.length);
  const bound = (v: { expiry_market_id: string; record_id: bigint; account_id: string }) =>
    v.expiry_market_id === e.marketId && String(v.record_id) === e.recordId && v.account_id === e.accountId;
  switch (kind) {
    case "OrderEnqueued": {
      const v = parse(queueEvents[kind],event);
      if (v.expiry_market_id === e.marketId && v.account_id === e.accountId && String(v.source_record_id) === e.recordId)
        return { ...eventPosition(tx,index,v), transactionIndex, kind: "position_moved", sourceRecordId: e.recordId, orderId: String(v.position.order_id) };
      return;
    }
    case "QueuedOrderFilled": {
      const v = parse(queueEvents[kind],event);
      if (!bound(v) || v.kind !== queue.ORDER_KIND.EXACT_COST) return;
      return { ...eventPosition(tx,index,v), transactionIndex, kind, orderId: String(v.position.order_id), quantityRaw: String(v.quantity),
        amountRaw: String(v.amount), feeRaw: String(v.order_fee), tauMs: String(v.tau_ms), tradingFeeRaw: String(v.trading_fee),
        builderFeeRaw: String(v.builder_fee), referralFeeRaw: String(v.referral_fee), subsidyRaw: String(v.subsidy_used), impactRaw: String(v.inventory_impact) };
    }
    case "QueuedOrderRefunded": {
      const v = parse(queueEvents[kind],event);
      if (!bound(v) || v.kind !== queue.ORDER_KIND.EXACT_COST) return;
      return { ...eventPosition(tx,index,v), transactionIndex, kind, reason: v.reason, escrowReturnedRaw: String(v.escrow_returned), feeReturnedRaw: String(v.order_fee_returned) };
    }
    case "RecordFundsParked":
    case "RecordFundsClaimed": {
      const v = parse(queueEvents[kind],event);
      if (bound(v)) return { ...eventPosition(tx,index,v), transactionIndex, kind, receiveAddress: v.receive_address, amountRaw: String(v.amount) };
      return;
    }
    case "OpenRecordSettled":
    case "OpenRecordPayoutSkipped": {
      const v = parse(queueEvents[kind],event);
      if (bound(v)) return { ...eventPosition(tx,index,v), transactionIndex, kind, orderId: String(v.order_id), payoutRaw: String(v.payout) };
    }
  }
}

async function queueInterval(client: SuiGrpcClient, signal: AbortSignal, terms: PredictOrderTerms, e: Enqueue, from: number, until: number) {
  const rows: QueueFact[] = [];
  let placementIndex = e.transactionIndex;
  const stream = grpcHistoryTransactions(client,from,until,signal,
    [{ negated: false, predicate: { oneofKind: "affectedObject", affectedObject: { objectId: terms.queueId } } }],fields);
  // Descending order makes the exact placement the boundary, even within one checkpoint.
  for await (const tx of stream) {
    if (tx.digest === e.digest) {
      if (placementIndex !== undefined || tx.transactionIndex === undefined ||
          !isDeepStrictEqual(readOrderEnqueue(tx,e.digest,terms),e)) throw Error("Placement position mismatch.");
      placementIndex = String(tx.transactionIndex);
      continue;
    }
    if (tx.checkpoint === BigInt(e.checkpoint) && placementIndex !== undefined) continue;
    if (!successful(tx)) continue;
    const events = tx.events?.events ?? [];
    for (let i = events.length - 1; i >= 0; i--) {
      const fact = queueFact(tx,i,events[i]!,e);
      if (fact) rows.push(fact);
    }
  }
  if (placementIndex === undefined) throw Error("Placement absent from queue coverage.");
  return { enqueue: { ...e, transactionIndex: placementIndex }, rows: rows.reverse() };
}

// The per-call check reports failures separately from durable observations.
// Commit each independent result only after checking it against the retained evidence.
export async function observePredictOrder(client: SuiGrpcClient, order: OrderResult, digest: string, signal: AbortSignal) {
  const t = order.terms, s = t.selection;
  const check = unavailableOrderCheck();
  let evidence = order.evidence;
  const merge = (changes: Partial<OrderEvidence>) => {
    signal.throwIfAborted();
    evidence = reconcileOrder(t,{ ...evidence, ...changes },digest,false,true,"success").evidence;
  };
  const tip = await predictClock(client,signal);
  if (!ordered(t,tip) || evidence.observedTip && tip.checkpoint < BigInt(evidence.observedTip)) throw Error("Stale ledger.");
  merge({ observedTip: String(tip.checkpoint) });
  check.tip = "observed";
  if (evidence.enqueue) check.placement = "stored";
  else {
    try {
      const { transaction } = await client.ledgerService.getTransaction({ digest,
        readMask: { paths: ["digest","checkpoint","events.events.event_type",...fields] } },{ abort: signal }).response;
      if (!transaction) throw Error("Placement unavailable.");
      merge({ enqueue: readOrderEnqueue(transaction,digest,t) });
      check.placement = "observed";
    } catch { check.placement = "unavailable"; }
  }
  if (evidence.enqueue) {
    if (["settled","refunded","position_moved"].includes(order.status) && order.parkedRaw === "0") check.queue = "terminal";
    else {
      try {
        const from = Number(evidence.throughCheckpoint === undefined ? evidence.enqueue.checkpoint : BigInt(evidence.throughCheckpoint) + 1n);
        const until = Math.min(Number(tip.checkpoint) + 1,from + 512);
        if (!Number.isSafeInteger(from) || !Number.isSafeInteger(until) || until < from) throw Error("Invalid interval.");
        if (from < until) {
          const { enqueue, rows } = await queueInterval(client,signal,t,evidence.enqueue,from,until);
          merge({ enqueue, events: [...evidence.events,...rows], throughCheckpoint: String(until - 1) });
        }
        check.queue = evidence.throughCheckpoint === String(tip.checkpoint) ? "through_tip" : "more_available";
      } catch { check.queue = "incomplete"; }
    }
  }
  if (evidence.settlement) check.market = "stored";
  else if (tip.time < BigInt(Date.parse(s.expiresAt))) check.market = "pending";
  else {
    try {
      signal.throwIfAborted();
      const { object } = await client.core.getObject({ objectId: s.marketId, include: { content: true }, signal });
      const m = decodePredictMarket(object,s.marketId,BigInt(Date.parse(s.expiresAt)));
      if (typeof m !== "object" || String(m.reference) !== s.referenceRaw || String(m.tickSize) !== t.tickSize)
        throw Error("Market identity unavailable.");
      if (m.settlement === null) check.market = "pending";
      else {
        const stamp = await predictClock(client,signal);
        if (!ordered(tip,stamp)) throw Error("Stale settlement.");
        merge({ settlement: { marketId: m.id, referenceRaw: s.referenceRaw, tickSize: t.tickSize, expiresAt: s.expiresAt,
          priceRaw: String(m.settlement), checkpoint: String(stamp.checkpoint) } });
        check.market = "observed";
      }
    } catch { check.market = "unavailable"; }
  }
  try {
    signal.throwIfAborted();
    const balance = await accountBalance(client,t.preparation.account,signal);
    const end = await predictClock(client,signal);
    if (!balance || !ordered(tip,end) || evidence.balanceAfter && !ordered(evidence.balanceAfter,end))
      throw Error("Balance unavailable.");
    merge({ balanceAfter: { wrapperId: t.preparation.wrapperId, availableRaw: balance.raw, ledgerMs: String(end.time), checkpoint: String(end.checkpoint) } });
    check.balance = "observed";
  } catch { check.balance = "unavailable"; }
  return { evidence, check };
}

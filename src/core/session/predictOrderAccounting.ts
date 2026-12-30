import { cost } from "@mysten/deepbook-v3/predict";
import type { PredictOrderTerms } from "../action/predictOrder.js";
import { orderEvidenceSchema, type OrderResult } from "../action/predictOrderHistory.js";
import { predictDeployment } from "../read/predictDeployment.js";
import { predictOutcome } from "../read/deepbookPredict.js";
import { ordered } from "../read/predictObservation.js";

function check(valid: boolean): asserts valid {
  if (!valid) throw Error("Inconsistent Predict order evidence.");
}

export function reconcileOrder(t: PredictOrderTerms, raw: unknown, digest: string, awaiting: boolean, submitted: boolean,
  execution: "success" | "failure" | undefined): OrderResult {
  const evidence = orderEvidenceSchema.parse(raw);
  const { enqueue: e, settlement, balanceAfter, events, throughCheckpoint } = evidence;
  const p = t.preparation, s = t.selection;
  check(!evidence.walletRespondedAt || !!evidence.signingRequestedAt);
  if (!submitted || execution !== "success") check(!e && !settlement && !balanceAfter && !evidence.observedTip);
  if (evidence.observedTip) check(BigInt(evidence.observedTip) >= BigInt(t.checkpoint));
  if (throughCheckpoint) check(!!evidence.observedTip && BigInt(throughCheckpoint) <= BigInt(evidence.observedTip));
  if (settlement) check(settlement.marketId === s.marketId && settlement.referenceRaw === s.referenceRaw &&
    settlement.expiresAt === s.expiresAt && settlement.tickSize === t.tickSize && BigInt(settlement.checkpoint) >= BigInt(t.checkpoint));
  if (balanceAfter) check(balanceAfter.wrapperId === p.wrapperId && ordered(t,balanceAfter));
  const outcome = settlement ? predictOutcome(BigInt(settlement.priceRaw),BigInt(s.referenceRaw)) : null;
  const result: OrderResult = { terms: t, evidence, outcome, won: null,
    status: !submitted ? awaiting ? "approval_pending" : "not_submitted" : !execution ? "execution_unknown" :
      execution === "failure" ? "execution_failed" : "enqueue_unconfirmed",
    escrowDebitRaw: null, fillCostRaw: null, retainedFeeRaw: null, changeRaw: null, refundRaw: null, payoutRaw: null,
    parkedRaw: null, confirmedNetRaw: "0", outstandingRiskRaw: awaiting || submitted && execution !== "failure" ? s.budgetRaw : "0" };
  if (!e) {
    check(!events.length && !throughCheckpoint);
    return result;
  }
  const debit = BigInt(e.withdrawnRaw), fee = BigInt(e.feeRaw), budget = BigInt(e.budgetRaw);
  check(e.digest === digest && e.sender === p.account && e.accountId === p.accountId && e.marketId === s.marketId &&
    e.withdrawalIndex < e.eventIndex && e.budgetRaw === t.maxCostRaw && e.maxCostRaw === t.maxCostRaw &&
    e.minQuantityRaw === t.minQuantityRaw && e.lowerTick === t.lowerTick && e.higherTick === t.higherTick &&
    debit === budget + fee && fee <= BigInt(t.feeRaw) && BigInt(e.checkpoint) >= BigInt(t.checkpoint) &&
    BigInt(e.placedAtMs) >= BigInt(t.ledgerMs) && e.placedAtMs === e.timestampMs && BigInt(e.placedAtMs) <= BigInt(e.tauMs) &&
    BigInt(e.tauMs) < BigInt(e.cutoffMs) && BigInt(e.tauMs) < BigInt(t.cutoffMs) &&
    (throughCheckpoint === undefined || BigInt(throughCheckpoint) >= BigInt(e.checkpoint)));
  result.status = "queued";
  result.escrowDebitRaw = e.withdrawnRaw;
  result.outstandingRiskRaw = e.withdrawnRaw;
  check((e.transactionIndex !== undefined) === (throughCheckpoint !== undefined));
  if (e.transactionIndex === undefined) {
    check(events.length === 0);
    return result;
  }
  let change = 0n, refund = 0n, parked = 0n, payout = 0n, position: string | undefined;
  let previous: Pick<(typeof events)[number],"checkpoint"|"transactionIndex"|"eventIndex"|"digest"> = { ...e, transactionIndex: e.transactionIndex };
  let lastTime = BigInt(e.placedAtMs);
  const seen = new Set([digest]);
  const parkedByTx = new Map<string,bigint>();
  const returnByTx = new Map<string,bigint>();
  for (const event of events) {
    const sameTx = previous.digest === event.digest;
    const cp = BigInt(event.checkpoint), prior = BigInt(previous.checkpoint);
    check(event.accountId === p.accountId && event.marketId === s.marketId && event.digest !== digest &&
      throughCheckpoint !== undefined && cp <= BigInt(throughCheckpoint) &&
      (sameTx ? cp === prior && event.transactionIndex === previous.transactionIndex && event.eventIndex > previous.eventIndex :
        !seen.has(event.digest) && (cp > prior || cp === prior && BigInt(event.transactionIndex) > BigInt(previous.transactionIndex))));
    check(BigInt(event.timestampMs) >= lastTime);
    lastTime = BigInt(event.timestampMs);
    seen.add(event.digest);
    previous = event;
    if (event.kind === "position_moved") {
      check(event.sourceRecordId === e.recordId && position === event.orderId && result.payoutRaw === null);
      result.status = "position_moved";
      continue;
    }
    check(event.recordId === e.recordId);
    switch (event.kind) {
      case "QueuedOrderFilled": {
        const range = cost.decodeOrderRange(BigInt(event.orderId), BigInt(predictDeployment.positionLotSize));
        check(range.quantity === BigInt(event.quantityRaw) && range.lowerTick === BigInt(t.lowerTick) && range.higherTick === BigInt(t.higherTick));
        check(result.status === "queued" && event.feeRaw === e.feeRaw && event.tauMs === e.tauMs &&
          BigInt(event.quantityRaw) >= BigInt(t.minQuantityRaw) && BigInt(event.quantityRaw) % BigInt(predictDeployment.positionLotSize) === 0n &&
          BigInt(event.amountRaw) <= budget && event.builderFeeRaw === "0");
        position = event.orderId;
        result.status = "filled";
        result.fillCostRaw = event.amountRaw;
        result.retainedFeeRaw = e.feeRaw;
        change = budget - BigInt(event.amountRaw);
        result.changeRaw = String(change);
        returnByTx.set(event.digest,change);
        break;
      }
      case "QueuedOrderRefunded":
        check(result.status === "queued" && event.escrowReturnedRaw === e.budgetRaw &&
          BigInt(event.feeReturnedRaw) === ([1,2].includes(event.reason) ? 0n : fee));
        refund = budget + BigInt(event.feeReturnedRaw);
        result.status = "refunded";
        result.refundRaw = String(refund);
        result.retainedFeeRaw = String(debit - refund);
        returnByTx.set(event.digest,refund);
        break;
      case "RecordFundsParked":
        check(event.receiveAddress === p.wrapperId && BigInt(event.amountRaw) > 0n && !parkedByTx.has(event.digest));
        parkedByTx.set(event.digest,BigInt(event.amountRaw));
        parked += BigInt(event.amountRaw);
        break;
      case "RecordFundsClaimed":
        check(event.receiveAddress === p.wrapperId && parked > 0n && BigInt(event.amountRaw) === parked);
        parked = 0n;
        break;
      case "OpenRecordPayoutSkipped":
      case "OpenRecordSettled":
        check(position === event.orderId && (result.status === "filled" || result.status === "payment_skipped"));
        check(lastTime >= BigInt(Date.parse(s.expiresAt)));
        const quantity = cost.decodeOrderRange(BigInt(position),BigInt(predictDeployment.positionLotSize)).quantity;
        const paid = BigInt(event.payoutRaw);
        check(settlement ? paid === cost.settledPayout(BigInt(position), BigInt(settlement.priceRaw), BigInt(t.tickSize),
          BigInt(predictDeployment.positionLotSize)) : paid === 0n || paid === quantity);
        if (event.kind === "OpenRecordPayoutSkipped") result.status = "payment_skipped";
        else {
          result.status = "settled";
          result.payoutRaw = event.payoutRaw;
          payout = BigInt(event.payoutRaw);
        }
        break;
    }
  }
  for (const [tx, amount] of parkedByTx) check(amount === returnByTx.get(tx));
  if (position && result.status !== "position_moved" && outcome !== null) result.won = outcome === s.side;
  result.parkedRaw = String(parked);
  if (result.status === "settled" || result.status === "refunded") {
    result.confirmedNetRaw = String(change + refund + payout - debit);
    result.outstandingRiskRaw = String(parked);
  } else result.outstandingRiskRaw = String(debit - change + parked);
  return result;
}

// Until cost is known, count the actual debit or the outstanding reservation.
// A released reservation contributes zero. Winnings never offset round spend.
export function roundSpend(order:OrderResult) {
  return BigInt(orderAmounts(order).totalCostRaw ?? order.escrowDebitRaw ?? order.outstandingRiskRaw);
}

// Gross returned funds include change and refunds. Only amounts no longer
// parked count as received. Missing fill or refund evidence leaves both unknown.
export function orderAmounts(order:OrderResult) {
  const { escrowDebitRaw, changeRaw, refundRaw, parkedRaw, payoutRaw } = order;
  if (escrowDebitRaw === null || changeRaw === null && refundRaw === null) return { totalCostRaw:null,receivedRaw:null };
  const returned = BigInt(changeRaw ?? refundRaw!);
  return { totalCostRaw:String(BigInt(escrowDebitRaw)-returned),
    receivedRaw:String(returned + BigInt(payoutRaw ?? "0") - BigInt(parkedRaw ?? "0")) };
}

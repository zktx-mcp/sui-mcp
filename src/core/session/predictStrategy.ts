import { z } from "zod";
import { isDeepStrictEqual } from "node:util";
import type { SqliteDatabase } from "../activity/sqliteActivityStoreTypes.js";
import { orderSelectionSchema, type OrderSelection } from "../action/predictOrder.js";
import { expirySchema, predictObservationSchema, type PredictObservation } from "../read/predictObservation.js";
import { predictMinuteExpiry, projectPredictSpot } from "../read/deepbookPredict.js";
import { orderWindowDeadline } from "../read/predictOrder.js";
import { intervals, marketAt, matchesObservation } from "./predictMarkets.js";
import { SqlitePredictPreparations } from "./sqlitePredictPreparations.js";
import { SessionStoreError } from "./sessionErrors.js";
import { DEFAULT_SESSION_TTL_MS } from "./localSession.js";

const reason = z.string().min(1).max(500).refine(s => !!s.trim());
export const strategyTarget = orderSelectionSchema.pick({preparationId:true,revision:true});
export const strategySkip = z.strictObject({expiresAt:expirySchema,marketId:orderSelectionSchema.shape.marketId,reason});
export const strategyReason = reason;
const observation = predictObservationSchema.shape.observation.unwrap();
export const decisionSchema = strategyTarget.extend({
  expiresAt:expirySchema, observation, marketId:orderSelectionSchema.shape.marketId.nullable(),
  referenceRaw:orderSelectionSchema.shape.referenceRaw.nullable(), spot:predictObservationSchema.shape.spot,
  entry:predictObservationSchema.shape.entry.shape.status, deadline:z.iso.datetime().nullable(),
  choice:z.discriminatedUnion("kind",[
    z.strictObject({kind:z.literal("skip"),reason}),
    z.strictObject({kind:z.literal("review"),reason,reviewSessionId:z.string().min(1)}),
    z.strictObject({kind:z.enum(["observed","unavailable","closed"])})
  ]),
  ended:z.enum(["cancelled","expired","game_changed","interrupted"]).nullable()
}).refine(d => {
  const end = Date.parse(d.expiresAt), start = Date.parse(d.observation.startedAt);
  if (d.spot) {
    const { priceUsd, sourceTime, freshnessLimitMs } = d.spot;
    try {
      const expected = projectPredictSpot({ time: BigInt(Date.parse(sourceTime)), raw: BigInt(priceUsd.raw), decimals: priceUsd.decimals },
        BigInt(Date.parse(d.observation.observedAt)), freshnessLimitMs === null ? null : BigInt(freshnessLimitMs),
        d.referenceRaw === null ? null : { opens: BigInt(end - 60000), reference: BigInt(d.referenceRaw) });
      if (!isDeepStrictEqual(d.spot, expected)) return false;
    } catch { return false; }
  }
  return start >= end-60000 && start<end &&
    (Date.parse(d.observation.observedAt)<end || d.choice.kind==="closed") &&
    !(d.choice.kind==="skip" && d.ended || d.ended==="cancelled" && d.choice.kind!=="review") &&
    (d.deadline !== null ? d.entry==="within_window" && !!d.marketId && !!d.referenceRaw &&
      d.choice.kind!=="unavailable" && d.choice.kind!=="closed" :
      (d.choice.kind==="unavailable" || d.choice.kind==="closed") && !d.ended);
});
export type Decision = z.infer<typeof decisionSchema>;
export const decisionReportSchema = decisionSchema.safeExtend({
  selection:orderSelectionSchema.nullable(), attemptId:z.string().nullable()
});
type Target = z.infer<typeof strategyTarget>;
type Context = Target & { account:string; binding:{walletRunId:string;connectionId:string;key:string}|undefined };
function conflict(message:string):never {
  throw new SessionStoreError("input_invalid",message,{reason:"strategy_unavailable",message});
}
export function matchesDecision(d:Decision,s:OrderSelection,tolerance:number|null) {
  return (tolerance === null || s.slippageBps === tolerance) && d.preparationId===s.preparationId && d.revision===s.revision && d.marketId===s.marketId &&
    d.expiresAt===s.expiresAt && d.referenceRaw===s.referenceRaw;
}

// The decision link determines the plan's origin. These public fields must
// agree with that link, but neither a title nor a short lifetime creates it.
export function orderPlanHeader(side:OrderSelection["side"], createdAt:Date, proposalDeadline?:string) {
  return {
    title:(proposalDeadline ? "Strategy proposal · " : "") + "Queue BTC " + side + " · 1 minute",
    expiresAt:proposalDeadline ?? new Date(createdAt.getTime()+DEFAULT_SESSION_TTL_MS).toISOString()
  };
}

export function insertDecision(db:SqliteDatabase,d:Decision) {
  db.prepare("INSERT INTO predict_decisions VALUES (?,?,?,?,?)").run(d.preparationId,d.expiresAt,d.revision,
    JSON.stringify(d),d.choice.kind==="review" ? d.choice.reviewSessionId : null);
}

// A renewal may shorten eligibility. Never replace a shorter verified window
// with the lifetime of a later quote.
export function priorApprovalDeadline(db:SqliteDatabase,reviewSessionId:string) {
  return db.prepare(`SELECT MIN(json_extract(state_json,'$.humanReadableReview.order.approvalDeadline'))
    FROM review_state_snapshots JOIN predict_decisions ON reviewId=review_session_id
    WHERE review_session_id=?`).pluck().get(reviewSessionId) as string|null;
}

export class PredictStrategy {
  private readonly games:SqlitePredictPreparations;
  constructor(private readonly db:SqliteDatabase) { this.games = new SqlitePredictPreparations(db); }

  active(ctx:Context) {
    const game = this.games.current(ctx);
    if (!game?.rules?.strategy || !ctx.binding || !this.db.prepare(
      "SELECT 1 FROM live_predict_bindings WHERE preparationId=? AND revision=? AND binding=? AND walletRunId=? AND connectionId=?")
      .get(ctx.preparationId,ctx.revision,ctx.binding.key,ctx.binding.walletRunId,ctx.binding.connectionId))
      conflict("No current strategy for this conversation, connection and game revision. Stop recurring decisions.");
    return game;
  }

  private get(id:string,expiry:string) {
    const raw = this.db.prepare("SELECT data FROM predict_decisions WHERE preparationId=? AND expiresAt=?").pluck().get(id,expiry);
    return raw ? decisionSchema.parse(JSON.parse(String(raw))) : undefined;
  }

  observe(ctx:Context,snapshot:PredictObservation,start:number,now:Date) {
    return this.db.transaction(() => {
      this.active(ctx);
      const {observation,current,entry,spot} = snapshot;
      if (!observation) return null;
      const expiresAt = new Date(Number(predictMinuteExpiry(BigInt(Date.parse(observation.startedAt))))).toISOString();
      if (current && current.expiresAt!==expiresAt) conflict("Observation crossed the selected market.");
      const existing = this.report(ctx.preparationId,expiresAt,now);
      if (existing) return existing;
      const limit = entry.status==="within_window" && entry.pricingCutoff && entry.pricingDelayMs && current?.referencePriceUsd ?
        orderWindowDeadline(start,BigInt(Date.parse(entry.pricingCutoff)),BigInt(entry.pricingDelayMs),BigInt(Date.parse(observation.observedAt))) : null;
      const closed = entry.status==="closed" || limit!==null && limit<=now.getTime();
      const d = decisionSchema.parse({preparationId:ctx.preparationId,revision:ctx.revision,expiresAt,observation,spot,
        marketId:current?.marketId ?? null,referenceRaw:current?.referencePriceUsd?.raw ?? null,entry:entry.status,
        deadline:limit!==null && !closed ? new Date(limit).toISOString() : null,ended:null,
        choice:{kind:closed ? "closed" : limit===null ? "unavailable" : "observed"}});
      const origin = intervals(this.db,d.preparationId).at(-1)!.origin;
      const market = marketAt(this.db,origin,d.expiresAt);
      if (market && !matchesObservation(market,d)) conflict("Stored market facts conflict with this observation.");
      insertDecision(this.db,d);
      return {...d,selection:null,attemptId:null};
    }).immediate();
  }

  // A terminal connection loss ends unanswered decisions even if the card
  // is never opened again. Owner recovery invalidates every live binding.
  interruptBindings(now: Date, connectionId?: string) {
    if (!this.db.inTransaction) throw Error("Binding revocation requires the owning transaction.");
    const bindings = this.db.prepare(`DELETE FROM live_predict_bindings WHERE ? IS NULL OR connectionId=?
      RETURNING preparationId,revision`).all(connectionId ?? null,connectionId ?? null) as {preparationId:string|null;revision:number}[];
    for (const b of bindings) if (b.preparationId)
      this.endPending(now,{game:b.preparationId,revision:b.revision},"interrupted");
  }

  // Preserve the first end of an unanswered proposal, even if the user later
  // cancels an obsolete card or the approval deadline subsequently passes.
  endPending(now:Date,target:{game:string;revision:number}|{review:string},cause:NonNullable<Decision["ended"]>) {
    if (!this.db.inTransaction) throw Error("Strategy closure requires the owning transaction.");
    const rows = this.db.prepare(`SELECT preparationId,expiresAt FROM predict_decisions
      WHERE ${"review" in target ? "reviewId=?" : "preparationId=? AND revision=?"}
      AND json_extract(data,'$.ended') IS NULL AND json_extract(data,'$.choice.kind') IN ('observed','review')`)
      .all(...("review" in target ? [target.review] : [target.game,target.revision])) as {preparationId:string;expiresAt:string}[];
    for (const row of rows) {
      const saved = this.report(row.preparationId,row.expiresAt,now)!;
      if (saved.attemptId) continue;
      this.db.prepare("UPDATE predict_decisions SET data=json_set(data,'$.ended',?) WHERE preparationId=? AND expiresAt=?")
        .run(saved.ended ?? cause,row.preparationId,row.expiresAt);
    }
  }

  private requireOpen(d:Decision,now:Date) {
    if (d.choice.kind!=="observed" || d.ended || !d.deadline || Date.parse(d.deadline)<=now.getTime())
      conflict("This round is closed or already decided. Read its saved result.");
  }

  private choose(d:Decision,choice:Decision["choice"]) {
    if (!this.db.inTransaction) throw Error("Strategy choice requires the owning transaction.");
    const updated = decisionSchema.parse({...d,choice});
    this.db.prepare("UPDATE predict_decisions SET data=?,reviewId=? WHERE preparationId=? AND expiresAt=?")
      .run(JSON.stringify(updated),choice.kind==="review" ? choice.reviewSessionId : null,d.preparationId,d.expiresAt);
  }

  skip(ctx:Context,skip:z.infer<typeof strategySkip>,now:Date) {
    return this.db.transaction(() => {
      this.active(ctx);
      const d = this.get(ctx.preparationId,skip.expiresAt);
      if (!d || d.revision!==ctx.revision || d.marketId!==skip.marketId) conflict("Select the observed strategy round.");
      const choice = {kind:"skip" as const,reason:skip.reason};
      if (!isDeepStrictEqual(d.choice,choice)) {
        this.requireOpen(d,now);
        this.choose(d,choice);
      }
      return this.report(ctx.preparationId,skip.expiresAt,now)!;
    }).immediate();
  }

  proposal(ctx:Context,s:OrderSelection,reason:string,now:Date,reviewSessionId?:string) {
    const game = this.active(ctx), d = this.get(ctx.preparationId,s.expiresAt);
    const tolerance = game.rules!.strategy!.slippageBps;
    if (!d || !matchesDecision(d,s,tolerance) || !d.deadline)
      conflict("The proposal must match the observed round and confirmed strategy.");
    if (d.choice.kind==="review" && !reviewSessionId) {
      const saved = this.report(ctx.preparationId,s.expiresAt,now)!;
      if (isDeepStrictEqual(saved.selection,s) && d.choice.reason===reason) return {saved,deadline:d.deadline};
    }
    this.requireOpen(d,now);
    if (!this.games.game(ctx.account,s)) conflict("The proposal exceeds a confirmed spending limit or available game capacity.");
    if (reviewSessionId) this.choose(d,{kind:"review",reason,reviewSessionId});
    return {deadline:d.deadline};
  }

  // Existing Review, card and attempt rows own their outcomes. An export
  // preserves terminal input reasons even though live cards never travel.
  report(id:string,expiry:string,now:Date,historical=false) {
    const d = this.get(id,expiry);
    if (!d) return null;
    let selection:OrderSelection|null = null, attemptId:string|null = null;
    if (d.choice.kind==="review") {
      const r = this.db.prepare("SELECT plan_json,current_attempt_id FROM review_sessions WHERE id=?")
        .get(d.choice.reviewSessionId) as {plan_json:string;current_attempt_id:string|null};
      selection = orderSelectionSchema.parse(JSON.parse(r.plan_json).adapterData);
      attemptId = r.current_attempt_id;
      const prior = priorApprovalDeadline(this.db,d.choice.reviewSessionId);
      if (prior && prior<d.deadline!) d.deadline=prior;
    }
    if (!historical && !attemptId && !d.ended && d.deadline && d.choice.kind!=="skip" &&
        Date.parse(d.deadline)<=now.getTime()) d.ended="expired";
    return {...d,selection,attemptId};
  }

  // Consult the same decision even before a wallet target is bound and
  // after invalidation has removed the quote from the current Review.
  reviewWindow(reviewId:string,now:Date) {
    const key = this.db.prepare("SELECT preparationId,expiresAt FROM predict_decisions WHERE reviewId=?")
      .get(reviewId) as {preparationId:string;expiresAt:string}|undefined;
    if (!key) return;
    const {deadline,ended} = this.report(key.preparationId,key.expiresAt,now)!;
    return {deadline:deadline!,ended};
  }

  export(now:Date):Decision[] {
    const keys = this.db.prepare("SELECT preparationId,expiresAt,imported FROM predict_decisions JOIN predict_preparations USING(preparationId,revision) ORDER BY preparationId,expiresAt")
      .all() as {preparationId:string;expiresAt:string;imported:number}[];
    return keys.map(k => {
      const {selection:_,attemptId:__,...d} = this.report(k.preparationId,k.expiresAt,now,!!k.imported)!;
      return d;
    });
  }
}

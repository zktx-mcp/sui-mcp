import { PREDICT_API, PREDICT_HEADER, PREDICT_POLL_MS, type PredictObservation } from "../core/read/predictObservation.js";
import { MAX_POINTS, PREDICT_STREAM, spotFrame, spotFreshness, TRAIL_MS, type SpotFrame, type SpotPoint } from "../core/read/predictSpot.js";
import { formatRawAmount } from "../core/read/coinMetadata.js";

export type Price = NonNullable<PredictObservation["spot"]>["priceUsd"];
type Sample = {event:boolean; time:number; price:Price; gap:boolean; localGap?:boolean};
function sample({time,raw,decimals,gap}:SpotPoint):Sample {
  return {event:true,time,gap,price:{raw,decimals,display:formatRawAmount(raw,decimals)}};
}

export class SpotChart {
  samples:Sample[] = [];
  partial = true;
  failed = false;
  interrupted = true;
  private stream:AbortController|undefined;
  private ledger = 0;
  private stamp = 0;
  private validUntil = 0;
  private validThrough = 0;
  private limit:bigint|null = null;
  private latestLive = 0;
  private liveSample: Sample | undefined;
  private snapshotGap = true;
  private lostFreshness = false;
  private snapshotTime = 0;
  private interruptedAt = 0;
  private snapshotStamp = 0;
  private freshTimer:number|undefined;

  constructor(private readonly changed:(added:boolean,reset:boolean)=>void,
    private readonly beforeLive?:(sourceTime:number)=>void) {}

  get live() {
    return !this.interrupted && this.latestLive > 0;
  }

  get snapshotCurrent() {
    return (this.samples.at(-1)?.time ?? 0) > this.interruptedAt;
  }

  now() {
    const now = performance.now();
    return Math.max(this.ledger ? this.ledger + now-this.stamp : 0,
      this.snapshotTime ? this.snapshotTime + now-this.snapshotStamp : 0);
  }

  freshness() {
    // The loopback host clock can only withdraw freshness. A buffered
    // ledger frame cannot restart either deadline when the tab reads it.
    const wall = Date.now();
    if (!this.live || performance.now() >= this.validUntil || wall >= this.validThrough) return "unknown";
    return spotFreshness(BigInt(this.latestLive),BigInt(Math.floor(Math.max(this.now(),wall))),this.limit);
  }

  // Only a live event can supply the expiry estimate. History can replace
  // chart samples, but cannot introduce a quote or restore lost freshness.
  expiryPrice(start:number, end:number, crossing:number) {
    const point = this.liveSample;
    if (!point || point.time < start || point.time > end || this.lostFreshness ||
        this.freshness() !== "fresh" || crossing >= this.validThrough ||
        spotFreshness(BigInt(point.time),BigInt(Math.floor(crossing)),this.limit) !== "fresh") return;
    return point.price;
  }

  private age() {
    window.clearTimeout(this.freshTimer);
    if (this.freshness() !== "fresh") {
      if (this.live) this.lostFreshness = true;
      return;
    }
    const remaining = Math.min(this.validUntil-performance.now(),this.validThrough-Date.now(),
      Number(this.limit)+1-(Math.max(this.now(),Date.now())-this.latestLive));
    this.freshTimer = window.setTimeout(() => {
      this.age();
      this.changed(false,this.freshness() !== "fresh");
    },Math.max(1,Math.ceil(remaining)));
  }

  private append(point:Sample) {
    this.samples.push(point);
    while (this.samples.length > MAX_POINTS || this.samples[0]!.time < point.time-TRAIL_MS) this.samples.shift();
  }

  miss() { this.snapshotGap = true; }

  snapshot(data:PredictObservation) {
    const now = this.now();
    this.snapshotTime = Math.max(now,Date.parse(data.observation!.observedAt));
    this.snapshotStamp = performance.now();
    const spot = data.spot;
    if (this.live) { this.age(); return; }
    const prior = this.samples.at(-1);
    if (!spot || spot.freshness !== "fresh") this.miss();
    else {
      const time = Date.parse(spot.sourceTime);
      if (!prior || time > prior.time) {
        this.append({event:false,time,price:spot.priceUsd,gap:this.snapshotGap || !!prior && time-prior.time > 2*PREDICT_POLL_MS});
        this.snapshotGap = false;
      }
    }
  }

  private accept(frame:SpotFrame) {
    let added = false, reset = false;
    switch (frame.kind) {
      case "interrupted":
        this.interruptedAt = this.samples.at(-1)?.time ?? 0;
        this.interrupted = reset = true;
        this.miss();
        break;
      case "clock":
        this.ledger = Math.max(this.now(),frame.ledger);
        this.stamp = performance.now();
        this.validThrough = frame.ledger+frame.validFor;
        this.validUntil = this.stamp+Math.min(frame.validFor,this.validThrough-Date.now());
        this.limit = frame.limit === null ? null : BigInt(frame.limit);
        break;
      case "history": {
        const latest = frame.points.at(-1);
        if (!latest || latest.time < (this.samples.at(-1)?.time ?? 0)) return;
        // A joining snapshot is a baseline only. Do not promote a retained
        // point to live after suspension without a newer observation.
        const prior = this.samples.at(-1);
        // A verified replay can bridge a transport interruption. It has
        // no authority to erase a loss of freshness observed in this tab.
        const breaks = this.samples.filter(p => p.localGap);
        const incoming = frame.points.map(sample);
        let i = 0;
        for (const known of breaks) {
          while (i < incoming.length && incoming[i]!.time < known.time) i++;
          if (i < incoming.length && incoming[i]!.time === known.time)
            incoming[i]!.gap = incoming[i]!.localGap = true;
        }
        if (prior && latest.time === prior.time &&
            (prior.price.raw !== latest.raw || prior.price.decimals !== latest.decimals)) return;
        this.ledger = Math.max(this.now(),latest.recorded);
        this.stamp = performance.now();
        this.partial = frame.partial;
        const prefix = frame.partial ? this.samples.filter(p =>
          p.time < incoming[0]!.time && p.time >= latest.time-TRAIL_MS) : [];
        if (prefix.length) incoming[0]!.gap = true;
        this.samples = prefix.concat(incoming).slice(-MAX_POINTS);
        // Initial delivery is a baseline, never a movement. Backfill sent
        // after a live point can change the line but cannot restart effects.
        if (!this.latestLive && frame.active && latest.time > this.interruptedAt) {
          this.interrupted = false;
          this.latestLive = latest.time;
          this.miss();
          reset = true;
        }
        break;
      }
      case "live": {
        const {point} = frame;
        const prior = this.samples.at(-1);
        if (point.time < (prior?.time ?? 0) || point.time <= this.latestLive || point.time <= this.interruptedAt) return;
        if (point.time === prior?.time && (prior.price.raw !== point.raw || prior.price.decimals !== point.decimals))
          throw Error("Conflicting price evidence");
        this.beforeLive?.(point.time);
        const localGap = this.live && (point.gap || this.lostFreshness || this.freshness() !== "fresh");
        this.lostFreshness = false;
        reset = this.interrupted || point.gap || localGap;
        this.ledger = Math.max(this.now(),point.recorded);
        this.stamp = performance.now();
        this.interrupted = false;
        this.latestLive = point.time;
        this.miss();
        if (prior?.time === point.time) this.samples.pop();
        this.liveSample = {...sample(point),gap:reset,localGap};
        this.append(this.liveSample);
        added = this.freshness() === "fresh";
      }
    }
    this.age();
    this.changed(added,reset);
  }

  stop() {
    this.stream?.abort();
    this.stream = undefined;
    this.interrupted = true;
    this.interruptedAt = this.samples.at(-1)?.time ?? 0;
    this.liveSample = undefined;
    this.latestLive = this.validUntil = 0;
    this.lostFreshness = false;
    this.miss();
    window.clearTimeout(this.freshTimer);
  }

  async start() {
    if (this.stream || document.hidden) return;
    this.failed = false;
    const stream = this.stream = new AbortController();
    const {signal} = stream;
    let timeout = window.setTimeout(() => stream.abort(),12_000);
    signal.addEventListener("abort",() => window.clearTimeout(timeout),{once:true});
    try {
      const response = await fetch(PREDICT_API,{
        headers:{[PREDICT_HEADER]:"1",[PREDICT_STREAM]:"1"},
        credentials:"omit",cache:"no-store",redirect:"error",signal
      });
      if (!response.ok || !response.body || !response.headers.get("content-type")?.startsWith("application/x-ndjson"))
        throw Error("Stream unavailable");
      const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
      let pending = "";
      while (!signal.aborted) {
        const {value,done} = await reader.read();
        if (done || signal.aborted) break;
        pending += value;
        if (pending.length > 1_048_576) throw Error("Oversized price frame");
        let end;
        while ((end = pending.indexOf("\n")) >= 0) {
          const frame = spotFrame.parse(JSON.parse(pending.slice(0,end)));
          pending = pending.slice(end+1);
          window.clearTimeout(timeout);
          timeout = window.setTimeout(() => stream.abort(),12_000);
          this.accept(frame);
        }
      }
    } catch { /* Report only the availability of this public feed. */ }
    finally {
      window.clearTimeout(timeout);
      if (this.stream === stream) {
        this.stop();
        this.failed = true;
        this.changed(false,true);
      }
    }
  }
}

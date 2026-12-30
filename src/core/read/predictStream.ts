import { setTimeout as wait } from "node:timers/promises";
import { MAINNET_CONFIG as config } from "@mysten/deepbook-v3/predict";
import { bcs } from "@mysten/sui/bcs";
import type { SuiClientTypes } from "@mysten/sui/client";
import { SUI_MAINNET_CHAIN_IDENTIFIER, withRpcDeadline } from "../suiEndpoint.js";
import { predictClock, predictProtocol, predictReadClient, rawSpot } from "./deepbookPredict.js";
import { ordered, PREDICT_POLL_MS } from "./predictObservation.js";
import { MAX_POINTS, spotFreshness, TRAIL_MS, type SpotFrame, type SpotPoint } from "./predictSpot.js";

const btc = config.underlyings.BTC!;
const pkg = config.packages.propbook;
const lane = pkg + "::oracle_lane::";
export const btcObservationType = lane + "ObservationRecorded<" + lane + "OracleRead<" + pkg + "::pyth_feed::RawSpot>>";
// DeepBook's generated propbook/oracle_lane and pyth_feed layouts are not
// exported by /predict. Public Sui BCS preserves u64s as decimal strings.
const recorded = bcs.struct("ObservationRecorded", {
  propbook_underlying_id:bcs.option(bcs.u32()), propbook_oracle_id:bcs.Address,
  observation:bcs.struct("OracleRead", {
    source_timestamp_ms:bcs.u64(), onchain_timestamp_ms:bcs.u64(), writer_digest:bcs.vector(bcs.u8()),
    value:bcs.struct("RawSpot", {
      pyth_source_id:bcs.u32(), price_magnitude:bcs.u64(), price_is_negative:bcs.bool(),
      exponent_magnitude:bcs.u16(), exponent_is_negative:bcs.bool(), feed_update_timestamp_us:bcs.u64()
    })
  })
});

type Entry = {id:string; checkpoint:bigint; point:SpotPoint};
export function decodeBtcEvent(event:SuiClientTypes.EventEntry):Entry | undefined {
  if (event.eventType !== btcObservationType || event.bcs.length > 256) throw Error("Unexpected oracle event");
  const data = recorded.parse(event.bcs);
  if (!Buffer.from(recorded.serialize(data).toBytes()).equals(event.bcs)) throw Error("Invalid oracle encoding");
  if (data.propbook_oracle_id !== btc.pythFeed) return;
  const price = rawSpot(data.observation);
  const time = Number(price?.time), stamp = Number(data.observation.onchain_timestamp_ms);
  if (data.propbook_underlying_id !== btc.propbookUnderlyingId || !price ||
      !Number.isSafeInteger(stamp) || stamp <= 0 || time > stamp || stamp > 8.64e15 ||
      !/^\d{1,20}$/.test(event.checkpoint) || !event.transactionDigest || event.transactionDigest.length > 64 || !Number.isSafeInteger(event.eventIndex) ||
      event.eventIndex < 0) throw Error("Invalid BTC observation");
  return {id:event.transactionDigest + "/" + event.eventIndex,checkpoint:BigInt(event.checkpoint),
    point:{time,recorded:stamp,raw:String(price.raw),decimals:price.decimals,gap:false}};
}

const deadline = 8000;
const filter = {eventType:btcObservationType};
const retry = {maxAttempts:0};
type Resume = {entry:Entry; token:string};
type Clock = {ledger:number; limit:bigint|null; received:number};
type Reader = (signal:AbortSignal) => ReturnType<typeof predictReadClient>;

async function verifiedClient(read:Reader,signal:AbortSignal) {
  const client = read(signal);
  if ((await client.getChainIdentifier({signal})).chainIdentifier !== SUI_MAINNET_CHAIN_IDENTIFIER)
    throw Error("Wrong chain");
  return client;
}

async function readClock(read:Reader,owner:AbortSignal):Promise<Clock> {
  return withRpcDeadline(deadline,async signal => {
    const client = read(signal);
    const first = await predictClock(client,signal);
    const {object} = await client.core.getObject({objectId:config.objects.protocolConfig,include:{content:true},signal});
    const limit = predictProtocol(object)?.pricing_config.pyth_spot_freshness_ms ?? null;
    const last = await predictClock(client,signal);
    if (!ordered(first,last) || last.time > 8640000000000000n) throw Error("Invalid ledger clock");
    return {ledger:Number(last.time),limit,received:performance.now()};
  },owner);
}

function same(a:Entry,b:Entry) {
  return a.id === b.id && a.checkpoint === b.checkpoint && a.point.time === b.point.time &&
    a.point.recorded === b.point.recorded && a.point.raw === b.point.raw && a.point.decimals === b.point.decimals;
}

function follows(previous:Entry,next:Entry) {
  return next.checkpoint >= previous.checkpoint && next.point.recorded >= previous.point.recorded &&
    next.point.time > previous.point.time;
}

function gap(previous:SpotPoint,next:SpotPoint,limit:bigint|null) {
  // The old price has to survive until the next one was recorded.
  return spotFreshness(BigInt(previous.time),BigInt(next.recorded),limit) !== "fresh";
}

// Read only through the joining live checkpoint. It can contain several
// observations. The exact joining event, not checkpoint equality, proves overlap.
async function history(read:Reader,first:Entry,prior:Resume|undefined,owner:AbortSignal) {
  return withRpcDeadline(deadline,async signal => {
    const client = await verifiedClient(read,signal);
    const floor = first.point.time - TRAIL_MS;
    const resume = prior && prior.entry.point.time >= floor ? prior : undefined;
    const bound = first.checkpoint > 4096n ? first.checkpoint - 4096n : 0n;
    const range = resume ? {start:{resumeToken:resume.token},end:{checkpoint:first.checkpoint+1n}} :
      {order:"descending" as const,start:{checkpoint:first.checkpoint},end:{checkpoint:bound}};
    const entries:Entry[] = [];
    let overlap = false, complete = false, count = 0;
    const ids = new Set<string>();
    for await (const frame of client.streamEvents({...range,filter,signal,retry,follow:false})) {
      if (++count > MAX_POINTS * 4) break;
      const entry = decodeBtcEvent(frame.event);
      if (!entry) continue;
      if (entry.id === first.id && !same(entry,first)) throw Error("Conflicting join");
      if (same(entry,first)) {
        overlap = true;
        if (resume) {
          if (!follows(entries.at(-1) ?? resume.entry,first)) throw Error("Unordered join");
          complete = true;
          break;
        }
        continue;
      }
      if (!resume && !overlap) continue;
      if (entry.point.time < floor) { complete = !resume; break; }
      const adjacent = entries.at(-1) ?? (resume ? resume.entry : first);
      if (entry.point.time >= first.point.time || ids.has(entry.id) || entry.id === resume?.entry.id ||
          !(resume ? follows(adjacent,entry) : follows(entry,adjacent)))
        throw Error("Conflicting BTC history");
      ids.add(entry.id);
      entries.push(entry);
      if (entries.length >= MAX_POINTS-1) break;
    }
    if (!overlap) throw Error("Unverified BTC history boundary");
    return {entries:resume ? entries : entries.reverse(),complete,bridge:!!resume};
  },owner);
}

type Listener = {send:(frame:SpotFrame)=>void; close:()=>void};
class Feed {
  readonly lifetime = new AbortController();
  readonly listeners = new Set<Listener>();
  private trail:Entry[] = [];
  private resume:Resume|undefined;
  private clock:Clock|undefined;
  private partial = true;
  private failures = 0;
  private interrupted = true;

  constructor(private readonly read:Reader) {}

  private publish(frame:SpotFrame) {
    for (const listener of this.listeners) listener.send(frame);
  }

  private snapshot():SpotFrame {
    return {kind:"history",points:this.trail.map(e => e.point),partial:this.partial,active:!this.interrupted};
  }

  private clockFrame(clock:Clock):SpotFrame {
    const age = Math.floor(performance.now()-clock.received);
    return {kind:"clock",ledger:clock.ledger+age,limit:clock.limit?.toString() ?? null,validFor:Math.max(0,deadline-age)};
  }

  join(listener:Listener) {
    this.listeners.add(listener);
    if (this.clock) listener.send(this.clockFrame(this.clock));
    listener.send(this.snapshot());
  }

  stop() {
    this.lifetime.abort();
    for (const listener of this.listeners) listener.close();
    this.listeners.clear();
  }

  private readonly initialClock = Promise.withResolvers<void>();

  private async clocks(signal:AbortSignal) {
    while (!signal.aborted) {
      const clock = await readClock(this.read,signal).catch(() => undefined);
      this.initialClock.resolve();
      if (signal.aborted) return;
      if (clock && (!this.clock || clock.ledger >= this.clock.ledger)) {
        this.clock = clock;
        this.publish(this.clockFrame(clock));
      } else if (this.clock) {
        this.clock.limit = null;
        this.publish(this.clockFrame(this.clock));
      }
      await wait(4000,undefined,{signal});
    }
  }

  private trim() {
    const floor = this.trail.at(-1)!.point.time - TRAIL_MS;
    while (this.trail.length > MAX_POINTS || this.trail[0]!.point.time < floor) this.trail.shift();
  }

  private async recover(first:Entry,prior:Resume|undefined,signal:AbortSignal) {
    const result = await history(this.read,first,prior,signal).catch(() => undefined);
    if (signal.aborted) return;
    await this.initialClock.promise;
    if (signal.aborted) return;
    const index = this.trail.indexOf(first);
    if (index < 0) return;
    if (result) {
      const {entries,complete,bridge} = result;
      if ((bridge && complete) || (!bridge && entries.length)) {
        const before = bridge ? this.trail.slice(0,index) : [];
        const sequence = [...before,...entries,...this.trail.slice(index)];
        // A replay can restore a transport break, never an interval where
        // the prior price expired before the next observation.
        const limit = this.clock && performance.now()-this.clock.received < deadline ? this.clock.limit : null;
        // Recovery covers only the prefix through the exact join. Later
        // observations retain the evidence available when they arrived.
        for (let i = Math.max(1,before.length); i <= before.length+entries.length; i++) {
          const point = sequence[i]!.point;
          point.gap = gap(sequence[i-1]!.point,point,limit);
        }
        this.trail = sequence;
        this.trim();
      }
      this.partial = !complete || (bridge && this.partial);
    } else this.partial = true;
    this.publish(this.snapshot());
  }

  private async subscribe(owner:AbortSignal) {
    const attempt = new AbortController();
    const signal = AbortSignal.any([attempt.signal,owner]);
    let watchdog = setTimeout(() => attempt.abort(),deadline);
    let recovery:Promise<void>|undefined;
    let first = true;
    try {
      const client = await verifiedClient(this.read,signal);
      // No start and zero SDK retries. Only this iterator may produce live
      // frames. Finite replays and a new viewer's snapshot stay historical.
      for await (const frame of client.streamEvents({filter,retry,signal})) {
        signal.throwIfAborted();
        const entry = decodeBtcEvent(frame.event);
        if (!entry) continue;
        const prior = this.resume;
        const {point} = entry;
        if (prior && same(prior.entry,entry)) continue;
        if (prior && (!follows(prior.entry,entry) || this.trail.some(e => e.id === entry.id)))
          throw Error("Non-advancing BTC observation");
        const now = performance.now(), clock = this.clock;
        const elapsed = clock ? Math.floor(now-clock.received) : 0;
        const limit = clock && elapsed < deadline ? clock.limit : null;
        const ledger = Math.max(point.recorded,(clock?.ledger ?? 0)+elapsed,Date.now());
        if (spotFreshness(BigInt(point.time),BigInt(ledger),limit) === "fresh") {
          clearTimeout(watchdog);
          watchdog = setTimeout(() => attempt.abort(),deadline);
          this.failures = 0;
        }
        point.gap = first || !prior || gap(prior.entry.point,point,limit);
        this.trail.push(entry);
        this.trim();
        this.resume = {entry,token:frame.resumeToken};
        this.interrupted = false;
        this.publish({kind:"live",point});
        if (first) recovery = this.recover(entry,prior,signal);
        first = false;
      }
    } finally {
      attempt.abort();
      clearTimeout(watchdog);
      await recovery;
    }
  }

  async run() {
    const {signal} = this.lifetime;
    const clocks = this.clocks(signal).catch(() => {});
    try {
      while (!signal.aborted) {
        try { await this.subscribe(signal); } catch { signal.throwIfAborted(); }
        this.interrupted = true;
        this.publish({kind:"interrupted"});
        if (++this.failures > 3) return;
        await wait(500 * 2 ** (this.failures-1),undefined,{signal});
      }
    } finally {
      this.stop();
      await clocks;
    }
  }
}

export function predictStream(url:string,lifetime:()=>AbortSignal,
  read:Reader = signal => predictReadClient(url,signal,"error")) {
  // Only one generation can acquire a reader. New consumers may join
  // while an aborted generation drains, without starting another RPC.
  let current:Feed|undefined, running = false, nextStart = 0;
  async function serve() {
    if (running) return;
    running = true;
    try {
      while (current && !current.lifetime.signal.aborted) {
        const feed:Feed = current;
        const {signal} = feed.lifetime;
        try {
          const delay = nextStart-performance.now();
          if (delay > 0) await wait(delay,undefined,{signal});
          signal.throwIfAborted();
          nextStart = performance.now()+PREDICT_POLL_MS;
          await feed.run();
        } catch { feed.stop(); }
        if (current === feed) current = undefined;
      }
    } finally { running = false; }
  }
  return (listener:Listener,signal:AbortSignal) => {
    if (signal.aborted || (current?.listeners.size ?? 0) >= 32) return false;
    if (!current || current.lifetime.signal.aborted) {
      const owner = lifetime();
      if (owner.aborted) return false;
      const feed = current = new Feed(read);
      const stop = () => feed.stop();
      owner.addEventListener("abort",stop,{once:true});
      feed.lifetime.signal.addEventListener("abort",() => owner.removeEventListener("abort",stop),{once:true});
      void serve();
    }
    const feed = current;
    signal.addEventListener("abort",() => {
      feed.listeners.delete(listener);
      if (!feed.listeners.size) feed.stop();
    },{once:true});
    feed.join(listener);
    return true;
  };
}

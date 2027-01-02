import { EventEmitter } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { expect, it, vi } from "vitest";
import { MAINNET_CONFIG as config } from "@mysten/deepbook-v3/predict";
import type { SuiClientTypes } from "@mysten/sui/client";
import type { SuiGrpcClient } from "@mysten/sui/grpc";
import { SUI_MAINNET_CHAIN_IDENTIFIER } from "../src/core/suiEndpoint.js";
import { decodeBtcEvent, predictStream } from "../src/core/read/predictStream.js";
import { PREDICT_STREAM, spotFrame, type SpotFrame } from "../src/core/read/predictSpot.js";
import { createReviewRequestHandler } from "../src/review-server/server.js";
import { observePredict } from "../src/core/read/deepbookPredict.js";
import { predictFixture } from "./fixtures/predict.js";
import { SpotChart } from "../src/predict/spot.js";

const pkg = config.packages.propbook;
const type = pkg+"::oracle_lane::ObservationRecorded<"+pkg+"::oracle_lane::OracleRead<"+pkg+"::pyth_feed::RawSpot>>";
// Assemble a synthetic Move event independently, with a 32-byte writer digest.
function event(time:number,index:number):SuiClientTypes.EventEntry {
  const bytes = Buffer.alloc(110);
  bytes[0] = 1;
  bytes.writeUInt32LE(1,1);
  bytes.set(Buffer.from(config.underlyings.BTC!.pythFeed.slice(2),"hex"),5);
  bytes.writeBigUInt64LE(BigInt(time),37);
  bytes.writeBigUInt64LE(BigInt(time+20),45);
  bytes[53] = 32;
  bytes.writeUInt32LE(1,86);
  bytes.writeBigUInt64LE(4612345678901n,90);
  bytes.writeUInt16LE(8,99);
  bytes[101] = 1;
  bytes.writeBigUInt64LE(BigInt(time)*1000n-1n,102);
  return {packageId:pkg,module:"oracle_lane",sender:"0x1",eventType:type,bcs:bytes,json:null,
    checkpoint:"10000",transactionDigest:"a".repeat(44),eventIndex:index};
}

it("reads the exact BTC generation and raw amount and refuses conflicting or noncanonical evidence",() => {
  const valid = event(200000,0);
  expect(decodeBtcEvent(valid)?.point).toMatchObject({time:200000,recorded:200020,raw:"4612345678901",decimals:8});
  expect(() => decodeBtcEvent({...valid,eventType:type.replace("Recorded","Inserted")})).toThrow();
  expect(() => decodeBtcEvent({...valid,bcs:Buffer.concat([valid.bcs,Buffer.of(0)])})).toThrow();
  for (const offset of [1,86,98,101,109]) {
    const bcs = Buffer.from(valid.bcs);
    bcs[offset] = bcs[offset] ? 0 : 1;
    expect(() => decodeBtcEvent({...valid,bcs})).toThrow();
  }
  valid.bcs[5] = valid.bcs[5]! ^ 1;
  expect(decodeBtcEvent(valid)).toBeUndefined();
});

it("shares a tip-only subscription, merges overlapping history and cancels the last reader", async () => {
  const wall = vi.spyOn(Date,"now").mockReturnValue(200100);
  const release = Promise.withResolvers<void>();
  const protocol = Promise.withResolvers<void>();
  const interrupt = Promise.withResolvers<void>();
  let reconnect = false;
  const options:SuiClientTypes.StreamEventsOptions[] = [];
  const content = Buffer.alloc(32+24*8+6);
  content.set(Buffer.from(config.objects.protocolConfig.slice(2),"hex"));
  content.writeBigUInt64LE(2000n,33);
  const owner = new AbortController();
  const stream = predictStream("unused",() => owner.signal,signal => ({
    getChainIdentifier:async () => ({chainIdentifier:SUI_MAINNET_CHAIN_IDENTIFIER}),
    ledgerService:{getServiceInfo:() => ({response:{chainId:SUI_MAINNET_CHAIN_IDENTIFIER,
      timestamp:{seconds:200n,nanos:100000000},checkpointHeight:10000n}})},
    core:{getObject:async () => { await protocol.promise; return {object:{objectId:config.objects.protocolConfig,
      type:config.packages.predictV1+"::protocol_config::ProtocolConfig",content}}; }},
    async *streamEvents(input:SuiClientTypes.StreamEventsOptions) {
      options.push(input);
      const item = (ms:number,index:number) => ({event:event(ms,index),resumeToken:String(index)});
      if (input.follow === false) {
        if (reconnect) {
          yield item(200400,4);
          yield item(200600,5);
          return;
        }
        await release.promise;
        yield item(200200,3);
        yield item(200000,2);
        const later = item(199800,1);
        Buffer.from(later.event.bcs.buffer,later.event.bcs.byteOffset).writeBigUInt64LE(200000n,45);
        yield later;
        const older = item(197900,0);
        // Source interval 1900 ms, recording interval 2000 ms, but
        // 2100 ms from the earlier source to the next recording.
        Buffer.from(older.event.bcs.buffer,older.event.bcs.byteOffset).writeBigUInt64LE(198000n,45);
        yield older;
        return;
      }
      if (!reconnect) {
        yield item(200000,2);
        yield item(200000,2);
        yield item(200200,3);
        await interrupt.promise;
        reconnect = true;
        return;
      }
      yield item(200600,5);
      await new Promise<void>(resolve => signal.addEventListener("abort",() => resolve(),{once:true}));
    }
  }) as unknown as SuiGrpcClient);
  const one = new AbortController(), two = new AbortController();
  const frames:SpotFrame[] = [], joined:SpotFrame[] = [];
  try {
    stream({send:f => frames.push(f),close:vi.fn()},one.signal);
    await vi.waitFor(() => expect(frames.filter(f => f.kind === "live")).toHaveLength(2));
    expect(frames.at(-1)).toMatchObject({kind:"live",point:{gap:true}});
    protocol.resolve();
    await vi.waitFor(() => expect(frames.find(f => f.kind === "clock")).toMatchObject({limit:"2000"}));
    stream({send:f => joined.push(structuredClone(f)),close:vi.fn()},two.signal);
    expect(joined.map(f => f.kind)).toEqual(["clock","history"]);
    expect(options).toHaveLength(2);
    expect(options[0]).toMatchObject({filter:{eventType:type},retry:{maxAttempts:0}});
    expect(options[0]?.start).toBeUndefined();
    expect(options[1]).toMatchObject({follow:false,order:"descending",start:{checkpoint:10000n}});
    one.abort();
    expect(options[0]?.signal?.aborted).toBe(false);
    release.resolve();
    await vi.waitFor(() => expect(joined).toHaveLength(3));
    const history = spotFrame.parse(joined.at(-1));
    if (history.kind !== "history") throw Error();
    expect(history.points.map(p => p.time)).toEqual([197900,199800,200000,200200]);
    expect(history.points.slice(1).map(p => p.gap)).toEqual([true,false,true]);
    interrupt.resolve();
    await vi.waitFor(() => expect(joined.at(-1)).toMatchObject({kind:"history",points:expect.arrayContaining([
      expect.objectContaining({time:200400,gap:false}),expect.objectContaining({time:200600,gap:false})
    ])}),{timeout:2000});
    expect(joined.slice(3).map(f => f.kind)).toEqual(["interrupted","live","history"]);
    expect(joined[4]).toMatchObject({point:{time:200600,gap:true}});
    expect(options[2]?.start).toBeUndefined();
    expect(options[3]).toMatchObject({follow:false,start:{resumeToken:"3"},end:{checkpoint:10001n}});
    two.abort();
    expect(options[2]?.signal?.aborted).toBe(true);
  } finally { protocol.resolve(); release.resolve(); interrupt.resolve(); owner.abort(); wall.mockRestore(); }
});

it("serializes acquisition across last-reader churn and waits for cleanup",async () => {
  const drain = Promise.withResolvers<void>();
  const owner = new AbortController();
  const starts:number[] = [];
  const stream = predictStream("unused",() => owner.signal,signal => ({
    getChainIdentifier:async () => {
      starts.push(performance.now());
      await drain.promise;
      signal.throwIfAborted();
      return {chainIdentifier:SUI_MAINNET_CHAIN_IDENTIFIER};
    },
    ledgerService:{getServiceInfo:() => { throw Error("offline"); }}
  }) as unknown as SuiGrpcClient);
  const join = () => {
    const client = new AbortController();
    stream({send:vi.fn(),close:vi.fn()},client.signal);
    return client;
  };
  try {
    join().abort();
    for (let i = 0; i < 10; i++) join().abort();
    const last = join();
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(starts).toHaveLength(1);
    drain.resolve();
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(starts).toHaveLength(1);
    await vi.waitFor(() => expect(starts.length).toBeGreaterThan(1),{timeout:4000});
    expect(starts[1]!-starts[0]!).toBeGreaterThanOrEqual(2990);
    last.abort();
  } finally { drain.resolve(); owner.abort(); }
});

it("owns the SDK identity fetch even when cancellation is isolated by its cache",async () => {
  const requests:RequestInit[] = [];
  vi.stubGlobal("fetch",(_url:string,init:RequestInit) => new Promise((_resolve,reject) => {
    requests.push(init);
    init.signal!.addEventListener("abort",() => reject(init.signal!.reason),{once:true});
  }));
  const owner = new AbortController();
  try {
    const close = vi.fn();
    predictStream("https://node.invalid:443",() => owner.signal)({send:vi.fn(),close},new AbortController().signal);
    await vi.waitFor(() => expect(requests.length).toBe(2));
    owner.abort();
    expect(requests.every(r => r.signal?.aborted && r.redirect === "error")).toBe(true);
    expect(close).toHaveBeenCalledOnce();
  } finally { owner.abort(); vi.unstubAllGlobals(); }
});

it("keeps stream requests public, scoped and cancellable through the actual handler",async () => {
  const stream = vi.fn((listener:Parameters<ReturnType<typeof predictStream>>[0],_signal:AbortSignal) => {
    listener.send({kind:"interrupted"});
    return true;
  });
  const read = vi.fn();
  const gameId = "abcdef01-0123-4321-8123-0123456789ab";
  const view = {gameId,status:"open" as const,availableRaw:"1000000",confirmedNetRaw:"0",outstandingRiskRaw:"0",
    pendingCount:0,nextPendingExpiry:null,pending:null,earliestPending:null,settled:null,confirmations:[],
    wins:0,losses:0,winRateBps:null,winStreak:0};
  const simulation = vi.fn((id:string) => id === gameId ? view : undefined);
  const handle = createReviewRequestHandler({logger:{info(){},warn(){},error(){}},
    predict:{url:"http://127.0.0.1:8080/predict",stream,read,simulation}});
  async function request(headers:Record<string,string>,url="/api/predict",live = true) {
    const res = Object.assign(new EventEmitter(),{writeHead:vi.fn(),setHeader:vi.fn(),end:vi.fn(),write:vi.fn()});
    await handle({url,method:"GET",headers:{host:"127.0.0.1:8080","x-sui-mcp-predict":"1",...(live ? {[PREDICT_STREAM]:"1"} : {}),
      ...headers}} as unknown as IncomingMessage,res as unknown as ServerResponse);
    return res;
  }
  for (const key of ["cookie","authorization","origin","x-sui-predict-view","x-sui-predict-selection"])
    expect((await request({[key]:"invalid"})).writeHead.mock.calls[0]![0]).toBeGreaterThanOrEqual(400);
  await request({},"/api/predict?amount=5");
  expect(stream).not.toHaveBeenCalled();
  const res = await request({});
  expect(res.write).toHaveBeenCalledWith('{"kind":"interrupted"}\n');
  res.emit("close");
  expect(stream.mock.calls[0]![1].aborted).toBe(true);
  const api = "/api/predict/simulation/" + gameId;
  for (const key of ["cookie","authorization","origin","x-sui-predict-view","x-sui-predict-selection",PREDICT_STREAM,"x-sui-predict-expiry"])
    expect((await request({[key]:"invalid"},api,false)).writeHead.mock.calls[0]![0]).toBeGreaterThanOrEqual(400);
  for (const path of [api+"?amount=5",api+"/",api.replace(gameId,gameId.toUpperCase())])
    expect((await request({},path,false)).writeHead.mock.calls[0]![0]).toBeGreaterThanOrEqual(400);
  const follow = "x-sui-predict-follow";
  const batch = Array.from({length:10},(_,i) => new Date((i+1)*60000).toISOString());
  for (const value of ["", "invalid", batch[0]+","+batch[0], batch.join(",")+",1970-01-01T00:11:00.000Z"])
    expect((await request({[follow]:value},api,false)).writeHead.mock.calls[0]![0]).toBe(400);
  expect((await request({[follow]:batch[0]!})).writeHead.mock.calls[0]![0]).toBe(400);
  expect(simulation).not.toHaveBeenCalled();
  expect((await request({},api.slice(0,-1)+"c",false)).writeHead.mock.calls[0]![0]).toBe(404);
  const expires = "1970-01-01T00:02:00.000Z";
  const response = await request({"x-sui-predict-expiry":expires},api,false);
  expect(simulation).toHaveBeenCalledWith(gameId,expires,undefined);
  await request({[follow]:batch.join(","),"x-sui-predict-expiry":expires},api,false);
  expect(simulation).toHaveBeenCalledWith(gameId,expires,batch);
  expect(response.end).toHaveBeenCalledWith(JSON.stringify(view));
  expect(response.setHeader).toHaveBeenCalledWith("cache-control","no-store");
  expect(stream).toHaveBeenCalledOnce();
  expect(read).not.toHaveBeenCalled();
});

it("never animates joined or recovered samples and expires a quiet live quote",async () => {
  vi.useFakeTimers();
  vi.setSystemTime(200100);
  vi.stubGlobal("window",globalThis);
  vi.stubGlobal("document",{hidden:false});
  const source = new TransformStream<Uint8Array,Uint8Array>();
  const writer = source.writable.getWriter();
  vi.stubGlobal("fetch",async () => new Response(source.readable,{headers:{"content-type":"application/x-ndjson"}}));
  const changes = vi.fn();
  const chart = new SpotChart(changes);
  const run = chart.start();
  const point = (time:number) => ({time,recorded:time+10,raw:"4100012345678",decimals:8,gap:false});
  async function send(frame:SpotFrame) {
    await writer.write(new TextEncoder().encode(JSON.stringify(frame)+"\n"));
    await vi.advanceTimersByTimeAsync(0);
  }
  try {
    // A stalled delivery cannot restart either clock at browser receipt.
    await send({kind:"clock",ledger:191000,limit:"2000",validFor:8000});
    await send({kind:"history",points:[point(190900)],partial:true,active:true});
    expect(chart.freshness()).toBe("unknown");
    await send({kind:"clock",ledger:197500,limit:"2000",validFor:8000});
    await send({kind:"live",point:point(197400)});
    expect(chart.freshness()).toBe("stale");
    expect(changes).toHaveBeenLastCalledWith(false,true);
    await send({kind:"interrupted"});
    await send({kind:"clock",ledger:200100,limit:"2000",validFor:8000});
    await send({kind:"live",point:point(200000)});
    expect(changes).toHaveBeenLastCalledWith(true,true);
    await send({kind:"live",point:point(200200)});
    expect(changes).toHaveBeenLastCalledWith(true,false);
    expect(chart.samples.at(-1)?.price.display).toBe("41000.12345678");
    await send({kind:"history",points:[point(199800),point(200000),point(200200)],partial:false,active:true});
    expect(changes).toHaveBeenLastCalledWith(false,false);
    await vi.advanceTimersByTimeAsync(2000);
    expect(chart.freshness()).toBe("stale");
    await send({kind:"live",point:point(202000)});
    await send({kind:"history",points:[point(200200),point(202000)],partial:false,active:true});
    expect(chart.samples.at(-1)?.gap).toBe(true);
    await send({kind:"interrupted"});
    expect(chart.live).toBe(false);
    await send({kind:"live",point:point(202400)});
    expect(changes).toHaveBeenLastCalledWith(true,true);
    await send({kind:"clock",ledger:202500,limit:null,validFor:8000});
    expect(chart.freshness()).toBe("unknown");
  } finally {
    chart.stop();
    await writer.close();
    await run;
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

it("shares only future observations and cancels only after the last viewer leaves", async () => {
  vi.useFakeTimers();
  const first = Promise.withResolvers<void>();
  const signals: AbortSignal[] = [];
  const read = vi.fn(async (_input: object, signal: AbortSignal) => {
    signals.push(signal);
    const turn = signals.length;
    if (turn === 1) {
      await first.promise;
      return observePredict(() => ({clock:async () => ({time:61001n,checkpoint:1n}),
        sample:async () => predictFixture().sample}),{});
    }
    await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
    throw Error("source unavailable");
  });
  const handle = createReviewRequestHandler({logger:{info(){},warn(){},error(){}},
    predict:{url:"http://127.0.0.1:8080/predict",read}});
  function open(url = "/api/predict") {
    const res = Object.assign(new EventEmitter(),{destroyed:false,writeHead:vi.fn(),setHeader:vi.fn(),end:vi.fn()});
    const done = handle({url,method:"GET",headers:{host:"127.0.0.1:8080","x-sui-mcp-predict":"1"}} as unknown as IncomingMessage,res as unknown as ServerResponse);
    return {res,done,close() { res.destroyed = true; res.emit("close"); }};
  }
  try {
    const a = open(), b = open(), peer = open();
    await vi.advanceTimersByTimeAsync(1);
    expect(read).toHaveBeenCalledOnce();
    a.close();
    expect(signals[0]!.aborted).toBe(false);
    const c = open();
    first.resolve();
    await a.done;
    await b.done;
    await peer.done;
    expect(a.res.end).not.toHaveBeenCalled();
    expect(b.res.writeHead.mock.calls[0]![0]).toBe(200);
    expect(peer.res.end).toHaveBeenCalledWith(b.res.end.mock.calls[0]![0]);
    expect(c.res.end).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2998);
    expect(read).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect(read).toHaveBeenCalledTimes(2);
    // One comparison can overlap a shared market read, even across budgets.
    const comparison = open("/api/predict?amount=5");
    expect(read.mock.calls[2]?.[0]).toEqual({amount:"5"});
    const excess = open("/api/predict?amount=10");
    await excess.done;
    expect(excess.res.writeHead.mock.calls[0]![0]).toBe(429);
    expect(read).toHaveBeenCalledTimes(3);
    c.close();
    expect(signals[1]!.aborted).toBe(true);
    expect(signals[2]!.aborted).toBe(false);
    await c.done;
    comparison.close();
    await comparison.done;
  } finally { vi.useRealTimers(); }
});

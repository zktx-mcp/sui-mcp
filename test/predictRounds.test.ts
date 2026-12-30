import { expect,it,vi } from "vitest";
import type { IncomingMessage,ServerResponse } from "node:http";
import { Element,installCardDocument } from "./fixtures/cardDom.js";
import { connectPredictReads,settingsWorkflowFixture } from "./fixtures/settingsWorkflow.js";
import { settingsRenderer } from "../src/mcp-ui/view/settings.js";
import { mountGames } from "../src/predict/games.js";
import { createReviewRequestHandler } from "../src/review-server/server.js";
import type { SettingsView } from "../src/core/session/settingsOperation.js";
import type { MarketFact } from "../src/core/session/predictMarkets.js";
import { readPredictSlots } from "../src/core/read/deepbookPredict.js";
import { PREDICT_POLL_MS } from "../src/core/read/predictObservation.js";
import { validateBackupBytes } from "../src/core/activity/localDataValidation.js";
import { validateSupportedAdapterLifecycle } from "../src/adapters/adapterLifecycleValidators.js";

const start = {kind:"start",principalRaw:"100000000",allowanceRaw:"30000000",retainedRaw:"0"};
const at = (minute:number) => new Date(minute*60000).toISOString();
it("keeps registry absence when fetching a different slot fails and propagates cancellation",async () => {
  const abort = new AbortController();
  const getObjects = vi.fn(async () => { throw Error("Batch unavailable"); });
  const client = {core:{getObjects,simulateTransaction:async () => ({
    $kind:"Transaction",commandResults:[Uint8Array.of(0),Uint8Array.of(1,...new Uint8Array(32).fill(7))]
      .map(bcs => ({returnValues:[{bcs}]}))
  })}} as unknown as Parameters<typeof readPredictSlots>[0];
  const read = () => readPredictSlots(client,[120000n,60000n],abort.signal);
  await expect(read()).resolves.toEqual(["absent","unavailable"]);
  expect(getObjects).toHaveBeenCalledWith(expect.objectContaining({objectIds:["0x"+"07".repeat(32)]}));
  getObjects.mockImplementationOnce(async () => { abort.abort(Error("Cancelled")); throw Error("Batch ended"); });
  await expect(read()).rejects.toThrow("Cancelled");
});

it("bounds nonparticipation by open ledger observations and preserves earlier settlement through conflicting checks",async () => {
  let time = 61000n, unavailable = false, conflict = false;
  const clock = async () => {
    if (unavailable) throw Error("offline");
    return {time,checkpoint:time/1000n};
  };
  const f = await settingsWorkflowFixture({predictClock:clock});
  const reads = await connectPredictReads(f,undefined,() => ({clock,async read(expiries) {
    return expiries.map((expiresAt):MarketFact|null => {
      const checkpoint = String(time/1000n);
      const registryRead = {start:{checkpoint,ledgerMs:String(time)},endLedgerMs:String(time)};
      if (expiresAt === at(4)) return null;
      if (expiresAt === at(5)) return {kind:"longer",expiresAt,checkpoint,registryRead};
      if (expiresAt === at(6)) return {kind:"absent",expiresAt,checkpoint,registryRead};
      return {kind:"market",marketId:"0x"+Date.parse(expiresAt).toString(16).padStart(64,"0"),
        checkpoint,registryRead,expiresAt,referenceRaw:"200",tickSize:"10",priceRaw:Date.parse(expiresAt)>time ? null : conflict ? "201":"200"};
    });
  }}));
  try {
    await f.wallet.approve();
    async function change(predictPreparation:object,confirmAt = time) {
      const card = await f.create({predictPreparation});
      time = confirmAt;
      const {operationId} = card.snapshot.data as SettingsView;
      expect((await f.act(card,{action:"settings_confirm_predict_preparation",operationId})).error).toBeUndefined();
      return operationId;
    }
    const preparationId = await change(start);
    await change({kind:"stop",preparationId,revision:1},370000n);
    await change({kind:"update",preparationId,revision:2,allowanceRaw:"12300000"});
    const read = (check:boolean,before?:string) => reads.call(check ? "session_check_predict_rounds":"read_list_predict_rounds",
      {preparationId,...(before ? {before} : {})});
    const guidance = {canAnswer:expect.arrayContaining([expect.stringContaining("terminal returns before parking"),
      expect.stringContaining("outstandingRiskRaw includes parked funds"),expect.stringContaining("requestProgress")])};
    expect((await read(true)).structuredContent).toMatchObject({data:{userAnswerUse:guidance,report:{preparation:{status:"stopped",revision:3},
      capacityRaw:"12300000",historyCheck:{source:"incomplete",persistence:"saved",unavailable:[at(4)]},rounds:[
        {coverage:"partial",participation:"unknown"},{market:{kind:"absent"},participation:"unknown"},
        {market:{kind:"longer"},participation:"unknown"},{market:null,participation:"unknown"},
        {expiresAt:at(3),outcome:"DOWN",coverage:"whole",participation:"none"},{coverage:"partial",participation:"unknown"}
      ]}}});
    conflict = true;
    expect((await read(true)).structuredContent).toMatchObject({data:{report:{historyCheck:{persistence:"not_saved"}}}});
    expect((await read(false)).structuredContent).toMatchObject({data:{report:{rounds:expect.arrayContaining([
      expect.objectContaining({expiresAt:at(3),outcome:"DOWN"})])}}});
    time = 610000n; conflict = false;
    await change({kind:"resume",preparationId,revision:3});
    time = 1250000n;
    expect((await read(true)).structuredContent).toMatchObject({data:{report:{nextBefore:at(12),historyCheck:{boundary:"saved"}}}});
    expect((await read(false,at(12))).structuredContent).toMatchObject({data:{report:{rounds:[
      {expiresAt:at(11),coverage:"partial"},{expiresAt:at(7)},{expiresAt:at(6)},{expiresAt:at(5)},{expiresAt:at(4)},{expiresAt:at(3)},{expiresAt:at(2)}]}}});
    unavailable = true;
    await change({kind:"end",preparationId,revision:4},1430000n);
    expect((await read(false)).structuredContent).toMatchObject({data:{userAnswerUse:guidance,report:{preparation:{status:"ended"},
      intervals:[{lastStamp:{ledgerMs:"370000"}},{lastStamp:{ledgerMs:"1250000"}}]}}});
    await expect(change({kind:"resume",preparationId,revision:5})).rejects.toThrow("historical");
    const backup = f.wallet.run(() => f.localData.exportLocalDataSync());
    const validate = () => validateBackupBytes(Buffer.from(JSON.stringify(backup)),validateSupportedAdapterLifecycle);
    expect(validate().data.predictIntervals).toHaveLength(2);
    backup.data.predictIntervals[1]!.revision = 2;
    expect(validate).toThrow();
    expect(f.wallet.sign).not.toHaveBeenCalled();
  } finally { await reads.close(); await f.close(); }
});

it("transfers a browser challenge through the scoped Settings control and revokes access on an interrupted observation",async () => {
  const f = await settingsWorkflowFixture(), w = f.wallet;
  const root = installCardDocument();
  const panel = Object.assign(root,{
    showModal() { root.open = true; },
    close() { root.open = false; }
  });
  const open = new Element("button");
  const doc = Object.assign(new EventTarget(),document,{hidden:false});
  vi.stubGlobal("document",doc);
  let refresh!:()=>Promise<void>;
  vi.stubGlobal("window",Object.assign(new EventTarget(),{
    setTimeout(run:()=>Promise<void>,delay:number) { if (delay === PREDICT_POLL_MS) refresh = run; },
    clearTimeout() {}
  }));
  const handler = createReviewRequestHandler({ logger:{info(){},warn(){},error(){}},predict:{url:"http://127.0.0.1:9080/predict",
    read:async () => {throw Error("unexpected public read");},
    saved:(proof,page) => w.run(() => w.activity.predictRounds.readPrivate(proof,page,w.workflow)) }});
  const get = vi.fn(async (url:string,input:RequestInit) => {
    const headers = new Headers();
    let status = 0, data = "";
    await handler({url,method:"GET",headers:{host:"127.0.0.1:9080",...input.headers}} as IncomingMessage,{
      setHeader:(name:string,value:string) => headers.set(name,value),
      writeHead:(value:number) => {status=value;},end:(body:string) => {data=body;}
    } as unknown as ServerResponse);
    return new Response(data,{status,headers});
  });
  vi.stubGlobal("fetch",get);
  try {
    await w.approve();
    const games = mountGames(open as unknown as HTMLElement,panel as unknown as HTMLDialogElement,
      {changed:()=>{},eligible:()=>true});
    const {select} = games;
    const click = (label:string) => panel.querySelectorAll("button").find(b => b.textContent === label)!.click();
    open.click();
    await vi.waitFor(() => expect(panel.querySelectorAll("textarea")).toHaveLength(2));
    const [chat,code] = panel.querySelectorAll("textarea");
    expect(chat!.value).not.toContain(code!.value);
    click("Reload saved results");
    await vi.waitFor(() => expect(panel.textContent).toContain("No access yet"));
    const card = await f.create({predictView:true});
    const act = vi.fn();
    const rendered = settingsRenderer.controls(card.snapshot,act,undefined,undefined,undefined);
    const controls = rendered.node as unknown as Element, field = controls.querySelector("input")!;
    expect(controls.textContent).toMatch(/strategy instructions.*AI discretion.*decisions and reasons/);
    field.value = code!.value;
    field.dispatchEvent(new Event("input"));
    controls.querySelectorAll("button").find(b => b.textContent === "Allow reading games")!.click();
    const confirmed = await f.act(card,act.mock.calls[0]![0]);
    expect(confirmed.error).toBeUndefined();
    expect(JSON.stringify(confirmed)).not.toContain(code!.value);
    rendered.dispose?.();
    click("Reload saved results");
    await vi.waitFor(() => expect(panel.textContent).toContain(w.account));
    const [url,input] = get.mock.calls.at(-1)!;
    expect(url).toBe("/api/predict/games");
    expect(input).toMatchObject({credentials:"omit",redirect:"error",cache:"no-store"});
    expect((await get(url,input)).headers.get("cache-control")).toBe("no-store");
    expect((await get(url,{...input,headers:{...input.headers,"x-sui-predict-view":code!.value}})).status).toBe(403);
    expect((await get(url+"?game=1",input)).status).toBe(403);
    expect((await get(url,{...input,headers:{...input.headers,cookie:"fixture"}})).status).toBe(403);
    panel.querySelectorAll("input").forEach((node,i) => {node.value = ["100","30","0"][i]!;});
    click("Start game");
    expect(panel.querySelector("textarea")!.value).toContain(JSON.stringify(start));
    const game = await f.create({predictPreparation:start});
    const {operationId} = game.snapshot.data as SettingsView;
    expect((await f.act(game,{action:"settings_confirm_predict_preparation",operationId})).error).toBeUndefined();
    click("Reload saved results");
    // Returning during the read must neither reopen the panel nor take focus.
    panel.close();
    open.focus();
    const gameButton = () => panel.querySelectorAll("button").find(b => b.textContent.includes("USDC allowed loss"));
    await vi.waitFor(() => expect(gameButton()).toBeDefined());
    expect(panel.open).toBe(false);
    expect(document.activeElement).toBe(open);
    open.click();
    gameButton()!.click();
    await vi.waitFor(() => expect(panel.textContent).toContain("Remaining allowance"));
    panel.close();
    const choice = {marketId:"0x"+"a".repeat(64),expiresAt:at(2),referenceRaw:"45000000000000",budgetUsdc:"5",side:"DOWN"};
    const reads = get.mock.calls.length;
    select(choice);
    expect(panel.open).toBe(true);
    const tolerance = panel.querySelector("input")!;
    tolerance.value = "25";
    tolerance.focus();
    const update = await f.create({predictPreparation:{kind:"update",preparationId:operationId,revision:1,allowanceRaw:"20000000"}});
    expect((await f.act(update,{action:"settings_confirm_predict_preparation",operationId:(update.snapshot.data as SettingsView).operationId})).error).toBeUndefined();
    await refresh();
    expect(games.current?.preparation.revision).toBe(2);
    expect(document.activeElement).toBe(tolerance);
    expect(tolerance.value).toBe("25");
    expect(tolerance.readOnly).toBe(true);
    expect(panel.textContent).toContain("draft is out of date");
    expect(panel.querySelectorAll("button").find(b=>b.textContent==="Stop game")!.disabled).toBe(true);
    click("Prepare review request");
    expect(panel.querySelector("textarea")).toBeUndefined();
    panel.close();
    select(choice);
    panel.querySelector("input")!.value = "25";
    click("Prepare review request");
    const request = panel.querySelector("textarea")!.value;
    expect(request).toMatch(/^action_start_review /);
    expect(JSON.parse(request.slice(request.indexOf(" "))).intent).toEqual({
      type:"predict_order",preparationId:operationId,revision:2,...choice,slippageBps:25
    });
    expect(get.mock.calls).toHaveLength(reads+1);
    const stop = await f.create({predictPreparation:{kind:"stop",preparationId:operationId,revision:2}});
    expect((await f.act(stop,{action:"settings_confirm_predict_preparation",operationId:(stop.snapshot.data as SettingsView).operationId})).error).toBeUndefined();
    await refresh();
    expect(panel.querySelector("textarea")!.value).toBe(request);
    expect(panel.textContent).toContain("Do not send");
    expect(panel.querySelectorAll("button").find(b=>b.textContent==="Copy request")!.disabled).toBe(true);
    panel.close();
    select(choice);
    expect(panel.open).toBe(false);
    doc.hidden = true; doc.dispatchEvent(new Event("visibilitychange"));
    expect(games.current).toBeUndefined();
    expect(panel.textContent).not.toContain(w.account);
    expect(panel.querySelectorAll("textarea")).toHaveLength(0);
    const snapshot = w.runtime.snapshot()!;
    const missing = {...snapshot,sequence:snapshot.sequence+1,sessions:snapshot.sessions.map(s => ({...s,status:"absent" as const}))};
    w.run(() => f.records.db.exec("CREATE TEMP TRIGGER refuse_change BEFORE UPDATE ON live_wallet_connections BEGIN SELECT RAISE(ABORT,'interrupted write'); END"));
    expect(() => w.run(() => w.records.applyWalletObservation(missing,snapshot,false))).toThrow("interrupted write");
    w.run(() => f.records.db.exec("DROP TRIGGER refuse_change"));
    expect(w.run(() => w.records.currentConnection()?.connection.status)).toBe("connected");
    expect((await get(url,input)).status).toBe(403);
    doc.hidden = false; doc.dispatchEvent(new Event("visibilitychange"));
    await vi.waitFor(() => expect(panel.textContent).toContain("Private access unavailable"));
    select(choice);
    expect(panel.open).toBe(false);
    expect(panel.querySelectorAll("textarea")).toHaveLength(0);
    open.click();
    click("Hide my games");
    expect(panel.open).toBe(false);
    expect(w.sign).not.toHaveBeenCalled();
  } finally { window.dispatchEvent(new Event("pagehide")); vi.unstubAllGlobals(); await f.close(); }
});

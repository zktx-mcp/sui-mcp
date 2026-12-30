import { signedRawToDisplay, suiAmount, shortHex } from "../../review-app/src/format.js";
import { parseDisplayAmountToRaw } from "../core/read/coinMetadata.js";
import { parseRawU64 } from "../core/numeric/rawU64.js";
import { predictDeployment } from "../core/read/predictDeployment.js";
import { PREDICT_GAMES, PREDICT_HEADER, PREDICT_PROOF, PREDICT_SELECTION, PREDICT_BUDGET_SYNTAX, PREDICT_POLL_MS, type PredictObservation } from "../core/read/predictObservation.js";
import type { RoundReport, SavedGames, SavedPage } from "../core/session/predictRounds.js";

const hex = (bytes:Uint8Array) => Array.from(bytes,b => b.toString(16).padStart(2,"0")).join("");
const usdc = (value:string|null) => value === null ? "unconfirmed" : signedRawToDisplay(value,predictDeployment.quoteCoinDecimals);
const usd = (value:string|null) => value === null ? "pending" : "$"+signedRawToDisplay(value,predictDeployment.referenceDecimals);
function element<K extends keyof HTMLElementTagNameMap>(tag:K,text = "") {
  const node = document.createElement(tag);
  node.textContent = text;
  return node;
}
function button(text:string,run:()=>void) {
  const b = element("button",text);
  b.type = "button";
  b.addEventListener("click",run);
  return b;
}
function transfer(text:string,label:string,allowed?:()=>boolean) {
  const box = element("div"), field = element("textarea");
  field.readOnly = true;
  field.value = text;
  field.setAttribute("aria-label",label);
  const copy = button("Copy "+label,async () => {
    if (allowed && !allowed()) return;
    try { field.select(); await navigator.clipboard.writeText(text); copy.textContent = "Copied"; }
    catch { copy.textContent = "Select text and copy manually"; }
  });
  box.append(field,copy);
  return box;
}
function totals(summary:Pick<RoundReport,"confirmedNetRaw"|"outstandingRiskRaw"|"knownGasMist"|"missingGas">) {
  return element("p","Confirmed net "+usdc(summary.confirmedNetRaw)+" · Outstanding risk "+usdc(summary.outstandingRiskRaw)+
    " USDC · Recorded gas "+suiAmount(summary.knownGasMist)+(summary.missingGas ? " · Gas unavailable for "+summary.missingGas+" submitted" : ""));
}
export function attemptStatus(a:RoundReport["rounds"][number]["attempts"][number]) {
  const block = element("div");
  const words = (s:string) => s.replaceAll("_"," ");
  block.append(element("strong",a.order.terms.selection.side+" · Recorded order "+words(a.order.status)),
    element("p","Recorded request "+words(a.requestStatus)+(a.requestProgress ? " · Current work "+words(a.requestProgress) : "")),
    element("p","Chain execution "+(a.executionStatus ? a.executionStatus+" · "+words(a.executionOrigin!) : "unconfirmed")));
  if (a.executionStatus && a.order.status === "not_submitted")
    block.append(element("p","The digest has a result. This attempt has no recorded submission, payment or gas attribution."));
  if (a.reason) block.append(element("p","Request reason · "+a.reason));
  if (a.lastObservation) block.append(element("p","Last saved node observation · "+words(a.lastObservation.kind)+" · "+a.lastObservation.observedAt));
  if (a.lookupFailure) block.append(element("p","Last saved lookup failure · "+words(a.lookupFailure.reason)+" · "+a.lookupFailure.failedAt));
  if (a.lookupIssue) block.append(element("p",a.lookupIssue));
  else if (a.requestProgress === "settlement_pending")
    block.append(element("p","The request ended locally and its result still needs to be saved. Check request status."));
  return block;
}
function details(title:string,...lines:string[]) {
  const block = element("details");
  block.append(element("summary",title),...lines.map(line => element("p",line)));
  return block;
}
function budgetForm(change:(v:object)=>void,p?:RoundReport["preparation"]) {
  const form = element("div");
  function amount(label:string,raw?:string) {
    const field = element("input"), caption = element("label",label+" · USDC");
    field.inputMode = "decimal"; field.autocomplete = "off";
    if (raw !== undefined) field.value = usdc(raw);
    caption.append(field); form.append(caption);
    return () => {
      if (!PREDICT_BUDGET_SYNTAX.test(field.value)) throw Error();
      return String(parseRawU64(parseDisplayAmountToRaw(field.value,predictDeployment.quoteCoinDecimals),"USDC"));
    };
  }
  const principal = p ? () => p.principalRaw : amount("Starting principal");
  const allowance = amount("Allowed loss",p?.allowanceRaw), retained = amount("Retain in Predict account",p?.retainedRaw);
  const error = element("p"); error.setAttribute("role","alert");
  form.append(button(p ? "Change budget" : "Start game",() => {
    try {
      const principalRaw = principal(), allowanceRaw = allowance(), retainedRaw = retained();
      if (!BigInt(principalRaw) || BigInt(allowanceRaw)>BigInt(principalRaw)) throw Error();
      error.textContent = "";
      change({ ...(p ? {kind:"update",preparationId:p.preparationId,revision:p.revision} : {kind:"start",principalRaw}),allowanceRaw,retainedRaw });
    } catch { error.textContent = "Enter all three amounts with up to six decimal places. Principal must be positive and cover the allowed loss."; }
  }),error);
  return form;
}

type Selection = {marketId:string; expiresAt:string; referenceRaw:string; budgetUsdc:string; side:string};
type Game = RoundReport["preparation"];
type Draft = {game:Game; choice?:Selection};
type CurrentGame = Pick<RoundReport,"preparation"|"rounds">;

// A page's totals include off-page attempts. Only the reconciled attempts
// themselves can identify recorded fills, including earlier game revisions.
export function recordedPosition(game:CurrentGame|undefined,market:PredictObservation["current"]) {
  const reference = market?.referencePriceUsd;
  if (!game || !market || !reference || market.settlement !== "unsettled") return;
  const round = game.rounds.find(r => r.expiresAt === market.expiresAt);
  if (!round || round.market && (round.market.kind !== "market" || round.market.marketId !== market.marketId ||
      round.market.referenceRaw !== reference.raw)) return {text:"This round unverified"};
  const attempts = round.attempts.filter(({order}) => {
    const s = order.terms.selection;
    return s.preparationId === game.preparation.preparationId && s.marketId === market.marketId &&
      s.expiresAt === market.expiresAt && s.referenceRaw === reference.raw;
  });
  if (round.outcome || attempts.some(({order}) => order.evidence.settlement)) return {text:"Settlement recorded · Check games"};
  const fills = attempts.filter(({order}) => order.status === "filled");
  const sides = new Set(fills.map(a => a.order.terms.selection.side));
  const side = (["UP","DOWN"] as const).filter(s => sides.has(s)).join("/");
  const pending = attempts.filter(({order}) => ["approval_pending","execution_unknown","enqueue_unconfirmed","queued"].includes(order.status));
  const label = (fills.length ? "Saved "+side+(fills.length > 1 ? " fills" : " fill") : "Fills unverified")+
    (pending.length ? " + pending" : "");
  if (round.moreAttempts || round.attemptCount !== attempts.length) return {text:"Partial history · "+label};
  if (!fills.length) {
    const states = new Set((pending.length ? pending : attempts).map(a => a.order.status));
    const status = [...states][0];
    return {text:states.size > 1 ? "Mixed attempts · Check games" : status ? "Recorded · "+status.replaceAll("_"," ") :
      round.participation === "none" ? "No participation" : "This round unverified"};
  }
  return {text:label,side,key:fills.map(a => a.attemptId).join("/")};
}

export function mountGames(open:HTMLElement,panel:HTMLDialogElement,
  market:{changed:()=>void; eligible:(choice:Selection)=>boolean}) {
  let challengeState: "idle" | "preparing" | "failed" | {verifier:string} = "idle";
  let generation = 0, expires = 0, nextRefresh = 0;
  let timer:number|undefined, deadline:number|undefined;
  let page:SavedPage = {gameOffset:0};
  let reading:AbortController|undefined;
  let current:CurrentGame|undefined;
  let draft:Draft|undefined;
  let updateControls:(()=>void)|undefined;
  const changed = element("p"), expired = element("p");
  changed.setAttribute("role","status");
  expired.setAttribute("role","alert");
  const body = element("div"), message = element("p"), proposal = element("div");
  const hide = button("Hide my games",() => clearViewing());
  const reload = button("Reload saved results",() => void load(page));
  const retry = button("New browser challenge",() => void challenge());
  const content = element("div");
  content.className = "content";
  content.tabIndex = 0;
  message.setAttribute("role","status");
  proposal.setAttribute("role","status");
  content.append(hide,reload,retry,message,changed,expired,proposal,body);
  panel.append(content);
  const focus = (node:HTMLElement) => {
    if (!panel.open || document.hidden) return;
    node.tabIndex = -1;
    node.focus();
  };
  function clearDraft() {
    draft = undefined;
    expired.textContent = "";
    proposal.replaceChildren();
  }
  function clear() {
    generation++;
    reading?.abort();
    window.clearTimeout(timer);
    nextRefresh = 0;
    current = undefined;
    updateControls = undefined;
    open.textContent = "Show my games";
    clearDraft();
    body.replaceChildren(); message.textContent = changed.textContent = "";
    market.changed();
  }
  // Back and Escape dismiss only the dialog. Hide and loss of access also
  // discard the verifier, the selected game and outstanding read results.
  function clearViewing(reason = "") {
    clear();
    window.clearTimeout(deadline);
    expires = 0; page = {gameOffset:0};
    challengeState = reason ? "failed" : "idle";
    reload.hidden = true;
    retry.hidden = !reason;
    open.textContent = reason ? "Games · Access lost" : "Show my games";
    message.textContent = reason;
    if (reason) focus(message);
    else panel.close();
  }
  open.addEventListener("click",() => {
    panel.showModal();
    if (challengeState === "idle") void challenge();
  });
  async function challenge() {
    clear();
    challengeState = "preparing";
    retry.hidden = reload.hidden = true;
    open.textContent = "Show my games";
    message.textContent = "Preparing browser challenge…";
    const id = generation;
    try {
      const secret = hex(crypto.getRandomValues(new Uint8Array(32)));
      const hash = await crypto.subtle.digest("SHA-256",new TextEncoder().encode(secret));
      if (document.hidden || id !== generation) return;
      challengeState = {verifier:secret};
      reload.hidden = false;
      message.textContent = "Use your existing WalletConnect connection and saved Sui address. Open the viewing card in chat. Paste the challenge directly into Settings, confirm the account and deadline there, then reload saved results.";
      body.append(transfer('Open settings_create_local_settings_session {"predictView":true}',"chat request"),
        element("h3","For your Settings card only"),transfer(hex(new Uint8Array(hash)),"browser challenge"),
        element("p","Keep the challenge out of chat. If your Host cannot open Settings, public market observation remains available."));
      focus(message);
    } catch {
      if (generation === id) clearViewing("Private viewing requires Web Crypto. Public observation is still available.");
    }
  }

  function sameGame(p:Game) {
    const now = current?.preparation;
    return expires > Date.now() && !document.hidden && now?.preparationId === p.preparationId &&
      now.revision === p.revision && now.status === p.status;
  }
  // A stale draft stays readable. Only a new choice can replace its binding.
  function checkDraft() {
    if (expires <= Date.now() || document.hidden || expired.textContent) return false;
    if (!draft) return true;
    if (!sameGame(draft.game))
      expired.textContent = "Game changed. This draft is out of date. Reload saved results and choose again.";
    else if (draft.choice && !market.eligible(draft.choice))
      expired.textContent = "Pricing for this selection is no longer verified. Choose again in an open pricing window.";
    else return true;
    const heading = proposal.querySelector("strong");
    if (heading) heading.textContent = "Outdated request · Do not send";
    const input = proposal.querySelector("input");
    if (input) input.readOnly = true;
    proposal.querySelectorAll<HTMLButtonElement|HTMLTextAreaElement>("button,textarea").forEach(node => node.disabled = true);
    return false;
  }
  function request(tool:string,input:object,binding?:Draft) {
    if (expires <= Date.now() || document.hidden) return;
    clearDraft();
    draft = binding;
    proposal.replaceChildren(element("strong","Pending · Copy this request to chat"),
      transfer(tool+" "+JSON.stringify(input),"request",checkDraft),
      element("p","No action was sent. Confirm game changes in Settings. A new order requires a separate Review and wallet approval. Reload saved results to check the outcome."));
    focus(proposal);
  }
  function change(predictPreparation:object,game?:Game) {
    if (game && !sameGame(game)) return;
    request("settings_create_local_settings_session",{predictPreparation},game ? {game} : undefined);
  }
  function list(data:SavedGames,offset:number) {
    const size = data.pageSize!;
    body.append(element("h2","My games"));
    if (!data.games?.length) body.append(element("p","No saved games on this page."));
    for (const game of data.games ?? []) {
      body.append(button((game.imported ? "Imported · " : "")+game.status+" · "+game.updatedAt+" · "+shortHex(game.preparationId)+
        " · "+usdc(game.allowanceRaw)+" USDC allowed loss",() => void load({preparationId:game.preparationId})));
    }
    if (offset) body.append(button("Newer games",() => void load({gameOffset:Math.max(0,offset-size)})));
    if (data.games?.length === size) body.append(button("Older games",() => void load({gameOffset:offset+size})));
    body.append(element("h3","New game"),budgetForm(change));
  }
  function report(r:RoundReport,historyPage:Extract<SavedPage,{preparationId:string}>) {
    const p = r.preparation, {preparationId,revision} = p;
    const {attemptOffset:offset = 0,before} = historyPage;
    const history = {preparationId,...(before ? {before} : {})};
    body.append(button("All games",() => void load({gameOffset:0})),
      element("h2",(r.imported ? "Imported history · " : "")+p.status+" · Revision "+revision),
      element("p","Game "+preparationId+" · Saved results read "+r.observedAt),
      element("strong","Remaining allowance "+usdc(r.capacityRaw)+" USDC"),totals(r),
      element("p","Principal "+usdc(p.principalRaw)+" · Allowed loss "+usdc(p.allowanceRaw)+" · Retain "+usdc(p.retainedRaw)+" USDC. Available funds require a separate funds check."),
      details("Open revisions · observed ledger bounds","The last observation can precede stopping or ending. Missing coverage leaves participation unknown unless an order was confirmed.",...r.intervals.map(i => "Revision "+i.revision+" · "+(i.firstStamp && i.lastStamp ?
        [i.firstStamp,i.lastStamp].map(s => new Date(Number(s.ledgerMs)).toISOString()+" at checkpoint "+s.checkpoint).join(" to ") : "unverified"))));
    if (!r.imported && p.status !== "ended") {
      const controls = element("div");
      const edit = details("Edit budget"); edit.append(budgetForm(value => change(value,p),p));
      controls.append(edit,button(p.status === "open" ? "Stop game" : "Resume game",() => change({kind:p.status === "open" ? "stop":"resume",preparationId,revision},p)),
        button("End game permanently",() => change({kind:"end",preparationId,revision},p)),
        element("p","Changes stop pending approvals. Submitted orders continue. Stopping allows a later resume. Ending is permanent. Neither withdraws funds."));
      const guide = element("p","Choose Back to round and select UP or DOWN to prepare a review for this game. Hide my games clears viewing access.");
      controls.append(guide);
      body.append(controls);
      updateControls = () => {
        const valid = sameGame(p);
        controls.querySelectorAll("button").forEach(b => b.disabled = !valid);
        guide.hidden = !valid || p.status !== "open";
        const now = current?.preparation;
        const notice = valid ? "" : (now ? "Game "+now.status+" · Revision "+now.revision : "Game unavailable")+
          ". Reload saved results before changing this game.";
        if (changed.textContent !== notice) changed.textContent = notice;
      };
    }
    if (p.rules) {
      const limit = (value:string|null) => value===null ? "No extra limit" : usdc(value)+" USDC";
      body.append(element("p","Per order "+limit(p.rules.orderLimitRaw)+" · Per round "+limit(p.rules.roundLimitRaw)));
      const s = p.rules.strategy;
      if (s) body.append(element("p","Saved strategy · "+s.instructions),element("p","AI discretion · "+s.discretion),
        element("p","Winning payout tolerance · "+(s.slippageBps===null ? "AI chooses" : s.slippageBps/100+"%")));
    }
    body.append(element("h3","BTC rounds · UTC"),element("p","Amounts in USDC across all attempts. Confirmed net includes terminal returns before parking. Outstanding risk includes parked funds. Received excludes them. A win alone does not establish payment."));
    if (!r.imported) {
      const range = before ? "up to ten rounds before "+before : "the latest ten slots at check time";
      body.append(element("p","Check "+range+". Check each order separately for payment."),
        button("Check round history",() => request("session_check_predict_rounds",history)));
    }
    const check = r.historyCheck;
    body.append(element("p",check ? "Last history check "+check.checkedAt+" · Boundary "+check.boundary+" · Markets "+check.source+
      " · Storage "+check.persistence+" · "+(check.expiries.join(", ") || "No slots")+(check.unavailable.length ? " · Unavailable "+check.unavailable.join(", ") : "") :
      "Saved evidence only. Fresh check unconfirmed."));
    if (!r.rounds.length) body.append(element("p","No recorded attempts or verified time range on this page. Participation unknown."));
    for (const round of r.rounds) {
      const card = element("article"), m = round.market;
      card.append(element("small",round.expiresAt),element("h3",m?.kind === "market" ? (round.outcome ?? "Outcome pending")+" · Reference "+usd(m.referenceRaw)+" · Settlement "+usd(m.priceRaw)
        : m?.kind === "longer" ? "Longer market" : m?.kind === "absent" ? "No registered market at observation" : "Market unverified"),
        element("p","Participation "+round.participation+" · Coverage "+round.coverage+" · "+round.attemptCount+" attempts"),totals(round));
      const d = round.decision;
      if (d) {
        const s = d.selection;
        card.append(element("p","Strategy v"+d.revision+" · "+d.choice.kind+" · "+(d.ended ?? d.entry)+
          ("reason" in d.choice ? " · "+d.choice.reason : "")+" · observed "+d.observation.observedAt));
        if (s && d.choice.kind==="review") card.append(element("p",s.side+" · up to "+usdc(s.budgetRaw)+
          " USDC · tolerance "+s.slippageBps/100+"% · deadline "+d.deadline+" · Review "+d.choice.reviewSessionId));
      }
      if (m) card.append(element("p",(m.kind === "market" ? m.marketId+" · ":"")+"Checkpoint "+m.checkpoint));
      if (m?.registryRead) card.append(element("p","Registry observed "+new Date(Number(m.registryRead.start.ledgerMs)).toISOString()+
        " to "+new Date(Number(m.registryRead.endLedgerMs)).toISOString()));
      for (const a of round.attempts) {
        const {order:o,check:c,reviewSessionId,attemptId} = a, e = o.evidence;
        const row = element("section");
        row.append(attemptStatus(a));
        if (o.won !== null) row.append(element("p",o.won ? "Direction matched settlement" : "Direction missed settlement"));
        row.append(element("p","Total cost "+usdc(a.totalCostRaw)+" · Received "+usdc(a.receivedRaw)+" · Payout "+usdc(o.payoutRaw)+" · Parked "+usdc(o.parkedRaw)),
          element("p","Confirmed net "+usdc(o.confirmedNetRaw)+" · Risk "+usdc(o.outstandingRiskRaw)+" · Gas "+(a.gasMist === null ? "unavailable":suiAmount(a.gasMist))),
          details("Attempt "+attemptId,"Review "+reviewSessionId,"Digest "+a.transactionDigest,
            "Budget "+usdc(o.terms.selection.budgetRaw)+" · Debit "+usdc(o.escrowDebitRaw)+" · Retained fee "+usdc(o.retainedFeeRaw)+" · Change "+usdc(o.changeRaw)+" · Refund "+usdc(o.refundRaw),
            "Click "+(e.clientClickAt ?? "unknown")+" · Signing requested "+(e.signingRequestedAt ?? "unknown")+" · Wallet response "+(e.walletRespondedAt ?? "unknown"),
            "Enqueued "+(e.enqueue ? new Date(Number(e.enqueue.placedAtMs)).toISOString()+" · Record "+e.enqueue.recordId : "unconfirmed")+
            " · Queue through "+(e.throughCheckpoint ?? "unknown")+" · Observed tip "+(e.observedTip ?? "unknown")),
          element("p",c ? "Check "+c.checkedAt+" · Receipt "+c.receipt+(c.observation ? " · "+Object.entries(c.observation).map(([k,v]) => k+" "+v).join(" · ") : "") : "Fresh order check unconfirmed"));
        if (a.requestProgress === "settlement_pending" || a.lookupIssue)
          row.append(button("Check request status",() => request("session_get_review_status",{reviewSessionId})));
        else if (a.canCheckResult) row.append(button("Check this order",() => request("session_get_execution_result",{reviewSessionId,attemptId})));
        card.append(row);
      }
      body.append(card);
    }
    if (offset) body.append(button("First attempts",() => void load(history)));
    if (r.rounds.some(s => s.moreAttempts)) body.append(button("More attempts",() => void load({...history,attemptOffset:offset+r.pageSize})));
    if (before) body.append(button("Latest rounds",() => void load({preparationId})));
    if (r.nextBefore) body.append(button("Older rounds",() => void load({preparationId,before:r.nextBefore!})));
  }

  // Use the private refresh slot for the selected game's first page. History
  // offsets belong to the dialog alone. Background reads never rebuild it.
  function refresh() {
    return load(current ? {preparationId:current.preparation.preparationId} : {permission:true},true);
  }
  async function load(next:SavedPage,background = false) {
    if (typeof challengeState !== "object" || document.hidden) return;
    const {verifier} = challengeState;
    if (!background) {
      const priorId = "preparationId" in page ? page.preparationId : undefined;
      if (priorId !== ("preparationId" in next ? next.preparationId : undefined)) clear();
      page = next;
    }
    window.clearTimeout(timer);
    reading?.abort();
    reading = new AbortController();
    const id = ++generation;
    try {
      const response = await fetch(PREDICT_GAMES,{headers:{[PREDICT_HEADER]:"1",[PREDICT_PROOF]:verifier,[PREDICT_SELECTION]:JSON.stringify(next)},
        credentials:"omit",redirect:"error",cache:"no-store",signal:AbortSignal.any([reading.signal,AbortSignal.timeout(5000)])});
      if (!response.ok) throw Error();
      const data:SavedGames = await response.json();
      if (document.hidden || generation !== id) return;
      expires = Date.parse(data.expiresAt);
      if (!(expires > Date.now())) return clearViewing("Viewing expired. Open a new viewing card.");
      const history = "preparationId" in next && !!(next.before || next.attemptOffset);
      if ("preparationId" in next) {
        const r = data.report;
        if (r && (r.preparation.preparationId !== next.preparationId || r.preparation.account !== data.account)) throw Error();
        current = r && !r.imported ? {
          preparation:r.preparation, rounds:history ? current?.rounds ?? [] : r.rounds
        } : undefined;
        const label = current ? "Games · "+current.preparation.status : "Show my games";
        if (open.textContent !== label) open.textContent = label;
      }
      if (!background && !("permission" in next)) {
        updateControls = undefined;
        changed.textContent = "";
        body.replaceChildren();
        message.textContent = "Saved games for "+data.account+" · Viewing until "+data.expiresAt+". Closing the screen leaves games and submitted orders unchanged. Screen closure does not establish chat termination or message delivery.";
        if ("gameOffset" in next) {
          clearDraft();
          list(data,next.gameOffset);
        }
        else if (data.report) report(data.report,next);
        else body.append(element("p","Game unavailable."),button("All games",() => void load({gameOffset:0})));
        focus(message);
      }
      updateControls?.();
      checkDraft();
      if ("preparationId" in next) market.changed();
      window.clearTimeout(deadline);
      deadline = window.setTimeout(() => clearViewing("Viewing expired. Open a new viewing card."),Math.max(0,expires-Date.now()));
      // Browsing earlier pages cannot postpone the next current report.
      const now = performance.now();
      if (!history) nextRefresh = now + PREDICT_POLL_MS;
      timer = window.setTimeout(refresh,history ? Math.max(0,nextRefresh-now) : PREDICT_POLL_MS);
    } catch {
      if (generation !== id) return;
      if (expires) clearViewing("Private access unavailable. Check WalletConnect and authorize this screen again.");
      else message.textContent = "No access yet. Confirm this challenge in Settings, check your connection and retry.";
    }
  }
  document.addEventListener("visibilitychange",() => {
    if (document.hidden) {
      if (expires) clear();
      else if (challengeState === "preparing") clearViewing();
      else generation++;
    } else if (expires) void load(page);
  });
  window.addEventListener?.("pagehide",() => clearViewing());
  function select(choice:Selection) {
    const game = current?.preparation;
    if (!game || game.status !== "open" || !sameGame(game) || !market.eligible(choice)) return;
    const {preparationId,revision} = game;
    clearDraft();
    const binding = {game,choice};
    draft = binding;
    const label = element("label","Winning payout slippage · basis points (0–9999)");
    const input = element("input"); input.inputMode = "numeric"; label.append(input);
    const warning = element("p");
    warning.setAttribute("role","alert");
    proposal.replaceChildren(element("h3",choice.side+" · "+choice.budgetUsdc+" USDC · "+choice.expiresAt),
      element("p","Game "+shortHex(preparationId)+" · Revision "+revision),label,
      button("Prepare review request",() => {
        if (draft !== binding || !checkDraft()) return;
        if (!/^\d{1,4}$/.test(input.value)) { warning.textContent = "Enter a whole number from 0 to 9999."; return; }
        request("action_start_review",{intent:{type:"predict_order",preparationId,revision,...choice,slippageBps:Number(input.value)}},binding);
      }),warning);
    panel.showModal();
    focus(proposal);
    return true;
  }
  return {select,checkDraft,get current() { return expires > Date.now() && !document.hidden ? current : undefined; }};
}

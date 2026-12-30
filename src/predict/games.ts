import { signedRawToDisplay, suiAmount, shortHex } from "../../review-app/src/format.js";
import { parseDisplayAmountToRaw } from "../core/read/coinMetadata.js";
import { parseRawU64 } from "../core/numeric/rawU64.js";
import { predictDeployment } from "../core/read/predictDeployment.js";
import { PREDICT_GAMES, PREDICT_HEADER, PREDICT_PROOF, PREDICT_SELECTION, PREDICT_BUDGET_SYNTAX } from "../core/read/predictObservation.js";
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
function transfer(text:string,label:string) {
  const box = element("div"), field = element("textarea");
  field.readOnly = true;
  field.value = text;
  field.setAttribute("aria-label",label);
  const copy = button("Copy "+label,async () => {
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
export function mountGames(open:HTMLElement,panel:HTMLElement) {
  let verifier = "", generation = 0, authorized = false;
  let timer:number|undefined, deadline:number|undefined;
  let page:SavedPage = {gameOffset:0};
  const body = element("div"), message = element("p"), proposal = element("div");
  const hide = button("Hide my games",() => close());
  const reload = button("Reload saved results",() => void load(page));
  message.setAttribute("role","status");
  proposal.setAttribute("role","status");
  panel.append(hide,reload,message,proposal,body);
  const focus = (node:HTMLElement) => { node.tabIndex = -1; node.focus(); };
  function clear() {
    generation++;
    window.clearTimeout(timer);
    body.replaceChildren(); proposal.replaceChildren(); message.textContent = "";
  }
  function close(reason = "") {
    clear();
    window.clearTimeout(deadline);
    active = undefined; verifier = ""; authorized = false; page = {gameOffset:0};
    panel.hidden = !reason; open.hidden = false; reload.hidden = hide.hidden = true;
    message.textContent = reason;
    if (!document.hidden) open.focus();
  }
  open.addEventListener("click",async () => {
    clear();
    panel.hidden = open.hidden = false;
    const id = generation;
    try {
      const secret = hex(crypto.getRandomValues(new Uint8Array(32)));
      const hash = await crypto.subtle.digest("SHA-256",new TextEncoder().encode(secret));
      if (document.hidden || id !== generation) return;
      verifier = secret;
      open.hidden = true; reload.hidden = hide.hidden = false;
      message.textContent = "Use your existing WalletConnect connection and saved Sui address. Open the viewing card in chat. Paste the challenge directly into Settings, confirm the account and deadline there, then reload saved results.";
      body.append(transfer('Open settings_create_local_settings_session {"predictView":true}',"chat request"),
        element("h3","For your Settings card only"),transfer(hex(new Uint8Array(hash)),"browser challenge"),
        element("p","Keep the challenge out of chat. If your Host cannot open Settings, public market observation remains available."));
      focus(message);
    } catch { close("Private viewing requires Web Crypto. Public observation is still available."); }
  });

  function request(tool:string,input:object) {
    proposal.replaceChildren(element("strong","Pending · Copy this request to chat"),
      transfer(tool+" "+JSON.stringify(input),"request"),
      element("p","No action was sent. Confirm game changes in Settings. A new order requires a separate Review and wallet approval. Reload saved results to check the outcome."));
    focus(proposal);
  }
  const change = (predictPreparation:object) => request("settings_create_local_settings_session",{predictPreparation});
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
  function report(r:RoundReport,current:Extract<SavedPage,{preparationId:string}>) {
    const p = r.preparation, {preparationId,revision} = p;
    const offset = current.attemptOffset ?? 0;
    const history = {preparationId,...(current.before ? {before:current.before} : {})};
    body.append(button("All games",() => void load({gameOffset:0})),
      element("h2",(r.imported ? "Imported history · " : "")+p.status+" · Revision "+revision),
      element("p","Game "+preparationId+" · Saved results read "+r.observedAt),
      element("strong","Remaining allowance "+usdc(r.capacityRaw)+" USDC"),totals(r),
      element("p","Principal "+usdc(p.principalRaw)+" · Allowed loss "+usdc(p.allowanceRaw)+" · Retain "+usdc(p.retainedRaw)+" USDC. Available funds require a separate funds check."),
      details("Open revisions · observed ledger bounds","The last observation can precede stopping or ending. Missing coverage leaves participation unknown unless an order was confirmed.",...r.intervals.map(i => "Revision "+i.revision+" · "+(i.firstStamp && i.lastStamp ?
        [i.firstStamp,i.lastStamp].map(s => new Date(Number(s.ledgerMs)).toISOString()+" at checkpoint "+s.checkpoint).join(" to ") : "unverified"))));
    if (!r.imported && p.status !== "ended") {
      const edit = details("Edit budget"); edit.append(budgetForm(change,p));
      body.append(edit,button(p.status === "open" ? "Stop game" : "Resume game",() => change({kind:p.status === "open" ? "stop":"resume",preparationId,revision})),
        button("End game permanently",() => change({kind:"end",preparationId,revision})),
        element("p","Changes stop pending approvals. Submitted orders continue. Stopping allows a later resume. Ending is permanent. Neither withdraws funds."));
      if (p.status === "open") body.append(element("p","Select UP or DOWN in Compare outcomes to prepare a review for this game."));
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
      const range = current.before ? "up to ten rounds before "+current.before : "the latest ten slots at check time";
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
        row.append(attemptStatus(a),
          element("p","Total cost "+usdc(a.totalCostRaw)+" · Received "+usdc(a.receivedRaw)+" · Payout "+usdc(o.payoutRaw)+" · Parked "+usdc(o.parkedRaw)),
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
    if (current.before) body.append(button("Latest rounds",() => void load({preparationId})));
    if (r.nextBefore) body.append(button("Older rounds",() => void load({preparationId,before:r.nextBefore!})));
  }

  let active:RoundReport["preparation"]|undefined;
  async function load(next:SavedPage) {
    if (!verifier || document.hidden) return;
    const ping = "permission" in next;
    window.clearTimeout(timer);
    const id = ++generation;
    try {
      const response = await fetch(PREDICT_GAMES,{headers:{[PREDICT_HEADER]:"1",[PREDICT_PROOF]:verifier,[PREDICT_SELECTION]:JSON.stringify(next)},
        credentials:"omit",redirect:"error",cache:"no-store",signal:AbortSignal.timeout(5000)});
      if (!response.ok) throw Error();
      const data:SavedGames = await response.json();
      if (document.hidden || generation !== id) return;
      if (!ping) {
        page = next; authorized = true;
        active = undefined;
        proposal.replaceChildren(); body.replaceChildren();
        message.textContent = "Saved games for "+data.account+" · Viewing until "+data.expiresAt+". Closing the screen leaves games and submitted orders unchanged. Screen closure does not establish chat termination or message delivery.";
        if ("gameOffset" in next) list(data,next.gameOffset);
        else if (data.report) {
          if (!data.report.imported && data.report.preparation.status === "open") active = data.report.preparation;
          report(data.report,next);
        } else body.append(element("p","Game unavailable."),button("All games",() => void load({gameOffset:0})));
        focus(message);
      }
      window.clearTimeout(deadline);
      deadline = window.setTimeout(() => close("Viewing expired. Open a new viewing card."),Math.max(0,Date.parse(data.expiresAt)-Date.now()));
      timer = window.setTimeout(() => void load({permission:true}),3000);
    } catch {
      if (generation !== id) return;
      if (authorized) close("Private access unavailable. Check WalletConnect and authorize this screen again.");
      else message.textContent = "No access yet. Confirm this challenge in Settings, check your connection and retry.";
    }
  }
  document.addEventListener("visibilitychange",() => {
    if (document.hidden) {
      if (authorized) { active = undefined; clear(); }
      else generation++;
    } else if (authorized) void load(page);
  });
  window.addEventListener?.("pagehide",() => close());
  return (choice:Selection) => {
    if (!authorized || !active || document.hidden) return;
    const {preparationId,revision} = active;
    const label = element("label","Winning payout slippage · basis points (0–9999)");
    const input = element("input"); input.inputMode = "numeric"; label.append(input);
    const warning = element("p");
    proposal.replaceChildren(element("h3",choice.side+" · "+choice.budgetUsdc+" USDC · "+choice.expiresAt),label,
      button("Prepare review request",() => {
        if (!/^\d{1,4}$/.test(input.value)) { warning.textContent = "Enter a whole number from 0 to 9999."; return; }
        request("action_start_review",{intent:{type:"predict_order",preparationId,revision,...choice,slippageBps:Number(input.value)}});
      }),warning);
    focus(proposal);
  };
}

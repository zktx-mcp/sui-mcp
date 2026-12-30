import { SUI_MAINNET_WALLET_CHAIN, walletGrantAccount } from "./chainAccounts.js";
import { tokenMatchesHash } from "./localSession.js";
import type { WalletSnapshot } from "./walletRuntime.js";

type Viewing = { account:string; connectionId:string; expiresAt:string; topic:string; runId:string; ownerId:string;
  epoch:number; lifecycle:number; revision:number; challenge?:string };

// The same lifetime covers the pending Settings decision and the approved
// browser. No SQLite rollback, ready replay or new owner can restore it.
export class PredictViewing {
  private readonly entries = new Map<string,Viewing>();
  clear() { this.entries.clear(); }
  observe(snapshot: WalletSnapshot | undefined, now: Date) {
    for (const [id,v] of this.entries) {
      const session = snapshot?.sessions.find(s => s.topic === v.topic);
      if (!snapshot || snapshot.runId !== v.runId || session?.status !== "present" ||
          snapshot.sessions.some(s => s.topic !== v.topic && s.status !== "absent") ||
          session.lifecycleRevision !== v.lifecycle || session.grantRevisions[SUI_MAINNET_WALLET_CHAIN] !== v.revision ||
          !walletGrantAccount(session.session.grants,SUI_MAINNET_WALLET_CHAIN,v.account) ||
          Date.parse(session.session.expiresAt) <= now.getTime() || Date.parse(v.expiresAt) <= now.getTime()) this.entries.delete(id);
    }
  }
  begin(id:string, v:Viewing) { this.entries.set(id,v); }
  get(id:string) { return this.entries.get(id); }
  find(proof:string) {
    if (!/^[0-9a-f]{64}$/.test(proof)) return;
    for (const [id,v] of this.entries) if (v.challenge && tokenMatchesHash(v.challenge,proof)) return id;
    return undefined;
  }
}

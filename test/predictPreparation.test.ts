import { predictAccountIdentity } from "../src/core/read/predictAccountIdentity.js";
import { expect, it, vi } from "vitest";
import { deferred } from "./fixtures/walletWorkflow.js";
import { connectPredictReads, settingsWorkflowFixture } from "./fixtures/settingsWorkflow.js";
import type { SettingsView } from "../src/core/session/settingsOperation.js";
import { validateBackupBytes } from "../src/core/activity/localDataValidation.js";
import { validateSupportedAdapterLifecycle } from "../src/adapters/adapterLifecycleValidators.js";

it("confirms and revises one connected wallet's game, rejects a stale card, then retains the ended budget", async () => {
  const entered = deferred<void>(), released = deferred<void>();
  let hold = false;
  const funds = vi.fn(async (account: string) => {
    if (hold) { entered.resolve(); await released.promise; }
    return { ...predictAccountIdentity(account), wrapperStatus: "unavailable" as const, availableUsdc: null,
      walletUsdc: { raw: "37420001", display: "37.420001" }, walletGasSui: null, unexpiredGrants: null,
      sessionsAppAuthorized: null, coveredMarkets: null, coverage: "Fixture coverage", source: "Fixture balances",
      checkpointAtStart: "12", ledgerTimeAtStartMs: "100", ledgerTimeAtEndMs: "200" };
  });
  const f = await settingsWorkflowFixture();
  const reads = await connectPredictReads(f, funds);
  try {
    async function readBudget(id: string) {
      const result = await reads.call("read_list_predict_preparations", { preparationId: id });
      expect(result.isError).toBeFalsy();
      return result.structuredContent;
    }
    const { connection } = await f.wallet.approve();
    const start = await f.create({ predictPreparation: { kind: "start", retainedRaw: "0", principalRaw: "100000000", allowanceRaw: "30000000" } });
    const view = start.snapshot.data as SettingsView;
    const confirm = (card: typeof start) => f.act(card, { action: "settings_confirm_predict_preparation", operationId: (card.snapshot.data as SettingsView).operationId });
    const read = () => f.wallet.run(() => f.wallet.activity.listPredictPreparations(f.wallet.account));
    expect(read()).toEqual([]);
    expect(view.predictPreparation?.next).toMatchObject({ principalRaw: "100000000", allowanceRaw: "30000000" });
    expect((await f.act(start, { action: "settings_select", draft: { kind: "reset_local_data" } })).error).toBeDefined();
    const accepted = await confirm(start);
    expect(accepted.error).toBeUndefined();
    expect((accepted.snapshot.data as SettingsView).result?.message).toContain("70 USDC");
    expect((await confirm(start)).snapshot.data).toEqual(accepted.snapshot.data);
    expect(await readBudget(view.operationId)).toMatchObject({ data: { preparations: [{ historical: false,
      startingPrincipalUsdc: "100", allowedLossUsdc: "30", remainingBaselineUsdc: "70" }] } });
    const change = { preparationId: view.operationId, kind: "update", revision: 1, allowanceRaw: "20000000" };
    const edit = await f.create({ predictPreparation: change });
    const stale = await f.create({ predictPreparation: { ...change, allowanceRaw: "50000000" } });
    expect((edit.snapshot.data as SettingsView).predictPreparation?.previous?.allowanceRaw).toBe("30000000");
    expect((await confirm(edit)).error).toBeUndefined();
    expect((await confirm(stale)).error?.code).toBe("card_conflict");
    expect(await readBudget(view.operationId)).toMatchObject({ data: { preparations: [{ historical: false, allowedLossUsdc: "20", remainingBaselineUsdc: "80" }] } });
    const end = await f.create({ predictPreparation: { kind: "end", preparationId: view.operationId, revision: 2 } });
    expect((await confirm(end)).error).toBeUndefined();
    expect(await readBudget(view.operationId)).toMatchObject({ data: { preparations: [{ historical: true,
      preparation: { revision: 3, status: "ended", allowanceRaw: "20000000" } }] } });
    const exported = f.wallet.run(() => f.localData.exportLocalDataSync());
    expect(exported.data.predictPreparations[0]).toMatchObject({ preparationId: view.operationId, status: "ended" });
    expect(validateBackupBytes(Buffer.from(JSON.stringify(exported)), validateSupportedAdapterLifecycle).data.predictPreparations).toEqual(exported.data.predictPreparations);
    const control = await reads.call("read_get_predict_funds");
    expect(control.structuredContent).toMatchObject({ data: { observation: { account: f.wallet.account, walletUsdc: { display: "37.420001" } } } });
    hold = true;
    const inflight = reads.call("read_get_predict_funds");
    await entered.promise;
    const clear = await f.create();
    expect((await f.act(clear, { action: "settings_clear_read_address", operationId: (clear.snapshot.data as SettingsView).operationId,
      connectionId: connection.connectionId, account: f.wallet.account })).error).toBeUndefined();
    released.resolve();
    const denied = await inflight;
    expect(denied.isError).toBe(true);
    expect(JSON.stringify(denied.content)).toContain("active_account_not_set");
    expect(JSON.stringify(denied)).not.toContain("37.420001");
    for (const name of ["read_get_predict_funds", "read_list_predict_preparations"]) {
      expect((await reads.call(name)).isError).toBe(true);
    }
    expect(funds).toHaveBeenCalledTimes(2);
    const history = await reads.call("read_list_predict_preparations", {
      historicalAccount: f.wallet.account, preparationId: view.operationId });
    expect(history.structuredContent).toMatchObject({ data: { preparations: [{ historical: true, allowedLossUsdc: "20" }] } });
    expect(f.wallet.run(() => f.wallet.workflow.resolveReviewTarget())).toMatchObject({ status: "available", connectionId: connection.connectionId });
  } finally { await reads.close(); await f.close(); }
});

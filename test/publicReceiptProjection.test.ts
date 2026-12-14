import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { publicReceiptCardData } from "../src/core/read/readCardResult.js";
import { publicEffectsStatus, withPublicEffectsStatus } from "../src/core/action/suiChainReceiptMapping.js";

const digest = "7".repeat(44);
const failed = { success: false, errorKind: "MoveAbort", failedCommand: 2, errorMessage: "MoveAbort(...) in command 2" } as const;

describe("public receipt projection", () => {
  it("omits only the SDK free text from a failed effects status", () => {
    expect(publicEffectsStatus(failed)).toEqual({ success: false, errorKind: "MoveAbort", failedCommand: 2 });
    // Control: a status without free text is returned as is.
    const plain = { success: false, errorKind: "MoveAbort" } as const;
    expect(publicEffectsStatus(plain)).toBe(plain);
    expect(publicEffectsStatus({ success: true })).toEqual({ success: true });
  });

  it("projects an execution without changing the stored execution", () => {
    const stored = { transactionDigest: digest, chainReceipt: { txDigest: digest, effectsStatus: { ...failed } } };
    const projected = withPublicEffectsStatus(stored);
    expect(projected.chainReceipt.effectsStatus).not.toHaveProperty("errorMessage");
    expect(projected.chainReceipt.txDigest).toBe(digest);
    expect(stored.chainReceipt.effectsStatus.errorMessage).toBe(failed.errorMessage);
  });

  it.each([
    ["observed", { status: "observed", txDigest: digest, effectsStatus: { ...failed } }, (data: any) => data.effectsStatus],
    ["found", { status: "found", receipt: { txDigest: digest, effectsStatus: { ...failed } } }, (data: any) => data.receipt.effectsStatus]
  ])("projects a %s receipt card for its bound digest", (_kind, stored, status) => {
    const snapshot = structuredClone(stored);
    const projected = publicReceiptCardData(stored, digest);
    expect(status(projected)).toEqual({ success: false, errorKind: "MoveAbort", failedCommand: 2 });
    expect(stored).toEqual(snapshot);
    // A receipt for another transaction is not projected as this one.
    expect(() => publicReceiptCardData(stored, "8".repeat(44))).toThrow(/differs from the bound transaction/);
  });

  it("shows the structured failure facts that reach the Receipt view, as received", () => {
    const view = readFileSync(join(process.cwd(), "review-app/src/ui/chainReceiptView.ts"), "utf8");
    expect(view).toMatch(/effectsStatus\.errorKind !== undefined\)[^\n]*mono\(receipt\.effectsStatus\.errorKind\)/);
    expect(view).toMatch(/effectsStatus\.failedCommand !== undefined\)[^\n]*String\(receipt\.effectsStatus\.failedCommand\)/);
    expect(view).not.toMatch(/effectsStatus\.errorMessage/);
  });
});

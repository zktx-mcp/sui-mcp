import { describe, expect, it } from "vitest";
import { publicReceiptCardData } from "../src/core/read/readCardResult.js";
import { packageCallsFromTransaction, publicEffectsStatus, publicReceiptEvidence } from "../src/core/action/suiChainReceiptMapping.js";
import { SUI_CHAIN_RECEIPT_REQUIRED_INCLUDE, suiChainReceiptObservationSchema } from "../src/core/action/suiChainReceiptEvidence.js";
import { guardedSaleFixture } from "./fixtures/transactionMaterial.js";

// The condition, the failed commands and the call list come from one built sale.
const otherPackage = `0x${"3".repeat(64)}`;
const { data, digest, guard, swapCommand, outputSplit, fundingSplit } = await guardedSaleFixture(`0x${"a".repeat(64)}`);
const calls = packageCallsFromTransaction(data), approved = guard.protocolAbort;
const splitFailure = { success: false, errorKind: "InsufficientCoinBalance", failedCommand: outputSplit } as const;
const poolAbort = { success: false, errorKind: "MoveAbort", failedCommand: swapCommand,
  abort: { packageId: approved.moduleOrigin, module: "pool", code: "12" } } as const;

describe("public receipt projection", () => {
  it.each([
    ["the minimum taken from the output", splitFailure, calls],
    ["the protocol's own lower bound", poolAbort, calls],
    ["the lower bound when the call list could not be read", poolAbort, undefined]
  ])("names the reviewed minimum as the cause of a failure of %s", (_label, status, observedCalls) => {
    expect(publicEffectsStatus(status, digest, guard, observedCalls)).toEqual({ success: false, errorKind: status.errorKind,
      failedCommand: status.failedCommand, minimumReceiveFailure: true });
  });

  // Contract comparisons: the failure and its calls stay as observed, and the
  // approved condition differs in the one named fact.
  it.each([
    ["no reviewed condition", splitFailure, undefined],
    ["another transaction", splitFailure, { ...guard, transactionDigest: "8".repeat(44) }],
    ["another split command", splitFailure, { ...guard, commandIndex: fundingSplit }],
    ["another abort command", poolAbort, { ...guard, protocolAbort: { ...approved, commandIndex: fundingSplit } }],
    ["another abort code", poolAbort, { ...guard, protocolAbort: { ...approved, code: "2" } }],
    ["another original package", poolAbort, { ...guard, protocolAbort: { ...approved, moduleOrigin: otherPackage } }]
  ] as const)("keeps the failure without a cause when the review holds %s", (_label, status, condition) => {
    expect(publicEffectsStatus(status, digest, condition, calls)).toEqual({ success: false, errorKind: status.errorKind, failedCommand: status.failedCommand });
  });

  it("keeps another failure of the reviewed split without a cause", () => {
    const status = { ...splitFailure, errorKind: "CommandArgumentError" };
    expect(publicEffectsStatus(status, digest, guard, calls)).toEqual(status);
  });

  it("compares the receipt's own call list with the approved call without changing the stored record", () => {
    const stored = suiChainReceiptObservationSchema.parse({ kind: "sui_chain_receipt_v1", txDigest: digest, sender: data.sender,
      source: { method: "client.core.getTransaction", network: "sui:mainnet", chainIdentifier: "mainnet-chain",
        fetchedAt: "2026-05-15T00:00:30.000Z", include: [...SUI_CHAIN_RECEIPT_REQUIRED_INCLUDE] },
      packageCalls: calls, accountBalanceChanges: [{ index: 0, coinType: "0x2::sui::SUI", amountRaw: "-130", direction: "decrease" }],
      objectTypes: {}, effectsStatus: poolAbort });
    const snapshot = structuredClone(stored);
    expect(publicReceiptEvidence(stored, guard)).toEqual({ ...stored,
      effectsStatus: { success: false, errorKind: "MoveAbort", failedCommand: swapCommand, minimumReceiveFailure: true } });
    expect(stored).toEqual(snapshot);
    expect(publicReceiptEvidence(stored, { ...guard, protocolAbort: { ...approved, function: "place_limit_order" } }).effectsStatus).not.toHaveProperty("minimumReceiveFailure");
  });

  it("serves a found receipt card as published and only for its bound digest", () => {
    const published = { status: "found", receipt: { txDigest: digest, effectsStatus: { success: false, errorKind: "MoveAbort", failedCommand: swapCommand } } };
    expect(publicReceiptCardData(published, digest)).toBe(published);
    // A receipt for another transaction is not served as this one.
    expect(() => publicReceiptCardData(published, "8".repeat(44))).toThrow(/differs from the bound transaction/);
    // Facts that stay in the private record are not a published status.
    expect(() => publicReceiptCardData({ status: "found", receipt: { txDigest: digest, effectsStatus: poolAbort } }, digest)).toThrow();
  });
});

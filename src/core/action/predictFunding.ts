import { predictAccountIdentity } from "../read/predictAccountIdentity.js";
import { displayPredictUsdc, predictUsdc } from "../read/predictUnits.js";
import type { HumanReadableReviewSummary } from "./types.js";
import { normalizeStructTag } from "@mysten/sui/utils";
import { z } from "zod";
import { makeCanonicalRawU64StringSchema } from "../numeric/rawU64.js";

const movement = z.enum(["create", "create_and_deposit", "deposit", "withdraw"]);
const address = z.string().regex(/^0x[0-9a-f]{64}$/);
export const predictFundingTermsSchema = z.strictObject({
  movement, account: address, wrapperId: address, accountId: address,
  coinType: z.literal(predictUsdc), amountRaw: makeCanonicalRawU64StringSchema("USDC")
}).refine(t => {
  if (!address.safeParse(t.account).success) return false;
  const identity = predictAccountIdentity(t.account);
  return identity.wrapperId === t.wrapperId && identity.accountId === t.accountId;
}, "The Predict account must belong to the reviewed wallet.").refine(t => (t.amountRaw === "0") === (t.movement === "create"), "A transfer requires a positive USDC amount.");
export type PredictFundingTerms = z.infer<typeof predictFundingTermsSchema>;
export function requiredWrapperStatus(movement: PredictFundingTerms["movement"]) {
  return movement === "create" || movement === "create_and_deposit" ? "absent" : "existing";
}
export const PREDICT_FUNDING = { adapterId: "deepbook_predict_funding", actionKind: "predict_funding", protocol: "deepbook" } as const;
export const predictFundingLabels = { create: "Create Predict account", create_and_deposit: "Create and fund Predict account",
  deposit: "Deposit USDC into Predict account", withdraw: "Withdraw USDC to wallet" } as const;

export function fundingHumanReview(terms: PredictFundingTerms, digest: string, evaluatedAt: string, expiresAt: string, exposure: import("../read/predictFundsObservation.js").PredictFundsObservation): HumanReadableReviewSummary {
  if (exposure.account !== terms.account || exposure.wrapperId !== terms.wrapperId || exposure.accountId !== terms.accountId ||
      exposure.wrapperStatus !== requiredWrapperStatus(terms.movement)) throw Error("Funding exposure differs from the reviewed account.");
  const title = predictFundingLabels[terms.movement];
  const destination = terms.movement === "withdraw" ? terms.account : terms.wrapperId;
  return { kind: "predict_funding_review", funding: terms, exposure,
    proposedAction: { ...PREDICT_FUNDING, network: "sui:mainnet", title, summary: terms.movement === "create" ? "Create the canonical shared account." :
      title + " · " + displayPredictUsdc(terms.amountRaw) + " USDC" },
    recipients: [{ role: "connected_account", address: terms.account }, { role: "output_recipient", address: destination }],
    evidenceUsed: [{ id: "transaction_digest", label: "Reviewed transaction", source: "digest_commitment", summary: digest }],
    freshness: { status: "current", evaluatedAt, expiresAt, reason: "Funding review validity" }, blockingChecks: [],
    missingEvidence: [], requiredUserChoices: [{ id: "wallet_authorization", label: "Wallet signature", reason: "Your approval is required to submit." }],
    unsupportedClaims: [{ id: "execution", label: "Execution", reason: "Only an independently observed receipt verifies execution." }] };
}

export const fundingEventSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("AccountCreated"), accountId: address, wrapperId: address, owner: address, selfOwned: z.boolean() }),
  z.strictObject({ kind: z.enum(["Deposited","Withdrawn"]), accountId: address, coinType: z.string(), amountRaw: makeCanonicalRawU64StringSchema("event amount") })
]);
export type FundingEvent = z.infer<typeof fundingEventSchema>;
export const fundingReconciliationSchema = z.strictObject({ terms: predictFundingTermsSchema, status: z.enum(["verified","unconfirmed"]) });
export function reconcileFunding(terms: PredictFundingTerms, events: readonly FundingEvent[] | undefined,
  changes: readonly { coinType: string; amountRaw: string }[] | undefined) {
  const created = terms.movement === "create" || terms.movement === "create_and_deposit";
  const type = terms.movement === "withdraw" ? "Withdrawn" : "Deposited";
  const relevant = events?.filter(e => e.accountId === terms.accountId);
  const creation = relevant?.filter(e => e.kind === "AccountCreated" && !e.selfOwned && e.owner === terms.account && e.wrapperId === terms.wrapperId);
  const movement = relevant?.filter(e => e.kind === type && e.amountRaw === terms.amountRaw && e.coinType === terms.coinType);
  const delivered = terms.movement !== "withdraw" || changes?.filter(c => c.coinType === terms.coinType).reduce((n,c) => n + BigInt(c.amountRaw),0n) === BigInt(terms.amountRaw);
  const verified = relevant?.length === Number(created) + Number(terms.movement !== "create") &&
    (!created || creation?.length === 1) && (terms.movement === "create" || movement?.length === 1) && delivered;
  return { terms, status: verified ? "verified" as const : "unconfirmed" as const };
}

export function verifyPredictBalanceChanges(terms: PredictFundingTerms | import("./predictOrder.js").PredictOrderTerms, simulation: import("./reviewTimeSimulationEvidence.js").ReviewTimeSimulationEvidence) {
  const account = "movement" in terms ? terms.account : terms.preparation.account;
  const changes = new Map<string,bigint>();
  for (const change of simulation.balanceChanges) if (change.address === account) {
    const coin = normalizeStructTag(change.coinType);
    changes.set(coin,(changes.get(coin) ?? 0n) + BigInt(change.amount));
  }
  const gas = simulation.effects.gasCostSummary;
  const sui = normalizeStructTag("0x2::sui::SUI");
  changes.set(sui, (changes.get(sui) ?? 0n) + BigInt(gas.computationCostRaw) + BigInt(gas.storageCostRaw) - BigInt(gas.storageRebateRaw));
  const expected = "movement" in terms ? BigInt(terms.amountRaw) * (terms.movement === "withdraw" ? 1n : -1n) : 0n;
  if ((changes.get(predictUsdc) ?? 0n) !== expected ||
      [...changes].some(([coin, value]) => coin !== predictUsdc && value !== 0n)) throw Error("Simulated account balance changes differ from the reviewed movement.");
}

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Inputs, Transaction } from "@mysten/sui/transactions";
import { receiptPtbMermaid } from "../src/core/action/receiptPtbGraph.js";
import { presentedPtbMermaid } from "../src/core/action/ptbDiagramDisplay.js";
import { loadStrings } from "../review-app/src/i18n/i18n.js";

const objectId = `0x${"e".repeat(64)}`;

async function generatedDiagram() {
  const transaction = new Transaction();
  transaction.setSender(`0x${"a".repeat(64)}`);
  transaction.setGasBudget(1000);
  transaction.setGasPrice(1);
  transaction.setGasPayment([{ objectId: `0x${"b".repeat(64)}`, version: "1", digest: "7".repeat(44) }]);
  const object = transaction.object(Inputs.ObjectRef({ objectId, version: "1", digest: "8".repeat(44) }));
  transaction.moveCall({ target: "0x2::object::id", arguments: [object] });
  const data = Transaction.from(await transaction.build()).getData();
  return receiptPtbMermaid({ inputs: data.inputs, commands: data.commands })!;
}

describe("PTB diagram display", () => {
  it("presents generated and stored diagrams through one rule without changing the stored text", async () => {
    const generated = await generatedDiagram();
    // The producer keeps the renderer's own output; that is what is stored.
    expect(generated.text).toMatch(/Object \(Owned\)/);
    // A diagram stored by an earlier run has the same shape: text and namedText.
    const stored = Object.freeze({ text: "flowchart LR\n  i0[\"Object (Owned) 0xee\"]", namedText: "flowchart LR\n  i0[\"Object (Owned) 0xee\"]" });
    for (const diagram of [generated, stored]) {
      const presented = presentedPtbMermaid(diagram);
      expect(presented.text).toContain("Object (Owned or immutable)");
      expect(presented.text).not.toMatch(/Object \(Owned\)/);
      expect(presented.namedText).not.toMatch(/Object \(Owned\)/);
      // Applying the rule again changes nothing.
      expect(presentedPtbMermaid(presented)).toEqual(presented);
    }
    expect(stored.text).toMatch(/Object \(Owned\)/);
    // Control: shared and receiving inputs keep their labels.
    const shared = "Object (Shared) 0xee mutable / Object (Receiving) 0xee";
    expect(presentedPtbMermaid({ text: shared, namedText: shared }).text).toBe(shared);
    // The receipt's input list uses the same wording.
    expect(loadStrings("en").receipt.inputKinds.object).toBe("Owned or immutable object");
  });

  it("applies the rule in the one graph component that Review and Receipt both use", () => {
    const source = readFileSync(join(process.cwd(), "review-app/src/ui/ptbDiagram.ts"), "utf8");
    const component = source.slice(source.indexOf("export function createTransactionGraph"));
    // Both the initial diagram and every later update pass through the rule.
    expect(component.match(/presentedPtbMermaid\((?:opts\.mermaid|mermaid)\)/g)).toHaveLength(2);
    for (const view of ["src/mcp-ui/view/review.ts", "review-app/src/ui/receiptView.ts"]) {
      const consumer = readFileSync(join(process.cwd(), view), "utf8");
      expect(consumer).toMatch(/(?:createTransactionGraph|transactionGraph)\(\{ source: "(?:review|receipt)"/);
      expect(consumer).not.toMatch(/mermaid\.render\(/);
    }
  });
});

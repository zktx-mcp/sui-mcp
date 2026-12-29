import type { TransactionData } from "@mysten/sui/transactions";
import { rawTransactionToIR, transactionIRToMermaid } from "@zktx.io/ptb-model";
import { applyContractNamesToMermaid } from "./contractNameRegistry.js";

// Review supplies verified local data. Receipt supplies the independently
// observed ledger program. Only their inputs and commands go to the renderer.
export function ptbMermaid(
  { inputs, commands }: Pick<TransactionData, "inputs" | "commands">
): { text: string; namedText: string } | undefined {
  try {
    const ir = rawTransactionToIR({ inputs, commands });
    // The renderer can emit diagnostic nodes for variants it cannot express.
    // Preserve the transaction facts separately without a misleading diagram.
    if (ir.inputs.some(input => input.kind === "Unsupported") || ir.commands.some(command => command.kind === "Unsupported")) {
      return undefined;
    }
    const text = transactionIRToMermaid(ir, { direction: "LR" });
    return text.trim().length > 0 ? { text, namedText: applyContractNamesToMermaid(text) } : undefined;
  } catch {
    return undefined;
  }
}

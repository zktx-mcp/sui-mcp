import { ptbMermaid } from "./ptbGraph.js";
import {
  PTB_VISUALIZATION_CONTRACT_VERSION,
  PTB_VISUALIZATION_REQUIRED_UNSUPPORTED_USES,
  ptbVisualizationArtifactSchema,
  type PtbVisualizationArtifact
} from "./signableAdapterContract.js";
import {
  isCurrentTransactionMaterial, type VerifiedTransactionMaterial, type LocalTransactionMaterialStore
} from "../session/transactionMaterialStore.js";

export const PTB_VISUALIZATION_RENDERER = {
  name: "transactionIRToMermaid",
  packageName: "@zktx.io/ptb-model",
  version: "0.5.0"
} as const;

export type PtbVisualizationProducerInput = {
  materialStore: Pick<LocalTransactionMaterialStore, "getTransactionMaterial">;
  verifiedMaterial: VerifiedTransactionMaterial;
  adapterId: string;
  now: Date;
};

export type PtbVisualizationOutcome =
  | { status: "rendered"; artifact: PtbVisualizationArtifact }
  | { status: "declined"; reason: string };

export async function producePtbVisualizationArtifact(
  input: PtbVisualizationProducerInput
): Promise<PtbVisualizationOutcome> {
  if (!isCurrentTransactionMaterial(input.materialStore, input.verifiedMaterial, input.now)) {
    return { status: "declined", reason: "transaction material is unavailable for visualization" };
  }
  const mermaid = ptbMermaid(input.verifiedMaterial.transactionData);
  if (!mermaid) {
    return { status: "declined", reason: "ptb renderer failed: the stored transaction could not be rendered" };
  }

  const candidate = {
    contractVersion: PTB_VISUALIZATION_CONTRACT_VERSION,
    artifactKind: "ptb_visualization",
    generatedAt: input.now.toISOString(),
    source: {
      adapterId: input.adapterId,
      planId: input.verifiedMaterial.transactionMaterial.planId,
      sourceKind: "review_time_generated_transaction_kind",
      authority: "visualization_only_not_wallet_authorization",
      renderer: PTB_VISUALIZATION_RENDERER
    },
    mermaid: { diagramType: "flowchart", ...mermaid },
    diagnostics: [],
    unsupportedUse: [...PTB_VISUALIZATION_REQUIRED_UNSUPPORTED_USES],
    executableMaterial: {
      included: false,
      policy: "mcp_and_review_ui_outputs_must_not_include_executable_transaction_material"
    }
  };

  const parsed = ptbVisualizationArtifactSchema.safeParse(candidate);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const path = issue?.path.join(".") ?? "";
    return {
      status: "declined",
      reason: `ptb visualization artifact rejected: ${path ? `${path}: ` : ""}${issue?.message ?? "unknown issue"}`
    };
  }
  return { status: "rendered", artifact: parsed.data };
}

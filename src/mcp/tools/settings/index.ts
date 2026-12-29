import { settingsCardInputSchema } from "../../../core/session/settingsOperation.js";
import { walletChainsSchema } from "../../../core/session/chainAccounts.js";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { SETTINGS_APPLIES_AFTER_RESTART } from "../../../core/preferences/preferencesStore.js";
import { registerSuiMcpTool } from "../../registerTool.js";
import { okToolResult } from "../../result.js";
import { noParamsInputSchema, successOutputSchema } from "../../schemas.js";
import type { McpServerDeps } from "../../server.js";
import { localSettingsToolError, sessionStoreToolError } from "../../toolErrors.js";
import { TOOL_NAMES } from "../../toolNames.js";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { cardMetadata, createWorkflowCard } from "../../../mcp-ui/tools.js";
import { cardSnapshotSchema } from "../../../mcp-ui/contracts.js";

const endpointSettingSchema = z.object({
  storedValue: z.string(),
  effectiveValue: z.string(),
  source: z.enum(["environment", "local_db", "builtin_default"]),
  pendingStoredValue: z.string().optional(),
  appliesAfter: z.literal(SETTINGS_APPLIES_AFTER_RESTART).optional()
});

export function registerSettingsTools(server: McpServer, deps: Pick<McpServerDeps, "cards" | "localSettings" | "logger">): void {
  registerAppTool(server, TOOL_NAMES.settingsCreateLocalSettingsSession,
    { title: "Settings", description: "Open Settings for operations and backups. Game budgets use USDC millionths and require card confirmation. Budget setup and updates read the connected Predict account on mainnet.", inputSchema: settingsCardInputSchema,
      outputSchema: successOutputSchema(cardSnapshotSchema.shape), _meta: cardMetadata("settings"),
      annotations: { readOnlyHint: false, openWorldHint: true } },
    async (input) => {
      try { return await createWorkflowCard(server, deps, "settings", input); }
      catch (error) { return sessionStoreToolError(error, deps.logger); }
    });

  registerSuiMcpTool(
    server,
    TOOL_NAMES.settingsGetLocalSettings,
    {
      title: "Get local settings",
      description: "Read local Sui MCP settings.",
      inputSchema: noParamsInputSchema,
      outputSchema: successOutputSchema({
        suiGrpcUrl: endpointSettingSchema,
        suiGraphqlUrl: endpointSettingSchema,
        walletConnectionChains: walletChainsSchema
      }),
      annotations: { readOnlyHint: true, openWorldHint: false }
    },
    async () => {
      try {
        return okToolResult(await deps.localSettings.getLocalSettings());
      } catch (error) {
        return localSettingsToolError(error, deps.logger);
      }
    }
  );
}

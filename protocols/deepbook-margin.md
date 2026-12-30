# DeepBook Margin

This file is a protocol reference for AI and human readers. It is not a runtime registry, not a supported-protocol list, not a live liquidity source, not a route recommendation source, and not a signing-readiness signal.

Current product support is declared by `read_get_server_status`, `read_list_supported_protocols`, concrete MCP tool schemas, and concrete MCP tool responses. This note does not expose margin support by itself.

The mainnet margin protocol involves collateral, borrowing, interest and liquidation risk. Sui MCP exposes no margin pool or account reads and no signable margin actions. Swap reviews do not evaluate borrowing or liquidation risk.

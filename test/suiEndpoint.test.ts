import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const suiGrpcMocks = vi.hoisted(() => {
  const getChainIdentifier = vi.fn();
  const SuiGrpcClient = vi.fn().mockImplementation(function (_options: unknown) {
    return {
      ledgerService: { getServiceInfo: (_: unknown, options: { abort: AbortSignal }) => ({ response: getChainIdentifier(options.abort).then((r: { chainIdentifier: string }) => ({ chainId: r.chainIdentifier })) }) }
    };
  });
  return { getChainIdentifier, SuiGrpcClient };
});

const suiGraphqlMocks = vi.hoisted(() => {
  const query = vi.fn();
  const SuiGraphQLClient = vi.fn().mockImplementation(function (_options: unknown) {
    return { query };
  });
  return { query, SuiGraphQLClient };
});

vi.mock("@mysten/sui/grpc", () => ({
  SuiGrpcClient: suiGrpcMocks.SuiGrpcClient
}));

vi.mock("@mysten/sui/graphql", () => ({
  SuiGraphQLClient: suiGraphqlMocks.SuiGraphQLClient
}));

import {
  SUI_MAINNET_CHAIN_IDENTIFIER,
  SuiEndpointError,
  verifyMainnetGraphqlEndpoint,
  verifyMainnetGrpcEndpoint
} from "../src/runtime/suiEndpoint.js";

describe("Sui endpoint guard", () => {
  beforeEach(() => {
    suiGrpcMocks.getChainIdentifier.mockReset();
    suiGrpcMocks.SuiGrpcClient.mockClear();
    suiGraphqlMocks.query.mockReset();
    suiGraphqlMocks.SuiGraphQLClient.mockClear();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("returns a verified client when the chain identifier matches", async () => {
    suiGrpcMocks.getChainIdentifier.mockResolvedValue({
      chainIdentifier: SUI_MAINNET_CHAIN_IDENTIFIER
    });

    await expect(
      verifyMainnetGrpcEndpoint({ url: "https://fullnode.mainnet.sui.io:443" })
    ).resolves.toMatchObject({
      chainIdentifier: SUI_MAINNET_CHAIN_IDENTIFIER
    });
    expect(suiGrpcMocks.SuiGrpcClient).toHaveBeenCalledWith({
      baseUrl: "https://fullnode.mainnet.sui.io:443",
      network: "mainnet",
      format: "text",
      interceptors: [expect.objectContaining({ interceptUnary: expect.any(Function) })],
      fetch: expect.any(Function)
    });
  });

  it("records a confirmed HTTP status and a body-receive interruption per call signal, but not a local abort", async () => {
    const { observedGrpcTransportFailure, transportObservingFetch } = await import("../src/core/suiEndpoint.js");
    const badGateway = new AbortController(), interrupted = new AbortController(), aborted = new AbortController(), ok = new AbortController();
    const explicit = new AbortController(), okStatus = new AbortController();
    const observe = transportObservingFetch(async (_input, init) => {
      if (init?.signal === badGateway.signal) return new Response("", { status: 502, statusText: "Bad Gateway" });
      if (init?.signal === explicit.signal) return new Response("", { status: 502, headers: { "grpc-status": "2" } });
      if (init?.signal === okStatus.signal) return new Response("", { status: 502, headers: { "grpc-status": "0" } });
      let sent = false;
      return new Response(new ReadableStream<Uint8Array>({ pull(controller) {
        if (!sent) { sent = true; controller.enqueue(new Uint8Array([0])); return; }
        if (init?.signal === ok.signal) { controller.close(); return; }
        controller.error(new Error("socket closed while receiving the body"));
      } }), { status: 200 });
    });
    const read = async (signal: AbortSignal) => { const response = await observe("https://node.example.invalid", { signal }); return response.arrayBuffer(); };

    await read(badGateway.signal);
    expect(observedGrpcTransportFailure(badGateway.signal)).toEqual({ kind: "http_status", status: 502 });
    // The node's explicit status travels with the HTTP fact; an OK status is
    // not a failure status the transport would report.
    await read(explicit.signal);
    expect(observedGrpcTransportFailure(explicit.signal)).toEqual({ kind: "http_status", status: 502, grpcStatus: 2 });
    await read(okStatus.signal);
    expect(observedGrpcTransportFailure(okStatus.signal)).toEqual({ kind: "http_status", status: 502 });
    await expect(read(interrupted.signal)).rejects.toThrow();
    expect(observedGrpcTransportFailure(interrupted.signal)).toEqual({ kind: "body_receive_interrupted" });
    aborted.abort();
    await expect(read(aborted.signal)).rejects.toThrow();
    expect(observedGrpcTransportFailure(aborted.signal)).toBeUndefined();
    // Control: a complete body leaves no transport failure.
    await read(ok.signal);
    expect(observedGrpcTransportFailure(ok.signal)).toBeUndefined();
  });

  it("records a request that failed before any response, but not one rejected by its own abort", async () => {
    const { observedGrpcTransportFailure, transportObservingFetch } = await import("../src/core/suiEndpoint.js");
    const refused = new AbortController(), aborted = new AbortController();
    const observe = transportObservingFetch(async (_input, init) => {
      if (init?.signal?.aborted) throw new DOMException("This operation was aborted", "AbortError");
      throw new TypeError("fetch failed");
    });
    await expect(observe("https://node.example.invalid", { signal: refused.signal })).rejects.toThrow("fetch failed");
    expect(observedGrpcTransportFailure(refused.signal)).toEqual({ kind: "request_failed" });
    aborted.abort();
    await expect(observe("https://node.example.invalid", { signal: aborted.signal })).rejects.toThrow();
    expect(observedGrpcTransportFailure(aborted.signal)).toBeUndefined();
  });

  it("rejects mismatched chain identifiers with endpoint details", async () => {
    suiGrpcMocks.getChainIdentifier.mockResolvedValue({ chainIdentifier: "wrong-chain" });

    await expect(
      verifyMainnetGrpcEndpoint({ url: "https://custom.sui.provider:9443" })
    ).rejects.toMatchObject({
      kind: "chain_identifier_mismatch",
      details: {
        url: "https://custom.sui.provider:9443",
        chainIdentifier: "wrong-chain"
      }
    } satisfies Partial<SuiEndpointError>);
  });

  it("maps endpoint failures to endpoint_unreachable", async () => {
    suiGrpcMocks.getChainIdentifier.mockRejectedValue(new Error("connection refused"));

    await expect(
      verifyMainnetGrpcEndpoint({ url: "https://custom.sui.provider:9443" })
    ).rejects.toMatchObject({
      kind: "endpoint_unreachable",
      details: {
        url: "https://custom.sui.provider:9443",
        error: "connection refused"
      }
    } satisfies Partial<SuiEndpointError>);
  });

  it("times out endpoint verification deterministically", async () => {
    vi.useFakeTimers();
    suiGrpcMocks.getChainIdentifier.mockImplementation((signal: AbortSignal) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason))));

    const result = verifyMainnetGrpcEndpoint({
      url: "https://custom.sui.provider:9443",
      timeoutMs: 10
    });
    const expectation = expect(result).rejects.toMatchObject({
      kind: "endpoint_timeout",
      details: {
        url: "https://custom.sui.provider:9443",
        timeoutMs: 10
      }
    } satisfies Partial<SuiEndpointError>);
    await vi.advanceTimersByTimeAsync(10);
    await expectation;
  });

  it("returns a verified GraphQL client when the chain identifier matches", async () => {
    suiGraphqlMocks.query.mockResolvedValue({
      data: { chainIdentifier: SUI_MAINNET_CHAIN_IDENTIFIER }
    });

    await expect(
      verifyMainnetGraphqlEndpoint({ url: "https://graphql.mainnet.sui.io/graphql" })
    ).resolves.toMatchObject({
      chainIdentifier: SUI_MAINNET_CHAIN_IDENTIFIER
    });
    expect(suiGraphqlMocks.SuiGraphQLClient).toHaveBeenCalledWith({
      url: "https://graphql.mainnet.sui.io/graphql",
      network: "mainnet", fetch: expect.any(Function)
    });
  });

  it("rejects mismatched GraphQL chain identifiers", async () => {
    suiGraphqlMocks.query.mockResolvedValue({ data: { chainIdentifier: "wrong-chain" } });

    await expect(
      verifyMainnetGraphqlEndpoint({ url: "https://custom.sui.provider/graphql" })
    ).rejects.toMatchObject({
      kind: "chain_identifier_mismatch",
      details: {
        url: "https://custom.sui.provider/graphql",
        chainIdentifier: "wrong-chain"
      }
    } satisfies Partial<SuiEndpointError>);
  });

  it("rejects GraphQL endpoints that do not return chainIdentifier", async () => {
    suiGraphqlMocks.query.mockResolvedValue({ data: {} });

    await expect(
      verifyMainnetGraphqlEndpoint({ url: "https://custom.sui.provider/graphql" })
    ).rejects.toMatchObject({
      kind: "endpoint_invalid_response",
      details: {
        url: "https://custom.sui.provider/graphql"
      }
    } satisfies Partial<SuiEndpointError>);
  });

  it("keeps a failed GraphQL identity execution retryable while rejecting an incompatible schema", async () => {
    for (const [code, kind] of [["INTERNAL_SERVER_ERROR", "endpoint_unreachable"], ["GRAPHQL_VALIDATION_FAILED", "endpoint_invalid_response"]]) {
      suiGraphqlMocks.query.mockResolvedValue({ data: null, errors: [{ message: "identity query failed", extensions: { code } }] });
      await expect(verifyMainnetGraphqlEndpoint({ url: "https://custom.sui.provider/graphql" })).rejects.toMatchObject({ kind });
    }
  });

  it("times out GraphQL endpoint verification deterministically", async () => {
    vi.useFakeTimers();
    suiGraphqlMocks.query.mockImplementation(({ signal }: { signal: AbortSignal }) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason))));

    const result = verifyMainnetGraphqlEndpoint({
      url: "https://custom.sui.provider/graphql",
      timeoutMs: 10
    });
    const expectation = expect(result).rejects.toMatchObject({
      kind: "endpoint_timeout",
      details: {
        url: "https://custom.sui.provider/graphql",
        timeoutMs: 10
      }
    } satisfies Partial<SuiEndpointError>);
    await vi.advanceTimersByTimeAsync(10);
    await expectation;
  });
});

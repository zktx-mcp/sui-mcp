import { requireBalanceTotals } from "./read/walletBalance.js";
import { SuiGrpcClient } from "@mysten/sui/grpc";

export const SUI_MAINNET_CHAIN_IDENTIFIER = "4btiuiMPvEENsttpZC7CZ53DruC3MAgfznDbASZ7DR6S";
export const DEFAULT_SUI_GRPC_URL = "https://fullnode.mainnet.sui.io:443";

// Keep gRPC-web text framing for configured endpoints, including text-only
// proxies. The caller still has to check the endpoint's chain identifier.
export function createMainnetGrpcClient(baseUrl: string, baseFetch?: typeof fetch): SuiGrpcClient {
  return new SuiGrpcClient({ baseUrl, network: "mainnet", format: "text", interceptors: [requireBalanceTotals], fetch: transportObservingFetch(baseFetch) });
}

export type SuiEndpointErrorKind =
  | "invalid_url"
  | "endpoint_timeout"
  | "endpoint_access_denied"
  | "endpoint_invalid_response"
  | "endpoint_unreachable"
  | "chain_identifier_mismatch";

export class SuiEndpointError extends Error {
  constructor(
    readonly kind: SuiEndpointErrorKind,
    message: string,
    readonly details: Record<string, unknown> = {}
  ) {
    super(message);
  }
}

export const MAX_SUI_GRPC_URL_LENGTH = 512;
export const MAX_SUI_GRAPHQL_URL_LENGTH = 512;

export function parseGrpcUrl(value: string): string {
  let parsed: URL;
  if (value.length > MAX_SUI_GRPC_URL_LENGTH) {
    throw new SuiEndpointError("invalid_url", `Sui gRPC URL must be ${MAX_SUI_GRPC_URL_LENGTH} characters or fewer`);
  }
  const authority = getUrlAuthority(value);
  try {
    parsed = new URL(value);
  } catch {
    throw new SuiEndpointError("invalid_url", "Sui gRPC URL must be a valid http(s) URL with an explicit port");
  }

  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new SuiEndpointError("invalid_url", "Sui gRPC URL must use http or https");
  }

  if (!authority || !hasExplicitPort(authority)) {
    throw new SuiEndpointError("invalid_url", "Sui gRPC URL must include an explicit port, for example :443 or :9000");
  }

  if (authority.includes("@")) {
    throw new SuiEndpointError("invalid_url", "Sui gRPC URL must not include credentials");
  }

  if (parsed.pathname !== "/" || parsed.search || parsed.hash) {
    throw new SuiEndpointError("invalid_url", "Sui gRPC URL must include only scheme, host, and explicit port");
  }

  return `${parsed.protocol}//${authority}`;
}

// GraphQL endpoints commonly include a path such as /graphql and may omit an
// explicit port. gRPC endpoints stay stricter because the pinned gRPC client
// runtime expects only scheme, host, and explicit port.
export function parseGraphqlUrl(value: string): string {
  let parsed: URL;
  if (value.length > MAX_SUI_GRAPHQL_URL_LENGTH) {
    throw new SuiEndpointError(
      "invalid_url",
      `Sui GraphQL URL must be ${MAX_SUI_GRAPHQL_URL_LENGTH} characters or fewer`
    );
  }
  const authority = getUrlAuthority(value);
  try {
    parsed = new URL(value);
  } catch {
    throw new SuiEndpointError("invalid_url", "Sui GraphQL URL must be a valid https URL");
  }

  if (parsed.protocol !== "https:") {
    throw new SuiEndpointError("invalid_url", "Sui GraphQL URL must use https");
  }

  if (!authority) {
    throw new SuiEndpointError("invalid_url", "Sui GraphQL URL must include a host");
  }

  if (authority.includes("@")) {
    throw new SuiEndpointError("invalid_url", "Sui GraphQL URL must not include credentials");
  }

  if (parsed.search || parsed.hash) {
    throw new SuiEndpointError("invalid_url", "Sui GraphQL URL must not include a query string or fragment");
  }

  return parsed.toString();
}

function getUrlAuthority(value: string): string | undefined {
  return value.match(/^[a-z][a-z0-9+.-]*:\/\/([^/?#]+)/i)?.[1];
}

function hasExplicitPort(authority: string): boolean {
  return /\]:\d+$/.test(authority) || /^[^[]*:\d+$/.test(authority);
}


// The timer bounds the transport itself, including reading its response body.
// Await settlement so the owner never releases a pending operation early.
export async function withRpcDeadline<T>(ms: number, work: (signal: AbortSignal) => Promise<T>, owner?: AbortSignal): Promise<T> {
  const controller = new AbortController();
  const signal = owner ? AbortSignal.any([owner, controller.signal]) : controller.signal;
  const timer = setTimeout(() => controller.abort(new DOMException("The Sui request timed out.", "TimeoutError")), ms);
  try {
    signal.throwIfAborted();
    const result = await work(signal);
    signal.throwIfAborted();
    return result;
  } catch (error) {
    signal.throwIfAborted();
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

// The transport maps HTTP 502 to UNKNOWN and fetch/body TypeErrors to
// UNAVAILABLE. Neither code explains its source. This fetch records what the HTTP
// layer actually observed, keyed by the call's abort signal, so a caller can
// distinguish a confirmed transport failure from an unknown server error.
// When a failed HTTP response also carries an explicit, valid non-OK
// `grpc-status` header, the transport reports that status as the call's code
// instead of deriving one from the HTTP status; `grpcStatus` records it so the
// code's origin (the node's status or the transport's substitute) stays known.
export type GrpcTransportFailure = { kind: "http_status"; status: number; grpcStatus?: number } | { kind: "body_receive_interrupted" } |
  { kind: "request_failed" };
// The numeric gRPC status codes other than OK (0) that the transport accepts.
const MAX_GRPC_STATUS_CODE = 16;
function explicitGrpcStatus(headers: Headers): number | undefined {
  // Parsed as the pinned transport parses it (parseInt, base 10).
  const value = headers.get("grpc-status");
  if (value === null) return undefined;
  const code = Number.parseInt(value, 10);
  return Number.isInteger(code) && code >= 1 && code <= MAX_GRPC_STATUS_CODE ? code : undefined;
}
const grpcTransportFailures = new WeakMap<AbortSignal, GrpcTransportFailure>();
export function observedGrpcTransportFailure(signal: AbortSignal): GrpcTransportFailure | undefined {
  return grpcTransportFailures.get(signal);
}
export function transportObservingFetch(base?: typeof fetch): typeof fetch {
  return async (input, init) => {
    const signal = init?.signal ?? undefined;
    // Resolve the global at call time so a replaced global fetch is honored.
    let response: Response;
    try {
      response = await (base ?? globalThis.fetch)(input, init);
    } catch (error) {
      // The request itself failed before any response (connection, DNS or
      // reset). A local abort or timeout is not a fact about the server.
      if (signal && !signal.aborted) grpcTransportFailures.set(signal, { kind: "request_failed" });
      throw error;
    }
    if (!signal) return response;
    // The HTTP status is recorded as this call's fact; how it relates to any
    // status the node also sent is decided by the classifier, not here.
    if (!response.ok) {
      const grpcStatus = explicitGrpcStatus(response.headers);
      grpcTransportFailures.set(signal, { kind: "http_status", status: response.status, ...(grpcStatus === undefined ? {} : { grpcStatus }) });
      return response;
    }
    if (!response.body) return response;
    const reader = response.body.getReader();
    // Read only when the transport reads. The transport ends a call on a
    // failure status in the headers without reading the body, so a body it
    // never read cannot become this call's interruption fact.
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const { done, value } = await reader.read();
          if (done) controller.close(); else controller.enqueue(value);
        } catch (error) {
          // A local abort or timeout is not a transport fact about the server.
          if (!signal.aborted) grpcTransportFailures.set(signal, { kind: "body_receive_interrupted" });
          controller.error(error);
        }
      },
      cancel(reason) { return reader.cancel(reason); }
    }, { highWaterMark: 0 });
    return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
  };
}

export function isEndpointAccessDenied(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const code = "code" in error ? error.code : "status" in error ? error.status : undefined;
  return error instanceof SuiEndpointError && error.kind === "endpoint_access_denied" ||
    ["UNAUTHENTICATED", "PERMISSION_DENIED", 7, 16, 401, 403].some(value => value === code);
}

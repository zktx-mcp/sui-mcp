import type { IncomingMessage, ServerResponse } from "node:http";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { simulationApi, simulationPage, simulationId, simulationExpiry, simulationFollow, followedExpiries, type SimulationView } from "../core/read/predictSimulationView.js";
import { PREDICT_STREAM } from "../core/read/predictSpot.js";
import type { predictStream } from "../core/read/predictStream.js";
import { predictInputSchema } from "../core/read/deepbookPredict.js";
import { savedPageSchema, type SavedPage } from "../core/session/predictRounds.js";
import { expirySchema, PREDICT_GAMES, PREDICT_PROOF, PREDICT_SELECTION, PREDICT_API, PREDICT_HEADER, PREDICT_PAGE, PREDICT_POLL_MS, type PredictObservation } from "../core/read/predictObservation.js";
import type { Logger } from "../runtime/logger.js";
import { validateHostOrigin } from "./middleware/hostOrigin.js";
import { sendJson } from "../runtime/shared/http.js";
import { ALLOWED_HOSTNAMES } from "./reviewServerPolicy.js";

// The shared runtime serves authenticated private MCP/control routes itself.
// The public page and market read never carry a personal viewing grant.
type Predict = {
  simulation?(gameId: string, expiresAt?: string, follow?: string[]): SimulationView | undefined;
  url: string; stream?:ReturnType<typeof predictStream>; saved?(proof:string,page:SavedPage):unknown; read(input: { amount?: string | undefined }, signal: AbortSignal): Promise<PredictObservation> };

// Group only requests waiting before the observation starts. A later viewer
// must not restart freshness on a previously acquired ledger observation.
function marketReader(predict: Predict) {
  function batch() {
    return { ...Promise.withResolvers<PredictObservation>(), controller: new AbortController(), readers: 0 };
  }
  let waiting: ReturnType<typeof batch> | undefined;
  let running = false, next = 0;
  let timer: NodeJS.Timeout | undefined;
  function schedule() {
    if (running || timer || !waiting) return;
    timer = setTimeout(async () => {
      timer = undefined;
      const group = waiting!;
      waiting = undefined;
      running = true;
      next = performance.now() + PREDICT_POLL_MS;
      try { group.resolve(await predict.read({}, group.controller.signal)); }
      catch (error) { group.reject(error); }
      finally { running = false; schedule(); }
    }, Math.max(0, Math.ceil(next - performance.now())));
  }
  return async (response: ServerResponse) => {
    const group = waiting ??= batch();
    group.readers++;
    const leave = () => {
      if (--group.readers) return;
      group.controller.abort();
      if (waiting === group) {
        waiting = undefined;
        clearTimeout(timer);
        timer = undefined;
        group.reject(group.controller.signal.reason);
      }
    };
    response.once("close", leave);
    schedule();
    try {
      const result = await group.promise;
      if (!response.destroyed) sendJson(response, 200, result);
    } finally { response.off("close", leave); }
  };
}

export function createReviewRequestHandler(options: { logger: Logger; predict?: Predict }) {
  const predict = options.predict;
  const location = predict && new URL(predict.url);
  const market = predict && marketReader(predict);
  let active = false, nextStart = 0;
  return async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    try {
      const source = validateHostOrigin(request, { allowedHostnames: ALLOWED_HOSTNAMES });
      if (!source.ok) { sendJson(response, source.status, { error: source.reason }); return; }
      const url = new URL(request.url ?? "/", "http://localhost");
      if (url.searchParams.has("token")) { sendJson(response, 400, { error: "token_query_not_supported" }); return; }
      const path = request.url?.split("?", 1)[0];
      const spectator = simulationId(path ?? "", simulationPage);
      const gameId = simulationId(path ?? "", simulationApi);
      const pageRequest = path === PREDICT_PAGE || !!spectator;
      if (predict && location && request.method === "GET" && (pageRequest || gameId || path === PREDICT_API || path === PREDICT_GAMES)) {
        response.setHeader("cache-control","no-store");
        const headers = request.headers;
        if (headers.host !== location.host || (headers.origin !== undefined && headers.origin !== location.origin) ||
            headers.authorization !== undefined || (!pageRequest &&
              (headers[PREDICT_HEADER] !== "1" || headers.cookie !== undefined))) {
          sendJson(response, 403, { error: "invalid_request_origin" }); return;
        }
        response.setHeader("x-content-type-options", "nosniff");
        response.setHeader("referrer-policy", "no-referrer");
        response.setHeader("cross-origin-resource-policy", "same-origin");
        const expiry = headers[simulationExpiry];
        const follow = headers[simulationFollow];
        if (((expiry !== undefined || follow !== undefined) && !gameId) || ((gameId || spectator) &&
            (request.url !== path || headers[PREDICT_PROOF] !== undefined || headers[PREDICT_SELECTION] !== undefined ||
              headers[PREDICT_STREAM] !== undefined))) {
          sendJson(response, 400, { error: "invalid_input" }); return;
        }
        if (gameId) {
          const parsed = expirySchema.optional().safeParse(expiry);
          const selected = followedExpiries.optional().safeParse(follow);
          if (!parsed.success || !selected.success) { sendJson(response, 400, { error: "invalid_input" }); return; }
          const view = predict.simulation?.(gameId, parsed.data, selected.data);
          if (!view || view.gameId !== gameId) { sendJson(response, 404, { error: "view_unavailable" }); return; }
          sendJson(response, 200, view);
          return;
        }
        if (headers[PREDICT_STREAM] !== undefined) {
          if (request.url !== PREDICT_API || headers[PREDICT_STREAM] !== "1" ||
              headers[PREDICT_PROOF] !== undefined || headers[PREDICT_SELECTION] !== undefined) {
            sendJson(response,400,{error:"invalid_stream_request"});
            return;
          }
          const connection = new AbortController();
          let stalled:NodeJS.Timeout|undefined;
          const drained = () => { clearTimeout(stalled); stalled = undefined; };
          const stop = () => { drained(); connection.abort(); };
          const disconnect = () => { stop(); response.destroy(); };
          response.once("close",stop);
          response.once("error",stop);
          response.setHeader("content-type","application/x-ndjson");
          const joined = predict.stream?.({
            send(frame) {
              if (connection.signal.aborted) return;
              // A trail can exceed the socket high-water mark on its own.
              const line = JSON.stringify(frame)+"\n";
              if (response.destroyed || response.writableLength + line.length > 1_048_576) return disconnect();
              if (response.write(line) === false && !stalled) {
                stalled = setTimeout(disconnect,8000);
                response.once("drain",drained);
              }
            },
            close() { if (!response.destroyed && !response.writableEnded) response.end(); }
          },connection.signal);
          if (!joined) sendJson(response,503,{error:"stream_unavailable"});
          return;
        }
        if (pageRequest) {
          if (request.url !== path) { sendJson(response, 400, { error: "unexpected_query" }); return; }
          const page = await readFile(new URL("../../dist/predict/index.html", import.meta.url), "utf8");
          const nonce = randomBytes(24).toString("base64");
          response.writeHead(200, {
            "content-type": "text/html; charset=utf-8",
            "content-security-policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'`
          });
          response.end(page.replace("<style>", `<style nonce="${nonce}">`).replace('<script type="module">', `<script type="module" nonce="${nonce}">`));
          return;
        }
        if (path === PREDICT_GAMES) {
          const proof = headers[PREDICT_PROOF], selection = headers[PREDICT_SELECTION];
          let page:SavedPage|undefined;
          if (typeof selection === "string" && selection.length <= 256) {
            try { page = savedPageSchema.parse(JSON.parse(selection)); } catch { /* Deny malformed selections. */ }
          }
          const data = request.url === path && page && typeof proof === "string"
            ? predict.saved?.(proof,page) : undefined;
          if (!data) { sendJson(response,403,{error:"view_unavailable"}); return; }
          sendJson(response,200,data);
          return;
        }
        const input = predictInputSchema.safeParse(Object.fromEntries(url.searchParams));
        if (!input.success || url.searchParams.size > 1 ||
            (url.searchParams.size && !url.searchParams.has("amount")) || request.url?.includes("#")) {
          sendJson(response, 400, { error: "invalid_input" }); return;
        }
        if (input.data.amount === undefined) return await market!(response);
        const now = performance.now();
        if (active || now < nextStart) {
          response.setHeader("retry-after", Math.max(1, Math.ceil((nextStart - now) / 1000)));
          sendJson(response, 429, { error: "observation_busy" }); return;
        }
        active = true;
        nextStart = now + PREDICT_POLL_MS;
        const controller = new AbortController();
        const stop = () => controller.abort();
        response.once("close", stop);
        try {
          const result = await predict.read(input.data, controller.signal);
          if (!response.destroyed) sendJson(response, 200, result);
        } finally {
          response.off("close", stop);
          active = false;
        }
        return;
      }
      sendJson(response, 404, { error: "not_found" });
    } catch {
      if (response.destroyed) return;
      if (response.headersSent) { response.destroy(); return; }
      options.logger.error("HTTP routing failed", { stage: "http_routing" });
      sendJson(response, 500, { error: "internal_error" });
    }
  };
}

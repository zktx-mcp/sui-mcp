import type { IncomingMessage, ServerResponse } from "node:http";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { predictInputSchema } from "../core/read/deepbookPredict.js";
import { savedPageSchema, type SavedPage } from "../core/session/predictRounds.js";
import { PREDICT_GAMES, PREDICT_PROOF, PREDICT_SELECTION, PREDICT_API, PREDICT_HEADER, PREDICT_PAGE, PREDICT_POLL_MS, type PredictObservation } from "../core/read/predictObservation.js";
import type { Logger } from "../runtime/logger.js";
import { validateHostOrigin } from "./middleware/hostOrigin.js";
import { sendJson } from "../runtime/shared/http.js";
import { ALLOWED_HOSTNAMES } from "./reviewServerPolicy.js";

// The shared runtime serves authenticated private MCP/control routes itself.
// The public page and market read never carry a personal viewing grant.
type Predict = { url: string; saved?(proof:string,page:SavedPage):unknown; read(input: { amount?: string | undefined }, signal: AbortSignal): Promise<PredictObservation> };
export function createReviewRequestHandler(options: { logger: Logger; predict?: Predict }) {
  const predict = options.predict;
  const location = predict && new URL(predict.url);
  let active = false, nextStart = 0;
  return async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    try {
      const source = validateHostOrigin(request, { allowedHostnames: ALLOWED_HOSTNAMES });
      if (!source.ok) { sendJson(response, source.status, { error: source.reason }); return; }
      const url = new URL(request.url ?? "/", "http://localhost");
      if (url.searchParams.has("token")) { sendJson(response, 400, { error: "token_query_not_supported" }); return; }
      const path = request.url?.split("?", 1)[0];
      if (predict && location && request.method === "GET" && (path === PREDICT_PAGE || path === PREDICT_API || path === PREDICT_GAMES)) {
        response.setHeader("cache-control","no-store");
        const headers = request.headers;
        if (headers.host !== location.host || (headers.origin !== undefined && headers.origin !== location.origin) ||
            headers.authorization !== undefined || (path !== PREDICT_PAGE &&
              (headers[PREDICT_HEADER] !== "1" || headers.cookie !== undefined))) {
          sendJson(response, 403, { error: "invalid_request_origin" }); return;
        }
        response.setHeader("x-content-type-options", "nosniff");
        response.setHeader("referrer-policy", "no-referrer");
        response.setHeader("cross-origin-resource-policy", "same-origin");
        if (path === PREDICT_PAGE) {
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
      options.logger.error("HTTP routing failed", { stage: "http_routing" });
      sendJson(response, 500, { error: "internal_error" });
    }
  };
}

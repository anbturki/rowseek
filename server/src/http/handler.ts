import type { Logger } from "../logger";
import type { Cors } from "./cors";
import { refusalResponse } from "./problem-response";
import { findRoute, type Routes } from "./routes";

export interface HandlerDeps {
  readonly routes: Routes;
  readonly cors: Cors;
  readonly logger: Logger;
  /** Whether the database answers. */
  isReady(): Promise<boolean>;
}

const HEALTH_PATH = "/healthz";
const READINESS_PATH = "/readyz";
const REQUEST_ID = "x-request-id";

async function readiness(isReady: () => Promise<boolean>): Promise<Response> {
  if (await isReady()) return Response.json({ status: "ok" });
  return Response.json({ status: "unavailable" }, { status: 503 });
}

export function createHandler({ routes, cors, logger, isReady }: HandlerDeps) {
  async function answer(request: Request, url: URL, log: Logger) {
    if (cors.isPreflight(request)) return cors.preflight(request, url.pathname);
    try {
      const { route, params } = findRoute(routes, request.method, url.pathname);
      return await route.answer({ request, url, params, logger: log });
    } catch (error) {
      return refusalResponse(log, error, url.pathname);
    }
  }

  return async function handle(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === HEALTH_PATH) return Response.json({ status: "ok" });
    if (url.pathname === READINESS_PATH) return readiness(isReady);
    const startedAt = performance.now();
    const requestId = crypto.randomUUID();
    const log = logger.child({ requestId });
    const response = await answer(request, url, log);
    response.headers.set(REQUEST_ID, requestId);
    cors.allow(request, response.headers);
    const durationMs = Math.round(performance.now() - startedAt);
    const { method } = request;
    log.info({ method, status: response.status, durationMs }, "answered");
    return response;
  };
}

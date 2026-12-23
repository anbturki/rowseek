import { AppError } from "../errors";
import { problemOf } from "./problem-response";

const ANY_ORIGIN = "*";
const PREFLIGHT_METHOD = "OPTIONS";

const PREFLIGHT_HEADERS = {
  "access-control-allow-methods": "GET, POST, DELETE",
  "access-control-allow-headers": "authorization, content-type",
  "access-control-max-age": "600",
};

/** CORS (Fetch Standard) for the configured origins. No credentials: every call names its caller by a header. */
export function createCors(allowedOrigins: readonly string[]) {
  function allowedOriginOf(request: Request): string | null {
    const origin = request.headers.get("origin");
    if (origin === null) return null;
    const isAllowed =
      allowedOrigins.includes(ANY_ORIGIN) || allowedOrigins.includes(origin);
    return isAllowed ? origin : null;
  }

  return {
    isPreflight: (request: Request) => request.method === PREFLIGHT_METHOD,

    preflight(request: Request, instance: string): Response {
      if (allowedOriginOf(request) === null) {
        return problemOf(new AppError("origin_not_allowed"), instance);
      }
      return new Response(null, { status: 204, headers: PREFLIGHT_HEADERS });
    },

    allow(request: Request, headers: Headers): void {
      headers.append("vary", "Origin");
      const origin = allowedOriginOf(request);
      if (origin === null) return;
      headers.set("access-control-allow-origin", origin);
      headers.set("access-control-expose-headers", "x-request-id");
    },
  };
}

export type Cors = ReturnType<typeof createCors>;

import { STATUS_CODES } from "node:http";
import { AppError, type ErrorCode } from "../errors";
import type { Logger } from "../logger";

const PROBLEM_CONTENT_TYPE = "application/problem+json";

/** RFC 9110 section 11.6.1: a 401 names the scheme it takes; RFC 6750 section 3 adds why a sent token failed. */
const CHALLENGES: Partial<Record<ErrorCode, string>> = {
  unauthorized: "Bearer",
  token_invalid: 'Bearer error="invalid_token"',
};

const ALLOW = "allow";

function headersOf(error: AppError): Record<string, string> {
  const headers: Record<string, string> = {
    "content-type": PROBLEM_CONTENT_TYPE,
    "cache-control": "no-store",
  };
  const challenge = CHALLENGES[error.code];
  if (challenge !== undefined) headers["www-authenticate"] = challenge;
  const allow = error.extensions?.allow;
  if (allow !== undefined) headers[ALLOW] = allow;
  return headers;
}

/** RFC 9457: `about:blank` says the status alone names the problem's type; `code` is the stable name a program reads. */
export function problemOf(error: AppError, instance: string): Response {
  const body = {
    type: "about:blank",
    title: STATUS_CODES[error.status],
    status: error.status,
    detail: error.message,
    instance,
    code: error.code,
    ...error.extensions,
  };
  return Response.json(body, {
    status: error.status,
    headers: headersOf(error),
  });
}

/** What an operator needs to find a failure and nothing a request or a row carries: a driver's message may quote a value, so only its name, SQLSTATE and stack frames are kept. */
export function failureOf(error: unknown) {
  if (!(error instanceof Error)) return { type: typeof error };
  const lines = (error.stack ?? "").split("\n").map((line) => line.trim());
  return {
    type: error.name,
    code: "code" in error ? String(error.code) : undefined,
    frames: lines.filter((line) => line.startsWith("at ")).slice(0, 5),
  };
}

/** A refusal as its problem; anything else logged and answered as `internal`. */
export function refusalResponse(
  logger: Logger,
  error: unknown,
  instance: string,
): Response {
  if (error instanceof AppError) {
    if (error.cause !== undefined) {
      logger.warn(
        { ...failureOf(error.cause), refusal: error.code },
        "refused",
      );
    }
    return problemOf(error, instance);
  }
  logger.error(failureOf(error), "request failed");
  return problemOf(new AppError("internal"), instance);
}

import { ERROR_CODES, type ErrorCode } from "./error-codes.js";
import { isFields } from "./guards.js";

interface SearchFailure {
  readonly status: number;
  /** Stable; `null` when something between you and the server answered. */
  readonly code: ErrorCode | null;
  readonly message: string;
  /** The request's id in the server's log. */
  readonly requestId: string | null;
  /** The body field refused, as a JSON Pointer. */
  readonly pointer: string | null;
}

/** A refusal or failure the server answered. */
export class SearchError extends Error {
  readonly status: number;
  readonly code: ErrorCode | null;
  readonly requestId: string | null;
  readonly pointer: string | null;

  constructor(failure: SearchFailure) {
    super(failure.message);
    this.name = "SearchError";
    this.status = failure.status;
    this.code = failure.code;
    this.requestId = failure.requestId;
    this.pointer = failure.pointer;
  }
}

function textOf(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

export async function searchErrorOf(response: Response): Promise<SearchError> {
  const body: unknown = await response.json().catch(() => null);
  const problem = isFields(body) ? body : {};
  return new SearchError({
    status: response.status,
    code: ERROR_CODES.find((code) => code === problem.code) ?? null,
    message: textOf(problem.detail) ?? `the server answered ${response.status}`,
    requestId: response.headers.get("x-request-id"),
    pointer: textOf(problem.pointer),
  });
}

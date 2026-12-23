import type { ErrorCode } from "../../client/src/error-codes";
import { SEARCH_DOCUMENT_KEY_MAX_BYTES } from "./constants";

export type { ErrorCode };

interface Refusal {
  readonly status: number;
  readonly message: string;
}

const REFUSALS = {
  bad_request: { status: 400, message: "This request could not be read." },
  unauthorized: {
    status: 401,
    message: "This request needs an access token or the admin key.",
  },
  token_invalid: {
    status: 401,
    message: "This access token is not valid. Sign in again, then try again.",
  },
  admin_key_required: {
    status: 403,
    message: "This call needs the admin key.",
  },
  forbidden: {
    status: 403,
    message:
      "The caller's role may not read this table, or a column this index was made from.",
  },
  origin_not_allowed: {
    status: 403,
    message: "This origin is not one the server allows.",
  },
  not_found: { status: 404, message: "There is nothing at this path." },
  method_not_allowed: {
    status: 405,
    message: "This path does not take this method.",
  },
  conflict: { status: 409, message: "An index with this name exists." },
  unprocessable: {
    status: 422,
    message: "A value in this request is missing or not one it takes.",
  },
  cursor_invalid: {
    status: 422,
    message:
      "This cursor was not issued for this query and caller. Start from the first page.",
  },
  internal: { status: 500, message: "Something went wrong on the server." },
  unavailable: {
    status: 503,
    message: "The server cannot answer right now. Try again shortly.",
  },
  search_index_not_found: {
    status: 404,
    message: "There is no search index with this id or name.",
  },
  search_index_invalid: {
    status: 422,
    message:
      "This index definition cannot be kept. Give it a short name and between one and the allowed number of uniquely named fields, each with a weight from A to D.",
  },
  search_index_limit_reached: {
    status: 409,
    message:
      "This server holds as many indexes as it may. Delete one before adding another.",
  },
  search_index_rebuilding: {
    status: 409,
    message: "This index has lost its documents. Rebuild it, then try again.",
  },
  search_capability_unavailable: {
    status: 409,
    message: "Vector search needs the pgvector extension in this database.",
  },
  search_language_unavailable: {
    status: 422,
    message:
      "This database has no text search configuration for this language.",
  },
  search_vector_dimensions_invalid: {
    status: 422,
    message:
      "This vector does not have the number of dimensions the index takes.",
  },
  search_document_invalid: {
    status: 422,
    message: `A row cannot be indexed. Its key must be within ${SEARCH_DOCUMENT_KEY_MAX_BYTES} bytes, its text without null characters and its vector values finite and within range.`,
  },
  search_query_invalid: {
    status: 422,
    message:
      "This query is not one the index can run. Give the text or vector its mode needs, within the length and result limits.",
  },
  search_query_timeout: {
    status: 503,
    message:
      "This took longer than it may, or waited too long for a table in use. Try again shortly, or try a narrower query.",
  },
  search_batch_too_large: {
    status: 413,
    message: "This write carries more documents or text than one write takes.",
  },
  search_source_invalid: {
    status: 422,
    message:
      "This table or column cannot feed a search index. Pick a table with a one-column primary key, and for each use a column that GET /v1/tables shows for it.",
  },
  search_filter_invalid: {
    status: 422,
    message:
      "This filter is not one the index takes. Filter on the index's filter fields only, with an operator and values of the field's kind.",
  },
  search_vector_unavailable: {
    status: 409,
    message: "This index holds no vectors, or the database has no pgvector.",
  },
  search_embedding_unavailable: {
    status: 409,
    message:
      "This embedding model is not configured on this server. Set its key or URL.",
  },
  search_embedding_failed: {
    status: 502,
    message:
      "The embedding provider could not embed this text. Check its key and URL, then try again.",
  },
} as const satisfies Record<ErrorCode, Refusal>;

export interface AppErrorOptions {
  /** Extra members of the problem body (RFC 9457 section 3.2). */
  readonly extensions?: Readonly<Record<string, string>>;
  /** For the server's log only. */
  readonly cause?: unknown;
}

/** The one error a refusal is thrown as; anything else is answered as `internal`, its message never sent. */
export class AppError extends Error {
  readonly status: number;
  readonly extensions: Readonly<Record<string, string>> | undefined;

  constructor(
    readonly code: ErrorCode,
    options: AppErrorOptions = {},
  ) {
    super(REFUSALS[code].message, { cause: options.cause });
    this.name = "AppError";
    this.status = REFUSALS[code].status;
    this.extensions = options.extensions;
  }
}

export function throwAppError(
  code: ErrorCode,
  options?: AppErrorOptions,
): never {
  throw new AppError(code, options);
}

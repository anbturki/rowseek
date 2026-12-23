import { SEARCH_MODE, type SearchSettingsDocument } from "../constants";
import { EmbeddingProviderError } from "../embeddings/embedding-provider";
import { AppError } from "../errors";
import { type CatchUpNotices, catchUp } from "./query-catch-up";
import { readableColumnsOf } from "./readable-columns";
import {
  decodePosition,
  encodePosition,
  type RuntimePosition,
} from "./runtime-position";
import { type SearchCaller, subjectOf } from "./search-caller";
import type {
  SearchIndex,
  SearchIndexRecord,
  SearchQuery,
} from "./search-index";
import type { CursorSeal, SearchEmbedders, SearchRows } from "./search-ports";
import { requireQueryInput } from "./search-rules";
import type { ScanBounds, SearchRowHit } from "./visible-page";
import { readPage } from "./visible-query";

export type { SearchRowHit } from "./visible-page";

/** A query as the request carries it, its page apart. */
export type SearchQueryInput = Omit<SearchQuery, "cursor" | "limit">;

export interface SearchQueryRequest {
  readonly caller: SearchCaller;
  /** The index's id or name. */
  readonly index: string;
  readonly query: SearchQueryInput;
  readonly limit: number | null;
  readonly cursor: string | null;
}

export interface SearchRowPage {
  readonly data: readonly SearchRowHit[];
  readonly nextCursor: string | null;
}

export interface SearchQueryDeps {
  readonly engine: SearchIndex;
  readonly rows: SearchRows;
  readonly settings: SearchSettingsDocument;
  readonly embedders: SearchEmbedders;
  readonly seal: CursorSeal;
  /** How far one query reads the engine to fill a page with rows the caller may read. */
  readonly scanBounds: ScanBounds;
  readonly catchUpNotices: CatchUpNotices;
  now(): Date;
}

const VECTOR_MODES: readonly string[] = [
  SEARCH_MODE.vector,
  SEARCH_MODE.hybrid,
];

/** A cursor belongs to the query and the caller that it was issued to: the index, who reads, and every field that orders or narrows its hits. */
function scopeOf(request: SearchQueryRequest, indexId: string): string {
  const { query, caller } = request;
  return JSON.stringify([
    indexId,
    caller.role,
    subjectOf(caller),
    query.mode,
    query.text,
    query.vector,
    query.filters ?? [],
    query.prefix ?? false,
    query.typoTolerance ?? false,
    query.maxDistance ?? null,
  ]);
}

/** A hit's ranks count every document, hidden rows too: only the admin key may see them. */
function refuseExplain(request: SearchQueryRequest): void {
  const isHiddenRanked =
    request.query.explain === true && request.caller.role !== null;
  if (isHiddenRanked) throw new AppError("admin_key_required");
}

/** The query's vector: the caller's own, or its text embedded by the index's model where a vector ranking needs one. */
async function vectorOf(
  deps: SearchQueryDeps,
  request: SearchQueryRequest,
  index: SearchIndexRecord,
): Promise<readonly number[] | null> {
  const { query } = request;
  const needsEmbedding =
    query.vector === null &&
    query.text !== null &&
    VECTOR_MODES.includes(query.mode);
  if (!needsEmbedding || query.text === null) return query.vector;
  const embedder = await deps.embedders.embedderFor(index);
  if (embedder === null) return null;
  try {
    const [vector] = await embedder.embed([query.text]);
    return vector ?? null;
  } catch (error) {
    if (error instanceof EmbeddingProviderError) {
      throw new AppError("search_embedding_failed");
    }
    throw error;
  }
}

async function positionOf(
  deps: SearchQueryDeps,
  scope: string,
  cursor: string | null,
): Promise<RuntimePosition | null> {
  if (cursor === null) return null;
  const opened = await deps.seal.open(scope, cursor);
  const position = opened === null ? null : decodePosition(opened);
  if (position === null) throw new AppError("cursor_invalid");
  return position;
}

async function cursorOf(
  deps: SearchQueryDeps,
  scope: string,
  next: RuntimePosition | null,
): Promise<string | null> {
  if (next === null) return null;
  return deps.seal.seal(scope, encodePosition(next));
}

/**
 * One query on one index: the columns the caller reads (an index made from
 * one it may not is refused before any work), a bounded catch-up of changed
 * rows, then the engine's hits with every hit's row read back as the caller,
 * so the source table's row level security decides what is answered: the
 * page's ranks, size and cursor included. Only `nextCursor: null` ends a list.
 */
export async function runSearchQuery(
  deps: SearchQueryDeps,
  request: SearchQueryRequest,
): Promise<SearchRowPage> {
  const { engine, rows, settings, embedders, now } = deps;
  const { caller } = request;
  const limit = request.limit ?? settings.defaultResultLimit;
  if (limit > settings.maxResultLimit) {
    throw new AppError("search_query_invalid");
  }
  refuseExplain(request);
  const index = await engine.resolveIndex(request.index);
  const columns = await readableColumnsOf(rows, caller, index);
  requireQueryInput(index, { ...request.query, limit }, settings);
  const notices = deps.catchUpNotices;
  await catchUp({ engine, rows, settings, embedders, notices, now }, index);
  const scope = scopeOf(request, index.id);
  const position = await positionOf(deps, scope, request.cursor);
  const vector = await vectorOf(deps, request, index);
  const page = await readPage({
    read: {
      engine,
      rows,
      indexId: index.id,
      caller,
      query: { ...request.query, vector },
      source: index.source,
      columns,
      bounds: deps.scanBounds,
      scan: { scanned: 0, reads: 0 },
    },
    settings,
    position,
    limit,
  });
  return {
    data: page.data,
    nextCursor: await cursorOf(deps, scope, page.next),
  };
}

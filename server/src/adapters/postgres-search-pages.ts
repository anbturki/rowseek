import type {
  SearchHit,
  SearchIndexRecord,
  SearchQuery,
  SearchResultPage,
} from "../application/search-index";
import type { SearchSettingsDocument } from "../constants";
import { encodeCursor, type SearchCursor } from "./postgres-search-cursor";
import type { SqlParams } from "./postgres-search-documents";
import type { KeywordRead } from "./postgres-search-keyword";
import type { InstalledExtensions } from "./postgres-search-probe";

/** What one query reads beside its own fields: the index, the settings and the extensions usable now. */
export interface QueryContext {
  readonly index: SearchIndexRecord;
  readonly settings: SearchSettingsDocument;
  readonly extensions: InstalledExtensions;
}

/** A hit and the value its page's cursor continues after (its score, or a vector read's distance). */
export interface RankedHit {
  readonly hit: SearchHit;
  readonly order: number;
}

/** One query, checked and with its cursor read. */
export interface PageRead {
  readonly context: QueryContext;
  readonly query: SearchQuery;
  readonly limit: number;
  readonly after: SearchCursor | null;
  readonly readAt: string;
}

export function depthOf(read: PageRead): number {
  return read.after?.depth ?? 0;
}

/** The cursor that goes on after the `at`th hit of this page. */
function cursorAfter(read: PageRead, ranked: RankedHit, at: number): string {
  const cursor = {
    value: ranked.order,
    key: ranked.hit.key,
    depth: depthOf(read) + at + 1,
  };
  return encodeCursor(read.query.mode, cursor);
}

/** The first `limit` hits, a cursor after the last when one more was read, and each hit's own cursor when the query asked for them. */
export function pageOf(
  read: PageRead,
  ranked: readonly RankedHit[],
): SearchResultPage {
  const shown = ranked.slice(0, read.limit);
  const last = shown.at(-1);
  const hasMore = ranked.length > read.limit && last !== undefined;
  const page = {
    readAt: read.readAt,
    data: shown.map(({ hit }) => hit),
    nextCursor: hasMore ? cursorAfter(read, last, shown.length - 1) : null,
  };
  if (read.query.positions !== true) return page;
  const positions = shown.map((each, at) => cursorAfter(read, each, at));
  return { ...page, positions };
}

export function keywordReadOf(read: PageRead): KeywordRead {
  return {
    index: read.context.index,
    settings: read.context.settings,
    text: read.query.text ?? "",
    prefix: read.query.prefix ?? false,
    filters: read.query.filters ?? [],
  };
}

/** Rows ranked below the last page's last on the alias `r`: a lower score, or the same one and a later key. */
export function belowSql(
  after: SearchCursor | null,
  params: SqlParams,
): string {
  if (after === null) return "true";
  const score = `${params.add(after.value)}::pg_catalog.float8`;
  const key = params.add(after.key);
  return `(r.score operator(pg_catalog.<) ${score} or (r.score operator(pg_catalog.=) ${score} and r.key operator(pg_catalog.>) ${key}))`;
}

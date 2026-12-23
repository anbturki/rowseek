import type {
  SearchFilter,
  SearchIndexRecord,
  SearchVectorSpec,
} from "../application/search-index";
import {
  SEARCH_HNSW_EF_SEARCH_MAXIMUM,
  SEARCH_STALE_VECTOR_MODE,
  type SearchSettingsDocument,
} from "../constants";
import type { SearchCursor } from "./postgres-search-cursor";
import type { SearchSql } from "./postgres-search-database";
import { currentSql, type SqlParams } from "./postgres-search-documents";
import { filterSqlOf } from "./postgres-search-filters";
import type { InstalledExtension } from "./postgres-search-probe";
import {
  documentsTableOf,
  vectorSqlOf,
  vectorText,
} from "./postgres-search-tables";

/** What a vector ranking reads: the index's vectors, the query's vector and options, and the page it continues. */
export interface VectorRead {
  readonly index: SearchIndexRecord;
  readonly spec: SearchVectorSpec;
  readonly extension: InstalledExtension;
  readonly vector: readonly number[];
  readonly filters: readonly SearchFilter[];
  readonly maxDistance: number | null;
  readonly after: SearchCursor | null;
}

/** pgvector 0.8's iterative scan: a filtered or paged read scans on until it has the rows it asked for, in exact order, up to `hnsw.max_scan_tuples` (README, "Iterative Index Scans"). */
const STRICT_ORDER = "strict_order";

/** Rows past the last page's last: a farther distance, or the same one and a later key. */
function afterSql(nearness: string, after: SearchCursor, params: SqlParams) {
  const distance = `${params.add(after.value)}::pg_catalog.float8`;
  const key = params.add(after.key);
  return `((${nearness}) operator(pg_catalog.>) ${distance} or ((${nearness}) operator(pg_catalog.=) ${distance} and d.key operator(pg_catalog.>) ${key}))`;
}

function conditionsOf(read: VectorRead, nearness: string, params: SqlParams) {
  const conditions = [
    "d.embedding is not null",
    filterSqlOf(read.index, read.filters, params),
  ];
  const staleVectors = read.index.vector?.embedding?.staleVectors;
  if (staleVectors !== SEARCH_STALE_VECTOR_MODE.keep) {
    conditions.push(currentSql(read.index, params));
  }
  if (read.maxDistance !== null) {
    const bound = `${params.add(read.maxDistance)}::pg_catalog.float8`;
    conditions.push(`(${nearness}) operator(pg_catalog.<=) ${bound}`);
  }
  if (read.after !== null) {
    conditions.push(afterSql(nearness, read.after, params));
  }
  return conditions.join(" and ");
}

/**
 * The nearest rows that pass the conditions, nearest first, at most
 * `rows`; ordered by the very expression the HNSW index holds, or the
 * planner cannot walk it.
 */
export function vectorSelect(
  read: VectorRead,
  rows: number,
  params: SqlParams,
): string {
  const { type, distance } = vectorSqlOf(read.spec, read.extension);
  const query = `${params.add(vectorText(read.vector))}::${type}`;
  const nearness = `(d.embedding::${type}) ${distance} ${query}`;
  const conditions = conditionsOf(read, nearness, params);
  return `select d.key, (${nearness})::pg_catalog.float8 as distance
    from ${documentsTableOf(read.index.id)} d
    where ${conditions}
    order by ${nearness}
    limit ${params.add(rows)}`;
}

/** An HNSW scan answers at most `hnsw.ef_search` rows (pgvector README, "Query Options"): widened to the rows wanted, up to its ceiling, and scanning on past rows the conditions drop. */
export async function setScanBreadth(
  sql: SearchSql,
  settings: SearchSettingsDocument,
  rows: number,
): Promise<void> {
  const wanted = Math.max(settings.vectorSearchEffort, rows);
  const breadth = Math.min(wanted, SEARCH_HNSW_EF_SEARCH_MAXIMUM);
  await sql.query(
    "select pg_catalog.set_config('hnsw.ef_search', $1, true), pg_catalog.set_config('hnsw.iterative_scan', $2, true), pg_catalog.set_config('hnsw.max_scan_tuples', $3, true)",
    [String(breadth), STRICT_ORDER, String(settings.vectorMaxScan)],
  );
}

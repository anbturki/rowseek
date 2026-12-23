import type { SearchDocumentCount } from "../application/search-index";
import { requireIndexId } from "../application/search-index-rules";
import { SEARCH_INDEX_STATUS } from "../constants";
import type { SearchSql } from "./postgres-search-database";
import { INDEXES } from "./postgres-search-schema";
import { documentsTableOf, wholeNumberText } from "./postgres-search-tables";

const STATUSES = `select id::pg_catalog.text, status from ${INDEXES}
  where id operator(pg_catalog.=) any ($1::pg_catalog.uuid[])`;

const NONE: SearchDocumentCount = { count: 0, isAtLeast: false };

/** One bounded count per table, numbered by its place in `indexIds`: each reads at most `$1` rows, so a large index is never read whole. */
function countsSql(indexIds: readonly string[]): string {
  const parts = indexIds.map(
    (id, at) =>
      `select ${wholeNumberText(at)}, pg_catalog.count(*)::pg_catalog.int8 from (select from ${documentsTableOf(id)} limit $1) as held`,
  );
  return parts.join(" union all ");
}

function countOf(rows: number, cap: number): SearchDocumentCount {
  if (rows > cap) return { count: cap, isAtLeast: true };
  return { count: rows, isAtLeast: false };
}

/** The documents each index holds, read in one statement: an index being rebuilt has no table and holds none; an id with no index is left out. */
export async function countDocuments(
  sql: SearchSql,
  ids: readonly string[],
  cap: number,
): Promise<ReadonlyMap<string, SearchDocumentCount>> {
  const counts = new Map<string, SearchDocumentCount>();
  if (!ids.length) return counts;
  const statuses = await sql.query(STATUSES, [ids.map(requireIndexId)]);
  const counted: string[] = [];
  for (const [id, status] of statuses) {
    if (status === SEARCH_INDEX_STATUS.rebuilding) counts.set(String(id), NONE);
    else counted.push(String(id));
  }
  if (!counted.length) return counts;
  const rows = await sql.query(countsSql(counted), [cap + 1]);
  for (const [at, held] of rows) {
    const id = counted[Number(at)];
    if (id !== undefined) counts.set(id, countOf(Number(held), cap));
  }
  return counts;
}

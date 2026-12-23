import { AppError } from "../errors";
import type { SearchCaller } from "./search-caller";
import type { SearchIndexRecord } from "./search-index";
import type { SearchRows } from "./search-ports";

/** Every source column whose values reach a hit: the key it answers, the text it matches and highlights, the filters it narrows by, and the columns its vectors come from. */
function columnsReadBy(index: SearchIndexRecord): readonly string[] {
  const names: string[] = [];
  names.push(index.source.keyColumn);
  names.push(...index.fields.map(({ name }) => name));
  names.push(...index.filters.map(({ name }) => name));
  const column = index.vector?.column ?? null;
  if (column !== null) names.push(column);
  names.push(...(index.vector?.embedding?.columns ?? []));
  return names;
}

/**
 * The source columns the caller reads, read once a query in its own scope.
 * A caller under row level security is refused `forbidden` an index that
 * reads a column it may not: matches, highlights, filters, typo matches and
 * vector distances all come from the index's copy of those columns, so any
 * answer would tell of values the column privilege withholds. The owner
 * reads every column.
 */
export async function readableColumnsOf(
  rows: SearchRows,
  caller: SearchCaller,
  index: SearchIndexRecord,
): Promise<readonly string[]> {
  const { source } = index;
  const columns = await rows.readableColumns(caller, source);
  if (caller.role === null) return columns;
  const readable = new Set(columns);
  const isWithheld = columnsReadBy(index).some((name) => !readable.has(name));
  if (isWithheld) throw new AppError("forbidden");
  return columns;
}

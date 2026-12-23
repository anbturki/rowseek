import { isFilterValueOf } from "../application/search-filter-rules";
import type { SearchFilterValue } from "../application/search-index";
import type {
  SearchSourceRead,
  SearchSourceRow,
} from "../application/search-source-documents";
import { keyTextSql, quotedIdentifier } from "./postgres-text";

/** The columns one row is read as, in `sourceRowOf`'s order: every name a quoted identifier the index's catalogue lookup found. */
function selectedColumns(read: SearchSourceRead): string {
  const { schema, table, keyColumn } = read.source;
  const key = `t.${quotedIdentifier(keyColumn)}`;
  const texts = read.textColumns.map(
    (column) => `t.${quotedIdentifier(column)}::pg_catalog.text`,
  );
  const filters = read.filters.map(
    ({ name }) => `pg_catalog.to_jsonb(t.${quotedIdentifier(name)})`,
  );
  const vector =
    read.vectorColumn === null
      ? "null::pg_catalog.text"
      : `t.${quotedIdentifier(read.vectorColumn)}::pg_catalog.text`;
  const embedded = read.embedColumns.map(
    (column) => `t.${quotedIdentifier(column)}::pg_catalog.text`,
  );
  const columns = [keyTextSql(key), ...texts, ...filters, vector];
  return `${[...columns, ...embedded].join(", ")}
    from ${quotedIdentifier(schema)}.${quotedIdentifier(table)} t`;
}

function keyOf(read: SearchSourceRead): string {
  return `t.${quotedIdentifier(read.source.keyColumn)}`;
}

/** The read of one backfill page: `$1` true reads from the first key, else after `$2`; `$3` rows at most. */
export function sourceRowsAfterSql(read: SearchSourceRead): string {
  const key = keyOf(read);
  return `select ${selectedColumns(read)}
    where $1::pg_catalog.bool or ${key} operator(pg_catalog.>) $2
    order by ${key} limit $3`;
}

/** The rows of a sync batch's keys: `$1` is left untyped, so Postgres reads it as an array of the key column's own type and its index serves the lookup (PostgreSQL 18 docs, 10.2 Operators). */
export function keyedSourceRowsSql(read: SearchSourceRead): string {
  return `select ${selectedColumns(read)}
    where ${keyOf(read)} operator(pg_catalog.=) any ($1)`;
}

function textOrNull(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function isNumberList(value: unknown): value is number[] {
  return (
    Array.isArray(value) && value.every((each) => typeof each === "number")
  );
}

/** pgvector's text form, `[1,2,3]`, is a JSON array of numbers. */
function vectorOf(text: unknown): readonly number[] | null {
  if (typeof text !== "string") return null;
  const parsed: unknown = JSON.parse(text);
  return isNumberList(parsed) ? parsed : null;
}

/** One row as the statements above select it: the key, each text column, each filter value, the vector. A value of another kind than its field's (a numeric `NaN`) reads as none. */
export function sourceRowOf(
  read: SearchSourceRead,
  row: readonly unknown[],
): SearchSourceRow {
  const [key, ...rest] = row;
  const textValues = rest.slice(0, read.textColumns.length);
  const filterValues = rest.slice(
    read.textColumns.length,
    read.textColumns.length + read.filters.length,
  );
  const texts: Record<string, string | null> = {};
  for (const [at, column] of read.textColumns.entries()) {
    texts[column] = textOrNull(textValues[at]);
  }
  const filters: Record<string, SearchFilterValue> = {};
  for (const [at, field] of read.filters.entries()) {
    const value = filterValues[at];
    filters[field.name] = isFilterValueOf(field.type, value) ? value : null;
  }
  const vectorAt = read.textColumns.length + read.filters.length;
  const embedTexts = rest.slice(vectorAt + 1).map(textOrNull);
  return {
    key: String(key),
    texts,
    filters,
    vector: vectorOf(rest[vectorAt]),
    embedTexts,
  };
}

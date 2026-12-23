import type {
  SearchField,
  SearchFilterField,
  SearchIndexRecord,
  SearchIndexSpec,
  SearchSource,
  SearchVectorSpec,
} from "../application/search-index";
import {
  isOneOf,
  SEARCH_FILTER_TYPES,
  SEARCH_INDEX_STATUSES,
  SEARCH_LANGUAGES,
  SEARCH_TEXT_WEIGHTS,
  SEARCH_VECTOR_METRICS,
} from "../constants";
import {
  embeddingOfRow,
  embeddingValueOf,
} from "./postgres-search-embedding-record";

/** `created_at` as ISO 8601 text with its milliseconds, whatever the driver does with a `timestamptz`. */
const CREATED_AT = `pg_catalog.to_char(pg_catalog.timezone('UTC', created_at), 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;

/** Every column a record is read from, in `recordOf`'s order. */
export const RECORD_COLUMNS = `id::pg_catalog.text, name, language, fields, vector_dimensions, vector_metric, status, ${CREATED_AT},
  filters, source_schema, source_table, source_key, vector_column, backfill_after, backfilled_rows::pg_catalog.text, embedding, backfill_run`;

function shapeError(): TypeError {
  return new TypeError("a search index row holds another shape");
}

function propertyOf(value: unknown, key: string): unknown {
  const isObject = typeof value === "object" && value !== null;
  return isObject && key in value ? Reflect.get(value, key) : undefined;
}

function fieldOf(value: unknown): SearchField {
  const name = propertyOf(value, "name");
  const weight = propertyOf(value, "weight");
  const isField =
    typeof name === "string" && isOneOf(SEARCH_TEXT_WEIGHTS, weight);
  if (!isField) throw shapeError();
  return { name, weight };
}

function filterOf(value: unknown): SearchFilterField {
  const name = propertyOf(value, "name");
  const type = propertyOf(value, "type");
  const isFilter =
    typeof name === "string" && isOneOf(SEARCH_FILTER_TYPES, type);
  if (!isFilter) throw shapeError();
  return { name, type };
}

function textOrNull(value: unknown): string | null {
  return value === null ? null : String(value);
}

function vectorOf(
  [dimensions, metric, column]: readonly unknown[],
  embedding: unknown,
): SearchVectorSpec | null {
  if (dimensions === null) return null;
  if (!isOneOf(SEARCH_VECTOR_METRICS, metric)) throw shapeError();
  return {
    dimensions: Number(dimensions),
    metric,
    column: textOrNull(column),
    embedding: embeddingOfRow(embedding),
  };
}

function sourceOf(schema: unknown, table: unknown, key: unknown): SearchSource {
  return {
    schema: String(schema),
    table: String(table),
    keyColumn: String(key),
  };
}

function listOf(value: unknown): readonly unknown[] {
  if (!Array.isArray(value)) throw shapeError();
  return value;
}

export function recordOf(row: readonly unknown[]): SearchIndexRecord {
  const [id, name, language, fields, dimensions, metric, status, createdAt] =
    row;
  const [filters, schema, table, key, vectorColumn, after, rows] = row.slice(8);
  const [embedding, backfillRun] = row.slice(15);
  const isKnownShape =
    isOneOf(SEARCH_LANGUAGES, language) &&
    isOneOf(SEARCH_INDEX_STATUSES, status);
  if (!isKnownShape) throw shapeError();
  return {
    id: String(id),
    name: String(name),
    language,
    fields: listOf(fields).map(fieldOf),
    filters: listOf(filters).map(filterOf),
    vector: vectorOf([dimensions, metric, vectorColumn], embedding),
    source: sourceOf(schema, table, key),
    status,
    backfill: {
      run: Number(backfillRun),
      after: textOrNull(after),
      rows: Number(rows),
    },
    createdAt: new Date(String(createdAt)),
  };
}

/** The spec's columns for its insert, in `INSERT`'s order after `status`. */
export function insertValuesOf(spec: SearchIndexSpec) {
  const fields = spec.fields.map(({ name, weight }) => ({ name, weight }));
  const filters = spec.filters.map(({ name, type }) => ({ name, type }));
  return [
    spec.name,
    spec.language,
    JSON.stringify(fields),
    spec.vector?.dimensions ?? null,
    spec.vector?.metric ?? null,
    JSON.stringify(filters),
    spec.source.schema,
    spec.source.table,
    spec.source.keyColumn,
    spec.vector?.column ?? null,
    embeddingValueOf(spec),
  ];
}

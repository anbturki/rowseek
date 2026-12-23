import {
  DEFAULT_PAGE_LIMIT,
  isOneOf,
  PAGE_LIMIT_MAX,
  PAGE_LIMIT_MIN,
  POSTGRES_IDENTIFIER_MAX_BYTES,
  SEARCH_CAPABILITY,
  SEARCH_FILTER_TYPES,
  SEARCH_INDEX_NAME_MAX_LENGTH,
  SEARCH_INDEX_STATUS,
  SEARCH_LANGUAGES,
  SEARCH_TEXT_WEIGHTS,
  SEARCH_VECTOR_DIMENSIONS,
  SEARCH_VECTOR_METRICS,
  type SearchSettingsDocument,
} from "../constants";
import { throwAppError } from "../errors";
import { isEmbeddingKept } from "./search-embedding-rules";
import type {
  SearchField,
  SearchFilterField,
  SearchIndexPageRequest,
  SearchIndexRecord,
  SearchIndexSpec,
  SearchProbe,
  SearchSource,
} from "./search-index";

const UUID_SHAPE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const NUL = "\u0000";

/** Whether `text` holds the one character Postgres text and JSON refuse. */
export function holdsNul(text: string): boolean {
  return text.includes(NUL);
}

/** An id that is no uuid names no index: the same answer as one that is gone. */
export function requireIndexId(id: string): string {
  if (!UUID_SHAPE.test(id)) throwAppError("search_index_not_found");
  return id;
}

/** The page asked for: the list contract's bounds, a cursor only as this list issues one. */
export function requirePage(page: SearchIndexPageRequest): {
  readonly limit: number;
  readonly after: string | null;
} {
  const limit = page.limit ?? DEFAULT_PAGE_LIMIT;
  const isInRange =
    Number.isInteger(limit) &&
    limit >= PAGE_LIMIT_MIN &&
    limit <= PAGE_LIMIT_MAX;
  if (!isInRange) throwAppError("unprocessable");
  const isIssuedCursor = page.cursor === null || UUID_SHAPE.test(page.cursor);
  if (!isIssuedCursor) throwAppError("cursor_invalid");
  return { limit, after: page.cursor };
}

function isNameKept(name: string): boolean {
  const isPresent = name.trim() !== "";
  return (
    isPresent && name.length <= SEARCH_INDEX_NAME_MAX_LENGTH && !holdsNul(name)
  );
}

const UTF8 = new TextEncoder();

/** A column's name as Postgres keeps one: 1 to 63 bytes, no null character; bound as a value or quoted, never spliced bare. */
export function isColumnName(name: string): boolean {
  const bytes = UTF8.encode(name).length;
  const isSized = bytes >= 1 && bytes <= POSTGRES_IDENTIFIER_MAX_BYTES;
  return isSized && !holdsNul(name);
}

function isFieldKept(field: SearchField): boolean {
  return isColumnName(field.name) && isOneOf(SEARCH_TEXT_WEIGHTS, field.weight);
}

function isFilterKept(filter: SearchFilterField): boolean {
  return isColumnName(filter.name) && isOneOf(SEARCH_FILTER_TYPES, filter.type);
}

function areFiltersKept(
  filters: readonly SearchFilterField[],
  settings: SearchSettingsDocument,
): boolean {
  const isCounted = filters.length <= settings.maxFilterFieldsPerIndex;
  const names = new Set(filters.map((filter) => filter.name));
  return (
    isCounted && names.size === filters.length && filters.every(isFilterKept)
  );
}

function isSourceKept(source: SearchSource): boolean {
  return [source.schema, source.table, source.keyColumn].every(isColumnName);
}

function isVectorColumnKept(spec: SearchIndexSpec): boolean {
  const column = spec.vector?.column ?? null;
  return column === null || isColumnName(column);
}

function areFieldsKept(
  fields: readonly SearchField[],
  settings: SearchSettingsDocument,
): boolean {
  const isCounted =
    fields.length >= 1 && fields.length <= settings.maxFieldsPerIndex;
  const names = new Set(fields.map((field) => field.name));
  return isCounted && names.size === fields.length && fields.every(isFieldKept);
}

function requireDimensions(dimensions: number): void {
  const isWhole = Number.isInteger(dimensions);
  const isInRange =
    dimensions >= SEARCH_VECTOR_DIMENSIONS.minimum &&
    dimensions <= SEARCH_VECTOR_DIMENSIONS.maximum;
  if (!isWhole || !isInRange) throwAppError("search_vector_dimensions_invalid");
}

function requireShape(
  spec: SearchIndexSpec,
  settings: SearchSettingsDocument,
): void {
  const isMetricKnown =
    spec.vector === null || isOneOf(SEARCH_VECTOR_METRICS, spec.vector.metric);
  const isShapeKept =
    isNameKept(spec.name) &&
    areFieldsKept(spec.fields, settings) &&
    areFiltersKept(spec.filters, settings) &&
    isSourceKept(spec.source) &&
    isVectorColumnKept(spec) &&
    isEmbeddingKept(spec, isColumnName) &&
    isOneOf(SEARCH_LANGUAGES, spec.language) &&
    isMetricKnown;
  if (!isShapeKept) throwAppError("search_index_invalid");
}

/** A definition this database can hold: a kept name and fields, a language it has, vectors only with vector search on, a size pgvector indexes. */
export function requireSpec(
  spec: SearchIndexSpec,
  probe: SearchProbe,
  settings: SearchSettingsDocument,
): void {
  requireShape(spec, settings);
  if (!probe.languages.includes(spec.language)) {
    throwAppError("search_language_unavailable");
  }
  if (spec.vector === null) return;
  requireDimensions(spec.vector.dimensions);
  if (!probe.capabilities.includes(SEARCH_CAPABILITY.vector)) {
    throwAppError("search_capability_unavailable");
  }
}

/** Documents and queries reach only an index whose documents are there. */
export function requireReady(index: SearchIndexRecord): SearchIndexRecord {
  if (index.status === SEARCH_INDEX_STATUS.rebuilding) {
    throwAppError("search_index_rebuilding");
  }
  return index;
}

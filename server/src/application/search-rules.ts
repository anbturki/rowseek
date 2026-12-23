import {
  SEARCH_DOCUMENT_KEY_MAX_BYTES,
  SEARCH_MODE,
  SEARCH_VECTOR_DIMENSIONS,
  SEARCH_VECTOR_ELEMENT_MAXIMUM,
  type SearchSettingsDocument,
} from "../constants";
import { type ErrorCode, throwAppError } from "../errors";
import { requireDocumentFilters, requireFilters } from "./search-filter-rules";
import type {
  SearchDocument,
  SearchIndexRecord,
  SearchQuery,
  SearchVectorSpec,
} from "./search-index";
import { holdsNul } from "./search-index-rules";

const UTF8 = new TextEncoder();

function bytesOf(text: string): number {
  return UTF8.encode(text).length;
}

// pgvector keeps an index above the full-precision size as halfvec, which refuses past 65504.
function elementMaximumOf(spec: SearchVectorSpec): number {
  const isHalf =
    spec.dimensions > SEARCH_VECTOR_DIMENSIONS.fullPrecisionMaximum;
  return isHalf
    ? SEARCH_VECTOR_ELEMENT_MAXIMUM.half
    : SEARCH_VECTOR_ELEMENT_MAXIMUM.full;
}

function isElementKept(value: number, maximum: number): boolean {
  return Number.isFinite(value) && Math.abs(value) <= maximum;
}

function requireVectorOf(
  index: SearchIndexRecord,
  vector: readonly number[],
  valueCode: ErrorCode,
): void {
  const spec = index.vector;
  if (spec === null || vector.length !== spec.dimensions) {
    throwAppError("search_vector_dimensions_invalid");
  }
  const maximum = elementMaximumOf(spec);
  const isEveryKept = vector.every((value) => isElementKept(value, maximum));
  if (!isEveryKept) throwAppError(valueCode);
}

/** Whether a document may take `key`: not empty, no NUL, at most `SEARCH_DOCUMENT_KEY_MAX_BYTES` UTF-8 bytes. */
export function isDocumentKeyKept(key: string): boolean {
  return (
    key !== "" &&
    bytesOf(key) <= SEARCH_DOCUMENT_KEY_MAX_BYTES &&
    !holdsNul(key)
  );
}

function requireKey(key: string): void {
  if (!isDocumentKeyKept(key)) throwAppError("search_document_invalid");
}

function requireUniqueKeys(keys: readonly string[]): void {
  for (const key of keys) requireKey(key);
  if (new Set(keys).size !== keys.length) {
    throwAppError("search_document_invalid");
  }
}

function requireCount(count: number, settings: SearchSettingsDocument): void {
  if (count > settings.maxDocumentsPerWrite) {
    throwAppError("search_batch_too_large");
  }
}

function fieldBytesOf(
  text: string | null,
  settings: SearchSettingsDocument,
): number {
  if (text === null) return 0;
  const bytes = bytesOf(text);
  const isKept = bytes <= settings.maxFieldTextBytes && !holdsNul(text);
  if (!isKept) throwAppError("search_document_invalid");
  return bytes;
}

function documentBytesOf(
  document: SearchDocument,
  settings: SearchSettingsDocument,
): number {
  let bytes = 0;
  for (const text of Object.values(document.fields)) {
    bytes += fieldBytesOf(text, settings);
  }
  for (const value of Object.values(document.filters ?? {})) {
    if (typeof value === "string") bytes += fieldBytesOf(value, settings);
  }
  return bytes;
}

/** At most `maxDocumentsPerWrite` documents and `maxBatchTextBytes` of text, each with its own key, kept text and, where it carries one, a vector of the index's size and range. */
export function requireDocuments(
  index: SearchIndexRecord,
  documents: readonly SearchDocument[],
  settings: SearchSettingsDocument,
): void {
  requireCount(documents.length, settings);
  requireUniqueKeys(documents.map((document) => document.key));
  let bytes = 0;
  for (const document of documents) {
    bytes += documentBytesOf(document, settings);
    requireDocumentFilters(index, document);
    if (document.vector !== null) {
      requireVectorOf(index, document.vector, "search_document_invalid");
    }
  }
  if (bytes > settings.maxBatchTextBytes) {
    throwAppError("search_batch_too_large");
  }
}

/** Keys to delete: the same batch bound and key rule as a write. */
export function requireKeys(
  keys: readonly string[],
  settings: SearchSettingsDocument,
): void {
  requireCount(keys.length, settings);
  for (const key of keys) requireKey(key);
}

function limitOf(query: SearchQuery, settings: SearchSettingsDocument): number {
  const limit = query.limit ?? settings.defaultResultLimit;
  const isInRange =
    Number.isInteger(limit) && limit >= 1 && limit <= settings.maxResultLimit;
  if (!isInRange) throwAppError("search_query_invalid");
  return limit;
}

function requireText(query: SearchQuery, settings: SearchSettingsDocument) {
  const text = query.text ?? "";
  const isKept =
    text.trim() !== "" &&
    text.length <= settings.maxQueryLength &&
    !holdsNul(text);
  if (!isKept) throwAppError("search_query_invalid");
}

/** A typo-only read is a keyword read's fallback, so it takes keyword queries alone. */
function requireTypoOnly(query: SearchQuery): void {
  const isTypoOnly = query.typoOnly === true;
  if (isTypoOnly && query.mode !== SEARCH_MODE.keyword) {
    throwAppError("search_query_invalid");
  }
}

function requireQueryVector(index: SearchIndexRecord, query: SearchQuery) {
  if (query.vector === null || index.vector === null) {
    throwAppError("search_query_invalid");
  }
  requireVectorOf(index, query.vector, "search_query_invalid");
}

/** Everything a query can be refused for before its text is embedded, which may cost money; the number of rows it may answer. */
export function requireQueryInput(
  index: SearchIndexRecord,
  query: SearchQuery,
  settings: SearchSettingsDocument,
): number {
  const limit = limitOf(query, settings);
  const isEmbedded = query.vector === null && query.text !== null;
  if (query.mode !== SEARCH_MODE.vector || isEmbedded) {
    requireText(query, settings);
  }
  const maxDistance = query.maxDistance ?? null;
  if (maxDistance !== null && !Number.isFinite(maxDistance)) {
    throwAppError("search_query_invalid");
  }
  requireFilters(index, query.filters ?? [], settings);
  requireTypoOnly(query);
  return limit;
}

/** What the query's mode needs, within the settings' bounds; the number of rows it may answer. */
export function requireQuery(
  index: SearchIndexRecord,
  query: SearchQuery,
  settings: SearchSettingsDocument,
): number {
  if (query.mode !== SEARCH_MODE.keyword) requireQueryVector(index, query);
  return requireQueryInput(index, query, settings);
}

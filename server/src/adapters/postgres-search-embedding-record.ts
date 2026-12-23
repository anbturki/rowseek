import type {
  SearchEmbedding,
  SearchIndexSpec,
} from "../application/search-index";
import {
  EMBEDDING_MODELS,
  isOneOf,
  SEARCH_STALE_VECTOR_MODES,
} from "../constants";

function propertyOf(value: unknown, key: string): unknown {
  const isObject = typeof value === "object" && value !== null;
  return isObject && key in value ? Reflect.get(value, key) : undefined;
}

function isTextList(value: unknown): value is string[] {
  return (
    Array.isArray(value) && value.every((each) => typeof each === "string")
  );
}

/** The `embedding` column as its writer left it, `null` for an index whose rows carry their own vectors. */
export function embeddingOfRow(value: unknown): SearchEmbedding | null {
  if (value === null || value === undefined) return null;
  const model = propertyOf(value, "model");
  const columns = propertyOf(value, "columns");
  const staleVectors = propertyOf(value, "staleVectors");
  const isKnownShape =
    isOneOf(EMBEDDING_MODELS, model) &&
    isTextList(columns) &&
    isOneOf(SEARCH_STALE_VECTOR_MODES, staleVectors);
  if (!isKnownShape) {
    throw new TypeError("a search index row holds another embedding shape");
  }
  return { model, columns, staleVectors };
}

/** The spec's embedding as its column's JSON text, `null` without one. */
export function embeddingValueOf(spec: SearchIndexSpec): string | null {
  const embedding = spec.vector?.embedding ?? null;
  if (embedding === null) return null;
  const { model, columns, staleVectors } = embedding;
  return JSON.stringify({ model, columns, staleVectors });
}

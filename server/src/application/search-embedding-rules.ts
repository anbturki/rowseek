import {
  EMBEDDING_MODEL_CATALOGUE,
  EMBEDDING_MODELS,
  isOneOf,
  SEARCH_STALE_VECTOR_MODES,
} from "../constants";
import type { SearchIndexSpec, SearchVectorSpec } from "./search-index";

function isEmbeddingShapeKept(
  vector: SearchVectorSpec,
  isColumnName: (name: string) => boolean,
): boolean {
  const embedding = vector.embedding ?? null;
  if (embedding === null) return true;
  if (!isOneOf(EMBEDDING_MODELS, embedding.model)) return false;
  const sizes: readonly number[] =
    EMBEDDING_MODEL_CATALOGUE[embedding.model].dimensions;
  const names = new Set(embedding.columns);
  const areColumnsKept =
    embedding.columns.length >= 1 &&
    names.size === embedding.columns.length &&
    embedding.columns.every(isColumnName);
  return (
    vector.column === null &&
    sizes.includes(vector.dimensions) &&
    areColumnsKept &&
    isOneOf(SEARCH_STALE_VECTOR_MODES, embedding.staleVectors)
  );
}

/** An index that embeds its rows: a model of the catalogue at one of its sizes, distinct column names, and no vector column besides. */
export function isEmbeddingKept(
  spec: SearchIndexSpec,
  isColumnName: (name: string) => boolean,
): boolean {
  const { vector } = spec;
  const isEmbedded = (vector?.embedding ?? null) !== null;
  if (vector === null || !isEmbedded) return true;
  return isEmbeddingShapeKept(vector, isColumnName);
}

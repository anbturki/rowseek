import type {
  SearchIndexRecord,
  SearchVectorSpec,
} from "../application/search-index";
import {
  SEARCH_DOCUMENTS_TABLE_PREFIX,
  SEARCH_SCHEMA,
  SEARCH_VECTOR_DIMENSIONS,
  SEARCH_VECTOR_METRIC,
  type SearchSettingsDocument,
  type SearchVectorMetric,
} from "../constants";
import type {
  InstalledExtension,
  InstalledExtensions,
} from "./postgres-search-probe";
import { quotedIdentifier } from "./postgres-text";

/** The documents table's own name: the index id's hex, never a name a caller chose. */
export function documentsNameOf(indexId: string): string {
  return `${SEARCH_DOCUMENTS_TABLE_PREFIX}${indexId.replaceAll("-", "")}`;
}

export function documentsTableOf(indexId: string): string {
  return `${quotedIdentifier(SEARCH_SCHEMA)}.${quotedIdentifier(documentsNameOf(indexId))}`;
}

/** The HNSW index's own name, which an `EXPLAIN` names when the planner walks it. */
export function vectorIndexNameOf(indexId: string): string {
  return `${documentsNameOf(indexId)}_embedding`;
}

/** A whole number for a statement's text (a type modifier, an index option), refused otherwise so nothing else reaches the text. */
export function wholeNumberText(value: number): string {
  if (!Number.isSafeInteger(value)) {
    throw new TypeError("expected a whole number for SQL text");
  }
  return String(value);
}

/** pgvector's operator and operator class stem per metric (its README: `<=>` cosine, `<#>` negative inner product, `<->` L2). */
const METRIC_SQL = {
  [SEARCH_VECTOR_METRIC.cosine]: { operator: "<=>", opsSuffix: "cosine_ops" },
  [SEARCH_VECTOR_METRIC.innerProduct]: { operator: "<#>", opsSuffix: "ip_ops" },
  [SEARCH_VECTOR_METRIC.l2]: { operator: "<->", opsSuffix: "l2_ops" },
} as const satisfies Record<
  SearchVectorMetric,
  { readonly operator: string; readonly opsSuffix: string }
>;

/** How an index's vectors are typed for its HNSW index and its queries: `vector` up to 2,000 dimensions, `halfvec` above (pgvector README, HNSW limits). */
export interface VectorSql {
  /** `"public".vector(1536)`: the stored `float4[]` is cast to it. */
  readonly type: string;
  readonly operatorClass: string;
  /** `operator("public".<=>)`. */
  readonly distance: string;
}

export function vectorSqlOf(
  spec: SearchVectorSpec,
  extension: InstalledExtension,
): VectorSql {
  const isFull =
    spec.dimensions <= SEARCH_VECTOR_DIMENSIONS.fullPrecisionMaximum;
  const typeName = isFull ? "vector" : "halfvec";
  const metric = METRIC_SQL[spec.metric];
  return {
    type: `${extension.schema}.${typeName}(${wholeNumberText(spec.dimensions)})`,
    operatorClass: `${extension.schema}.${typeName}_${metric.opsSuffix}`,
    distance: `operator(${extension.schema}.${metric.operator})`,
  };
}

/** Higher ranks first under every metric: cosine similarity, the inner product, and `1 / (1 + d)` for L2. */
export function scoreOfDistance(
  metric: SearchVectorMetric,
  distance: number,
): number {
  switch (metric) {
    case SEARCH_VECTOR_METRIC.cosine:
      return 1 - distance;
    case SEARCH_VECTOR_METRIC.innerProduct:
      return -distance;
    case SEARCH_VECTOR_METRIC.l2:
      return 1 / (1 + distance);
  }
}

/** A vector as pgvector's text input, `[1,2,3]`. */
export function vectorText(vector: readonly number[]): string {
  return `[${vector.join(",")}]`;
}

function vectorIndexStatement(
  record: SearchIndexRecord,
  vector: SearchVectorSpec,
  extension: InstalledExtension,
  settings: SearchSettingsDocument,
): string {
  const { type, operatorClass } = vectorSqlOf(vector, extension);
  const name = quotedIdentifier(vectorIndexNameOf(record.id));
  const m = wholeNumberText(settings.vectorIndexConnectivity);
  const efConstruction = wholeNumberText(settings.vectorIndexBuildEffort);
  return `create index ${name} on ${documentsTableOf(record.id)} using hnsw ((embedding::${type}) ${operatorClass}) with (m = ${m}, ef_construction = ${efConstruction})`;
}

function embeddingColumnOf(vector: SearchVectorSpec | null): string {
  if (vector === null) return "";
  const size = wholeNumberText(vector.dimensions);
  return `, embedding pg_catalog.float4[] check (pg_catalog.cardinality(embedding) operator(pg_catalog.=) ${size})`;
}

/** pg_trgm's operator class for `word_similarity`'s `<%` (pg_trgm docs, Index Support). */
function trigramIndexStatement(
  record: SearchIndexRecord,
  trigram: InstalledExtension,
): string {
  const name = quotedIdentifier(`${documentsNameOf(record.id)}_content`);
  return `create index ${name} on ${documentsTableOf(record.id)} using gin (content ${trigram.schema}.gin_trgm_ops)`;
}

/**
 * A table only of built-in types, so its rows dump and load with no
 * extension: the weighted `tsvector`, the fields' text for highlights and
 * typo matches, the filter values, and the vector where the index keeps
 * one. The keyword index always; the typo and vector indexes where their
 * extensions are on.
 */
export function documentsStatements(
  record: SearchIndexRecord,
  extensions: InstalledExtensions,
  settings: SearchSettingsDocument,
): readonly string[] {
  const table = documentsTableOf(record.id);
  const { vector } = record;
  const statements = [
    `create table ${table} (key pg_catalog.text primary key, body pg_catalog.tsvector not null, content pg_catalog.text not null default '', filters pg_catalog.jsonb not null default '{}'${embeddingColumnOf(vector)}, updated_at pg_catalog.timestamptz not null default pg_catalog.now())`,
    `create index ${quotedIdentifier(`${documentsNameOf(record.id)}_body`)} on ${table} using gin (body)`,
  ];
  if (extensions.trigram !== null) {
    statements.push(trigramIndexStatement(record, extensions.trigram));
  }
  if (vector !== null && extensions.vector !== null) {
    const extension = extensions.vector;
    statements.push(vectorIndexStatement(record, vector, extension, settings));
  }
  return statements;
}

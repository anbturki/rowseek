import {
  type EmbeddingModel,
  SEARCH_FILTER_OPERATOR,
  SEARCH_LANGUAGE,
  SEARCH_STALE_VECTOR_MODE,
  SEARCH_VECTOR_METRIC,
  type SearchFilterOperator,
  type SearchLanguage,
  type SearchStaleVectorMode,
  type SearchVectorMetric,
} from "../../client/src/closed-sets";

export * from "../../client/src/closed-sets";

/** The schema this server owns: its index catalogue, its queue of changed rows and each index's documents. */
export const SEARCH_SCHEMA = "_search";

export const SEARCH_SCHEMA_TABLES = {
  migrations: "migrations",
  indexes: "indexes",
  changes: "changes",
} as const;

/** Each index has a function `sync_<index id hex>` in the search schema, fired by a trigger `_search_sync_<index id hex>` on its source table. */
export const SEARCH_SYNC_NAME_PREFIX = {
  function: "sync_",
  trigger: "_search_sync_",
} as const;

/** The oldest version each optional extension is used at. Without them a database still searches by keyword. */
export const SEARCH_EXTENSION = {
  vector: { name: "vector", minimumVersion: [0, 8, 0] },
  trigram: { name: "pg_trgm", minimumVersion: [1, 6, 0] },
} as const;

/** NAMEDATALEN minus one (PostgreSQL docs, 4.1.1). */
export const POSTGRES_IDENTIFIER_MAX_BYTES = 63;

export const DEFAULT_PAGE_LIMIT = 20;
export const PAGE_LIMIT_MIN = 1;
export const PAGE_LIMIT_MAX = 100;
export const MAX_CURSOR_LENGTH = 1024;

export function isOneOf<T extends string>(
  members: readonly T[],
  value: unknown,
): value is T {
  return members.some((member) => member === value);
}

/** The operators that take a list of values. */
export const SEARCH_LIST_FILTER_OPERATORS = [
  SEARCH_FILTER_OPERATOR.in,
  SEARCH_FILTER_OPERATOR.nin,
] as const satisfies readonly SearchFilterOperator[];

/** The operators that order values, which a `boolean` field does not take. */
export const SEARCH_ORDER_FILTER_OPERATORS = [
  SEARCH_FILTER_OPERATOR.lt,
  SEARCH_FILTER_OPERATOR.lte,
  SEARCH_FILTER_OPERATOR.gt,
  SEARCH_FILTER_OPERATOR.gte,
] as const satisfies readonly SearchFilterOperator[];

/** pgvector's own column types an index reads vectors from: full and half precision (README, "Half-Precision Vectors"). */
export const SEARCH_VECTOR_TYPE_NAMES = ["vector", "halfvec"] as const;

/**
 * pgvector's HNSW ceilings (README "HNSW", `src/hnsw.h` `HNSW_MAX_DIM`):
 * `vector` up to 2,000 dimensions, `halfvec` up to 4,000; an index above
 * the first keeps its vectors at half precision, above the second it is
 * refused.
 */
export const SEARCH_VECTOR_DIMENSIONS = {
  minimum: 1,
  fullPrecisionMaximum: 2_000,
  maximum: 4_000,
} as const;

export const SEARCH_DOCUMENTS_TABLE_PREFIX = "documents_";

/** The longest key a document takes, in UTF-8 bytes: the text of a row's primary key, counted in bytes so a page's cursor, which carries the key, stays within `MAX_CURSOR_LENGTH` whatever its script. */
export const SEARCH_DOCUMENT_KEY_MAX_BYTES = 512;

/** The head of an engine position before its key: the mode (1 byte), the order value and the depth (an IEEE 754 double each). */
export const SEARCH_ENGINE_POSITION_HEAD_BYTES = 17;

/** The longest position the search runtime seals: its kind (1 byte), then an engine position with the longest key, or an offset. Every cursor is sealed padded to it, so no cursor's length tells of any row's key. */
export const SEARCH_RUNTIME_POSITION_MAX_BYTES =
  1 + SEARCH_ENGINE_POSITION_HEAD_BYTES + SEARCH_DOCUMENT_KEY_MAX_BYTES;

/** Why a read of an index's source rows failed, by its SQLSTATE: `row_data`, an error one row's data or a function its policy runs on it raises (PostgreSQL 18 Appendix A classes 21, 22, 2F, 38, 39, P0); `statement_limit`, the read stopped by its time or size limit (57014, 54001), which one slow row can cause; `whole_read`, anything else (the connection, the database, the table, a privilege, resources, the server going down) or none. */
export const SEARCH_SOURCE_READ_FAILURES = [
  "row_data",
  "statement_limit",
  "whole_read",
] as const;

export type SearchSourceReadFailure =
  (typeof SEARCH_SOURCE_READ_FAILURES)[number];

export const SEARCH_SOURCE_READ_FAILURE = {
  rowData: "row_data",
  statementLimit: "statement_limit",
  wholeRead: "whole_read",
} as const satisfies Record<string, SearchSourceReadFailure>;

/** What the search runtime's sealed cursor goes on with: the engine's ranking, its typo-only read, or a hybrid list the runtime fused over the rows its caller reads. The order is the byte each is sealed as, so a value is only ever appended. */
export const SEARCH_RUNTIME_POSITION_KINDS = [
  "engine",
  "typo",
  "fused",
] as const;

export type SearchRuntimePositionKind =
  (typeof SEARCH_RUNTIME_POSITION_KINDS)[number];

export const SEARCH_RUNTIME_POSITION_KIND = {
  engine: "engine",
  typo: "typo",
  fused: "fused",
} as const satisfies {
  readonly [Kind in SearchRuntimePositionKind]: Kind;
};

/** The longest index name, in characters: a label shown in lists, never an identifier in SQL. */
export const SEARCH_INDEX_NAME_MAX_LENGTH = 128;

/**
 * The largest magnitude one vector element may hold: a `float4`'s finite
 * maximum, and a half-precision float's (65504) for an index above
 * `fullPrecisionMaximum` dimensions, whose vectors pgvector keeps as
 * `halfvec` and refuses past that range (`src/halfutils.h` `Float4ToHalf`).
 */
export const SEARCH_VECTOR_ELEMENT_MAXIMUM = {
  full: 3.4028234663852886e38,
  half: 65_504,
} as const;

/** `hnsw.ef_search`'s own ceiling (pgvector `src/hnsw.h` `HNSW_MAX_EF_SEARCH`): a query wanting more rows than the setting widens the search to them, up to this. */
export const SEARCH_HNSW_EF_SEARCH_MAXIMUM = 1_000;

/** The places an index's text may be sent to be embedded: OpenAI's own API, and a model server you run yourself. */
export const EMBEDDING_ENDPOINTS = ["openai", "self-hosted"] as const;

export type EmbeddingEndpoint = (typeof EMBEDDING_ENDPOINTS)[number];

export const EMBEDDING_ENDPOINT = {
  openai: "openai",
  selfHosted: "self-hosted",
} as const satisfies { readonly [Key: string]: EmbeddingEndpoint };

/** One endpoint: its base URL when it has a well-known one, and whether a call needs a key. */
export interface EmbeddingEndpointEntry {
  readonly defaultBaseUrl: string | null;
  readonly needsKey: boolean;
}

/** OpenAI's base URL (its SDKs' default, github.com/openai/openai-node); the self-hosted server (Ollama) has none until one is configured, and ignores the key (docs.ollama.com/api/openai-compatibility). */
export const EMBEDDING_ENDPOINT_CATALOGUE = {
  openai: {
    defaultBaseUrl: "https://api.openai.com/v1",
    needsKey: true,
  },
  "self-hosted": {
    defaultBaseUrl: null,
    needsKey: false,
  },
} as const satisfies Record<EmbeddingEndpoint, EmbeddingEndpointEntry>;

/** One model: where it runs, the name its endpoint knows it by, its own vector size and the sizes an index may ask for. */
export interface EmbeddingModelEntry {
  readonly endpoint: EmbeddingEndpoint;
  readonly model: string;
  readonly nativeDimensions: number;
  readonly dimensions: readonly number[];
}

/**
 * Each model's sizes. OpenAI: 1536 for `text-embedding-3-small` and 3072
 * for `-large` by default, shortened through `dimensions`
 * (developers.openai.com/api/docs/guides/embeddings); the shorter presets
 * are (1024 is the guide's own example). Ollama: `all-minilm`
 * answers 384 (read from a local Ollama 0.40), `nomic-embed-text` 768
 * (huggingface.co/nomic-ai/nomic-embed-text-v1.5); each keeps its own size.
 * 3072 sits above pgvector's 2,000 and is kept at half precision.
 */
export const EMBEDDING_MODEL_CATALOGUE = {
  "openai/text-embedding-3-small": {
    endpoint: EMBEDDING_ENDPOINT.openai,
    model: "text-embedding-3-small",
    nativeDimensions: 1536,
    dimensions: [512, 1024, 1536],
  },
  "openai/text-embedding-3-large": {
    endpoint: EMBEDDING_ENDPOINT.openai,
    model: "text-embedding-3-large",
    nativeDimensions: 3072,
    dimensions: [256, 1024, 1536, 3072],
  },
  "self-hosted/nomic-embed-text": {
    endpoint: EMBEDDING_ENDPOINT.selfHosted,
    model: "nomic-embed-text",
    nativeDimensions: 768,
    dimensions: [768],
  },
  "self-hosted/all-minilm": {
    endpoint: EMBEDDING_ENDPOINT.selfHosted,
    model: "all-minilm",
    nativeDimensions: 384,
    dimensions: [384],
  },
} as const satisfies Record<EmbeddingModel, EmbeddingModelEntry>;

/**
 * How a keyword score allows for the length of the text it matched: `none`
 * leaves it unscaled, `bounded` scales it between 0 and 1 and keeps the
 * order, `length` also ranks a match in shorter text higher. Each engine
 * maps a mode to its own ranking (the `postgres` kind: PostgreSQL 18 docs,
 * 12.3.3, `ts_rank_cd` normalization).
 */
export const SEARCH_KEYWORD_SCORE_SCALINGS = [
  "none",
  "bounded",
  "length",
] as const;

export type SearchKeywordScoreScaling =
  (typeof SEARCH_KEYWORD_SCORE_SCALINGS)[number];

export const SEARCH_KEYWORD_SCORE_SCALING = {
  none: "none",
  bounded: "bounded",
  length: "length",
} as const satisfies {
  readonly [Mode in SearchKeywordScoreScaling]: Mode;
};

/** Every search setting, each with a default and bounds. */
export interface SearchSettingsDocument {
  /** Rows a query answers when it names no `limit`. */
  readonly defaultResultLimit: number;
  /** The most rows one query may ask for. */
  readonly maxResultLimit: number;
  /** The longest query text, in characters. */
  readonly maxQueryLength: number;
  /** How long one search statement may run. */
  readonly statementTimeoutMs: number;
  /** Documents one write may carry. */
  readonly maxDocumentsPerWrite: number;
  /** Indexes one database may hold. */
  readonly maxIndexes: number;
  /** Documents an index's count reads at most: past it the count says "at least" this many. */
  readonly maxCountedDocuments: number;
  /** Text fields one index may weigh. */
  readonly maxFieldsPerIndex: number;
  /** The most UTF-8 bytes one field of one document may carry. */
  readonly maxFieldTextBytes: number;
  /** The most UTF-8 bytes of text one write may carry in all. */
  readonly maxBatchTextBytes: number;
  /** pgvector's `hnsw.ef_search` for a query: more finds more neighbours, slower. */
  readonly vectorSearchEffort: number;
  /** pgvector's `m` for a new index: links per graph node. */
  readonly vectorIndexConnectivity: number;
  /** pgvector's `ef_construction` for a new index. */
  readonly vectorIndexBuildEffort: number;
  /** Rows each ranking hands to a hybrid fusion. */
  readonly hybridCandidates: number;
  /** The `k` of reciprocal rank fusion, `1 / (k + rank)`. */
  readonly hybridRankConstant: number;
  /** How a keyword score allows for the length of the text it matched. */
  readonly keywordScoreScaling: SearchKeywordScoreScaling;
  /** A new index's language when its definition names none. */
  readonly defaultLanguage: SearchLanguage;
  /** A new index's metric when its definition names none. */
  readonly defaultVectorMetric: SearchVectorMetric;
  /** pgvector's `hnsw.max_scan_tuples`: how far a filtered or paged vector read scans on before it stops short. */
  readonly vectorMaxScan: number;
  /** Filters one query may carry. */
  readonly maxFiltersPerQuery: number;
  /** Values one `in` or `nin` filter may list. */
  readonly maxFilterValues: number;
  /** Filter fields one index may declare. */
  readonly maxFilterFieldsPerIndex: number;
  /** Fewer keyword matches than this, on a first page, try matching words spelt a little wrong; 0 never does. */
  readonly typoFallbackMinHits: number;
  /** How alike, in percent, a word must be to a query word to match it when spelt wrong (`pg_trgm.word_similarity_threshold`). */
  readonly typoSimilarityPercent: number;
  /** Passages one highlight answers (`ts_headline` `MaxFragments`). */
  readonly highlightMaxFragments: number;
  /** The longest passage one highlight answers, in words (`ts_headline` `MaxWords`). */
  readonly highlightMaxWords: number;
  /** Rows one backfill batch reads from the index's table. */
  readonly backfillBatchSize: number;
  /** Batches one backfill call runs before it answers how far it came. */
  readonly backfillBatchesPerCall: number;
  /** Changed rows one sync batch reads and embeds in one provider call. */
  readonly syncBatchSize: number;
  /** Batches one sync call runs before it answers. */
  readonly syncBatchesPerCall: number;
  /** Tries a changed row that cannot be read gets before it stays failed until it changes again; an embedding service that is down charges none. */
  readonly syncMaxAttempts: number;
  /** The wait before a failed row's first retry, each later one doubling it, and between two tries while an embedding service is down. */
  readonly syncRetryBaseSeconds: number;
  /** The longest wait between two tries of a row. */
  readonly syncRetryMaxSeconds: number;
  /** How long a sync call holds the rows it took before another may take them again. */
  readonly syncLeaseSeconds: number;
  /** How long one sync call may take before it stops and leaves the rest for its lease to free; never more than half of `syncLeaseSeconds`, so no other call takes its rows while it works. */
  readonly syncCallDeadlineMs: number;
  /** How many times one sync call may halve a failing batch to find the row that fails alone; past it, the rest is left for its lease to free. */
  readonly syncSplitStepsPerCall: number;
  /** Sync batches a query runs first when its index has changed rows waiting, so a row written just before is found; 0 never does. */
  readonly queryCatchUpBatches: number;
  /** How long a query's catch-up may run before the query goes on without the rest. */
  readonly queryCatchUpDeadlineMs: number;
  /** How many times a query's catch-up may halve a failing batch to find the row that fails alone, within its deadline; it never halves one its time limit stopped. */
  readonly queryCatchUpSplitSteps: number;
  /** How long one call to the embedding provider may take. */
  readonly embedTimeoutMs: number;
  /** The most UTF-8 bytes of one row's text sent to be embedded; the rest is left out. */
  readonly embedMaxInputBytes: number;
  /** A new embedding index's stale vector mode when its definition names none. */
  readonly defaultStaleVectors: SearchStaleVectorMode;
}

/** The search settings that are whole numbers. */
export type SearchNumberSetting = {
  [Field in keyof SearchSettingsDocument]: SearchSettingsDocument[Field] extends number
    ? Field
    : never;
}[keyof SearchSettingsDocument];

/**
 * What each number may take. pgvector's own GUC bounds for `ef_search`
 * (1 to 1,000), `m` (2 to 100) and `ef_construction` (4 to 1,000), its
 * `src/hnsw.h` at v0.8.7; the rest are chosen, each bounding the work
 * one call can cause.
 */
export const SEARCH_SETTINGS_BOUNDS = {
  defaultResultLimit: { minimum: 1, maximum: 1_000 },
  maxResultLimit: { minimum: 1, maximum: 1_000 },
  maxQueryLength: { minimum: 1, maximum: 10_000 },
  statementTimeoutMs: { minimum: 100, maximum: 60_000 },
  maxDocumentsPerWrite: { minimum: 1, maximum: 5_000 },
  maxIndexes: { minimum: 1, maximum: 1_000 },
  maxCountedDocuments: { minimum: 1, maximum: 100_000_000 },
  maxFieldsPerIndex: { minimum: 1, maximum: 64 },
  maxFieldTextBytes: { minimum: 1, maximum: 1_048_576 },
  maxBatchTextBytes: { minimum: 1, maximum: 67_108_864 },
  vectorSearchEffort: { minimum: 1, maximum: 1_000 },
  vectorIndexConnectivity: { minimum: 2, maximum: 100 },
  vectorIndexBuildEffort: { minimum: 4, maximum: 1_000 },
  hybridCandidates: { minimum: 1, maximum: 1_000 },
  hybridRankConstant: { minimum: 1, maximum: 1_000 },
  vectorMaxScan: { minimum: 1, maximum: 1_000_000 },
  maxFiltersPerQuery: { minimum: 0, maximum: 64 },
  maxFilterValues: { minimum: 1, maximum: 1_000 },
  maxFilterFieldsPerIndex: { minimum: 0, maximum: 64 },
  typoFallbackMinHits: { minimum: 0, maximum: 1_000 },
  typoSimilarityPercent: { minimum: 1, maximum: 100 },
  highlightMaxFragments: { minimum: 1, maximum: 10 },
  highlightMaxWords: { minimum: 2, maximum: 200 },
  backfillBatchSize: { minimum: 1, maximum: 5_000 },
  backfillBatchesPerCall: { minimum: 1, maximum: 100 },
  syncBatchSize: { minimum: 1, maximum: 2_048 },
  syncBatchesPerCall: { minimum: 1, maximum: 100 },
  syncMaxAttempts: { minimum: 1, maximum: 100 },
  syncRetryBaseSeconds: { minimum: 1, maximum: 86_400 },
  syncRetryMaxSeconds: { minimum: 1, maximum: 86_400 },
  syncLeaseSeconds: { minimum: 10, maximum: 3_600 },
  syncCallDeadlineMs: { minimum: 1_000, maximum: 1_800_000 },
  syncSplitStepsPerCall: { minimum: 0, maximum: 1_000 },
  queryCatchUpBatches: { minimum: 0, maximum: 10 },
  queryCatchUpDeadlineMs: { minimum: 100, maximum: 30_000 },
  queryCatchUpSplitSteps: { minimum: 0, maximum: 32 },
  embedTimeoutMs: { minimum: 1_000, maximum: 120_000 },
  embedMaxInputBytes: { minimum: 1, maximum: 1_048_576 },
} as const satisfies {
  readonly [Field in SearchNumberSetting]: {
    readonly minimum: number;
    readonly maximum: number;
  };
};

/**
 * Each setting when the configuration does not set it: `limit` 20 and at most 100; pgvector's defaults (`ef_search` 40, `m` 16,
 * `ef_construction` 64, README); 40 candidates and `k` 60 as the usual hybrid
 * guide, OpenSearch and Elasticsearch use (Supabase's guide uses 50); `bounded`
 * so a keyword score sits in [0, 1); `simple` and `cosine`;
 * pgvector's `hnsw.max_scan_tuples` (20,000, README "Iterative Index
 * Scans") and pg_trgm's `word_similarity_threshold` (0.6, pg_trgm docs);
 * `ts_headline`'s fragments and words, filter counts and backfill sizes
 * are chosen. A sync batch's 2,048 rows at most and one provider call
 * per batch are OpenAI's input ceiling (`openai-node`
 * `EmbeddingCreateParams.input`: "2048 dimensions or less"); the 300 s
 * lease is Supabase's automatic embeddings' visibility timeout; 32 KiB of
 * text sits within 8,192 tokens for English (the OpenAI guide's model
 * table); batch size, attempts and retry waits are chosen. One catch-up
 * batch before a query bounds what a query waits for to one provider call.
 * Query length, timeout, write size, index count, embedded documents, field
 * count and text sizes are chosen, and so is the 100,000 documents an index's
 * count reads before it answers "at least"; a document's whole `tsvector` must stay under
 * 1 MB (PostgreSQL 18 docs, 12.11 Limitations).
 */
export const DEFAULT_SEARCH_SETTINGS = {
  defaultResultLimit: 20,
  maxResultLimit: 100,
  maxQueryLength: 512,
  statementTimeoutMs: 5_000,
  maxDocumentsPerWrite: 500,
  maxIndexes: 100,
  maxCountedDocuments: 100_000,
  maxFieldsPerIndex: 16,
  maxFieldTextBytes: 65_536,
  maxBatchTextBytes: 8_388_608,
  vectorSearchEffort: 40,
  vectorIndexConnectivity: 16,
  vectorIndexBuildEffort: 64,
  hybridCandidates: 40,
  hybridRankConstant: 60,
  keywordScoreScaling: SEARCH_KEYWORD_SCORE_SCALING.bounded,
  defaultLanguage: SEARCH_LANGUAGE.simple,
  defaultVectorMetric: SEARCH_VECTOR_METRIC.cosine,
  vectorMaxScan: 20_000,
  maxFiltersPerQuery: 8,
  maxFilterValues: 50,
  maxFilterFieldsPerIndex: 16,
  typoFallbackMinHits: 1,
  typoSimilarityPercent: 60,
  highlightMaxFragments: 2,
  highlightMaxWords: 20,
  backfillBatchSize: 200,
  backfillBatchesPerCall: 10,
  syncBatchSize: 50,
  syncBatchesPerCall: 10,
  syncMaxAttempts: 5,
  syncRetryBaseSeconds: 30,
  syncRetryMaxSeconds: 3_600,
  syncLeaseSeconds: 300,
  syncCallDeadlineMs: 60_000,
  syncSplitStepsPerCall: 16,
  queryCatchUpBatches: 1,
  queryCatchUpDeadlineMs: 1_000,
  queryCatchUpSplitSteps: 4,
  embedTimeoutMs: 30_000,
  embedMaxInputBytes: 32_768,
  defaultStaleVectors: SEARCH_STALE_VECTOR_MODE.clear,
} as const satisfies SearchSettingsDocument;

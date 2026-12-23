/**
 * What one search engine can do on one database. `keyword`: full-text
 * matching and ranking; `typo_tolerant`: matching words spelt a little
 * wrong; `vector`: nearest-neighbour search over embeddings.
 */
export const SEARCH_CAPABILITIES = [
  "keyword",
  "typo_tolerant",
  "vector",
] as const;

export type SearchCapability = (typeof SEARCH_CAPABILITIES)[number];

export const SEARCH_CAPABILITY = {
  keyword: "keyword",
  typoTolerant: "typo_tolerant",
  vector: "vector",
} as const satisfies Record<string, SearchCapability>;

/** Where an index stands: `backfilling` while its documents are being made from its table's rows, `rebuilding` once a restore brought its definition back without its documents, until a rebuild starts its backfill again. */
export const SEARCH_INDEX_STATUSES = [
  "ready",
  "backfilling",
  "rebuilding",
] as const;

export type SearchIndexStatus = (typeof SEARCH_INDEX_STATUSES)[number];

export const SEARCH_INDEX_STATUS = {
  ready: "ready",
  backfilling: "backfilling",
  rebuilding: "rebuilding",
} as const satisfies { readonly [Status in SearchIndexStatus]: Status };

/** How a filter field's values compare: read from its column's type when the index is made. */
export const SEARCH_FILTER_TYPES = ["text", "number", "boolean"] as const;

export type SearchFilterType = (typeof SEARCH_FILTER_TYPES)[number];

export const SEARCH_FILTER_TYPE = {
  text: "text",
  number: "number",
  boolean: "boolean",
} as const satisfies { readonly [Type in SearchFilterType]: Type };

/** The comparisons a query's filter takes: `in` and `nin` take a list. */
export const SEARCH_FILTER_OPERATORS = [
  "eq",
  "ne",
  "in",
  "nin",
  "lt",
  "lte",
  "gt",
  "gte",
] as const;

export type SearchFilterOperator = (typeof SEARCH_FILTER_OPERATORS)[number];

export const SEARCH_FILTER_OPERATOR = {
  eq: "eq",
  ne: "ne",
  in: "in",
  nin: "nin",
  lt: "lt",
  lte: "lte",
  gt: "gt",
  gte: "gte",
} as const satisfies { readonly [Operator in SearchFilterOperator]: Operator };

/** What a column of a source table may serve as in an index: the row's key, a weighted text field, the row's vector, a filter field. */
export const SEARCH_COLUMN_USES = ["key", "text", "vector", "filter"] as const;

export type SearchColumnUse = (typeof SEARCH_COLUMN_USES)[number];

export const SEARCH_COLUMN_USE = {
  key: "key",
  text: "text",
  vector: "vector",
  filter: "filter",
} as const satisfies { readonly [Use in SearchColumnUse]: Use };

/** How one query ranks rows. */
export const SEARCH_MODES = ["keyword", "vector", "hybrid"] as const;

export type SearchMode = (typeof SEARCH_MODES)[number];

export const SEARCH_MODE = {
  keyword: "keyword",
  vector: "vector",
  hybrid: "hybrid",
} as const satisfies { readonly [Mode in SearchMode]: Mode };

/** The distance an index's vectors are compared by, fixed when the index is made. */
export const SEARCH_VECTOR_METRICS = ["cosine", "inner_product", "l2"] as const;

export type SearchVectorMetric = (typeof SEARCH_VECTOR_METRICS)[number];

export const SEARCH_VECTOR_METRIC = {
  cosine: "cosine",
  innerProduct: "inner_product",
  l2: "l2",
} as const satisfies Record<string, SearchVectorMetric>;

// PostgreSQL 18 docs, 12.3.3 Ranking Search Results.
/** The weight of one text field, `A` the heaviest. */
export const SEARCH_TEXT_WEIGHTS = ["A", "B", "C", "D"] as const;

export type SearchTextWeight = (typeof SEARCH_TEXT_WEIGHTS)[number];

// `select cfgname from pg_ts_config` on PostgreSQL 18.6 (30 rows).
/**
 * The text search configurations the database ships: an index's language
 * is one of them, and the probe says which the database holds. `simple`
 * folds case and does not stem.
 */
export const SEARCH_LANGUAGES = [
  "arabic",
  "armenian",
  "basque",
  "catalan",
  "danish",
  "dutch",
  "english",
  "estonian",
  "finnish",
  "french",
  "german",
  "greek",
  "hindi",
  "hungarian",
  "indonesian",
  "irish",
  "italian",
  "lithuanian",
  "nepali",
  "norwegian",
  "portuguese",
  "romanian",
  "russian",
  "serbian",
  "simple",
  "spanish",
  "swedish",
  "tamil",
  "turkish",
  "yiddish",
] as const;

export type SearchLanguage = (typeof SEARCH_LANGUAGES)[number];

export const SEARCH_LANGUAGE = {
  simple: "simple",
  english: "english",
  arabic: "arabic",
} as const satisfies Record<string, SearchLanguage>;

/** Why a row could not be made searchable, in our words, never the provider's own text. A call's failure holds its whole batch for a backoff: `unauthorized`, `rate_limited`, `unavailable`, `malformed`, and `model_unavailable`, the provider serving no such model (OpenAI and Ollama answer 404). One row's: `rejected`, the provider refusing its input (final once another input of the same batch went to the provider and was embedded), `key_invalid`, a key no document takes (empty, or past `SEARCH_DOCUMENT_KEY_MAX_BYTES`; final), and `row_unreadable`, a row the source table's owner could not read for an error or time limit on its data (tried again, charged only once another read of the same batch returned a row). `source_unavailable` marks rows whose source read failed whole (the database, the table, a time limit no smaller batch got past): they wait for their lease, no try charged. */
export const EMBEDDING_FAILURES = [
  "unauthorized",
  "rate_limited",
  "rejected",
  "unavailable",
  "malformed",
  "key_invalid",
  "row_unreadable",
  "model_unavailable",
  "source_unavailable",
] as const;

export type EmbeddingFailure = (typeof EMBEDDING_FAILURES)[number];

export const EMBEDDING_FAILURE = {
  unauthorized: "unauthorized",
  rateLimited: "rate_limited",
  rejected: "rejected",
  unavailable: "unavailable",
  malformed: "malformed",
  keyInvalid: "key_invalid",
  rowUnreadable: "row_unreadable",
  modelUnavailable: "model_unavailable",
  sourceUnavailable: "source_unavailable",
} as const satisfies Record<string, EmbeddingFailure>;

/** The models an index may embed with, each `<endpoint>/<model>`. */
export const EMBEDDING_MODELS = [
  "openai/text-embedding-3-small",
  "openai/text-embedding-3-large",
  "self-hosted/nomic-embed-text",
  "self-hosted/all-minilm",
] as const;

export type EmbeddingModel = (typeof EMBEDDING_MODELS)[number];

/** What a changed row's old vector does until its new one is written: `keep` serves it meanwhile, `clear` leaves the row out of vector results. */
export const SEARCH_STALE_VECTOR_MODES = ["keep", "clear"] as const;

export type SearchStaleVectorMode = (typeof SEARCH_STALE_VECTOR_MODES)[number];

export const SEARCH_STALE_VECTOR_MODE = {
  keep: "keep",
  clear: "clear",
} as const satisfies { readonly [Mode in SearchStaleVectorMode]: Mode };

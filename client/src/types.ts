import type {
  EmbeddingFailure,
  EmbeddingModel,
  SearchColumnUse,
  SearchFilterOperator,
  SearchFilterType,
  SearchIndexStatus,
  SearchLanguage,
  SearchMode,
  SearchStaleVectorMode,
  SearchTextWeight,
  SearchVectorMetric,
} from "./closed-sets.js";

export type SearchFilterValue = string | number | boolean | null;

export interface SearchFilter {
  readonly field: string;
  readonly operator: SearchFilterOperator;
  /** `in` and `nin` take a list, every other operator one value. */
  readonly value: SearchFilterValue | readonly SearchFilterValue[];
}

/** One query. A `vector` or `hybrid` query on an index that makes its own vectors may send `text` alone. */
export interface SearchQuery {
  readonly mode: SearchMode;
  readonly text?: string;
  readonly vector?: readonly number[];
  readonly filters?: readonly SearchFilter[];
  /** Vector hits farther than this are left out. */
  readonly maxDistance?: number;
  /** The last word also matches the words it begins, for search as you type. Default `false`. */
  readonly prefix?: boolean;
  /** Too few keyword matches tries words spelt a little wrong, where the database has pg_trgm. Default `true`. */
  readonly typoTolerance?: boolean;
  /** Each hit carries the passages that matched. Default `false`. */
  readonly highlight?: boolean;
  /** Each hit carries how each ranking placed it; needs the admin key. Default `false`. */
  readonly explain?: boolean;
}

export interface SearchHighlightPart {
  readonly text: string;
  /** `true` where it is a query term. */
  readonly matched: boolean;
}

/** How each ranking placed a hit, `null` where it did not rank it. */
export interface SearchScoreDetails {
  readonly keywordRank: number | null;
  readonly keywordScore: number | null;
  readonly vectorRank: number | null;
  readonly typoSimilarity: number | null;
}

/** One ranked row: a higher `score` ranks first, ties by `key`. */
export interface SearchHit {
  readonly key: string;
  readonly score: number;
  /** The vector distance under the index's metric, `null` without a vector ranking. */
  readonly distance: number | null;
  /** The row as the caller may read it, by column name. */
  readonly row: Readonly<Record<string, unknown>>;
  readonly highlight?: readonly SearchHighlightPart[];
  readonly details?: SearchScoreDetails;
}

/** One page; only `nextCursor: null` ends the list, so a short page with a cursor is not the last. */
export interface Page<Item> {
  readonly data: readonly Item[];
  readonly nextCursor: string | null;
}

export interface SearchTableName {
  readonly schema: string;
  readonly table: string;
}

export interface CreateIndexInput {
  readonly name: string;
  readonly language?: SearchLanguage;
  readonly source: {
    /** Default `public`. */
    readonly schema?: string;
    readonly table: string;
  };
  readonly fields: readonly {
    readonly column: string;
    /** `A` counts most. Default `D`. */
    readonly weight?: SearchTextWeight;
  }[];
  readonly filters?: readonly string[];
  /** A pgvector column the rows already carry; never with `embedding`. */
  readonly vector?: {
    readonly column: string;
    readonly metric?: SearchVectorMetric;
  };
  /** The server makes the vectors from these text columns. */
  readonly embedding?: {
    readonly model: EmbeddingModel;
    readonly dimensions: number;
    readonly columns: readonly string[];
    readonly metric?: SearchVectorMetric;
    readonly staleVectors?: SearchStaleVectorMode;
  };
}

export interface SearchIndexInfo {
  readonly id: string;
  readonly name: string;
  readonly status: SearchIndexStatus;
  readonly language: SearchLanguage;
  readonly source: SearchTableName & { readonly keyColumn: string };
  readonly fields: readonly {
    readonly column: string;
    readonly weight: SearchTextWeight;
  }[];
  readonly filters: readonly {
    readonly name: string;
    readonly type: SearchFilterType;
  }[];
  readonly vector: {
    readonly dimensions: number;
    readonly metric: SearchVectorMetric;
    readonly column: string | null;
    readonly embedding: {
      readonly model: EmbeddingModel;
      readonly columns: readonly string[];
      readonly staleVectors: SearchStaleVectorMode;
    } | null;
  } | null;
  readonly backfilledRows: number;
  readonly documents: { readonly count: number; readonly isAtLeast: boolean };
  readonly createdAt: string;
}

/** One index with how far it trails its table: rows waiting, and rows that failed every try. */
export interface SearchIndexDetail extends SearchIndexInfo {
  readonly sync: {
    readonly pending: number;
    readonly failed: number;
    readonly lastFailure: EmbeddingFailure | null;
  };
}

export interface SearchTable extends SearchTableName {
  /** `null` without a one-column primary key: such a table cannot feed an index. */
  readonly keyColumn: string | null;
  readonly rlsEnabled: boolean;
}

export interface SearchTableDetail extends SearchTable {
  readonly columns: readonly {
    readonly name: string;
    readonly type: string;
    readonly uses: readonly SearchColumnUse[];
    readonly filterType: SearchFilterType | null;
    readonly dimensions: number | null;
  }[];
}

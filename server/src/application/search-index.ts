import type {
  EmbeddingFailure,
  EmbeddingModel,
  SearchCapability,
  SearchFilterOperator,
  SearchFilterType,
  SearchIndexStatus,
  SearchLanguage,
  SearchMode,
  SearchStaleVectorMode,
  SearchTextWeight,
  SearchVectorMetric,
} from "../constants";

/** One text field of a document and how heavily a match in it counts; its name is its column's where the index has a source table. */
export interface SearchField {
  readonly name: string;
  readonly weight: SearchTextWeight;
}

/** A field a query may filter on, and how its values compare. */
export interface SearchFilterField {
  readonly name: string;
  readonly type: SearchFilterType;
}

/** Where an index's vectors are made: the source's text `columns` embedded with `model`. */
export interface SearchEmbedding {
  readonly model: EmbeddingModel;
  readonly columns: readonly string[];
  readonly staleVectors: SearchStaleVectorMode;
}

/** The vectors an index keeps: one size and one metric for its whole life, read from `column` where the rows carry their own, or made by `embedding`; never both. */
export interface SearchVectorSpec {
  readonly dimensions: number;
  readonly metric: SearchVectorMetric;
  readonly column: string | null;
  /** Absent or `null`: the index makes no vectors itself. */
  readonly embedding?: SearchEmbedding | null;
}

/** The table an index's documents are made from, and the column that names each row. */
export interface SearchSource {
  readonly schema: string;
  readonly table: string;
  readonly keyColumn: string;
}

/** What an index is made from: its documents are backfilled from the source table's rows. */
export interface SearchIndexSpec {
  readonly name: string;
  readonly language: SearchLanguage;
  readonly fields: readonly SearchField[];
  readonly filters: readonly SearchFilterField[];
  readonly vector: SearchVectorSpec | null;
  readonly source: SearchSource;
}

/** How far a backfill came: the last source key it wrote (`null` before the first batch) and the rows it wrote. */
export interface SearchBackfill {
  /** Goes up with each rebuild. */
  readonly run: number;
  readonly after: string | null;
  readonly rows: number;
}

export interface SearchIndexRecord extends SearchIndexSpec {
  readonly id: string;
  readonly status: SearchIndexStatus;
  readonly backfill: SearchBackfill;
  readonly createdAt: Date;
}

/** One page of indexes, newest first; only `nextCursor: null` ends the list. */
export interface SearchIndexPage {
  readonly data: readonly SearchIndexRecord[];
  readonly nextCursor: string | null;
}

/** `null` takes the list contract's default page size, and the first page. */
export interface SearchIndexPageRequest {
  readonly limit: number | null;
  readonly cursor: string | null;
}

/** A filter field's value: text, a number or a boolean as its type says, `null` for none. */
export type SearchFilterValue = string | number | boolean | null;

/** One row's searchable form, by the key of the row it was made from. */
export interface SearchDocument {
  readonly key: string;
  /** Text by field name; a field left out or `null` holds no text. */
  readonly fields: Readonly<Record<string, string | null>>;
  /** Values by filter field name; one left out holds none. */
  readonly filters?: Readonly<Record<string, SearchFilterValue>>;
  readonly vector: readonly number[] | null;
}

/** One condition on a filter field: `in` and `nin` take a list, every other operator one value. */
export interface SearchFilter {
  readonly field: string;
  readonly operator: SearchFilterOperator;
  readonly value: SearchFilterValue | readonly SearchFilterValue[];
}

export interface SearchQuery {
  readonly mode: SearchMode;
  readonly text: string | null;
  readonly vector: readonly number[] | null;
  /** `null` takes the settings' `defaultResultLimit`. */
  readonly limit: number | null;
  /** A page's `nextCursor`, `null` for the first page. */
  readonly cursor?: string | null;
  readonly filters?: readonly SearchFilter[];
  /** The last word of the text also matches words it begins (search as you type). */
  readonly prefix?: boolean;
  /** A first page with too few keyword matches tries words spelt a little wrong, where the database can. */
  readonly typoTolerance?: boolean;
  /** Each hit carries the passages that matched. */
  readonly highlight?: boolean;
  /** Vector hits farther than this are left out. */
  readonly maxDistance?: number | null;
  /** Each hit carries how each ranking placed it. */
  readonly explain?: boolean;
  /** A keyword query answers only rows whose words are spelt like its text, paged as any other: the read a first page with too few matches falls back to, for a caller that judges "too few" itself. */
  readonly typoOnly?: boolean;
  /** The page also answers `positions`: where each hit stands, so a reader that keeps only some hits can go on from the last it kept. */
  readonly positions?: boolean;
}

/** One piece of a highlighted passage: `matched` where it is a query term. */
export interface SearchHighlightPart {
  readonly text: string;
  readonly matched: boolean;
}

/** How each ranking placed a hit, `null` where it did not rank it. */
export interface SearchScoreDetails {
  readonly keywordRank: number | null;
  readonly keywordScore: number | null;
  readonly vectorRank: number | null;
  /** How alike the text was to a query spelt a little wrong, where the hit came that way. */
  readonly typoSimilarity: number | null;
}

/** One ranked row: higher `score` ranks first, ties by `key`. */
export interface SearchHit {
  readonly key: string;
  readonly score: number;
  /** The vector distance under the index's metric, `null` without a vector ranking. */
  readonly distance: number | null;
  /** Only when the query asked for it. */
  readonly highlight?: readonly SearchHighlightPart[];
  /** Only when the query asked for it. */
  readonly details?: SearchScoreDetails;
}

/** One page of hits in rank order; only `nextCursor: null` ends them. Cursors and positions are opaque base64url text (RFC 4648 section 5). */
export interface SearchResultPage {
  /** When the engine began to read this page, on its own clock (opaque text for `currentKeys`). */
  readonly readAt: string;
  readonly data: readonly SearchHit[];
  readonly nextCursor: string | null;
  /** Only when the query asked for them: each hit's own cursor, in `data`'s order; a query sent with one goes on after that hit. */
  readonly positions?: readonly string[];
}

/** The hits of one page to check again: their keys, the page's `readAt` and the mode that found them. */
export interface SearchHitsRead {
  readonly keys: readonly string[];
  readonly readAt: string;
  readonly mode: SearchMode;
}

/** What one database can do now (`capabilities`), what its server could once its administrator turns an extension on in it (`available`), and the languages it holds. */
export interface SearchProbe {
  readonly capabilities: readonly SearchCapability[];
  readonly available: readonly SearchCapability[];
  readonly languages: readonly SearchLanguage[];
}

/** One backfill batch: the index's `backfill.run` and the key it read after (`backfill.after`) when it read, the documents made from the rows after it, the keys of those whose vector a sync is still to make, the last key read, and whether the table has no more. */
export interface SearchBackfillBatch {
  readonly run: number;
  readonly from: string | null;
  readonly documents: readonly SearchDocument[];
  readonly withoutVector: readonly string[];
  readonly after: string | null;
  readonly isLast: boolean;
}

/** A source row changed since its document was last made: its key, and when it last changed (opaque text the engine compares). */
export interface SearchChange {
  readonly key: string;
  readonly changedAt: string;
}

/** How a sync call takes changed rows: at most `limit`, held for `leaseSeconds`, none tried `maxAttempts` times already. */
export interface SearchChangeClaim {
  readonly limit: number;
  readonly leaseSeconds: number;
  readonly maxAttempts: number;
}

/** What a sync batch made of the changes it took: the documents of rows still there, and the keys of rows gone. */
export interface SearchChangesApplied {
  readonly changes: readonly SearchChange[];
  readonly documents: readonly SearchDocument[];
  readonly removedKeys: readonly string[];
}

/** The text of changed rows whose vectors could not be made. */
export interface SearchTextsWritten {
  readonly changes: readonly SearchChange[];
  readonly documents: readonly SearchDocument[];
}

/** Changes a sync failed on, with why, and the backoff of their next try: `baseSeconds` doubled per earlier try, at most `maxSeconds`. A failure no retry can fix gives `finalAttempts`: each change's tries are set to it at once, so none is taken again until its row changes. */
export interface SearchChangesFailed {
  readonly changes: readonly SearchChange[];
  readonly failure: EmbeddingFailure;
  readonly baseSeconds: number;
  readonly maxSeconds: number;
  readonly finalAttempts: number | null;
}

/** Changes a sync left with why, their tries untouched: until their lease ends, or for `retryInSeconds` from now. */
export interface SearchChangesMarked {
  readonly changes: readonly SearchChange[];
  readonly failure: EmbeddingFailure;
  readonly retryInSeconds: number | null;
  /** Whether the embedding service failed on them, which puts them behind the others. */
  readonly wasAsked: boolean;
}

/** How far an index's documents trail its source: rows waiting, rows that failed every try, and the last failure. */
export interface SearchSyncState {
  readonly pending: number;
  readonly failed: number;
  readonly lastFailure: EmbeddingFailure | null;
}

/** How many documents an index holds now, counted up to the settings' `maxCountedDocuments`: `isAtLeast` when it holds more. */
export interface SearchDocumentCount {
  readonly count: number;
  readonly isAtLeast: boolean;
}

/**
 * Where search documents are kept and ranked. Refusals are `AppError`s. A hit
 * names a row by key only: reading the row, as the caller, is the server's
 * next step. An index is `backfilling` until its backfill writes the table's
 * last row. A trigger on the source table queues one change per changed row;
 * a sync drains them.
 */
export interface SearchIndex {
  probe(): Promise<SearchProbe>;
  createIndex(spec: SearchIndexSpec): Promise<SearchIndexRecord>;
  getIndex(id: string): Promise<SearchIndexRecord>;
  /** An index by its id or its name. */
  resolveIndex(reference: string): Promise<SearchIndexRecord>;
  listIndexes(page: SearchIndexPageRequest): Promise<SearchIndexPage>;
  dropIndex(id: string): Promise<void>;
  /** Each index's documents as they stand, in one read; an index being rebuilt holds none. An id with no index is left out. */
  countDocuments(
    ids: readonly string[],
  ): Promise<ReadonlyMap<string, SearchDocumentCount>>;
  /** Empties the index's documents and starts its backfill again. */
  rebuildIndex(id: string): Promise<SearchIndexRecord>;
  /** Writes one backfill batch and moves the backfill on, in one transaction; the last batch makes the index `ready`. A batch read from another place than the index's (another call moved it first), or an index no longer `backfilling`, writes nothing and answers the index as it stands; a `rebuilding` one is refused. */
  advanceBackfill(
    id: string,
    batch: SearchBackfillBatch,
  ): Promise<SearchIndexRecord>;
  query(id: string, query: SearchQuery): Promise<SearchResultPage>;
  /** The keys whose rows have not changed since the page was read. A caller's rows are read after the page, so a row made readable in between could otherwise be answered for text it no longer holds. */
  currentKeys(id: string, read: SearchHitsRead): Promise<ReadonlySet<string>>;
  /** Takes the changed rows of an index with a source that are due, oldest first, holding them for the lease: another call takes them only after it. */
  claimChanges(
    id: string,
    claim: SearchChangeClaim,
  ): Promise<readonly SearchChange[]>;
  /** Writes and removes documents and lets go of the changes, in one transaction, only for changes still as they were taken: a row that changed again since (or that a writer holds) is left to its newer change, its document untouched. */
  applyChanges(id: string, applied: SearchChangesApplied): Promise<void>;
  /** Writes the text of changes still as they were taken, their vectors untouched. The changes stay queued, and keyword search finds the rows meanwhile. */
  writeTexts(id: string, written: SearchTextsWritten): Promise<void>;
  /** Counts one more try on each change and holds it until its backoff passes; one that changed again since it was taken starts afresh. */
  failChanges(id: string, failed: SearchChangesFailed): Promise<void>;
  /** Keeps why each change waits on it, its tries untouched; one that changed again since it was taken is left alone. */
  markChanges(id: string, marked: SearchChangesMarked): Promise<void>;
  syncState(id: string, maxAttempts: number): Promise<SearchSyncState>;
  /** Whether a change waits that a sync would take now (due, tries left), read without counting the queue: the query path's check. */
  hasChangesDue(id: string, maxAttempts: number): Promise<boolean>;
}

import type { SearchColumnUse, SearchFilterType } from "../constants";
import type { SearchCaller } from "./search-caller";
import type {
  SearchIndexRecord,
  SearchIndexSpec,
  SearchSource,
} from "./search-index";
import type {
  SearchEmbedderHandle,
  SearchSourceRead,
  SearchSourceRow,
} from "./search-source-documents";
import type { SearchSourceRows } from "./search-source-sync";

/** A row read back by its key, as the column values its reader may see. */
export type SearchRow = Readonly<Record<string, unknown>>;

/** The source tables' rows: read as the table's owner to build an index, and as the caller to answer a query. */
export interface SearchRows extends SearchSourceRows {
  /** The table's columns the caller's role may read, in table order. The read of hits' rows runs once with no keys, so a privilege it lacks is refused before any match is read. */
  readableColumns(
    caller: SearchCaller,
    source: SearchSource,
  ): Promise<readonly string[]>;
  /** The rows of `keys` the caller may read, by key, under its own role and claims, so row level security decides; a key whose row it may not read is absent. */
  readAs(
    caller: SearchCaller,
    source: SearchSource,
    keys: readonly string[],
    columns: readonly string[],
  ): Promise<ReadonlyMap<string, SearchRow>>;
  /** Up to `limit` rows after the key `after` (`null` from the first), in the key column's order, as the table's owner. */
  rowsAfter(
    read: SearchSourceRead,
    page: { readonly after: string | null; readonly limit: number },
  ): Promise<readonly SearchSourceRow[]>;
}

/** How an index reaches its embedding model; `null` for an index that makes no vectors. Refuses `search_embedding_unavailable`. */
export interface SearchEmbedders {
  embedderFor(
    index: SearchIndexSpec | SearchIndexRecord,
  ): Promise<SearchEmbedderHandle | null>;
}

/** Turns an engine's page position into an opaque cursor bound to one query and caller, and back: the position names a row key, so a client never reads it. */
export interface CursorSeal {
  seal(scope: string, position: string): Promise<string>;
  /** `null` for a cursor this seal did not issue for `scope`. */
  open(scope: string, cursor: string): Promise<string | null>;
}

export interface SearchTableName {
  readonly schema: string;
  readonly table: string;
}

/** A table an index may draw from; `keyColumn` is `null` without a one-column primary key, so it cannot feed one. */
export interface SearchSourceTable extends SearchTableName {
  readonly keyColumn: string | null;
  readonly rlsEnabled: boolean;
}

export interface SearchSourceColumn {
  readonly name: string;
  /** Postgres's own name of its type (`format_type`). */
  readonly type: string;
  readonly uses: readonly SearchColumnUse[];
  /** How its values compare as a filter field, `null` where it cannot filter. */
  readonly filterType: SearchFilterType | null;
  /** The size of a pgvector column, `null` for any other. */
  readonly dimensions: number | null;
}

export interface SearchSourceTableDetail extends SearchSourceTable {
  readonly columns: readonly SearchSourceColumn[];
}

/** The tables and columns an index may draw from, read from the catalogue. */
export interface SearchSourceTables {
  list(): Promise<readonly SearchSourceTable[]>;
  find(name: SearchTableName): Promise<SearchSourceTableDetail | null>;
}

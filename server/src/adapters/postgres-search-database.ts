import type { SearchSettingsDocument } from "../constants";

/** A value one statement takes; a list of text binds as one `text[]` parameter. */
export type SearchSqlParam =
  | string
  | number
  | boolean
  | null
  | readonly string[];

/** One open connection, rows as arrays of column values. */
export interface SearchSql {
  query(
    sql: string,
    params?: readonly SearchSqlParam[],
  ): Promise<readonly (readonly unknown[])[]>;
}

/** `work` runs in one transaction on one connection, as the login that owns the search schema. */
export interface PostgresSearchDatabase {
  transaction<T>(work: (sql: SearchSql) => Promise<T>): Promise<T>;
}

export interface PostgresSearchIndexConfig {
  readonly settings: SearchSettingsDocument;
  readonly database: PostgresSearchDatabase;
  /** Roles besides a superuser whose extensions are used; an extension any other role owns is not, since its owner may replace what its operators call. */
  readonly trustedExtensionOwners: readonly string[];
}

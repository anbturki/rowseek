import {
  policyClaimsOf,
  type SearchCaller,
  subjectOf,
} from "../application/search-caller";
import type { SearchSource } from "../application/search-index";
import type { SearchRow, SearchRows } from "../application/search-ports";
import type { SearchSettingsDocument } from "../constants";
import { AppError } from "../errors";
import type {
  PostgresSearchDatabase,
  SearchSql,
} from "./postgres-search-database";
import {
  keyedSourceRowsSql,
  sourceRowOf,
  sourceRowsAfterSql,
} from "./postgres-search-source-rows";
import { ownerOf } from "./postgres-search-sync";
import { sourceReadFailureOf } from "./postgres-source-read-failures";
import { keyTextSql, quotedIdentifier, sqlStateOf } from "./postgres-text";

export interface PostgresSearchRowsConfig {
  readonly database: PostgresSearchDatabase;
  readonly settings: SearchSettingsDocument;
  /** The `search_path` policies and the functions they call run with. */
  readonly policySearchPath: string;
}

/**
 * Who the statements after it run as, each setting local to the transaction,
 * so the connection goes back to the pool clean: the role, the claims a
 * policy reads (the names PostgREST and Supabase use), the search path and
 * the time limit.
 */
const SCOPE_STATEMENT = `select
  pg_catalog.set_config('role', $1, true),
  pg_catalog.set_config('request.jwt.claim.role', $2, true),
  pg_catalog.set_config('request.jwt.claim.sub', $3, true),
  pg_catalog.set_config('request.jwt.claims', $4, true),
  pg_catalog.set_config('search_path', $5, true),
  pg_catalog.set_config('statement_timeout', $6, true)`;

const INSUFFICIENT_PRIVILEGE = "42501";
const UNDEFINED_TABLE = "42P01";
const QUERY_CANCELED = "57014";

function refusalOf(error: unknown): never {
  const state = sqlStateOf(error);
  if (state === INSUFFICIENT_PRIVILEGE) throw new AppError("forbidden");
  if (state === UNDEFINED_TABLE) throw new AppError("search_source_invalid");
  if (state === QUERY_CANCELED) throw new AppError("search_query_timeout");
  throw error;
}

function tableOf(source: SearchSource): string {
  return `${quotedIdentifier(source.schema)}.${quotedIdentifier(source.table)}`;
}

/** The columns the current role may read, in table order. A column privilege says nothing of the schema, whose `USAGE` a read needs too. */
const READABLE_COLUMNS = `select a.attname::pg_catalog.text from pg_catalog.pg_attribute a
  join pg_catalog.pg_class c on c.oid operator(pg_catalog.=) a.attrelid
  join pg_catalog.pg_namespace n on n.oid operator(pg_catalog.=) c.relnamespace
  where n.nspname operator(pg_catalog.=) $1 and c.relname operator(pg_catalog.=) $2
    and a.attnum operator(pg_catalog.>) 0 and not a.attisdropped
    and pg_catalog.has_schema_privilege(n.oid, 'USAGE')
    and pg_catalog.has_column_privilege(a.attrelid, a.attnum, 'SELECT')
  order by a.attnum`;

/** `$1` is left untyped, so Postgres reads it as an array of the key column's own type and its index serves the lookup. */
function rowsSqlOf(source: SearchSource, columns: readonly string[]): string {
  const key = `t.${quotedIdentifier(source.keyColumn)}`;
  const shown = columns.map((column) => `t.${quotedIdentifier(column)}`);
  return `select ${keyTextSql(key)}, pg_catalog.to_jsonb(r) from ${tableOf(source)} t
    cross join lateral (select ${shown.join(", ")}) r
    where ${key} operator(pg_catalog.=) any ($1)`;
}

/** The read of hits' rows run once with no keys: Postgres checks the caller's privileges on every table, column and function it and the policies name, before any match is read. */
async function columnsChecked(
  sql: SearchSql,
  source: SearchSource,
): Promise<readonly string[]> {
  const found = await sql.query(READABLE_COLUMNS, [
    source.schema,
    source.table,
  ]);
  const columns = found.map(([name]) => String(name));
  if (!columns.includes(source.keyColumn)) return columns;
  await sql.query(rowsSqlOf(source, columns), [[]]);
  return columns;
}

function isRow(value: unknown): value is SearchRow {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function createPostgresSearchRows(
  config: PostgresSearchRowsConfig,
): SearchRows {
  const timeout = String(config.settings.statementTimeoutMs);

  /** Never as the server's own login: a caller's role, else the table's owner. */
  function readingAs<T>(
    caller: SearchCaller,
    source: SearchSource,
    work: (sql: SearchSql) => Promise<T>,
  ): Promise<T> {
    return config.database.transaction(async (sql) => {
      const role = caller.role ?? (await ownerOf(sql, source));
      if (role === null) throw new AppError("search_source_invalid");
      await sql.query(SCOPE_STATEMENT, [
        role,
        caller.role ?? "",
        subjectOf(caller) ?? "",
        JSON.stringify(policyClaimsOf(caller)),
        config.policySearchPath,
        timeout,
      ]);
      return work(sql);
    });
  }

  const asOwner: SearchCaller = { role: null, claims: null };

  return {
    readableColumns: (caller, source) =>
      readingAs(caller, source, (sql) => columnsChecked(sql, source)).catch(
        refusalOf,
      ),
    async readAs(caller, source, keys, columns) {
      const rows = new Map<string, SearchRow>();
      if (!keys.length || !columns.length) return rows;
      const found = await readingAs(caller, source, (sql) =>
        sql.query(rowsSqlOf(source, columns), [[...keys]]),
      ).catch(refusalOf);
      for (const [key, row] of found) {
        if (isRow(row)) rows.set(String(key), row);
      }
      return rows;
    },
    async rowsOf(read, keys) {
      if (!keys.length) return [];
      const found = await readingAs(asOwner, read.source, (sql) =>
        sql.query(keyedSourceRowsSql(read), [[...keys]]),
      ).catch((error: unknown) => {
        throw sourceReadFailureOf(error);
      });
      return found.map((row) => sourceRowOf(read, row));
    },
    async rowsAfter(read, { after, limit }) {
      const found = await readingAs(asOwner, read.source, (sql) =>
        sql.query(sourceRowsAfterSql(read), [after === null, after, limit]),
      );
      return found.map((row) => sourceRowOf(read, row));
    },
  };
}

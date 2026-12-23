import { z } from "zod";
import type {
  SearchSourceTable,
  SearchSourceTables,
} from "../application/search-ports";
import { columnOf } from "../application/search-source-columns";
import { SEARCH_EXTENSION, SEARCH_SCHEMA } from "../constants";
import type { PostgresSearchDatabase } from "./postgres-search-database";
import { quotedLiteral } from "./postgres-text";

/** The most tables one list answers; an index on a table past it is still made by naming the table. */
const MAX_LISTED_TABLES = 1_000;

/** The column of a one-column primary key, `null` for none or several. */
const KEY_COLUMN = `(select a.attname::pg_catalog.text from pg_catalog.pg_index i
    join pg_catalog.pg_attribute a on a.attrelid operator(pg_catalog.=) i.indrelid and a.attnum operator(pg_catalog.=) i.indkey[0]
    where i.indrelid operator(pg_catalog.=) c.oid and i.indisprimary and i.indnkeyatts operator(pg_catalog.=) 1)`;

const TABLES = `select n.nspname::pg_catalog.text, c.relname::pg_catalog.text, c.relrowsecurity, ${KEY_COLUMN}
  from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid operator(pg_catalog.=) c.relnamespace
  where c.relkind operator(pg_catalog.=) any (array['r', 'p']::pg_catalog."char"[]) and not c.relispartition
    and n.nspname operator(pg_catalog.<>) all (array[${quotedLiteral(SEARCH_SCHEMA)}, 'information_schema']::pg_catalog.name[])
    and not pg_catalog.starts_with(n.nspname::pg_catalog.text, 'pg_')`;

const TABLES_LISTED = `${TABLES} order by n.nspname, c.relname limit ${MAX_LISTED_TABLES}`;
const TABLE_ONE = `${TABLES} and n.nspname operator(pg_catalog.=) $1 and c.relname operator(pg_catalog.=) $2`;

/** Each live column with its type's name, category and modifier, and whether pgvector's extension owns its type. */
const COLUMNS = `select a.attname::pg_catalog.text, pg_catalog.format_type(a.atttypid, a.atttypmod), t.typcategory::pg_catalog.text,
    t.typname::pg_catalog.text, a.atttypmod,
    exists (select from pg_catalog.pg_depend d join pg_catalog.pg_extension e on e.oid operator(pg_catalog.=) d.refobjid
      where d.classid operator(pg_catalog.=) 'pg_catalog.pg_type'::pg_catalog.regclass and d.objid operator(pg_catalog.=) t.oid
        and d.deptype operator(pg_catalog.=) 'e' and e.extname operator(pg_catalog.=) ${quotedLiteral(SEARCH_EXTENSION.vector.name)})
  from pg_catalog.pg_attribute a
  join pg_catalog.pg_type t on t.oid operator(pg_catalog.=) a.atttypid
  join pg_catalog.pg_class c on c.oid operator(pg_catalog.=) a.attrelid
  join pg_catalog.pg_namespace n on n.oid operator(pg_catalog.=) c.relnamespace
  where n.nspname operator(pg_catalog.=) $1 and c.relname operator(pg_catalog.=) $2
    and a.attnum operator(pg_catalog.>) 0 and not a.attisdropped
  order by a.attnum`;

const tableRow = z.tuple([
  z.string(),
  z.string(),
  z.boolean(),
  z.string().nullable(),
]);

const columnRow = z.tuple([
  z.string(),
  z.string(),
  z.string(),
  z.string(),
  z.number(),
  z.boolean(),
]);

function tableOf(row: readonly unknown[]): SearchSourceTable {
  const [schema, table, rlsEnabled, keyColumn] = tableRow.parse(row);
  return { schema, table, rlsEnabled, keyColumn };
}

function columnOfRow(table: SearchSourceTable, row: readonly unknown[]) {
  const [column, type, category, typeName, modifier, isVector] =
    columnRow.parse(row);
  const found = { column, type, category, typeName, modifier, isVector };
  return columnOf(table, found);
}

export function createPostgresSourceTables(
  database: PostgresSearchDatabase,
): SearchSourceTables {
  return {
    list: () =>
      database.transaction(async (sql) =>
        (await sql.query(TABLES_LISTED)).map(tableOf),
      ),
    find: ({ schema, table }) =>
      database.transaction(async (sql) => {
        const [row] = await sql.query(TABLE_ONE, [schema, table]);
        if (row === undefined) return null;
        const found = tableOf(row);
        const columns = await sql.query(COLUMNS, [schema, table]);
        return {
          ...found,
          columns: columns.map((each) => columnOfRow(found, each)),
        };
      }),
  };
}

import type {
  SearchIndexPage,
  SearchIndexRecord,
  SearchIndexSpec,
} from "../application/search-index";
import { SEARCH_INDEX_STATUS, type SearchSettingsDocument } from "../constants";
import { throwAppError } from "../errors";
import type { SearchSql } from "./postgres-search-database";
import type { InstalledExtensions } from "./postgres-search-probe";
import {
  insertValuesOf,
  RECORD_COLUMNS,
  recordOf,
} from "./postgres-search-records";
import { CHANGES, INDEXES } from "./postgres-search-schema";
import {
  dropSyncFunctionStatement,
  makeSyncFunction,
  placeSyncTrigger,
} from "./postgres-search-sync";
import {
  documentsStatements,
  documentsTableOf,
} from "./postgres-search-tables";
import { sqlStateOf } from "./postgres-text";

const INSERT = `insert into ${INDEXES} (id, status, name, language, fields, vector_dimensions, vector_metric,
    filters, source_schema, source_table, source_key, vector_column, embedding)
  values ($1, $2, $3, $4, $5::pg_catalog.jsonb, $6, $7, $8::pg_catalog.jsonb, $9, $10, $11, $12, $13::pg_catalog.jsonb) returning ${RECORD_COLUMNS}`;
const SELECT_ONE = `select ${RECORD_COLUMNS} from ${INDEXES} where id operator(pg_catalog.=) $1::pg_catalog.uuid`;
const SELECT_REFERRED = `select ${RECORD_COLUMNS} from ${INDEXES}
  where id::pg_catalog.text operator(pg_catalog.=) $1 or name operator(pg_catalog.=) $1
  order by id::pg_catalog.text operator(pg_catalog.=) $1 desc limit 1`;
/** Newest first by id, a version 7 uuid, which orders by creation; `$1` the cursor's id or `null`, `$2` one row past the page. */
const SELECT_PAGE = `select ${RECORD_COLUMNS} from ${INDEXES}
  where $1::pg_catalog.uuid is null or id operator(pg_catalog.<) $1::pg_catalog.uuid
  order by id desc limit $2`;
const DELETE_ONE = `delete from ${INDEXES} where id operator(pg_catalog.=) $1::pg_catalog.uuid returning id`;
const RESTART = `update ${INDEXES} set status = $2, backfill_after = null, backfilled_rows = 0,
    backfill_run = backfill_run operator(pg_catalog.+) 1
  where id operator(pg_catalog.=) $1::pg_catalog.uuid returning ${RECORD_COLUMNS}`;
/** Moves the backfill on only from where the batch read: a call that lost the race to another writes nothing. */
const ADVANCE = `update ${INDEXES} set status = $2, backfill_after = $3, backfilled_rows = backfilled_rows operator(pg_catalog.+) $4
  where id operator(pg_catalog.=) $1::pg_catalog.uuid
    and status operator(pg_catalog.=) $5
    and backfill_after is not distinct from $6
  returning ${RECORD_COLUMNS}`;
const COUNT = `select pg_catalog.count(*)::pg_catalog.int4 from ${INDEXES}`;
/** Two creates at once would both count below the limit; the lock is held to the end of the create's transaction and conflicts only with itself and writes (PostgreSQL 18 docs, 13.3.1). */
const HOLD_CATALOGUE = `lock table ${INDEXES} in share row exclusive mode`;
/** One backfill at a time per index: the row lock is held to the batch's commit. It lets the writers through whose queued changes refer to the row. */
const HOLD_INDEX = `select 1 from ${INDEXES} where id operator(pg_catalog.=) $1::pg_catalog.uuid for no key update`;

/** PostgreSQL 18 Appendix A. */
const UNIQUE_VIOLATION = "23505";

function onlyRecord(rows: readonly (readonly unknown[])[]): SearchIndexRecord {
  const [row] = rows;
  if (row === undefined) throwAppError("search_index_not_found");
  return recordOf(row);
}

export async function findIndex(
  sql: SearchSql,
  id: string,
): Promise<SearchIndexRecord> {
  return onlyRecord(await sql.query(SELECT_ONE, [id]));
}

/** An index by its id, else by its name. */
export async function resolveIndex(
  sql: SearchSql,
  reference: string,
): Promise<SearchIndexRecord> {
  return onlyRecord(await sql.query(SELECT_REFERRED, [reference]));
}

/** As `findIndex`, holding the index's row to the end of the transaction. */
export async function holdIndex(
  sql: SearchSql,
  id: string,
): Promise<SearchIndexRecord> {
  await sql.query(HOLD_INDEX, [id]);
  return findIndex(sql, id);
}

/** One page after `after`: one row more than the page is read, so the last page says so. */
export async function listIndexes(
  sql: SearchSql,
  limit: number,
  after: string | null,
): Promise<SearchIndexPage> {
  const rows = await sql.query(SELECT_PAGE, [after, limit + 1]);
  const data = rows.slice(0, limit).map(recordOf);
  const hasMore = rows.length > limit;
  const last = data.at(-1);
  const nextCursor = hasMore && last !== undefined ? last.id : null;
  return { data, nextCursor };
}

async function requireRoom(
  sql: SearchSql,
  settings: SearchSettingsDocument,
): Promise<void> {
  await sql.query(HOLD_CATALOGUE);
  const [row] = await sql.query(COUNT);
  if (Number(row?.[0]) >= settings.maxIndexes) {
    throwAppError("search_index_limit_reached");
  }
}

async function insertIndex(
  sql: SearchSql,
  spec: SearchIndexSpec,
): Promise<SearchIndexRecord> {
  const params = [
    Bun.randomUUIDv7(),
    SEARCH_INDEX_STATUS.backfilling,
    ...insertValuesOf(spec),
  ];
  try {
    const [row] = await sql.query(INSERT, params);
    if (row === undefined) throw new Error("the index insert answered no row");
    return recordOf(row);
  } catch (error) {
    if (sqlStateOf(error) === UNIQUE_VIOLATION) throwAppError("conflict");
    throw error;
  }
}

async function makeDocuments(
  sql: SearchSql,
  record: SearchIndexRecord,
  extensions: InstalledExtensions,
  settings: SearchSettingsDocument,
): Promise<void> {
  for (const statement of documentsStatements(record, extensions, settings)) {
    await sql.query(statement);
  }
}

/** The catalogue row, its documents table and its sync trigger, in one transaction, so no row changes unseen between them and the backfill, while the database holds fewer than `maxIndexes`. */
export async function createIndex(
  sql: SearchSql,
  spec: SearchIndexSpec,
  extensions: InstalledExtensions,
  settings: SearchSettingsDocument,
): Promise<SearchIndexRecord> {
  await requireRoom(sql, settings);
  const record = await insertIndex(sql, spec);
  await makeDocuments(sql, record, extensions, settings);
  await makeSyncFunction(sql, record);
  await placeSyncTrigger(sql, record);
  return record;
}

const FORGET_CHANGES = `delete from ${CHANGES} where index_id operator(pg_catalog.=) $1`;

/** The index's documents table made again, empty; its backfill starts from the first row. Placing the trigger waits for open writes to the table, so every change queued by then is in the rows the backfill reads. */
export async function rebuildIndex(
  sql: SearchSql,
  index: SearchIndexRecord,
  extensions: InstalledExtensions,
  settings: SearchSettingsDocument,
): Promise<SearchIndexRecord> {
  await sql.query(`drop table if exists ${documentsTableOf(index.id)}`);
  await makeDocuments(sql, index, extensions, settings);
  await placeSyncTrigger(sql, index);
  await sql.query(FORGET_CHANGES, [index.id]);
  return onlyRecord(
    await sql.query(RESTART, [index.id, SEARCH_INDEX_STATUS.backfilling]),
  );
}

/** What one written batch moves the backfill to. */
export interface BackfillStep {
  readonly from: string | null;
  readonly after: string | null;
  readonly rows: number;
  readonly isLast: boolean;
}

/** Moves a `backfilling` index on from `step.from`; `null` when another call moved it first. */
export async function advanceBackfill(
  sql: SearchSql,
  id: string,
  step: BackfillStep,
): Promise<SearchIndexRecord | null> {
  const status = step.isLast
    ? SEARCH_INDEX_STATUS.ready
    : SEARCH_INDEX_STATUS.backfilling;
  const [row] = await sql.query(ADVANCE, [
    id,
    status,
    step.after,
    step.rows,
    SEARCH_INDEX_STATUS.backfilling,
    step.from,
  ]);
  return row === undefined ? null : recordOf(row);
}

/** Documents are derived from the source's rows, so a dropped index's table goes whole; dropping the function takes its trigger with it. */
export async function dropIndex(sql: SearchSql, id: string): Promise<void> {
  const deleted = await sql.query(DELETE_ONE, [id]);
  if (!deleted.length) throwAppError("search_index_not_found");
  await sql.query(dropSyncFunctionStatement(id));
  await sql.query(`drop table if exists ${documentsTableOf(id)}`);
}

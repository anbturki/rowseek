import type {
  SearchChange,
  SearchChangeClaim,
  SearchChangesFailed,
  SearchChangesMarked,
  SearchIndexRecord,
  SearchSource,
  SearchSyncState,
} from "../application/search-index";
import {
  EMBEDDING_FAILURES,
  isOneOf,
  SEARCH_INDEX_STATUS,
  SEARCH_SCHEMA,
  SEARCH_STALE_VECTOR_MODE,
  SEARCH_SYNC_NAME_PREFIX,
} from "../constants";
import { throwAppError } from "../errors";
import { limitLockWaits } from "./postgres-lock-waits";
import type { SearchSql } from "./postgres-search-database";
import { CHANGES, INDEXES, SEARCH } from "./postgres-search-schema";
import { documentsTableOf } from "./postgres-search-tables";
import {
  keyTextSql,
  quotedIdentifier,
  quotedLiteral,
  sqlStateOf,
} from "./postgres-text";

/** The function body's dollar quote: a name holding it is refused, so no name can end the body early. */
const BODY_TAG = "$search_sync$";

function hexOf(indexId: string): string {
  return indexId.replaceAll("-", "");
}

export function syncFunctionOf(indexId: string): string {
  const name = `${SEARCH_SYNC_NAME_PREFIX.function}${hexOf(indexId)}`;
  return `${quotedIdentifier(SEARCH_SCHEMA)}.${quotedIdentifier(name)}`;
}

function keyTextOf(index: SearchIndexRecord, row: "old" | "new"): string {
  return keyTextSql(`${row}.${quotedIdentifier(index.source.keyColumn)}`);
}

/** Queues the row's key, or brings its queued change back to now with its tries cleared. */
function queueStatement(index: SearchIndexRecord, row: "old" | "new") {
  const key = keyTextOf(index, row);
  return `insert into ${CHANGES} (index_id, key) values (${quotedLiteral(index.id)}::pg_catalog.uuid, ${key})
      on conflict (index_id, key) do update set changed_at = pg_catalog.clock_timestamp(), attempts = 0,
        retry_at = pg_catalog.clock_timestamp(), last_failure = null;`;
}

/** With `clear`, an updated row's old vector is dropped at once, so vector search leaves the row out until its new one is written. */
function clearStatement(index: SearchIndexRecord): string {
  const mode = index.vector?.embedding?.staleVectors;
  if (mode !== SEARCH_STALE_VECTOR_MODE.clear) return "";
  const key = keyTextOf(index, "old");
  return `if tg_op operator(pg_catalog.=) 'UPDATE' then
      update ${documentsTableOf(index.id)} set embedding = null where key operator(pg_catalog.=) ${key};
    end if;`;
}

/**
 * The index's trigger function: `security definer` as this server's
 * login, which owns the queue, so a write by any role queues its change; it serves
 * its own source table alone, refusing any other a role attaches it to.
 */
export function syncFunctionStatement(index: SearchIndexRecord): string {
  const { schema, table } = index.source;
  const body = `begin
    if tg_table_schema operator(pg_catalog.<>) ${quotedLiteral(schema)} or tg_table_name operator(pg_catalog.<>) ${quotedLiteral(table)} then
      raise exception 'this search trigger serves another table' using errcode = '42501';
    end if;
    if tg_op operator(pg_catalog.<>) 'INSERT' then ${queueStatement(index, "old")} end if;
    if tg_op operator(pg_catalog.<>) 'DELETE' then ${queueStatement(index, "new")} end if;
    ${clearStatement(index)}
    return null;
  end`;
  if (body.includes(BODY_TAG)) throwAppError("search_source_invalid");
  return `create function ${syncFunctionOf(index.id)}() returns trigger language plpgsql security definer
    set search_path = pg_catalog, pg_temp as ${BODY_TAG}${body}${BODY_TAG}`;
}

const TABLE_OWNER = `select pg_catalog.pg_get_userbyid(c.relowner)::pg_catalog.text from pg_catalog.pg_class c
  join pg_catalog.pg_namespace n on n.oid operator(pg_catalog.=) c.relnamespace
  where n.nspname operator(pg_catalog.=) $1 and c.relname operator(pg_catalog.=) $2`;

/** The role a table belongs to, `null` for no such table. */
export async function ownerOf(
  sql: SearchSql,
  { schema, table }: SearchSource,
): Promise<string | null> {
  const [row] = await sql.query(TABLE_OWNER, [schema, table]);
  return row === undefined ? null : String(row[0]);
}

async function requireOwner(sql: SearchSql, source: SearchSource) {
  const owner = await ownerOf(sql, source);
  if (owner === null) throwAppError("search_source_invalid");
  return owner;
}

/** The trigger function, which the source table's owner alone may attach: a new function is everyone's to execute until that is revoked (PostgreSQL docs, 5.8). */
export async function makeSyncFunction(
  sql: SearchSql,
  index: SearchIndexRecord,
): Promise<void> {
  const owner = quotedIdentifier(await requireOwner(sql, index.source));
  const name = `${syncFunctionOf(index.id)}()`;
  await sql.query(syncFunctionStatement(index));
  await sql.query(`revoke all on function ${name} from public`);
  await sql.query(`grant usage on schema ${SEARCH} to ${owner}`);
  await sql.query(`grant execute on function ${name} to ${owner}`);
}

const TAKE_ROLE = "select pg_catalog.set_config('role', $1, true)";
const NO_ROLE = "none";
const INSUFFICIENT_PRIVILEGE = "42501";

function placementRefusalOf(error: unknown): never {
  if (sqlStateOf(error) === INSUFFICIENT_PRIVILEGE) {
    throwAppError("search_source_invalid");
  }
  throw error;
}

/** Places the index's trigger as the table's owner, then goes back to the server's own login. */
export async function placeSyncTrigger(
  sql: SearchSql,
  index: SearchIndexRecord,
): Promise<void> {
  const owner = await requireOwner(sql, index.source);
  await sql.query(TAKE_ROLE, [owner]).catch(placementRefusalOf);
  await sql.query(syncTriggerStatement(index)).catch(placementRefusalOf);
  await sql.query(TAKE_ROLE, [NO_ROLE]);
}

export function dropSyncFunctionStatement(indexId: string): string {
  return `drop function if exists ${syncFunctionOf(indexId)}() cascade`;
}

/** Every column whose change changes the row's document: its key, fields, filters, vector or embedded text. */
function watchedColumnsOf(index: SearchIndexRecord): string[] {
  const names = [
    index.source.keyColumn,
    ...index.fields.map(({ name }) => name),
    ...index.filters.map(({ name }) => name),
    ...(index.vector?.embedding?.columns ?? []),
  ];
  const column = index.vector?.column ?? null;
  if (column !== null) names.push(column);
  return [...new Set(names)];
}

/** After each insert, delete and update of a watched column, row by row. A `truncate` fires none: a rebuild catches it up. Replacing a trigger waits for writers alone, where dropping one waits for readers too (PostgreSQL 18 docs, 13.3.1). */
export function syncTriggerStatement(index: SearchIndexRecord): string {
  const { schema, table } = index.source;
  const name = `${SEARCH_SYNC_NAME_PREFIX.trigger}${hexOf(index.id)}`;
  const trigger = quotedIdentifier(name);
  const target = `${quotedIdentifier(schema)}.${quotedIdentifier(table)}`;
  const columns = watchedColumnsOf(index).map(quotedIdentifier).join(", ");
  return `create or replace trigger ${trigger} after insert or delete or update of ${columns} on ${target}
      for each row execute function ${syncFunctionOf(index.id)}()`;
}

const CHANGED_AT = "changed_at::pg_catalog.text";

/** An index being filled keeps its changes: a batch read before one could be written after it. The status is read with the changes, so a rebuild cannot start in between. */
const IS_READY = `exists (select from ${INDEXES} i where i.id operator(pg_catalog.=) $1::pg_catalog.uuid
        and i.status operator(pg_catalog.=) ${quotedLiteral(SEARCH_INDEX_STATUS.ready)})`;

const CLAIM = `with due as (
    select key, asked_at, retry_at from ${CHANGES}
    where index_id operator(pg_catalog.=) $1::pg_catalog.uuid and ${IS_READY}
      and retry_at operator(pg_catalog.<=) pg_catalog.clock_timestamp()
      and attempts operator(pg_catalog.<) $3
    order by asked_at nulls first, retry_at, key limit $2 for update skip locked),
  claimed as (update ${CHANGES} c set retry_at = pg_catalog.clock_timestamp() operator(pg_catalog.+) pg_catalog.make_interval(secs => $4)
  from due where c.index_id operator(pg_catalog.=) $1::pg_catalog.uuid and c.key operator(pg_catalog.=) due.key
  returning c.key, c.${CHANGED_AT}, due.asked_at, due.retry_at)
  select key, changed_at from claimed order by asked_at nulls first, retry_at, key`;

/** Two lists zipped into rows (PostgreSQL 18 docs, 7.2.1.4 `ROWS FROM`): the multi-argument `unnest` is that form unqualified, so it is written out. */
const TAKEN = `rows from (pg_catalog.unnest($2::pg_catalog.text[]), pg_catalog.unnest($3::pg_catalog.text[])) as taken(key, changed_at)`;
const IS_TAKEN = `c.index_id operator(pg_catalog.=) $1::pg_catalog.uuid and c.key operator(pg_catalog.=) taken.key
    and c.${CHANGED_AT} operator(pg_catalog.=) taken.changed_at`;

const RELEASE = `delete from ${CHANGES} c using ${TAKEN} where ${IS_TAKEN}`;

/**
 * The taken changes still as they were taken, locked for the transaction
 * (PostgreSQL 18 docs, SELECT, The Locking Clause): a row changed since
 * (its `changed_at` moved on) is not one, and under READ COMMITTED a row
 * updated after the statement began is checked again at its newest
 * version. `skip locked` never waits: a row a writer's trigger holds is
 * being superseded, so it is left to that newer change, and no lock cycle
 * with a writer or another sync can form.
 */
const FRESH = `select c.key from ${CHANGES} c, ${TAKEN} where ${IS_TAKEN}
  order by c.key for update of c skip locked`;

/** As `FRESH`, but only the changes whose text is not in their document yet. */
const TEXTLESS = `select c.key from ${CHANGES} c, ${TAKEN} where ${IS_TAKEN}
    and c.text_at is distinct from c.changed_at
  order by c.key for update of c skip locked`;

const TEXT_WRITTEN = `update ${CHANGES} c set text_at = c.changed_at from ${TAKEN} where ${IS_TAKEN}`;

/** A key a writer queued meanwhile keeps that change: the document's text may be older. */
const QUEUE_VECTORS = `insert into ${CHANGES} (index_id, key, changed_at, text_at)
  select $1::pg_catalog.uuid, k.key, t.at, t.at
  from pg_catalog.unnest($2::pg_catalog.text[]) as k(key), (select pg_catalog.clock_timestamp() as at) t
  on conflict (index_id, key) do nothing`;

/** `least` and `coalesce` are SQL syntax, not functions, so they take no schema (PostgreSQL 18 docs, 9.18). */
const FAIL = `update ${CHANGES} c set last_failure = $4,
    attempts = coalesce($7::pg_catalog.int4, c.attempts operator(pg_catalog.+) 1),
    retry_at = pg_catalog.clock_timestamp() operator(pg_catalog.+) pg_catalog.make_interval(
      secs => least($6::pg_catalog.float8, $5::pg_catalog.float8 operator(pg_catalog.*) pg_catalog.power(2, c.attempts)))
  from ${TAKEN} where ${IS_TAKEN}`;

/** `make_interval` of `null` is `null`, so the change keeps its `retry_at`. */
const MARK = `update ${CHANGES} c set last_failure = $4,
    retry_at = coalesce(pg_catalog.clock_timestamp() operator(pg_catalog.+) pg_catalog.make_interval(secs => $5::pg_catalog.float8), c.retry_at),
    asked_at = case when $6 then pg_catalog.now() else c.asked_at end
  from ${TAKEN} where ${IS_TAKEN}`;

const STATE = `select
    pg_catalog.count(*) filter (where attempts operator(pg_catalog.<) $2)::pg_catalog.int4,
    pg_catalog.count(*) filter (where attempts operator(pg_catalog.>=) $2)::pg_catalog.int4,
    (select last_failure from ${CHANGES} f where f.index_id operator(pg_catalog.=) $1::pg_catalog.uuid and f.last_failure is not null
      order by f.retry_at desc limit 1)
  from ${CHANGES} where index_id operator(pg_catalog.=) $1::pg_catalog.uuid`;

export async function claimChanges(
  sql: SearchSql,
  indexId: string,
  claim: SearchChangeClaim,
): Promise<readonly SearchChange[]> {
  const rows = await sql.query(CLAIM, [
    indexId,
    claim.limit,
    claim.maxAttempts,
    claim.leaseSeconds,
  ]);
  return rows.map(([key, changedAt]) => ({
    key: String(key),
    changedAt: String(changedAt),
  }));
}

function takenParams(indexId: string, changes: readonly SearchChange[]) {
  return [
    indexId,
    changes.map(({ key }) => key),
    changes.map(({ changedAt }) => changedAt),
  ];
}

/** The keys of the taken changes no newer change has superseded, each locked until the transaction ends. */
export function lockFreshChanges(
  sql: SearchSql,
  indexId: string,
  changes: readonly SearchChange[],
): Promise<ReadonlySet<string>> {
  return lockedKeys(sql, FRESH, indexId, changes);
}

/** As `lockFreshChanges`, without those whose document has their text already. */
export function lockTextlessChanges(
  sql: SearchSql,
  indexId: string,
  changes: readonly SearchChange[],
): Promise<ReadonlySet<string>> {
  return lockedKeys(sql, TEXTLESS, indexId, changes);
}

async function lockedKeys(
  sql: SearchSql,
  statement: string,
  indexId: string,
  changes: readonly SearchChange[],
): Promise<ReadonlySet<string>> {
  if (!changes.length) return new Set();
  const rows = await sql.query(statement, takenParams(indexId, changes));
  return new Set(rows.map(([key]) => String(key)));
}

export async function markTextWritten(
  sql: SearchSql,
  indexId: string,
  changes: readonly SearchChange[],
): Promise<void> {
  await sql.query(TEXT_WRITTEN, takenParams(indexId, changes));
}

/** Leaves the vectors of rows a backfill has just written to the sync. */
export async function queueVectors(
  sql: SearchSql,
  indexId: string,
  keys: readonly string[],
): Promise<void> {
  if (!keys.length) return;
  await limitLockWaits(sql);
  await sql.query(QUEUE_VECTORS, [indexId, keys]);
}

export async function releaseChanges(
  sql: SearchSql,
  indexId: string,
  changes: readonly SearchChange[],
): Promise<void> {
  await sql.query(RELEASE, takenParams(indexId, changes));
}

export async function failChanges(
  sql: SearchSql,
  indexId: string,
  failed: SearchChangesFailed,
): Promise<void> {
  await sql.query(FAIL, [
    ...takenParams(indexId, failed.changes),
    failed.failure,
    failed.baseSeconds,
    failed.maxSeconds,
    failed.finalAttempts,
  ]);
}

export async function markChanges(
  sql: SearchSql,
  indexId: string,
  marked: SearchChangesMarked,
): Promise<void> {
  await sql.query(MARK, [
    ...takenParams(indexId, marked.changes),
    marked.failure,
    marked.retryInSeconds,
    marked.wasAsked,
  ]);
}

/** Stops at the first due change, on the `changes_due` index. */
const DUE = `select exists (select from ${CHANGES}
    where index_id operator(pg_catalog.=) $1::pg_catalog.uuid
      and retry_at operator(pg_catalog.<=) pg_catalog.clock_timestamp()
      and attempts operator(pg_catalog.<) $2)`;

export async function hasChangesDue(
  sql: SearchSql,
  indexId: string,
  maxAttempts: number,
): Promise<boolean> {
  const [row] = await sql.query(DUE, [indexId, maxAttempts]);
  return row?.[0] === true;
}

export async function syncState(
  sql: SearchSql,
  indexId: string,
  maxAttempts: number,
): Promise<SearchSyncState> {
  const [row] = await sql.query(STATE, [indexId, maxAttempts]);
  const [pending, failed, last] = row ?? [0, 0, null];
  const lastFailure = isOneOf(EMBEDDING_FAILURES, last) ? last : null;
  return { pending: Number(pending), failed: Number(failed), lastFailure };
}

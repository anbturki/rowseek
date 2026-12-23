import {
  EMBEDDING_FAILURE,
  POSTGRES_IDENTIFIER_MAX_BYTES,
  SEARCH_DOCUMENTS_TABLE_PREFIX,
  SEARCH_INDEX_STATUS,
  SEARCH_INDEX_STATUSES,
  SEARCH_LANGUAGES,
  SEARCH_SCHEMA,
  SEARCH_SCHEMA_TABLES,
  SEARCH_VECTOR_DIMENSIONS,
  SEARCH_VECTOR_METRICS,
} from "../constants";
import { limitLockWaits, untilLocked } from "./postgres-lock-waits";
import type {
  PostgresSearchDatabase,
  SearchSql,
} from "./postgres-search-database";
import { quotedIdentifier, quotedLiteral } from "./postgres-text";

/** One forward-only step of the search schema: a fix is a new version, never an edit of one a database applied. */
interface SchemaStep {
  readonly version: number;
  readonly statements: readonly string[];
}

export const SEARCH = quotedIdentifier(SEARCH_SCHEMA);
export const INDEXES = `${SEARCH}.${quotedIdentifier(SEARCH_SCHEMA_TABLES.indexes)}`;
export const CHANGES = `${SEARCH}.${quotedIdentifier(SEARCH_SCHEMA_TABLES.changes)}`;
const MIGRATIONS = `${SEARCH}.${quotedIdentifier(SEARCH_SCHEMA_TABLES.migrations)}`;

function textArray(values: readonly string[]): string {
  return `array[${values.map(quotedLiteral).join(", ")}]::pg_catalog.text[]`;
}

function identifierCheck(column: string): string {
  return `check (pg_catalog.octet_length(${column}) between 1 and ${POSTGRES_IDENTIFIER_MAX_BYTES})`;
}

/** Only built-in types, so a dump of the schema loads before any extension. */
const INDEXES_TABLE = `create table ${INDEXES} (
  id pg_catalog.uuid primary key,
  name pg_catalog.text not null unique,
  language pg_catalog.text not null check (language operator(pg_catalog.=) any (${textArray(SEARCH_LANGUAGES)})),
  fields pg_catalog.jsonb not null check (pg_catalog.jsonb_typeof(fields) operator(pg_catalog.=) 'array'),
  filters pg_catalog.jsonb not null check (pg_catalog.jsonb_typeof(filters) operator(pg_catalog.=) 'array'),
  source_schema pg_catalog.text not null ${identifierCheck("source_schema")},
  source_table pg_catalog.text not null ${identifierCheck("source_table")},
  source_key pg_catalog.text not null ${identifierCheck("source_key")},
  vector_dimensions pg_catalog.int4 check (vector_dimensions between ${SEARCH_VECTOR_DIMENSIONS.minimum} and ${SEARCH_VECTOR_DIMENSIONS.maximum}),
  vector_metric pg_catalog.text check (vector_metric operator(pg_catalog.=) any (${textArray(SEARCH_VECTOR_METRICS)})),
  vector_column pg_catalog.text ${identifierCheck("vector_column")},
  embedding pg_catalog.jsonb check (pg_catalog.jsonb_typeof(embedding) operator(pg_catalog.=) 'object'),
  status pg_catalog.text not null check (status operator(pg_catalog.=) any (${textArray(SEARCH_INDEX_STATUSES)})),
  backfill_after pg_catalog.text,
  backfilled_rows pg_catalog.int8 not null default 0 check (backfilled_rows operator(pg_catalog.>=) 0),
  created_at pg_catalog.timestamptz not null default pg_catalog.now(),
  constraint indexes_vector_whole check ((vector_dimensions is null) operator(pg_catalog.=) (vector_metric is null))
)`;

/** One queued change per source row changed since its document was made. A trigger on the source table writes them; a sync drains them. */
const CHANGES_TABLE = `create table ${CHANGES} (
  index_id pg_catalog.uuid not null references ${INDEXES} (id) on delete cascade,
  key pg_catalog.text not null,
  changed_at pg_catalog.timestamptz not null default pg_catalog.clock_timestamp(),
  attempts pg_catalog.int4 not null default 0 check (attempts operator(pg_catalog.>=) 0),
  retry_at pg_catalog.timestamptz not null default pg_catalog.clock_timestamp(),
  last_failure pg_catalog.text,
  primary key (index_id, key)
)`;

/** The `changed_at` of the change whose text is in the row's document already, its vector still to be made. A trigger moves `changed_at` on, so any later change is told apart. */
const TEXT_AT = `alter table ${CHANGES} add column text_at pg_catalog.timestamptz`;

/** When the embedding service last failed on the change: those it was never asked about, then those asked longest ago, go first, so no number of failing rows holds the others back. */
const ASKED_AT = `alter table ${CHANGES} add column asked_at pg_catalog.timestamptz`;
const CHANGES_ORDER = `create index changes_order on ${CHANGES} (index_id, asked_at nulls first, retry_at, key)`;

/** How often an index's backfill started over: what a batch read before a rebuild may not be written after it. */
const BACKFILL_RUN = `alter table ${INDEXES} add column backfill_run pg_catalog.int4 not null default 1`;

/** Rows 0.1.0-alpha.3 charged for a failing embedding service, or gave up on without writing their text. On every start, since a server of that version may still run beside this one. */
const TRY_CHARGED_AGAIN = `with charged as (
  select index_id, key from ${CHANGES}
  where attempts operator(pg_catalog.>) 0 and (
    last_failure operator(pg_catalog.=) any (${textArray([
      EMBEDDING_FAILURE.unavailable,
      EMBEDDING_FAILURE.rateLimited,
      EMBEDDING_FAILURE.unauthorized,
      EMBEDDING_FAILURE.modelUnavailable,
      EMBEDDING_FAILURE.malformed,
    ])})
    or (last_failure operator(pg_catalog.=) ${quotedLiteral(EMBEDDING_FAILURE.rejected)}
      and (text_at is null or text_at operator(pg_catalog.<>) changed_at)))
  for update skip locked)
  update ${CHANGES} c set attempts = 0, retry_at = pg_catalog.clock_timestamp() from charged
  where c.index_id operator(pg_catalog.=) charged.index_id and c.key operator(pg_catalog.=) charged.key`;

const STEPS: readonly SchemaStep[] = [
  {
    version: 1,
    statements: [
      INDEXES_TABLE,
      CHANGES_TABLE,
      `create index changes_due on ${CHANGES} (index_id, retry_at)`,
    ],
  },
  { version: 2, statements: [TEXT_AT, ASKED_AT, CHANGES_ORDER, BACKFILL_RUN] },
];

const DOCUMENTS_OF_ROW = `${quotedLiteral(SEARCH_DOCUMENTS_TABLE_PREFIX)} operator(pg_catalog.||) pg_catalog.replace(i.id::pg_catalog.text, '-', '')`;

/** An index whose documents table is gone (a dump taken without them) waits for a rebuild. */
const MARK_LOST = `update ${INDEXES} i set status = ${quotedLiteral(SEARCH_INDEX_STATUS.rebuilding)}
  where not exists (
    select from pg_catalog.pg_class c
    where c.relnamespace operator(pg_catalog.=) (select n.oid from pg_catalog.pg_namespace n where n.nspname operator(pg_catalog.=) ${quotedLiteral(SEARCH_SCHEMA)})
      and c.relname::pg_catalog.text operator(pg_catalog.=) (${DOCUMENTS_OF_ROW}))`;

const HOLD_INSTALL = `select pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext(${quotedLiteral(`${SEARCH_SCHEMA}.install`)}))`;

const SCHEMA_OWNED = `select n.nspowner operator(pg_catalog.=) (select r.oid from pg_catalog.pg_roles r where r.rolname operator(pg_catalog.=) current_user)
  from pg_catalog.pg_namespace n where n.nspname operator(pg_catalog.=) ${quotedLiteral(SEARCH_SCHEMA)}`;

/** Someone else's schema of that name could hold tables or triggers that read what this server writes. */
async function ensureSchema(sql: SearchSql): Promise<void> {
  const [row] = await sql.query(SCHEMA_OWNED);
  if (row === undefined) {
    await sql.query(`create schema ${SEARCH}`);
    return;
  }
  if (row[0] !== true) {
    throw new Error(
      `the schema ${SEARCH_SCHEMA} exists and another role owns it`,
    );
  }
}

const INSTALL_WAIT_MS = 60_000;

/** Makes or upgrades the search schema; replicas starting together take turns. */
export async function installSearchSchema(
  database: PostgresSearchDatabase,
): Promise<void> {
  await untilLocked(INSTALL_WAIT_MS, () => install(database));
  await untilLocked(INSTALL_WAIT_MS, () =>
    database.transaction(async (sql) => {
      await limitLockWaits(sql);
      await sql.query(TRY_CHARGED_AGAIN);
    }),
  );
}

function install(database: PostgresSearchDatabase): Promise<void> {
  return database.transaction(async (sql) => {
    await limitLockWaits(sql);
    await sql.query(HOLD_INSTALL);
    await ensureSchema(sql);
    await sql.query(
      `create table if not exists ${MIGRATIONS} (version pg_catalog.int4 primary key, applied_at pg_catalog.timestamptz not null default pg_catalog.now())`,
    );
    const applied = await sql.query(`select version from ${MIGRATIONS}`);
    const versions = new Set(applied.map(([version]) => Number(version)));
    for (const step of STEPS) {
      if (versions.has(step.version)) continue;
      for (const statement of step.statements) await sql.query(statement);
      await sql.query(`insert into ${MIGRATIONS} (version) values ($1)`, [
        step.version,
      ]);
    }
    await sql.query(MARK_LOST);
  });
}

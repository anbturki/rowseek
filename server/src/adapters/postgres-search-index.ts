import type {
  SearchBackfillBatch,
  SearchIndex,
} from "../application/search-index";
import {
  requireIndexId,
  requirePage,
  requireReady,
  requireSpec,
} from "../application/search-index-rules";
import { requireDocuments } from "../application/search-rules";
import { SEARCH_INDEX_STATUS } from "../constants";
import { throwAppError } from "../errors";
import * as catalogue from "./postgres-search-catalogue";
import type {
  PostgresSearchIndexConfig,
  SearchSql,
} from "./postgres-search-database";
import { countDocuments } from "./postgres-search-document-counts";
import * as documents from "./postgres-search-documents";
import {
  type ExtensionReader,
  installedExtensions,
  probeDatabase,
} from "./postgres-search-probe";
import { runQuery } from "./postgres-search-queries";
import { syncCalls } from "./postgres-search-sync-calls";
import { sqlStateOf } from "./postgres-text";

/** Every statement names its schema; the path holds only Postgres's own, so no object an owner made elsewhere stands in for one we name bare (PostgreSQL 18 docs, Schemas, "The Schema Search Path"). */
const PIN_SESSION =
  "select pg_catalog.set_config('search_path', 'pg_catalog, pg_temp', true), pg_catalog.set_config('statement_timeout', $1, true)";

/** PostgreSQL 18 Appendix A: a statement cancelled at `statement_timeout`, and a value past a type's limit (a `tsvector` over 1 MB). */
const QUERY_CANCELED = "57014";
const PROGRAM_LIMIT_EXCEEDED = "54000";

function refusalOf(error: unknown): never {
  const state = sqlStateOf(error);
  if (state === QUERY_CANCELED) throwAppError("search_query_timeout");
  if (state === PROGRAM_LIMIT_EXCEEDED)
    throwAppError("search_document_invalid");
  throw error;
}

/** What every call of one engine shares: its settings, how it reads extensions, and its transaction. */
interface Engine {
  readonly settings: PostgresSearchIndexConfig["settings"];
  readonly reader: ExtensionReader;
  inTransaction<T>(work: (sql: SearchSql) => Promise<T>): Promise<T>;
}

async function rebuild(engine: Engine, sql: SearchSql, id: string) {
  const index = await catalogue.holdIndex(sql, requireIndexId(id));
  const extensions = await installedExtensions(sql, engine.reader);
  if (index.vector !== null && extensions.vector === null) {
    throwAppError("search_capability_unavailable");
  }
  return catalogue.rebuildIndex(sql, index, extensions, engine.settings);
}

async function advance(
  engine: Engine,
  sql: SearchSql,
  id: string,
  batch: SearchBackfillBatch,
) {
  const index = requireReady(
    await catalogue.holdIndex(sql, requireIndexId(id)),
  );
  const isOurs =
    index.status === SEARCH_INDEX_STATUS.backfilling &&
    index.backfill.after === batch.from;
  if (!isOurs) return index;
  requireDocuments(index, batch.documents, engine.settings);
  await documents.writeDocuments(sql, index, batch.documents);
  const step = { ...batch, rows: batch.documents.length };
  return (await catalogue.advanceBackfill(sql, index.id, step)) ?? index;
}

type CatalogueCalls = Pick<
  SearchIndex,
  | "probe"
  | "createIndex"
  | "getIndex"
  | "resolveIndex"
  | "listIndexes"
  | "dropIndex"
  | "countDocuments"
  | "rebuildIndex"
>;

function catalogueCalls(engine: Engine): CatalogueCalls {
  const { inTransaction, reader, settings } = engine;
  return {
    probe: () => inTransaction((sql) => probeDatabase(sql, reader)),
    createIndex: (spec) =>
      inTransaction(async (sql) => {
        requireSpec(spec, await probeDatabase(sql, reader), settings);
        const extensions = await installedExtensions(sql, reader);
        return catalogue.createIndex(sql, spec, extensions, settings);
      }),
    getIndex: (id) =>
      inTransaction((sql) => catalogue.findIndex(sql, requireIndexId(id))),
    resolveIndex: (reference) =>
      inTransaction((sql) => catalogue.resolveIndex(sql, reference)),
    listIndexes: async (page) => {
      const { limit, after } = requirePage(page);
      return inTransaction((sql) => catalogue.listIndexes(sql, limit, after));
    },
    dropIndex: (id) =>
      inTransaction((sql) => catalogue.dropIndex(sql, requireIndexId(id))),
    countDocuments: (ids) =>
      inTransaction((sql) =>
        countDocuments(sql, ids, settings.maxCountedDocuments),
      ),
    rebuildIndex: (id) => inTransaction((sql) => rebuild(engine, sql, id)),
  };
}

type DocumentCalls = Pick<
  SearchIndex,
  "advanceBackfill" | "query" | "currentKeys"
>;

function documentCalls(engine: Engine): DocumentCalls {
  const { inTransaction, reader, settings } = engine;
  return {
    advanceBackfill: (id, batch) =>
      inTransaction((sql) => advance(engine, sql, id, batch)),
    query: (id, query) =>
      inTransaction(async (sql) => {
        const index = await catalogue.findIndex(sql, requireIndexId(id));
        const extensions = await installedExtensions(sql, reader);
        return runQuery(sql, { index, settings, extensions }, query);
      }),
    currentKeys: (id, read) =>
      inTransaction(async (sql) => {
        const index = await catalogue.findIndex(sql, requireIndexId(id));
        return documents.currentKeys(sql, index, read);
      }),
  };
}

/** Each index's documents in a table of the search schema: a `tsvector` with a GIN index for keyword search and, where pgvector is on, the vectors with an HNSW index. */
export function createPostgresSearchIndex({
  database,
  settings,
  trustedExtensionOwners,
}: PostgresSearchIndexConfig): SearchIndex {
  const engine: Engine = {
    settings,
    reader: { trustedOwners: trustedExtensionOwners },
    inTransaction: (work) =>
      database
        .transaction(async (sql) => {
          await sql.query(PIN_SESSION, [String(settings.statementTimeoutMs)]);
          return work(sql);
        })
        .catch(refusalOf),
  };
  return {
    ...catalogueCalls(engine),
    ...documentCalls(engine),
    ...syncCalls(engine),
  };
}

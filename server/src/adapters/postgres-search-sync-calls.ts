import type { SearchIndex } from "../application/search-index";
import {
  requireIndexId,
  requireReady,
} from "../application/search-index-rules";
import { requireDocuments, requireKeys } from "../application/search-rules";
import type { SearchSettingsDocument } from "../constants";
import { findIndex } from "./postgres-search-catalogue";
import type { SearchSql } from "./postgres-search-database";
import * as documents from "./postgres-search-documents";
import * as sync from "./postgres-search-sync";

/** What the sync calls share with the engine's others: its settings and its transaction. */
export interface SyncEngine {
  readonly settings: SearchSettingsDocument;
  inTransaction<T>(work: (sql: SearchSql) => Promise<T>): Promise<T>;
}

type SyncCalls = Pick<
  SearchIndex,
  | "claimChanges"
  | "applyChanges"
  | "writeTexts"
  | "failChanges"
  | "markChanges"
  | "syncState"
  | "hasChangesDue"
>;

async function readyIndex(sql: SearchSql, id: string) {
  return requireReady(await findIndex(sql, requireIndexId(id)));
}

/** The `postgres` kind's sync: the queued changes in `_search.changes`, fenced by when each row last changed. `applyChanges` writes and removes documents only for changes still as they were taken, locked in the same transaction, so a batch a newer change overtook writes nothing and that change syncs the row. */
export function syncCalls({ settings, inTransaction }: SyncEngine): SyncCalls {
  return {
    claimChanges: (id, claim) =>
      inTransaction(async (sql) => {
        const index = await readyIndex(sql, id);
        return sync.claimChanges(sql, index.id, claim);
      }),
    applyChanges: (id, applied) =>
      inTransaction(async (sql) => {
        const index = await readyIndex(sql, id);
        requireDocuments(index, applied.documents, settings);
        requireKeys(applied.removedKeys, settings);
        const fresh = await sync.lockFreshChanges(
          sql,
          index.id,
          applied.changes,
        );
        const isFresh = (key: string) => fresh.has(key);
        const removed = applied.removedKeys.filter(isFresh);
        const written = applied.documents.filter(({ key }) => isFresh(key));
        const released = applied.changes.filter(({ key }) => isFresh(key));
        await documents.deleteDocuments(sql, index, removed);
        await documents.writeDocuments(sql, index, written);
        await sync.releaseChanges(sql, index.id, released);
      }),
    writeTexts: (id, { changes, documents: texts }) =>
      inTransaction(async (sql) => {
        const index = await readyIndex(sql, id);
        requireDocuments(index, texts, settings);
        const textless = await sync.lockTextlessChanges(sql, index.id, changes);
        const isTextless = ({ key }: { readonly key: string }) =>
          textless.has(key);
        const written = changes.filter(isTextless);
        await documents.writeTexts(sql, index, texts.filter(isTextless));
        await sync.markTextWritten(sql, index.id, written);
      }),
    failChanges: (id, failed) =>
      inTransaction(async (sql) => {
        const index = await findIndex(sql, requireIndexId(id));
        await sync.failChanges(sql, index.id, failed);
      }),
    markChanges: (id, marked) =>
      inTransaction(async (sql) => {
        const index = await findIndex(sql, requireIndexId(id));
        await sync.markChanges(sql, index.id, marked);
      }),
    syncState: (id, maxAttempts) =>
      inTransaction(async (sql) => {
        const index = await findIndex(sql, requireIndexId(id));
        return sync.syncState(sql, index.id, maxAttempts);
      }),
    hasChangesDue: (id, maxAttempts) =>
      inTransaction(async (sql) => {
        const index = await findIndex(sql, requireIndexId(id));
        return sync.hasChangesDue(sql, index.id, maxAttempts);
      }),
  };
}

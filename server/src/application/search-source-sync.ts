import {
  EMBEDDING_FAILURE,
  type EmbeddingFailure,
  SEARCH_INDEX_STATUS,
  type SearchSettingsDocument,
} from "../constants";
import { EmbeddingProviderError } from "../embeddings/embedding-provider";
import type {
  SearchChange,
  SearchDocument,
  SearchIndex,
  SearchIndexRecord,
  SearchSyncState,
} from "./search-index";
import { isDocumentKeyKept } from "./search-rules";
import {
  documentOf,
  embeddedDocuments,
  embedInputCountOf,
  readOf,
  type SearchEmbedderHandle,
  type SearchSourceRow,
  writableRunsOf,
} from "./search-source-documents";
import {
  type BatchOutcome,
  canSplit,
  failedWhole,
  failWith,
  isPastDeadline,
  LEFT_FOR_LEASE,
  leftWith,
  NOTHING_DONE,
  newClaimScope,
  rowFailureOf,
  rowsReadFor,
  type SearchSourceRows,
  type SyncBatch,
  type SyncCall,
  settleHeld,
  sumOf,
} from "./search-sync-failures";
import { catchUpSyncPlanOf, type SyncPlan } from "./search-sync-plans";

export type { SearchSourceRows } from "./search-sync-failures";

/** What a sync runs on: the engine, the settings, the source's rows, the index's embedder where it makes its own vectors, the clock, and where a failed source read is told (its SQLSTATE alone). */
export interface SearchSyncRun {
  readonly engine: SearchIndex;
  readonly settings: SearchSettingsDocument;
  readonly rows: SearchSourceRows;
  embedderOf(index: SearchIndexRecord): Promise<SearchEmbedderHandle | null>;
  now(): Date;
  onReadFailed(sqlState: string | null): void;
}

/** What one sync did: rows whose documents it made or removed, rows that failed, and where the index's changes stand after. */
export interface SyncOutcome {
  readonly index: SearchIndexRecord;
  readonly synced: number;
  readonly failed: number;
  readonly state: SearchSyncState;
}

interface Work {
  readonly batch: SyncBatch;
  readonly call: SyncCall;
  readonly id: string;
}

function claimOf(settings: SearchSettingsDocument) {
  return {
    limit: Math.min(settings.syncBatchSize, settings.maxDocumentsPerWrite),
    leaseSeconds: settings.syncLeaseSeconds,
    maxAttempts: settings.syncMaxAttempts,
  };
}

async function documentsOf(
  { batch, call }: Work,
  rows: readonly SearchSourceRow[],
): Promise<readonly SearchDocument[]> {
  if (batch.embedder === null) {
    return rows.map((row) => documentOf(row, batch.settings));
  }
  const documents = await embeddedDocuments(
    rows,
    batch.embedder,
    batch.settings,
  );
  if (embedInputCountOf(rows, batch.settings)) call.claim.hasEmbedded = true;
  return documents;
}

/** Changes whose key no document takes: a row still there failed for good (`key_invalid`, no retry makes its key fit), a row gone let go, since no document ever held its key. A failed read leaves them for their lease. */
async function settleRefused(
  { batch, call, id }: Work,
  refused: readonly SearchChange[],
): Promise<BatchOutcome> {
  if (!refused.length) return NOTHING_DONE;
  const keys = refused.map(({ key }) => key);
  const rows = await rowsReadFor(batch, call, keys).catch(() => null);
  if (rows === null) return LEFT_FOR_LEASE;
  const present = new Set(rows.map((row) => row.key));
  const kept = refused.filter(({ key }) => present.has(key));
  const gone = refused.filter(({ key }) => !present.has(key));
  if (gone.length) {
    await batch.engine.applyChanges(id, {
      changes: gone,
      documents: [],
      removedKeys: [],
    });
  }
  const failure = { failure: EMBEDDING_FAILURE.keyInvalid, isFinal: true };
  const failed = await failWith(batch, id, kept, failure);
  return { synced: gone.length, failed, isStopped: false };
}

/** The changes in two halves, each synced on its own; the second is left with why, for `syncRetryBaseSeconds`, when the first stops the call or the deadline has passed. */
async function bisected(
  work: Work,
  changes: readonly SearchChange[],
  failure: EmbeddingFailure,
): Promise<BatchOutcome> {
  work.call.splitsLeft -= 1;
  const middle = Math.ceil(changes.length / 2);
  const first = await syncKept(work, changes.slice(0, middle));
  const second = changes.slice(middle);
  if (first.isStopped || isPastDeadline(work.call)) {
    const { batch, id } = work;
    const retryInSeconds = batch.settings.syncRetryBaseSeconds;
    const leaving = { failure, retryInSeconds, wasAsked: false };
    return sumOf(first, await leftWith(batch, id, second, leaving));
  }
  return sumOf(first, await syncKept(work, second));
}

/** Writes what needs no vector, for changes whose vectors were not made: the rows' text, and the removal of rows gone. */
async function writeTextsOf(
  { batch, id }: Work,
  changes: readonly SearchChange[],
  rows: readonly SearchSourceRow[],
): Promise<void> {
  const present = new Set(rows.map(({ key }) => key));
  const gone = changes.filter(({ key }) => !present.has(key));
  if (gone.length) {
    const removedKeys = gone.map(({ key }) => key);
    const removed = { changes: gone, documents: [], removedKeys };
    await batch.engine.applyChanges(id, removed);
  }
  const texts = rows.map((row) => documentOf(row, batch.settings));
  for (const run of writableRunsOf(texts, batch.settings)) {
    const keys = new Set(run.map(({ key }) => key));
    const ofRun = changes.filter(({ key }) => keys.has(key));
    if (!ofRun.length) continue;
    await batch.engine.writeTexts(id, { changes: ofRun, documents: run });
  }
}

/** Changes the provider failed on and that are halved no further, due again after `syncRetryBaseSeconds`. */
async function leftByOutage(
  { batch, call, id }: Work,
  changes: readonly SearchChange[],
  failure: EmbeddingFailure,
): Promise<BatchOutcome> {
  const isOneRow = changes.length === 1 && call.claim.hasEmbedded;
  if (!isOneRow) call.providerFailure = failure;
  const retryInSeconds = batch.settings.syncRetryBaseSeconds;
  await leftWith(batch, id, changes, {
    failure,
    retryInSeconds,
    wasAsked: true,
  });
  return NOTHING_DONE;
}

/** A failure one row may cause, narrowed by halving while the call may still split: one row alone is held for judgement at the end of the call; a batch the call may not split further is left for its lease, and a provider that took none of it so far is asked nothing more in this call. One row can also make the provider fail, so its failures are narrowed alike: one row alone is waited for on its own once others of its batch were embedded, and stands for an outage before that. */
async function failedKept(
  work: Work,
  changes: readonly SearchChange[],
  error: unknown,
  rows: readonly SearchSourceRow[] | null,
): Promise<BatchOutcome> {
  // First, since the halving may run out of time and nobody finds a row whose text waits.
  if (rows !== null) await writeTextsOf(work, changes, rows);
  const failure = rowFailureOf(error, work.call);
  const isOutage = failure === null && error instanceof EmbeddingProviderError;
  const narrowed = isOutage ? error.failure : failure;
  if (narrowed !== null && changes.length > 1 && canSplit(work.call)) {
    return bisected(work, changes, narrowed);
  }
  if (isOutage) return leftByOutage(work, changes, error.failure);
  if (failure === null) {
    return failedWhole(work.batch, work.id, changes, error);
  }
  const [only] = changes;
  if (changes.length === 1 && only !== undefined) {
    work.call.claim.held.push({ change: only, failure });
    return NOTHING_DONE;
  }
  const isRefusal = failure === EMBEDDING_FAILURE.rejected;
  const leaving = { failure, retryInSeconds: null, wasAsked: isRefusal };
  const left = await leftWith(work.batch, work.id, changes, leaving);
  if (!isRefusal || work.call.claim.hasEmbedded) return left;
  work.call.providerFailure = failure;
  return NOTHING_DONE;
}

async function syncKept(
  work: Work,
  changes: readonly SearchChange[],
): Promise<BatchOutcome> {
  if (!changes.length) return NOTHING_DONE;
  let rows: readonly SearchSourceRow[] | null = null;
  let documents: readonly SearchDocument[] = [];
  const { providerFailure } = work.call;
  try {
    const keys = changes.map(({ key }) => key);
    rows = await rowsReadFor(work.batch, work.call, keys);
    if (providerFailure === null) documents = await documentsOf(work, rows);
  } catch (error) {
    return failedKept(work, changes, error, rows);
  }
  if (providerFailure !== null) {
    await writeTextsOf(work, changes, rows);
    await leftWith(work.batch, work.id, changes, {
      failure: providerFailure,
      retryInSeconds: work.batch.settings.syncRetryBaseSeconds,
      wasAsked: false,
    });
    return NOTHING_DONE;
  }
  return applied(work, changes, documents);
}

/** Writes the documents of the rows still there and removes those of rows gone. */
async function applied(
  work: Work,
  changes: readonly SearchChange[],
  documents: readonly SearchDocument[],
): Promise<BatchOutcome> {
  const present = new Set(documents.map(({ key }) => key));
  const removed = changes.filter(({ key }) => !present.has(key));
  const runs = writableRunsOf(documents, work.batch.settings);
  for (const [at, run] of runs.entries()) {
    const keys = new Set(run.map(({ key }) => key));
    const ofRun = changes.filter(({ key }) => keys.has(key));
    const gone = at === 0 ? removed : [];
    await work.batch.engine.applyChanges(work.id, {
      changes: [...ofRun, ...gone],
      documents: run,
      removedKeys: gone.map(({ key }) => key),
    });
  }
  return { synced: changes.length, failed: 0, isStopped: false };
}

/** One batch: changes whose key no document takes settled on their own (failed for good, never a reason to stop), the others' rows read and embedded, then written or removed and let go in one engine transaction. */
async function syncBatch(
  work: Work,
  taken: readonly SearchChange[],
): Promise<BatchOutcome> {
  const refused = taken.filter(({ key }) => !isDocumentKeyKept(key));
  const settled = await settleRefused(work, refused);
  const changes = taken.filter(({ key }) => isDocumentKeyKept(key));
  return sumOf(settled, await syncKept(work, changes));
}

function callOf(run: SearchSyncRun, plan: SyncPlan): SyncCall {
  return {
    providerFailure: null,
    deadlineAt: run.now().getTime() + plan.deadlineMs,
    splitsLeft: plan.splitSteps,
    narrowsStatementLimits: plan.narrowsStatementLimits,
    claim: newClaimScope(),
    now: run.now,
  };
}

/**
 * Up to `plan.maxBatches` batches of an index's queued changes: each takes the changes that are due, makes
 * the documents of the rows still there, embeds them in one provider call
 * where the index makes its own vectors, and removes the documents of rows
 * gone. Once the provider embeds nothing of a batch, the call asks it
 * nothing more: it writes the text of that batch and those after it and
 * leaves their vectors for a later try; a read that fails whole charges no row, marks
 * the batch `source_unavailable` and ends it. A failure one row may cause
 * (a key no document takes, an input the provider rejects, an error on a
 * row's data, and in the background a read one slow row stopped) is
 * narrowed to that row within `plan.splitSteps` halvings and judged with
 * its claimed batch, so rows a writer adds cannot stall others'. Stops at
 * the first batch shorter than a full one, or once `plan.deadlineMs` has
 * passed; what it did not reach stays claimed until its lease frees it. An
 * index still backfilling keeps its changes queued: a backfill batch read
 * before a change could otherwise be written after it.
 */
export async function runSync(
  run: SearchSyncRun,
  id: string,
  plan: SyncPlan,
): Promise<SyncOutcome> {
  const index = await run.engine.getIndex(id);
  const read = readOf(index);
  let synced = 0;
  let failedRows = 0;
  if (index.status === SEARCH_INDEX_STATUS.ready) {
    const { engine, rows, settings, onReadFailed } = run;
    const embedder = await run.embedderOf(index);
    const batch = { engine, rows, settings, read, embedder, onReadFailed };
    const work = { batch, call: callOf(run, plan), id };
    const claim = claimOf(settings);
    for (let at = 0; at < plan.maxBatches; at += 1) {
      if (isPastDeadline(work.call)) break;
      const changes = await engine.claimChanges(id, claim);
      if (!changes.length) break;
      work.call.claim = newClaimScope();
      const done = await syncBatch(work, changes);
      synced += done.synced;
      failedRows += done.failed + (await settleHeld(batch, work.call, id));
      if (done.isStopped || changes.length < claim.limit) break;
    }
  }
  const state = await run.engine.syncState(id, run.settings.syncMaxAttempts);
  return { index, synced, failed: failedRows, state };
}

/**
 * A query's bounded catch-up: an index whose changed rows are due runs `runSync` under
 * `catchUpSyncPlanOf` first, so a row written just before is found; `null`
 * when nothing was due. A refusal it meets is the caller's to answer.
 */
export async function catchUpBeforeQuery(
  run: SearchSyncRun,
  index: SearchIndexRecord,
): Promise<SyncOutcome | null> {
  const { engine, settings } = run;
  const isSyncable =
    index.status === SEARCH_INDEX_STATUS.ready &&
    settings.queryCatchUpBatches > 0;
  if (!isSyncable) return null;
  const isDue = await engine.hasChangesDue(index.id, settings.syncMaxAttempts);
  if (!isDue) return null;
  return runSync(run, index.id, catchUpSyncPlanOf(settings));
}

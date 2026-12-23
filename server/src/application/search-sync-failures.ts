import {
  EMBEDDING_FAILURE,
  type EmbeddingFailure,
  SEARCH_SOURCE_READ_FAILURE,
  type SearchSettingsDocument,
  type SearchSourceReadFailure,
} from "../constants";
import { EmbeddingProviderError } from "../embeddings/embedding-provider";
import type { SearchChange, SearchIndex } from "./search-index";
import type {
  SearchEmbedderHandle,
  SearchSourceRead,
  SearchSourceRow,
} from "./search-source-documents";

/** How a sync reads the rows of changed keys as the source table's owner: the rows still there, a key whose row is gone answering none. A failed read throws `SourceRowsUnreadable` (`sourceReadFailureOf` in `./adapters`). */
export interface SearchSourceRows {
  rowsOf(
    read: SearchSourceRead,
    keys: readonly string[],
  ): Promise<readonly SearchSourceRow[]>;
}

/** A read of source rows that failed: its SQLSTATE alone, and its kind (`SEARCH_SOURCE_READ_FAILURES`). */
export class SourceRowsUnreadable extends Error {
  constructor(
    readonly sqlState: string | null,
    readonly kind: SearchSourceReadFailure,
  ) {
    super("the source rows could not be read");
    this.name = "SourceRowsUnreadable";
  }
}

/** One sync's engine, rows, settings, the index's source and embedder, and where a failed read is told. */
export interface SyncBatch {
  readonly engine: SearchIndex;
  readonly rows: SearchSourceRows;
  readonly settings: SearchSettingsDocument;
  readonly read: SearchSourceRead;
  readonly embedder: SearchEmbedderHandle | null;
  onReadFailed(sqlState: string | null): void;
}

/** A change one row failed alone, judged once its claimed batch knows whether the same work worked for another row. */
export interface HeldChange {
  readonly change: SearchChange;
  readonly failure: EmbeddingFailure;
}

/** What one claimed batch learnt: whether a read returned a row, whether an input went to the provider and came back embedded, and the changes held for judgement. */
export interface ClaimScope {
  hasRead: boolean;
  hasEmbedded: boolean;
  readonly held: HeldChange[];
}

/** What one sync call has spent: why the provider takes nothing more in this call (`null` while it answers), its deadline, the halvings it may still make, whether a read stopped by its limits may be halved, and the claimed batch it works on. */
export interface SyncCall {
  providerFailure: EmbeddingFailure | null;
  readonly deadlineAt: number;
  splitsLeft: number;
  readonly narrowsStatementLimits: boolean;
  claim: ClaimScope;
  now(): Date;
}

/** What some changes did: rows done, failures counted, and whether the call stops (a provider outage, a read that failed whole, the deadline). */
export interface BatchOutcome {
  readonly synced: number;
  readonly failed: number;
  readonly isStopped: boolean;
}

export const NOTHING_DONE: BatchOutcome = {
  synced: 0,
  failed: 0,
  isStopped: false,
};

/** The changes left claimed and uncharged, their lease freeing them for a later call. */
export const LEFT_FOR_LEASE: BatchOutcome = {
  ...NOTHING_DONE,
  isStopped: true,
};

export function newClaimScope(): ClaimScope {
  return { hasRead: false, hasEmbedded: false, held: [] };
}

export function sumOf(left: BatchOutcome, right: BatchOutcome): BatchOutcome {
  return {
    synced: left.synced + right.synced,
    failed: left.failed + right.failed,
    isStopped: left.isStopped || right.isStopped,
  };
}

export function isPastDeadline(call: SyncCall): boolean {
  return call.now().getTime() >= call.deadlineAt;
}

export function canSplit(call: SyncCall): boolean {
  return call.splitsLeft > 0 && !isPastDeadline(call);
}

/** The rows of `keys`; a read that returned a row ran the owner's policy on real data, so it counts as one that worked (a read of deleted keys alone does not). */
export async function rowsReadFor(
  batch: SyncBatch,
  call: SyncCall,
  keys: readonly string[],
): Promise<readonly SearchSourceRow[]> {
  try {
    const rows = await batch.rows.rowsOf(batch.read, keys);
    if (rows.length) call.claim.hasRead = true;
    return rows;
  } catch (error) {
    const failure =
      error instanceof SourceRowsUnreadable
        ? error
        : new SourceRowsUnreadable(null, SEARCH_SOURCE_READ_FAILURE.wholeRead);
    batch.onReadFailed(failure.sqlState);
    throw failure;
  }
}

function readFailureOf(
  error: SourceRowsUnreadable,
  call: SyncCall,
): EmbeddingFailure | null {
  const isRowData = error.kind === SEARCH_SOURCE_READ_FAILURE.rowData;
  const isNarrowedLimit =
    error.kind === SEARCH_SOURCE_READ_FAILURE.statementLimit &&
    call.narrowsStatementLimits;
  return isRowData || isNarrowedLimit ? EMBEDDING_FAILURE.rowUnreadable : null;
}

/** A failure one row may cause alone: the provider refusing one input, an error on one row's data, or (where the call narrows them) a read one slow row stopped. `null` for one the whole batch shares. */
export function rowFailureOf(
  error: unknown,
  call: SyncCall,
): EmbeddingFailure | null {
  if (error instanceof SourceRowsUnreadable) return readFailureOf(error, call);
  const isRejected =
    error instanceof EmbeddingProviderError &&
    error.failure === EMBEDDING_FAILURE.rejected;
  return isRejected ? EMBEDDING_FAILURE.rejected : null;
}

/** How changes fail: why, and whether for good (no retry can fix it). */
export interface Failure {
  readonly failure: EmbeddingFailure;
  readonly isFinal: boolean;
}

export async function failWith(
  batch: SyncBatch,
  id: string,
  changes: readonly SearchChange[],
  { failure, isFinal }: Failure,
): Promise<number> {
  if (!changes.length) return 0;
  const { settings } = batch;
  await batch.engine.failChanges(id, {
    changes,
    failure,
    baseSeconds: settings.syncRetryBaseSeconds,
    maxSeconds: settings.syncRetryMaxSeconds,
    finalAttempts: isFinal ? settings.syncMaxAttempts : null,
  });
  return changes.length;
}

/** Why changes are left, when they are due again (`null` once their lease ends), and whether the provider was asked about them. */
export interface Leaving {
  readonly failure: EmbeddingFailure;
  readonly retryInSeconds: number | null;
  readonly wasAsked: boolean;
}

/** Changes left with why, no try charged, so a stalled batch shows in the sync state. */
export async function leftWith(
  batch: SyncBatch,
  id: string,
  changes: readonly SearchChange[],
  leaving: Leaving,
): Promise<BatchOutcome> {
  if (changes.length) {
    await batch.engine.markChanges(id, { changes, ...leaving });
  }
  return LEFT_FOR_LEASE;
}

/**
 * A failure the whole batch shares. A read that failed whole (the
 * database, the table, a time limit the call does not narrow) charges no
 * row: the batch is marked `source_unavailable`, left for its lease, and
 * the call stops. Anything else is not ours to hold.
 */
export async function failedWhole(
  batch: SyncBatch,
  id: string,
  changes: readonly SearchChange[],
  error: unknown,
): Promise<BatchOutcome> {
  if (!(error instanceof SourceRowsUnreadable)) throw error;
  const failure = EMBEDDING_FAILURE.sourceUnavailable;
  const leaving = { failure, retryInSeconds: null, wasAsked: false };
  return leftWith(batch, id, changes, leaving);
}

/** Whether the provider refused every input of the claimed batch. */
function isRefusedWhole({ hasEmbedded, held }: ClaimScope): boolean {
  if (hasEmbedded) return false;
  return held.some(({ failure }) => failure === EMBEDDING_FAILURE.rejected);
}

function isJudged(claim: ClaimScope, { failure }: HeldChange): boolean {
  if (failure === EMBEDDING_FAILURE.rejected) return claim.hasEmbedded;
  return claim.hasRead;
}

/**
 * The changes one row failed alone, judged at the end of their claimed
 * batch: a rejected input fails for good, an unreadable row is tried again
 * later, each only when the same work worked for another row of that batch
 * (so a provider refusing every input, or a database failing every read,
 * charges no one). The rest are marked and stay claimed until their lease
 * frees them, and a provider that refused every input is asked nothing more
 * in this call.
 */
export async function settleHeld(
  batch: SyncBatch,
  call: SyncCall,
  id: string,
): Promise<number> {
  const { claim } = call;
  if (isRefusedWhole(claim)) call.providerFailure = EMBEDDING_FAILURE.rejected;
  let failed = 0;
  for (const held of claim.held) {
    if (!isJudged(claim, held)) {
      const { failure } = held;
      const wasAsked = failure === EMBEDDING_FAILURE.rejected;
      const leaving = { failure, retryInSeconds: null, wasAsked };
      await leftWith(batch, id, [held.change], leaving);
      continue;
    }
    const isFinal = held.failure === EMBEDDING_FAILURE.rejected;
    const failure = { failure: held.failure, isFinal };
    failed += await failWith(batch, id, [held.change], failure);
  }
  return failed;
}

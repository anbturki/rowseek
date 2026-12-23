import {
  EMBEDDING_FAILURE,
  SEARCH_INDEX_STATUS,
  type SearchSettingsDocument,
} from "../constants";
import { EmbeddingProviderError } from "../embeddings/embedding-provider";
import type {
  SearchBackfillBatch,
  SearchIndex,
  SearchIndexRecord,
} from "./search-index";
import type { SearchRows } from "./search-ports";
import { isDocumentKeyKept } from "./search-rules";
import type {
  SearchEmbedderHandle,
  SearchSourceRead,
  SearchSourceRow,
} from "./search-source-documents";
import {
  documentOf,
  embeddedDocuments,
  readOf,
  textBytesOf,
} from "./search-source-documents";

/** The longest start of `rows` one write takes: within `maxBatchTextBytes`, at least one. */
function fittingPrefix(
  rows: readonly SearchSourceRow[],
  settings: SearchSettingsDocument,
): readonly SearchSourceRow[] {
  let bytes = 0;
  for (const [at, row] of rows.entries()) {
    bytes += textBytesOf(documentOf(row, settings));
    if (bytes > settings.maxBatchTextBytes && at > 0) return rows.slice(0, at);
  }
  return rows;
}

/** One write's rows: an index that embeds them takes no more than one provider call does. */
function batchSizeOf(
  settings: SearchSettingsDocument,
  embedder: SearchEmbedderHandle | null,
): number {
  const size = Math.min(
    settings.backfillBatchSize,
    settings.maxDocumentsPerWrite,
  );
  return embedder === null ? size : Math.min(size, settings.syncBatchSize);
}

type BatchDocuments = Pick<SearchBackfillBatch, "documents" | "withoutVector">;

function isRejected(error: unknown): boolean {
  return (
    error instanceof EmbeddingProviderError &&
    error.failure === EMBEDDING_FAILURE.rejected
  );
}

/** One input the provider refuses fails its whole call, so that batch is written as text and the sync, which narrows a refusal to its row, makes the vectors. */
async function documentsOf(
  rows: readonly SearchSourceRow[],
  run: BackfillRun,
  embedder: SearchEmbedderHandle | null,
): Promise<BatchDocuments> {
  const texts = rows.map((row) => documentOf(row, run.settings));
  if (embedder === null) return { documents: texts, withoutVector: [] };
  try {
    const documents = await embeddedDocuments(rows, embedder, run.settings);
    return { documents, withoutVector: [] };
  } catch (error) {
    if (!isRejected(error)) throw error;
    return { documents: texts, withoutVector: texts.map(({ key }) => key) };
  }
}

/** One batch read from the source after the index's last key: as many rows as one write takes, a row whose key no document takes left out so the backfill moves past it; the last when the table had no more. */
async function nextBatch(
  run: BackfillRun,
  read: SearchSourceRead,
  index: SearchIndexRecord,
  embedder: SearchEmbedderHandle | null,
): Promise<SearchBackfillBatch> {
  const limit = batchSizeOf(run.settings, embedder);
  const { run: backfillRun, after: from } = index.backfill;
  const rows = await run.rows.rowsAfter(read, { after: from, limit });
  const kept = fittingPrefix(rows, run.settings);
  const keyed = kept.filter(({ key }) => isDocumentKeyKept(key));
  const made = await documentsOf(keyed, run, embedder);
  const isWhole = kept.length === rows.length;
  const after = kept.at(-1)?.key ?? from;
  const isLast = isWhole && rows.length < limit;
  return { run: backfillRun, from, after, ...made, isLast };
}

export interface BackfillRun {
  readonly engine: SearchIndex;
  readonly rows: SearchRows;
  readonly settings: SearchSettingsDocument;
  embedderOf(index: SearchIndexRecord): Promise<SearchEmbedderHandle | null>;
}

/** Where one backfill call left the index, the rows it wrote, and whether it was this call that wrote the table's last row. */
export interface BackfillOutcome {
  readonly index: SearchIndexRecord;
  readonly rows: number;
  readonly becameReady: boolean;
}

/**
 * Up to `backfillBatchesPerCall` batches of an index's backfill: each reads the rows after the last key written as
 * the owner, embeds them where the index makes its own vectors, then
 * writes their documents and moves the backfill on in one engine
 * transaction, fenced by where it read. Stops once the index is no longer
 * `backfilling`; answers where it stands.
 */
export async function runBackfill(
  run: BackfillRun,
  id: string,
): Promise<BackfillOutcome> {
  let index = await run.engine.getIndex(id);
  let rows = 0;
  const read = readOf(index);
  const isBackfilling = index.status === SEARCH_INDEX_STATUS.backfilling;
  if (!isBackfilling) {
    return { index, rows, becameReady: false };
  }
  const embedder = await run.embedderOf(index);
  for (let at = 0; at < run.settings.backfillBatchesPerCall; at += 1) {
    if (index.status !== SEARCH_INDEX_STATUS.backfilling) break;
    const batch = await nextBatch(run, read, index, embedder);
    index = await run.engine.advanceBackfill(id, batch);
    rows += batch.documents.length;
  }
  const becameReady = index.status === SEARCH_INDEX_STATUS.ready;
  return { index, rows, becameReady };
}

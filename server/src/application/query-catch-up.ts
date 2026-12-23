import type { SearchSettingsDocument } from "../constants";
import { AppError } from "../errors";
import type { SearchIndex, SearchIndexRecord } from "./search-index";
import type { SearchEmbedders, SearchRows } from "./search-ports";
import { catchUpBeforeQuery } from "./search-source-sync";

/** Where a catch-up tells what the query went on without: a refusal by its code, a failed source read by its SQLSTATE alone. */
export interface CatchUpNotices {
  onSkipped(code: string): void;
  onReadFailed(sqlState: string | null): void;
}

export interface CatchUpRun {
  readonly engine: SearchIndex;
  readonly rows: SearchRows;
  readonly settings: SearchSettingsDocument;
  readonly embedders: SearchEmbedders;
  readonly notices: CatchUpNotices;
  now(): Date;
}

/**
 * Before a query, a bounded sync of the index's changed rows, so a row
 * written just before is found. A refusal never fails the query: it answers
 * on the documents as they stand, and the background sync tries again.
 */
export async function catchUp(
  run: CatchUpRun,
  index: SearchIndexRecord,
): Promise<void> {
  const { engine, rows, settings, now } = run;
  const embedderOf = () => run.embedders.embedderFor(index);
  const { onReadFailed, onSkipped } = run.notices;
  try {
    await catchUpBeforeQuery(
      { engine, rows, settings, embedderOf, now, onReadFailed },
      index,
    );
  } catch (error) {
    if (!(error instanceof AppError)) throw error;
    onSkipped(error.code);
  }
}

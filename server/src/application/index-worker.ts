import { SEARCH_INDEX_STATUS, type SearchSettingsDocument } from "../constants";
import { runBackfill } from "./search-backfill";
import type { SearchIndex, SearchIndexRecord } from "./search-index";
import type { SearchEmbedders, SearchRows } from "./search-ports";
import { runSync } from "./search-source-sync";
import { backgroundSyncPlanOf } from "./search-sync-plans";

export interface IndexWorkerDeps {
  readonly engine: SearchIndex;
  readonly rows: SearchRows;
  readonly embedders: SearchEmbedders;
  readonly settings: SearchSettingsDocument;
  /** The wait between two rounds that found nothing to do. */
  readonly idleMs: number;
  now(): Date;
  onReadFailed(sqlState: string | null): void;
  onIndexFailed(indexId: string, error: unknown): void;
  onRoundFailed(error: unknown): void;
}

const RETRY_BASE_MS = 1_000;
const RETRY_MAX_MS = 60_000;

interface Hold {
  readonly failures: number;
  readonly until: number;
}

function heldAfter(hold: Hold | undefined, now: number): Hold {
  const failures = (hold?.failures ?? 0) + 1;
  const wait = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** (failures - 1));
  return { failures, until: now + wait };
}

/** One bounded piece of an index's work: `true` where there may be more. */
async function advance(
  deps: IndexWorkerDeps,
  index: SearchIndexRecord,
): Promise<boolean> {
  const { engine, rows, settings, embedders } = deps;
  const embedderOf = (each: SearchIndexRecord) => embedders.embedderFor(each);
  if (index.status === SEARCH_INDEX_STATUS.backfilling) {
    await runBackfill({ engine, rows, settings, embedderOf }, index.id);
    return true;
  }
  if (index.status !== SEARCH_INDEX_STATUS.ready) return false;
  const { syncMaxAttempts } = settings;
  if (!(await engine.hasChangesDue(index.id, syncMaxAttempts))) return false;
  const { now, onReadFailed } = deps;
  const done = await runSync(
    { engine, rows, settings, embedderOf, now, onReadFailed },
    index.id,
    backgroundSyncPlanOf(settings),
  );
  return done.synced > 0;
}

/** A wait of `ms` that `wake` ends early; a wake with no wait under way ends the next one. */
function createPause() {
  let isWoken = false;
  let finish: (() => void) | null = null;
  return {
    wait(ms: number): Promise<void> {
      if (isWoken) {
        isWoken = false;
        return Promise.resolve();
      }
      return new Promise((resolve) => {
        const timer = setTimeout(() => finish?.(), ms);
        finish = () => {
          clearTimeout(timer);
          finish = null;
          resolve();
        };
      });
    },
    wake(): void {
      if (finish === null) isWoken = true;
      else finish();
    },
  };
}

/** Fills new indexes from their tables and applies changed rows, one index after another. Replicas may each run one: batches are fenced in the database. */
export function createIndexWorker(deps: IndexWorkerDeps) {
  const { engine } = deps;
  const holds = new Map<string, Hold>();
  const stop = new AbortController();
  const pause = createPause();

  async function attempt(index: SearchIndexRecord): Promise<boolean> {
    const now = deps.now().getTime();
    const hold = holds.get(index.id);
    if (hold !== undefined && hold.until > now) return false;
    try {
      const isBusy = await advance(deps, index);
      holds.delete(index.id);
      return isBusy;
    } catch (error) {
      holds.set(index.id, heldAfter(hold, now));
      deps.onIndexFailed(index.id, error);
      return false;
    }
  }

  async function round(): Promise<boolean> {
    let isBusy = false;
    let cursor: string | null = null;
    do {
      const page = await engine.listIndexes({ limit: null, cursor });
      for (const index of page.data) {
        if (stop.signal.aborted) return false;
        isBusy = (await attempt(index)) || isBusy;
      }
      cursor = page.nextCursor;
    } while (cursor !== null);
    return isBusy;
  }

  async function run(): Promise<void> {
    while (!stop.signal.aborted) {
      const isBusy = await round().catch((error: unknown) => {
        deps.onRoundFailed(error);
        return false;
      });
      if (!isBusy && !stop.signal.aborted) await pause.wait(deps.idleMs);
    }
  }

  const running = run();
  return {
    /** Starts the next round now: an index was made or emptied. */
    wake: pause.wake,
    async close(): Promise<void> {
      stop.abort();
      pause.wake();
      await running;
    },
  };
}

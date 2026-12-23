import type { SearchCaller } from "./search-caller";
import type {
  SearchHit,
  SearchIndex,
  SearchQuery,
  SearchResultPage,
  SearchSource,
} from "./search-index";
import type { SearchRow, SearchRows } from "./search-ports";

/** One hit with the row it names, as the caller reads it. */
export interface SearchRowHit extends SearchHit {
  readonly row: SearchRow;
}

/** How far one query reads the engine to find rows its caller may read: at most `maxScanned` hits, the first read of at least `batchHits`, at most `maxEngineReads` reads. */
export interface ScanBounds {
  readonly maxScanned: number;
  readonly batchHits: number;
  readonly maxEngineReads: number;
}

/** What one query has read so far, shared by every read it makes. */
export interface Scan {
  scanned: number;
  reads: number;
}

/** One ranking read for one caller: the query without its page, the table its rows come from, the columns the caller reads (read once a query) and the scan it spends. */
export interface VisibleRead {
  readonly engine: SearchIndex;
  readonly rows: SearchRows;
  readonly indexId: string;
  readonly caller: SearchCaller;
  readonly query: Omit<SearchQuery, "cursor" | "limit">;
  readonly source: SearchSource;
  readonly columns: readonly string[];
  readonly bounds: ScanBounds;
  readonly scan: Scan;
}

/** Visible hits in rank order, each hit's engine position, and where the scan stands: `isEnd` once the engine had no more, else `after`, the position to go on from. */
export interface Collected {
  readonly hits: readonly SearchRowHit[];
  readonly positions: readonly string[];
  readonly isEnd: boolean;
  readonly after: string | null;
}

/** A page of hits the caller may read, and the engine position after it; `null` only at the end of the matches. */
export interface VisiblePage {
  readonly data: readonly SearchRowHit[];
  readonly after: string | null;
}

function isSpent({ scan, bounds }: VisibleRead): boolean {
  const isScanned = scan.scanned >= bounds.maxScanned;
  return isScanned || scan.reads >= bounds.maxEngineReads;
}

/** The engine ranks every match again on each read, so a caller the first read did not satisfy gets the rest of the scan in the next. */
function batchSizeOf({ bounds, scan }: VisibleRead, wanted: number): number {
  const left = bounds.maxScanned - scan.scanned;
  if (scan.reads > 0) return left;
  return Math.min(Math.max(wanted, bounds.batchHits), left);
}

async function rowsOf(
  read: VisibleRead,
  hits: readonly SearchHit[],
): Promise<ReadonlyMap<string, SearchRow>> {
  const { source } = read;
  const keys = hits.map(({ key }) => key);
  return read.rows.readAs(read.caller, source, keys, read.columns);
}

/** The rows a caller under row level security may be answered for this page: its owner, who reads every row at any time, needs no second look. */
async function currentRowsOf(
  read: VisibleRead,
  { readAt }: SearchResultPage,
  rows: ReadonlyMap<string, SearchRow>,
): Promise<ReadonlyMap<string, SearchRow>> {
  if (read.caller.role === null || !rows.size) return rows;
  const { mode } = read.query;
  const keys = [...rows.keys()];
  const hits = { keys, readAt, mode };
  const current = await read.engine.currentKeys(read.indexId, hits);
  return new Map([...rows].filter(([key]) => current.has(key)));
}

async function engineRead(
  read: VisibleRead,
  after: string | null,
  size: number,
) {
  read.scan.reads += 1;
  const page = await read.engine.query(read.indexId, {
    ...read.query,
    limit: size,
    cursor: after,
    positions: true,
  });
  read.scan.scanned += page.data.length;
  const { positions } = page;
  if (positions === undefined) {
    throw new TypeError("the engine answered no positions");
  }
  const rows = await rowsOf(read, page.data);
  return { page, positions, rows: await currentRowsOf(read, page, rows) };
}

/**
 * Up to `wanted` hits the caller may read, from `first` on, in the
 * engine's order: the engine read in batches,
 * each batch's rows read back as the caller once, so row
 * level security decides. Stops at `wanted`, at the end of the matches, or
 * when the scan's bounds are spent, saying which.
 */
export async function collectVisible(
  read: VisibleRead,
  first: string | null,
  wanted: number,
): Promise<Collected> {
  const hits: SearchRowHit[] = [];
  const positions: string[] = [];
  let after = first;
  while (!isSpent(read)) {
    const size = batchSizeOf(read, wanted - hits.length);
    const batch = await engineRead(read, after, size);
    for (const [at, hit] of batch.page.data.entries()) {
      const row = batch.rows.get(hit.key);
      const position = batch.positions[at] ?? null;
      if (row === undefined || position === null) continue;
      hits.push({ ...hit, row });
      positions.push(position);
      if (hits.length === wanted) {
        return { hits, positions, isEnd: false, after: position };
      }
    }
    if (batch.page.nextCursor === null) {
      return { hits, positions, isEnd: true, after: null };
    }
    after = batch.page.nextCursor;
  }
  return { hits, positions, isEnd: false, after };
}

/**
 * One page of hits the caller may read: `limit + 1` collected, so a cursor
 * goes on after the last shown only when a visible hit follows it. A scan
 * whose bounds are spent first answers what it found with a cursor at
 * where it stopped, so the list never ends before the matches do, and a
 * page's size and cursor count only rows the caller reads.
 */
export async function readVisiblePage(
  read: VisibleRead,
  first: string | null,
  limit: number,
): Promise<VisiblePage> {
  const got = await collectVisible(read, first, limit + 1);
  const data = got.hits.slice(0, limit);
  if (got.hits.length > limit) {
    return { data, after: got.positions[limit - 1] ?? null };
  }
  return { data, after: got.isEnd ? null : got.after };
}

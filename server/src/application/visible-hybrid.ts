import { SEARCH_MODE } from "../constants";
import { type FusedRank, fuseRankings } from "./search-fusion";
import {
  collectVisible,
  type ScanBounds,
  type SearchRowHit,
  type VisibleRead,
} from "./visible-page";

/** One hybrid page ranked over visible hits, and the offset of the next; `null` at the end of the fused list. */
export interface FusedPage {
  readonly data: readonly SearchRowHit[];
  readonly nextOffset: number | null;
}

/** What a hybrid page fuses: each ranking's best `candidates` visible hits, its rank constant, and the page asked for. */
export interface FusedRead {
  readonly read: VisibleRead;
  readonly candidates: number;
  readonly rankConstant: number;
  readonly offset: number;
  readonly limit: number;
}

function byKey(
  hits: readonly SearchRowHit[],
): ReadonlyMap<string, SearchRowHit> {
  return new Map(hits.map((hit) => [hit.key, hit]));
}

/** A hybrid query reads two rankings. */
const RANKINGS = 2;

/** Each ranking's share of the query's scan: half its hits and half its reads (at least one), so hidden matches of one ranking never spend the other's. */
function shareOf(bounds: ScanBounds): ScanBounds {
  return {
    maxScanned: Math.max(1, Math.floor(bounds.maxScanned / RANKINGS)),
    batchHits: bounds.batchHits,
    maxEngineReads: Math.max(1, Math.floor(bounds.maxEngineReads / RANKINGS)),
  };
}

/** One ranking's best visible hits on a scan of its own; its pool ends where its share of the scan does. */
async function rankingOf(
  read: VisibleRead,
  query: VisibleRead["query"],
  candidates: number,
): Promise<readonly SearchRowHit[]> {
  const bounds = shareOf(read.bounds);
  const own = { ...read, query, bounds, scan: { scanned: 0, reads: 0 } };
  const wanted = Math.min(candidates, bounds.maxScanned);
  return (await collectVisible(own, null, wanted)).hits;
}

/** The keyword ranking with no typo fallback (a hybrid query's keyword part never falls back) and the vector ranking, each over the hits the caller reads. */
async function rankingsOf(fused: FusedRead) {
  const { read, candidates } = fused;
  const keywordQuery = {
    ...read.query,
    mode: SEARCH_MODE.keyword,
    vector: null,
    maxDistance: null,
    typoTolerance: false,
  };
  const vectorQuery = {
    ...read.query,
    mode: SEARCH_MODE.vector,
    highlight: false,
  };
  const keyword = await rankingOf(read, keywordQuery, candidates);
  const vector = await rankingOf(read, vectorQuery, candidates);
  return { keyword, vector };
}

function hitOf(
  rank: FusedRank,
  keyword: ReadonlyMap<string, SearchRowHit>,
  vector: ReadonlyMap<string, SearchRowHit>,
  wantsHighlight: boolean,
): SearchRowHit | null {
  const fromKeyword = keyword.get(rank.key);
  const fromVector = vector.get(rank.key);
  const found = fromKeyword ?? fromVector;
  if (found === undefined) return null;
  const hit = {
    key: rank.key,
    score: rank.score,
    distance: fromVector?.distance ?? null,
    row: found.row,
  };
  if (!wantsHighlight) return hit;
  return { ...hit, highlight: fromKeyword?.highlight ?? [] };
}

/**
 * A hybrid page for a caller under row level security: each ranking reads only the hits the caller may read, ranks
 * them 1, 2, 3 among themselves, and `fuseRankings` (the one fusion the
 * engine's own hybrid pages use) fuses them, so a hit's score and place
 * count no row the caller may not read. Each ranking scans on its own
 * half of the query's bounds, and the fused list, paged by offset, ends
 * where they do.
 */
export async function readVisibleHybrid(fused: FusedRead): Promise<FusedPage> {
  const { keyword, vector } = await rankingsOf(fused);
  const rankings = {
    keyword: keyword.map(({ key }) => key),
    vector: vector.map(({ key }) => key),
  };
  const ranks = fuseRankings(rankings, fused.rankConstant);
  const end = fused.offset + fused.limit;
  const keywordHits = byKey(keyword);
  const vectorHits = byKey(vector);
  const wantsHighlight = fused.read.query.highlight === true;
  const data = ranks
    .slice(fused.offset, end)
    .map((rank) => hitOf(rank, keywordHits, vectorHits, wantsHighlight))
    .filter((hit): hit is SearchRowHit => hit !== null);
  return { data, nextOffset: end < ranks.length ? end : null };
}

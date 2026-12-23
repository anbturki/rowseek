import {
  compareFused,
  type FusedRank,
  fuseRankings,
  hybridCandidatesOf,
} from "../application/search-fusion";
import type {
  SearchHit,
  SearchQuery,
  SearchResultPage,
} from "../application/search-index";
import { requireReady } from "../application/search-index-rules";
import { requireQuery } from "../application/search-rules";
import { SEARCH_MODE, type SearchMode } from "../constants";
import { throwAppError } from "../errors";
import { decodeCursor, type SearchCursor } from "./postgres-search-cursor";
import type { SearchSql } from "./postgres-search-database";
import { readAtOf, SqlParams } from "./postgres-search-documents";
import { withHighlights } from "./postgres-search-highlight";
import { keywordRanked } from "./postgres-search-keyword";
import {
  belowSql,
  depthOf,
  keywordReadOf,
  type PageRead,
  pageOf,
  type QueryContext,
  type RankedHit,
} from "./postgres-search-pages";
import { scoreOfDistance } from "./postgres-search-tables";
import { typoOnlyPage, typoPage } from "./postgres-search-typo";
import {
  setScanBreadth,
  type VectorRead,
  vectorSelect,
} from "./postgres-search-vector";

async function keywordPage(sql: SearchSql, read: PageRead) {
  if (read.query.typoOnly === true) return typoOnlyPage(sql, read);
  const params = new SqlParams();
  const ranked = keywordRanked(keywordReadOf(read), params);
  const below = belowSql(read.after, params);
  const rows = await sql.query(
    `select r.key, r.score, r.rank from (${ranked}) r where ${below}
     order by r.score desc, r.key limit ${params.add(read.limit + 1)}`,
    params.values,
  );
  const hits = rows.map(([key, score, rank]): RankedHit => {
    const details = {
      keywordRank: Number(rank),
      keywordScore: Number(score),
      vectorRank: null,
      typoSimilarity: null,
    };
    const hit = {
      key: String(key),
      score: Number(score),
      distance: null,
      details,
    };
    return { hit, order: Number(score) };
  });
  return typoPage(sql, read, hits);
}

function vectorReadOf(read: PageRead, after: SearchCursor | null): VectorRead {
  const { index, extensions } = read.context;
  if (index.vector === null) throwAppError("search_query_invalid");
  if (extensions.vector === null) {
    throwAppError("search_capability_unavailable");
  }
  return {
    index,
    spec: index.vector,
    extension: extensions.vector,
    vector: read.query.vector ?? [],
    filters: read.query.filters ?? [],
    maxDistance: read.query.maxDistance ?? null,
    after,
  };
}

async function vectorPage(sql: SearchSql, read: PageRead) {
  const vectorRead = vectorReadOf(read, read.after);
  const rows = read.limit + 1;
  await setScanBreadth(sql, read.context.settings, rows);
  const params = new SqlParams();
  const select = vectorSelect(vectorRead, rows, params);
  const found = await sql.query(
    `select v.key, v.distance from (${select}) v order by v.distance, v.key`,
    params.values,
  );
  const depth = depthOf(read);
  const ranked = found.map(([key, distance], at): RankedHit => {
    const details = {
      keywordRank: null,
      keywordScore: null,
      vectorRank: depth + at + 1,
      typoSimilarity: null,
    };
    const score = scoreOfDistance(vectorRead.spec.metric, Number(distance));
    const hit = {
      key: String(key),
      score,
      distance: Number(distance),
      details,
    };
    return { hit, order: Number(distance) };
  });
  return pageOf(read, ranked);
}

/** The keyword ranking's best `candidates` keys and their scores, best first. */
async function keywordCandidates(
  sql: SearchSql,
  read: PageRead,
  candidates: number,
): Promise<ReadonlyMap<string, number>> {
  const params = new SqlParams();
  const ranked = keywordRanked(keywordReadOf(read), params);
  const rows = await sql.query(
    `select r.key, r.score from (${ranked}) r
     where r.rank operator(pg_catalog.<=) ${params.add(candidates)} order by r.rank`,
    params.values,
  );
  return new Map(rows.map(([key, score]) => [String(key), Number(score)]));
}

/** The vector ranking's nearest `candidates` keys and their distances, nearest first. */
async function vectorCandidates(
  sql: SearchSql,
  read: PageRead,
  candidates: number,
): Promise<ReadonlyMap<string, number>> {
  const params = new SqlParams();
  const nearest = vectorSelect(vectorReadOf(read, null), candidates, params);
  const rows = await sql.query(
    `select v.key, v.distance from (${nearest}) v order by v.distance, v.key`,
    params.values,
  );
  return new Map(
    rows.map(([key, distance]) => [String(key), Number(distance)]),
  );
}

function isAfter(fused: FusedRank, after: SearchCursor | null): boolean {
  if (after === null) return true;
  const last = {
    key: after.key,
    score: after.value,
    keywordRank: null,
    vectorRank: null,
  };
  return compareFused(fused, last) > 0;
}

/** Both rankings' best candidates fused by `fuseRankings`, the one fusion every hybrid page uses, then paged after the cursor. */
async function hybridPage(sql: SearchSql, read: PageRead) {
  const { settings } = read.context;
  const candidates = hybridCandidatesOf(settings);
  await setScanBreadth(sql, settings, candidates);
  const scores = await keywordCandidates(sql, read, candidates);
  const distances = await vectorCandidates(sql, read, candidates);
  const rankings = {
    keyword: [...scores.keys()],
    vector: [...distances.keys()],
  };
  const fused = fuseRankings(rankings, settings.hybridRankConstant);
  const following = fused.filter((each) => isAfter(each, read.after));
  const ranked = following.slice(0, read.limit + 1).map((each): RankedHit => {
    const details = {
      keywordRank: each.keywordRank,
      keywordScore: scores.get(each.key) ?? null,
      vectorRank: each.vectorRank,
      typoSimilarity: null,
    };
    const distance = distances.get(each.key) ?? null;
    const hit = { key: each.key, score: each.score, distance, details };
    return { hit, order: each.score };
  });
  return pageOf(read, ranked);
}

const PAGE_OF_MODE = {
  [SEARCH_MODE.keyword]: keywordPage,
  [SEARCH_MODE.vector]: vectorPage,
  [SEARCH_MODE.hybrid]: hybridPage,
} as const satisfies Record<
  SearchMode,
  (sql: SearchSql, read: PageRead) => Promise<SearchResultPage>
>;

/** A hit only the vector ranking found matched no word of the text: nothing to mark, as a hybrid page ranked over a caller's visible rows answers it. */
function isVectorOnly(hit: SearchHit): boolean {
  const keywordRank = hit.details?.keywordRank ?? null;
  const vectorRank = hit.details?.vectorRank ?? null;
  return keywordRank === null && vectorRank !== null;
}

async function highlightedOf(
  sql: SearchSql,
  read: PageRead,
  hits: readonly SearchHit[],
): Promise<readonly SearchHit[]> {
  const matched = hits.filter((hit) => !isVectorOnly(hit));
  const marked = await withHighlights(sql, keywordReadOf(read), matched);
  const byKey = new Map(marked.map((hit) => [hit.key, hit]));
  return hits.map((hit) => byKey.get(hit.key) ?? { ...hit, highlight: [] });
}

function withoutDetails(hit: SearchHit): SearchHit {
  const { details: _details, ...rest } = hit;
  return rest;
}

/** One query on one index read in the same transaction: checked against it and the settings, ranked by its mode, one page at a time. */
export async function runQuery(
  sql: SearchSql,
  context: QueryContext,
  query: SearchQuery,
): Promise<SearchResultPage> {
  const index = requireReady(context.index);
  const limit = requireQuery(index, query, context.settings);
  const after = decodeCursor(query.mode, query.cursor);
  const readAt = await readAtOf(sql);
  const read: PageRead = { context, query, limit, after, readAt };
  const page = await PAGE_OF_MODE[query.mode](sql, read);
  const isTextual = query.mode !== SEARCH_MODE.vector;
  const wantsHighlights = query.highlight === true && isTextual;
  let hits = page.data;
  if (wantsHighlights) {
    hits = await highlightedOf(sql, read, hits);
  }
  const shown = query.explain === true ? hits : hits.map(withoutDetails);
  return { ...page, data: shown };
}

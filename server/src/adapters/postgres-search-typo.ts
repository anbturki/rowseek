import type { SearchResultPage } from "../application/search-index";
import type { SearchSql } from "./postgres-search-database";
import { SqlParams } from "./postgres-search-documents";
import { typoRanked } from "./postgres-search-keyword";
import {
  belowSql,
  keywordReadOf,
  type PageRead,
  pageOf,
  type RankedHit,
} from "./postgres-search-pages";

const PERCENT = 100;

function isTypoWanted(read: PageRead, hits: readonly RankedHit[]): boolean {
  const { extensions, settings } = read.context;
  const isFirstPage = read.after === null;
  const isAllowed = read.query.typoTolerance !== false;
  const isTooFew = hits.length < settings.typoFallbackMinHits;
  return isFirstPage && isAllowed && isTooFew && extensions.trigram !== null;
}

function typoHitOf([key, similarity]: readonly unknown[]): RankedHit {
  const score = Number(similarity);
  const details = {
    keywordRank: null,
    keywordScore: null,
    vectorRank: null,
    typoSimilarity: score,
  };
  return {
    hit: { key: String(key), score, distance: null, details },
    order: score,
  };
}

/** The rows spelt like the query's words, best first, after the cursor; `limit + 1` of them, so a page knows whether more follow. */
async function typoRows(
  sql: SearchSql,
  read: PageRead,
  rows: number,
): Promise<readonly RankedHit[]> {
  const trigram = read.context.extensions.trigram;
  if (trigram === null) return [];
  const threshold = read.context.settings.typoSimilarityPercent / PERCENT;
  await sql.query(
    "select pg_catalog.set_config('pg_trgm.word_similarity_threshold', $1, true)",
    [String(threshold)],
  );
  const params = new SqlParams();
  const ranked = typoRanked(keywordReadOf(read), trigram, params);
  const below = belowSql(read.after, params);
  const found = await sql.query(
    `select r.key, r.score from (${ranked}) r where ${below}
     order by r.score desc, r.key limit ${params.add(rows)}`,
    params.values,
  );
  return found.map(typoHitOf);
}

/**
 * A first keyword page with fewer matches than `typoFallbackMinHits`
 * answers the rows whose words are spelt like the query's instead, where
 * pg_trgm is usable; that page is the last. Otherwise the keyword page.
 */
export async function typoPage(
  sql: SearchSql,
  read: PageRead,
  hits: readonly RankedHit[],
): Promise<SearchResultPage> {
  if (!isTypoWanted(read, hits)) return pageOf(read, hits);
  const typo = await typoRows(sql, read, read.limit);
  if (!typo.length) return pageOf(read, hits);
  return { ...pageOf(read, typo), nextCursor: null };
}

/** Only the rows spelt like the query's words, paged by similarity then key; an empty page, its positions included, where pg_trgm is not usable. */
export async function typoOnlyPage(
  sql: SearchSql,
  read: PageRead,
): Promise<SearchResultPage> {
  return pageOf(read, await typoRows(sql, read, read.limit + 1));
}

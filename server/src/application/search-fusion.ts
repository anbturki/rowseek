import type { SearchSettingsDocument } from "../constants";

/** One key placed by reciprocal rank fusion, with where each ranking put it (`null` where it did not). */
export interface FusedRank {
  readonly key: string;
  readonly score: number;
  readonly keywordRank: number | null;
  readonly vectorRank: number | null;
}

/** Each ranking's keys, best first. */
export interface Rankings {
  readonly keyword: readonly string[];
  readonly vector: readonly string[];
}

/**
 * How many hits each ranking hands to a hybrid query: the setting, and
 * never fewer than one page of the largest size plus one, so the pool is
 * the same whatever `limit` a page asks for.
 */
export function hybridCandidatesOf(settings: SearchSettingsDocument): number {
  return Math.max(settings.hybridCandidates, settings.maxResultLimit + 1);
}

/** Higher score first, ties by key in code unit order: the one order every hybrid page and cursor follows. */
export function compareFused(left: FusedRank, right: FusedRank): number {
  if (left.score !== right.score) return right.score - left.score;
  if (left.key === right.key) return 0;
  return left.key < right.key ? -1 : 1;
}

function contributionOf(rank: number | null, rankConstant: number): number {
  return rank === null ? 0 : 1 / (rankConstant + rank);
}

function ranksOf(keys: readonly string[]): ReadonlyMap<string, number> {
  return new Map(keys.map((key, at) => [key, at + 1]));
}

/**
 * Reciprocal rank fusion, `1 / (k + rank)` per ranking (Supabase's hybrid
 * search guide; `k` 60 as OpenSearch and Elasticsearch), over the
 * keys each ranking placed, in `compareFused` order. A hybrid query fuses
 * here, whether it ranks every document or only the ones its caller reads.
 */
export function fuseRankings(
  rankings: Rankings,
  rankConstant: number,
): readonly FusedRank[] {
  const keyword = ranksOf(rankings.keyword);
  const vector = ranksOf(rankings.vector);
  const keys = new Set([...rankings.keyword, ...rankings.vector]);
  const fused = [...keys].map((key): FusedRank => {
    const keywordRank = keyword.get(key) ?? null;
    const vectorRank = vector.get(key) ?? null;
    const score =
      contributionOf(keywordRank, rankConstant) +
      contributionOf(vectorRank, rankConstant);
    return { key, score, keywordRank, vectorRank };
  });
  return fused.sort(compareFused);
}

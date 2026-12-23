import type {
  SearchFilter,
  SearchIndexRecord,
} from "../application/search-index";
import type {
  SearchKeywordScoreScaling,
  SearchSettingsDocument,
} from "../constants";
import {
  configurationOf,
  currentTextSql,
  type SqlParams,
} from "./postgres-search-documents";
import { splitExclusions } from "./postgres-search-exclusions";
import { filterSqlOf } from "./postgres-search-filters";
import type { InstalledExtension } from "./postgres-search-probe";
import { documentsTableOf } from "./postgres-search-tables";

/** What a keyword ranking reads: the index, its text and the query's options. */
export interface KeywordRead {
  readonly index: SearchIndexRecord;
  readonly settings: SearchSettingsDocument;
  readonly text: string;
  readonly prefix: boolean;
  readonly filters: readonly SearchFilter[];
}

/** A last word `to_tsquery` reads as one lexeme and nothing else: letters and digits only, so no operator of its syntax can reach it. */
const PLAIN_WORD = /^[\p{L}\p{N}]+$/u;
const QUOTE = '"';
const SPACE = /\s+/u;

/** The text before its last word and that word, where the word is plain and outside a quoted phrase; `null` otherwise. */
export function lastWordOf(
  text: string,
): { readonly head: string; readonly last: string } | null {
  const words = text.trim().split(SPACE);
  const last = words.at(-1) ?? "";
  const quotes = text.split(QUOTE).length - 1;
  const isOutsidePhrase = quotes % 2 === 0;
  if (!PLAIN_WORD.test(last) || !isOutsidePhrase) return null;
  return { head: words.slice(0, -1).join(" "), last };
}

/**
 * The text as a `tsquery` of the index's configuration: web-style syntax
 * (quotes, `or`, `-`), which never raises on raw input (PostgreSQL 18 docs,
 * 12.3.2), and with `prefix` the last plain word also matching the words it
 * begins (`:*`, 12.3.2). An empty part (stop words only) is ignored by `&&`.
 */
export function tsqueryOf(read: KeywordRead, params: SqlParams): string {
  const configuration = `${params.add(configurationOf(read.index))}::pg_catalog.regconfig`;
  const split = read.prefix ? lastWordOf(read.text) : null;
  if (split === null) {
    return `pg_catalog.websearch_to_tsquery(${configuration}, ${params.add(read.text)})`;
  }
  const head = `pg_catalog.websearch_to_tsquery(${configuration}, ${params.add(split.head)})`;
  const last = `pg_catalog.to_tsquery(${configuration}, ${params.add(`${split.last}:*`)})`;
  return `(${head} operator(pg_catalog.&&) ${last})`;
}

/** `ts_rank_cd`'s normalization of each mode (PostgreSQL 18 docs, 12.3.3): 0 leaves the rank as is, 32 divides it by itself plus one, 1 first divides it by one plus the log of the text's length. */
const NORMALIZATION_OF_SCALING = {
  none: 0,
  bounded: 32,
  length: 33,
} as const satisfies Record<SearchKeywordScoreScaling, number>;

/** Every match of the text that passes the filters, with its `ts_rank_cd` score and its rank, best first, ties by key. */
export function keywordRanked(read: KeywordRead, params: SqlParams): string {
  const query = tsqueryOf(read, params);
  const normalization = params.add(
    NORMALIZATION_OF_SCALING[read.settings.keywordScoreScaling],
  );
  const filters = filterSqlOf(read.index, read.filters, params);
  const current = currentTextSql(read.index, params);
  return `select m.key, m.score, pg_catalog.row_number() over (order by m.score desc, m.key) as rank
    from (select d.key, pg_catalog.ts_rank_cd(d.body, q.query, ${normalization}::pg_catalog.int4)::pg_catalog.float8 as score
      from ${documentsTableOf(read.index.id)} d, (select ${query} as query) q
      where d.body operator(pg_catalog.@@) q.query and ${filters} and ${current}) m`;
}

function excludedSql(
  index: SearchIndexRecord,
  excluded: string | null,
  params: SqlParams,
): string {
  if (excluded === null) return "true";
  const configuration = `${params.add(configurationOf(index))}::pg_catalog.regconfig`;
  return `not d.body operator(pg_catalog.@@) pg_catalog.websearch_to_tsquery(${configuration}, ${params.add(excluded)})`;
}

/**
 * Rows whose text holds a word like one of the query's, spelt a little
 * wrong: pg_trgm's `word_similarity` over the fields' text, at least the
 * session's `pg_trgm.word_similarity_threshold` (pg_trgm docs, the pattern
 * it gives for misspellings), best first; never a row that holds what the
 * query excludes with `-`.
 */
export function typoRanked(
  read: KeywordRead,
  trigram: InstalledExtension,
  params: SqlParams,
): string {
  const { wanted, excluded } = splitExclusions(read.text);
  const text = params.add(wanted);
  const kept = excludedSql(read.index, excluded, params);
  const filters = filterSqlOf(read.index, read.filters, params);
  const current = currentTextSql(read.index, params);
  return `select d.key, ${trigram.schema}.word_similarity(${text}, d.content)::pg_catalog.float8 as score
    from ${documentsTableOf(read.index.id)} d
    where ${text} operator(${trigram.schema}.<%) d.content and ${kept} and ${filters} and ${current}
    order by score desc, d.key`;
}

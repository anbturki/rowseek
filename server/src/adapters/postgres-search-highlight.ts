import type {
  SearchHighlightPart,
  SearchHit,
} from "../application/search-index";
import type { SearchSettingsDocument } from "../constants";
import type { SearchSql } from "./postgres-search-database";
import {
  configurationOf,
  currentTextSql,
  SqlParams,
} from "./postgres-search-documents";
import { type KeywordRead, tsqueryOf } from "./postgres-search-keyword";
import { documentsTableOf } from "./postgres-search-tables";

/** Marks around a matched term: control characters, taken out of the text first, so only `ts_headline` puts them there and the answer is parts, never markup (PostgreSQL 18 docs, 12.3.4, its XSS warning). */
const START = "\u0002";
const STOP = "\u0003";
const MARKERS = `${START}${STOP}`;
const FRAGMENT_DELIMITER = " ... ";

/** `MinWords` must stay below `MaxWords` (12.3.4): half of it. */
const MIN_WORDS_SHARE = 2;

function optionsOf(settings: SearchSettingsDocument): string {
  const maxWords = settings.highlightMaxWords;
  const minWords = Math.max(1, Math.floor(maxWords / MIN_WORDS_SHARE));
  return [
    `StartSel="${START}"`,
    `StopSel="${STOP}"`,
    `MaxWords=${maxWords}`,
    `MinWords=${minWords}`,
    `MaxFragments=${settings.highlightMaxFragments}`,
    `FragmentDelimiter="${FRAGMENT_DELIMITER}"`,
  ].join(", ");
}

/** A `ts_headline` answer as plain parts, each matched term its own part. */
export function partsOf(headline: string): readonly SearchHighlightPart[] {
  const parts: SearchHighlightPart[] = [];
  for (const [at, piece] of headline.split(START).entries()) {
    const [matched, rest] = at === 0 ? ["", piece] : splitOnce(piece);
    if (matched !== "") parts.push({ text: matched, matched: true });
    if (rest !== "") parts.push({ text: rest, matched: false });
  }
  return parts;
}

function splitOnce(piece: string): [string, string] {
  const end = piece.indexOf(STOP);
  if (end < 0) return [piece, ""];
  return [piece.slice(0, end), piece.slice(end + STOP.length)];
}

/** The page's hits with the passages of their text that matched, cut by `ts_headline` for these rows only, so its cost stays within one page. */
export async function withHighlights(
  sql: SearchSql,
  read: KeywordRead,
  hits: readonly SearchHit[],
): Promise<readonly SearchHit[]> {
  if (!hits.length) return hits;
  const params = new SqlParams();
  const query = tsqueryOf(read, params);
  const configuration = `${params.add(configurationOf(read.index))}::pg_catalog.regconfig`;
  const content = `pg_catalog.translate(d.content, ${params.add(MARKERS)}, '')`;
  const options = params.add(optionsOf(read.settings));
  const keys = params.add(hits.map((hit) => hit.key));
  const current = currentTextSql(read.index, params);
  const rows = await sql.query(
    `select d.key, pg_catalog.ts_headline(${configuration}, ${content}, ${query}, ${options})
     from ${documentsTableOf(read.index.id)} d
     where d.key operator(pg_catalog.=) any (${keys}::pg_catalog.text[]) and ${current}`,
    params.values,
  );
  const byKey = new Map(rows.map(([key, text]) => [String(key), String(text)]));
  return hits.map((hit) => ({
    ...hit,
    highlight: partsOf(byKey.get(hit.key) ?? ""),
  }));
}

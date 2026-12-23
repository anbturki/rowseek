/** What a web-style query wants and what it leaves out. */
export interface SplitQuery {
  readonly wanted: string;
  /** Web-style text that matches each part the query excludes, `null` for none. */
  readonly excluded: string | null;
}

/** A quoted phrase or a word, with what stands before it: there alone `websearch_to_tsquery` reads a `-`, and it skips the other operators. */
const TERM = /([-!&|()<\s]*)("[^"]*"?|[^\s"]+)/gu;
const QUOTES = /"/gu;
const DASHES = /-/gu;

export function splitExclusions(text: string): SplitQuery {
  const wanted: string[] = [];
  const excluded: string[] = [];
  for (const [, before = "", term = ""] of text.matchAll(TERM)) {
    const dashes = before.match(DASHES)?.length ?? 0;
    const isExcluded = dashes % 2 === 1;
    if (isExcluded) excluded.push(`"${term.replace(QUOTES, "")}"`);
    else wanted.push(term);
  }
  return {
    wanted: wanted.join(" "),
    excluded: excluded.length > 0 ? excluded.join(" or ") : null,
  };
}

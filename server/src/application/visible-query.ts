import {
  SEARCH_MODE,
  SEARCH_RUNTIME_POSITION_KIND,
  type SearchSettingsDocument,
} from "../constants";
import { AppError } from "../errors";
import type { RuntimePosition } from "./runtime-position";
import { hybridCandidatesOf } from "./search-fusion";
import { readVisibleHybrid } from "./visible-hybrid";
import {
  readVisiblePage,
  type SearchRowHit,
  type VisiblePage,
  type VisibleRead,
} from "./visible-page";

/** One answered page and the position of the next; `null` only at the end of the matches. */
export interface PositionedPage {
  readonly data: readonly SearchRowHit[];
  readonly next: RuntimePosition | null;
}

/** What a page reads: the ranking read, the settings, where it starts and how many hits it answers. */
export interface PageCall {
  readonly read: VisibleRead;
  readonly settings: SearchSettingsDocument;
  readonly position: RuntimePosition | null;
  readonly limit: number;
}

type EngineKind =
  | typeof SEARCH_RUNTIME_POSITION_KIND.engine
  | typeof SEARCH_RUNTIME_POSITION_KIND.typo;

function positioned(page: VisiblePage, kind: EngineKind): PositionedPage {
  const next = page.after === null ? null : { kind, engine: page.after };
  return { data: page.data, next };
}

/** The engine position a page goes on from: none for the first page; a position of another kind was issued for another read. */
function engineFrom(
  position: RuntimePosition | null,
  kind: EngineKind,
): string | null {
  if (position === null) return null;
  if (position.kind !== kind) throw new AppError("cursor_invalid");
  return position.engine;
}

function withQuery(read: VisibleRead, query: Partial<VisibleRead["query"]>) {
  return { ...read, query: { ...read.query, ...query } };
}

/** "Too few matches" judged on the hits the caller reads: a first page with fewer than `typoFallbackMinHits` of them and nothing after. */
function isTypoWanted(call: PageCall, first: VisiblePage): boolean {
  const isAllowed = call.read.query.typoTolerance !== false;
  const isTooFew = first.data.length < call.settings.typoFallbackMinHits;
  return isAllowed && first.after === null && isTooFew;
}

/**
 * A keyword page: the engine never falls back
 * to typos on its own, since it would count rows the caller may not read;
 * the runtime asks for the typo-only read when the caller's own first page
 * has too few hits, and pages it with its own cursor.
 */
async function keywordPage(call: PageCall): Promise<PositionedPage> {
  const { read, limit, position } = call;
  const typo = withQuery(read, { typoTolerance: false, typoOnly: true });
  if (position?.kind === SEARCH_RUNTIME_POSITION_KIND.typo) {
    const page = await readVisiblePage(typo, position.engine, limit);
    return positioned(page, SEARCH_RUNTIME_POSITION_KIND.typo);
  }
  const plain = withQuery(read, { typoTolerance: false });
  const from = engineFrom(position, SEARCH_RUNTIME_POSITION_KIND.engine);
  const page = await readVisiblePage(plain, from, limit);
  const isFirst = position === null;
  if (!isFirst || !isTypoWanted(call, page)) {
    return positioned(page, SEARCH_RUNTIME_POSITION_KIND.engine);
  }
  const typoPage = await readVisiblePage(typo, null, limit);
  if (!typoPage.data.length) {
    return positioned(page, SEARCH_RUNTIME_POSITION_KIND.engine);
  }
  return positioned(typoPage, SEARCH_RUNTIME_POSITION_KIND.typo);
}

/** The fused list offset a page starts at: 0 for the first page; a position of another kind was issued for another read. */
function offsetFrom(position: RuntimePosition | null): number {
  if (position === null) return 0;
  if (position.kind !== SEARCH_RUNTIME_POSITION_KIND.fused) {
    throw new AppError("cursor_invalid");
  }
  return position.offset;
}

async function hybridPage(call: PageCall): Promise<PositionedPage> {
  const { settings } = call;
  const page = await readVisibleHybrid({
    read: call.read,
    candidates: hybridCandidatesOf(settings),
    rankConstant: settings.hybridRankConstant,
    offset: offsetFrom(call.position),
    limit: call.limit,
  });
  const { nextOffset } = page;
  const next =
    nextOffset === null
      ? null
      : { kind: SEARCH_RUNTIME_POSITION_KIND.fused, offset: nextOffset };
  return { data: page.data, next };
}

async function enginePage(call: PageCall): Promise<PositionedPage> {
  const from = engineFrom(call.position, SEARCH_RUNTIME_POSITION_KIND.engine);
  const page = await readVisiblePage(call.read, from, call.limit);
  return positioned(page, SEARCH_RUNTIME_POSITION_KIND.engine);
}

/**
 * One page by the query's mode. A hybrid query of a caller under row level
 * security is ranked over the hits it reads (`readVisibleHybrid`); the
 * owner, who reads every row, keeps the engine's own fused ranking, which
 * the same fusion orders.
 */
export function readPage(call: PageCall): Promise<PositionedPage> {
  const { mode } = call.read.query;
  if (mode === SEARCH_MODE.keyword) return keywordPage(call);
  const isRanked =
    mode === SEARCH_MODE.hybrid && call.read.caller.role !== null;
  if (isRanked) return hybridPage(call);
  return enginePage(call);
}

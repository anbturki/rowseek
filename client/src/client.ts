import { isFields, isPage } from "./guards.js";
import { searchErrorOf } from "./search-error.js";
import type {
  CreateIndexInput,
  Page,
  SearchHit,
  SearchIndexDetail,
  SearchIndexInfo,
  SearchQuery,
  SearchTable,
  SearchTableDetail,
  SearchTableName,
} from "./types.js";

export interface SearchClientOptions {
  /** The server's URL; a path on it is kept, for a server behind a prefix. */
  readonly url: string;
  /** The signed-in user's token, asked for before each call. Default: none, the server's anonymous role. */
  readonly accessToken?: () => Promise<string | null> | string | null;
  readonly fetch?: (request: Request) => Promise<Response>;
}

export interface AdminClientOptions
  extends Omit<SearchClientOptions, "accessToken"> {
  /** The admin key reads every row: keep it on your servers. */
  readonly adminKey: string;
}

export interface PageOptions {
  readonly limit?: number;
  /** The `nextCursor` of the previous page. */
  readonly cursor?: string;
  readonly signal?: AbortSignal;
}

interface Call {
  readonly method: "GET" | "POST" | "DELETE";
  readonly path: readonly string[];
  readonly body?: unknown;
  readonly page?: PageOptions;
}

/** URL parsing drops these segments, so the call would reach another path. */
const DOT_SEGMENTS = [".", ".."];

function segmentOf(text: string): string {
  if (text === "" || DOT_SEGMENTS.includes(text)) {
    throw new TypeError(`"${text}" names nothing`);
  }
  return encodeURIComponent(text);
}

function senderOf(options: SearchClientOptions) {
  const base = options.url.replace(/\/+$/, "");
  const send = options.fetch ?? ((request: Request) => fetch(request));

  return async function call({ method, path, body, page = {} }: Call) {
    const url = new URL(`${base}/v1/${path.map(segmentOf).join("/")}`);
    const { limit, cursor, signal } = page;
    if (limit !== undefined) url.searchParams.set("limit", String(limit));
    if (cursor !== undefined) url.searchParams.set("cursor", cursor);
    const headers = new Headers();
    const token = await options.accessToken?.();
    if (token) headers.set("authorization", `Bearer ${token}`);
    if (body !== undefined) headers.set("content-type", "application/json");
    const request = new Request(url.href, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal,
    });
    const response = await send(request);
    if (!response.ok) throw await searchErrorOf(response);
    if (response.status === 204) return null;
    return (await response.json()) as unknown;
  };
}

/** The server's answers are typed by its contract; only their outer shape is checked here. */
function pageOf<Item>(answer: unknown): Page<Item> {
  if (!isPage(answer)) throw new TypeError("unexpected answer: not a page");
  return answer as Page<Item>;
}

function objectOf<Item>(answer: unknown): Item {
  if (!isFields(answer)) throw new TypeError("unexpected answer");
  return answer as Item;
}

async function* everyItem<Item>(
  read: (cursor?: string) => Promise<Page<Item>>,
): AsyncGenerator<Item, void, undefined> {
  let cursor: string | undefined;
  do {
    const page = await read(cursor);
    yield* page.data;
    cursor = page.nextCursor ?? undefined;
  } while (cursor !== undefined);
}

/** Searches as the signed-in user. */
export function createSearchClient(options: SearchClientOptions) {
  const call = senderOf(options);

  /** One page of hits, best first. `index` is an index's name or id. */
  async function query(
    index: string,
    search: SearchQuery,
    page?: PageOptions,
  ): Promise<Page<SearchHit>> {
    const path = ["indexes", index, "query"];
    return pageOf(await call({ method: "POST", path, body: search, page }));
  }

  return {
    query,
    /** Every hit, reading the next page only when asked for more. */
    iterate: (
      index: string,
      search: SearchQuery,
      page: Omit<PageOptions, "cursor"> = {},
    ) => everyItem((cursor) => query(index, search, { ...page, cursor })),
  };
}

/** Everything a search client does, as the source tables' owner, and the indexes themselves. */
export function createAdminClient({ adminKey, ...rest }: AdminClientOptions) {
  const options = { ...rest, accessToken: () => adminKey };
  const call = senderOf(options);

  return {
    ...createSearchClient(options),
    indexes: {
      create: async (input: CreateIndexInput) =>
        objectOf<SearchIndexInfo>(
          await call({ method: "POST", path: ["indexes"], body: input }),
        ),
      list: async (page?: PageOptions) =>
        pageOf<SearchIndexInfo>(
          await call({ method: "GET", path: ["indexes"], page }),
        ),
      get: async (index: string) =>
        objectOf<SearchIndexDetail>(
          await call({ method: "GET", path: ["indexes", index] }),
        ),
      /** Empties the index and fills it again from its table. */
      rebuild: async (index: string) =>
        objectOf<SearchIndexInfo>(
          await call({ method: "POST", path: ["indexes", index, "rebuild"] }),
        ),
      remove: async (index: string): Promise<void> => {
        await call({ method: "DELETE", path: ["indexes", index] });
      },
    },
    tables: {
      list: async () =>
        objectOf<{ readonly data: readonly SearchTable[] }>(
          await call({ method: "GET", path: ["tables"] }),
        ).data,
      get: async ({ schema, table }: SearchTableName) =>
        objectOf<SearchTableDetail>(
          await call({ method: "GET", path: ["tables", schema, table] }),
        ),
    },
  };
}

export type SearchClient = ReturnType<typeof createSearchClient>;
export type AdminClient = ReturnType<typeof createAdminClient>;

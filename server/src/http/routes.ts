import type { IndexUseCases } from "../application/index-use-cases";
import { ADMIN_CALLER, type SearchCallers } from "../application/search-caller";
import type { SearchSourceTables } from "../application/search-ports";
import {
  runSearchQuery,
  type SearchQueryDeps,
} from "../application/search-query";
import { AppError } from "../errors";
import type { Logger } from "../logger";
import { createIndexSchema } from "./index-model";
import { bodyOf } from "./request-body";
import { queryInputOf, queryPageOf } from "./search-query-model";

export interface RouteDeps {
  readonly callers: SearchCallers;
  readonly indexes: IndexUseCases;
  readonly tables: SearchSourceTables;
  readonly search: Omit<SearchQueryDeps, "catchUpNotices">;
  now(): Date;
}

export interface RouteCall {
  readonly request: Request;
  readonly url: URL;
  /** The path's named segments, decoded. */
  readonly params: Readonly<Record<string, string>>;
  readonly logger: Logger;
}

interface Route {
  readonly method: "GET" | "POST" | "DELETE";
  /** `:name` takes one segment. */
  readonly path: string;
  readonly answer: (call: RouteCall) => Promise<Response>;
}

export interface FoundRoute {
  readonly route: Route;
  readonly params: Readonly<Record<string, string>>;
}

const PARAMETER = ":";

function decoded(segment: string): string | null {
  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
}

function paramsOf(path: string, pathname: string) {
  const wanted = path.split("/");
  const sent = pathname.split("/");
  if (wanted.length !== sent.length) return null;
  const params: Record<string, string> = {};
  for (const [at, segment] of wanted.entries()) {
    const value = decoded(sent[at] ?? "");
    if (segment.startsWith(PARAMETER)) {
      if (!value) return null;
      params[segment.slice(PARAMETER.length)] = value;
    } else if (value !== segment) return null;
  }
  return params;
}

/** The route a request names: `not_found` for a path none has, `method_not_allowed` for one that takes other methods. */
export function findRoute(
  routes: readonly Route[],
  method: string,
  pathname: string,
): FoundRoute {
  const onPath: FoundRoute[] = [];
  for (const route of routes) {
    const params = paramsOf(route.path, pathname);
    if (params !== null) onPath.push({ route, params });
  }
  if (!onPath.length) throw new AppError("not_found");
  const found = onPath.find(({ route }) => route.method === method);
  if (found !== undefined) return found;
  const allow = onPath.map(({ route }) => route.method).join(", ");
  throw new AppError("method_not_allowed", { extensions: { allow } });
}

type Answer = Route["answer"];

function answered(body: unknown, status = 200): Response {
  return Response.json(body, {
    status,
    headers: { "cache-control": "no-store" },
  });
}

function callerOf({ callers, now }: RouteDeps, { request }: RouteCall) {
  return callers.callerOf(request.headers.get("authorization"), now());
}

function queryRoute(deps: RouteDeps): Route {
  return {
    method: "POST",
    path: "/v1/indexes/:index/query",
    answer: async (call) => {
      const { params, url, request, logger } = call;
      const caller = await callerOf(deps, call);
      const page = queryPageOf(url.searchParams);
      const query = await queryInputOf(request);
      const catchUpNotices = {
        onSkipped: (code: string) =>
          logger.warn({ code }, "catch-up before a query skipped"),
        onReadFailed: (sqlState: string | null) =>
          logger.warn({ sqlState }, "source read failed"),
      };
      const found = await runSearchQuery(
        { ...deps.search, catchUpNotices },
        { caller, index: params.index ?? "", query, ...page },
      );
      return answered(found);
    },
  };
}

function indexRoutes({ indexes }: RouteDeps): readonly Route[] {
  return [
    {
      method: "GET",
      path: "/v1/indexes",
      answer: async ({ url }) =>
        answered(await indexes.list(queryPageOf(url.searchParams))),
    },
    {
      method: "POST",
      path: "/v1/indexes",
      answer: async ({ request }) => {
        const input = await bodyOf(request, createIndexSchema);
        return answered(await indexes.create(input), 201);
      },
    },
    {
      method: "GET",
      path: "/v1/indexes/:index",
      answer: async ({ params }) =>
        answered(await indexes.get(params.index ?? "")),
    },
    {
      method: "DELETE",
      path: "/v1/indexes/:index",
      answer: async ({ params }) => {
        await indexes.remove(params.index ?? "");
        return new Response(null, { status: 204 });
      },
    },
    {
      method: "POST",
      path: "/v1/indexes/:index/rebuild",
      answer: async ({ params }) =>
        answered(await indexes.rebuild(params.index ?? "")),
    },
  ];
}

function tableRoutes({ tables }: RouteDeps): readonly Route[] {
  return [
    {
      method: "GET",
      path: "/v1/tables",
      answer: async () => answered({ data: await tables.list() }),
    },
    {
      method: "GET",
      path: "/v1/tables/:schema/:table",
      answer: async ({ params }) => {
        const { schema = "", table = "" } = params;
        const found = await tables.find({ schema, table });
        if (found === null) throw new AppError("not_found");
        return answered(found);
      },
    },
  ];
}

/** Only the query route takes a caller's token; every other one takes the admin key alone. */
export function createRoutes(deps: RouteDeps): readonly Route[] {
  function forAdmin(answer: Answer): Answer {
    return async (call) => {
      if ((await callerOf(deps, call)) !== ADMIN_CALLER) {
        throw new AppError("admin_key_required");
      }
      return answer(call);
    };
  }

  const adminRoutes = [...indexRoutes(deps), ...tableRoutes(deps)];
  return [
    queryRoute(deps),
    ...adminRoutes.map((route) => ({
      ...route,
      answer: forAdmin(route.answer),
    })),
  ];
}

export type Routes = ReturnType<typeof createRoutes>;

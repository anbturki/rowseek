import { z } from "zod";
import type { SearchQueryInput } from "../application/search-query";
import {
  MAX_CURSOR_LENGTH,
  POSTGRES_IDENTIFIER_MAX_BYTES,
  SEARCH_FILTER_OPERATORS,
  SEARCH_MODES,
  SEARCH_SETTINGS_BOUNDS,
  SEARCH_VECTOR_DIMENSIONS,
} from "../constants";
import { AppError } from "../errors";
import { bodyOf } from "./request-body";

/** The widest each bound may be configured: the engine judges the configured ones, with their own codes. */
const BOUND = SEARCH_SETTINGS_BOUNDS;

const filterValue = z.union([
  z.string().max(BOUND.maxFieldTextBytes.maximum),
  z.number(),
  z.boolean(),
  z.null(),
]);

const filter = z.strictObject({
  field: z.string().min(1).max(POSTGRES_IDENTIFIER_MAX_BYTES),
  operator: z.enum(SEARCH_FILTER_OPERATORS),
  value: z.union([
    filterValue,
    z.array(filterValue).max(BOUND.maxFilterValues.maximum),
  ]),
});

const queryBodySchema = z.strictObject({
  mode: z.enum(SEARCH_MODES),
  text: z.string().max(BOUND.maxQueryLength.maximum).optional(),
  vector: z.array(z.number()).max(SEARCH_VECTOR_DIMENSIONS.maximum).optional(),
  filters: z.array(filter).max(BOUND.maxFiltersPerQuery.maximum).optional(),
  maxDistance: z.number().optional(),
  prefix: z.boolean().optional(),
  typoTolerance: z.boolean().optional(),
  highlight: z.boolean().optional(),
  explain: z.boolean().optional(),
});

const limitSchema = z.coerce
  .number()
  .int()
  .min(1)
  .max(BOUND.maxResultLimit.maximum);

export interface QueryPage {
  readonly limit: number | null;
  readonly cursor: string | null;
}

/** `?limit` and `?cursor`; an absent `limit` takes the server's default. */
export function queryPageOf(query: URLSearchParams): QueryPage {
  const sentLimit = query.get("limit");
  const cursor = query.get("cursor");
  const limit = sentLimit === null ? null : limitSchema.safeParse(sentLimit);
  const isLimitBad = limit !== null && !limit.success;
  if (isLimitBad) {
    throw new AppError("unprocessable", { extensions: { pointer: "#/limit" } });
  }
  const isCursorBad = cursor !== null && cursor.length > MAX_CURSOR_LENGTH;
  if (isCursorBad) throw new AppError("cursor_invalid");
  return { limit: limit?.data ?? null, cursor };
}

export async function queryInputOf(
  request: Request,
): Promise<SearchQueryInput> {
  const body = await bodyOf(request, queryBodySchema);
  return {
    mode: body.mode,
    text: body.text ?? null,
    vector: body.vector ?? null,
    filters: body.filters ?? [],
    maxDistance: body.maxDistance ?? null,
    prefix: body.prefix ?? false,
    typoTolerance: body.typoTolerance ?? true,
    highlight: body.highlight ?? false,
    explain: body.explain ?? false,
  };
}

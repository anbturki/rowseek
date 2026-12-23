import { z } from "zod";
import {
  EMBEDDING_MODELS,
  POSTGRES_IDENTIFIER_MAX_BYTES,
  SEARCH_INDEX_NAME_MAX_LENGTH,
  SEARCH_LANGUAGES,
  SEARCH_SETTINGS_BOUNDS,
  SEARCH_STALE_VECTOR_MODES,
  SEARCH_TEXT_WEIGHTS,
  SEARCH_VECTOR_METRICS,
} from "../constants";

const identifier = z.string().min(1).max(POSTGRES_IDENTIFIER_MAX_BYTES);
const maxFields = SEARCH_SETTINGS_BOUNDS.maxFieldsPerIndex.maximum;

/** A new index. The catalogue then checks every table and column it names, and the settings its counts. */
export const createIndexSchema = z.strictObject({
  name: z.string().min(1).max(SEARCH_INDEX_NAME_MAX_LENGTH),
  language: z.enum(SEARCH_LANGUAGES).optional(),
  source: z.strictObject({
    schema: identifier.default("public"),
    table: identifier,
  }),
  fields: z
    .array(
      z.strictObject({
        column: identifier,
        weight: z.enum(SEARCH_TEXT_WEIGHTS).default("D"),
      }),
    )
    .min(1)
    .max(maxFields),
  filters: z
    .array(identifier)
    .max(SEARCH_SETTINGS_BOUNDS.maxFilterFieldsPerIndex.maximum)
    .optional(),
  vector: z
    .strictObject({
      column: identifier,
      metric: z.enum(SEARCH_VECTOR_METRICS).optional(),
    })
    .optional(),
  embedding: z
    .strictObject({
      model: z.enum(EMBEDDING_MODELS),
      dimensions: z.number().int(),
      columns: z.array(identifier).min(1).max(maxFields),
      metric: z.enum(SEARCH_VECTOR_METRICS).optional(),
      staleVectors: z.enum(SEARCH_STALE_VECTOR_MODES).optional(),
    })
    .optional(),
});

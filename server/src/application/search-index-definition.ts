import {
  EMBEDDING_MODEL_CATALOGUE,
  type EmbeddingModel,
  SEARCH_COLUMN_USE,
  type SearchColumnUse,
  type SearchLanguage,
  type SearchSettingsDocument,
  type SearchStaleVectorMode,
  type SearchTextWeight,
  type SearchVectorMetric,
} from "../constants";
import { AppError } from "../errors";
import type {
  SearchFilterField,
  SearchIndexSpec,
  SearchVectorSpec,
} from "./search-index";
import type {
  SearchSourceColumn,
  SearchSourceTableDetail,
  SearchTableName,
} from "./search-ports";

/** An index as a request asks for it: every column named as the table's picker listed it. */
export interface SearchIndexInput {
  readonly name: string;
  readonly language?: SearchLanguage;
  readonly source: SearchTableName;
  readonly fields: readonly {
    readonly column: string;
    readonly weight: SearchTextWeight;
  }[];
  readonly filters?: readonly string[];
  readonly vector?: {
    readonly column: string;
    readonly metric?: SearchVectorMetric;
  };
  /** The index makes its own vectors from these text columns; never with `vector`. */
  readonly embedding?: SearchEmbeddingInput;
}

/** A model and one of its sizes, picked from the catalogue. */
export interface SearchEmbeddingInput {
  readonly model: EmbeddingModel;
  readonly dimensions: number;
  readonly columns: readonly string[];
  readonly metric?: SearchVectorMetric;
  readonly staleVectors?: SearchStaleVectorMode;
}

function refused(pointer: string): never {
  throw new AppError("search_source_invalid", { extensions: { pointer } });
}

function columnFor(
  table: SearchSourceTableDetail,
  name: string,
  use: SearchColumnUse,
  pointer: string,
): SearchSourceColumn {
  const column = table.columns.find((each) => each.name === name);
  if (column === undefined || !column.uses.includes(use)) refused(pointer);
  return column;
}

function filtersOf(
  table: SearchSourceTableDetail,
  names: readonly string[],
): readonly SearchFilterField[] {
  return names.map((name, at) => {
    const pointer = `#/filters/${at}`;
    const column = columnFor(table, name, SEARCH_COLUMN_USE.filter, pointer);
    if (column.filterType === null) refused(pointer);
    return { name, type: column.filterType };
  });
}

function embeddedVectorOf(
  table: SearchSourceTableDetail,
  input: SearchEmbeddingInput,
  settings: SearchSettingsDocument,
): SearchVectorSpec {
  const sizes: readonly number[] =
    EMBEDDING_MODEL_CATALOGUE[input.model].dimensions;
  if (!sizes.includes(input.dimensions)) {
    throw new AppError("search_vector_dimensions_invalid", {
      extensions: { pointer: "#/embedding/dimensions" },
    });
  }
  input.columns.forEach((name, at) => {
    const pointer = `#/embedding/columns/${at}`;
    columnFor(table, name, SEARCH_COLUMN_USE.text, pointer);
  });
  return {
    dimensions: input.dimensions,
    metric: input.metric ?? settings.defaultVectorMetric,
    column: null,
    embedding: {
      model: input.model,
      columns: input.columns,
      staleVectors: input.staleVectors ?? settings.defaultStaleVectors,
    },
  };
}

function vectorOf(
  table: SearchSourceTableDetail,
  input: SearchIndexInput,
  settings: SearchSettingsDocument,
): SearchVectorSpec | null {
  const { embedding } = input;
  if (embedding !== undefined && input.vector !== undefined) {
    throw new AppError("search_index_invalid", {
      extensions: { pointer: "#/embedding" },
    });
  }
  if (embedding !== undefined) {
    return embeddedVectorOf(table, embedding, settings);
  }
  if (input.vector === undefined) return null;
  const pointer = "#/vector/column";
  const { column, metric } = input.vector;
  const found = columnFor(table, column, SEARCH_COLUMN_USE.vector, pointer);
  if (found.dimensions === null) refused(pointer);
  return {
    dimensions: found.dimensions,
    metric: metric ?? settings.defaultVectorMetric,
    column,
  };
}

/**
 * The index the request asks for, every column checked against the
 * table's catalogue: a table with a one-column
 * primary key, text columns as fields, comparable columns as filters, a
 * sized pgvector column for the rows' own vectors. The engine then
 * checks the counts, language and capabilities.
 */
export function specOf(
  input: SearchIndexInput,
  table: SearchSourceTableDetail | null,
  settings: SearchSettingsDocument,
): SearchIndexSpec {
  if (table === null || table.keyColumn === null) refused("#/source");
  const fields = input.fields.map(({ column, weight }, at) => {
    columnFor(table, column, SEARCH_COLUMN_USE.text, `#/fields/${at}/column`);
    return { name: column, weight };
  });
  return {
    name: input.name,
    language: input.language ?? settings.defaultLanguage,
    fields,
    filters: filtersOf(table, input.filters ?? []),
    vector: vectorOf(table, input, settings),
    source: {
      schema: input.source.schema,
      table: input.source.table,
      keyColumn: table.keyColumn,
    },
  };
}

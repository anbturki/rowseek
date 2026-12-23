import {
  SEARCH_COLUMN_USE,
  SEARCH_FILTER_TYPE,
  SEARCH_VECTOR_DIMENSIONS,
  SEARCH_VECTOR_TYPE_NAMES,
  type SearchColumnUse,
  type SearchFilterType,
} from "../constants";
import type { SearchSourceColumn, SearchSourceTable } from "./search-ports";

/** A column as the catalogue states it. */
export interface CatalogueColumn {
  readonly column: string;
  readonly type: string;
  /** `pg_type.typcategory` (PostgreSQL 18 docs, Table 52.65). */
  readonly category: string;
  readonly typeName: string;
  /** `atttypmod`: a pgvector column's size, `-1` without one. */
  readonly modifier: number;
  /** Whether pgvector's extension owns the column's type. */
  readonly isVector: boolean;
}

/** How a column's type category filters: string, numeric and boolean types only. */
const FILTER_TYPE_OF_CATEGORY: Readonly<Record<string, SearchFilterType>> = {
  S: SEARCH_FILTER_TYPE.text,
  N: SEARCH_FILTER_TYPE.number,
  B: SEARCH_FILTER_TYPE.boolean,
};

const VECTOR_TYPE_NAMES: readonly string[] = SEARCH_VECTOR_TYPE_NAMES;

function dimensionsOf(column: CatalogueColumn): number | null {
  const isVectorType =
    column.isVector && VECTOR_TYPE_NAMES.includes(column.typeName);
  const isSized =
    column.modifier >= SEARCH_VECTOR_DIMENSIONS.minimum &&
    column.modifier <= SEARCH_VECTOR_DIMENSIONS.maximum;
  return isVectorType && isSized ? column.modifier : null;
}

/** What one column may serve as in an index on its table. */
export function columnOf(
  table: SearchSourceTable,
  column: CatalogueColumn,
): SearchSourceColumn {
  const filterType = FILTER_TYPE_OF_CATEGORY[column.category] ?? null;
  const dimensions = dimensionsOf(column);
  const uses: SearchColumnUse[] = [];
  if (column.column === table.keyColumn) uses.push(SEARCH_COLUMN_USE.key);
  if (filterType === SEARCH_FILTER_TYPE.text) uses.push(SEARCH_COLUMN_USE.text);
  if (dimensions !== null) uses.push(SEARCH_COLUMN_USE.vector);
  if (filterType !== null) uses.push(SEARCH_COLUMN_USE.filter);
  return {
    name: column.column,
    type: column.type,
    uses,
    filterType,
    dimensions,
  };
}

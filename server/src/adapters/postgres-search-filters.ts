import type {
  SearchFilter,
  SearchFilterValue,
  SearchIndexRecord,
} from "../application/search-index";
import {
  SEARCH_FILTER_OPERATOR,
  SEARCH_FILTER_TYPE,
  type SearchFilterOperator,
  type SearchFilterType,
} from "../constants";
import type { SqlParams } from "./postgres-search-documents";

/** How a filter field's stored JSON value is read for comparing, by its type. */
const CAST_OF_TYPE = {
  [SEARCH_FILTER_TYPE.text]: "pg_catalog.text",
  [SEARCH_FILTER_TYPE.number]: "pg_catalog.float8",
  [SEARCH_FILTER_TYPE.boolean]: "pg_catalog.bool",
} as const satisfies Record<SearchFilterType, string>;

/** Each operator as Postgres's own, so no operator another schema holds stands in. */
const SQL_OPERATOR = {
  [SEARCH_FILTER_OPERATOR.eq]: "operator(pg_catalog.=)",
  [SEARCH_FILTER_OPERATOR.ne]: "operator(pg_catalog.<>)",
  [SEARCH_FILTER_OPERATOR.in]: "operator(pg_catalog.=)",
  [SEARCH_FILTER_OPERATOR.nin]: "operator(pg_catalog.<>)",
  [SEARCH_FILTER_OPERATOR.lt]: "operator(pg_catalog.<)",
  [SEARCH_FILTER_OPERATOR.lte]: "operator(pg_catalog.<=)",
  [SEARCH_FILTER_OPERATOR.gt]: "operator(pg_catalog.>)",
  [SEARCH_FILTER_OPERATOR.gte]: "operator(pg_catalog.>=)",
} as const satisfies Record<SearchFilterOperator, string>;

function textOf(value: SearchFilterValue): string {
  return String(value);
}

function typeOf(index: SearchIndexRecord, field: string): SearchFilterType {
  const declared = index.filters.find((each) => each.name === field);
  if (declared === undefined) {
    throw new TypeError("a filter names a field the index does not declare");
  }
  return declared.type;
}

function isValueList(
  value: SearchFilter["value"],
): value is readonly SearchFilterValue[] {
  return Array.isArray(value);
}

function listOf(filter: SearchFilter): readonly SearchFilterValue[] {
  return isValueList(filter.value) ? filter.value : [filter.value];
}

/** `in` any of the list, `nin` none of it. */
function listCondition(
  field: string,
  cast: string,
  filter: SearchFilter,
  params: SqlParams,
): string {
  const values = params.add(listOf(filter).map(textOf));
  const quantifier =
    filter.operator === SEARCH_FILTER_OPERATOR.in ? "any" : "all";
  return `${field} ${SQL_OPERATOR[filter.operator]} ${quantifier} (${values}::pg_catalog.text[]::${cast}[])`;
}

/** A null value asks whether the field holds none. */
function nullCondition(field: string, filter: SearchFilter): string {
  const isEq = filter.operator === SEARCH_FILTER_OPERATOR.eq;
  return isEq ? `${field} is null` : `${field} is not null`;
}

function conditionOf(
  index: SearchIndexRecord,
  filter: SearchFilter,
  params: SqlParams,
): string {
  const cast = CAST_OF_TYPE[typeOf(index, filter.field)];
  const field = `(d.filters operator(pg_catalog.->>) ${params.add(filter.field)})::${cast}`;
  const { value } = filter;
  if (isValueList(value)) return listCondition(field, cast, filter, params);
  if (value === null) return nullCondition(field, filter);
  const bound = params.add(textOf(value));
  return `${field} ${SQL_OPERATOR[filter.operator]} ${bound}::${cast}`;
}

/** The filters as `and`-joined conditions on the documents alias `d`, `true` with none; every name and value a parameter. */
export function filterSqlOf(
  index: SearchIndexRecord,
  filters: readonly SearchFilter[],
  params: SqlParams,
): string {
  const conditions = filters.map((filter) =>
    conditionOf(index, filter, params),
  );
  if (!conditions.length) return "true";
  return conditions.map((condition) => `(${condition})`).join(" and ");
}

import {
  isOneOf,
  SEARCH_FILTER_OPERATOR,
  SEARCH_FILTER_OPERATORS,
  SEARCH_FILTER_TYPE,
  SEARCH_LIST_FILTER_OPERATORS,
  SEARCH_ORDER_FILTER_OPERATORS,
  type SearchFilterType,
  type SearchSettingsDocument,
} from "../constants";
import { throwAppError } from "../errors";
import type {
  SearchDocument,
  SearchFilter,
  SearchFilterField,
  SearchFilterValue,
  SearchIndexRecord,
} from "./search-index";
import { holdsNul } from "./search-index-rules";

/** Whether `value` is one a field of `type` holds: `null` is every field's "none". */
export function isFilterValueOf(
  type: SearchFilterType,
  value: unknown,
): value is SearchFilterValue {
  if (value === null) return true;
  switch (type) {
    case SEARCH_FILTER_TYPE.text:
      return typeof value === "string" && !holdsNul(value);
    case SEARCH_FILTER_TYPE.number:
      return typeof value === "number" && Number.isFinite(value);
    case SEARCH_FILTER_TYPE.boolean:
      return typeof value === "boolean";
  }
}

function fieldNamed(
  index: SearchIndexRecord,
  name: string,
): SearchFilterField | undefined {
  return index.filters.find((field) => field.name === name);
}

/** A document's filter values: each named by a filter field of the index and of its type. */
export function requireDocumentFilters(
  index: SearchIndexRecord,
  document: SearchDocument,
): void {
  for (const [name, value] of Object.entries(document.filters ?? {})) {
    const field = fieldNamed(index, name);
    const isKept = field !== undefined && isFilterValueOf(field.type, value);
    if (!isKept) throwAppError("search_document_invalid");
  }
}

function isListOperator(filter: SearchFilter): boolean {
  return isOneOf(SEARCH_LIST_FILTER_OPERATORS, filter.operator);
}

function isOperatorFor(field: SearchFilterField, filter: SearchFilter) {
  const isOrdering = isOneOf(SEARCH_ORDER_FILTER_OPERATORS, filter.operator);
  return !(isOrdering && field.type === SEARCH_FILTER_TYPE.boolean);
}

function valuesOf(filter: SearchFilter): readonly unknown[] {
  return Array.isArray(filter.value) ? filter.value : [filter.value];
}

function isFilterKept(
  index: SearchIndexRecord,
  filter: SearchFilter,
  settings: SearchSettingsDocument,
): boolean {
  const field = fieldNamed(index, filter.field);
  if (field === undefined) return false;
  if (!isOneOf(SEARCH_FILTER_OPERATORS, filter.operator)) return false;
  const isList = Array.isArray(filter.value);
  if (isList !== isListOperator(filter)) return false;
  const values = valuesOf(filter);
  const isCounted =
    values.length >= 1 && values.length <= settings.maxFilterValues;
  const areTyped = values.every((value) => isFilterValueOf(field.type, value));
  return isCounted && areTyped && isOperatorFor(field, filter);
}

/** A null compares only by `eq` and `ne`: an ordering or a list holds values. */
function isNullPlaced(filter: SearchFilter): boolean {
  const isEquality =
    filter.operator === SEARCH_FILTER_OPERATOR.eq ||
    filter.operator === SEARCH_FILTER_OPERATOR.ne;
  return isEquality || !valuesOf(filter).includes(null);
}

/** At most `maxFiltersPerQuery` filters, each on a filter field of the index with an operator and values its type takes. */
export function requireFilters(
  index: SearchIndexRecord,
  filters: readonly SearchFilter[],
  settings: SearchSettingsDocument,
): void {
  if (filters.length > settings.maxFiltersPerQuery) {
    throwAppError("search_filter_invalid");
  }
  for (const filter of filters) {
    const isKept =
      isFilterKept(index, filter, settings) && isNullPlaced(filter);
    if (!isKept) throwAppError("search_filter_invalid");
  }
}

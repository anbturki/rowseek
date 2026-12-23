import { SourceRowsUnreadable } from "../application/search-sync-failures";
import {
  SEARCH_SOURCE_READ_FAILURE,
  type SearchSourceReadFailure,
} from "../constants";
import { sqlStateOf } from "./postgres-text";

/**
 * The SQLSTATE classes (PostgreSQL 18 Appendix A) a source row's own data,
 * or code a policy runs on it, raises: 21 cardinality violation, 22 data
 * exception, 2F SQL routine exception, 38 external routine exception, 39
 * external routine invocation exception, P0 PL/pgSQL error (`raise`).
 */
const ROW_DATA_CLASSES: readonly string[] = [
  "21",
  "22",
  "2F",
  "38",
  "39",
  "P0",
];

/** A read stopped by its limits, which one slow row can cause: 57014 query_canceled (`statement_timeout`), 54001 statement_too_complex. */
const STATEMENT_LIMIT_STATES: readonly string[] = ["57014", "54001"];

const CLASS_LENGTH = 2;

function failureKindOf(sqlState: string | null): SearchSourceReadFailure {
  if (sqlState === null) return SEARCH_SOURCE_READ_FAILURE.wholeRead;
  if (STATEMENT_LIMIT_STATES.includes(sqlState)) {
    return SEARCH_SOURCE_READ_FAILURE.statementLimit;
  }
  const isRowData = ROW_DATA_CLASSES.includes(sqlState.slice(0, CLASS_LENGTH));
  return isRowData
    ? SEARCH_SOURCE_READ_FAILURE.rowData
    : SEARCH_SOURCE_READ_FAILURE.wholeRead;
}

/** Why a read of source rows failed, as the sync judges it: its SQLSTATE alone (never the message, which may hold row values) and its kind. Any other class (08 connection, 3D catalog, 40 rollback, 42 a table or privilege, 53 resources, 57P0x the server going down) or none fails the whole read. */
export function sourceReadFailureOf(error: unknown): SourceRowsUnreadable {
  const sqlState = sqlStateOf(error) ?? null;
  return new SourceRowsUnreadable(sqlState, failureKindOf(sqlState));
}

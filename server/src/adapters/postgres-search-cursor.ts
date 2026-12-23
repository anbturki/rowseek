import {
  SEARCH_DOCUMENT_KEY_MAX_BYTES,
  SEARCH_ENGINE_POSITION_HEAD_BYTES,
  SEARCH_MODES,
  type SearchMode,
} from "../constants";
import { throwAppError } from "../errors";

/** Where one page of hits ended: the last hit's order value (a score, or a distance for a vector read) and key, and how many hits came before the next page. */
export interface SearchCursor {
  readonly value: number;
  readonly key: string;
  readonly depth: number;
}

/** The binary position: the mode's place in `SEARCH_MODES` (1 byte), the order value and the depth (IEEE 754 doubles, 8 bytes each), then the key's UTF-8 bytes; no JSON, so a key costs its own bytes alone and a sealed cursor stays short. */
const MODE_AT = 0;
const VALUE_AT = 1;
const DEPTH_AT = 9;
const KEY_AT = SEARCH_ENGINE_POSITION_HEAD_BYTES;

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

/** Opaque to the caller: the mode it pages, so a cursor of another mode is refused. */
export function encodeCursor(mode: SearchMode, cursor: SearchCursor): string {
  const key = encoder.encode(cursor.key);
  const bytes = new Uint8Array(KEY_AT + key.length);
  const view = new DataView(bytes.buffer);
  view.setUint8(MODE_AT, SEARCH_MODES.indexOf(mode));
  view.setFloat64(VALUE_AT, cursor.value);
  view.setFloat64(DEPTH_AT, cursor.depth);
  bytes.set(key, KEY_AT);
  return Buffer.from(bytes).toString("base64url");
}

function keyOf(bytes: Uint8Array): string | null {
  try {
    return decoder.decode(bytes.subarray(KEY_AT));
  } catch {
    return null;
  }
}

function cursorOf(mode: SearchMode, text: string): SearchCursor | null {
  const bytes = new Uint8Array(Buffer.from(text, "base64url"));
  if (bytes.length < KEY_AT) return null;
  const view = new DataView(bytes.buffer);
  const isMode = view.getUint8(MODE_AT) === SEARCH_MODES.indexOf(mode);
  const value = view.getFloat64(VALUE_AT);
  const depth = view.getFloat64(DEPTH_AT);
  const key = keyOf(bytes);
  const keyBytes = bytes.length - KEY_AT;
  const isKey = key !== null && keyBytes <= SEARCH_DOCUMENT_KEY_MAX_BYTES;
  const isDepth = Number.isSafeInteger(depth) && depth >= 0;
  const isValid = isMode && Number.isFinite(value) && isDepth && isKey;
  return isValid ? { value, key, depth } : null;
}

/** The cursor a page issued for `mode`, `null` for the first page; anything else is `cursor_invalid`. */
export function decodeCursor(
  mode: SearchMode,
  text: string | null | undefined,
): SearchCursor | null {
  if (text === null || text === undefined) return null;
  const cursor = cursorOf(mode, text);
  if (cursor === null) throwAppError("cursor_invalid");
  return cursor;
}

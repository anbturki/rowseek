import type { SearchSettingsDocument } from "../constants";
import type {
  SearchDocument,
  SearchFilterField,
  SearchFilterValue,
  SearchIndexRecord,
  SearchSource,
} from "./search-index";

/** What a backfill or a sync reads of each row: its key, its text fields, its filter values, its vector and the text it embeds. */
export interface SearchSourceRead {
  readonly source: SearchSource;
  readonly textColumns: readonly string[];
  readonly filters: readonly SearchFilterField[];
  readonly vectorColumn: string | null;
  readonly embedColumns: readonly string[];
}

/** One source row as a backfill or a sync reads it. */
export interface SearchSourceRow {
  readonly key: string;
  readonly texts: Readonly<Record<string, string | null>>;
  readonly filters: Readonly<Record<string, SearchFilterValue>>;
  readonly vector: readonly number[] | null;
  /** The embedded columns' text, in the index's order, `null` where a column holds none. */
  readonly embedTexts: readonly (string | null)[];
}

/** One index's way to its vectors: `embed` answers one vector per text, in order, and throws `EmbeddingProviderError` when the provider fails. */
export interface SearchEmbedderHandle {
  embed(texts: readonly string[]): Promise<readonly (readonly number[])[]>;
}

const UTF8 = new TextEncoder();
const UTF8_DECODER = new TextDecoder("utf-8", { fatal: false });

function bytesOf(text: string | null): number {
  return text === null ? 0 : UTF8.encode(text).length;
}

/** The UTF-8 bytes of a document's text, as `maxBatchTextBytes` counts them. */
export function textBytesOf(document: SearchDocument): number {
  let bytes = 0;
  for (const text of Object.values(document.fields)) bytes += bytesOf(text);
  for (const value of Object.values(document.filters ?? {})) {
    if (typeof value === "string") bytes += bytesOf(value);
  }
  return bytes;
}

/** The documents in runs one write takes, each within `maxBatchTextBytes` and at least one long. */
export function writableRunsOf(
  documents: readonly SearchDocument[],
  settings: SearchSettingsDocument,
): readonly (readonly SearchDocument[])[] {
  const runs: SearchDocument[][] = [[]];
  let bytes = 0;
  for (const document of documents) {
    const size = textBytesOf(document);
    const current = runs.at(-1) ?? [];
    const isFull =
      current.length > 0 && bytes + size > settings.maxBatchTextBytes;
    if (isFull) {
      runs.push([document]);
      bytes = size;
      continue;
    }
    current.push(document);
    bytes += size;
  }
  return runs;
}

/** Between two embedded columns' text, as between two fields'. */
const COLUMN_SEPARATOR = "\n";

/** The longest start of `text` within `maxBytes` UTF-8 bytes, never cutting a character: a long row is kept short rather than stop the batch. */
export function clippedToBytes(text: string, maxBytes: number): string {
  const bytes = UTF8.encode(text);
  if (bytes.length <= maxBytes) return text;
  return UTF8_DECODER.decode(bytes.slice(0, maxBytes)).replace(/�$/u, "");
}

/** What a backfill or a sync reads of an index's rows. */
export function readOf(index: SearchIndexRecord): SearchSourceRead {
  return {
    source: index.source,
    textColumns: index.fields.map(({ name }) => name),
    filters: index.filters,
    vectorColumn: index.vector?.column ?? null,
    embedColumns: index.vector?.embedding?.columns ?? [],
  };
}

function clipped(
  value: string | null,
  settings: SearchSettingsDocument,
): string | null {
  return value === null
    ? null
    : clippedToBytes(value, settings.maxFieldTextBytes);
}

/** One source row's document, each field and text filter within `maxFieldTextBytes`; its vector the row's own, until one is embedded. */
export function documentOf(
  row: SearchSourceRow,
  settings: SearchSettingsDocument,
): SearchDocument {
  const fields: Record<string, string | null> = {};
  for (const [name, text] of Object.entries(row.texts)) {
    fields[name] = clipped(text, settings);
  }
  const filters: Record<string, SearchFilterValue> = {};
  for (const [name, value] of Object.entries(row.filters)) {
    filters[name] =
      typeof value === "string" ? clipped(value, settings) : value;
  }
  return { key: row.key, fields, filters, vector: row.vector };
}

/** The text a row sends to be embedded: its embedded columns joined, within `embedMaxInputBytes`; `null` when it holds none. */
function inputOf(
  row: SearchSourceRow,
  settings: SearchSettingsDocument,
): string | null {
  const texts = row.embedTexts.filter(
    (text): text is string => text !== null && text.trim() !== "",
  );
  if (!texts.length) return null;
  const joined = texts.join(COLUMN_SEPARATOR);
  return clippedToBytes(joined, settings.embedMaxInputBytes);
}

/** How many of the rows have text to embed, so go to the provider. */
export function embedInputCountOf(
  rows: readonly SearchSourceRow[],
  settings: SearchSettingsDocument,
): number {
  return rows.filter((row) => inputOf(row, settings) !== null).length;
}

/** The rows' documents with their vectors made in one provider call; a row with no text to embed keeps no vector. */
export async function embeddedDocuments(
  rows: readonly SearchSourceRow[],
  embedder: SearchEmbedderHandle,
  settings: SearchSettingsDocument,
): Promise<readonly SearchDocument[]> {
  const inputs = rows.map((row) => inputOf(row, settings));
  const texts = inputs.filter((input): input is string => input !== null);
  const vectors = await embedder.embed(texts);
  let next = 0;
  return rows.map((row, at) => {
    const document = documentOf(row, settings);
    if (inputs[at] === null) return { ...document, vector: null };
    const vector = vectors[next] ?? null;
    next += 1;
    return { ...document, vector };
  });
}

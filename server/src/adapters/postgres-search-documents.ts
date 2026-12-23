import type {
  SearchDocument,
  SearchHitsRead,
  SearchIndexRecord,
} from "../application/search-index";
import { SEARCH_MODE, SEARCH_STALE_VECTOR_MODE } from "../constants";
import type { SearchSql, SearchSqlParam } from "./postgres-search-database";
import { CHANGES } from "./postgres-search-schema";
import { documentsTableOf } from "./postgres-search-tables";

/** Numbered parameters for one statement: `add` answers the placeholder of the value it took. */
export class SqlParams {
  readonly values: SearchSqlParam[] = [];

  add(value: SearchSqlParam): string {
    this.values.push(value);
    return `$${this.values.length}`;
  }
}

/** Leaves out documents older than their row: a caller allowed the row as it is now may not have been allowed its former text. */
export function currentSql(
  index: SearchIndexRecord,
  params: SqlParams,
): string {
  const id = `${params.add(index.id)}::pg_catalog.uuid`;
  return `not exists (select from ${CHANGES} c where c.index_id operator(pg_catalog.=) ${id} and c.key operator(pg_catalog.=) d.key)`;
}

/** As `currentSql`, but keeps a document whose text is its row's and whose vector alone is still to be made. */
export function currentTextSql(
  index: SearchIndexRecord,
  params: SqlParams,
): string {
  const id = `${params.add(index.id)}::pg_catalog.uuid`;
  return `not exists (select from ${CHANGES} c where c.index_id operator(pg_catalog.=) ${id} and c.key operator(pg_catalog.=) d.key
    and c.text_at is distinct from c.changed_at)`;
}

/** When this transaction began, which is before any of its reads: the clock `updated_at` is written on. */
export async function readAtOf(sql: SearchSql): Promise<string> {
  const [row] = await sql.query("select pg_catalog.now()::pg_catalog.text");
  return String(row?.[0]);
}

/** A changed row is either still queued or its document was written after the page was read. */
export async function currentKeys(
  sql: SearchSql,
  index: SearchIndexRecord,
  { keys, readAt, mode }: SearchHitsRead,
): Promise<ReadonlySet<string>> {
  const staleVectors = index.vector?.embedding?.staleVectors;
  const isStaleKept =
    mode === SEARCH_MODE.vector &&
    staleVectors === SEARCH_STALE_VECTOR_MODE.keep;
  if (isStaleKept) return new Set(keys);
  const params = new SqlParams();
  const currentOf = mode === SEARCH_MODE.vector ? currentSql : currentTextSql;
  const current = currentOf(index, params);
  const rows = await sql.query(
    `select d.key from ${documentsTableOf(index.id)} d
     where d.key operator(pg_catalog.=) any (${params.add(keys)}::pg_catalog.text[])
       and d.updated_at operator(pg_catalog.<) ${params.add(readAt)}::pg_catalog.timestamptz and ${current}`,
    params.values,
  );
  return new Set(rows.map(([key]) => String(key)));
}

/** The index's configuration as Postgres's own (`pg_catalog.english`), so no configuration of another schema stands in. */
export function configurationOf(index: SearchIndexRecord): string {
  return `pg_catalog.${index.language}`;
}

function bodyOf(index: SearchIndexRecord, params: SqlParams): string {
  const configuration = params.add(configurationOf(index));
  const parts = index.fields.map(({ name, weight }) => {
    const text = `coalesce(d.fields operator(pg_catalog.->>) ${params.add(name)}, '')`;
    const vector = `pg_catalog.to_tsvector(${configuration}::pg_catalog.regconfig, ${text})`;
    return `pg_catalog.setweight(${vector}, ${params.add(weight)}::pg_catalog."char")`;
  });
  return parts.join(" operator(pg_catalog.||) ");
}

/** The write's vector parts, for an index that keeps vectors and one that does not. */
const EMBEDDING_SQL = {
  with: {
    column: ", embedding",
    value: ", d.embedding",
    type: ", embedding pg_catalog.float4[]",
    update: ", embedding = excluded.embedding",
  },
  without: { column: "", value: "", type: "", update: "" },
} as const;

/** Between two fields' text in `content`, so a phrase never runs across them. */
const FIELD_SEPARATOR = "\n";

/** The fields' text in the index's field order: what a highlight is cut from and a typo is matched against. */
function contentOf(index: SearchIndexRecord, document: SearchDocument): string {
  const texts = index.fields.map(({ name }) => document.fields[name] ?? "");
  return texts.filter((text) => text !== "").join(FIELD_SEPARATOR);
}

function payloadOf(
  index: SearchIndexRecord,
  documents: readonly SearchDocument[],
): string {
  return JSON.stringify(
    documents.map((document) => ({
      key: document.key,
      fields: document.fields,
      content: contentOf(index, document),
      filters: document.filters ?? {},
      embedding: document.vector,
    })),
  );
}

/** One statement for the whole batch: each document's row made from its JSON, replaced on its key. */
export function writeDocuments(
  sql: SearchSql,
  index: SearchIndexRecord,
  documents: readonly SearchDocument[],
): Promise<void> {
  const hasVectors = index.vector !== null;
  return write(sql, index, documents, hasVectors ? "with" : "without");
}

/** As `writeDocuments`, the vector each row already has left as it is. */
export function writeTexts(
  sql: SearchSql,
  index: SearchIndexRecord,
  documents: readonly SearchDocument[],
): Promise<void> {
  return write(sql, index, documents, "without");
}

async function write(
  sql: SearchSql,
  index: SearchIndexRecord,
  documents: readonly SearchDocument[],
  vectors: keyof typeof EMBEDDING_SQL,
): Promise<void> {
  if (!documents.length) return;
  const params = new SqlParams();
  const payload = params.add(payloadOf(index, documents));
  const body = bodyOf(index, params);
  const embedding = EMBEDDING_SQL[vectors];
  await sql.query(
    `insert into ${documentsTableOf(index.id)} (key, body, content, filters${embedding.column})
     select d.key, ${body}, d.content, d.filters${embedding.value}
     from pg_catalog.jsonb_to_recordset(${payload}::pg_catalog.jsonb) as d(key pg_catalog.text, fields pg_catalog.jsonb, content pg_catalog.text, filters pg_catalog.jsonb${embedding.type})
     on conflict (key) do update set body = excluded.body, content = excluded.content, filters = excluded.filters${embedding.update}, updated_at = pg_catalog.now()`,
    params.values,
  );
}

export async function deleteDocuments(
  sql: SearchSql,
  index: SearchIndexRecord,
  keys: readonly string[],
): Promise<void> {
  if (!keys.length) return;
  await sql.query(
    `delete from ${documentsTableOf(index.id)} where key operator(pg_catalog.=) any ($1::pg_catalog.text[])`,
    [keys],
  );
}

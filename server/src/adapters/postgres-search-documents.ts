import type {
  SearchDocument,
  SearchIndexRecord,
} from "../application/search-index";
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
export async function writeDocuments(
  sql: SearchSql,
  index: SearchIndexRecord,
  documents: readonly SearchDocument[],
): Promise<void> {
  if (!documents.length) return;
  const params = new SqlParams();
  const payload = params.add(payloadOf(index, documents));
  const body = bodyOf(index, params);
  const embedding =
    index.vector === null ? EMBEDDING_SQL.without : EMBEDDING_SQL.with;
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

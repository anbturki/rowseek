# rowseek

rowseek is a search server for the tables you already have in Postgres. It answers each caller only the rows your own row level security lets that caller read.

**Status: alpha.** Anything may change between versions.

The project is provided as is. There is no promised support, response time or roadmap.

## What you get

- Full-text search with weights, prefix matching, highlights and filters, with word stemming for 29 languages (`simple`, the default, matches words as written).
- Typo tolerance where the database has `pg_trgm`.
- Vector and hybrid search where it has `pgvector`, over a vector column of your own or vectors the server makes with OpenAI or a model server you run.
- Indexes that follow their table: a trigger queues each changed row, and a query first applies the changes that are waiting.
- Row level security and column privileges checked by Postgres itself, on every hit, for the caller who asked.
- One stateless container and a [TypeScript client](client/README.md). Nothing is stored outside your database.

## Quickstart

You need Docker, and `curl` to make the calls.

1. Get the code, make the local secrets, and start Postgres and the server.

   ```sh
   git clone https://github.com/anbturki/rowseek.git && cd rowseek
   docker run --rm postgres:18-alpine sh -c 'for name in POSTGRES_PASSWORD SEARCH_DB_PASSWORD SEARCH_ADMIN_KEY SEARCH_JWT_SECRET; do echo "$name=$(head -c 32 /dev/urandom | od -An -tx1 | tr -d " \n")"; done' > .env
   docker compose up -d --build --wait
   ```

   The database starts with a `notes` table that has row level security on: see [init.sql](examples/quickstart/init.sql).

2. Index the table with the admin key.

   ```sh
   . ./.env
   curl -s http://127.0.0.1:3971/v1/indexes \
     -H "authorization: Bearer $SEARCH_ADMIN_KEY" \
     -H 'content-type: application/json' \
     -d '{"name":"notes","language":"english","source":{"table":"notes"},"fields":[{"column":"title","weight":"A"},{"column":"body"}]}'
   ```

   The server fills the index in the background. It is complete when its `status` is `ready`; until then a search answers from the rows indexed so far.

   ```sh
   curl -s http://127.0.0.1:3971/v1/indexes/notes -H "authorization: Bearer $SEARCH_ADMIN_KEY"
   ```

3. Search as two users. The `token` service signs a demo token, as your sign-in service would.

   ```sh
   for user in alice bob; do
     echo "$user:"
     curl -s http://127.0.0.1:3971/v1/indexes/notes/query \
       -H "authorization: Bearer $(docker compose run --rm -T token $user)" \
       -H 'content-type: application/json' \
       -d '{"mode":"keyword","text":"harbour"}'
     echo
   done
   ```

   Both find the public "Harbour walk". Only Alice finds "Harbour budget", and only Bob finds "Harbour salary".

4. Change a row and search again: the answer follows.

   ```sh
   docker compose exec postgres psql -U postgres -c "update notes set title = 'Pier budget', body = 'Pier repair.' where title = 'Harbour budget'"
   ```

`docker compose down --volumes` removes everything the quickstart made.

## Use it on your database

The server is the image `ghcr.io/anbturki/rowseek:next`, for amd64 and arm64.

Run this once as an administrator, with your own role names. It needs PostgreSQL 16 or later; the server is tested on 17 and 18.

```sql
create role search login noinherit password '...';
-- The owner of the tables to index, and each role callers read as.
grant app_owner, anon, authenticated to search with inherit false, set true;
create schema _search authorization search;

-- Optional.
create extension if not exists pg_trgm;  -- typo tolerance, 1.6 or later
create extension if not exists vector;   -- vector search, 0.8 or later
```

The server then keeps everything it owns in the `_search` schema: index definitions, a queue of changed rows, and one table of indexed text per index. It creates that schema's tables at start, and one trigger on each table you index.

A table can be indexed when it has a one-column primary key.

### How a caller is known

| Request | Reads as |
|---|---|
| `Authorization: Bearer <admin key>` | The table's owner, which reads every row. Keep the key on your servers. |
| `Authorization: Bearer <JWT>` | The role in the token's `role` claim, if it is one of `SEARCH_JWT_ALLOWED_ROLES`. |
| No header | `SEARCH_ANONYMOUS_ROLE`, or refused when it is not set. |

Your policies see the token as `current_setting('request.jwt.claims', true)::json`, the name PostgREST and Supabase use, so policies written for those work as they are. The server refuses to start with a caller role that is a superuser or has `BYPASSRLS`.

A table without row level security is readable by any role with `SELECT` on it, and search follows that.

## API

Refusals are [RFC 9457](https://www.rfc-editor.org/rfc/rfc9457) problems with a stable `code`. Lists take `limit` and `cursor`, and only `"nextCursor": null` ends one.

| Call | Who | What it does |
|---|---|---|
| `POST /v1/indexes/{index}/query` | Anyone | Searches. `{index}` is a name or an id. |
| `GET /v1/indexes` | Admin | Lists indexes |
| `POST /v1/indexes` | Admin | Makes an index and starts filling it |
| `GET /v1/indexes/{index}` | Admin | One index, with rows waiting and rows that failed |
| `POST /v1/indexes/{index}/rebuild` | Admin | Empties the index and fills it again |
| `DELETE /v1/indexes/{index}` | Admin | Drops the index and its trigger |
| `GET /v1/tables` | Admin | Tables an index can draw from |
| `GET /v1/tables/{schema}/{table}` | Admin | A table's columns and what each can be used for |
| `GET /healthz`, `GET /readyz` | Anyone | The process answers; the database answers |

A query body:

```json
{
  "mode": "hybrid",
  "text": "harbour repair",
  "filters": [{ "field": "is_public", "operator": "eq", "value": true }],
  "highlight": true
}
```

`mode` is `keyword`, `vector` or `hybrid`. The [client's types](client/src/types.ts) describe every field.

## Configuration

| Variable | Default | What it sets |
|---|---|---|
| `SEARCH_DATABASE_URL` | required | The database, with the login made above |
| `SEARCH_ADMIN_KEY` | required | At least 32 characters. It also seals cursors, so replicas share it. |
| `SEARCH_JWT_SECRET` | none | Verifies HS256 tokens. At least 32 characters. |
| `SEARCH_JWKS_URL` | none | Verifies tokens signed with a key in this set, instead of a secret |
| `SEARCH_JWKS_ALLOW_HTTP` | `false` | Allows a key set over plain HTTP on a host other than this one |
| `SEARCH_JWT_ISSUER`, `SEARCH_JWT_AUDIENCE` | none | The `iss` and `aud` a token must carry |
| `SEARCH_JWT_ALLOWED_ROLES` | none | Comma-separated Postgres roles a token may read as. Required with a secret or key set. |
| `SEARCH_JWT_ROLE_CLAIM` | `role` | The claim that names the role |
| `SEARCH_JWT_DEFAULT_ROLE` | none | The role of a token that names none |
| `SEARCH_ANONYMOUS_ROLE` | none | The role of a caller without a token |
| `SEARCH_POLICY_SEARCH_PATH` | `public` | The `search_path` your policies run with |
| `SEARCH_CORS_ORIGINS` | none | Comma-separated origins browsers may call from, or `*` |
| `SEARCH_HTTP_PORT` | `3971` | The port the server listens on |
| `SEARCH_LOG_LEVEL` | `info` | `trace`, `debug`, `info`, `warn`, `error`, `fatal` or `silent` |
| `SEARCH_SYNC_INTERVAL_MS` | `1000` | The wait between background syncs |
| `SEARCH_POOL_SIZE` | `10` | Database connections per server |
| `SEARCH_OPENAI_API_KEY`, `SEARCH_OPENAI_URL` | none | Lets indexes use OpenAI embedding models |
| `SEARCH_SELF_HOSTED_EMBEDDING_URL` | none | Lets indexes use your model server, such as `http://ollama:11434/v1` |
| `SEARCH_TRUSTED_EXTENSION_OWNERS` | none | Roles besides a superuser whose `pg_trgm` and `vector` are used |
| `SEARCH_MAX_RESULT_LIMIT`, `SEARCH_STATEMENT_TIMEOUT_MS`, ... | see [constants.ts](server/src/constants.ts) | Every setting in `DEFAULT_SEARCH_SETTINGS`, in upper case with underscores |

Text and queries are sent to an embedding model only for an index made with `embedding`.

## Limits

- **Ranking is Postgres's own** (`ts_rank_cd`), not BM25. For the best relevance or facets, use a dedicated search engine.
- **Very common words are slow.** Every match is ranked, so a word in all of 100,000 rows took 1.3 to 2.5 seconds on a laptop, where a word in 2,000 rows took under 0.1. A query stops at `SEARCH_STATEMENT_TIMEOUT_MS`.
- **A rare match behind many hidden ones is slow to reach.** The server reads up to 1,000 hits for one page. Past that it returns a short page with a cursor, which also tells the caller that rows it cannot read matched.
- **`TRUNCATE` is not followed.** Rebuild the index after one. Until then the removed rows are never returned, since every hit is read back from the table.
- **Making or rebuilding an index briefly locks its table for writes,** while the trigger is set. Dropping one locks it for reads too. When the table is in use, the server waits for it in short tries of 0.2 seconds, so nobody queues behind it for longer, and answers `503` after `SEARCH_STATEMENT_TIMEOUT_MS`.
- **An edited row leaves the results until its new text is indexed.** That is usually before the next query answers, so old text is never matched for someone who may only read the new one.
- **Without its vector, a row is found by its words only.** While the embedding service is down, keyword search follows your changes, and vector search leaves the changed rows out unless the index keeps stale vectors. The vectors are tried again every 30 seconds until the service is back.
- **A row the model itself refuses has no vector until it changes.** Its words are still found. It counts as `failed`, or stays `pending` and is tried again every five minutes when no other row of its batch was accepted, since the service may be at fault. An index can be `ready` with either.
- **There is no rate limit.** Put the server behind a proxy that has one before opening it to the internet.
- **Indexed text is a second copy.** It lives in `_search`, which only the server's login and superusers can read.

## Development

You need [Bun](https://bun.sh) and Docker.

```sh
bun install
bun run typecheck
bun run lint
bun run test     # starts and removes its own Postgres on port 3979
bun run build    # builds the client into client/dist
```

## License

[Apache-2.0](LICENSE). The extensions are separate software you install yourself: `pg_trgm` and `pgvector`, both under the PostgreSQL License.

# rowseek

The TypeScript client for the [rowseek](https://github.com/anbturki/rowseek) search server. It has no dependencies and uses only the standard `fetch`, `Request` and `URL`.

It is not on npm yet. Build it from this folder with `bun install` and `bun run build`.

Search as the signed-in user:

```ts
import { createSearchClient } from "rowseek";

const search = createSearchClient({
  url: "https://search.example.com",
  accessToken: () => session.accessToken,
});

const page = await search.query("notes", { mode: "keyword", text: "harbour" });

for await (const hit of search.iterate("notes", { mode: "keyword", text: "harbour" })) {
  console.log(hit.row.title);
}
```

Manage indexes from your own server:

```ts
import { createAdminClient } from "rowseek";

const admin = createAdminClient({ url, adminKey });

await admin.indexes.create({
  name: "notes",
  source: { table: "notes" },
  fields: [{ column: "title", weight: "A" }, { column: "body" }],
});
```

A refusal throws a `SearchError` with a stable `code`, the HTTP `status` and the `requestId` to look for in the server's log.

Provided as is, with no promised support. Apache-2.0.

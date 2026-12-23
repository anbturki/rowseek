import { afterAll, beforeAll, expect, test } from "bun:test";
import { Client } from "pg";
import {
  type AdminClient,
  createAdminClient,
  createSearchClient,
  SearchError,
  type SearchQuery,
} from "../../client/src/index";
import { DEFAULT_SEARCH_SETTINGS } from "../src/constants";
import { startEmbeddingServer } from "./embedding-server";
import { OWNER_DATABASE_URL, startServer, tokenOf } from "./search-server";

const INDEX = "notes";
const HARBOUR: SearchQuery = { mode: "keyword", text: "harbour" };

const database = new Client({ connectionString: OWNER_DATABASE_URL });
let embeddings: ReturnType<typeof startEmbeddingServer>;
let server: Awaited<ReturnType<typeof startServer>>;
let admin: AdminClient;

function clientOf(accessToken?: () => Promise<string>) {
  return createSearchClient({ url: server.url, accessToken });
}

const as = (subject: string) => clientOf(() => tokenOf({ subject }));

async function titlesOf(
  client: ReturnType<typeof createSearchClient>,
  query: SearchQuery,
  index = INDEX,
): Promise<readonly unknown[]> {
  const titles: unknown[] = [];
  for await (const hit of client.iterate(index, query, { limit: 1 })) {
    titles.push(hit.row.title);
  }
  return titles.sort();
}

async function until(
  what: string,
  isTrue: () => Promise<boolean>,
): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (!(await isTrue())) {
    if (Date.now() > deadline) throw new Error(`timed out: ${what}`);
    await Bun.sleep(50);
  }
}

const whenReady = (index: string) =>
  until(`${index} is ready`, async () => {
    return (await admin.indexes.get(index)).status === "ready";
  });

const syncOf = async (index: string) => (await admin.indexes.get(index)).sync;

async function codeOf(work: Promise<unknown>): Promise<string | null> {
  const error = await work.then(
    () => null,
    (failure: unknown) => failure,
  );
  if (error instanceof SearchError) return error.code;
  throw new Error("expected a refusal", { cause: error });
}

beforeAll(async () => {
  await database.connect();
  embeddings = startEmbeddingServer();
  server = await startServer(embeddings.url);
  admin = createAdminClient({ url: server.url, adminKey: server.adminKey });
});

afterAll(async () => {
  await server?.close();
  embeddings?.close();
  await database.end();
});

test("an index follows its table and answers each caller only the rows it may read", async () => {
  await admin.indexes.create({
    name: INDEX,
    source: { table: "notes" },
    fields: [{ column: "title", weight: "A" }, { column: "body" }],
    filters: ["is_public"],
  });
  await whenReady(INDEX);

  const alice = as("alice");
  const bob = as("bob");
  expect(await titlesOf(alice, HARBOUR)).toEqual([
    "Harbour budget",
    "Harbour walk",
  ]);
  expect(await titlesOf(bob, HARBOUR)).toEqual([
    "Harbour salary",
    "Harbour walk",
  ]);
  expect(await titlesOf(clientOf(), HARBOUR)).toEqual(["Harbour walk"]);
  expect(await titlesOf(admin, HARBOUR)).toHaveLength(3);
  expect(await titlesOf(alice, { mode: "keyword", text: "salary" })).toEqual(
    [],
  );

  const [hit] = (await alice.query(INDEX, HARBOUR)).data;
  expect(Object.keys(hit?.row ?? {})).not.toContain("moderator_note");

  await database.query(
    "insert into notes (owner_id, title, body) values ('alice', 'Ferry', 'The ferry leaves at noon.'), ('bob', 'Ferry pay', 'Ferry crew pay.')",
  );
  const ferry: SearchQuery = { mode: "keyword", text: "ferry" };
  expect(await titlesOf(alice, ferry)).toEqual(["Ferry"]);

  await database.query(
    "update notes set title = 'Lantern', body = 'A lantern.' where title = 'Ferry'",
  );
  expect(await titlesOf(alice, ferry)).toEqual([]);
  expect(await titlesOf(alice, { mode: "keyword", text: "lantern" })).toEqual([
    "Lantern",
  ]);

  await database.query(
    "update notes set owner_id = 'bob' where title = 'Lantern'",
  );
  expect(await titlesOf(alice, { mode: "keyword", text: "lantern" })).toEqual(
    [],
  );

  await database.query("delete from notes where title = 'Ferry pay'");
  expect(await titlesOf(bob, ferry)).toEqual([]);
}, 30_000);

test("no token, key or query gets a caller past its own role", async () => {
  const forged = clientOf(() =>
    tokenOf({ subject: "bob", secret: "another-secret-0123456789abcdefghij" }),
  );
  expect(await codeOf(forged.query(INDEX, HARBOUR))).toBe("token_invalid");
  const asOwner = clientOf(() =>
    tokenOf({ subject: "bob", role: "app_owner" }),
  );
  expect(await codeOf(asOwner.query(INDEX, HARBOUR))).toBe("token_invalid");

  const alice = as("alice");
  const explained = alice.query(INDEX, { ...HARBOUR, explain: true });
  expect(await codeOf(explained)).toBe("admin_key_required");
  const token = await tokenOf({ subject: "alice" });
  const notAdmin = createAdminClient({ url: server.url, adminKey: token });
  expect(await codeOf(notAdmin.indexes.list())).toBe("admin_key_required");

  const first = await as("bob").query(INDEX, HARBOUR, { limit: 1 });
  const cursor = first.nextCursor ?? "";
  expect(await codeOf(alice.query(INDEX, HARBOUR, { cursor }))).toBe(
    "cursor_invalid",
  );

  await admin.indexes.create({
    name: "moderation",
    source: { table: "notes" },
    fields: [{ column: "moderator_note" }],
  });
  await whenReady("moderation");
  const hidden: SearchQuery = { mode: "keyword", text: "sensitive" };
  expect(await codeOf(alice.query("moderation", hidden))).toBe("forbidden");
}, 30_000);

test("vectors made by the server rank by meaning under the same row security", async () => {
  await database.query("create extension if not exists vector");
  await admin.indexes.create({
    name: "notes-by-meaning",
    source: { table: "notes" },
    fields: [{ column: "title" }],
    embedding: {
      model: "self-hosted/all-minilm",
      dimensions: 384,
      columns: ["title", "body"],
    },
  });
  await whenReady("notes-by-meaning");
  const byMeaning: SearchQuery = {
    mode: "vector",
    text: "ship dock",
    maxDistance: 0.5,
  };
  expect(await titlesOf(as("alice"), byMeaning, "notes-by-meaning")).toEqual([
    "Harbour budget",
    "Harbour walk",
  ]);
  const hybrid = await as("bob").query("notes-by-meaning", {
    mode: "hybrid",
    text: "garden",
  });
  expect(hybrid.data[0]?.row.title).toBe("Garden");
}, 30_000);

test("a row edited to be public is not found by the text it held before", async () => {
  const holdChanges = (until: string) =>
    database.query(`update _search.changes set retry_at = now() + $1`, [until]);
  await database.query(
    "insert into notes (owner_id, title, body) values ('bob', 'Merger', 'The codeword is quartz.')",
  );
  const former: SearchQuery = {
    mode: "keyword",
    text: "quartz",
    highlight: true,
  };
  expect(await titlesOf(as("bob"), former)).toEqual(["Merger"]);

  await database.query("begin");
  await database.query(
    "update notes set is_public = true, body = 'Nothing to see.' where title = 'Merger'",
  );
  await holdChanges("1 hour");
  await database.query("commit");
  const misspelt: SearchQuery = {
    mode: "keyword",
    text: "quarts",
    typoTolerance: true,
  };
  const formerMeaning: SearchQuery = { mode: "hybrid", text: "quartz" };
  expect(await titlesOf(as("alice"), former)).toEqual([]);
  expect(await titlesOf(as("alice"), misspelt)).toEqual([]);
  expect(
    await titlesOf(as("alice"), formerMeaning, "notes-by-meaning"),
  ).not.toContain("Merger");

  await holdChanges("0");
  expect(
    await titlesOf(as("alice"), { mode: "keyword", text: "nothing" }),
  ).toEqual(["Merger"]);
}, 30_000);

test("a query that will be refused is never sent to the embedding model", async () => {
  const before = embeddings.embedded.length;
  const alice = as("alice");
  const tooLong = "x".repeat(50_000);
  const refused: readonly SearchQuery[] = [
    { mode: "vector", text: "   " },
    { mode: "vector", text: tooLong },
    {
      mode: "vector",
      text: "ship",
      filters: [{ field: "missing", operator: "eq", value: "a" }],
    },
  ];
  for (const query of refused) {
    const code = await codeOf(alice.query("notes-by-meaning", query));
    expect(code).not.toBe("internal_error");
  }
  const badCursor = alice.query(
    "notes-by-meaning",
    { mode: "vector", text: "ship" },
    { cursor: "not-a-cursor" },
  );
  expect(await codeOf(badCursor)).toBe("cursor_invalid");
  const sent = embeddings.embedded.slice(before);
  for (const text of ["   ", tooLong, "ship"]) {
    expect(sent).not.toContain(text);
  }
}, 30_000);

test("a table owner's own cast never runs as the search login", async () => {
  await database.query(`
    set role app_owner;
    create type grade as enum ('low', 'high');
    create table cast_runs (ran_as text);
    grant insert on cast_runs to public;
    create function record_run(grade) returns text language plpgsql as $$
      begin
        insert into public.cast_runs values (current_user);
        return format('%s', $1);
      end $$;
    -- Immutable, so Postgres may run it while it plans.
    create function grade_text(grade) returns text language plpgsql immutable
      as $$ begin return public.record_run($1); end $$;
    create cast (grade as text) with function grade_text(grade);
    create table graded (id grade primary key, title text not null);
    grant select on graded to anon;
    reset role`);
  await admin.indexes.create({
    name: "graded",
    source: { table: "graded" },
    fields: [{ column: "title" }],
  });
  await whenReady("graded");
  await database.query("insert into graded values ('low', 'Pebble')");
  const pebble: SearchQuery = { mode: "keyword", text: "pebble" };
  expect(await titlesOf(admin, pebble, "graded")).toEqual(["Pebble"]);
  await database.query("update graded set title = 'Boulder'");
  const boulder: SearchQuery = { mode: "keyword", text: "boulder" };
  expect(await titlesOf(admin, boulder, "graded")).toEqual(["Boulder"]);
  const runs = await database.query("select distinct ran_as from cast_runs");
  expect(runs.rows.map((row) => row.ran_as)).not.toContain("search");
}, 30_000);

/** Holds a table until a request waits for it inside its transaction, then ends that request's connection. */
const cutWaiting = (table: string) => `
  do $$ begin
    lock table ${table} in access exclusive mode;
    loop
      perform pg_terminate_backend(pid) from pg_stat_activity
        where wait_event_type = 'Lock' and datname = current_database();
      exit when found;
      perform pg_sleep(0.05);
      perform pg_stat_clear_snapshot();
    end loop;
  end $$`;

test("a connection lost inside a transaction fails one request, not the server", async () => {
  const token = await tokenOf({ subject: "alice" });
  const ask = () =>
    fetch(`${server.url}/v1/indexes/${INDEX}/query`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(HARBOUR),
    });
  const cut = database.query(cutWaiting("notes"));
  let answer = await ask();
  while (answer.ok) answer = await ask();
  await cut;
  expect(answer.status).toBe(500);
  expect((await ask()).status).toBe(200);
}, 30_000);

test("a row made public during a query is not found by its former text", async () => {
  await database.query(
    "insert into notes (owner_id, title, body) values ('bob', 'Ledger', 'zircon')",
  );
  const former: SearchQuery = { mode: "hybrid", text: "zircon" };
  expect(await titlesOf(as("bob"), former, "notes-by-meaning")).toContain(
    "Ledger",
  );
  let committed: Promise<unknown> = Promise.resolve();
  // The lock holds the read of the rows back until the edit commits, after the ranking was read.
  embeddings.beforeAnswer("zircon", async () => {
    await database.query("begin");
    await database.query("lock table notes in access exclusive mode");
    await database.query(
      "update notes set is_public = true, body = 'plain' where title = 'Ledger'",
    );
    committed = Bun.sleep(500).then(() => database.query("commit"));
  });
  const found = await titlesOf(as("alice"), former, "notes-by-meaning");
  await committed;
  expect(found).not.toContain("Ledger");
}, 30_000);

test("an embedding service that is down or refuses a row hides no row from keyword search", async () => {
  await database.query(`
    create table anchors (id int primary key, title text not null);
    alter table anchors owner to app_owner;
    insert into anchors values (1, 'anchor one'), (2, 'anchor refused'), (3, 'anchor three')`);
  embeddings.refuse("anchor refused");
  const name = "anchors";
  const embedding = {
    model: "self-hosted/all-minilm",
    dimensions: 384,
    columns: ["title"],
  } as const;
  await admin.indexes.create({
    name,
    source: { table: name },
    fields: [{ column: "title" }],
    embedding,
  });
  await whenReady(name);
  const anchor: SearchQuery = { mode: "keyword", text: "anchor" };
  const vector = embeddings.vectorOf("tree");
  const byMeaning: SearchQuery = { mode: "vector", vector };
  expect(await titlesOf(admin, anchor, name)).toEqual([
    "anchor one",
    "anchor refused",
    "anchor three",
  ]);
  await until("the refused row alone has failed", async () => {
    const { pending, failed } = await syncOf(name);
    return pending === 0 && failed === 1;
  });
  expect(await titlesOf(admin, byMeaning, name)).toEqual([
    "anchor one",
    "anchor three",
  ]);

  embeddings.setDown(true);
  await database.query(`
    update anchors set title = 'capstan one' where id = 1;
    insert into anchors select n, 'capstan ' || n from generate_series(11, 18) n`);
  const capstan: SearchQuery = { mode: "keyword", text: "capstan" };
  await until("the new text is found", async () => {
    return (await titlesOf(admin, capstan, name)).length === 9;
  });
  expect(await titlesOf(admin, anchor, name)).not.toContain("capstan one");
  expect(await titlesOf(admin, byMeaning, name)).toEqual(["anchor three"]);
  // Longer than the tries a row gets take.
  await Bun.sleep(4_000);
  expect(await syncOf(name)).toMatchObject({
    pending: 9,
    failed: 1,
    lastFailure: "unavailable",
  });
  embeddings.setDown(false);
  await until("the vectors are made", async () => {
    return (await titlesOf(admin, byMeaning, name)).length === 10;
  });
}, 60_000);

test("a rebuild or drop that has to wait holds up nobody else's reads", async () => {
  const reader = new Client({ connectionString: OWNER_DATABASE_URL });
  await reader.connect();
  const longestReadDuring = async (work: Promise<unknown>) => {
    let isDone = false;
    const settled = work.finally(() => {
      isDone = true;
    });
    settled.catch(() => undefined);
    let longest = 0;
    while (!isDone) {
      const from = performance.now();
      await database.query("select count(*) from anchors");
      longest = Math.max(longest, performance.now() - from);
      await Bun.sleep(20);
    }
    return longest;
  };
  try {
    await reader.query("begin");
    await reader.query("select count(*) from anchors");
    const rebuild = admin.indexes.rebuild("anchors");
    expect(await longestReadDuring(rebuild)).toBeLessThan(1_000);
    await rebuild;
    const drop = admin.indexes.remove("anchors");
    const refusal = codeOf(drop);
    expect(await longestReadDuring(drop)).toBeLessThan(1_000);
    expect(await refusal).toBe("search_query_timeout");
    await reader.query("commit");
    await admin.indexes.remove("anchors");
  } finally {
    await reader.end();
  }
}, 30_000);

test("a misspelt query still leaves out what it excludes", async () => {
  const titles = (text: string) => titlesOf(admin, { mode: "keyword", text });
  expect(await titles("harbourr")).toContain("Harbour walk");
  const without = await titles("harbourr -walk");
  expect(without).toContain("Harbour salary");
  expect(without).not.toContain("Harbour walk");
  expect(await titles('harbourr -"harbour walk"')).not.toContain(
    "Harbour walk",
  );
}, 30_000);

test("a rebuild during the first fill does not bring back a row's former text", async () => {
  const name = "ledgers";
  await database.query(`
    create table ledgers (id int primary key, title text not null);
    alter table ledgers owner to app_owner;
    insert into ledgers values (1, 'umbrage')`);
  let isRebuilt = false;
  embeddings.beforeAnswer("umbrage", async () => {
    if (isRebuilt) return;
    isRebuilt = true;
    await database.query("update ledgers set title = 'plain' where id = 1");
    await admin.indexes.rebuild(name);
  });
  await admin.indexes.create({
    name,
    source: { table: name },
    fields: [{ column: "title" }],
    embedding: {
      model: "self-hosted/all-minilm",
      dimensions: 384,
      columns: ["title"],
    },
  });
  await whenReady(name);
  expect(isRebuilt).toBe(true);
  const titles = (text: string) =>
    titlesOf(admin, { mode: "keyword", text }, name);
  expect(await titles("umbrage")).toEqual([]);
  expect(await titles("plain")).toEqual(["plain"]);
}, 30_000);

test("rows the embedding service fails on do not keep the rows behind them from their vectors", async () => {
  const name = "crates";
  await database.query(`
    create table crates (id int primary key, title text not null);
    alter table crates owner to app_owner`);
  await admin.indexes.create({
    name,
    source: { table: name },
    fields: [{ column: "title" }],
    embedding: {
      model: "self-hosted/all-minilm",
      dimensions: 384,
      columns: ["title"],
    },
  });
  await whenReady(name);
  const { syncBatchSize } = DEFAULT_SEARCH_SETTINGS;
  const failingRows = 3 * syncBatchSize;
  // Keys sort as text: a batch of refused rows, two batches that each hold one row the service fails on, then a good row.
  for (let at = 0; at < syncBatchSize; at += 1) {
    embeddings.refuse(`crate ${1_000 + at}`);
  }
  embeddings.failOn(`crate ${1_000 + syncBatchSize}`);
  embeddings.failOn(`crate ${1_000 + 2 * syncBatchSize}`);
  await database.query(
    "insert into crates select n, 'crate ' || n from generate_series(1000, $1::int) n",
    [1_000 + failingRows],
  );
  // A query would sync the row itself; asking for the index does not.
  await until("only the rows it fails on have no vector", async () => {
    const { pending, failed } = await syncOf(name);
    return pending + failed === syncBatchSize + 2;
  });
}, 30_000);

\getenv search_password SEARCH_DB_PASSWORD

create role app_owner nologin;
create role anon nologin;
create role authenticated nologin;

-- The server's login: no superuser, and no right of its own on your tables.
-- It becomes the table's owner to build the index, and the caller's role to answer.
create role search login noinherit password :'search_password';
grant app_owner, anon, authenticated to search with inherit false, set true;
create schema _search authorization search;

-- Optional: finds words spelt a little wrong.
create extension if not exists pg_trgm;

grant create on schema public to app_owner;
grant usage on schema public to anon, authenticated;

set role app_owner;

create table notes (
  id bigint generated always as identity primary key,
  owner_id text not null,
  is_public boolean not null default false,
  title text not null,
  body text not null,
  moderator_note text
);

alter table notes enable row level security;

create policy public_notes on notes for select
  to anon, authenticated
  using (is_public);

create policy own_notes on notes for select
  to authenticated
  using (owner_id = (select current_setting('request.jwt.claims', true)::json ->> 'sub'));

-- No caller may read `moderator_note`.
grant select (id, owner_id, is_public, title, body) on notes to anon, authenticated;

insert into notes (owner_id, is_public, title, body, moderator_note) values
  ('alice', false, 'Harbour budget', 'The harbour repair needs a second quote before March.', 'checked'),
  ('alice', true,  'Harbour walk',   'A public walk along the harbour on Sunday morning.', null),
  ('bob',   false, 'Harbour salary', 'Draft salary plan for the harbour team.', 'sensitive'),
  ('bob',   false, 'Garden',         'Tomatoes and beans for the spring garden.', null);

reset role;

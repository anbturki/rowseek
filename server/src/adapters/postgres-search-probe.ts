import type { SearchProbe } from "../application/search-index";
import {
  isOneOf,
  SEARCH_CAPABILITY,
  SEARCH_EXTENSION,
  SEARCH_LANGUAGES,
  type SearchCapability,
  type SearchLanguage,
} from "../constants";
import type { SearchSql } from "./postgres-search-database";
import { quotedIdentifier } from "./postgres-text";

/** Where an extension's objects sit in this database, quoted for a statement. */
export interface InstalledExtension {
  readonly schema: string;
}

/**
 * What each optional capability needs: one extension at a version, every
 * function it holds owned by a superuser or a trusted owner role, and for one
 * only a superuser may install (pgvector: no `trusted` in its control file)
 * the extension itself owned so too. A trusted extension (`pg_trgm`) is
 * owned by whoever made it, but its functions by the bootstrap superuser
 * (PostgreSQL 18 docs, CREATE EXTENSION).
 */
const CAPABILITY_EXTENSIONS = [
  {
    capability: SEARCH_CAPABILITY.typoTolerant,
    extension: SEARCH_EXTENSION.trigram,
    ownerMustBeTrusted: false,
  },
  {
    capability: SEARCH_CAPABILITY.vector,
    extension: SEARCH_EXTENSION.vector,
    ownerMustBeTrusted: true,
  },
] as const;

type ExtensionName =
  (typeof CAPABILITY_EXTENSIONS)[number]["extension"]["name"];

const EXTENSION_NAMES: readonly ExtensionName[] = CAPABILITY_EXTENSIONS.map(
  ({ extension }) => extension.name,
);

/**
 * Each extension's schema and version, whether its owner is a superuser or
 * a trusted owner role (`$2`), and whether every function it holds is: our
 * statements call its operators and casts by name, so whoever could replace
 * one of its functions could run code as the search login.
 */
const INSTALLED = `select e.extname::pg_catalog.text, n.nspname::pg_catalog.text, e.extversion,
    o.rolsuper or o.rolname operator(pg_catalog.=) any ($2::pg_catalog.text[]),
    not exists (
      select from pg_catalog.pg_depend d
      join pg_catalog.pg_proc p on p.oid operator(pg_catalog.=) d.objid
      join pg_catalog.pg_roles f on f.oid operator(pg_catalog.=) p.proowner
      where d.classid operator(pg_catalog.=) 'pg_catalog.pg_proc'::pg_catalog.regclass
        and d.refclassid operator(pg_catalog.=) 'pg_catalog.pg_extension'::pg_catalog.regclass
        and d.refobjid operator(pg_catalog.=) e.oid
        and d.deptype operator(pg_catalog.=) 'e'
        and not (f.rolsuper or f.rolname operator(pg_catalog.=) any ($2::pg_catalog.text[])))
  from pg_catalog.pg_extension e
  join pg_catalog.pg_namespace n on n.oid operator(pg_catalog.=) e.extnamespace
  join pg_catalog.pg_roles o on o.oid operator(pg_catalog.=) e.extowner
  where e.extname operator(pg_catalog.=) any ($1::pg_catalog.text[])`;

const AVAILABLE = `select name::pg_catalog.text from pg_catalog.pg_available_extensions
  where name operator(pg_catalog.=) any ($1::pg_catalog.text[])`;

/** Postgres's own configurations only: one an owner made elsewhere under the same name is never read. */
const LANGUAGES = `select cfgname::pg_catalog.text from pg_catalog.pg_ts_config
  where cfgnamespace operator(pg_catalog.=) 'pg_catalog'::pg_catalog.regnamespace`;

function versionOf(text: string): readonly number[] {
  return text.split(".").map((part) => Number.parseInt(part, 10) || 0);
}

function isAtLeast(version: string, minimum: readonly number[]): boolean {
  const parts = versionOf(version);
  for (const [index, wanted] of minimum.entries()) {
    const have = parts[index] ?? 0;
    if (have !== wanted) return have > wanted;
  }
  return true;
}

interface ExtensionRow {
  readonly name: string;
  readonly schema: string;
  readonly version: string;
  readonly isOwnerTrusted: boolean;
  readonly areFunctionsTrusted: boolean;
}

type CapabilityExtension = (typeof CAPABILITY_EXTENSIONS)[number];

/** Reads the extensions as one engine's config names its trusted owners. */
export interface ExtensionReader {
  readonly trustedOwners: readonly string[];
}

async function installedRows(
  sql: SearchSql,
  reader: ExtensionReader,
): Promise<readonly ExtensionRow[]> {
  const rows = await sql.query(INSTALLED, [
    EXTENSION_NAMES,
    reader.trustedOwners,
  ]);
  return rows.map(
    ([name, schema, version, ownerTrusted, functionsTrusted]) => ({
      name: String(name),
      schema: String(schema),
      version: String(version),
      isOwnerTrusted: ownerTrusted === true,
      areFunctionsTrusted: functionsTrusted === true,
    }),
  );
}

function isUsable(
  row: ExtensionRow | undefined,
  wanted: CapabilityExtension,
): row is ExtensionRow {
  if (row === undefined) return false;
  const isOwned = row.isOwnerTrusted || !wanted.ownerMustBeTrusted;
  const isRecent = isAtLeast(row.version, wanted.extension.minimumVersion);
  return isOwned && row.areFunctionsTrusted && isRecent;
}

function usableIn(
  rows: readonly ExtensionRow[],
  extension: ExtensionName,
): InstalledExtension | null {
  const wanted = CAPABILITY_EXTENSIONS.find(
    (entry) => entry.extension.name === extension,
  );
  const row = rows.find((each) => each.name === extension);
  if (wanted === undefined || !isUsable(row, wanted)) return null;
  return { schema: quotedIdentifier(row.schema) };
}

/** Each optional extension where it is usable in this database, else `null`. */
export interface InstalledExtensions {
  readonly vector: InstalledExtension | null;
  readonly trigram: InstalledExtension | null;
}

export async function installedExtensions(
  sql: SearchSql,
  reader: ExtensionReader,
): Promise<InstalledExtensions> {
  const rows = await installedRows(sql, reader);
  return {
    vector: usableIn(rows, SEARCH_EXTENSION.vector.name),
    trigram: usableIn(rows, SEARCH_EXTENSION.trigram.name),
  };
}

async function languagesOf(sql: SearchSql): Promise<readonly SearchLanguage[]> {
  const rows = await sql.query(LANGUAGES);
  const names = rows.map(([name]) => String(name));
  return names.filter((name) => isOneOf(SEARCH_LANGUAGES, name));
}

/** What this database can do now, what its server has but the database has not turned on as a trusted owner, and its languages. */
export async function probeDatabase(
  sql: SearchSql,
  reader: ExtensionReader,
): Promise<SearchProbe> {
  const installed = await installedRows(sql, reader);
  const serverRows = await sql.query(AVAILABLE, [EXTENSION_NAMES]);
  const onServer = serverRows.map(([name]) => String(name));
  const capabilities: SearchCapability[] = [SEARCH_CAPABILITY.keyword];
  const available: SearchCapability[] = [];
  for (const wanted of CAPABILITY_EXTENSIONS) {
    const { capability, extension } = wanted;
    const row = installed.find((each) => each.name === extension.name);
    if (isUsable(row, wanted)) {
      capabilities.push(capability);
    } else if (onServer.includes(extension.name)) {
      available.push(capability);
    }
  }
  return { capabilities, available, languages: await languagesOf(sql) };
}

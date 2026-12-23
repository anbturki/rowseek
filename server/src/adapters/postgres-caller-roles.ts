import type { PostgresSearchDatabase } from "./postgres-search-database";

const ROLES = `select r.rolname::pg_catalog.text, r.rolsuper or r.rolbypassrls,
    pg_catalog.pg_has_role(current_user, r.oid, $2)
  from pg_catalog.pg_roles r where r.rolname operator(pg_catalog.=) any ($1::pg_catalog.text[])`;

const LOGIN = `select r.rolsuper, pg_catalog.current_setting('server_version_num')::pg_catalog.int4
  from pg_catalog.pg_roles r where r.rolname operator(pg_catalog.=) current_user`;

/** `pg_has_role(..., 'SET')` came with the grant option of that name in PostgreSQL 16; before it, membership was enough to `set role`. */
const SET_PRIVILEGE_SINCE = 160_000;

/** Refuses to serve callers under a role that is missing, that this login may not take, or that row level security does not bind. Answers whether the login is a superuser. */
export function checkCallerRoles(
  database: PostgresSearchDatabase,
  roles: readonly string[],
): Promise<{ readonly isSuperuser: boolean }> {
  return database.transaction(async (sql) => {
    const [login] = await sql.query(LOGIN);
    const [isSuperuser, version] = login ?? [];
    const privilege = Number(version) >= SET_PRIVILEGE_SINCE ? "SET" : "MEMBER";
    const rows = await sql.query(ROLES, [roles, privilege]);
    const found = new Map(rows.map(([name, ...rest]) => [String(name), rest]));
    for (const role of roles) {
      const [isUnbound, isSettable] = found.get(role) ?? [];
      if (isUnbound === undefined) {
        throw new Error(`the caller role "${role}" does not exist`);
      }
      if (isUnbound === true) {
        throw new Error(
          `the caller role "${role}" is a superuser or has BYPASSRLS, so row level security would not apply to it`,
        );
      }
      if (isSettable !== true) {
        throw new Error(
          `this server's login may not SET ROLE to "${role}": grant it that role`,
        );
      }
    }
    return { isSuperuser: isSuperuser === true };
  });
}

import { Pool, type PoolClient } from "pg";
import type { PostgresSearchDatabase } from "./postgres-search-database";

export interface PostgresPoolSettings {
  readonly url: string;
  readonly size: number;
  readonly connectTimeoutMs: number;
  readonly idleTimeoutMs: number;
  readonly applicationName: string;
  onError(error: Error): void;
}

export interface PostgresDatabase extends PostgresSearchDatabase {
  close(): Promise<void>;
}

async function arrayRows(
  client: PoolClient,
  text: string,
  values: readonly unknown[] = [],
): Promise<readonly (readonly unknown[])[]> {
  const result = await client.query({
    text,
    values: [...values],
    rowMode: "array",
  });
  return result.rows;
}

/** One pool. A connection whose rollback failed is dropped, never handed to the next caller mid-transaction. */
export function createPostgresDatabase(
  settings: PostgresPoolSettings,
): PostgresDatabase {
  const pool = new Pool({
    connectionString: settings.url,
    max: settings.size,
    connectionTimeoutMillis: settings.connectTimeoutMs,
    idleTimeoutMillis: settings.idleTimeoutMs,
    application_name: settings.applicationName,
  });
  pool.on("error", settings.onError);
  /** The pool listens only to idle connections, and an error nobody listens to ends the process. */
  pool.on("connect", (client) => client.on("error", settings.onError));

  return {
    async transaction(work) {
      const client = await pool.connect();
      let broken: Error | undefined;
      try {
        await client.query("begin");
        const result = await work({
          query: (text, values) => arrayRows(client, text, values),
        });
        await client.query("commit");
        return result;
      } catch (error) {
        await client.query("rollback").catch((failed: Error) => {
          broken = failed;
        });
        throw error;
      } finally {
        client.release(broken);
      }
    },
    close: () => pool.end(),
  };
}

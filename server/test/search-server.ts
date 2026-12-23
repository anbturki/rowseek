import { SignJWT } from "jose";
import { startSearchServer } from "../src/composition";
import { loadConfig } from "../src/env";
import { createLogger } from "../src/logger";

const ADMIN_KEY = "test-only-admin-key-0123456789abcdef";
const JWT_SECRET = "test-only-jwt-secret-0123456789abcdef";
const postgresPort = process.env.TEST_POSTGRES_PORT;

function databaseUrl(user: string): string {
  return `postgres://${user}:test-only@127.0.0.1:${postgresPort}/postgres`;
}

/** The tables' administrator, as an application's own migrations would be. */
export const OWNER_DATABASE_URL = databaseUrl("postgres");

export interface TokenClaims {
  readonly subject: string;
  readonly role?: string;
  readonly secret?: string;
}

export function tokenOf(claims: TokenClaims): Promise<string> {
  const { subject, role = "authenticated", secret = JWT_SECRET } = claims;
  return new SignJWT({ role })
    .setProtectedHeader({ alg: "HS256" })
    .setSubject(subject)
    .setExpirationTime("5m")
    .sign(new TextEncoder().encode(secret));
}

/** The composed server on a free port, as `main.ts` starts it. */
export async function startServer(embeddingUrl: string) {
  const config = loadConfig({
    SEARCH_DATABASE_URL: databaseUrl("search"),
    SEARCH_ADMIN_KEY: ADMIN_KEY,
    SEARCH_JWT_SECRET: JWT_SECRET,
    SEARCH_JWT_ALLOWED_ROLES: "authenticated",
    SEARCH_ANONYMOUS_ROLE: "anon",
    SEARCH_SYNC_INTERVAL_MS: "50",
    SEARCH_SYNC_RETRY_BASE_SECONDS: "1",
    SEARCH_SYNC_RETRY_MAX_SECONDS: "1",
    SEARCH_SYNC_MAX_ATTEMPTS: "2",
    SEARCH_SYNC_CALL_DEADLINE_MS: "1000",
    SEARCH_LOG_LEVEL: process.env.TEST_LOG_LEVEL ?? "error",
    SEARCH_SELF_HOSTED_EMBEDDING_URL: embeddingUrl,
  });
  const search = await startSearchServer(
    config,
    createLogger(config.env.LOG_LEVEL),
  );
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: search.handle,
  });
  return {
    url: `http://127.0.0.1:${server.port}`,
    adminKey: ADMIN_KEY,
    async close(): Promise<void> {
      await server.stop(true);
      await search.close();
    },
  };
}

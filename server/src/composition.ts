import { createAesGcmCursorSeal } from "./adapters/aes-gcm-cursor-seal";
import { createSearchCallers } from "./adapters/jose-search-callers";
import { checkCallerRoles } from "./adapters/postgres-caller-roles";
import { createPostgresDatabase } from "./adapters/postgres-database";
import { createPostgresSearchIndex } from "./adapters/postgres-search-index";
import { createPostgresSearchRows } from "./adapters/postgres-search-rows";
import { installSearchSchema } from "./adapters/postgres-search-schema";
import { createPostgresSourceTables } from "./adapters/postgres-source-tables";
import { createIndexUseCases } from "./application/index-use-cases";
import { createIndexWorker } from "./application/index-worker";
import { SEARCH_RUNTIME_POSITION_MAX_BYTES } from "./constants";
import { createConfiguredEmbedders } from "./embeddings/configured-embedders";
import type { ServerConfig } from "./env";
import { createCors } from "./http/cors";
import { createHandler } from "./http/handler";
import { failureOf } from "./http/problem-response";
import { createRoutes } from "./http/routes";
import type { Logger } from "./logger";
import { PRODUCT_NAME } from "./product";

const now = () => new Date();

function databaseOf({ env }: ServerConfig, logger: Logger) {
  return createPostgresDatabase({
    url: env.DATABASE_URL,
    size: env.POOL_SIZE,
    connectTimeoutMs: env.CONNECT_TIMEOUT_MS,
    idleTimeoutMs: env.IDLE_TIMEOUT_MS,
    applicationName: PRODUCT_NAME,
    onError: (error) =>
      logger.error(failureOf(error), "idle database connection failed"),
  });
}

function callerRolesOf({ callers }: ServerConfig): readonly string[] {
  const { anonymousRole, jwt } = callers;
  const roles = [...(jwt?.allowedRoles ?? [])];
  if (anonymousRole !== null) roles.push(anonymousRole);
  return roles;
}

type Database = ReturnType<typeof databaseOf>;

function searchOf(config: ServerConfig, database: Database) {
  const { env, settings, endpoints } = config;
  // A query reads past the rows its caller may not see, so the engine answers more hits than a caller may ask for.
  const engineReadLimit = Math.max(
    settings.maxResultLimit + 1,
    env.MAX_SCANNED_HITS,
  );
  return {
    engine: createPostgresSearchIndex({
      database,
      settings: { ...settings, maxResultLimit: engineReadLimit },
      trustedExtensionOwners: env.TRUSTED_EXTENSION_OWNERS,
    }),
    rows: createPostgresSearchRows({
      database,
      settings,
      policySearchPath: env.POLICY_SEARCH_PATH,
    }),
    embedders: createConfiguredEmbedders({
      endpoints,
      timeoutMs: settings.embedTimeoutMs,
      fetch: (url, init) => fetch(url, init),
    }),
    settings,
    now,
  };
}

function workerOf(
  { env }: ServerConfig,
  search: ReturnType<typeof searchOf>,
  logger: Logger,
) {
  return createIndexWorker({
    ...search,
    idleMs: env.SYNC_INTERVAL_MS,
    onReadFailed: (sqlState) => logger.warn({ sqlState }, "source read failed"),
    onIndexFailed: (indexId, error) =>
      logger.warn({ indexId, ...failureOf(error) }, "index sync failed"),
    onRoundFailed: (error) => logger.error(failureOf(error), "sync failed"),
  });
}

/** Prepares the database, starts the background sync and answers the handler; the only place adapters are chosen. */
export async function startSearchServer(config: ServerConfig, logger: Logger) {
  const { env } = config;
  const database = databaseOf(config, logger);
  const { isSuperuser } = await checkCallerRoles(
    database,
    callerRolesOf(config),
  );
  if (isSuperuser) {
    logger.warn("the database login is a superuser: use a role of its own");
  }
  await installSearchSchema(database);

  const search = searchOf(config, database);
  const tables = createPostgresSourceTables(database);
  const worker = workerOf(config, search, logger);
  const callers = createSearchCallers({
    ...config.callers,
    onTokenRefused: (reason) => logger.info({ reason }, "token refused"),
  });
  const routes = createRoutes({
    callers,
    tables,
    indexes: createIndexUseCases({
      ...search,
      tables,
      onBackfillDue: worker.wake,
    }),
    search: {
      ...search,
      seal: createAesGcmCursorSeal(
        env.ADMIN_KEY,
        SEARCH_RUNTIME_POSITION_MAX_BYTES,
      ),
      scanBounds: {
        maxScanned: env.MAX_SCANNED_HITS,
        batchHits: env.SCAN_BATCH_HITS,
        maxEngineReads: env.MAX_ENGINE_READS,
      },
    },
    now,
  });

  return {
    handle: createHandler({
      routes,
      cors: createCors(env.CORS_ORIGINS),
      logger,
      isReady: () =>
        database
          .transaction((sql) => sql.query("select 1"))
          .then(() => true)
          .catch(() => false),
    }),
    async close(): Promise<void> {
      await worker.close();
      await database.close();
    },
  };
}

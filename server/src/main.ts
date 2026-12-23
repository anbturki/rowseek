import { startSearchServer } from "./composition";
import { loadConfig } from "./env";
import { failureOf, refusalResponse } from "./http/problem-response";
import { createLogger } from "./logger";

/** Room for a vector of the widest index and a query's filters. */
const MAX_REQUEST_BODY_BYTES = 1_048_576;

const config = loadConfig(process.env);
const logger = createLogger(config.env.LOG_LEVEL);
const search = await startSearchServer(config, logger).catch(
  (error: unknown) => {
    const message = error instanceof Error ? error.message : undefined;
    logger.fatal({ ...failureOf(error), message }, "could not start");
    process.exit(1);
  },
);

const server = Bun.serve({
  port: config.env.HTTP_PORT,
  maxRequestBodySize: MAX_REQUEST_BODY_BYTES,
  fetch: search.handle,
  error: (error) => refusalResponse(logger, error, ""),
});
logger.info({ port: server.port }, "listening");

async function shutDown(): Promise<void> {
  await server.stop();
  await search.close();
  process.exit(0);
}

process.on("SIGTERM", shutDown);
process.on("SIGINT", shutDown);

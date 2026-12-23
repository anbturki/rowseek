import pino from "pino";

export const LOG_LEVELS = [
  "trace",
  "debug",
  "info",
  "warn",
  "error",
  "fatal",
  "silent",
] as const;

export type LogLevel = (typeof LOG_LEVELS)[number];

/** JSON lines on stdout. Never a pino `transport`: under Bun it runs in a worker thread whose module resolution does not survive a bundle. The redaction list is a backstop. */
export function createLogger(level: LogLevel) {
  return pino({
    level,
    redact: ["*.authorization", "*.token", "*.secret", "*.password"],
  });
}

export type Logger = ReturnType<typeof createLogger>;

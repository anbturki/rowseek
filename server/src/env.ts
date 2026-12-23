import { z } from "zod";
import { JWT_KEY_SOURCE, type JwtKeys } from "./adapters/jose-search-callers";
import {
  DEFAULT_SEARCH_SETTINGS,
  EMBEDDING_ENDPOINT,
  POSTGRES_IDENTIFIER_MAX_BYTES,
  SEARCH_KEYWORD_SCORE_SCALINGS,
  SEARCH_LANGUAGES,
  SEARCH_SETTINGS_BOUNDS,
  SEARCH_STALE_VECTOR_MODES,
  SEARCH_VECTOR_METRICS,
  type SearchNumberSetting,
  type SearchSettingsDocument,
} from "./constants";
import type { EmbeddingEndpointSettings } from "./embeddings/configured-embedders";
import { LOG_LEVELS } from "./logger";
import { ENV_PREFIX } from "./product";

/** HS256 needs a key at least as long as its hash (RFC 7518 section 3.2); the admin key is held to the same. */
const SECRET_MIN_LENGTH = 32;
const LOOPBACK_HOSTS = ["localhost", "127.0.0.1", "[::1]"];

const listOf = (text: string) =>
  text
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item !== "");

const role = z.string().min(1).max(POSTGRES_IDENTIFIER_MAX_BYTES);
const list = z.string().default("").transform(listOf);
const httpUrl = z.url({ protocol: /^https?$/ });
const flag = z.enum(["true", "false"]).default("false");

function whole(fallback: number, minimum: number, maximum: number) {
  return z.coerce.number().int().min(minimum).max(maximum).default(fallback);
}

const serverSchema = z
  .object({
    DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/ }),
    ADMIN_KEY: z.string().min(SECRET_MIN_LENGTH),
    HTTP_PORT: whole(3971, 1, 65_535),
    LOG_LEVEL: z.enum(LOG_LEVELS).default("info"),
    CORS_ORIGINS: list,

    ANONYMOUS_ROLE: role.optional(),
    JWT_SECRET: z.string().min(SECRET_MIN_LENGTH).optional(),
    JWKS_URL: httpUrl.optional(),
    JWKS_ALLOW_HTTP: flag,
    JWT_ISSUER: z.string().min(1).optional(),
    JWT_AUDIENCE: z.string().min(1).optional(),
    JWT_ROLE_CLAIM: z.string().min(1).default("role"),
    JWT_DEFAULT_ROLE: role.optional(),
    JWT_ALLOWED_ROLES: list,

    POLICY_SEARCH_PATH: z.string().min(1).default("public"),
    TRUSTED_EXTENSION_OWNERS: list,

    OPENAI_API_KEY: z.string().min(1).optional(),
    OPENAI_URL: httpUrl.optional(),
    SELF_HOSTED_EMBEDDING_URL: httpUrl.optional(),

    POOL_SIZE: whole(10, 2, 200),
    CONNECT_TIMEOUT_MS: whole(5_000, 100, 60_000),
    IDLE_TIMEOUT_MS: whole(30_000, 1_000, 600_000),
    SYNC_INTERVAL_MS: whole(1_000, 50, 3_600_000),
    MAX_SCANNED_HITS: whole(1_000, 1, 10_000),
    SCAN_BATCH_HITS: whole(100, 1, 1_000),
    MAX_ENGINE_READS: whole(20, 1, 100),
  })
  .superRefine((env, context) => {
    const refuse = (path: keyof typeof env, message: string) =>
      context.addIssue({ code: "custom", path: [path], message });
    if (env.JWT_SECRET !== undefined && env.JWKS_URL !== undefined) {
      refuse("JWKS_URL", "set a secret or a key set, not both");
    }
    const isPlain = env.JWKS_URL?.startsWith("http:") ?? false;
    const host =
      env.JWKS_URL === undefined ? "" : new URL(env.JWKS_URL).hostname;
    const isAllowed =
      env.JWKS_ALLOW_HTTP === "true" || LOOPBACK_HOSTS.includes(host);
    if (isPlain && !isAllowed) refuse("JWKS_URL", "must be https");
    const hasKeys = env.JWT_SECRET !== undefined || env.JWKS_URL !== undefined;
    if (hasKeys && !env.JWT_ALLOWED_ROLES.length) {
      refuse("JWT_ALLOWED_ROLES", "name the roles a token may read as");
    }
    const fallback = env.JWT_DEFAULT_ROLE;
    const isFallbackAllowed =
      fallback === undefined || env.JWT_ALLOWED_ROLES.includes(fallback);
    if (!isFallbackAllowed) {
      refuse("JWT_DEFAULT_ROLE", "must be one of the allowed roles");
    }
  });

const SETTING_NAMES = Object.keys(
  SEARCH_SETTINGS_BOUNDS,
) as readonly SearchNumberSetting[];

/** `maxResultLimit` as `MAX_RESULT_LIMIT`. */
function variableOf(setting: string): string {
  return setting.replace(/[A-Z]/g, (letter) => `_${letter}`).toUpperCase();
}

const choicesSchema = z.object({
  DEFAULT_LANGUAGE: z
    .enum(SEARCH_LANGUAGES)
    .default(DEFAULT_SEARCH_SETTINGS.defaultLanguage),
  DEFAULT_VECTOR_METRIC: z
    .enum(SEARCH_VECTOR_METRICS)
    .default(DEFAULT_SEARCH_SETTINGS.defaultVectorMetric),
  DEFAULT_STALE_VECTORS: z
    .enum(SEARCH_STALE_VECTOR_MODES)
    .default(DEFAULT_SEARCH_SETTINGS.defaultStaleVectors),
  KEYWORD_SCORE_SCALING: z
    .enum(SEARCH_KEYWORD_SCORE_SCALINGS)
    .default(DEFAULT_SEARCH_SETTINGS.keywordScoreScaling),
});

type Variables = Readonly<Record<string, string | undefined>>;

/** The product's variables with the prefix taken off; an empty one counts as unset, as compose files write them. */
function ownVariables(source: Variables): Variables {
  const own: Record<string, string> = {};
  for (const [name, value] of Object.entries(source)) {
    const isOwn = name.startsWith(ENV_PREFIX);
    if (isOwn && value) own[name.slice(ENV_PREFIX.length)] = value;
  }
  return own;
}

/** Names each bad variable and why, never its value. */
function parsed<Schema extends z.ZodType>(
  schema: Schema,
  own: Variables,
): z.infer<Schema> {
  const result = schema.safeParse(own);
  if (result.success) return result.data;
  const problems = result.error.issues.map(
    ({ path, message }) => `${ENV_PREFIX}${path.join(".")}: ${message}`,
  );
  throw new Error(`invalid configuration\n${problems.join("\n")}`);
}

function settingsOf(own: Variables): SearchSettingsDocument {
  const choices = parsed(choicesSchema, own);
  const numbers: Partial<Record<SearchNumberSetting, number>> = {};
  for (const setting of SETTING_NAMES) {
    const { minimum, maximum } = SEARCH_SETTINGS_BOUNDS[setting];
    const variable = variableOf(setting);
    const fallback = DEFAULT_SEARCH_SETTINGS[setting];
    const schema = z.object({ [variable]: whole(fallback, minimum, maximum) });
    numbers[setting] = parsed(schema, own)[variable];
  }
  const settings = {
    ...DEFAULT_SEARCH_SETTINGS,
    ...numbers,
    defaultLanguage: choices.DEFAULT_LANGUAGE,
    defaultVectorMetric: choices.DEFAULT_VECTOR_METRIC,
    defaultStaleVectors: choices.DEFAULT_STALE_VECTORS,
    keywordScoreScaling: choices.KEYWORD_SCORE_SCALING,
  };
  if (settings.defaultResultLimit > settings.maxResultLimit) {
    throw new Error(
      `invalid configuration\n${ENV_PREFIX}DEFAULT_RESULT_LIMIT: above ${ENV_PREFIX}MAX_RESULT_LIMIT`,
    );
  }
  return settings;
}

const JWKS_TIMING = { timeoutMs: 5_000, cacheMs: 600_000, cooldownMs: 30_000 };

function jwtKeysOf(secret?: string, jwksUrl?: string): JwtKeys | null {
  if (secret !== undefined) return { from: JWT_KEY_SOURCE.secret, secret };
  if (jwksUrl === undefined) return null;
  return { from: JWT_KEY_SOURCE.jwks, url: new URL(jwksUrl), ...JWKS_TIMING };
}

export function loadConfig(source: Variables) {
  const own = ownVariables(source);
  const env = parsed(serverSchema, own);
  const keys = jwtKeysOf(env.JWT_SECRET, env.JWKS_URL);
  const jwt = keys && {
    keys,
    issuer: env.JWT_ISSUER ?? null,
    audience: env.JWT_AUDIENCE ?? null,
    roleClaim: env.JWT_ROLE_CLAIM,
    defaultRole: env.JWT_DEFAULT_ROLE ?? null,
    allowedRoles: env.JWT_ALLOWED_ROLES,
  };
  const endpoints: EmbeddingEndpointSettings = {
    [EMBEDDING_ENDPOINT.openai]: {
      url: env.OPENAI_URL ?? null,
      apiKey: env.OPENAI_API_KEY ?? null,
    },
    [EMBEDDING_ENDPOINT.selfHosted]: {
      url: env.SELF_HOSTED_EMBEDDING_URL ?? null,
      apiKey: null,
    },
  };
  return {
    env,
    settings: settingsOf(own),
    callers: {
      adminKey: env.ADMIN_KEY,
      anonymousRole: env.ANONYMOUS_ROLE ?? null,
      jwt,
    },
    endpoints,
  };
}

export type ServerConfig = ReturnType<typeof loadConfig>;

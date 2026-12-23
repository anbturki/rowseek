import { createHash, timingSafeEqual } from "node:crypto";
import {
  createRemoteJWKSet,
  errors,
  type JWTPayload,
  type JWTVerifyOptions,
  jwtVerify,
} from "jose";
import {
  ADMIN_CALLER,
  type SearchCaller,
  type SearchCallers,
} from "../application/search-caller";
import { AppError } from "../errors";

export const JWT_KEY_SOURCE = { secret: "secret", jwks: "jwks" } as const;

export type JwtKeys =
  | { readonly from: typeof JWT_KEY_SOURCE.secret; readonly secret: string }
  | {
      readonly from: typeof JWT_KEY_SOURCE.jwks;
      readonly url: URL;
      readonly timeoutMs: number;
      readonly cacheMs: number;
      readonly cooldownMs: number;
    };

export interface SearchCallersConfig {
  readonly adminKey: string;
  /** Callers with no token read as this role; `null` refuses them. */
  readonly anonymousRole: string | null;
  /** `null` when no key is configured: every token is refused. */
  readonly jwt: {
    readonly keys: JwtKeys;
    readonly issuer: string | null;
    readonly audience: string | null;
    readonly roleClaim: string;
    /** The role of a token that names none; `null` refuses such a token. */
    readonly defaultRole: string | null;
    readonly allowedRoles: readonly string[];
  } | null;
  /** Why a token was refused: for the log, never the caller. */
  onTokenRefused(reason: string): void;
}

const MAX_TOKEN_LENGTH = 8_192;
const CLOCK_TOLERANCE_SECONDS = 5;
const BEARER = /^bearer +(\S+)$/i;

/** A key set is public, so an algorithm that takes a shared secret is never allowed with one (RFC 8725 section 3.1). */
const SECRET_ALGORITHMS = ["HS256"];
const KEY_SET_ALGORITHMS = [
  "RS256",
  "RS384",
  "RS512",
  "PS256",
  "PS384",
  "PS512",
  "ES256",
  "ES384",
  "ES512",
  "EdDSA",
  "Ed25519",
];

/** jose's codes for a key set it could not read: an outage, never the caller's fault. */
const UNAVAILABLE_CODES = new Set([
  "ERR_JWKS_TIMEOUT",
  "ERR_JWKS_INVALID",
  "ERR_JWK_INVALID",
  "ERR_JOSE_GENERIC",
]);

type Verify = (token: string, options: JWTVerifyOptions) => Promise<JWTPayload>;

function verifierOf(keys: JwtKeys): Verify {
  if (keys.from === JWT_KEY_SOURCE.secret) {
    const secret = new TextEncoder().encode(keys.secret);
    return async (token, options) =>
      (
        await jwtVerify(token, secret, {
          ...options,
          algorithms: SECRET_ALGORITHMS,
        })
      ).payload;
  }
  const keySet = createRemoteJWKSet(keys.url, {
    timeoutDuration: keys.timeoutMs,
    cacheMaxAge: keys.cacheMs,
    cooldownDuration: keys.cooldownMs,
  });
  return async (token, options) =>
    (
      await jwtVerify(token, keySet, {
        ...options,
        algorithms: KEY_SET_ALGORITHMS,
      })
    ).payload;
}

function digestOf(text: string): Buffer {
  return createHash("sha256").update(text).digest();
}

export function createSearchCallers(
  config: SearchCallersConfig,
): SearchCallers {
  const adminDigest = digestOf(config.adminKey);
  const { jwt } = config;
  const verify = jwt === null ? null : verifierOf(jwt.keys);

  function refused(reason: string): never {
    config.onTokenRefused(reason);
    throw new AppError("token_invalid");
  }

  async function claimsOf(token: string, now: Date): Promise<JWTPayload> {
    if (jwt === null || verify === null) refused("tokens_off");
    if (token.length > MAX_TOKEN_LENGTH) refused("too_long");
    try {
      return await verify(token, {
        issuer: jwt.issuer ?? undefined,
        audience: jwt.audience ?? undefined,
        clockTolerance: CLOCK_TOLERANCE_SECONDS,
        currentDate: now,
        requiredClaims: ["exp"],
      });
    } catch (error) {
      const isRefusal =
        error instanceof errors.JOSEError && !UNAVAILABLE_CODES.has(error.code);
      if (isRefusal) refused(error.code);
      throw new AppError("unavailable", { cause: error });
    }
  }

  function roleOf(claims: JWTPayload): string {
    const named = claims[jwt?.roleClaim ?? ""] ?? jwt?.defaultRole;
    if (typeof named !== "string") refused("role_missing");
    if (!jwt?.allowedRoles.includes(named)) refused("role_not_allowed");
    return named;
  }

  return {
    async callerOf(authorization, now): Promise<SearchCaller> {
      if (authorization === null) {
        if (config.anonymousRole === null) throw new AppError("unauthorized");
        return { role: config.anonymousRole, claims: null };
      }
      const token = BEARER.exec(authorization.trim())?.[1];
      if (token === undefined) refused("not_bearer");
      if (timingSafeEqual(digestOf(token), adminDigest)) return ADMIN_CALLER;
      const claims = await claimsOf(token, now);
      return { role: roleOf(claims), claims };
    },
  };
}

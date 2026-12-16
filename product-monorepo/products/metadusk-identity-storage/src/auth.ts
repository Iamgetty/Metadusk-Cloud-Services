import { createRemoteJWKSet, jwtVerify, type JWTPayload } from "jose";
import type { AuthenticatedTenantContext } from "./types.js";

export class AuthenticationError extends Error {
  constructor(message = "Unauthenticated.") {
    super(message);
    this.name = "AuthenticationError";
  }
}

export type TokenVerifier = (token: string) => Promise<JWTPayload>;

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Required MIS authentication setting is missing: ${name}`);
  return value;
}

export function createJwtVerifier(options: { readonly jwksCooldownDuration?: number } = {}): TokenVerifier {
  const jwksUrl = new URL(requiredEnv("MIS_JWKS_URL"));
  if (jwksUrl.protocol !== "https:") throw new Error("MIS_JWKS_URL must use HTTPS.");
  const issuer = requiredEnv("MIS_JWT_ISSUER");
  const audience = requiredEnv("MIS_JWT_AUDIENCE");
  const cooldownDuration = options.jwksCooldownDuration ?? 30_000;
  if (!Number.isSafeInteger(cooldownDuration) || cooldownDuration < 0 || cooldownDuration > 5 * 60_000) {
    throw new Error("JWKS cooldown duration must be between 0 and 5 minutes.");
  }
  const jwks = createRemoteJWKSet(jwksUrl, { cooldownDuration });
  return async (token) => {
    const { payload } = await jwtVerify(token, jwks, {
      issuer,
      audience,
      algorithms: ["RS256", "ES256"],
      clockTolerance: 5,
    });
    return payload;
  };
}

function claimString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

export function tenantContextFromClaims(
  claims: JWTPayload,
): AuthenticatedTenantContext {
  const tenantId = claimString(claims.tenant_id);
  const subjectId = claimString(claims.sub);
  const rawScopes = claims.scope ?? claims.scp;
  const scopes = Array.isArray(rawScopes)
    ? rawScopes.filter((value): value is string => typeof value === "string")
    : typeof rawScopes === "string"
      ? rawScopes.split(/\s+/).filter(Boolean)
      : [];

  if (!tenantId || !/^tnt_[A-Za-z0-9_-]{16,80}$/.test(tenantId) || !subjectId) {
    throw new AuthenticationError("Token is missing required tenant or subject claims.");
  }
  return { tenantId, subjectId, scopes };
}

export async function authenticateBearer(
  authorization: string | undefined,
  verifyToken: TokenVerifier,
): Promise<AuthenticatedTenantContext> {
  const match = authorization?.match(/^Bearer\s+([^\s]+)$/i);
  const token = match?.[1];
  if (!token) throw new AuthenticationError();
  try {
    return tenantContextFromClaims(await verifyToken(token));
  } catch (error) {
    if (error instanceof AuthenticationError) throw error;
    throw new AuthenticationError();
  }
}

/**
 * Separate MCS operator/workload verifier. MIS customer tokens must not be
 * accepted for internal control-plane operations; issuer and audience are
 * configured independently from the customer API.
 */
export function createMcsJwtVerifier(): TokenVerifier {
  const jwksUrl = new URL(requiredEnv("MIS_MCS_JWKS_URL"));
  if (jwksUrl.protocol !== "https:") throw new Error("MIS_MCS_JWKS_URL must use HTTPS.");
  const issuer = requiredEnv("MIS_MCS_JWT_ISSUER");
  const audience = requiredEnv("MIS_MCS_JWT_AUDIENCE");
  const jwks = createRemoteJWKSet(jwksUrl);
  return async (token) => {
    const { payload } = await jwtVerify(token, jwks, {
      issuer,
      audience,
      algorithms: ["RS256", "ES256"],
      clockTolerance: 5,
    });
    return payload;
  };
}

export interface McsOperatorContext {
  readonly actorId: string;
  readonly scopes: readonly string[];
}

export function mcsOperatorContextFromClaims(claims: JWTPayload): McsOperatorContext {
  const actorId = claimString(claims.sub);
  const rawScopes = claims.scope ?? claims.scp;
  const scopes = Array.isArray(rawScopes)
    ? rawScopes.filter((value): value is string => typeof value === "string")
    : typeof rawScopes === "string"
      ? rawScopes.split(/\s+/).filter(Boolean)
      : [];
  if (!actorId || actorId.length > 128) {
    throw new AuthenticationError("MCS token is missing a valid subject.");
  }
  return { actorId, scopes };
}

export async function authenticateMcsBearer(
  authorization: string | undefined,
  verifyToken: TokenVerifier,
): Promise<McsOperatorContext> {
  const match = authorization?.match(/^Bearer\s+([^\s]+)$/i);
  const token = match?.[1];
  if (!token) throw new AuthenticationError();
  try {
    return mcsOperatorContextFromClaims(await verifyToken(token));
  } catch (error) {
    if (error instanceof AuthenticationError) throw error;
    throw new AuthenticationError();
  }
}


/**
 * Independent verifier for DII-to-MIS service-principal tokens. Customer JWT
 * settings are intentionally not reused for this machine-to-machine boundary.
 */
export function createDiiServiceTokenVerifier(options: { readonly jwksCooldownDuration?: number } = {}): TokenVerifier {
  const jwksUrl = new URL(requiredEnv("MIS_DII_SERVICE_JWKS_URL"));
  if (jwksUrl.protocol !== "https:") throw new Error("MIS_DII_SERVICE_JWKS_URL must use HTTPS.");
  const issuer = requiredEnv("MIS_DII_SERVICE_JWT_ISSUER");
  const audience = requiredEnv("MIS_DII_SERVICE_JWT_AUDIENCE");
  const cooldownDuration = options.jwksCooldownDuration ?? 30_000;
  if (!Number.isSafeInteger(cooldownDuration) || cooldownDuration < 0 || cooldownDuration > 5 * 60_000) {
    throw new Error("DII service JWKS cooldown duration must be between 0 and 5 minutes.");
  }
  const jwks = createRemoteJWKSet(jwksUrl, { cooldownDuration });
  return async (token) => {
    const { payload } = await jwtVerify(token, jwks, {
      issuer,
      audience,
      algorithms: ["RS256", "ES256"],
      clockTolerance: 5,
    });
    return payload;
  };
}

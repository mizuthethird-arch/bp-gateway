import { AppError, signInternalHeader, type SessionDenylist, type StaffIdentity } from '@barpraza/service-kit';
import { createLocalJWKSet, createRemoteJWKSet, jwtVerify, type JWK, type JWTPayload } from 'jose';
import type { AuthKind } from './routes.js';

export interface KeyOptions {
  issuer: string;
  /** Identity's JWKS. Used when set. */
  jwksUrl?: string;
  /** The jwt_public_keys secret (public JWK set of the monolith keys), used while identity has no JWKS. Private members are dropped. */
  publicKeys?: string;
}

export type Verify = (token: string, audience: 'staff' | 'customer') => Promise<JWTPayload | null>;

const PRIVATE_MEMBERS = ['d', 'p', 'q', 'dp', 'dq', 'qi', 'k'];

function publicHalf(keySet: string): { keys: JWK[] } {
  const { keys } = JSON.parse(keySet) as { keys: Record<string, unknown>[] };
  return {
    keys: keys.map((key) =>
      Object.fromEntries(Object.entries(key).filter(([name]) => !PRIVATE_MEMBERS.includes(name))),
    ),
  };
}

/** Verifies ES256 access tokens with identity's JWKS, or with a local public JWK set. Answers null on any failure. */
export function createVerifier(options: KeyOptions): Verify {
  const keys = options.jwksUrl
    ? createRemoteJWKSet(new URL(options.jwksUrl))
    : createLocalJWKSet(publicHalf(String(options.publicKeys)));
  return async (token, audience) => {
    try {
      const { payload } = await jwtVerify(token, keys, {
        algorithms: ['ES256'],
        issuer: options.issuer,
        audience,
        clockTolerance: 30,
      });
      return payload;
    } catch {
      return null;
    }
  };
}

const AUTH_COOKIE = /^(__Host-|__Secure-)?bp_/;

/** Returns the value of one cookie from a Cookie header. */
export function readCookie(header: string | undefined, name: string): string | undefined {
  for (const part of (header ?? '').split(';')) {
    const [cookieName, ...value] = part.trim().split('=');
    if (cookieName === name) return value.join('=');
  }
  return undefined;
}

/** Keeps only the Bar Praza cookies (bp_*, with or without a __Host- or __Secure- prefix). */
export function keepAuthCookies(header: string | undefined): string | undefined {
  const kept = (header ?? '')
    .split(';')
    .map((part) => part.trim())
    .filter((part) => AUTH_COOKIE.test(part));
  return kept.length > 0 ? kept.join('; ') : undefined;
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

function staffFrom(claims: JWTPayload): StaffIdentity | null {
  const venueId = text(claims.vid) ?? text(claims.venue_id);
  const role = text(claims.rol) ?? text(claims.role);
  const permissions = Array.isArray(claims.permissions) ? claims.permissions.filter((p) => typeof p === 'string') : [];
  if (!claims.sub || !venueId || !role) return null;
  return { userId: claims.sub, venueId, role, permissions };
}

function customerFrom(claims: JWTPayload): StaffIdentity | null {
  return claims.sub ? { userId: claims.sub, venueId: '', role: 'customer', permissions: [] } : null;
}

export interface IdentityOptions {
  verify: Verify;
  gatewayKey: string;
  cookiePrefix: string;
  /** Sessions identity ended. Their tokens are refused here before they reach a service. */
  denylist: Pick<SessionDenylist, 'has'>;
}

/**
 * Builds the signed X-BP-Identity value for a staff or customer route, or undefined for the other kinds.
 * Throws 401 session_expired when the access cookie is missing or not valid.
 */
export async function identityHeader(
  auth: AuthKind,
  cookie: string | undefined,
  requestId: string,
  options: IdentityOptions,
): Promise<string | undefined> {
  if (auth !== 'staff' && auth !== 'customer') return undefined;
  const name = `${options.cookiePrefix}${auth === 'staff' ? 'bp_s_at' : 'bp_c_at'}`;
  const token = readCookie(cookie, name);
  const claims = token ? await options.verify(token, auth) : null;
  if (typeof claims?.sid === 'string' && (await options.denylist.has(claims.sid))) {
    throw new AppError('session_expired', 'Session expired');
  }
  let identity: StaffIdentity | null = null;
  if (claims) identity = auth === 'staff' ? staffFrom(claims) : customerFrom(claims);
  if (!identity) throw new AppError('session_expired', 'Session expired');
  return signInternalHeader(identity, requestId, options.gatewayKey);
}

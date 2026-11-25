import type { IncomingHttpHeaders } from 'node:http';
import { readCookie } from './auth.js';
import type { AuthKind } from './routes.js';

const SAFE_METHODS = ['GET', 'HEAD', 'OPTIONS'];

/** Double-submit check for state-changing staff and customer requests: X-CSRF-Token equals the bp_csrf cookie and the Origin is allowed. */
export function passesCsrf(
  auth: AuthKind,
  method: string,
  headers: IncomingHttpHeaders,
  origins: string[],
  cookiePrefix: string,
): boolean {
  if (auth !== 'staff' && auth !== 'customer') return true;
  if (SAFE_METHODS.includes(method)) return true;
  const token = headers['x-csrf-token'];
  const cookie = readCookie(headers.cookie, `${cookiePrefix}bp_csrf`);
  return typeof token === 'string' && token !== '' && token === cookie && origins.includes(headers.origin ?? '');
}

import { randomUUID } from 'node:crypto';
import { STATUS_CODES, type IncomingMessage } from 'node:http';
import type { Socket } from 'node:net';
import {
  AppError,
  byIp,
  errorHandler,
  httpLogger,
  notFoundHandler,
  rateLimit,
  type RateLimitStore,
  type SessionDenylist,
} from '@barpraza/service-kit';
import express, { type Express, type RequestHandler } from 'express';
import type { Logger } from 'pino';
import { createVerifier, identityHeader, keepAuthCookies } from './auth.js';
import { passesCsrf } from './csrf.js';
import { createProxy } from './proxy.js';
import { matchRoute, type AuthKind, type Match, type RouteTable } from './routes.js';

const BODY_LIMIT_BYTES = 100 * 1024;
const AUTH_KINDS: AuthKind[] = ['pub', 'staff', 'customer', 'hook', 'sys'];

export interface GatewayOptions {
  table: RouteTable;
  logger: Logger;
  gatewayKey: string;
  issuer: string;
  jwksUrl?: string;
  publicKeys?: string;
  cookiePrefix: string;
  csrfOrigins: string[];
  store: RateLimitStore;
  denylist: Pick<SessionDenylist, 'has'>;
  /** Requests per minute and IP in each route group. */
  ratePerMinute: number;
  timeoutMs: number;
  /** Answers true when Valkey answers. Used by /readyz. */
  ping: () => Promise<boolean>;
}

export interface Gateway {
  app: Express;
  /** Handler for the HTTP server's upgrade event (WebSocket). */
  upgrade: (req: IncomingMessage, socket: Socket, head: Buffer) => Promise<void>;
}

function refuse(socket: Socket, status: number): void {
  socket.end(`HTTP/1.1 ${status} ${STATUS_CODES[status]}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

/**
 * Builds the gateway: health routes, then for /api/v1/* route lookup, rate limit, body limit, CSRF, identity header and the proxy.
 * A body must carry a Content-Length, so the limit cannot be skipped with a chunked body. An upgrade from an Origin that is not allowed answers 403.
 */
export function buildGateway(options: GatewayOptions): Gateway {
  const keyOptions = {
    issuer: options.issuer,
    ...(options.jwksUrl ? { jwksUrl: options.jwksUrl } : {}),
    ...(options.publicKeys ? { publicKeys: options.publicKeys } : {}),
  };
  const identity = {
    verify: createVerifier(keyOptions),
    gatewayKey: options.gatewayKey,
    cookiePrefix: options.cookiePrefix,
    denylist: options.denylist,
  };
  const proxy = createProxy(options.table, options.timeoutMs);
  const limiters = new Map<AuthKind, RequestHandler>(
    AUTH_KINDS.map((kind) => [
      kind,
      rateLimit(options.store, [
        { name: `gateway-${kind}`, limit: options.ratePerMinute, windowMs: 60_000, key: byIp },
      ]),
    ]),
  );

  async function prepareHeaders(req: IncomingMessage, auth: AuthKind, requestId: string): Promise<void> {
    delete req.headers['x-bp-identity'];
    const signed = await identityHeader(auth, req.headers.cookie, requestId, identity);
    if (signed) req.headers['x-bp-identity'] = signed;
    req.headers['x-request-id'] = requestId;
    const cookie = keepAuthCookies(req.headers.cookie);
    if (cookie) req.headers.cookie = cookie;
    else delete req.headers.cookie;
  }

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);
  app.use(httpLogger(options.logger));

  app.get('/healthz', (_req, res) => {
    res.json({ status: 'ok' });
  });
  app.get('/readyz', async (_req, res) => {
    const ready = await options.ping().catch(() => false);
    res.status(ready ? 200 : 503).json({ status: ready ? 'ok' : 'unavailable' });
  });

  app.use((req, res, next) => {
    const match = matchRoute(options.table, req.url, req.method);
    if (match === undefined || match.route.auth === 'sys') {
      notFoundHandler(req, res);
      return;
    }
    res.locals.match = match;
    next();
  });
  app.use((req, res, next) => {
    const { route } = res.locals.match as Match;
    (limiters.get(route.auth) as RequestHandler)(req, res, next);
  });
  app.use(async (req, res, next) => {
    const { route } = res.locals.match as Match;
    if (req.headers['transfer-encoding'] !== undefined && req.headers['content-length'] === undefined)
      throw new AppError('bad_request', 'Request body needs a Content-Length');
    if (Number(req.headers['content-length'] ?? 0) > BODY_LIMIT_BYTES)
      throw new AppError('payload_too_large', 'Request body too large');
    if (!passesCsrf(route.auth, req.method, req.headers, options.csrfOrigins, options.cookiePrefix))
      throw new AppError('csrf', 'CSRF check failed');
    await prepareHeaders(req, route.auth, String((req as unknown as { id: string }).id));
    next();
  });
  app.use((req, res, next) => {
    const { route } = res.locals.match as Match;
    const forward = route.stream === true ? proxy.stream : proxy.normal;
    void forward(req, res, next);
  });
  app.use(errorHandler);

  async function upgrade(req: IncomingMessage, socket: Socket, head: Buffer): Promise<void> {
    const match = matchRoute(options.table, String(req.url));
    if (match === undefined || match.route.auth === 'sys') {
      refuse(socket, 404);
      return;
    }
    const origin = req.headers.origin;
    if (origin !== undefined && !options.csrfOrigins.includes(origin)) {
      refuse(socket, 403);
      return;
    }
    try {
      await prepareHeaders(req, match.route.auth, randomUUID());
    } catch {
      refuse(socket, 401);
      return;
    }
    proxy.normal.upgrade(req, socket, head);
  }

  return { app, upgrade };
}

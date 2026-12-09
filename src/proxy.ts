import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import { createProxyMiddleware } from 'http-proxy-middleware';
import { matchRoute, type Match, type RouteTable } from './routes.js';

function unavailable(req: IncomingMessage, res: ServerResponse | Socket): void {
  if (!('writeHead' in res) || res.headersSent) {
    res.destroy();
    return;
  }
  const requestId = req.headers['x-request-id'];
  res.writeHead(503, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ error: { code: 'unavailable', message: 'Service unavailable', requestId } }));
}

function proxyWith(table: RouteTable, timeoutMs: number | undefined) {
  const matchOf = (req: IncomingMessage) => matchRoute(table, String(req.url), req.method) as Match;
  return createProxyMiddleware<IncomingMessage, ServerResponse>({
    router: (req) => matchOf(req).upstream.url,
    pathRewrite: (_path, req) => matchOf(req).path,
    xfwd: true,
    ...(timeoutMs === undefined ? {} : { proxyTimeout: timeoutMs }),
    on: { error: (_error, req, res) => unavailable(req, res) },
  });
}

/**
 * Forwards each request to the upstream of its route, with /api/v1 rewritten to the upstream prefix.
 * A down upstream answers 503 unavailable; one slower than timeoutMs is cut and answers the same,
 * except on stream routes, which stay open.
 */
export function createProxy(table: RouteTable, timeoutMs: number) {
  return { normal: proxyWith(table, timeoutMs), stream: proxyWith(table, undefined) };
}

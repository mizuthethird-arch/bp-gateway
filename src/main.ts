import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { Socket } from 'node:net';
import { createLogger, createSessionDenylist, createValkeyStore } from '@barpraza/service-kit';
import { Redis } from 'ioredis';
import { buildGateway } from './app.js';
import { loadGatewayConfig } from './config.js';
import { applyOverrides, parseRouteTable } from './routes.js';

const config = loadGatewayConfig();
const logger = createLogger(config.LOG_LEVEL);
const valkey = new Redis(config.VALKEY_URL);
const table = applyOverrides(parseRouteTable(readFileSync(config.ROUTE_TABLE, 'utf8')), config.ROUTE_OVERRIDES);

const gateway = buildGateway({
  table,
  logger,
  gatewayKey: config.GATEWAY_INTERNAL_KEY,
  issuer: config.JWT_ISSUER,
  ...(config.JWKS_URL ? { jwksUrl: config.JWKS_URL } : {}),
  ...(config.JWT_PUBLIC_KEYS ? { publicKeys: config.JWT_PUBLIC_KEYS } : {}),
  cookiePrefix: config.COOKIE_NAME_PREFIX,
  csrfOrigins: config.CSRF_ALLOWED_ORIGINS,
  store: createValkeyStore(valkey, 'gw:'),
  denylist: createSessionDenylist(valkey),
  ratePerMinute: config.RATE_LIMIT_PER_MINUTE,
  timeoutMs: config.UPSTREAM_TIMEOUT_MS,
  ping: async () => (await valkey.ping()) === 'PONG',
});

const server = createServer(gateway.app);
server.on('upgrade', (req, socket, head) => void gateway.upgrade(req, socket as Socket, head));
server.listen(config.PORT, () => logger.info({ port: config.PORT }, 'listening'));

function shutdown(): void {
  server.close(() => {
    valkey.disconnect();
    process.exit(0);
  });
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

import { createServer, request, type Server } from 'node:http';
import { createMemoryStore, signInternalHeader, verifyInternalHeader } from '@barpraza/service-kit';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildGateway } from '../../src/app.js';
import { parseRouteTable } from '../../src/routes.js';
import { close, listen, makeKeys, startStub, upgrade, type Keys, type Stub } from '../helpers.js';

const KEY = 'gateway-security-key';
const ORIGIN = 'https://bp.localhost';
const FORGED = signInternalHeader(
  { userId: 'attacker', venueId: 'v1', role: 'owner', permissions: ['staff.manage'] },
  '00000000-0000-4000-8000-000000000000',
  'a-key-the-attacker-chose',
);

let upstream: Stub;
let keys: Keys;
let server: Server;
let base: string;

beforeAll(async () => {
  upstream = await startStub('svc');
  keys = await makeKeys();
  const gateway = buildGateway({
    table: parseRouteTable(`
upstreams:
  svc: { url: ${upstream.url}, prefix: /v1 }
routes:
  - { prefix: /open, upstream: svc, auth: pub }
  - { prefix: /hooks, upstream: svc, auth: hook }
  - { prefix: /venue, upstream: svc, auth: staff }
  - { prefix: /console/stream, upstream: svc, auth: staff }
`),
    logger: pino({ level: 'silent' }),
    gatewayKey: KEY,
    issuer: 'bar-praza-api',
    publicKeys: keys.publicKeys,
    cookiePrefix: '',
    csrfOrigins: [ORIGIN],
    store: createMemoryStore(),
    denylist: { has: () => Promise.resolve(false) },
    ratePerMinute: 1000,
    timeoutMs: 2000,
    ping: () => Promise.resolve(true),
  });
  server = createServer(gateway.app);
  server.on('upgrade', gateway.upgrade);
  base = await listen(server);
});

afterAll(async () => {
  await close(server);
  await upstream.close();
});

async function staffCookie(): Promise<string> {
  const token = await keys.sign({ sub: 'u1', sid: 's1', vid: 'v1', rol: 'floor' }, 'staff');
  return `bp_s_at=${token}`;
}

function lastSeen() {
  const seen = upstream.seen.at(-1);
  if (seen === undefined) throw new Error('the upstream saw nothing');
  return seen;
}

/** Sends a POST whose body has no Content-Length (chunked) and resolves with the status. */
function chunkedPost(path: string, bytes: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = request(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' } });
    req.on('response', (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on('error', reject);
    req.write('"');
    req.write('a'.repeat(bytes));
    req.end('"');
  });
}

describe('T049 a client cannot set X-BP-Identity [SEC]', () => {
  it('replaces a forged header with the one the gateway signs from the cookie', async () => {
    await fetch(`${base}/api/v1/venue/status`, {
      headers: { cookie: await staffCookie(), 'x-bp-identity': FORGED },
    });
    const header = String(lastSeen().headers['x-bp-identity']);
    const requestId = String(lastSeen().headers['x-request-id']);
    expect(header).not.toBe(FORGED);
    expect(verifyInternalHeader(header, requestId, KEY)).toMatchObject({ userId: 'u1', role: 'floor' });
  });

  it.each(['/api/v1/open/x', '/api/v1/hooks/x'])('drops a forged header on %s', async (path) => {
    await fetch(`${base}${path}`, { headers: { 'x-bp-identity': FORGED } });
    expect(lastSeen().headers['x-bp-identity']).toBeUndefined();
  });

  it('answers 401 to a forged header without a cookie and forwards nothing', async () => {
    const before = upstream.seen.length;
    const res = await fetch(`${base}/api/v1/venue/status`, { headers: { 'x-bp-identity': FORGED } });
    expect(res.status).toBe(401);
    expect(upstream.seen.length).toBe(before);
  });

  it('replaces a forged header on a WebSocket upgrade too', async () => {
    const status = await upgrade(`${base}/api/v1/console/stream`, {
      cookie: await staffCookie(),
      'x-bp-identity': FORGED,
    });
    expect(status).toBe(101);
    expect(lastSeen().headers['x-bp-identity']).not.toBe(FORGED);
  });

  it('forwards only the Bar Praza cookies', async () => {
    await fetch(`${base}/api/v1/open/x`, { headers: { cookie: 'bp_csrf=t; tracker=1; other=2' } });
    expect(lastSeen().headers.cookie).toBe('bp_csrf=t');
  });
});

describe('T049 the body size limit cannot be skipped with a chunked body [SEC]', () => {
  it.each([1000, 200 * 1024])(
    'answers 400 to a %i byte body without Content-Length and forwards nothing',
    async (bytes) => {
      const before = upstream.seen.length;
      expect(await chunkedPost('/api/v1/open/x', bytes)).toBe(400);
      expect(upstream.seen.length).toBe(before);
    },
  );

  it('still forwards a body that has a Content-Length', async () => {
    const res = await fetch(`${base}/api/v1/open/x`, { method: 'POST', body: '{"a":1}' });
    expect(res.status).toBe(200);
    expect(lastSeen().body).toBe('{"a":1}');
  });
});

describe('T049 WebSocket upgrades from other sites are refused [SEC]', () => {
  it('answers 403 to an upgrade whose Origin is not allowed', async () => {
    const status = await upgrade(`${base}/api/v1/console/stream`, {
      cookie: await staffCookie(),
      origin: 'https://evil.example',
    });
    expect(status).toBe(403);
  });

  it('passes an upgrade from the allowed Origin', async () => {
    const status = await upgrade(`${base}/api/v1/console/stream`, { cookie: await staffCookie(), origin: ORIGIN });
    expect(status).toBe(101);
  });
});

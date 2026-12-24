import { createServer, type Server } from 'node:http';
import { createMemoryStore, verifyInternalHeader } from '@barpraza/service-kit';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildGateway } from '../src/app.js';
import { parseRouteTable } from '../src/routes.js';
import { close, listen, makeKeys, startStub, upgrade, type Keys, type Stub } from './helpers.js';

const KEY = 'gateway-test-key';
const ORIGIN = 'https://bp.localhost';

let ordering: Stub;
let venue: Stub;
let keys: Keys;
let server: Server;
let base: string;

function table(venueUrl: string, orderingUrl: string) {
  return parseRouteTable(`
upstreams:
  ordering: { url: ${orderingUrl}, prefix: /api/v1 }
  venue: { url: ${venueUrl}, prefix: /v1 }
  down: { url: http://127.0.0.1:1, prefix: /v1 }
routes:
  - { prefix: /staff/auth, upstream: ordering, auth: pub }
  - { prefix: /staff/auth/me, upstream: ordering, auth: staff }
  - { prefix: /venue, upstream: venue, auth: staff }
  - { prefix: /me, upstream: venue, auth: customer }
  - { prefix: /hooks, upstream: venue, auth: hook }
  - { prefix: /internal, upstream: venue, auth: sys }
  - { prefix: /down, upstream: down, auth: pub }
  - { prefix: /slow, upstream: ordering, auth: pub }
  - { prefix: /console/stream, upstream: ordering, auth: staff }
  - { prefix: /orders, upstream: ordering, auth: pub, stream: true }
`);
}

const staffClaims = { sub: 'u1', sid: 's1', stf: 'st1', vid: 'v1', rol: 'owner', amr: 'password' };

async function staffCookie(): Promise<string> {
  return `bp_s_at=${await keys.sign(staffClaims, 'staff')}`;
}

function csrfHeaders(cookie: string): Record<string, string> {
  return { cookie: `${cookie}; bp_csrf=t1`, 'x-csrf-token': 't1', origin: ORIGIN, 'content-type': 'application/json' };
}

beforeAll(async () => {
  ordering = await startStub('ordering');
  venue = await startStub('venue');
  keys = await makeKeys();
  const gateway = buildGateway({
    table: table(venue.url, ordering.url),
    logger: pino({ level: 'silent' }),
    gatewayKey: KEY,
    issuer: 'bar-praza-api',
    publicKeys: keys.publicKeys,
    cookiePrefix: '',
    csrfOrigins: [ORIGIN],
    store: createMemoryStore(),
    denylist: { has: (sessionId) => Promise.resolve(sessionId === 'revoked') },
    ratePerMinute: 30,
    timeoutMs: 300,
    ping: () => Promise.resolve(true),
  });
  server = createServer(gateway.app);
  server.on('upgrade', gateway.upgrade);
  base = await listen(server);
});

afterAll(async () => {
  await close(server);
  await ordering.close();
  await venue.close();
});

function last(stub: Stub) {
  const seen = stub.seen.at(-1);
  if (seen === undefined) throw new Error('the stub saw nothing');
  return seen;
}

describe('routing', () => {
  it('sends /api/v1/venue/status to the venue upstream as /v1/venue/status', async () => {
    const res = await fetch(`${base}/api/v1/venue/status`, { headers: { cookie: await staffCookie() } });
    expect(await res.json()).toEqual({ upstream: 'venue' });
    expect(last(venue).url).toBe('/v1/venue/status');
  });

  it('lets the longest prefix win', async () => {
    await fetch(`${base}/api/v1/staff/auth/me`, { headers: { cookie: await staffCookie() } });
    expect(last(ordering).url).toBe('/api/v1/staff/auth/me');
  });

  it('answers 404 not_found for a path in no route', async () => {
    const res = await fetch(`${base}/api/v1/nowhere`);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: { code: 'not_found', message: 'Route not found' } });
  });

  it('answers 404 for a sys route, which only services reach on the internal network', async () => {
    expect((await fetch(`${base}/api/v1/internal/x`)).status).toBe(404);
  });

  it('serves /healthz and /readyz itself', async () => {
    expect((await fetch(`${base}/healthz`)).status).toBe(200);
    expect(await (await fetch(`${base}/readyz`)).json()).toEqual({ status: 'ok' });
  });

  it('forwards the body of a POST untouched', async () => {
    await fetch(`${base}/api/v1/staff/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"a":1}',
    });
    expect(last(ordering).body).toBe('{"a":1}');
  });
});

describe('identity', () => {
  it('forwards the staff identity signed with the gateway key and the request id', async () => {
    const res = await fetch(`${base}/api/v1/venue/status`, { headers: { cookie: await staffCookie() } });
    const requestId = res.headers.get('x-request-id') ?? '';
    const seen = last(venue);
    expect(seen.headers['x-request-id']).toBe(requestId);
    const identity = verifyInternalHeader(String(seen.headers['x-bp-identity']), requestId, KEY);
    expect(identity).toEqual({ userId: 'u1', venueId: 'v1', role: 'owner', permissions: [] });
  });

  it('reads venue_id, role and permissions when the token carries them', async () => {
    const token = await keys.sign({ sub: 'u2', venue_id: 'v2', role: 'staff', permissions: ['orders.view'] }, 'staff');
    const res = await fetch(`${base}/api/v1/venue/status`, { headers: { cookie: `bp_s_at=${token}` } });
    const identity = verifyInternalHeader(
      String(last(venue).headers['x-bp-identity']),
      res.headers.get('x-request-id') ?? '',
      KEY,
    );
    expect(identity).toEqual({ userId: 'u2', venueId: 'v2', role: 'staff', permissions: ['orders.view'] });
  });

  it('answers 401 session_expired without a cookie, with a bad one or with a customer token', async () => {
    const customer = await keys.sign({ sub: 'c1' }, 'customer');
    const other = await makeKeys('k1');
    for (const cookie of [
      '',
      'bp_s_at=junk',
      `bp_s_at=${customer}`,
      `bp_s_at=${await other.sign(staffClaims, 'staff')}`,
    ]) {
      const res = await fetch(`${base}/api/v1/venue/status`, { headers: { cookie } });
      expect(res.status).toBe(401);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe('session_expired');
    }
  });

  it('answers 401 session_expired at once for a revoked session and forwards nothing', async () => {
    const revoked = `bp_s_at=${await keys.sign({ ...staffClaims, sid: 'revoked' }, 'staff')}`;
    const before = venue.seen.length;
    const res = await fetch(`${base}/api/v1/venue/status`, { headers: { cookie: revoked } });
    expect(res.status).toBe(401);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('session_expired');
    expect(venue.seen).toHaveLength(before);
    expect(await upgrade(`${base}/api/v1/console/stream`, { cookie: revoked })).toBe(401);
  });

  it('answers 401 for a staff token without a venue or a role, and a customer token without a subject', async () => {
    for (const claims of [{ sub: 'u3' }, { sub: 'u3', vid: 'v1' }, { vid: 'v1', rol: 'owner' }]) {
      const token = await keys.sign(claims, 'staff');
      expect((await fetch(`${base}/api/v1/venue/status`, { headers: { cookie: `bp_s_at=${token}` } })).status).toBe(
        401,
      );
    }
    const customer = await keys.sign({}, 'customer');
    expect((await fetch(`${base}/api/v1/me`, { headers: { cookie: `bp_c_at=${customer}` } })).status).toBe(401);
  });

  it('forwards a customer identity from the customer cookie', async () => {
    const token = await keys.sign({ sub: 'c1' }, 'customer');
    const res = await fetch(`${base}/api/v1/me`, { headers: { cookie: `bp_c_at=${token}` } });
    expect(res.status).toBe(200);
    const identity = verifyInternalHeader(
      String(last(venue).headers['x-bp-identity']),
      res.headers.get('x-request-id') ?? '',
      KEY,
    );
    expect(identity).toEqual({ userId: 'c1', venueId: '', role: 'customer', permissions: [] });
  });

  it('strips an incoming X-BP-Identity on a public route', async () => {
    await fetch(`${base}/api/v1/staff/auth/csrf`, { headers: { 'x-bp-identity': 'forged.sig' } });
    expect(last(ordering).headers['x-bp-identity']).toBeUndefined();
  });

  it('forwards only the bp_ cookies', async () => {
    await fetch(`${base}/api/v1/staff/auth/csrf`, {
      headers: { cookie: 'ga=1; bp_csrf=t; __Host-bp_s_rt=r; __Secure-bp_dev=d' },
    });
    expect(last(ordering).headers.cookie).toBe('bp_csrf=t; __Host-bp_s_rt=r; __Secure-bp_dev=d');
  });

  it('sends no cookie header when none is a bp_ cookie', async () => {
    await fetch(`${base}/api/v1/staff/auth/csrf`, { headers: { cookie: 'ga=1' } });
    expect(last(ordering).headers.cookie).toBeUndefined();
  });
});

describe('csrf', () => {
  it('lets a staff POST through with the token, the cookie and an allowed origin', async () => {
    const res = await fetch(`${base}/api/v1/venue/pause`, {
      method: 'POST',
      headers: csrfHeaders(await staffCookie()),
      body: '{}',
    });
    expect(res.status).toBe(200);
  });

  it('answers 403 csrf on a wrong token, a missing token or another origin', async () => {
    const cookie = await staffCookie();
    const cases = [
      { ...csrfHeaders(cookie), 'x-csrf-token': 'other' },
      { ...csrfHeaders(cookie), 'x-csrf-token': '' },
      { ...csrfHeaders(cookie), origin: 'https://evil.example' },
      { cookie, origin: ORIGIN },
      { cookie: `${cookie}; bp_csrf=t1`, 'x-csrf-token': 't1' },
    ];
    for (const headers of cases) {
      const res = await fetch(`${base}/api/v1/venue/pause`, { method: 'DELETE', headers });
      expect(res.status).toBe(403);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe('csrf');
    }
  });

  it('skips the check on hook routes and keeps the raw body for the signature', async () => {
    const res = await fetch(`${base}/api/v1/hooks/payments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{ "raw" :1}',
    });
    expect(res.status).toBe(200);
    expect(last(venue).body).toBe('{ "raw" :1}');
  });
});

describe('limits and failures', () => {
  it('answers 413 payload_too_large over 100 kb', async () => {
    const res = await fetch(`${base}/api/v1/hooks/big`, { method: 'POST', body: 'x'.repeat(101 * 1024) });
    expect(res.status).toBe(413);
  });

  it('answers 503 unavailable with the request id when the upstream is down', async () => {
    const res = await fetch(`${base}/api/v1/down/x`);
    expect(res.status).toBe(503);
    const body = (await res.json()) as { error: { code: string; requestId: string } };
    expect(body.error.code).toBe('unavailable');
    expect(body.error.requestId).toBe(res.headers.get('x-request-id'));
  });

  it('keeps a stream route open past the timeout and passes each message', async () => {
    const res = await fetch(`${base}/api/v1/orders/o1/events`);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('data: first\n\ndata: second\n\n');
  });

  it('cuts a slow upstream at the timeout', async () => {
    const res = await fetch(`${base}/api/v1/slow`);
    expect(res.status).toBe(503);
  });

  it('answers 429 rate_limited once a route group is over its limit', async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 35; i += 1)
      statuses.push((await fetch(`${base}/api/v1/hooks/limit`, { method: 'POST' })).status);
    expect(statuses.at(-1)).toBe(429);
  });
});

describe('websocket', () => {
  it('passes an upgrade on /api/v1/console/stream to the upstream with a staff cookie', async () => {
    expect(await upgrade(`${base}/api/v1/console/stream`, { cookie: await staffCookie() })).toBe(101);
    expect(last(ordering).url).toBe('/api/v1/console/stream');
    expect(last(ordering).headers['x-bp-identity']).toBeTypeOf('string');
  });

  it('refuses an upgrade without a valid cookie or on an unknown path', async () => {
    expect(await upgrade(`${base}/api/v1/console/stream`)).toBe(401);
    expect(await upgrade(`${base}/api/v1/nowhere`)).toBe(404);
    expect(await upgrade(`${base}/api/v1/internal/x`)).toBe(404);
  });

  it('drops the socket when the upgrade upstream is down', async () => {
    await expect(upgrade(`${base}/api/v1/down/ws`)).rejects.toThrow();
  });
});

describe('readiness', () => {
  it('answers 503 when Valkey does not answer', async () => {
    const gateway = buildGateway({
      table: table(venue.url, ordering.url),
      logger: pino({ level: 'silent' }),
      gatewayKey: KEY,
      issuer: 'bar-praza-api',
      jwksUrl: 'http://127.0.0.1:1/jwks.json',
      cookiePrefix: '__Host-',
      csrfOrigins: [ORIGIN],
      store: createMemoryStore(),
      denylist: { has: () => Promise.resolve(false) },
      ratePerMinute: 5,
      timeoutMs: 300,
      ping: () => Promise.reject(new Error('down')),
    });
    const other = createServer(gateway.app);
    const url = await listen(other);
    expect((await fetch(`${url}/readyz`)).status).toBe(503);
    const res = await fetch(`${url}/api/v1/venue/status`, {
      headers: { cookie: `__Host-bp_s_at=${await keys.sign(staffClaims, 'staff')}` },
    });
    expect(res.status).toBe(401);
    await close(other);
  });
});

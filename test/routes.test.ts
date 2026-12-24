import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { applyOverrides, matchRoute, parseRouteTable } from '../src/routes.js';

const YAML = `
upstreams:
  identity: { url: http://identity:3000, prefix: /api/v1 }
  venue: { url: http://venue:3000, prefix: /v1 }
routes:
  - { prefix: /venue, upstream: venue, auth: staff }
  - { prefix: /venue/public, upstream: identity, auth: pub }
  - { prefix: /staff/auth, upstream: identity, auth: pub }
`;

const table = parseRouteTable(YAML);

describe('parseRouteTable', () => {
  it('reads the upstreams and the routes', () => {
    expect(table.upstreams.venue).toEqual({ url: 'http://venue:3000', prefix: '/v1' });
    expect(table.routes).toHaveLength(3);
  });

  it('refuses a route whose upstream is not listed', () => {
    expect(() => parseRouteTable(`${YAML}  - { prefix: /x, upstream: nope, auth: pub }\n`)).toThrow(
      'unknown upstream nope',
    );
  });

  it('refuses an unknown auth kind', () => {
    expect(() => parseRouteTable(YAML.replace('auth: pub }\n', 'auth: admin }\n'))).toThrow();
  });

  it('sends no path of its own routes.yaml to the monolith, which is gone', () => {
    const own = readFileSync('routes.yaml', 'utf8');
    const { routes } = parseRouteTable(own);
    expect(routes.length).toBeGreaterThan(0);
    expect(own).not.toMatch(/legacy|monolith/);
  });
});

describe('matchRoute', () => {
  it('sends the path to the upstream and strips /api/v1 to its prefix', () => {
    const match = matchRoute(table, '/api/v1/venue/status?x=1');
    expect(match?.upstream.url).toBe('http://venue:3000');
    expect(match?.path).toBe('/v1/venue/status?x=1');
    expect(match?.route.auth).toBe('staff');
  });

  it('lets the longest prefix win', () => {
    expect(matchRoute(table, '/api/v1/venue/public/info')?.upstream.url).toBe('http://identity:3000');
  });

  it('keeps /api/v1 for an upstream that serves it', () => {
    expect(matchRoute(table, '/api/v1/staff/auth/login')?.path).toBe('/api/v1/staff/auth/login');
  });

  it('matches whole segments only', () => {
    expect(matchRoute(table, '/api/v1/venues')).toBeUndefined();
  });

  it('finds nothing outside /api/v1', () => {
    expect(matchRoute(table, '/healthz')).toBeUndefined();
  });
});

describe('applyOverrides', () => {
  it('moves one prefix to another upstream without touching the others', () => {
    const flipped = applyOverrides(table, '/staff/auth=venue');
    expect(matchRoute(flipped, '/api/v1/staff/auth/me')?.upstream.url).toBe('http://venue:3000');
    expect(matchRoute(flipped, '/api/v1/venue/public')?.upstream.url).toBe('http://identity:3000');
  });

  it('reads several entries and ignores spaces and empty parts', () => {
    const flipped = applyOverrides(table, ' /venue = identity , ,/staff/auth=venue');
    expect(matchRoute(flipped, '/api/v1/venue/status')?.upstream.url).toBe('http://identity:3000');
    expect(matchRoute(flipped, '/api/v1/staff/auth/me')?.upstream.url).toBe('http://venue:3000');
  });

  it('changes nothing when empty', () => {
    expect(applyOverrides(table, '')).toEqual(table);
  });

  it('refuses an unknown prefix or upstream', () => {
    expect(() => applyOverrides(table, '/nope=venue')).toThrow('unknown route /nope');
    expect(() => applyOverrides(table, '/venue=nope')).toThrow('unknown upstream nope');
    expect(() => applyOverrides(table, '/venue')).toThrow('bad override /venue');
  });
});

describe('exact and method routes', () => {
  const rules = parseRouteTable(`
upstreams:
  venue: { url: http://venue:3000, prefix: /api/v1 }
routes:
  - { prefix: /venue, upstream: venue, auth: staff }
  - { prefix: /venue, upstream: venue, auth: pub, exact: true, methods: [GET] }
  - { prefix: /venue/faqs, upstream: venue, auth: staff }
  - { prefix: /venue/faqs, upstream: venue, auth: pub, exact: true, methods: [GET] }
`);
  const authOf = (url: string, method: string) => matchRoute(rules, url, method)?.route.auth;

  it.each([
    ['GET', '/api/v1/venue', 'pub'],
    ['GET', '/api/v1/venue?x=1', 'pub'],
    ['GET', '/api/v1/venue/faqs?locale=gl', 'pub'],
    ['PATCH', '/api/v1/venue', 'staff'],
    ['PUT', '/api/v1/venue/faqs', 'staff'],
    ['HEAD', '/api/v1/venue', 'staff'],
    ['GET', '/api/v1/venue/', 'staff'],
    ['GET', '/api/v1/venue/status', 'staff'],
    ['GET', '/api/v1/venue/faqs/1', 'staff'],
  ])('%s %s is %s', (method, url, auth) => {
    expect(authOf(url, method)).toBe(auth);
  });

  it('flips every route of an overridden prefix', () => {
    const flipped = applyOverrides(
      { ...rules, upstreams: { ...rules.upstreams, other: { url: 'http://other:3000', prefix: '/api/v1' } } },
      '/venue=other',
    );
    const venueRoutes = flipped.routes.filter((route) => route.prefix === '/venue');
    expect(venueRoutes.map((route) => route.upstream)).toEqual(['other', 'other']);
  });
});

describe('routes with a * segment', () => {
  const wild = parseRouteTable(`
upstreams:
  ordering: { url: http://ordering:3000, prefix: /api/v1 }
  payments: { url: http://payments:3000, prefix: /api/v1 }
routes:
  - { prefix: /orders, upstream: ordering, auth: staff }
  - { prefix: /orders/*/payments, upstream: payments, auth: staff }
`);

  it('lets * stand for one path segment', () => {
    expect(matchRoute(wild, '/api/v1/orders/abc/payments', 'POST')?.route.upstream).toBe('payments');
    expect(matchRoute(wild, '/api/v1/orders/abc/payments/x?y=1')?.path).toBe('/api/v1/orders/abc/payments/x?y=1');
  });

  it('keeps the shorter route for other paths below it', () => {
    expect(matchRoute(wild, '/api/v1/orders/abc/events')?.route.upstream).toBe('ordering');
    expect(matchRoute(wild, '/api/v1/orders/abc')?.route.upstream).toBe('ordering');
  });

  it('never lets * match an empty or a nested segment', () => {
    expect(matchRoute(wild, '/api/v1/orders//payments')?.route.upstream).toBe('ordering');
    expect(matchRoute(wild, '/api/v1/orders/a/b/payments')?.route.upstream).toBe('ordering');
  });
});

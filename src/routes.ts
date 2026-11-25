import { parse } from 'yaml';
import { z } from 'zod';

const API_PREFIX = '/api/v1';

const tableSchema = z.object({
  upstreams: z.record(z.string(), z.object({ url: z.url(), prefix: z.string().startsWith('/') })),
  routes: z.array(
    z.object({
      prefix: z.string().startsWith('/'),
      upstream: z.string(),
      auth: z.enum(['pub', 'staff', 'customer', 'hook', 'sys']),
    }),
  ),
});

export type RouteTable = z.infer<typeof tableSchema>;
export type Route = RouteTable['routes'][number];
export type AuthKind = Route['auth'];
export interface Upstream {
  url: string;
  prefix: string;
}

export interface Match {
  route: Route;
  upstream: Upstream;
  /** The path and query the upstream receives. */
  path: string;
}

function checkUpstream(table: RouteTable, name: string): void {
  if (table.upstreams[name] === undefined) throw new Error(`unknown upstream ${name}`);
}

/** Reads gateway/routes.yaml: upstreams by name (base URL and path prefix) and routes (prefix under /api/v1, upstream, auth kind). */
export function parseRouteTable(text: string): RouteTable {
  const table = tableSchema.parse(parse(text));
  for (const route of table.routes) checkUpstream(table, route.upstream);
  return table;
}

/** Applies ROUTE_OVERRIDES ("/venue=venue,/staff/auth=identity") so a path flips upstream without a rebuild. */
export function applyOverrides(table: RouteTable, overrides: string): RouteTable {
  const routes = table.routes.map((route) => ({ ...route }));
  for (const entry of overrides.split(',').map((part) => part.trim())) {
    if (entry === '') continue;
    const [prefix, upstream] = entry.split('=').map((part) => part.trim());
    if (!prefix || !upstream) throw new Error(`bad override ${entry}`);
    checkUpstream(table, upstream);
    const route = routes.find((candidate) => candidate.prefix === prefix);
    if (route === undefined) throw new Error(`unknown route ${prefix}`);
    route.upstream = upstream;
  }
  return { upstreams: table.upstreams, routes };
}

function covers(prefix: string, path: string): boolean {
  return path === prefix || path.startsWith(`${prefix}/`);
}

/** Finds the route with the longest prefix that covers the URL, or undefined outside /api/v1 or when none does. */
export function matchRoute(table: RouteTable, url: string): Match | undefined {
  if (!url.startsWith(`${API_PREFIX}/`)) return undefined;
  const rest = url.slice(API_PREFIX.length);
  const [path = ''] = rest.split('?');
  const candidates = table.routes.filter((route) => covers(route.prefix, path));
  const route = candidates.sort((a, b) => b.prefix.length - a.prefix.length)[0];
  if (route === undefined) return undefined;
  const upstream = table.upstreams[route.upstream] as Upstream;
  return { route, upstream, path: upstream.prefix + rest };
}

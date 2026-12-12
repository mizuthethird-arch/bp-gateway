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
      /** Match the path itself only, not what is below it. */
      exact: z.boolean().optional(),
      /** Methods the route is for. Without it, every method. */
      methods: z.array(z.string()).optional(),
      /** A long-lived response (server-sent events): no upstream timeout. */
      stream: z.boolean().optional(),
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

/** Reads gateway/routes.yaml: upstreams by name (base URL and path prefix) and routes (prefix under /api/v1, where a * segment matches any one segment, upstream, auth kind, optionally exact and methods). */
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
    const matching = routes.filter((candidate) => candidate.prefix === prefix);
    if (matching.length === 0) throw new Error(`unknown route ${prefix}`);
    for (const route of matching) route.upstream = upstream;
  }
  return { upstreams: table.upstreams, routes };
}

/** True when the path starts with the prefix segment by segment; a * segment of the prefix stands for any one segment. */
function startsWith(path: string, prefix: string, exact: boolean): boolean {
  const want = prefix.split('/');
  const have = path.split('/');
  if (have.length < want.length || (exact && have.length !== want.length)) return false;
  return want.every((part, index) => part === have[index] || (part === '*' && have[index] !== ''));
}

function covers(route: Route, path: string, method: string): boolean {
  if (route.methods && !route.methods.includes(method)) return false;
  return startsWith(path, route.prefix, route.exact === true);
}

/** Longer prefixes first, then routes limited to some methods. */
function bySpecificity(a: Route, b: Route): number {
  return b.prefix.length - a.prefix.length || Number(Boolean(b.methods)) - Number(Boolean(a.methods));
}

/** Finds the most specific route that covers the method and URL, or undefined outside /api/v1 or when none does. */
export function matchRoute(table: RouteTable, url: string, method = 'GET'): Match | undefined {
  if (!url.startsWith(`${API_PREFIX}/`)) return undefined;
  const rest = url.slice(API_PREFIX.length);
  const [path = ''] = rest.split('?');
  const route = table.routes.filter((candidate) => covers(candidate, path, method)).sort(bySpecificity)[0];
  if (route === undefined) return undefined;
  const upstream = table.upstreams[route.upstream] as Upstream;
  return { route, upstream, path: upstream.prefix + rest };
}

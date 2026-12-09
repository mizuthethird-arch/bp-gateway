# bp-gateway

The single entry point for `/api/v1/*` behind Caddy. Node 22, Express 5, `http-proxy-middleware`, built from `bp-service-template`.

## What it does for every request

1. Finds the route in `routes.yaml` with the longest prefix under `/api/v1`. No route, or a `sys` route, answers `404 not_found`.
2. Rate limits per IP and route group (`RATE_LIMIT_PER_MINUTE`) in Valkey.
3. Refuses a body over 100 kb with `413 payload_too_large`.
4. On `staff` and `customer` routes: checks double-submit CSRF on POST, PUT, PATCH and DELETE (`X-CSRF-Token` equals the `bp_csrf` cookie and `Origin` is in `CSRF_ALLOWED_ORIGINS`), verifies the access cookie (`bp_s_at` with audience `staff`, `bp_c_at` with audience `customer`) and answers `401 session_expired` when it is missing or bad.
5. Removes any incoming `X-BP-Identity`, forwards the verified identity signed with `GATEWAY_INTERNAL_KEY` (service-kit `signInternalHeader`), sets `X-Request-Id` and forwards only the `bp_*` cookies.
6. Proxies to the upstream, rewriting `/api/v1` to the upstream prefix (`/api/v1` for the monolith, `/v1` for services). A down upstream, or one slower than `UPSTREAM_TIMEOUT_MS`, answers `503 unavailable` with the request id. A route with `stream: true` (server-sent events) has no upstream timeout.

WebSocket upgrades (`/api/v1/console/stream`) follow the same route, cookie and identity rules. `hook` routes skip CSRF and keep the raw body for signature checks.

## Route table

```yaml
upstreams:
  legacy: { url: http://legacy:3000, prefix: /api/v1 }
routes:
  - { prefix: /venue, upstream: legacy, auth: staff }
```

`auth` is one of `pub`, `staff`, `customer`, `hook`, `sys`. The image ships `routes.yaml` with every path on the monolith; bp-platform mounts `gateway/routes.yaml` over it. `ROUTE_OVERRIDES=/venue=venue,/staff/auth=identity` flips prefixes without editing the file. See `docs/strangler.md` in bp-platform.

## Settings

See `.env.example`. Tokens are verified with `JWKS_URL` (identity) when set, otherwise with `JWT_PUBLIC_KEYS_FILE`, the public JWK set of the monolith keys (secret `jwt_public_keys`), used during the strangler.

## Run the tests (Docker only)

```bash
sh scripts/docker-test.sh "pnpm test:ci"
```

Coverage must stay at 98%. The tests start stub upstreams on random ports; no database or broker is needed.

## CI

`.github/workflows/ci.yml` calls the shared `service-ci.yml` of bp-platform. It needs the repo secret `BP_READ_TOKEN`.

A route may add `exact: true` (the path itself only) and `methods: [GET]`. The most specific route wins, so one path can be public to read and staff to change.

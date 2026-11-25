import { readFileSync } from 'node:fs';
import { z } from 'zod';

const list = z
  .string()
  .default('')
  .transform((value) =>
    value
      .split(',')
      .map((item) => item.trim())
      .filter((item) => item !== ''),
  );

const schema = z
  .object({
    SERVICE_NAME: z.string().default('bp-gateway'),
    PORT: z.coerce.number().int().min(1).max(65535).default(3000),
    LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
    ROUTE_TABLE: z.string().default('routes.yaml'),
    ROUTE_OVERRIDES: z.string().default(''),
    GATEWAY_INTERNAL_KEY: z.string().min(32),
    JWT_ISSUER: z.string().min(1).default('bar-praza-api'),
    JWKS_URL: z.url().optional(),
    JWT_PUBLIC_KEYS: z.string().optional(),
    COOKIE_NAME_PREFIX: z.enum(['', '__Host-']).default(''),
    CSRF_ALLOWED_ORIGINS: list,
    VALKEY_URL: z.string().min(1),
    RATE_LIMIT_PER_MINUTE: z.coerce.number().int().min(1).default(600),
    UPSTREAM_TIMEOUT_MS: z.coerce.number().int().min(100).default(15000),
  })
  .refine((config) => config.JWKS_URL !== undefined || config.JWT_PUBLIC_KEYS !== undefined, {
    message: 'set JWKS_URL or JWT_PUBLIC_KEYS',
  });

export type GatewayConfig = z.infer<typeof schema>;

const FILE_VARIABLES = ['GATEWAY_INTERNAL_KEY', 'JWT_PUBLIC_KEYS'];

/** Reads the gateway settings. GATEWAY_INTERNAL_KEY and JWT_PUBLIC_KEYS may come from a Docker secret through <VAR>_FILE. Errors name variables only, never values. */
export function loadGatewayConfig(source: Record<string, string | undefined> = process.env): GatewayConfig {
  const values = { ...source };
  for (const name of FILE_VARIABLES) {
    const path = source[`${name}_FILE`];
    if (path) values[name] = readFileSync(path, 'utf8').trim();
  }
  const parsed = schema.safeParse(values);
  if (!parsed.success) {
    const summary = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || 'config'} (${issue.message})`)
      .join(', ');
    throw new Error(`Invalid environment configuration: ${summary}`);
  }
  return parsed.data;
}

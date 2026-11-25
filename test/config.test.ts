import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadGatewayConfig } from '../src/config.js';

const KEY = 'k'.repeat(32);
const base = { GATEWAY_INTERNAL_KEY: KEY, VALKEY_URL: 'redis://valkey:6379', JWT_PUBLIC_KEYS: '{"keys":[]}' };

describe('loadGatewayConfig', () => {
  it('applies the defaults', () => {
    const config = loadGatewayConfig(base);
    expect(config.PORT).toBe(3000);
    expect(config.ROUTE_TABLE).toBe('routes.yaml');
    expect(config.UPSTREAM_TIMEOUT_MS).toBe(15000);
    expect(config.RATE_LIMIT_PER_MINUTE).toBe(600);
    expect(config.CSRF_ALLOWED_ORIGINS).toEqual([]);
  });

  it('splits the allowed origins', () => {
    const config = loadGatewayConfig({
      ...base,
      CSRF_ALLOWED_ORIGINS: 'https://bp.localhost, https://pedir.bp.localhost,',
    });
    expect(config.CSRF_ALLOWED_ORIGINS).toEqual(['https://bp.localhost', 'https://pedir.bp.localhost']);
  });

  it('reads the key and the signing keys from Docker secret files', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gw-'));
    writeFileSync(join(dir, 'key'), `${KEY}\n`);
    writeFileSync(join(dir, 'jwks'), '{"keys":[1]}');
    const config = loadGatewayConfig({
      VALKEY_URL: 'redis://v',
      GATEWAY_INTERNAL_KEY_FILE: join(dir, 'key'),
      JWT_PUBLIC_KEYS_FILE: join(dir, 'jwks'),
    });
    expect(config.GATEWAY_INTERNAL_KEY).toBe(KEY);
    expect(config.JWT_PUBLIC_KEYS).toBe('{"keys":[1]}');
  });

  it('needs JWKS_URL or JWT_PUBLIC_KEYS', () => {
    expect(() => loadGatewayConfig({ GATEWAY_INTERNAL_KEY: KEY, VALKEY_URL: 'redis://v' })).toThrow(
      'set JWKS_URL or JWT_PUBLIC_KEYS',
    );
    expect(
      loadGatewayConfig({
        GATEWAY_INTERNAL_KEY: KEY,
        VALKEY_URL: 'redis://v',
        JWKS_URL: 'http://identity:3000/.well-known/jwks.json',
      }).JWKS_URL,
    ).toBeDefined();
  });

  it('names the bad variable without its value', () => {
    expect(() => loadGatewayConfig({ ...base, GATEWAY_INTERNAL_KEY: 'short-secret' })).toThrow(/GATEWAY_INTERNAL_KEY/);
    expect(() => loadGatewayConfig({ ...base, GATEWAY_INTERNAL_KEY: 'short-secret' })).not.toThrow(/short-secret/);
  });
});

import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';

describe('secret safety', () => {
  it.each(['.env', 'secrets/', '*.pem'])('git ignores %s', async (rule) => {
    const ignore = (await readFile('.gitignore', 'utf8')).split('\n');
    expect(ignore).toContain(rule);
  });

  it('runs gitleaks on every pull request', async () => {
    const workflow = await readFile('.github/workflows/gitleaks.yml', 'utf8');
    expect(workflow).toContain('pull_request');
    expect(workflow).toContain('gitleaks');
    expect(workflow).toContain('fetch-depth: 0');
  });

  it('reads the gateway key from a Docker secret file', async () => {
    const example = await readFile('.env.example', 'utf8');
    expect(example).toContain('GATEWAY_INTERNAL_KEY_FILE=/run/secrets/gateway_internal_key');
    expect(example).not.toMatch(/^GATEWAY_INTERNAL_KEY=/m);
  });
});

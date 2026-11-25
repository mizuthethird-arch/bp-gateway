import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const pkg = JSON.parse(readFileSync('package.json', 'utf8')) as { scripts: Record<string, string> };

describe('make seed', () => {
  it('has a seed script, so make seed in bp-platform runs through bp-ops', () => {
    expect(pkg.scripts.seed).toBeTypeOf('string');
  });
});

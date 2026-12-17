import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

const pkg = JSON.parse(readFileSync('package.json', 'utf8')) as {
  packageManager: string;
  scripts: Record<string, string>;
  dependencies: Record<string, string>;
};

describe('dependencies', () => {
  it('has zod, which validates every boundary and the suite gate script imports', () => {
    expect(pkg.dependencies.zod).toBeTypeOf('string');
  });
});
const workflow = parse(readFileSync('.github/workflows/ci.yml', 'utf8')) as {
  on: { pull_request: unknown; push: { branches: string[] }; workflow_dispatch: unknown };
  jobs: { 'service-ci': { uses: string; secrets: string } };
};
const pnpmVersion = pkg.packageManager.replace('pnpm@', '');

describe('ci.yml', () => {
  it('runs on pull requests, on pushes to dev and main and by hand', () => {
    expect(workflow.on.pull_request).toBeDefined();
    expect(workflow.on.push.branches).toEqual(['dev', 'main']);
    expect(workflow.on.workflow_dispatch).toBeDefined();
  });

  it('calls the shared service-ci workflow with the repo secrets', () => {
    expect(workflow.jobs['service-ci'].uses).toBe('mizuthethird-arch/bp-platform/.github/workflows/service-ci.yml@dev');
    expect(workflow.jobs['service-ci'].secrets).toBe('inherit');
  });
});

describe('the scripts service-ci calls', () => {
  it('has lint, format:check and test:ci', () => {
    expect(pkg.scripts.lint).toBe('eslint .');
    expect(pkg.scripts['format:check']).toBe('prettier --check .');
    expect(pkg.scripts['test:ci']).toContain('vitest run --coverage');
  });

  it('writes the test report for the suite gate and the summary for the coverage table', () => {
    expect(pkg.scripts['test:ci']).toContain('--outputFile.json=coverage/test-report.json');
    expect(pkg.scripts['test:ci']).toContain('--coverage.reporter=json-summary');
  });

  it('forbids any and non-null assertions', () => {
    const config = readFileSync('eslint.config.js', 'utf8');
    expect(config).toContain('no-explicit-any');
    expect(config).toContain('no-non-null-assertion');
  });
});

describe('files the shared CI checks out', () => {
  it('are not linted: bp-platform and the base and head copies of the contract job', () => {
    const config = readFileSync('eslint.config.js', 'utf8');
    for (const dir of ['.bp-platform', '.base', '.head']) expect(config).toContain(`'${dir}'`);
  });

  it('are not format-checked either', () => {
    const ignored = readFileSync('.prettierignore', 'utf8')
      .split('\n')
      .map((line) => line.trim());
    for (const dir of ['.bp-platform', '.base', '.head']) expect(ignored).toContain(dir);
  });
});

describe('runtime image', () => {
  it('ships without npm, whose bundled packages fail the Trivy scan', () => {
    const runtime = readFileSync('Dockerfile', 'utf8').split('AS runtime')[1] ?? '';
    expect(runtime).toContain('rm -rf /usr/local/lib/node_modules/npm');
  });

  it('upgrades the Debian packages that carry fixed HIGH CVEs', () => {
    const runtime = readFileSync('Dockerfile', 'utf8').split('AS runtime')[1] ?? '';
    const upgraded = runtime.split('--only-upgrade')[1]?.split('&&')[0]?.trim().split(/\s+/) ?? [];
    for (const name of [
      'bsdutils',
      'libblkid1',
      'libc-bin',
      'libc6',
      'libmount1',
      'libsmartcols1',
      'libuuid1',
      'login',
      'mount',
      'passwd',
      'util-linux',
      'util-linux-extra',
    ])
      expect(upgraded).toContain(name);
  });
});

describe('pnpm 12 everywhere', () => {
  it('is pinned in package.json', () => {
    expect(pkg.packageManager).toMatch(/^pnpm@12\.\d+\.\d+$/);
  });

  it('is the version of the Dockerfile and of docker-test.sh', () => {
    expect(readFileSync('Dockerfile', 'utf8')).toContain(`pnpm@${pnpmVersion}`);
    expect(readFileSync('scripts/docker-test.sh', 'utf8')).toContain(`pnpm@${pnpmVersion}`);
  });
});

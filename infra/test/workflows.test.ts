/**
 * The GitHub workflows, read as text (no YAML parser in this package): the Node version every job
 * runs, the contract tests on the committed lockfile, the non-blocking audits, the image builds,
 * the scheduled `verify demo` and the canary that spends testnet CCD only when started by hand.
 * Nothing here runs a workflow.
 */
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { renderAll } from '../railway/render.js';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const DIR = path.join(ROOT, '.github', 'workflows');
const read = (name: string): Promise<string> => readFile(path.join(DIR, name), 'utf8');
/** Names of the secrets a workflow reads, comments excluded. */
const secretsOf = (yaml: string): string[] =>
  [...new Set(yaml.split('\n').filter((l) => !l.trimStart().startsWith('#')).flatMap((l) => [...l.matchAll(/\$\{\{\s*secrets\.([A-Za-z0-9_]+)\s*\}\}/g)].map((m) => m[1]!)))].sort();
/** The workflow without its comment lines. */
const code = (yaml: string): string => yaml.split('\n').filter((l) => !l.trimStart().startsWith('#')).join('\n');
/** The top-level `on:` block. */
const triggers = (yaml: string): string => {
  const lines = yaml.split('\n');
  const start = lines.indexOf('on:');
  const end = lines.findIndex((l, i) => i > start && /^\S/.test(l));
  return lines.slice(start, end).join('\n');
};

describe('every workflow', () => {
  it('runs Node 26.13.1, the Node 26 LTS security release of 10 Nov 2026, and pins every action by commit', async () => {
    const names = (await readdir(DIR)).filter((n) => n.endsWith('.yml')).sort();
    expect(names).toEqual(['canary.yml', 'ci.yml', 'images.yml', 'mcp-registry.yml', 'nightly-testnet.yml', 'uptime.yml', 'verify-demo.yml']);
    for (const name of names) {
      const yaml = await read(name);
      // Every job on 26.13.1, except ci.yml's node-compat matrix (the older Node versions the CLI allows).
      for (const m of yaml.matchAll(/node-version: (\S+)/g)) {
        if (name === 'ci.yml' && m[1] === '${{') continue;
        expect(m[1], name).toBe('26.13.1');
      }
      expect(yaml, name).not.toContain('26.0.0');
      for (const m of yaml.matchAll(/^\s*(?:- )?uses: (\S+)/gm)) expect(m[1], `${name}: ${m[1]}`).toMatch(/^[A-Za-z0-9-]+\/[A-Za-z0-9-]+@[0-9a-f]{40}$/);
      expect(yaml, name).toMatch(/^permissions:\n {2}contents: read\n/m);
    }
  });

  it("ci.yml: the matrix job runs the registry fetch guard and the CLI bundle on Node 22 and 24, and checks spec/vectors after the contract tests", async () => {
    const yaml = await read('ci.yml');
    expect(yaml.match(/node-version: \$\{\{ matrix\.node \}\}/g)).toHaveLength(1);
    expect(yaml).toContain('        node: [22.x, 24.x]\n');
    expect(yaml).toContain('pnpm --dir packages/registry exec vitest run test/nodeFetchFirst.test.ts');
    expect(yaml).toContain('pnpm --dir packages/cli exec vitest run test/bundle.test.ts');
    expect(yaml).toContain('run: pnpm exec vitest run scripts/testnet/test\n');
    const contract = yaml.slice(yaml.indexOf('cargo test --locked -p tab_bureau'));
    expect(contract.indexOf('git diff --exit-code spec/vectors')).toBeGreaterThan(0);
    expect(contract).toContain('git ls-files --others --exclude-standard spec/vectors');
  });

  it('ci.yml keeps the check for a personal command prefix, written so that it does not match itself', async () => {
    const yaml = await read('ci.yml');
    expect(yaml).toContain("if git grep -n -E 'rtk[ ]proxy '; then");
    // The prefix itself, assembled here so this file does not carry it either.
    expect(yaml).not.toContain(['rtk', 'proxy '].join(' '));
  });
});

describe('ci.yml', () => {
  it('tests the contract on the committed Cargo.lock and audits the dependencies without failing the run', async () => {
    const yaml = await read('ci.yml');
    expect(yaml).toContain('run: cargo test --locked -p tab_bureau\n');
    expect(code(yaml)).not.toMatch(/run: cargo test -p tab_bureau/);
    const audits = yaml.slice(yaml.indexOf('\n  audits:\n'));
    expect(audits).toMatch(/^\n {2}audits:\n(?: {4}.*\n)*? {4}continue-on-error: true\n/);
    expect(audits).toContain('pnpm audit --prod');
    expect(audits).toContain('cargo install --locked cargo-audit --version "${CARGO_AUDIT_VERSION}"');
    expect(audits).toContain('CARGO_AUDIT_VERSION: 0.23.0');
    expect(audits).toContain('cargo audit --file Cargo.lock');
    expect(audits).toContain('cargo audit --file contracts/tab_bureau_props/Cargo.lock');
    expect(secretsOf(yaml)).toEqual([]);
  });
});

describe('images.yml', () => {
  it('builds every generated image, pushes none, and starts each Node image as root through the entrypoint, with and without keyd', async () => {
    const yaml = await read('images.yml');
    const listed = [...yaml.matchAll(/^ {10}- (\S+\/Dockerfile)$/gm)].map((m) => m[1]);
    const generated = [...renderAll().keys()].filter((k) => k.endsWith('Dockerfile'));
    expect(listed).toEqual(generated);
    expect(yaml).toContain('run: docker build --file "$DOCKERFILE" --build-arg "OPENTAB_COMMIT=$GITHUB_SHA" --tag "$TAG" .');
    expect(code(yaml)).not.toMatch(/docker (push|login)|--push|registry/);
    expect(yaml).toContain('run: docker run --rm "$TAG" node /repo/infra/image-check.mjs --commit "$GITHUB_SHA"\n');
    // keyd on its own user, with a throwaway key the image's own keyd makes for the run.
    expect(yaml).toContain("opentab-keyd.mjs keygen --role seller --name image-check --key-dir /tmp/k");
    expect(yaml).toContain('-e "KEYD_KEY__IMAGE_CHECK=$key"');
    expect(yaml).toContain('node /repo/infra/image-check.mjs --commit "$GITHUB_SHA" --keyd-uid 1001 --keyd-state "$state"');
    expect(secretsOf(yaml)).toEqual([]);
  });
});

describe('verify-demo.yml', () => {
  it('runs `npx -y @useopentab/cli@0.1.5 verify demo` on a schedule in an empty directory and fails above 30 s', async () => {
    const yaml = await read('verify-demo.yml');
    expect(triggers(yaml)).toMatch(/schedule:\n {4}- cron: '[^']+'/);
    expect(yaml).toContain('CLI_VERSION: 0.1.5');
    expect(yaml).toContain("BUDGET_SECONDS: '30'");
    expect(yaml).toContain('npx -y "@useopentab/cli@${CLI_VERSION}" verify demo');
    expect(yaml).toContain('dir="$(mktemp -d)"');
    // No checkout and no workspace install: the published package, as a visitor gets it.
    expect(code(yaml)).not.toMatch(/actions\/checkout|pnpm/);
    expect(secretsOf(yaml)).toEqual([]);
  });
});

describe('mcp-registry.yml', () => {
  it('publishes server.json only by hand from main, with OIDC in the one job, no secret, a signed publisher, and npm checked first', async () => {
    const yaml = await read('mcp-registry.yml');
    expect(triggers(yaml)).toBe('on:\n  workflow_dispatch:\n');
    expect(yaml).toContain("    if: github.ref == 'refs/heads/main'\n");
    expect(yaml).toContain('    permissions:\n      contents: read\n      id-token: write\n');
    expect(code(yaml).match(/id-token: write/g)).toHaveLength(1);
    expect(secretsOf(yaml)).toEqual([]);
    expect(yaml).toMatch(/MCP_PUBLISHER_VERSION: v\d+\.\d+\.\d+\n/);
    expect(yaml).toContain('cosign verify-blob --bundle');
    // The npm check runs before the publisher is even downloaded.
    expect(yaml.indexOf('npm view')).toBeLessThan(yaml.indexOf('mcp-publisher login github-oidc'));
    expect(yaml).toContain('test "$published" = "$name"');
  });

  it("server.json names the CLI's own mcpName and version", async () => {
    const cli = JSON.parse(await readFile(new URL('../../packages/cli/package.json', import.meta.url), 'utf8'));
    const server = JSON.parse(await readFile(new URL('../../packages/cli/server.json', import.meta.url), 'utf8'));
    expect(server.name).toBe(cli.mcpName);
    expect(server.version).toBe(cli.version);
    expect(server.packages).toHaveLength(1);
    expect(server.packages[0]).toMatchObject({ registryType: 'npm', identifier: cli.name, version: cli.version, transport: { type: 'stdio' } });
    expect(server.packages[0].packageArguments[0]).toEqual(expect.objectContaining({ type: 'positional', value: 'mcp' }));
    expect(server.description.length).toBeLessThanOrEqual(100);
  });
});

describe('canary.yml', () => {
  it('spends testnet CCD only when started by hand: no schedule, main-only environment, two secrets, never beside the nightly', async () => {
    const yaml = await read('canary.yml');
    expect(triggers(yaml)).toBe('on:\n  workflow_dispatch:\n');
    expect(code(yaml)).not.toContain('schedule');
    expect(yaml).toContain('    environment: testnet-nightly');
    expect(secretsOf(yaml)).toEqual(['CI_KEYD_KEY_B64', 'CI_WALLET_EXPORT_B64']);
    // The nightly's group: the canary and the golden path use the same CI line and key.
    const nightly = await read('nightly-testnet.yml');
    expect(yaml).toContain('concurrency:\n  group: nightly-testnet\n  cancel-in-progress: false');
    expect(nightly).toContain('concurrency:\n  group: nightly-testnet\n  cancel-in-progress: false');
    expect(yaml).toContain('run: node infra/entrypoint.mjs pnpm exec tsx e2e/testnet/canary.ts --execute');
    // As in the nightly's golden path: no dependency's install script runs in the job with the keys.
    expect(code(yaml).match(/pnpm install.*/g)).toEqual(['pnpm install --frozen-lockfile --ignore-scripts']);
  });
});

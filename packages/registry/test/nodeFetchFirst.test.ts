/**
 * Importing @opentab/registry must leave Node's built-in fetch its own dispatcher (src/nodeFetchFirst.ts):
 * on undici 8.12.4's Agent, Node 26.0.0's fetch answers https requests with no headers. Checked in a
 * fresh process, because this one has long since loaded Node's fetch.
 *
 * Two checks:
 * - Where Node's fetch reads the `.2` global dispatcher slot (its bundled undici is 8 or later: Node
 *   26), neither slot holds the workspace undici's objects. On Node 22 and 24, whose fetch reads
 *   `.1`, importing undici 8.12.4 always fills `.2` with its Agent and wraps it into `.1`, whatever
 *   this guard does, so the slot check is skipped there.
 * - On every Node version, an https answer keeps its headers when Node's fetch runs after the
 *   import. This is what broke on 26 Nov 2026; it catches an undici or Node change even when the
 *   slots look right, and it is the check that matters on Node 22 and 24.
 * The https server is local, with a throwaway self-signed certificate made by `openssl` for the test.
 */
import { execFile, execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import http2 from 'node:http2';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const PACKAGE_DIR = fileURLToPath(new URL('..', import.meta.url));
/** The major version of the undici bundled in this Node (Node 22: 6, Node 24: 7, Node 26: 8). */
const NODE_UNDICI_MAJOR = Number.parseInt(process.versions.undici?.split('.')[0] ?? '0', 10);
/** Whether this Node's fetch reads `Symbol.for('undici.globalDispatcher.2')` (bundled undici 8 or later). */
const NODE_FETCH_READS_SLOT_2 = NODE_UNDICI_MAJOR >= 8;
const run = promisify(execFile);

async function inFreshProcess<T>(script: string, env: Readonly<Record<string, string>> = {}): Promise<T> {
  const { stdout } = await run(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
    cwd: PACKAGE_DIR,
    encoding: 'utf8',
    timeout: 20_000,
    env: { ...process.env, ...env },
  });
  return JSON.parse(stdout.trim().split('\n').at(-1) ?? '{}') as T;
}

const importEntry = (entry: string): string => `await import(${JSON.stringify(fileURLToPath(new URL(entry, import.meta.url)))});`;

function dispatcherAfterImport(entry: string): Promise<{ set: boolean; undiciAgent: boolean; legacyUndiciWrapper: boolean }> {
  return inFreshProcess(`
    ${importEntry(entry)}
    const { Agent, Dispatcher1Wrapper } = await import('undici');
    const d = globalThis[Symbol.for('undici.globalDispatcher.2')];
    const legacy = globalThis[Symbol.for('undici.globalDispatcher.1')];
    console.log(JSON.stringify({ set: d !== undefined, undiciAgent: d instanceof Agent, legacyUndiciWrapper: legacy instanceof Dispatcher1Wrapper }));`);
}

// Skipped where Node's fetch reads `.1` (Node 22, 24): there undici 8.12.4 fills both slots on import.
describe.skipIf(!NODE_FETCH_READS_SLOT_2)('importing registry keeps Node fetch’s own dispatcher (Node whose fetch reads the .2 slot)', () => {
  it('the package entry: neither dispatcher slot holds the workspace undici’s objects', async () => {
    expect(await dispatcherAfterImport('../src/index.ts')).toEqual({ set: true, undiciAgent: false, legacyUndiciWrapper: false });
  }, 30_000);

  it('safeFetch alone: the same', async () => {
    expect(await dispatcherAfterImport('../src/safeFetch.ts')).toEqual({ set: true, undiciAgent: false, legacyUndiciWrapper: false });
  }, 30_000);
});

describe('Node’s fetch keeps https response headers after registry is imported', () => {
  let dir = '';
  let server: http2.Http2SecureServer | undefined;
  let port = 0;

  beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'opentab-fetch-headers-'));
    // A throwaway certificate for localhost, valid for one day; only this test's child trusts it.
    execFileSync(
      'openssl',
      ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'key.pem', '-out', 'cert.pem', '-days', '1', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1'],
      { cwd: dir, stdio: 'ignore', timeout: 20_000 },
    );
    // h2 with an HTTP/1.1 fallback, as Railway's edge offers.
    server = http2.createSecureServer({ key: readFileSync(path.join(dir, 'key.pem')), cert: readFileSync(path.join(dir, 'cert.pem')), allowHTTP1: true }, (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json', 'payment-required': 'eyJ4NDAyVmVyc2lvbiI6Mn0', 'x-probe': 'kept' });
      res.end('{"ok":true}');
    });
    await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve));
    port = (server.address() as { port: number }).port;
  }, 30_000);

  afterAll(async () => {
    await new Promise<void>((resolve) => (server === undefined ? resolve() : server.close(() => resolve())));
    if (dir !== '') rmSync(dir, { recursive: true, force: true });
  });

  for (const entry of ['../src/index.ts', '../src/safeFetch.ts']) {
    it(`${entry.replace('../', '')} first, then fetch: the headers arrive`, async () => {
      const seen = await inFreshProcess<{ status: number; probe: string | null; paymentRequired: string | null; contentType: string | null; count: number; body: string }>(
        `
        ${importEntry(entry)}
        const res = await fetch('https://localhost:${port}/');
        console.log(JSON.stringify({
          status: res.status,
          probe: res.headers.get('x-probe'),
          paymentRequired: res.headers.get('payment-required'),
          contentType: res.headers.get('content-type'),
          count: [...res.headers].length,
          body: await res.text(),
        }));`,
        { NODE_EXTRA_CA_CERTS: path.join(dir, 'cert.pem') },
      );
      expect(seen).toMatchObject({ status: 200, probe: 'kept', paymentRequired: 'eyJ4NDAyVmVyc2lvbiI6Mn0', contentType: 'application/json', body: '{"ok":true}' });
      expect(seen.count).toBeGreaterThanOrEqual(3);
    }, 30_000);
  }
});

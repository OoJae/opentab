import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { utf8 } from '@opentab/codec';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { authorizeDrpRequest, createDrpHandler, DrpError, SqliteNonceStore } from '../src/index.js';
import { BUREAU, GENESIS, KEY_1, NOW, SELLER_TOKEN, sellerKey, signedHeader, world } from './fixtures.js';

let dir: string;
let file: string;
const open: SqliteNonceStore[] = [];

/** Opens the store over `file`, as a (re)started process would. */
function start(opts: { now?: () => number; maxEntries?: number } = {}): SqliteNonceStore {
  const s = new SqliteNonceStore({ path: file, now: opts.now ?? (() => NOW), ...(opts.maxEntries === undefined ? {} : { maxEntries: opts.maxEntries }) });
  open.push(s);
  return s;
}

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'drp-nonces-'));
  file = path.join(dir, 'drp-nonces.sqlite');
});
afterEach(async () => {
  for (const s of open.splice(0)) s.close();
  await rm(dir, { recursive: true, force: true });
});

describe('SqliteNonceStore', () => {
  it('remembers a nonce across a restart until it expires', () => {
    let now = 0;
    const first = start({ now: () => now });
    expect(first.remember('aa', 100)).toBe(true);
    expect(first.remember('aa', 100)).toBe(false);
    first.close();
    const second = start({ now: () => now });
    expect(second.remember('aa', 100)).toBe(false);
    expect(second.remember('bb', 100)).toBe(true);
    now = 100;
    expect(second.remember('aa', 200)).toBe(true);
  });

  it('fails closed when full, counting only unexpired nonces', () => {
    let now = 0;
    const s = start({ now: () => now, maxEntries: 2 });
    s.remember('a', 10);
    s.remember('b', 10);
    expect(() => s.remember('c', 10)).toThrow(expect.objectContaining({ code: 'replay_store_full' }));
    now = 10;
    expect(s.remember('c', 20)).toBe(true);
  });

  it('creates the file readable by its owner only', async () => {
    start();
    expect((await stat(file)).mode & 0o077).toBe(0);
  });

  it('refuses to open in a directory that does not exist', () => {
    expect(() => new SqliteNonceStore({ path: path.join(dir, 'missing', 'n.sqlite') })).toThrow();
  });
});

describe('a DRP-1 request replayed across a restart', () => {
  const body = utf8('{"format":"DRP-1/case"}');
  const input = (header: string, nonces: SqliteNonceStore) => ({
    header,
    body,
    genesis: GENESIS,
    bureau: BUREAU,
    now: NOW + 5_000,
    nonces,
    sellerKey: async (token: bigint) => (token === SELLER_TOKEN ? sellerKey : null),
  });

  it('is refused by authorizeDrpRequest after the store is reopened', async () => {
    const header = signedHeader(body, { nonce: new Uint8Array(16).fill(7) });
    expect(await authorizeDrpRequest(input(header, start()))).toBe(SELLER_TOKEN);
    open[0]?.close();
    const err = await authorizeDrpRequest(input(header, start())).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DrpError);
    expect((err as DrpError).code).toBe('replayed');
  });

  it('is refused at the last fresh instant of a request dated 60 s ahead, after a restart', async () => {
    const header = signedHeader(body, { issuedAt: NOW + 60_000, nonce: new Uint8Array(16).fill(8) });
    const accept = { ...input(header, start()), now: NOW };
    expect(await authorizeDrpRequest(accept)).toBe(SELLER_TOKEN);
    open[0]?.close();
    // 120 s after acceptance the request is still fresh (|issued_at - now| = 60 s): the store,
    // whose clock is now, must still hold the nonce.
    const last = NOW + 120_000;
    const err = await authorizeDrpRequest({ ...input(header, start({ now: () => last })), now: last }).catch((e: unknown) => e);
    expect((err as DrpError).code).toBe('replayed');
  });

  it('is answered 409 by a new handler over the same file, within the freshness window', async () => {
    const { chain, caseFile } = world();
    const bytes = utf8(JSON.stringify(caseFile));
    const header = signedHeader(bytes);
    const post = (handle: (req: Request) => Promise<Response>) =>
      handle(
        new Request('https://bureau.opentab.example/v1/drp/packs', {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'CCD-TAB-DRP': header },
          body: bytes,
        }),
      );
    const before = createDrpHandler({ chain, bureau: BUREAU, now: () => NOW, newKey: () => KEY_1, nonces: start() });
    expect((await post(before)).status).toBe(200);
    open[0]?.close();
    // The Bureau restarts 30 s later: the request is still fresh, its nonce is still remembered.
    const after = createDrpHandler({ chain, bureau: BUREAU, now: () => NOW + 30_000, newKey: () => KEY_1, nonces: start({ now: () => NOW + 30_000 }) });
    const res = await post(after);
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toBe('replayed');
  });
});

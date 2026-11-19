import { sha256, toHex } from '@opentab/codec';
import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import { cardPath, serveCard } from '../src/index.js';
import { BASE, cardBytes } from './fixtures.js';

describe('serveCard', () => {
  it('serves the exact bytes at the content-addressed path with immutable caching', async () => {
    const app = new Hono();
    const bytes = cardBytes();
    const hash = toHex(sha256(bytes));
    const served = serveCard(app, bytes);
    expect(served).toMatchObject({ sha256: hash, path: `/cards/${hash}.json`, url: undefined });
    expect(served.card.name).toBe('Meter');
    expect(cardPath(bytes)).toBe(served.path);
    const res = await app.request(served.path);
    expect(res.status).toBe(200);
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(bytes);
    expect(res.headers.get('content-type')).toBe('application/json');
    expect(res.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    expect(res.headers.get('etag')).toBe(`"${hash}"`);
    expect(res.headers.get('access-control-allow-origin')).toBe('*');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
  });

  it('answers 304 to a matching If-None-Match', async () => {
    const app = new Hono();
    const { path, sha256: hash } = serveCard(app, cardBytes());
    expect((await app.request(path, { headers: { 'if-none-match': `"x", W/"${hash}"` } })).status).toBe(304);
    expect((await app.request(path, { headers: { 'if-none-match': '"other"' } })).status).toBe(200);
  });

  it('serves HEAD without a body', async () => {
    const app = new Hono();
    const { path } = serveCard(app, cardBytes());
    const res = await app.request(path, { method: 'HEAD' });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('');
  });

  it('404s unknown hashes and malformed names', async () => {
    const app = new Hono();
    serveCard(app, cardBytes());
    for (const p of [`/cards/${'0'.repeat(64)}.json`, '/cards/abc.json', `/cards/${'A'.repeat(64)}.json`, '/cards/..%2f..%2fetc%2fpasswd', `/cards/${'0'.repeat(64)}.json.bak`]) {
      const res = await app.request(p);
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: 'not_found', message: 'no card with this hash' });
    }
  });

  it('redirects the well-known path to the current card, relative or absolute', async () => {
    const rel = new Hono();
    const a = serveCard(rel, cardBytes());
    const r1 = await rel.request('/.well-known/agent-card.json');
    expect(r1.status).toBe(302);
    expect(r1.headers.get('location')).toBe(a.path);
    expect(r1.headers.get('cache-control')).toBe('no-cache');

    const abs = new Hono();
    const b = serveCard(abs, cardBytes(), { publicBaseUrl: `${BASE}/` });
    expect(b.url).toBe(`${BASE}${b.path}`);
    expect((await abs.request('/.well-known/agent-card.json')).headers.get('location')).toBe(`${BASE}${b.path}`);
  });

  it('keeps serving previous cards at their own paths', async () => {
    const app = new Hono();
    const old = cardBytes({ version: '0.0.9' });
    const cur = cardBytes();
    const served = serveCard(app, cur, { previous: [old] });
    expect(new Uint8Array(await (await app.request(cardPath(old))).arrayBuffer())).toEqual(old);
    expect((await app.request('/.well-known/agent-card.json')).headers.get('location')).toBe(served.path);
  });

  it('copies the bytes, so later mutation of the input does not change what is served', async () => {
    const app = new Hono();
    const bytes = cardBytes();
    const copy = Uint8Array.from(bytes);
    const { path } = serveCard(app, bytes);
    bytes.fill(0x20);
    expect(new Uint8Array(await (await app.request(path)).arrayBuffer())).toEqual(copy);
  });

  it('refuses invalid cards at startup', () => {
    expect(() => serveCard(new Hono(), new TextEncoder().encode('{"name":"x"}'))).toThrow(/the card is not a valid/);
    expect(() => serveCard(new Hono(), cardBytes(), { previous: [new Uint8Array([1])] })).toThrow(/previous card 0/);
  });
});

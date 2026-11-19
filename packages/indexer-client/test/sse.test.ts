import { describe, expect, it } from 'vitest';
import { type IndexerStreamEvent, parseStreamEvent, SseParser, subscribeIndexerEvents } from '../src/index.js';

const BUREAU = { kind: 'TabClosed', txHash: 'ab'.repeat(32), blockHeight: '7', at: '2026-11-19T00:00:00.000Z', data: { tabId: '1' } };
const msg = (id: number, data: unknown = BUREAU, event = 'bureau'): string => `id: ${id}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

describe('SseParser', () => {
  it('parses fields, comments, multi-line data and every line ending', () => {
    const p = new SseParser();
    expect(p.push(': comment\r\nretry: 3000\r\n\r\n')).toEqual([]);
    // A CR at the very end may be half of a CRLF, so it is held until the next chunk.
    expect(p.push('event: bureau\rid: 5\rdata: {"a":\rdata: 1}\r\r')).toEqual([]);
    expect(p.push('data:x\r')).toEqual([{ event: 'bureau', data: '{"a":\n1}', id: '5', retry: null }]);
    expect(p.push('\n\n')).toEqual([{ event: 'message', data: 'x', id: '5', retry: null }]);
    expect(p.push('retry: 9\nunknown: y\nid: bad\u0000id\ndata: z\n\n')).toEqual([{ event: 'message', data: 'z', id: '5', retry: 9 }]);
  });

  it('bounds line and event sizes', () => {
    expect(() => new SseParser(16).push('data: 0123456789abcdef0123')).toThrow(/size/);
    const p = new SseParser(16);
    p.push('data: 0123456\n');
    expect(() => p.push('data: 0123456789\n')).toThrow(/size/);
  });
});

describe('parseStreamEvent', () => {
  it('validates each event type and rejects bad ids or payloads', () => {
    expect(parseStreamEvent({ event: 'bureau', data: JSON.stringify(BUREAU), id: '1', retry: null })).toEqual({ type: 'bureau', id: '1', data: BUREAU });
    expect(parseStreamEvent({ event: 'resync', data: '{"reason":"x"}', id: null, retry: null })).toEqual({ type: 'resync', id: null, data: { reason: 'x' } });
    expect(parseStreamEvent({ event: 'other', data: '{}', id: '1', retry: null })).toBeNull();
    expect(() => parseStreamEvent({ event: 'bureau', data: JSON.stringify(BUREAU), id: null, retry: null })).toThrow();
    expect(() => parseStreamEvent({ event: 'bureau', data: '{"kind":"Nope"}', id: '1', retry: null })).toThrow();
    expect(() => parseStreamEvent({ event: 'cis8', data: '{', id: '1', retry: null })).toThrow();
  });
});

function streamOf(chunks: string[]): Response {
  const enc = new TextEncoder();
  return new Response(
    new ReadableStream<Uint8Array>({
      start(c) {
        for (const ch of chunks) c.enqueue(enc.encode(ch));
        c.close();
      },
    }),
    { headers: { 'content-type': 'text/event-stream' } },
  );
}

describe('subscribeIndexerEvents', () => {
  it('delivers events, reconnects with Last-Event-ID and reports bad messages', async () => {
    const seen: IndexerStreamEvent[] = [];
    const errors: string[] = [];
    const lastIds: (string | null)[] = [];
    let n = 0;
    const sub = subscribeIndexerEvents({
      baseUrl: 'https://indexer.opentab.example/',
      initialRetryMs: 1,
      maxRetryMs: 2,
      onEvent: (e) => seen.push(e),
      onError: (e) => errors.push(e.message),
      fetch: async (url, init) => {
        expect(url).toBe('https://indexer.opentab.example/v1/events');
        lastIds.push(new Headers(init?.headers).get('last-event-id'));
        n += 1;
        if (n === 1) return streamOf([msg(1), 'event: bureau\nid: 2\ndata: {"kind":"Nope"}\n\n', msg(3).slice(0, 10), msg(3).slice(10)]);
        if (n === 2) return new Response('busy', { status: 503 });
        if (n === 3) return streamOf(['event: resync\ndata: {"reason":"refetch"}\n\n', msg(4)]);
        // Like fetch, a pending request rejects when the subscription aborts it.
        return new Promise<Response>((_, reject) => init?.signal?.addEventListener('abort', () => reject(new Error('aborted'))));
      },
    });
    for (let i = 0; i < 200 && seen.length < 4; i++) await new Promise((r) => setTimeout(r, 2));
    sub.close();
    await sub.done;
    expect(seen.map((e) => [e.type, e.id])).toEqual([
      ['bureau', '1'],
      ['bureau', '3'],
      ['resync', null],
      ['bureau', '4'],
    ]);
    expect(lastIds.slice(0, 3)).toEqual([null, '3', '3']);
    expect(sub.lastEventId).toBe('4');
    expect(errors.some((e) => e.startsWith('invalid bureau event'))).toBe(true);
    expect(errors).toContain('event stream answered HTTP 503');
  });

  it('starts from a given id and stops when aborted', async () => {
    const abort = new AbortController();
    let header: string | null = null;
    const sub = subscribeIndexerEvents({
      baseUrl: 'https://indexer.opentab.example',
      lastEventId: '41',
      signal: abort.signal,
      onEvent: () => {},
      fetch: async (_url, init) => {
        header = new Headers(init?.headers).get('last-event-id');
        return new Promise<Response>((_, reject) => init?.signal?.addEventListener('abort', () => reject(new Error('aborted'))));
      },
    });
    await new Promise((r) => setTimeout(r, 5));
    abort.abort();
    await sub.done;
    expect(header).toBe('41');
    const pre = new AbortController();
    pre.abort();
    const never = subscribeIndexerEvents({ baseUrl: 'https://indexer.opentab.example', signal: pre.signal, onEvent: () => {}, fetch: async () => streamOf([]) });
    await never.done;
    expect(never.lastEventId).toBeUndefined();
  });
});

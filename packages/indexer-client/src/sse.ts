/**
 * Server-sent events from `GET /v1/events`, over fetch streaming so it works the same in browsers
 * and in Node (no EventSource dependency, and request headers such as `Last-Event-ID` work).
 *
 * - Every message is validated with the zod schemas; invalid ones go to `onError` and are skipped.
 * - The connection is re-established with exponential backoff (honouring the server's `retry:`),
 *   resuming from the last seen id with `Last-Event-ID`. The server answers with `resync` when it
 *   can no longer replay from that id: clients must then refetch any state they cache.
 * - A single event or line larger than `maxEventBytes` aborts the connection (bounded memory).
 */
import type { FetchLike } from './client.js';
import {
  bureauEventSchema,
  cis8StreamEventSchema,
  type IndexerStreamEvent,
  registryStreamEventSchema,
  resyncStreamEventSchema,
} from './schemas.js';

/** One parsed SSE message before validation. */
export interface RawSseEvent {
  readonly event: string;
  readonly data: string;
  readonly id: string | null;
  readonly retry: number | null;
}

/** Incremental WHATWG event-stream parser. */
export class SseParser {
  readonly #maxBytes: number;
  #buffer = '';
  #event = '';
  #data: string[] = [];
  #dataBytes = 0;
  #id: string | null = null;
  #retry: number | null = null;

  constructor(maxEventBytes = 64 * 1024) {
    this.#maxBytes = maxEventBytes;
  }

  /** Feed decoded text; returns the messages completed by it. Throws when a message is too large. */
  push(chunk: string): RawSseEvent[] {
    this.#buffer += chunk;
    const out: RawSseEvent[] = [];
    for (;;) {
      const m = /\r\n|\r|\n/.exec(this.#buffer);
      if (m === null) break;
      // A lone CR at the very end may be the first half of CRLF: wait for more input.
      if (m[0] === '\r' && m.index === this.#buffer.length - 1) break;
      const line = this.#buffer.slice(0, m.index);
      this.#buffer = this.#buffer.slice(m.index + m[0].length);
      const done = this.#line(line);
      if (done !== null) out.push(done);
    }
    if (this.#buffer.length > this.#maxBytes) throw new Error('SSE line exceeds the size limit');
    return out;
  }

  #line(line: string): RawSseEvent | null {
    if (line === '') return this.#dispatch();
    if (line.startsWith(':')) return null;
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    switch (field) {
      case 'event':
        this.#event = value;
        break;
      case 'data':
        this.#dataBytes += value.length + 1;
        if (this.#dataBytes > this.#maxBytes) throw new Error('SSE event exceeds the size limit');
        this.#data.push(value);
        break;
      case 'id':
        if (!value.includes('\0')) this.#id = value;
        break;
      case 'retry':
        if (/^[0-9]{1,9}$/.test(value)) this.#retry = Number(value);
        break;
      default:
        break;
    }
    return null;
  }

  #dispatch(): RawSseEvent | null {
    const hasData = this.#data.length > 0;
    const msg: RawSseEvent = {
      event: this.#event === '' ? 'message' : this.#event,
      data: this.#data.join('\n'),
      id: this.#id,
      retry: this.#retry,
    };
    this.#event = '';
    this.#data = [];
    this.#dataBytes = 0;
    this.#retry = null;
    return hasData ? msg : null;
  }
}

/** Validates one raw message into a typed stream event, or throws. */
export function parseStreamEvent(raw: RawSseEvent): IndexerStreamEvent | null {
  const json: unknown = JSON.parse(raw.data);
  switch (raw.event) {
    case 'bureau':
      return { type: 'bureau', id: requireId(raw), data: bureauEventSchema.parse(json) };
    case 'cis8':
      return { type: 'cis8', id: requireId(raw), data: cis8StreamEventSchema.parse(json) };
    case 'registry':
      return { type: 'registry', id: requireId(raw), data: registryStreamEventSchema.parse(json) };
    case 'resync':
      return { type: 'resync', id: raw.id, data: resyncStreamEventSchema.parse(json) };
    default:
      return null;
  }
}

function requireId(raw: RawSseEvent): string {
  if (raw.id === null || !/^[0-9]{1,20}$/.test(raw.id)) throw new Error(`${raw.event} event without a numeric id`);
  return raw.id;
}

export interface SubscribeOptions {
  readonly baseUrl: string;
  readonly onEvent: (event: IndexerStreamEvent) => void;
  /** Non-fatal problems: dropped connections, invalid messages. */
  readonly onError?: (error: Error) => void;
  /** Resume after this event id. */
  readonly lastEventId?: string;
  readonly signal?: AbortSignal;
  readonly fetch?: FetchLike;
  /** First reconnect delay. Default 1 s; doubles up to `maxRetryMs`. */
  readonly initialRetryMs?: number;
  /** Default 30 s. */
  readonly maxRetryMs?: number;
  /** Default 64 KiB. */
  readonly maxEventBytes?: number;
}

export interface Subscription {
  /** Stops the stream; `done` resolves once it has. */
  close(): void;
  /** The id of the last event delivered. */
  readonly lastEventId: string | undefined;
  readonly done: Promise<void>;
}

/** Follows `GET /v1/events` until closed or aborted, reconnecting on errors. */
export function subscribeIndexerEvents(opts: SubscribeOptions): Subscription {
  const abort = new AbortController();
  if (opts.signal !== undefined) {
    if (opts.signal.aborted) abort.abort();
    else opts.signal.addEventListener('abort', () => abort.abort(), { once: true });
  }
  const doFetch: FetchLike = opts.fetch ?? ((input, init) => fetch(input, init));
  const url = `${opts.baseUrl.replace(/\/+$/, '')}/v1/events`;
  const initial = opts.initialRetryMs ?? 1_000;
  const max = opts.maxRetryMs ?? 30_000;
  const onError = opts.onError ?? (() => {});
  let lastEventId = opts.lastEventId;
  let delay = initial;

  const run = async (): Promise<void> => {
    while (!abort.signal.aborted) {
      try {
        const headers: Record<string, string> = { accept: 'text/event-stream' };
        if (lastEventId !== undefined) headers['last-event-id'] = lastEventId;
        const res = await doFetch(url, { headers, signal: abort.signal });
        if (!res.ok || res.body === null) throw new Error(`event stream answered HTTP ${res.status}`);
        delay = initial;
        const parser = new SseParser(opts.maxEventBytes);
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          for (const raw of parser.push(decoder.decode(value, { stream: true }))) {
            if (raw.retry !== null) delay = Math.min(Math.max(raw.retry, initial), max);
            let event: IndexerStreamEvent | null;
            try {
              event = parseStreamEvent(raw);
            } catch (e) {
              onError(new Error(`invalid ${raw.event} event: ${e instanceof Error ? e.message : String(e)}`));
              continue;
            }
            if (event === null) continue;
            if (event.id !== null) lastEventId = event.id;
            opts.onEvent(event);
          }
        }
        if (!abort.signal.aborted) onError(new Error('event stream ended'));
      } catch (e) {
        if (abort.signal.aborted) return;
        onError(e instanceof Error ? e : new Error(String(e)));
      }
      if (abort.signal.aborted) return;
      await sleep(delay, abort.signal);
      delay = Math.min(delay * 2, max);
    }
  };

  const done = run();
  return {
    close: () => abort.abort(),
    get lastEventId() {
      return lastEventId;
    },
    done,
  };
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });
}

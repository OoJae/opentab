/**
 * The `GET /v1/events` server-sent-event hub: decoded bureau, CIS-8 and registry events, each with
 * its event row id, so a client can resume with `Last-Event-ID`.
 *
 * - Each client has a bounded buffer (a counting queue); a client that falls `bufferSize` live
 *   messages behind gets a final `resync` event and is disconnected rather than buffered without
 *   limit.
 * - A reconnecting client is replayed from the database (at most `replayLimit` events, else it gets
 *   `resync` and must refetch). The replay is written as the client reads (the stream's `pull`), so
 *   a replay longer than the buffer is delivered in full; live events that arrive meanwhile are held
 *   (at most `bufferSize`) and de-duplicated.
 * - At most `maxClients` streams in all and `maxPerClient` per client.
 * - A comment line every `heartbeatMs` keeps proxies from closing idle streams.
 */
import type { StreamItem } from '../db/rows.js';

export interface EventHubOptions {
  /** Default 200. */
  readonly maxClients?: number;
  /** Streams per client (the key the caller passes to `connect`). Default 5. */
  readonly maxPerClient?: number;
  /** Messages buffered per client. Default 256. */
  readonly bufferSize?: number;
  /** Default 15 s. */
  readonly heartbeatMs?: number;
  /** Most events replayed after Last-Event-ID. Default 1 000. */
  readonly replayLimit?: number;
  /** Events with id greater than `afterId`, ascending, at most `limit`. */
  readonly replay: (afterId: bigint, limit: number) => Promise<StreamItem[]>;
}

interface Client {
  readonly controller: ReadableStreamDefaultController<Uint8Array>;
  readonly key: string | null;
  /** Live events held while the client is being replayed; null once it is live. */
  pending: StreamItem[] | null;
  /** Replayed (then held) events not yet written; written as the client reads. */
  backlog: StreamItem[];
  /** Whether the replay query has answered. */
  replayed: boolean;
  /** Set while {@link EventHub.#pump} runs: an enqueue can call `pull` (and so the pump) again. */
  pumping: boolean;
  lastId: bigint;
  closed: boolean;
}

const encoder = new TextEncoder();
const enc = (s: string): Uint8Array => encoder.encode(s);

export function formatSse(item: StreamItem): string {
  return `id: ${item.id}\nevent: ${item.event}\ndata: ${JSON.stringify(item.data)}\n\n`;
}

function resyncText(reason: string): string {
  return `event: resync\ndata: ${JSON.stringify({ reason })}\n\n`;
}

export class EventHub {
  readonly #clients = new Set<Client>();
  readonly #perClient = new Map<string, number>();
  readonly #max: number;
  readonly #maxPerClient: number;
  readonly #buffer: number;
  readonly #replayLimit: number;
  readonly #replay: (afterId: bigint, limit: number) => Promise<StreamItem[]>;
  readonly #timer: ReturnType<typeof setInterval>;

  constructor(opts: EventHubOptions) {
    this.#max = opts.maxClients ?? 200;
    this.#maxPerClient = opts.maxPerClient ?? 5;
    this.#buffer = opts.bufferSize ?? 256;
    this.#replayLimit = opts.replayLimit ?? 1_000;
    this.#replay = opts.replay;
    this.#timer = setInterval(() => this.#broadcast(': heartbeat\n\n'), opts.heartbeatMs ?? 15_000);
    this.#timer.unref?.();
  }

  get clients(): number {
    return this.#clients.size;
  }

  /** Whether `key` already has its most streams open. */
  atClientLimit(key: string): boolean {
    return (this.#perClient.get(key) ?? 0) >= this.#maxPerClient;
  }

  /**
   * Opens a stream for client `key` (null: not counted per client), or returns null when the hub is
   * full or the client has its most streams. `lastEventId` must be a decimal id.
   */
  connect(lastEventId: bigint | null, key: string | null = null): Response | null {
    if (this.#clients.size >= this.#max || (key !== null && this.atClientLimit(key))) return null;
    let client: Client | undefined;
    const stream = new ReadableStream<Uint8Array>(
      {
        start: (controller) => {
          client = { controller, key, pending: lastEventId === null ? null : [], backlog: [], replayed: false, pumping: false, lastId: lastEventId ?? -1n, closed: false };
          this.#clients.add(client);
          if (key !== null) this.#perClient.set(key, (this.#perClient.get(key) ?? 0) + 1);
          controller.enqueue(enc('retry: 3000\n\n'));
        },
        pull: () => {
          if (client !== undefined) this.#pump(client);
        },
        cancel: () => {
          if (client !== undefined) this.#drop(client);
        },
      },
      new CountQueuingStrategy({ highWaterMark: this.#buffer }),
    );
    if (client !== undefined && lastEventId !== null) void this.#resume(client, lastEventId);
    return new Response(stream, {
      status: 200,
      headers: {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      },
    });
  }

  /** Sends newly applied events to every client. */
  publish(items: readonly StreamItem[]): void {
    for (const c of this.#clients) {
      if (c.pending !== null) {
        c.pending.push(...items);
        if (c.pending.length > this.#buffer) this.#overflow(c);
        continue;
      }
      for (const item of items) this.#send(c, item);
    }
  }

  /** Disconnects every client and stops the heartbeat. */
  close(): void {
    clearInterval(this.#timer);
    for (const c of [...this.#clients]) {
      this.#drop(c);
      try {
        c.controller.close();
      } catch {
        // already closed by the consumer
      }
    }
  }

  async #resume(c: Client, afterId: bigint): Promise<void> {
    try {
      const items = await this.#replay(afterId, this.#replayLimit + 1);
      if (items.length > this.#replayLimit) this.#write(c, resyncText('too many events since Last-Event-ID; refetch state'));
      else c.backlog.push(...items);
    } catch {
      this.#write(c, resyncText('replay unavailable; refetch state'));
    }
    c.replayed = true;
    this.#pump(c);
  }

  /**
   * Writes the backlog while the client's queue has room; once the replay is written, the live
   * events held meanwhile go the same way, then the client is live. Not reentrant: an enqueue may
   * call the stream's `pull` at once, and the running loop already writes whatever fits.
   */
  #pump(c: Client): void {
    if (c.pumping) return;
    c.pumping = true;
    try {
      for (;;) {
        if (c.closed || c.pending === null) return;
        while (c.backlog.length > 0) {
          const room = c.controller.desiredSize;
          if (room !== null && room <= 0) return;
          this.#send(c, c.backlog.shift() as StreamItem);
          if (c.closed) return;
        }
        if (!c.replayed) return;
        if (c.pending.length === 0) {
          c.pending = null;
          return;
        }
        c.backlog = c.pending;
        c.pending = [];
      }
    } finally {
      c.pumping = false;
    }
  }

  #send(c: Client, item: StreamItem): void {
    const id = BigInt(item.id);
    if (id <= c.lastId) return;
    c.lastId = id;
    this.#write(c, formatSse(item));
  }

  #write(c: Client, text: string): void {
    if (c.closed) return;
    const room = c.controller.desiredSize;
    if (room !== null && room <= 0) {
      this.#overflow(c);
      return;
    }
    try {
      c.controller.enqueue(enc(text));
    } catch {
      this.#drop(c);
    }
  }

  #overflow(c: Client): void {
    if (c.closed) return;
    try {
      c.controller.enqueue(enc(resyncText('client too slow; reconnect with Last-Event-ID')));
      c.controller.close();
    } catch {
      // the consumer is already gone
    }
    this.#drop(c);
  }

  #broadcast(text: string): void {
    for (const c of this.#clients) if (c.pending === null) this.#write(c, text);
  }

  #drop(c: Client): void {
    c.closed = true;
    if (!this.#clients.delete(c)) return;
    if (c.key !== null) {
      const n = (this.#perClient.get(c.key) ?? 1) - 1;
      if (n <= 0) this.#perClient.delete(c.key);
      else this.#perClient.set(c.key, n);
    }
  }
}

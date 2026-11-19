/**
 * The `GET /v1/events` server-sent-event hub: decoded bureau, CIS-8 and registry events, each with
 * its event row id, so a client can resume with `Last-Event-ID`.
 *
 * - Each client has a bounded buffer (a counting queue); a client that falls `bufferSize` messages
 *   behind gets a final `resync` event and is disconnected rather than buffered without limit.
 * - A reconnecting client is replayed from the database (at most `replayLimit` events, else it gets
 *   `resync` and must refetch); live events that arrive during the replay are held and de-duplicated.
 * - A comment line every `heartbeatMs` keeps proxies from closing idle streams.
 */
import type { StreamItem } from '../db/rows.js';

export interface EventHubOptions {
  /** Default 200. */
  readonly maxClients?: number;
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
  /** Live events held while the client is being replayed. */
  pending: StreamItem[] | null;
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
  readonly #max: number;
  readonly #buffer: number;
  readonly #replayLimit: number;
  readonly #replay: (afterId: bigint, limit: number) => Promise<StreamItem[]>;
  readonly #timer: ReturnType<typeof setInterval>;

  constructor(opts: EventHubOptions) {
    this.#max = opts.maxClients ?? 200;
    this.#buffer = opts.bufferSize ?? 256;
    this.#replayLimit = opts.replayLimit ?? 1_000;
    this.#replay = opts.replay;
    this.#timer = setInterval(() => this.#broadcast(': heartbeat\n\n'), opts.heartbeatMs ?? 15_000);
    this.#timer.unref?.();
  }

  get clients(): number {
    return this.#clients.size;
  }

  /** Opens a stream, or returns null when the hub is full. `lastEventId` must be a decimal id. */
  connect(lastEventId: bigint | null): Response | null {
    if (this.#clients.size >= this.#max) return null;
    let client: Client | undefined;
    const stream = new ReadableStream<Uint8Array>(
      {
        start: (controller) => {
          client = { controller, pending: lastEventId === null ? null : [], lastId: lastEventId ?? -1n, closed: false };
          this.#clients.add(client);
          controller.enqueue(enc('retry: 3000\n\n'));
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
      if (items.length > this.#replayLimit) {
        this.#write(c, resyncText('too many events since Last-Event-ID; refetch state'));
      } else {
        for (const item of items) this.#send(c, item);
      }
    } catch {
      this.#write(c, resyncText('replay unavailable; refetch state'));
    }
    const held = c.pending ?? [];
    c.pending = null;
    for (const item of held) this.#send(c, item);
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
    this.#clients.delete(c);
  }
}

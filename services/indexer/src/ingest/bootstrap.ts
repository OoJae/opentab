/**
 * One-off CIS-8004 bootstrap from the hosted registry indexer, instead of replaying the chain.
 *
 * 1. The hosted indexer's testnet sync height becomes the cut-over: hosted history supplies every
 *    CIS-8004 event at or below it, the follower every event above it. The cut-over is stored
 *    before anything else, so the two sources never overlap.
 * 2. Every agent is listed (500 per page) and its history fetched with bounded concurrency. Each raw
 *    event is decoded with the codec and must agree with the row's tag, name and token; an agent
 *    whose history fails that check is not ingested (fail closed) and is counted as rejected.
 * 3. Progress is stored per agent, so a restart resumes where it stopped.
 *
 * Without a hosted indexer configured, the cut-over is the block before the follower's start and
 * agents registered earlier are not indexed (stated in /healthz as `disabled`).
 */
import { decodeCis8004Event, fromHex } from '@opentab/codec';
import { getKv, KV, setKv } from '../db/kv.js';
import type { Sql } from '../db/sql.js';
import type { HostedEvent, HostedIndexerPort } from '../hosted/indexerApi.js';
import { type Logger, messageOf } from '../log.js';
import { cis8004Data, cis8004Token } from './eventData.js';
import { insertEvent, type NewEvent, refreshProjections } from './insert.js';

export type BootstrapStatus = 'pending' | 'done' | 'disabled';

interface Stored {
  readonly status: BootstrapStatus;
  readonly cutover: string;
}

export interface BootstrapDeps {
  readonly sql: Sql;
  readonly hosted: HostedIndexerPort | null;
  readonly log: Logger;
  /** First height the follower applies. */
  readonly followStart: bigint;
}

export interface BootstrapOptions {
  /** Agents whose history is fetched at once. Default 4. */
  readonly concurrency?: number;
}

/** Decodes and checks one hosted event; throws when it disagrees with its row. */
export function hostedEventToNew(e: HostedEvent): NewEvent {
  const decoded = decodeCis8004Event(fromHex(e.rawHex));
  if (Number.parseInt(e.rawHex.slice(0, 2), 16) !== e.eventTag) throw new Error(`event tag ${e.eventTag} does not match the payload`);
  if (decoded.type !== e.eventName) throw new Error(`event name ${e.eventName} does not match the decoded ${decoded.type}`);
  const token = cis8004Token(decoded);
  if (token !== null && token !== e.tokenId) throw new Error(`event of token ${token} listed under token ${e.tokenId}`);
  return {
    source: 'cis8004',
    blockHeight: e.blockHeight,
    blockHash: e.blockHash,
    txHash: e.txHash,
    txIndex: null,
    eventIndex: e.eventIndex,
    atMs: e.at,
    kind: decoded.type,
    data: cis8004Data(decoded),
    rawHex: e.rawHex,
    origin: 'hosted',
    token: e.tokenId,
  };
}

export class Cis8004Bootstrap {
  readonly #deps: BootstrapDeps;
  readonly #concurrency: number;
  #state = 'pending';
  #rejected = 0;

  constructor(deps: BootstrapDeps, opts: BootstrapOptions = {}) {
    this.#deps = deps;
    this.#concurrency = Math.max(1, opts.concurrency ?? 4);
  }

  /** `pending`, `running`, `done`, `disabled`, or `failed: <reason>`, plus rejected agents. */
  status(): string {
    return this.#rejected > 0 ? `${this.#state} (${this.#rejected} rejected)` : this.#state;
  }

  async #stored(): Promise<Stored | null> {
    const v = await getKv(this.#deps.sql, KV.cis8004Bootstrap);
    return v === null ? null : (JSON.parse(v) as Stored);
  }

  /** The last height whose CIS-8004 events come from the hosted indexer (stored on first call). */
  async cutover(): Promise<bigint> {
    const stored = await this.#stored();
    if (stored !== null) {
      this.#state = stored.status;
      return BigInt(stored.cutover);
    }
    const { sql, hosted } = this.#deps;
    const value: Stored =
      hosted === null
        ? { status: 'disabled', cutover: (this.#deps.followStart - 1n).toString() }
        : { status: 'pending', cutover: (await hosted.syncHeight()).toString() };
    await setKv(sql, KV.cis8004Bootstrap, JSON.stringify(value));
    this.#state = value.status;
    return BigInt(value.cutover);
  }

  /** Runs the bootstrap to completion (resumable). */
  async run(signal?: AbortSignal): Promise<void> {
    const { sql, hosted, log } = this.#deps;
    const cutover = await this.cutover();
    const stored = await this.#stored();
    if (hosted === null || stored === null || stored.status !== 'pending') return;
    this.#state = 'running';
    try {
      const done = new Set((await sql.query<{ token: string; events: number }>('SELECT token::text AS token, events FROM bootstrap_agents')).map((r) => {
        if (Number(r.events) < 0) this.#rejected += 1;
        return r.token;
      }));
      const todo: bigint[] = [];
      for (let offset = 0, total = 1; offset < total; ) {
        const page = await hosted.agentPage(offset, 500);
        total = page.total;
        if (page.agents.length === 0) break;
        offset += page.agents.length;
        for (const a of page.agents) if (!done.has(a.token.toString())) todo.push(a.token);
      }
      let next = 0;
      const worker = async (): Promise<void> => {
        while (next < todo.length && signal?.aborted !== true) {
          const token = todo[next++] as bigint;
          await this.#ingestAgent(token, cutover);
        }
      };
      await Promise.all(Array.from({ length: this.#concurrency }, worker));
      if (signal?.aborted === true) {
        this.#state = 'pending';
        return;
      }
      await setKv(sql, KV.cis8004Bootstrap, JSON.stringify({ status: 'done', cutover: cutover.toString() } satisfies Stored));
      this.#state = 'done';
      log('info', 'cis8004 bootstrap done', { agents: todo.length, rejected: this.#rejected, cutover: cutover.toString() });
    } catch (e) {
      this.#state = `failed: ${messageOf(e)}`;
      throw e;
    }
  }

  async #ingestAgent(token: bigint, cutover: bigint): Promise<void> {
    const { sql, hosted, log } = this.#deps;
    if (hosted === null) return;
    const history = (await hosted.history(token)).filter((e) => e.blockHeight <= cutover);
    let events: NewEvent[];
    try {
      events = history.map(hostedEventToNew);
    } catch (e) {
      this.#rejected += 1;
      log('warn', 'hosted history rejected', { token: token.toString(), error: messageOf(e) });
      await sql.query('INSERT INTO bootstrap_agents (token, events) VALUES ($1::numeric, -1) ON CONFLICT (token) DO NOTHING', [token.toString()]);
      return;
    }
    await sql.transaction(async (q) => {
      const inserted = [];
      for (const ne of events) {
        const row = await insertEvent(q, ne);
        if (row !== null) inserted.push(row);
      }
      await refreshProjections(q, inserted);
      await q.query('INSERT INTO bootstrap_agents (token, events) VALUES ($1::numeric, $2) ON CONFLICT (token) DO NOTHING', [token.toString(), events.length]);
    });
  }
}

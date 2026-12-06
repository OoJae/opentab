/**
 * Meter's read operations, shared by the HTTP routes and `ask`. Each returns the HTTP answer: 200
 * with the data (and its source), or 404. Source failures throw `DataError` (503, uncharged).
 */
import type { BadgeCache, ChainAgentView } from './badges.js';
import { checkPayment } from './check.js';
import type { KeyRef, MeterData } from './data/port.js';
import type { AgentListQuery, KeyListQuery } from './params.js';

export type Answer =
  | {
      readonly status: 200;
      readonly body: Readonly<Record<string, unknown>>;
      /**
       * The answer is the registry fallback's agent record: the current CIS-8004 record alone, without
       * the history and keys the route sells. The paid routes charge it nothing.
       */
      readonly partial?: true;
    }
  | { readonly status: 404; readonly body: { readonly error: 'not_found'; readonly message: string } };

export interface MeterServiceDeps {
  readonly data: MeterData;
  readonly badges: BadgeCache;
  /** The on-chain record (CIS-8004 `agentOf`) the payment check reads and decides on before answering ok from the cache. */
  readonly agentOnChain?: (token: bigint) => Promise<ChainAgentView | null>;
  readonly now?: () => number;
}

const notFound = (message: string): Answer => ({ status: 404, body: { error: 'not_found', message } });

/** Drops keys whose value is undefined (zod optionals → exact optional properties). */
function defined<T extends object>(o: T): { [K in keyof T]?: Exclude<T[K], undefined> } {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as { [K in keyof T]?: Exclude<T[K], undefined> };
}

export class MeterService {
  readonly #deps: MeterServiceDeps;

  constructor(deps: MeterServiceDeps) {
    this.#deps = deps;
  }

  async listAgents(q: AgentListQuery): Promise<Answer> {
    const page = await this.#deps.data.agents(defined(q));
    return { status: 200, body: { source: 'indexer', items: page.items, next: page.next } };
  }

  async agent(token: bigint): Promise<Answer> {
    const rec = await this.#deps.data.agent(token);
    if (rec === null) return notFound(`no agent ${token}`);
    const body = { source: rec.source, agent: rec.agent };
    return rec.source === 'registry' ? { status: 200, body, partial: true } : { status: 200, body };
  }

  async walletHistory(token: bigint): Promise<Answer> {
    const history = await this.#deps.data.walletHistory(token);
    return history === null ? notFound(`no agent ${token}`) : { status: 200, body: { source: 'indexer', token: token.toString(), items: history.items } };
  }

  async badge(token: bigint): Promise<Answer> {
    const cached = await this.#deps.badges.get(token);
    return cached === null ? notFound(`no agent ${token}`) : { status: 200, body: { ...cached } };
  }

  async listKeys(q: KeyListQuery): Promise<Answer> {
    const page = await this.#deps.data.cis8Keys(defined(q));
    return { status: 200, body: { source: 'indexer', items: page.items, next: page.next } };
  }

  async key(ref: KeyRef): Promise<Answer> {
    const rec = await this.#deps.data.cis8Key(ref);
    return rec === null ? notFound('no such external key') : { status: 200, body: { source: rec.source, key: rec.key } };
  }

  async check(token: bigint, payTo: string): Promise<Answer> {
    const { data, badges, agentOnChain, now } = this.#deps;
    const result = await checkPayment(
      { data, badges, ...(agentOnChain === undefined ? {} : { agentOnChain }), ...(now === undefined ? {} : { now }) },
      token,
      payTo,
    );
    return { status: 200, body: { ...result } };
  }
}

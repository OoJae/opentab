/**
 * `/sellers`: every seller registered with tab_bureau (`registerSeller`), with the policy the
 * bureau holds for it (`sellerOf`): the largest tab, the buyers it admits, its billing-cycle bounds
 * and its daily budget of new tabs; and its agent in the CIS-8004 registry (status, card, badge).
 *
 * The sellers are the tokens of the indexer's SellerRegistered events (`GET /v1/bureau/events`,
 * paged), each read with `GET /v1/bureau/sellers/:token` and `GET /v1/agents/:token`. A seller that
 * registers again replaces its policy, so the view is the latest one. Names come from the deployment
 * files (lib/knownAgents.ts); any other seller is shown by its token.
 */
import type { ReactNode } from 'react';
import type { AgentDetail, BureauEvent, SellerRecord } from '../api/indexer.js';
import { ErrorNotice, Facts, Label, Loading, Notice, TxLink } from '../components/ui.js';
import { useAsync, useTitle } from '../hooks.js';
import { describeError } from '../lib/errors.js';
import { accountExplorerUrl, formatCcd, formatDuration, formatUtc } from '../lib/format.js';
import { agentText, knownAgent } from '../lib/knownAgents.js';
import { Link } from '../router.js';
import { type Services, useServices } from '../services.js';

/** Events read per page, and the most pages read (100,000 registrations). */
const PAGE = 500;
const MAX_PAGES = 200;
/** Sellers read at once. */
const SELLER_CONCURRENCY = 4;
const DAY_MS = 86_400_000;

const TIER_TEXT = ['T0 (owner account)', 'T1 (verified identity document)', 'T2 (verified company)'] as const;

type Read<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: unknown };

interface SellerEntry {
  readonly token: string;
  /** Its SellerRegistered events, oldest first. */
  readonly registrations: readonly BureauEvent[];
  readonly seller: Read<SellerRecord>;
  readonly agent: Read<AgentDetail>;
}

interface Directory {
  readonly sellers: readonly SellerEntry[];
  /** Every page of SellerRegistered events was read. */
  readonly complete: boolean;
}

async function read<T>(load: () => Promise<T>): Promise<Read<T>> {
  try {
    return { ok: true, value: await load() };
  } catch (error) {
    return { ok: false, error };
  }
}

/** The registered sellers: CI's last, each group in token order. */
function order(a: SellerEntry, b: SellerEntry): number {
  const ca = knownAgent(a.token)?.ci === true ? 1 : 0;
  const cb = knownAgent(b.token)?.ci === true ? 1 : 0;
  if (ca !== cb) return ca - cb;
  return BigInt(a.token) < BigInt(b.token) ? -1 : BigInt(a.token) > BigInt(b.token) ? 1 : 0;
}

async function loadDirectory(indexer: Services['indexer']): Promise<Directory> {
  const byToken = new Map<string, BureauEvent[]>();
  let since: string | undefined;
  let complete = false;
  for (let page = 0; page < MAX_PAGES; page++) {
    const { items, next } = await indexer.bureauEvents({ kind: 'SellerRegistered', limit: PAGE, ...(since === undefined ? {} : { since }) });
    for (const e of items) {
      const token = e.data['sellerToken'];
      if (e.kind !== 'SellerRegistered' || token === undefined || token === null || !/^(0|[1-9][0-9]{0,19})$/.test(token)) continue;
      byToken.set(token, [...(byToken.get(token) ?? []), e]);
    }
    if (items.length < PAGE || next === null) {
      complete = true;
      break;
    }
    since = next;
  }
  const tokens = [...byToken.keys()];
  const sellers: SellerEntry[] = [];
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < tokens.length) {
      const i = next++;
      const token = tokens[i] as string;
      const [seller, agent] = await Promise.all([read(() => indexer.seller(token)), read(() => indexer.agent(token))]);
      sellers[i] = { token, registrations: byToken.get(token) ?? [], seller, agent };
    }
  };
  await Promise.all(Array.from({ length: Math.min(SELLER_CONCURRENCY, tokens.length) }, worker));
  return { sellers: sellers.sort(order), complete };
}

export function SellersPage() {
  useTitle('Sellers');
  const { indexer } = useServices();
  const directory = useAsync(() => loadDirectory(indexer), [indexer]);
  return (
    <>
      <h1>Sellers</h1>
      <p className="lead">
        Every seller registered with tab_bureau on Concordium testnet, with the policy the bureau holds for it: which buyers it opens tabs
        for, how large and for how long. Read from OpenTab’s indexer.
      </p>
      <section className="card" aria-labelledby="open-title">
        <h2 id="open-title">How a buyer opens a tab</h2>
        <p>
          The buyer agent’s owner opens a credit line for it once. The agent then opens a tab with a seller on its own: it reads the
          seller’s card, runs the handshake at the URL the card names, and the seller checks the buyer against the policy below before
          both sign the tab. A seller set up with <code>opentab init</code> serves its API and its cards from one origin, its public URL
          below. <Link to="/build#buyers">Build with OpenTab: buyers</Link> has the commands and the buyer SDK example.
        </p>
      </section>
      {directory.status === 'loading' ? <Loading what="the sellers" /> : null}
      {directory.status === 'error' ? <ErrorNotice error={directory.error} onRetry={directory.reload} /> : null}
      {directory.status === 'ready' ? (
        <>
          <p data-testid="sellers-count">
            {directory.data.sellers.length === 1 ? '1 seller is' : `${directory.data.sellers.length} sellers are`} registered.
          </p>
          {directory.data.complete ? null : (
            <Notice tone="warning" title={`Only the first ${PAGE * MAX_PAGES} seller registrations were read; later sellers are not listed.`} />
          )}
          {directory.data.sellers.map((s) => (
            <SellerCard key={s.token} entry={s} />
          ))}
        </>
      ) : null}
    </>
  );
}

function Account({ address }: { address: string }) {
  return (
    <a className="mono wrap" href={accountExplorerUrl(address)} target="_blank" rel="noopener noreferrer">
      {address}
      <span className="visually-hidden"> (opens CCDExplorer in a new tab)</span>
    </a>
  );
}

/** Top-level names reserved by RFC 2606: never a public host. */
const RESERVED_TLDS: ReadonlySet<string> = new Set(['test', 'example', 'invalid', 'localhost']);

/** The origin of an https card URL on a public host: where a seller set up with `opentab init` serves its API. */
function publicOrigin(uri: string | null): string | null {
  if (uri === null) return null;
  try {
    const url = new URL(uri);
    if (url.protocol !== 'https:' || RESERVED_TLDS.has(url.hostname.split('.').at(-1) ?? '')) return null;
    return url.origin;
  } catch {
    return null;
  }
}

function agentFacts(agent: Read<AgentDetail>): readonly (readonly [string, ReactNode])[] {
  if (!agent.ok) return [['Agent', `not read: ${describeError(agent.error).title}`]];
  const a = agent.value;
  const origin = publicOrigin(a.uri);
  const badge = a.badge;
  return [
    ['Registry status', a.status],
    [
      'Agent card',
      a.uri === null ? (
        'none'
      ) : (
        <a key="c" className="mono wrap" href={a.uri} target="_blank" rel="noopener noreferrer">
          {a.uri}
          <span className="visually-hidden"> (opens in a new tab)</span>
        </a>
      ),
    ],
    ['Public URL', origin === null ? 'not known' : <span key="u" className="mono">{origin}</span>],
    [
      'Badge',
      badge === null ? (
        'not checked yet'
      ) : badge.valid ? (
        <span key="b" className="status-ok">
          ✓ valid (checked {formatUtc(badge.checkedAt)})
        </span>
      ) : (
        <span key="b" className="status-bad">
          ✗ not valid (checked {formatUtc(badge.checkedAt)}){badge.reasons[0] === undefined ? '' : `: ${badge.reasons[0]}`}
        </span>
      ),
    ],
  ];
}

function SellerCard({ entry }: { entry: SellerEntry }) {
  const { now } = useServices();
  const known = knownAgent(entry.token);
  const id = `seller-${entry.token}-title`;
  const last = entry.registrations.at(-1);
  return (
    <section className="card" aria-labelledby={id} data-testid={`seller-${entry.token}`}>
      <h2 id={id}>
        {agentText(entry.token)}
        {known?.ci === true ? (
          <>
            {' '}
            <Label kind="ci" />
          </>
        ) : null}
      </h2>
      {known?.ci === true ? <p className="muted small">One of the nightly CI run’s sellers: its card is not served, so buyers cannot reach it.</p> : null}
      {entry.seller.ok ? (
        <SellerFacts record={entry.seller.value} agent={entry.agent} nowMs={now()} />
      ) : (
        <ErrorNotice error={entry.seller.error} />
      )}
      {last === undefined ? null : (
        <p className="small">
          Registered {formatUtc(last.at)}, <TxLink hash={last.txHash} />
          {entry.registrations.length > 1 ? `; ${entry.registrations.length} registrations in all, the latest policy applies` : ''}.
        </p>
      )}
    </section>
  );
}

function SellerFacts({ record, agent, nowMs }: { record: SellerRecord; agent: Read<AgentDetail>; nowMs: number }) {
  const v = record.view;
  const p = v.policy;
  const today = BigInt(Math.floor(nowMs / DAY_MS)).toString();
  const openedToday = v.day === today ? v.tabsToday : '0';
  return (
    <Facts
      items={[
        ...agentFacts(agent),
        ['Owner', <Account key="o" address={v.owner} />],
        ['Settlements pay to', <Account key="w" address={v.wallet} />],
        ['Largest tab', formatCcd(BigInt(p.maxTabLimit))],
        ['Lowest buyer tier', `${TIER_TEXT[p.minBuyerTier] ?? `T${p.minBuyerTier}`}${p.minBuyerTier === 0 ? ': any line' : ''}`],
        ['Lowest buyer ladder step', p.minBuyerK === 0 ? '0: any owner' : String(p.minBuyerK)],
        ['Buyers whose badge is not valid', p.admitBadgeInvalid ? 'admitted' : 'refused'],
        ['Billing cycle', `${formatDuration(BigInt(p.minCycleMs))} to ${formatDuration(BigInt(p.maxCycleMs))}`],
        ['New tabs a day', `at most ${p.maxNewTabsPerDay}; ${openedToday} opened today (UTC)`],
        ['Price schedule hash', <span key="h" className="mono wrap">{p.priceScheduleHash}</span>],
      ]}
    />
  );
}

// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { BureauEvent, SellerRecord } from '../src/api/indexer.js';
import { ApiError } from '../src/lib/http.js';
import type { SellerCatalogs } from '../src/lib/sellerCatalogs.js';
import { b64, catalogsAnswer, METER_PRICE_SCHEDULE_HASH, METER_TERMS, METER_TERMS_URL, meterCatalog, NOTARY_TERMS_URL, notaryCatalog } from './catalogWorld.js';
import { addressFrom, agentDetail, type FakeServices, fakeServices, NOW } from './fakes.js';
import { renderAt } from './render.js';

const SELLER_OWNER = addressFrom(9);
const tx = (n: number): string => n.toString(16).padStart(2, '0').repeat(32);
/** NOW's day number, as `sellerOf` counts days (UTC days since the epoch). */
const TODAY = String(Math.floor(NOW / 86_400_000));

function registered(token: string, n: number, at: string): BureauEvent {
  return {
    kind: 'SellerRegistered',
    txHash: tx(n),
    blockHeight: String(100 + n),
    at,
    data: { sellerToken: token, policyHash: 'aa'.repeat(32), owner: SELLER_OWNER, wallet: addressFrom(n) },
  };
}

function sellerRecord(token: string, policy: Partial<SellerRecord['view']['policy']> = {}, view: Partial<SellerRecord['view']> = {}): SellerRecord {
  return {
    view: {
      token,
      owner: SELLER_OWNER,
      wallet: addressFrom(10),
      idp: 0,
      createdAt: '2026-11-01T00:00:00.000Z',
      sessionKey: { namespace: 'ccdtab:session-v1', keyType: 'ed25519', publicKey: '0b'.repeat(32) },
      policy: {
        maxTabLimit: '500000000',
        minBuyerTier: 0,
        minBuyerK: 0,
        minCycleMs: '60000',
        maxCycleMs: '86400000',
        maxNewTabsPerDay: '200',
        priceScheduleHash: '25'.repeat(32),
        admitBadgeInvalid: false,
        ...policy,
      },
      registeredAt: '2026-11-25T05:22:17.000Z',
      day: TODAY,
      tabsToday: '3',
      ...view,
    },
    events: [],
  };
}

/** What this site's server read: Meter's and Notary's terms, none for the CI seller, 2001's agent unread. */
function catalogs(): SellerCatalogs {
  return catalogsAnswer([
    {
      token: '1311',
      catalog: { ok: false, cardUrl: 'https://ci.opentab.invalid/cards/seller-1.json', termsUrl: null, unread: false, error: 'its card is not at an https URL on a public host' },
    },
    meterCatalog(),
    notaryCatalog(),
    { token: '2001', catalog: { ok: false, cardUrl: null, termsUrl: null, unread: true, error: 'its agent could not be read from the indexer: Not found.' } },
  ]);
}

function services(answer: () => Promise<SellerCatalogs> = async () => catalogs()): FakeServices {
  const s = fakeServices({ sellerCatalogs: answer });
  s.indexer.events = [
    registered('1311', 1, '2026-11-19T22:10:39.000Z'),
    registered('1494', 2, '2026-11-25T05:22:17.000Z'),
    registered('1495', 3, '2026-11-25T05:22:31.000Z'),
    { kind: 'TabOpened', txHash: tx(4), blockHeight: '104', at: '2026-11-25T06:00:00.000Z', data: { tabId: '1', sellerToken: '1494' } },
    registered('1494', 5, '2026-12-06T04:34:36.000Z'),
    registered('2001', 6, '2026-12-06T05:00:00.000Z'),
  ];
  s.indexer.sellers.set('1311', sellerRecord('1311', { maxTabLimit: '5000000', admitBadgeInvalid: true }, { day: '20000' }));
  s.indexer.sellers.set('1494', sellerRecord('1494', { priceScheduleHash: METER_PRICE_SCHEDULE_HASH }));
  s.indexer.sellers.set('1495', sellerRecord('1495', { maxTabLimit: '200000000', minBuyerTier: 1, minBuyerK: 2, minCycleMs: '1800000', admitBadgeInvalid: true }));
  s.indexer.sellers.set('2001', sellerRecord('2001'));
  s.indexer.agents.set('1311', agentDetail({ token: '1311', uri: 'https://ci.opentab.invalid/cards/seller-1.json', badge: { valid: false, source: 'local', checkedAt: '2026-12-06T01:59:58Z', reasons: ['card not fetched: DNS_FAILED'] } }));
  s.indexer.agents.set('1494', agentDetail({ token: '1494', uri: 'https://meter.useopentab.com/cards/69a4.json' }));
  s.indexer.agents.set('1495', agentDetail({ token: '1495', uri: 'https://notary.useopentab.com/cards/b33c.json', status: 'Revoked' }));
  // 2001's agent is not in the fake indexer: its agent read fails.
  return s;
}

const card = (token: string): HTMLElement => screen.getByTestId(`seller-${token}`);
const fact = (token: string, label: string): string | null | undefined =>
  [...card(token).querySelectorAll('.fact')].find((f) => f.querySelector('dt')?.textContent === label)?.querySelector('dd')?.textContent;

describe('/sellers', () => {
  it('lists every seller registered with the bureau once, the CI run’s last', async () => {
    renderAt('/sellers', services());
    expect((await screen.findByTestId('sellers-count')).textContent).toBe('4 sellers are registered.');
    expect(screen.getAllByRole('heading', { level: 2 }).map((h) => h.textContent)).toEqual([
      'How a buyer opens a tab',
      'Meter (agent 1494)',
      'Notary (agent 1495)',
      'agent 2001',
      'opentab-ci-seller-1 (agent 1311) CI',
    ]);
    expect(within(card('1311')).getByText(/One of the nightly CI run’s sellers/)).toBeTruthy();
  });

  it('shows each seller’s policy, agent, card, public URL and badge', async () => {
    renderAt('/sellers', services());
    await screen.findByTestId('sellers-count');
    expect(fact('1494', 'Largest tab')).toBe('500 CCD');
    expect(fact('1494', 'Lowest buyer tier')).toBe('T0 (owner account): any line');
    expect(fact('1494', 'Lowest buyer ladder step')).toBe('0: any owner');
    expect(fact('1494', 'Buyers whose badge is not valid')).toBe('refused');
    expect(fact('1494', 'Billing cycle')).toBe('1 minute to 1 day');
    expect(fact('1494', 'New tabs a day')).toBe('at most 200; 3 opened today (UTC)');
    expect(fact('1494', 'Registry status')).toBe('Active');
    expect(fact('1494', 'Public URL')).toBe('https://meter.useopentab.com');
    expect(fact('1494', 'Badge')).toBe('✓ valid (checked 2026-11-19 11:00 UTC)');
    expect(fact('1494', 'Price schedule hash')).toBe(METER_PRICE_SCHEDULE_HASH);
    expect(within(card('1494')).getByRole('link', { name: /meter\.useopentab\.com\/cards\/69a4\.json/ }).getAttribute('href')).toBe(
      'https://meter.useopentab.com/cards/69a4.json',
    );
    // Registered twice: the latest registration's transaction, and the count.
    expect(card('1494').textContent).toContain('Registered 2026-12-06 04:34 UTC');
    expect(card('1494').textContent).toContain('2 registrations in all, the latest policy applies');
    expect(card('1494').querySelector(`a[href="https://ccdexplorer.io/testnet/transaction/${tx(5)}"]`)).not.toBeNull();

    expect(fact('1495', 'Largest tab')).toBe('200 CCD');
    expect(fact('1495', 'Lowest buyer tier')).toBe('T1 (verified identity document)');
    expect(fact('1495', 'Lowest buyer ladder step')).toBe('2');
    expect(fact('1495', 'Buyers whose badge is not valid')).toBe('admitted');
    expect(fact('1495', 'Billing cycle')).toBe('30 minutes to 1 day');
    expect(fact('1495', 'Registry status')).toBe('Revoked');

    // No tab opened today: the view's day is an earlier one.
    expect(fact('1311', 'New tabs a day')).toBe('at most 200; 0 opened today (UTC)');
    expect(fact('1311', 'Badge')).toBe('✗ not valid (checked 2026-12-06 01:59 UTC): card not fetched: DNS_FAILED');
    expect(fact('1311', 'Public URL')).toBe('not known');
    expect(fact('2001', 'Agent')).toBe('not read: Not found.');
  });

  it('links each seller’s catalog: its terms document, the most each route costs, checked against the policy', async () => {
    renderAt('/sellers', services());
    await screen.findByTestId('sellers-count');
    await waitFor(() => expect(fact('1494', 'Catalog')).not.toBe('reading…'));
    const meter = within(card('1494')).getByRole('link', { name: /meter\.useopentab\.com\/\.well-known\/ccd-tab\/terms/ });
    expect(meter.getAttribute('href')).toBe(METER_TERMS_URL);
    expect(meter.getAttribute('target')).toBe('_blank');
    expect([...card('1494').querySelectorAll('.fact li')].map((li) => li.textContent)).toEqual([
      'GET /v1/*: at most 0.005 CCD a call',
      'POST /v1/ask: at most 3 CCD a call',
    ]);
    expect(fact('1494', 'Catalog')).toContain('✓ These prices hash to the price schedule hash registered on chain.');
    // Notary's policy in this world holds another hash: the prices are shown, marked as the seller's word.
    expect(within(card('1495')).getByRole('link', { name: /notary\.useopentab\.com\/\.well-known\/ccd-tab\/terms/ }).getAttribute('href')).toBe(NOTARY_TERMS_URL);
    expect([...card('1495').querySelectorAll('.fact li')].map((li) => li.textContent)).toEqual(['POST /v1/lint/bulk: at most 2 CCD a call']);
    expect(fact('1495', 'Catalog')).toContain('! These prices do not hash to the price schedule hash registered on chain');
    expect(fact('1495', 'Catalog')).toContain('so they are the seller’s word only.');
  });

  it('says no catalog is published rather than linking nowhere', async () => {
    const s = services(async () =>
      catalogsAnswer([
        ...catalogs().sellers.filter((c) => c.token !== '1495'),
        // Notary's card names Meter's terms.
        { token: '1495', catalog: { ok: true, cardUrl: 'https://notary.useopentab.com/cards/x.json', termsUrl: METER_TERMS_URL, body: b64(METER_TERMS) } },
      ]),
    );
    renderAt('/sellers', s);
    await screen.findByTestId('sellers-count');
    await waitFor(() => expect(fact('1311', 'Catalog')).not.toBe('reading…'));
    expect(fact('1311', 'Catalog')).toBe('no catalog published: its card is not at an https URL on a public host');
    expect(fact('1495', 'Catalog')).toBe('no catalog published: its terms document is the terms of agent 1494');
    expect(card('1495').querySelector(`a[href="${METER_TERMS_URL}"]`)).toBeNull();
    // 2001's seller record is read, its agent is not: the server says so.
    expect(fact('2001', 'Catalog')).toBe('not read: its agent could not be read from the indexer: Not found.');
  });

  it('lists the sellers while the catalogs are read, and when they cannot be', async () => {
    renderAt('/sellers', services(() => new Promise<SellerCatalogs>(() => undefined)));
    await screen.findByTestId('sellers-count');
    expect(fact('1494', 'Catalog')).toBe('reading…');
    cleanup();

    renderAt('/sellers', services(async () => Promise.reject(new ApiError(503, 'catalogs_unavailable', 'The server could not read the sellers’ catalogs.'))));
    await screen.findByTestId('sellers-count');
    await waitFor(() => expect(fact('1494', 'Catalog')).toBe('not read: The service refused the request.'));
    expect(fact('1494', 'Largest tab')).toBe('500 CCD');
    cleanup();

    // A seller registered after the server's last read, and an answer that left sellers out.
    renderAt('/sellers', services(async () => catalogsAnswer([meterCatalog()])));
    await screen.findByTestId('sellers-count');
    await waitFor(() => expect(fact('1495', 'Catalog')).toBe('not read yet: this site’s server last read the sellers at 2026-12-06 16:00 UTC'));
    cleanup();
    renderAt('/sellers', services(async () => catalogsAnswer([meterCatalog()], { complete: false })));
    await screen.findByTestId('sellers-count');
    await waitFor(() => expect(fact('1495', 'Catalog')).toBe('not read: this site’s server reads the catalogs of the first 200 sellers'));
    cleanup();
    renderAt('/sellers', services(async () => catalogsAnswer([], { error: 'the indexer could not be read: rate_limited' })));
    await screen.findByTestId('sellers-count');
    await waitFor(() => expect(fact('1494', 'Catalog')).toBe('not read: the indexer could not be read: rate_limited'));
  });

  it('reads every page of registrations', async () => {
    const s = services();
    const many = Array.from({ length: 600 }, (_, i) => registered(String(3000 + i), 7, '2026-12-06T06:00:00.000Z'));
    s.indexer.events = [...s.indexer.events, ...many];
    renderAt('/sellers', s);
    expect((await screen.findByTestId('sellers-count')).textContent).toBe('604 sellers are registered.');
    expect(s.indexer.eventQueries).toEqual([
      { kind: 'SellerRegistered', limit: 500 },
      { kind: 'SellerRegistered', limit: 500, since: 'at500' },
    ]);
  });

  it('says how a buyer opens a tab, and links to the buyers’ guide', async () => {
    renderAt('/sellers', services());
    await screen.findByTestId('sellers-count');
    fireEvent.click(screen.getByRole('link', { name: 'Build with OpenTab: buyers' }));
    await screen.findByRole('heading', { level: 1, name: 'Build with OpenTab' });
    expect(`${window.location.pathname}${window.location.hash}`).toBe('/build#buyers');
  });

  it('is in the navigation', async () => {
    renderAt('/', services());
    fireEvent.click(await screen.findByRole('link', { name: 'Sellers' }));
    await screen.findByRole('heading', { level: 1, name: 'Sellers' });
    expect(screen.getByRole('link', { name: 'Sellers' }).getAttribute('aria-current')).toBe('page');
  });

  it('shows a seller that cannot be read', async () => {
    const s = services();
    s.indexer.sellers.delete('2001');
    renderAt('/sellers', s);
    await screen.findByTestId('sellers-count');
    expect(within(card('2001')).getByText('Not found.')).toBeTruthy();

  });

  it('shows an indexer error with a retry', async () => {
    const s = services();
    s.indexer.failAll = new ApiError(503, 'chain_unavailable', 'down');
    renderAt('/sellers', s);
    const retry = await screen.findByRole('button', { name: 'Try again' });
    s.indexer.failAll = null;
    fireEvent.click(retry);
    expect((await screen.findByTestId('sellers-count')).textContent).toBe('4 sellers are registered.');
  });
});

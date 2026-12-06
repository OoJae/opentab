// @vitest-environment jsdom
import { fireEvent, screen, waitFor } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { Standing } from '../src/api/indexer.js';
import { ApiError } from '../src/lib/http.js';
import { FLAG_TTL_HOURS } from '../src/pages/StandingPage.js';
import { fakeServices, NOW, OWNER } from './fakes.js';
import { renderAt } from './render.js';

const standing = (overrides: Partial<Standing> = {}): Standing => ({
  key: OWNER,
  tier: 0,
  k: 2,
  openLimits: '100000000',
  flagUntil: null,
  counters: { onTimeSettlements: '12', defaults: '0' },
  history: [{ kind: 'TabSettled', txHash: 'ab'.repeat(32), blockHeight: '10', at: '2026-11-19T10:00:00Z', data: { tabId: '3' } }],
  ...overrides,
});

function services() {
  const s = fakeServices();
  s.indexer.standings.set(OWNER, standing());
  s.indexer.explanations.set(OWNER, {
    key: OWNER,
    facts: ['12 cycles settled on time', 'no defaults'],
    explanation: 'This account settles on time.',
    generatedBy: 'template',
  });
  return s;
}

describe('/standing', () => {
  it('looks a key up and navigates to it', async () => {
    renderAt('/standing', services());
    fireEvent.change(await screen.findByLabelText(/Owner account or subject key/), { target: { value: `  ${OWNER} ` } });
    fireEvent.click(screen.getByRole('button', { name: 'Look up' }));
    await screen.findByText('12 cycles settled on time');
    expect(window.location.pathname).toBe(`/standing/${OWNER}`);
  });

  it('refuses something that is not a key', async () => {
    renderAt('/standing', services());
    fireEvent.change(await screen.findByLabelText(/Owner account or subject key/), { target: { value: '../admin' } });
    fireEvent.click(screen.getByRole('button', { name: 'Look up' }));
    await screen.findByText(/Enter a Concordium account address/);
    expect(window.location.pathname).toBe('/standing');
  });

  it('shows standing, facts, explanation and history', async () => {
    renderAt(`/standing/${OWNER}`, services());
    await screen.findByText('This account settles on time.');
    expect(screen.getByText('T0 (owner account)')).toBeTruthy();
    expect(screen.getByText('100 CCD')).toBeTruthy();
    expect(screen.getByText('none')).toBeTruthy();
    expect(screen.getByText('onTimeSettlements')).toBeTruthy();
    expect(screen.getByTestId('generated-by').textContent).toContain('fixed template');
    expect(screen.getByText('TabSettled')).toBeTruthy();
    expect(screen.getByText(/not a credit rating/)).toBeTruthy();
  });

  it('links to the statement of each line its history names', async () => {
    const s = services();
    const event = (kind: Standing['history'][number]['kind'], n: number, data: Record<string, string>) => ({ kind, txHash: String(n).repeat(64), blockHeight: '10', at: '2026-11-19T10:00:00Z', data });
    s.indexer.standings.set(OWNER, standing({ history: [event('LineOpened', 1, { lineId: '3' }), event('TabSettled', 2, { tabId: '9', lineId: '3' }), event('LineOpened', 3, { lineId: '7' }), event('FlagCleared', 4, {})] }));
    renderAt(`/standing/${OWNER}`, s);
    await screen.findByText('This account settles on time.');
    expect(screen.getAllByRole('link', { name: /^line \d+$/ }).map((a) => a.getAttribute('href'))).toEqual(['/statement/3', '/statement/7']);
  });

  it('labels an explanation drafted by a language model', async () => {
    const s = services();
    s.indexer.explanations.set(OWNER, { key: OWNER, facts: [], explanation: 'Draft.', generatedBy: 'llm-draft' });
    renderAt(`/standing/${OWNER}`, s);
    await screen.findByText('Draft.');
    expect(screen.getByTestId('generated-by').textContent).toContain('Drafted by a language model');
  });

  it('describes an active flag and an expired one', async () => {
    const s = services();
    s.indexer.standings.set(OWNER, standing({ flagUntil: new Date(NOW + 3_600_000).toISOString() }));
    renderAt(`/standing/${OWNER}`, s);
    await screen.findByText(/flagged until 2026-11-19 13:00 UTC/);

    s.indexer.standings.set(OWNER, standing({ flagUntil: new Date(NOW - 3_600_000).toISOString() }));
    renderAt(`/standing/${OWNER}`, s);
    await screen.findByText(/no longer affects decisions \(chain history is permanent\)/);
  });

  it('accepts an uppercase subject key and shows a missing one as not found', async () => {
    renderAt(`/standing/${'AB'.repeat(32)}`, services());
    await waitFor(() => expect(screen.getAllByText('Not found.').length).toBe(2));
    expect(screen.getByText('ab'.repeat(32))).toBeTruthy();
  });

  it('refuses an invalid key in the address', async () => {
    renderAt('/standing/not-a-key', services());
    await screen.findByText(/not an account address or a subject key/);
  });

  it('validates and sends a review request', async () => {
    const s = services();
    renderAt(`/standing/${OWNER}`, s);
    await screen.findByText('This account settles on time.');
    fireEvent.click(screen.getByRole('button', { name: 'Request review' }));
    await screen.findByText(/at least 10 characters/);
    expect(s.indexer.reviews).toHaveLength(0);

    fireEvent.change(screen.getByLabelText('What is wrong'), { target: { value: 'The default was cured on 18 Nov.' } });
    fireEvent.change(screen.getByLabelText(/How to reach you/), { target: { value: 'owner@opentab.example' } });
    fireEvent.click(screen.getByRole('button', { name: 'Request review' }));
    await screen.findByText('Review request received.');
    expect(screen.getByText('rev-1')).toBeTruthy();
    expect(s.indexer.reviews[0]).toEqual({ key: OWNER, reason: 'The default was cured on 18 Nov.', contact: 'owner@opentab.example' });
  });

  it('says when a request was not stored because the key has an open one (SEC-11)', async () => {
    const s = services();
    s.indexer.openReview = 'rev-open';
    renderAt(`/standing/${OWNER}`, s);
    await screen.findByText('This account settles on time.');
    fireEvent.change(screen.getByLabelText('What is wrong'), { target: { value: 'The default was cured on 18 Nov.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Request review' }));
    await screen.findByText('This key already has an open review request.');
    expect(screen.getByText('rev-open')).toBeTruthy();
    expect(screen.queryByText('Review request received.')).toBeNull();
  });

  it('says how a review proceeds, what goes on chain, when a flag lapses, and what the contact is for', async () => {
    renderAt(`/standing/${OWNER}`, services());
    await screen.findByText('This account settles on time.');
    const how = screen.getByTestId('review-how').textContent ?? '';
    expect(how).toContain('A person reads every request and decides');
    expect(how).toContain('Most requests end with no change');
    expect(how).toContain('That transaction carries only the SHA-256 of the written decision; the decision itself stays off chain, and a decision of no change leaves nothing on chain.');
    // The bureau's flag lifetime, from docs/deployments/testnet.json (flagTtlMs 86400000).
    expect(FLAG_TTL_HOURS).toBe(24);
    // Each default report extends the flag (flag_until is the max of the reports' expiries), so it lapses after the last one.
    expect(how).toContain('A flag ends by itself 24 hours after the last default report against it, or sooner once the defaulted tabs are settled');
    expect(how).not.toContain('the default report that set it');
    expect(how).toContain('There is no promised response time.');
    // The old claim overstated what goes on chain.
    expect(how).not.toMatch(/evidence recorded on-chain/i);
    const contact = screen.getByLabelText(/How to reach you/);
    expect(contact.getAttribute('autocomplete')).toBe('off');
    expect(document.getElementById(contact.getAttribute('aria-describedby') ?? '')?.textContent).toBe(
      'Used only to answer this request. It is stored with the request in OpenTab’s database; no web or API route returns it, and only the person answering your request reads it there. It is not deleted automatically yet.',
    );
  });

  it('omits an empty contact and reports a refused review', async () => {
    const s = services();
    renderAt(`/standing/${OWNER}`, s);
    await screen.findByText('This account settles on time.');
    fireEvent.change(screen.getByLabelText('What is wrong'), { target: { value: 'This flag is wrong.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Request review' }));
    await screen.findByText('Review request received.');
    expect(s.indexer.reviews[0]).toEqual({ key: OWNER, reason: 'This flag is wrong.' });

    s.indexer.failAll = new ApiError(429, 'rate_limited', 'slow down');
    renderAt(`/standing/${OWNER}`, s);
    await screen.findAllByText(/Too many requests/);
  });
});

// @vitest-environment jsdom
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fireEvent, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { matchRoute } from '../src/router.js';
import { fakeServices } from './fakes.js';
import { renderAt } from './render.js';

describe('matchRoute', () => {
  it.each([
    ['/', { name: 'home' }],
    ['/line/7', { name: 'line', agent: '7' }],
    ['/line/7/', { name: 'line', agent: '7' }],
    ['/init', { name: 'init' }],
    ['/dashboard', { name: 'dashboard' }],
    ['/agents', { name: 'agents' }],
    ['/agents/1494', { name: 'notFound' }],
    ['/standing', { name: 'standing', key: null }],
    ['/standing/abc', { name: 'standing', key: 'abc' }],
    ['/verify', { name: 'verify' }],
    ['/verify/2026-11-20-golden-path-extended-082242Z', { name: 'verify', run: '2026-11-20-golden-path-extended-082242Z' }],
    ['/verify/..%2Fconfig', { name: 'verify', run: '../config' }],
    ['/verify/a/b', { name: 'notFound' }],
    ['/line', { name: 'notFound' }],
    ['/line/7/extra', { name: 'notFound' }],
    ['/init/x', { name: 'notFound' }],
    ['/admin', { name: 'notFound' }],
    ['/build', { name: 'build' }],
    ['/build/', { name: 'build' }],
    ['/build/x', { name: 'notFound' }],
    ['/guides/agent-wallet', { name: 'agentWalletGuide' }],
    ['/guides', { name: 'notFound' }],
    ['/guides/other', { name: 'notFound' }],
    ['/guides/agent-wallet/x', { name: 'notFound' }],
    ['/standing/%E0%A4%A', { name: 'standing', key: '' }],
  ])('%s', (path, route) => {
    expect(matchRoute(path)).toEqual(route);
  });
});

describe('app shell', () => {
  it('renders the landing page with its trust notes and labels', async () => {
    renderAt('/', fakeServices());
    await screen.findByRole('heading', { level: 1, name: 'A bar tab for AI agents' });
    expect(screen.getByText('STAGED')).toBeTruthy();
    expect(screen.getByText('LOCAL SIMULATION')).toBeTruthy();
    expect(screen.getByText(/Accountable, not endorsed\./)).toBeTruthy();
    expect(screen.getByRole('link', { name: /tab_bureau <13064,0>/ }).getAttribute('href')).toBe('https://ccdexplorer.io/testnet/instance/13064/0');
    expect(document.title).toBe('OpenTab');
  });

  it('says what /verify checks of each record, and where verify demo checks more', async () => {
    renderAt('/', fakeServices());
    const verify = await screen.findByTestId('check-verify');
    // Attestations are checked on the node from the browser; vouchers and receipts only where a record publishes receipt logs,
    // and only up to the page's limit (lib/bundle.ts MAX_BROWSER_SIGNATURES).
    expect(verify.textContent).toBe(
      'Verify this demo: every transaction of a recorded run with its CCDExplorer link, matched against the indexer and, where only a node can tell, a Concordium node; each line’s eligibility attestation, its signature and its attestor, checked against a Concordium node from your browser; and, in the CI runs that publish their receipt logs, their voucher and receipt signatures, up to 2,000 per record, re-verified in your browser (the hosted record publishes none). opentab verify demo also checks the tab agreements, the settlements, the default proofs and any signatures past that limit.',
    );
    // "Of which CI" counts what CI's own accounts own, send or pay, not every transaction of a CI run.
    expect(screen.getByTestId('check-dashboard').textContent).toMatch(/; where a figure counts the nightly CI run’s own accounts, their part is shown\.$/);
  });

  it('navigates without reloading and marks the current page', async () => {
    renderAt('/', fakeServices());
    fireEvent.click(await screen.findByRole('link', { name: 'Verify' }));
    await screen.findByRole('heading', { level: 1, name: 'Verify this demo' });
    expect(window.location.pathname).toBe('/verify');
    expect(screen.getByRole('link', { name: 'Verify' }).getAttribute('aria-current')).toBe('page');
    expect(document.activeElement?.id).toBe('main');
  });

  it('shows a not-found page for unknown paths', async () => {
    renderAt('/nowhere', fakeServices());
    await screen.findByRole('heading', { name: 'Page not found' });
  });

  it('switches the colour theme and remembers it', async () => {
    renderAt('/', fakeServices());
    const toggle = await screen.findByRole('button', { name: /Colour theme: system/ });
    fireEvent.click(toggle);
    expect(document.documentElement.dataset['theme']).toBe('light');
    fireEvent.click(screen.getByRole('button', { name: /Colour theme: light/ }));
    expect(document.documentElement.dataset['theme']).toBe('dark');
    expect(window.localStorage.getItem('opentab-theme')).toBe('dark');
    fireEvent.click(screen.getByRole('button', { name: /Colour theme: dark/ }));
    expect(document.documentElement.dataset['theme']).toBeUndefined();
  });
});

/** Every user-facing string lives in src/; none may make a claim the project avoids. */
describe('copy guard', () => {
  const files = (dir: string): string[] =>
    readdirSync(dir).flatMap((f) => {
      const p = join(dir, f);
      return statSync(p).isDirectory() ? files(p) : /\.(tsx?|html)$/.test(f) ? [p] : [];
    });
  const root = join(import.meta.dirname, '..');
  const text = [...files(join(root, 'src')), join(root, 'index.html')].map((f) => readFileSync(f, 'utf8')).join('\n');

  it.each([
    /EU AI Act compliant/i,
    /credit score/i,
    /creditworth/i,
    /collateral/i,
    /is the deposit/i,
    /escrow/i,
    /sybil[- ]proof/i,
    /unique human/i,
    /one person, one account/i,
    /guaranteed payment/i,
    /risk-free/i,
    /trustless/i,
    /zero fees?/i,
    /\bfor free\b|\bfree of charge\b/i,
    /endorsed by/i,
    /approved by/i,
    /partnered with/i,
    /\bofficial\b/i,
    /\bKYC/i,
    /verified human/i,
    /we are a lender|we extend credit/i,
    /frozen everywhere/i,
    /badge means trustworthy/i,
    /Human Consent Request implemented/i,
    /\b400x\b/i,
    /no personal data on-chain/i,
    /unmask/i,
    /strategy|judge|competitor/i,
    // What /verify and the CI labels used to overstate: every attestation checked alongside the
    // vouchers (a hosted record has none), and a CI run out of every metric (its sponsored
    // transactions are counted).
    /voucher, receipt and attestation signature/i,
    /excluded from metrics/i,
  ])('never says %s', (pattern) => {
    expect(text).not.toMatch(pattern);
  });
});

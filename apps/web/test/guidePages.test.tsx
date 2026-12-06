// @vitest-environment jsdom
/**
 * /build and /guides/agent-wallet render, the navigation reaches them, and every link on them
 * resolves: in-page anchors to an element, app links to a route, repository links to a file that
 * exists, and other links to the few https hosts they are meant for.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fireEvent, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { COMMANDS } from '../src/guides/commands.js';
import { REPO_URL } from '../src/guides/links.js';
import { WALLET_COUNT } from '../src/guides/walletCount.js';
import { formatCount, formatUtc } from '../src/lib/format.js';
import { matchRoute } from '../src/router.js';
import { fakeServices } from './fakes.js';
import { renderAt } from './render.js';

const REPO = join(import.meta.dirname, '..', '..', '..');
const EXTERNAL_HOSTS = ['github.com', 'www.npmjs.com', 'agent-registry-mcp.concordium.com', 'ccdexplorer.io'];

/** Every problem with the links on the rendered page (empty when they all resolve). */
function brokenLinks(): string[] {
  const broken: string[] = [];
  for (const a of document.querySelectorAll('a[href]')) {
    const href = a.getAttribute('href') ?? '';
    if (href.startsWith('#')) {
      if (document.getElementById(decodeURIComponent(href.slice(1))) === null) broken.push(`${href}: no such element`);
    } else if (href.startsWith('/')) {
      if (matchRoute(new URL(href, 'https://app.example').pathname).name === 'notFound') broken.push(`${href}: no such route`);
    } else {
      const url = new URL(href);
      if (url.protocol !== 'https:' || !EXTERNAL_HOSTS.includes(url.host)) broken.push(`${href}: unexpected host`);
      if (href.startsWith(`${REPO_URL}/blob/main/`) && !existsSync(join(REPO, href.slice(`${REPO_URL}/blob/main/`.length)))) {
        broken.push(`${href}: no such file in the repository`);
      }
      if (a.getAttribute('target') === '_blank' && a.getAttribute('rel') !== 'noopener noreferrer') broken.push(`${href}: opens without noopener`);
    }
  }
  return broken;
}

const shown = (text: string): boolean => (document.body.textContent ?? '').includes(text);

describe('/build', () => {
  it('renders every buyer and seller command, labelled when npm does not have it yet', async () => {
    renderAt('/build', fakeServices());
    await screen.findByRole('heading', { level: 1, name: 'Build with OpenTab' });
    expect(document.title).toBe('Build with OpenTab · OpenTab');
    expect(screen.getByRole('link', { name: 'Build' }).getAttribute('aria-current')).toBe('page');
    for (const name of ['initBuyerKeyFiles', 'initBuyerBrowserWallet', 'initResume', 'lineOpen', 'keydServe', 'buyerExample', 'initSeller', 'gateBuild', 'gateUpFull', 'gateUpPassthrough', 'verifyAgent', 'verifyDemo', 'verifyAttacks'] as const) {
      expect(shown(COMMANDS[name].text), name).toBe(true);
    }
    // The buyer example is the SDK file itself.
    expect(shown("const offer = await client.discover(url);")).toBe(true);
    // Every opentab command shown is in 0.1.4 on npm but verify attacks (0.1.5): its label, and the
    // notice's sentence on what the label means.
    expect(screen.queryAllByText('NOT ON NPM YET')).toHaveLength(2);
    expect(screen.getAllByText('FROM A CHECKOUT').length).toBeGreaterThan(0);
    // Starter limits come from the deployment record: 500 CCD for T0 at k = 0, steps of 100 CCD.
    expect(shown('500 CCD for a new owner')).toBe(true);
    expect(shown('at least 100 CCD')).toBe(true);
    expect(screen.getByRole('table', { name: /tab-gate’s variables/ })).toBeTruthy();
    // 0.1.0's gate up quotes PRICES, which docker's --env-file keeps: the page says to delete them.
    expect(shown('If tab-gate.env came from CLI 0.1.0, delete the quotes around PRICES.')).toBe(true);
    expect(shown('PRICES={"GET /v1/*":"1000000"}')).toBe(true);
    // The socket mount needs a host where keyd runs as the container's uid.
    expect(shown('a Linux host where keyd runs as uid 1000')).toBe(true);
    // The Browser Wallet path for unsponsored owner calls has not been tried in a real wallet: the page says so.
    expect(screen.getByText('Untested: the Browser Wallet path for unsponsored calls.')).toBeTruthy();
    expect(screen.getByTestId('browser-wallet-untested').textContent).toMatch(/^We have not yet sent an unsponsored owner call/);
    // The consent link's terms reach the attestor and the chain, not this site's server.
    const terms = screen.getByTestId('consent-terms-path').textContent ?? '';
    expect(terms).toContain('so loading the page does not send them to this site’s server. The page sends them to the Bureau attestor');
    // The openLine parameter (the terms) is POSTed to the facilitator's /sponsor/build too.
    expect(terms).toContain('and to the facilitator, which builds the sponsored openLine transaction');
    expect(terms).not.toContain('never reach a server');
    // The verify page runs part of verify demo's checks, not all of them.
    expect(screen.getByTestId('build-verify-demo').textContent).toBe(
      'OpenTab’s recorded runs, re-checked from public chain data (the verify page runs part of these checks in your browser and says which part):',
    );
  });

  it('links only to things that exist', async () => {
    renderAt('/build', fakeServices());
    await screen.findByRole('heading', { level: 1, name: 'Build with OpenTab' });
    expect(brokenLinks()).toEqual([]);
  });
});

describe('/guides/agent-wallet', () => {
  it('renders the byte layout, the dated count and S1 checked in the browser', async () => {
    renderAt('/guides/agent-wallet', fakeServices());
    await screen.findByRole('heading', { level: 1, name: 'Setting an agentWallet that is not the owner' });
    expect(document.title).toBe('agentWallet guide · OpenTab');
    expect(screen.getByRole('link', { name: 'agentWallet guide' }).getAttribute('aria-current')).toBe('page');
    expect(screen.getByRole('table', { name: 'The setAgentWallet message (162 bytes)' })).toBeTruthy();
    expect(screen.getByText(`${WALLET_COUNT.separate} of ${WALLET_COUNT.active.toLocaleString('en-US')} Active testnet agents have an agentWallet that is not their owner.`)).toBeTruthy();
    expect(shown(`Counted ${formatUtc(WALLET_COUNT.countedAt)}, at block ${formatCount(WALLET_COUNT.blockHeight)}`)).toBe(true);
    // Only the Active agents were classified, and a new count is at another block.
    expect(shown('and the 1,232 Active ones were classified: none of them names an alias of its owner; the 282 Revoked agents were not classified.')).toBe(true);
    expect(shown('counts again at the node’s current last finalized block, not at this one')).toBe(true);
    expect(screen.getByTestId('wallet-count-block').textContent).toMatch(new RegExp(`^${WALLET_COUNT.blockHash.slice(0, 8)}`));
    expect(shown('none names an alias of its owner')).toBe(false);
    // The worked example: decoded from S1's parameter, rebuilt with the codec, verified here.
    expect(screen.getByText(/The signature verifies over these 162 bytes/)).toBeTruthy();
    expect(shown('4349532d383030342f76312f7365744167656e7457616c6c6574')).toBe(true);
    expect(screen.getByRole('link', { name: /682dee3f/ }).getAttribute('href')).toBe(
      'https://ccdexplorer.io/testnet/transaction/682dee3f5923d5f2a8499a9eb54e19e1a37095f115d7aa7fe4c0d4e3efd75729',
    );
    // The by-hand code is the tested file itself.
    expect(shown('export function setAgentWalletMessage(m: WalletMessageInput)')).toBe(true);
    // From the key export to the owner's send, with the key kept off the web.
    for (const fn of ['export function walletSignKey(', 'export async function dryRunSetAgentWallet(', 'export async function sendSetAgentWallet(']) expect(shown(fn), fn).toBe(true);
    expect(shown('Keep the wallet’s sign key on the machine that holds its export.')).toBe(true);
    // The hosted check-badge is asked when it can be reached, not required.
    expect(shown('when it can reach it')).toBe(true);
    for (const name of ['initBuyerKeyFiles', 'initWalletSignature', 'keydWalletProof', 'verifyAgent'] as const) expect(shown(COMMANDS[name].text), name).toBe(true);
  });

  it('links only to things that exist', async () => {
    renderAt('/guides/agent-wallet', fakeServices());
    await screen.findByRole('heading', { level: 1, name: 'Setting an agentWallet that is not the owner' });
    expect(brokenLinks()).toEqual([]);
  });
});

describe('navigation', () => {
  it('reaches both pages from the header and from the start page', async () => {
    renderAt('/', fakeServices());
    await screen.findByRole('heading', { level: 1, name: 'A bar tab for AI agents' });
    expect(brokenLinks()).toEqual([]);
    fireEvent.click(screen.getByRole('link', { name: 'Build' }));
    await screen.findByRole('heading', { level: 1, name: 'Build with OpenTab' });
    expect(window.location.pathname).toBe('/build');
    fireEvent.click(screen.getAllByRole('link', { name: 'agentWallet guide' })[0]!);
    await screen.findByRole('heading', { level: 1, name: 'Setting an agentWallet that is not the owner' });
    expect(window.location.pathname).toBe('/guides/agent-wallet');
  });
});

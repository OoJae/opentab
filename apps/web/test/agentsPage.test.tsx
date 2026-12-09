// @vitest-environment jsdom
/**
 * The /agents page and the agents section of /verify: every listed agent with what the chain and its
 * pinned card say, the six checks with where each was read, and the failure states (a card the
 * server could not fetch, an invalid signature, CIS-8 the server could not read, no server).
 */
import { screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { checkBadgeUrl } from '../src/guides/links.js';
import { RegistryChangedError } from '../src/lib/moduleRefs.js';
import { AGENTS, agentWorld, bytesOf, cardFor, hostOf, keyIdOf, METER, SCOUT, seedOf, signCard, walletOf } from './agentWorld.js';
import { OWNER, runtimeConfig } from './fakes.js';
import { renderAt } from './render.js';

const section = async (token: bigint): Promise<HTMLElement> => screen.findByTestId(`agent-${token}`);

describe('/agents', () => {
  it('shows every listed agent, checked, with its fields from the chain and its pinned card', async () => {
    const w = agentWorld();
    renderAt('/agents', w.services());
    await screen.findByRole('heading', { level: 1, name: 'OpenTab’s agents' });
    await waitFor(() => expect(screen.getByTestId('agents-summary').textContent).toBe('✓ All 7 agents pass the six checks of opentab verify agents.'));
    for (const a of AGENTS) expect(screen.getByTestId(`agent-verdict-${a.tokenId}`).textContent).toBe('✓ passes the six checks');
    expect(document.title).toBe('Agents · OpenTab');

    const meter = within(await section(METER));
    expect(meter.getByRole('heading', { level: 2 }).textContent).toBe('Meter agent 1494');
    expect(meter.getByTestId('agent-a2a-1494').textContent).toBe(`${hostOf(METER)}/a2a/v1`);
    expect(meter.getByTestId('agent-mcp-1494').textContent).toContain(`${hostOf(METER)}/mcp (MCP 2025-11-25)`);
    expect(meter.getByText('http, a2a')).toBeTruthy();
    expect(meter.getByTestId('agent-signature-1494').textContent).toBe('✓ valid');
    const signer = meter.getAllByTestId('agent-signer')[0]!.textContent ?? '';
    expect(signer).toContain('ccdtab:session-v1');
    expect(signer).toContain(Buffer.from(keyIdOf(METER).publicKey).toString('hex'));
    expect(signer).toContain('Active in CIS-8 <12801,0>, bound to the agent’s owner');
    expect(meter.getByText(/Not covered by the signature/).textContent).toContain('services');
    expect(meter.getByText('✓ badge_valid true')).toBeTruthy();
    // Links: CCDExplorer, the hosted check-badge, the card.
    expect(meter.getByRole("link", { name: new RegExp(`^${OWNER}`) }).getAttribute('href')).toBe(`https://ccdexplorer.io/testnet/account/${OWNER}`);
    expect(meter.getByRole("link", { name: new RegExp(`^${walletOf(METER)}`) })).toBeTruthy();
    expect(meter.getByRole('link', { name: /^hosted check-badge/ }).getAttribute('href')).toBe(checkBadgeUrl(METER));
    expect(meter.getByRole('link', { name: /^the registry on CCDExplorer/ }).getAttribute('href')).toBe('https://ccdexplorer.io/testnet/instance/12802/0');
    expect(meter.getByRole('link', { name: /^the card/ }).getAttribute('href')).toBe(w.views.get(METER)!.agentUri);

    // A buyer states no bindings and lists no MCP endpoint.
    const scout = within(await section(SCOUT));
    expect(scout.getByText('none stated (only a seller answers handshakes)')).toBeTruthy();
    expect(scout.queryByTestId('agent-mcp-1492')).toBeNull();

    const sources = screen.getByTestId('agents-sources').textContent ?? '';
    expect(sources).toContain(`Registry records read from the node in this browser (${runtimeConfig.nodeUrl})`);
    expect(sources).toContain('read by this site’s server at');
    // The page says what it takes on the server's word, not only what it checks itself.
    expect(sources).toContain('taking both on the server’s word');
    // Why the server fetches the cards: its own CSP and arbitrary agent_uri origins, not CORS (a
    // card host may well answer `access-control-allow-origin: *`).
    expect(sources).not.toMatch(/CORS/);
    expect(sources).toContain('SSRF-safe fetch');
    expect(sources).toContain('Content Security Policy');
  });

  it('labels the staged agents', async () => {
    renderAt('/agents', agentWorld().services());
    const lapse = within(await section(1497n));
    expect(lapse.getByText('STAGED')).toBeTruthy();
  });

  it('a card the server could not fetch fails, and its fields are not shown', async () => {
    const w = agentWorld();
    w.server.set(METER, { ...w.server.get(METER)!, card: { ok: false, error: 'TIMEOUT: no answer within 15000 ms' }, signers: null });
    renderAt('/agents', w.services());
    await waitFor(() => expect(screen.getByTestId('agents-summary').textContent).toBe('✗ 1 of 7 agents fail a check.'));
    const meter = within(await section(METER));
    expect(meter.getByTestId('agent-verdict-1494').textContent).toBe('✗ fails a check');
    expect(meter.getAllByText('not shown: no card that hashes to the pin was read')).toHaveLength(3);
    expect(within(meter.getByTestId('agent-checks-1494')).getByText(/the server could not fetch it: TIMEOUT/)).toBeTruthy();
  });

  it('an invalid signature fails', async () => {
    const w = agentWorld();
    w.pin(METER, bytesOf({ ...signCard(cardFor(METER), seedOf(METER), keyIdOf(METER)), description: 'changed after signing' }));
    renderAt('/agents', w.services());
    await waitFor(() => expect(screen.getByTestId('agent-signature-1494').textContent).toBe('✗ invalid'));
    expect(screen.getByTestId('agent-verdict-1494').textContent).toBe('✗ fails a check');
  });

  it('CIS-8 the server could not read is not checked, and says so', async () => {
    const w = agentWorld();
    w.server.set(METER, { ...w.server.get(METER)!, signers: { ok: false, error: 'CIS-8 could not be read: DEADLINE_EXCEEDED' } });
    renderAt('/agents', w.services());
    await waitFor(() => expect(screen.getByTestId('agent-signature-1494').textContent).toBe('! not checked'));
    expect(screen.getByTestId('agent-verdict-1494').textContent).toBe('! not checked in full');
    expect(screen.getByTestId('agents-summary').textContent).toBe('! 1 of 7 agents could not be checked in full; none fails a check.');
    expect(within(await section(METER)).getAllByText(/CIS-8 registration not read/).length).toBeGreaterThan(0);
  });

  it('counts the agents whose registry record came from the server because this browser’s read of them failed', async () => {
    const w = agentWorld();
    const s = w.services();
    // The node answers, but not for Meter: its record falls back to the server's read.
    s.registry.agents.delete(METER);
    renderAt('/agents', s);
    await waitFor(() =>
      expect(screen.getByTestId('agents-summary').textContent).toBe(
        '! All 7 agents pass the six checks, but this browser could not read the node for 1 of them: its registry record is the server’s read.',
      ),
    );
    expect(screen.getByTestId('agents-summary').className).toBe('status-warn');
    const node = screen.getByTestId('agents-sources-node').textContent ?? '';
    expect(node).toContain(`Registry records read from the node in this browser (${runtimeConfig.nodeUrl})`);
    expect(node).toContain('! For 1 of 7 agents this browser’s node read failed, so the server’s registry read is used for it, and its checks say so.');
    expect(within(await section(METER)).getAllByText(/read by the server \(this browser could not read the node\)/).length).toBeGreaterThan(0);
  });

  it('fails every agent when a registry runs another module than its pin, and says so', async () => {
    const w = agentWorld();
    const s = w.services();
    s.registry.registryAgent = async () => {
      throw new RegistryChangedError([
        { label: 'cis8004', address: '<12802,0>', expectedModule: 'aa'.repeat(32), actualModule: 'bb'.repeat(32), expectedName: 'init_CIS-8004', actualName: 'init_CIS-8004', ok: false },
      ]);
    };
    renderAt('/agents', s);
    await waitFor(() => expect(screen.getByTestId('agents-summary').textContent).toBe('✗ 7 of 7 agents fail a check.'));
    const node = screen.getByTestId('agents-sources-node').textContent ?? '';
    expect(node).toContain('✗ A registry runs another module than its pin, so this browser trusts none of its records: the registry check fails for 7 of 7 agents.');
    expect(node).not.toMatch(/could not be read from the node/);
    expect(node).not.toMatch(/server’s registry read is used/);
  });

  it('says nothing of a fallback when this browser read every agent', async () => {
    renderAt('/agents', agentWorld().services());
    await waitFor(() => expect(screen.getByTestId('agents-summary').textContent).toMatch(/^✓ /));
    expect(screen.getByTestId('agents-sources-node').textContent).not.toMatch(/node read failed/);
  });

  it('without the server, says so and still checks the chain here', async () => {
    const w = agentWorld();
    const s = w.services();
    renderAt('/agents', { ...s, agentReads: async () => Promise.reject(new Error('down')) });
    await waitFor(() => expect(screen.getByTestId('agents-summary').textContent).toBe('! 7 of 7 agents could not be checked in full; none fails a check.'));
    expect(screen.getByTestId('agents-sources').textContent).toContain('This site’s server did not answer');
    expect(within(await section(METER)).getByText(/^Active$/)).toBeTruthy();
  });
});

describe('/verify: OpenTab’s agents', () => {
  it('lists every agent with the six checks and where each was read', async () => {
    const w = agentWorld();
    renderAt('/verify', w.services());
    await waitFor(() => expect(screen.getByTestId('agents-summary').textContent).toBe('✓ All 7 agents pass the six checks of opentab verify agents.'));
    const checks = within(screen.getByTestId('agent-checks-1494'));
    const items = checks.getAllByRole('listitem');
    expect(items).toHaveLength(6);
    expect(items[0]?.textContent).toMatch(/^✓ registered in the CIS-8004 registry <12802,0>: owner .* \(read from the node in this browser\)$/);
    expect(items[3]?.textContent).toMatch(/^✓ card at agent_uri hashes to the on-chain metadata_hash: sha256 [0-9a-f]{8}…[0-9a-f]{4}, \d+ bytes \(card fetched by the server, hashed in this browser/);
    expect(items[5]?.textContent).toContain('Signer: ccdtab:session-v1 ed25519 key');
    expect(screen.getByRole('link', { name: '/agents' }).getAttribute('href')).toBe('/agents');
  });

  it('fails an unsigned card for an agent listed with cardSigned', async () => {
    const w = agentWorld();
    w.pin(SCOUT, bytesOf(cardFor(SCOUT)));
    renderAt('/verify', w.services());
    await waitFor(() => expect(screen.getByTestId('agents-summary').textContent).toBe('✗ 1 of 7 agents fail a check.'));
    expect(within(screen.getByTestId('agent-checks-1492')).getByText(/unsigned, but docs\/deployments\/testnet.json lists this agent with cardSigned/)).toBeTruthy();
  });
});

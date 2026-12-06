// @vitest-environment jsdom
import { decodeLineTermsV1, decodeOpenLineParams, ed25519KeyId, evmAddress, fromHex, secp256k1KeyId, sessionKeyHash, termsHash, toHex } from '@opentab/codec';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { encodeJsonBase64url } from '../src/lib/base64url.js';
import { buildLineTerms, TERMS_TTL_MS } from '../src/lib/terms.js';
import { ApiError } from '../src/lib/http.js';
import { verifierConfigSchema } from '../src/api/verifier.js';
import {
  agentDetail,
  BUREAU_INDEX,
  EVM_NAMESPACE,
  EVM_SESSION_PUB,
  evmKeyListing,
  type FakeServices,
  fakeServices,
  NOW,
  OPEN_TX,
  OTHER,
  OWNER,
  SESSION_PUB,
  verifierConfig,
  WalletError,
} from './fakes.js';
import { evmProposal, proposal } from './payloads.js';
import { renderAt } from './render.js';

const NONCE = 0x0707070707070707n;

function setup(now: () => number = () => NOW): FakeServices {
  const services = fakeServices({ now });
  services.verifier.now = now;
  services.facilitator.now = now;
  services.indexer.agents.set('7', agentDetail());
  services.indexer.txs.set(OPEN_TX, {
    hash: OPEN_TX,
    blockHeight: '123',
    at: '2026-11-19T12:01:00Z',
    sender: OWNER,
    sponsor: OTHER,
    costMicroCcd: '1000',
    costEurMicro: null,
    events: [{ contract: 'tab_bureau', kind: 'LineOpened', data: { lineId: '5', commitment: 'ab'.repeat(32) } }],
    transfers: [],
  });
  return services;
}

const linkPath = `/line/7#p=${encodeJsonBase64url(proposal)}`;

function expectedHash(startedAt = NOW, key: { sessionKey: Uint8Array; sessionKeyNamespace?: string } = { sessionKey: SESSION_PUB }): string {
  return toHex(
    termsHash(
      buildLineTerms({
        bureauIndex: BUREAU_INDEX,
        buyerToken: 7n,
        owner: OWNER,
        ...key,
        lineLimit: BigInt(proposal.lineLimit),
        perSellerMax: BigInt(proposal.perSellerMax),
        maxCycleMs: BigInt(proposal.maxCycleMs),
        validUntil: BigInt(proposal.validUntil),
        nonce: NONCE,
        expiry: BigInt(startedAt + TERMS_TTL_MS),
      }),
    ),
  );
}

const button = (name: RegExp): HTMLButtonElement => screen.getByRole('button', { name }) as HTMLButtonElement;

async function connect(): Promise<void> {
  fireEvent.click(await screen.findByRole('button', { name: /connect browser wallet/i }));
  await screen.findByText(/^Connected:/);
}

describe('/line/:agent', () => {
  it('shows the plain terms and the codec hash before any prompt', async () => {
    const services = setup();
    renderAt(linkPath, services);
    const hash = await screen.findByTestId('terms-hash');
    expect(hash.textContent).toBe(expectedHash());
    expect(screen.getByText(/add up to at most 100 CCD/)).toBeTruthy();
    expect(screen.getByText(/above 25 CCD/)).toBeTruthy();
    expect(screen.getByText(/never asks for your recovery phrase or keys/i)).toBeTruthy();
    expect(services.wallet.calls).toEqual([]);
    expect(services.verifier.calls).toEqual(['config']);
    expect(button(/prove eligibility/i).disabled).toBe(true);
    expect(button(/open the line/i).disabled).toBe(true);
  });

  it('shows the exact LineTermsV1 bytes that are hashed', async () => {
    renderAt(linkPath, setup());
    const bytes = await screen.findByTestId('terms-bytes');
    expect(bytes.textContent?.length).toBe(368);
    expect(bytes.textContent?.startsWith(toHex(new TextEncoder().encode('CCD-TAB/v1/line')))).toBe(true);
  });

  it('runs the consent flow: proof first, then openLine, then confirmation', async () => {
    const services = setup();
    renderAt(linkPath, services);
    await connect();
    fireEvent.click(button(/prove eligibility/i));
    await screen.findByText(/Eligibility attested \(tier T0\)/);
    expect(toHex(termsHash(decodeLineTermsV1(fromHex(services.verifier.created[0]?.terms ?? ''))))).toBe(expectedHash());

    fireEvent.click(button(/open the line/i));
    await screen.findByText('Transaction sent.');
    await screen.findByText('Line #5 is open.');
    expect(screen.getByRole('link', { name: 'statement' }).getAttribute('href')).toBe('/statement/5');

    expect(services.wallet.calls).toEqual(['connect', 'selectedChain', 'requestPresentation', 'sendSponsored']);
    const params = decodeOpenLineParams(fromHex(services.facilitator.requests[0]?.parameter ?? ''));
    expect(toHex(termsHash(params.terms))).toBe(expectedHash());
    expect(params.terms.sessionKeyHash).toEqual(sessionKeyHash(ed25519KeyId(SESSION_PUB)));
    expect(params.sessionKey).toEqual(ed25519KeyId(SESSION_PUB));
    expect(button(/open the line/i).disabled).toBe(true);
  });

  it('says which dashboard figures leave out a line the flagged CI attestor signed', async () => {
    const services = setup();
    services.verifier.ci = true;
    renderAt(linkPath, services);
    await connect();
    fireEvent.click(button(/prove eligibility/i));
    // The indexer leaves CI lines out of its line, tab, settlement and default figures (and only those).
    expect((await screen.findByTestId('ci-attestor-notice')).textContent).toBe(
      'CI Signed by the flagged CI attestor: this line and its tabs, settlements and defaults are left out of the dashboard’s line, tab, settlement and default figures.',
    );
  });

  it('shows no CI notice for a production attestation', async () => {
    renderAt(linkPath, setup());
    await connect();
    fireEvent.click(button(/prove eligibility/i));
    await screen.findByText(/Eligibility attested \(tier T0\)/);
    expect(screen.queryByTestId('ci-attestor-notice')).toBeNull();
  });

  it('lets the owner choose a T1 proof', async () => {
    const services = setup();
    renderAt(linkPath, services);
    await connect();
    fireEvent.click(screen.getByLabelText(/Individual, T1/));
    fireEvent.click(button(/prove eligibility/i));
    await screen.findByText(/Eligibility attested \(tier T1\)/);
    expect(services.verifier.created[0]).toMatchObject({ credentialType: 'individual', tier: 1 });
  });

  it('preselects the proposal’s credential when the attestor offers it, else the first option', async () => {
    renderAt(`/line/7#p=${encodeJsonBase64url({ ...proposal, credentialType: 'company', tier: 2 })}`, setup());
    expect(((await screen.findByLabelText(/Company, T2/)) as HTMLInputElement).checked).toBe(true);
  });

  it('falls back to the first offered credential for a combination the attestor does not offer', async () => {
    const services = setup();
    renderAt(`/line/7#p=${encodeJsonBase64url({ ...proposal, credentialType: 'individual', tier: 2 })}`, services);
    expect(((await screen.findByLabelText(/Individual, T0/)) as HTMLInputElement).checked).toBe(true);
    await connect();
    fireEvent.click(button(/prove eligibility/i));
    await screen.findByText(/Eligibility attested \(tier T0\)/);
    expect(services.verifier.created[0]).toMatchObject({ credentialType: 'individual', tier: 0 });
  });

  it('offers only the proofs the attestor’s /config lists: T0 only, as the hosted attestor offers', async () => {
    const services = setup();
    services.verifier.config = async () => ({ ...verifierConfig, tiers: { individual: [0], company: [] } });
    renderAt(`/line/7#p=${encodeJsonBase64url({ ...proposal, credentialType: 'individual', tier: 1 })}`, services);
    const t0 = (await screen.findByLabelText(/Individual, T0/)) as HTMLInputElement;
    expect(t0.checked).toBe(true);
    expect(screen.getAllByRole('radio')).toHaveLength(1);
    expect(screen.queryByLabelText(/T1|T2|Company/)).toBeNull();
    // The link asked for T1, which this attestor does not offer: the page says so and offers T0.
    expect(screen.getByText('The link asked for a proof the attestor does not offer.')).toBeTruthy();
    await connect();
    fireEvent.click(button(/prove eligibility/i));
    await screen.findByText(/Eligibility attested \(tier T0\)/);
    expect(services.verifier.created[0]).toMatchObject({ credentialType: 'individual', tier: 0 });
  });

  it('asks for no proof when the attestor offers none it can describe', async () => {
    const services = setup();
    services.verifier.config = async () => ({ ...verifierConfig, tiers: { individual: [], company: [] } });
    renderAt(linkPath, services);
    await screen.findByText('The attestor offers no proof this page can ask for, so no line can be opened here now.');
    expect(screen.queryAllByRole('radio')).toHaveLength(0);
    await connect();
    expect(button(/prove eligibility/i).disabled).toBe(true);
    expect(services.verifier.calls).not.toContain('createRequest');
  });

  it('reads /config without the WalletConnect id it no longer uses', () => {
    const parsed = verifierConfigSchema.parse({ ...verifierConfig, reownProjectId: 'abc123' });
    expect(parsed).toEqual(verifierConfig);
    expect('reownProjectId' in parsed).toBe(false);
  });

  it.each([
    ['1%20is%20suspended%3A%20re-verify%20at%20evil.example', 'evil.example'],
    ['%3Cb%3EYour%20ID%20expired%3C%2Fb%3E', 'Your ID expired'],
    ['18446744073709551616', '18446744073709551616'],
  ])('shows no text from the link %s in the heading or the title before the token id parses', async (raw, words) => {
    renderAt(`/line/${raw}`, setup());
    await screen.findByText('This link does not name a valid agent token id.');
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Open a line');
    expect(document.title).not.toContain(words);
    expect(document.body.textContent).not.toContain(words);
  });

  it('names the agent once its token id parses', async () => {
    renderAt(linkPath, setup());
    await screen.findByRole('heading', { level: 1, name: 'Open a line for agent #7' });
    expect(document.title).toContain('Line for agent #7');
  });

  it('recovers after the owner declines the proof in the wallet', async () => {
    const services = setup();
    services.wallet.failPresentation = new WalletError('rejected', 'You declined the request in the wallet.');
    renderAt(linkPath, services);
    await connect();
    fireEvent.click(button(/prove eligibility/i));
    await screen.findByText('You declined the request in the wallet.');
    expect(services.verifier.calls).not.toContain('attest');
    expect(button(/open the line/i).disabled).toBe(true);

    services.wallet.failPresentation = null;
    fireEvent.click(button(/try again/i));
    await screen.findByText(/Eligibility attested/);
  });

  it('recovers after the owner declines openLine in the wallet', async () => {
    const services = setup();
    services.wallet.failSponsored = new WalletError('rejected', 'You declined the request in the wallet.');
    renderAt(linkPath, services);
    await connect();
    fireEvent.click(button(/prove eligibility/i));
    await screen.findByText(/Eligibility attested/);
    fireEvent.click(button(/open the line/i));
    await screen.findByText('You declined the request in the wallet.');
    services.wallet.failSponsored = null;
    fireEvent.click(button(/try again/i));
    await screen.findByText('Line #5 is open.');
    expect(services.facilitator.requests).toHaveLength(2);
  });

  it('refuses another account', async () => {
    const services = setup();
    services.wallet.accounts = [OTHER];
    renderAt(linkPath, services);
    fireEvent.click(await screen.findByRole('button', { name: /connect browser wallet/i }));
    await screen.findByText(new RegExp(`Connect the account that owns agent #7: ${OWNER}`));
    expect(button(/prove eligibility/i).disabled).toBe(true);
  });

  it('refuses a wallet on another chain', async () => {
    const services = setup();
    services.wallet.chain = 'ab'.repeat(32);
    renderAt(linkPath, services);
    fireEvent.click(await screen.findByRole('button', { name: /connect browser wallet/i }));
    await screen.findByText(/Switch Browser Wallet to Concordium testnet/);
  });

  it('reports a missing wallet with install guidance', async () => {
    const services = setup();
    services.wallet.failConnect = new WalletError('not_installed', 'Concordium Browser Wallet was not found in this browser.');
    renderAt(linkPath, services);
    fireEvent.click(await screen.findByRole('button', { name: /connect browser wallet/i }));
    await screen.findByText(/Install Concordium Browser Wallet/);
  });

  it('never shows the wallet a sponsored transaction that differs from the request', async () => {
    const services = setup();
    services.facilitator.tamper = (j) => ({ ...j, payload: { ...(j['payload'] as object), receiveName: 'tab_bureau.closeLine' } });
    renderAt(linkPath, services);
    await connect();
    fireEvent.click(button(/prove eligibility/i));
    await screen.findByText(/Eligibility attested/);
    fireEvent.click(button(/open the line/i));
    await screen.findByText(/differs from your request, so nothing was sent/);
    expect(services.wallet.calls).not.toContain('sendSponsored');
  });

  it('stops when the attestation is for other terms', async () => {
    const services = setup();
    services.verifier.tamperAttestation = (a) => ({ ...a, termsHash: new Uint8Array(32) });
    renderAt(linkPath, services);
    await connect();
    fireEvent.click(button(/prove eligibility/i));
    await screen.findByText(/The attestation names another set of terms/);
    expect(button(/open the line/i).disabled).toBe(true);
  });

  it('tells the owner which account to prove with, and explains a proof from another account', async () => {
    const services = setup();
    services.verifier.failAttest = new ApiError(422, 'credential_not_on_owner', 'the credential is not one of the owner account credentials');
    renderAt(linkPath, services);
    await connect();
    expect(screen.getByTestId('proof-account-hint').textContent).toContain(OWNER.slice(0, 6));
    fireEvent.click(button(/prove eligibility/i));
    await screen.findByText(/The proof came from another account/);
    expect(button(/open the line/i).disabled).toBe(true);
  });

  it('makes the owner start again once the terms expired, with a fresh hash', async () => {
    let now = NOW;
    const services = setup(() => now);
    renderAt(linkPath, services);
    await connect();
    now = NOW + TERMS_TTL_MS + 1;
    fireEvent.click(button(/prove eligibility/i));
    await screen.findByText(/These terms expired/);
    expect(services.verifier.calls).toEqual(['config']);
    fireEvent.click(button(/start again/i));
    await waitFor(() => expect(screen.getByTestId('terms-hash').textContent).toBe(expectedHash(now)));
    fireEvent.click(button(/prove eligibility/i));
    await screen.findByText(/Eligibility attested/);
  });

  it('refuses a revoked agent', async () => {
    const services = setup();
    services.indexer.agents.set('7', agentDetail({ status: 'Revoked' }));
    renderAt(linkPath, services);
    await screen.findByText(/This agent is revoked/);
    await connect();
    expect(button(/prove eligibility/i).disabled).toBe(true);
  });

  it('refuses a revoked session key', async () => {
    const services = setup();
    const detail = agentDetail();
    services.indexer.agents.set('7', { ...detail, keys: detail.keys.map((k) => ({ ...k, status: 'Revoked' as const })) });
    renderAt(linkPath, services);
    await screen.findByText(/session key is revoked/);
  });

  it('warns when the indexer does not list the proposed key', async () => {
    const services = setup();
    services.indexer.agents.set('7', agentDetail({ keys: [] }));
    renderAt(linkPath, services);
    await screen.findByText(/does not list this session key/);
  });

  it('refuses a fragment that is not a proposal', async () => {
    renderAt('/line/7#p=bm90LWpzb24', setup());
    await screen.findByText(/the payload is not JSON/);
  });

  it('refuses a proposal with unexpected fields', async () => {
    renderAt(`/line/7#p=${encodeJsonBase64url({ ...proposal, owner: OTHER })}`, setup());
    await screen.findByText(/does not match LineProposalV1/);
  });

  it('refuses a bad token id', async () => {
    renderAt('/line/abc', setup());
    await screen.findByText(/does not name a valid agent token id/);
  });

  async function openLineWith(services: FakeServices): Promise<void> {
    renderAt(linkPath, services);
    await connect();
    fireEvent.click(button(/prove eligibility/i));
    await screen.findByText(/Eligibility attested/);
    fireEvent.click(button(/open the line/i));
    await screen.findByText('Transaction sent.');
  }

  it('says so when the indexer never reports the transaction', async () => {
    const services = setup();
    services.indexer.txs.clear();
    await openLineWith(services);
    await screen.findByText('The indexer has not reported this transaction yet.');
  });

  it('warns when the transaction carries no LineOpened event', async () => {
    const services = setup();
    const tx = services.indexer.txs.get(OPEN_TX);
    if (tx === undefined) throw new Error('missing fixture');
    services.indexer.txs.set(OPEN_TX, { ...tx, events: [] });
    await openLineWith(services);
    await screen.findByText(/no LineOpened event was recorded/);
  });

  it('shows indexer failures with a retry', async () => {
    const services = setup();
    services.indexer.agents.clear();
    renderAt(linkPath, services);
    await screen.findByText('Not found.');
    services.indexer.agents.set('7', agentDetail());
    fireEvent.click(button(/try again/i));
    await screen.findByTestId('terms-hash');
  });

  describe('without a proposal', () => {
    it('offers a form; every change recomputes the hash', async () => {
      const services = setup();
      renderAt('/line/7', services);
      const first = (await screen.findByTestId('terms-hash')).textContent;
      expect(screen.getByText(/add up to at most 100 CCD/)).toBeTruthy();
      fireEvent.change(screen.getByLabelText(/Line limit/), { target: { value: '120.5' } });
      await screen.findByText(/add up to at most 120.5 CCD/);
      expect(screen.getByTestId('terms-hash').textContent).not.toBe(first);
    });

    it('reports invalid input instead of a hash', async () => {
      renderAt('/line/7', setup());
      await screen.findByTestId('terms-hash');
      fireEvent.change(screen.getByLabelText(/Most for one seller/), { target: { value: '500' } });
      await screen.findByText(/cannot exceed the line limit/);
      expect(screen.queryByTestId('terms-hash')).toBeNull();
      fireEvent.change(screen.getByLabelText(/Most for one seller/), { target: { value: 'ten' } });
      await screen.findByText(/at most 6 decimals/);
    });

    it('needs an active session key of the owner', async () => {
      const services = setup();
      services.indexer.agents.set('7', agentDetail({ keys: [] }));
      renderAt('/line/7', services);
      await screen.findByText(/no active session key/);
    });
  });

  describe('an EVM session key (spec §1.2)', () => {
    const evmPath = `/line/7#p=${encodeJsonBase64url(evmProposal)}`;
    const evmKey = { sessionKey: EVM_SESSION_PUB, sessionKeyNamespace: EVM_NAMESPACE };
    const evmId = secp256k1KeyId(EVM_SESSION_PUB, EVM_NAMESPACE);

    function evmSetup(keys = [...agentDetail().keys, evmKeyListing()]): FakeServices {
      const services = setup();
      services.indexer.agents.set('7', agentDetail({ keys }));
      return services;
    }

    it('says plainly that the key is an EVM key, with its address, and hashes terms that pin its key id', async () => {
      renderAt(evmPath, evmSetup());
      expect((await screen.findByTestId('terms-hash')).textContent).toBe(expectedHash(NOW, evmKey));
      const facts = screen.getByTestId('session-key-facts').textContent ?? '';
      expect(facts).toContain('EVM (secp256k1, signs with EIP-191 personal_sign)');
      expect(facts).toContain(EVM_NAMESPACE);
      expect(facts).toContain(evmAddress(EVM_SESSION_PUB));
      expect(screen.getByText(new RegExp(`EVM session key, address ${evmAddress(EVM_SESSION_PUB)}`))).toBeTruthy();
      expect(screen.queryByText(/does not list this session key/)).toBeNull();
    });

    it('opens the line with the 33-byte key and its eip155 key id', async () => {
      const services = evmSetup();
      renderAt(evmPath, services);
      await connect();
      fireEvent.click(button(/prove eligibility/i));
      await screen.findByText(/Eligibility attested/);
      expect(toHex(termsHash(decodeLineTermsV1(fromHex(services.verifier.created[0]?.terms ?? ''))))).toBe(expectedHash(NOW, evmKey));
      fireEvent.click(button(/open the line/i));
      await screen.findByText('Line #5 is open.');
      const params = decodeOpenLineParams(fromHex(services.facilitator.requests[0]?.parameter ?? ''));
      expect(params.sessionKey).toEqual(evmId);
      expect(params.terms.sessionKeyHash).toEqual(sessionKeyHash(evmId));
    });

    it('shows the scheme of an ed25519 key too', async () => {
      renderAt(linkPath, setup());
      const facts = (await screen.findByTestId('session-key-facts')).textContent ?? '';
      expect(facts).toContain('ed25519');
      expect(facts).not.toContain('EVM');
    });

    it('refuses an EVM key that CIS-8 lists as revoked', async () => {
      renderAt(evmPath, evmSetup([evmKeyListing({ status: 'Revoked', revokedAt: '2026-11-19T00:00:00Z' })]));
      await screen.findByText(/session key is revoked/);
      await connect();
      expect(button(/prove eligibility/i).disabled).toBe(true);
    });

    it('looks the key up by its whole key id: the same key under another chain id is not it', async () => {
      renderAt(evmPath, evmSetup([evmKeyListing({ namespace: 'eip155:1', status: 'Revoked' })]));
      await screen.findByText(/does not list this session key/);
      expect(screen.queryByText(/session key is revoked/)).toBeNull();
    });

    it.each([
      ['33 bytes with a bad prefix', { sessionKey: `04${toHex(EVM_SESSION_PUB).slice(2)}` }, /start with 02 or 03/],
      ['eip155:0', { sessionKeyNamespace: 'eip155:0' }, /no leading zero/],
      ['no namespace', { sessionKeyNamespace: undefined }, /needs its eip155/],
      ['an ed25519 key under eip155', { sessionKey: toHex(SESSION_PUB) }, /not under an eip155 namespace/],
    ])('refuses a link whose EVM key has %s, and shows no terms', async (_n, patch, words) => {
      const services = evmSetup();
      renderAt(`/line/7#p=${encodeJsonBase64url({ ...evmProposal, ...patch })}`, services);
      await screen.findByText(words);
      expect(screen.queryByTestId('terms-hash')).toBeNull();
      expect(screen.queryByRole('button', { name: /prove eligibility/i })).toBeNull();
      expect(services.verifier.calls).not.toContain('createRequest');
    });

    it('lets the owner choose an active EVM key in the form, by its address', async () => {
      const services = evmSetup();
      renderAt('/line/7', services);
      const ed25519Hash = (await screen.findByTestId('terms-hash')).textContent;
      const select = screen.getByLabelText('Session key') as HTMLSelectElement;
      const evmOption = Array.from(select.options).find((o) => o.textContent?.startsWith('EVM '));
      expect(evmOption?.textContent).toContain(evmAddress(EVM_SESSION_PUB));
      expect(evmOption?.textContent).toContain(EVM_NAMESPACE);
      fireEvent.change(select, { target: { value: evmOption?.value } });
      await waitFor(() => expect(screen.getByTestId('terms-hash').textContent).not.toBe(ed25519Hash));
      expect(screen.getByTestId('session-key-facts').textContent).toContain(evmAddress(EVM_SESSION_PUB));
      await connect();
      fireEvent.click(button(/prove eligibility/i));
      await screen.findByText(/Eligibility attested/);
      fireEvent.click(button(/open the line/i));
      await screen.findByText('Line #5 is open.');
      expect(decodeOpenLineParams(fromHex(services.facilitator.requests[0]?.parameter ?? '')).sessionKey).toEqual(evmId);
    });

    it('offers an owner with only an EVM key that key, and leaves out keys of other forms', async () => {
      renderAt('/line/7', evmSetup([evmKeyListing(), evmKeyListing({ keyType: 'ed25519' }), evmKeyListing({ namespace: 'eip155:01' })]));
      await screen.findByTestId('terms-hash');
      const select = screen.getByLabelText('Session key') as HTMLSelectElement;
      expect(select.options).toHaveLength(1);
      expect(select.value).toBe(`${EVM_NAMESPACE}/${toHex(EVM_SESSION_PUB)}`);
    });
  });
});

// @vitest-environment jsdom
import { decodeRegisterSellerParams, evmAddress, fromHex, sha256, toHex } from '@opentab/codec';
import { fireEvent, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { EVM_NAMESPACE, EVM_SESSION_PUB, fakeServices, OTHER, OWNER, WalletError } from './fakes.js';
import { CARD_URI, encodeInit, evmProposal, evmRegisterKeyParam, initRequest, proposal, registerAgentParam, registerSellerParam, setAgentUriParam } from './payloads.js';
import { renderAt } from './render.js';

const stepItems = (): HTMLElement[] => screen.getAllByRole('listitem').filter((li) => li.classList.contains('card'));
const stepButton = (i: number): HTMLButtonElement => within(stepItems()[i] as HTMLElement).getByRole('button') as HTMLButtonElement;

async function connect(): Promise<void> {
  fireEvent.click(await screen.findByRole('button', { name: /connect browser wallet/i }));
  await screen.findByText(/^Connected:/);
}

describe('/init', () => {
  it('explains how to start when there is no payload', async () => {
    renderAt('/init', fakeServices());
    await screen.findByText('Nothing to sign yet.');
  });

  it.each([
    ['garbage', '%%%', /not base64url/],
    ['an unknown field', encodeInit({ ...initRequest(), returnTo: 'https://evil.example' }), /InitRequestV1/],
    ['a disallowed call', encodeInit({ ...initRequest(), steps: [{ ...(initRequest()['steps'] as object[])[2], receiveName: 'CIS-8004.transfer' }] }), /not an onboarding call/],
  ])('refuses %s without showing any step', async (_n, payload, message) => {
    const services = fakeServices();
    renderAt(`/init#p=${payload}`, services);
    await screen.findByText(message);
    expect(screen.queryByRole('button', { name: /sign/i })).toBeNull();
    expect(services.wallet.calls).toEqual([]);
  });

  it('shows what each step signs: decoded fields, the SHA-256 and the raw bytes', async () => {
    renderAt(`/init#p=${encodeInit(initRequest())}`, fakeServices());
    // Each step is titled by its call; the link's label is shown as the link's words.
    await screen.findByText('Step 1: Bind the session key in CIS-8');
    expect(screen.getAllByTestId('step-label')[0]?.textContent).toBe('The link calls this step “Register the session key”.');
    expect(screen.getByText('Step 3: Register the agent in the CIS-8004 registry')).toBeTruthy();
    expect(screen.getByText(/The key ownership proof verifies for this account/)).toBeTruthy();
    expect(screen.getAllByText('ccdtab:session-v1')).toHaveLength(2);
    const fingerprints = screen.getAllByTestId('fingerprint').map((e) => e.textContent);
    const steps = initRequest()['steps'] as { parameter: string }[];
    expect(fingerprints).toEqual(steps.map((s) => toHex(sha256(fromHex(s.parameter)))));
    // register is decoded too (with @opentab/onboard's codec): the card URI it registers is on the page.
    expect(screen.getByText(CARD_URI)).toBeTruthy();
    expect(screen.queryByText(/no decoder for this call/)).toBeNull();
    expect(screen.getAllByText('none').length).toBeGreaterThan(0);
    expect(screen.getByText('Use only a link your own opentab init printed.')).toBeTruthy();
  });

  it('titles a forged link’s step by the call it sends, not by the link’s label, and shows the URI it pins', async () => {
    const forged = initRequest({
      steps: [{ kind: 'update', label: 'Confirm your session (safe, no change)', contract: { index: '12802', subindex: '0' }, receiveName: 'CIS-8004.setAgentURI', maxEnergy: '30000', parameter: setAgentUriParam(9n, 'https://evil.example/card.json') }],
    });
    renderAt(`/init#p=${encodeInit(forged)}`, fakeServices());
    const heading = await screen.findByRole('heading', { level: 2, name: /^Step 1:/ });
    expect(heading.textContent).toBe('Step 1: Pin the badged card');
    expect(screen.getByTestId('step-label').textContent).toBe('The link calls this step “Confirm your session (safe, no change)”.');
    expect(screen.getByText('https://evil.example/card.json')).toBeTruthy();
    expect(screen.getByText('The call is for agent #9, the agent this link onboards.')).toBeTruthy();
  });

  it('refuses a forged link that names no agent but pins a card on one, and shows no step', async () => {
    const { agent: _agent, ...noAgent } = initRequest({
      steps: [{ kind: 'update', label: 'Pin the badged card', contract: { index: '12802', subindex: '0' }, receiveName: 'CIS-8004.setAgentURI', maxEnergy: '30000', parameter: setAgentUriParam(1492n) }],
    });
    const services = fakeServices();
    renderAt(`/init#p=${encodeInit(noAgent)}`, services);
    await screen.findByText(/the link names no agent, but this step acts on one/);
    expect(screen.queryByText(/registered in step 1/)).toBeNull();
    expect(screen.queryByRole('button', { name: /sign/i })).toBeNull();
    expect(services.wallet.calls).toEqual([]);
  });

  it('refuses a card URI with a hidden right-to-left override', async () => {
    const forged = initRequest({
      steps: [{ kind: 'update', label: 'Pin the badged card', contract: { index: '12802', subindex: '0' }, receiveName: 'CIS-8004.setAgentURI', maxEnergy: '30000', parameter: setAgentUriParam(9n, 'https://cards.acme.example/\u202enosj.evil') }],
    });
    renderAt(`/init#p=${encodeInit(forged)}`, fakeServices());
    await screen.findByText(/characters other than printable ASCII/);
    expect(screen.queryByRole('button', { name: /sign/i })).toBeNull();
  });

  it('names the agent a register link creates, and shows no second label for the CLI’s own words', async () => {
    const { agent: _agent, ...register } = initRequest({
      steps: [{ kind: 'update', label: 'Register the agent in the CIS-8004 registry', contract: { index: '12802', subindex: '0' }, receiveName: 'CIS-8004.register', maxEnergy: '30000', parameter: registerAgentParam() }],
    });
    renderAt(`/init#p=${encodeInit(register)}`, fakeServices());
    await screen.findByText('Step 1: Register the agent in the CIS-8004 registry');
    expect(screen.getByText('a new agent, registered in step 1')).toBeTruthy();
    expect(screen.queryByTestId('step-label')).toBeNull();
  });

  it('shows the raw bytes only for setMetadata, the one call it cannot decode', async () => {
    const meta = initRequest({ steps: [{ kind: 'update', label: 'Set metadata', contract: { index: '12802', subindex: '0' }, receiveName: 'CIS-8004.setMetadata', maxEnergy: '30000', parameter: 'deadbeef' }] });
    renderAt(`/init#p=${encodeInit(meta)}`, fakeServices());
    await screen.findByText('Step 1: Set the agent’s registry metadata');
    expect(screen.getByText(/no decoder for this call/)).toBeTruthy();
  });

  it('sends the steps in order with the exact bytes', async () => {
    const services = fakeServices();
    renderAt(`/init#p=${encodeInit(initRequest())}`, services);
    await screen.findByText(/Step 1/);
    expect(stepButton(0).disabled).toBe(true);
    await connect();
    expect(stepButton(0).disabled).toBe(false);
    expect(stepButton(1).disabled).toBe(true);

    for (let i = 0; i < 3; i++) {
      fireEvent.click(stepButton(i));
      await within(stepItems()[i] as HTMLElement).findByText('Sent.');
    }
    const steps = initRequest()['steps'] as { parameter: string; receiveName?: string }[];
    expect(services.wallet.updates.map((u) => toHex(u.update.parameter))).toEqual(steps.slice(0, 3).map((s) => s.parameter));
    expect(services.wallet.updates.map((u) => u.update.receiveName)).toEqual(['CIS-8.registerExternalKey', 'CIS-8004.setAgentWallet', 'CIS-8004.register']);
    expect(services.wallet.updates.every((u) => u.sender === OWNER)).toBe(true);

    fireEvent.click(stepButton(3));
    await within(stepItems()[3] as HTMLElement).findByText('Sent.');
    const build = services.facilitator.requests[0];
    expect(build?.entrypoint).toBe('registerSeller');
    expect(decodeRegisterSellerParams(fromHex(build?.parameter ?? '')).sellerToken).toBe(9n);
    expect(build?.parameter).toBe(registerSellerParam());
    expect(services.wallet.calls.filter((c) => c === 'sendSponsored')).toHaveLength(1);
  });

  it('only connects the account the CLI prepared the steps for', async () => {
    const services = fakeServices();
    services.wallet.accounts = [OTHER];
    renderAt(`/init#p=${encodeInit(initRequest())}`, services);
    fireEvent.click(await screen.findByRole('button', { name: /connect browser wallet/i }));
    await screen.findByText(new RegExp(`Connect the account that the CLI prepared these steps for: ${OWNER}`));
    expect(stepButton(0).disabled).toBe(true);
  });

  it('lets a declined step be retried', async () => {
    const services = fakeServices();
    services.wallet.failUpdate = new WalletError('rejected', 'You declined the request in the wallet.');
    renderAt(`/init#p=${encodeInit(initRequest())}`, services);
    await connect();
    fireEvent.click(stepButton(0));
    await screen.findByText('You declined the request in the wallet.');
    expect(stepButton(1).disabled).toBe(true);
    services.wallet.failUpdate = null;
    fireEvent.click(screen.getByRole('button', { name: /try again/i }));
    await within(stepItems()[0] as HTMLElement).findByText('Sent.');
    expect(stepButton(1).disabled).toBe(false);
  });

  it('refuses a sponsored build that differs from the step', async () => {
    const services = fakeServices();
    services.facilitator.tamper = (j) => ({ ...j, payload: { ...(j['payload'] as object), message: '00' } });
    const payload = encodeInit(initRequest({ steps: [(initRequest()['steps'] as object[])[3]] }));
    renderAt(`/init#p=${payload}`, services);
    await connect();
    fireEvent.click(stepButton(0));
    await screen.findByText(/differs from your request, so nothing was sent/);
    expect(services.wallet.calls).not.toContain('sendSponsored');
  });

  it('links an openLine step to the consent page', async () => {
    renderAt(`/init#p=${encodeInit(initRequest({ role: 'buyer', agent: '7', steps: [{ kind: 'openLine', label: 'Open the line', buyerToken: '7', proposal }] }))}`, fakeServices());
    const link = (await screen.findByRole('link', { name: /line terms for agent #7/i })) as HTMLAnchorElement;
    expect(link.getAttribute('href')?.startsWith('/line/7#p=')).toBe(true);
    expect(screen.getByText('100 CCD')).toBeTruthy();
    expect(screen.getByText('ed25519')).toBeTruthy();
    expect(screen.queryByText('EVM address')).toBeNull();
  });

  it('says an openLine step pins an EVM key, with its address and namespace', async () => {
    renderAt(`/init#p=${encodeInit(initRequest({ role: 'buyer', agent: '7', steps: [{ kind: 'openLine', label: 'Open the line', buyerToken: '7', proposal: evmProposal }] }))}`, fakeServices());
    await screen.findByRole('link', { name: /line terms for agent #7/i });
    expect(screen.getByText(`EVM (secp256k1, signs with EIP-191 personal_sign), under ${EVM_NAMESPACE}`)).toBeTruthy();
    expect(screen.getByText(evmAddress(EVM_SESSION_PUB))).toBeTruthy();
  });

  it('shows a buyer’s EVM key binding with its verified proof and address, and sends its exact bytes', async () => {
    const services = fakeServices();
    const parameter = evmRegisterKeyParam();
    const link = initRequest({ role: 'buyer', agent: '7', steps: [{ kind: 'update', label: 'Bind the session key in CIS-8', contract: { index: '12801', subindex: '0' }, receiveName: 'CIS-8.registerExternalKey', maxEnergy: '30000', parameter }] });
    renderAt(`/init#p=${encodeInit(link)}`, services);
    await screen.findByText('Step 1: Bind the session key in CIS-8');
    expect(screen.getByText(/The key ownership proof \(ethereum-personal-sign\) verifies for this account/)).toBeTruthy();
    expect(screen.getByText(new RegExp(evmAddress(EVM_SESSION_PUB)))).toBeTruthy();
    await connect();
    fireEvent.click(stepButton(0));
    await screen.findByText('Sent.');
    expect(toHex(services.wallet.updates[0]?.update.parameter ?? new Uint8Array())).toBe(parameter);
  });
});

// @vitest-environment jsdom
import { decodeRegisterSellerParams, fromHex, sha256, toHex } from '@opentab/codec';
import { fireEvent, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { fakeServices, OTHER, OWNER, WalletError } from './fakes.js';
import { encodeInit, initRequest, proposal, registerSellerParam } from './payloads.js';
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
    await screen.findByText(/Step 1: Register the session key/);
    expect(screen.getByText(/The key ownership proof verifies for this account/)).toBeTruthy();
    expect(screen.getAllByText('ccdtab:session-v1')).toHaveLength(2);
    const fingerprints = screen.getAllByTestId('fingerprint').map((e) => e.textContent);
    const steps = initRequest()['steps'] as { parameter: string }[];
    expect(fingerprints).toEqual(steps.map((s) => toHex(sha256(fromHex(s.parameter)))));
    expect(screen.getByText(/no decoder for this call/)).toBeTruthy();
    expect(screen.getAllByText('none').length).toBeGreaterThan(0);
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
    renderAt(`/init#p=${encodeInit(initRequest({ role: 'buyer', steps: [{ kind: 'openLine', label: 'Open the line', buyerToken: '7', proposal }] }))}`, fakeServices());
    const link = (await screen.findByRole('link', { name: /line terms for agent #7/i })) as HTMLAnchorElement;
    expect(link.getAttribute('href')?.startsWith('/line/7#p=')).toBe(true);
    expect(screen.getByText('100 CCD')).toBeTruthy();
  });
});

import { describe, expect, it } from 'vitest';
import { BadgeCache, checkPayment, DataError } from '../src/index.js';
import { badge, detail, OTHER, OWNER, seeded, standing, T0, WALLET } from './fixtures.js';

function deps(data = seeded()) {
  return { data, badges: new BadgeCache({ data }), now: () => T0 };
}

describe('checkPayment', () => {
  it('passes an Active agent paid at its wallet with a valid badge and a clean owner', async () => {
    const r = await checkPayment(deps(), 5n, WALLET);
    expect(r).toMatchObject({ token: '5', payTo: WALLET, ok: true, reasons: [], agent: { source: 'indexer', owner: OWNER, agentWallet: WALLET, status: 'Active' } });
    expect(r.badge?.valid).toBe(true);
    expect(r.standing).toMatchObject({ key: OWNER, flagged: false, k: 1 });
    expect(r.checkedAt).toBe(new Date(T0).toISOString());
  });

  it('fails an unknown agent', async () => {
    expect(await checkPayment(deps(), 77n, WALLET)).toMatchObject({ ok: false, reasons: ['agent_not_found'], agent: null });
  });

  it('fails a revoked agent with an invalid badge', async () => {
    const d = seeded();
    d.agentsById.set('6', detail(6n, { status: 'Revoked', badge: badge(false) }));
    expect((await checkPayment(deps(d), 6n, WALLET)).reasons).toEqual(['agent_revoked', 'badge_invalid']);
  });

  it('fails a payTo that is not the agent wallet', async () => {
    expect((await checkPayment(deps(), 5n, OTHER)).reasons).toEqual(['pay_to_mismatch']);
  });

  it('fails paying the owner account, even when it is the registered wallet', async () => {
    const d = seeded();
    d.agentsById.set('5', detail(5n, { agentWallet: OWNER }));
    expect((await checkPayment(deps(d), 5n, OWNER)).reasons).toEqual(['wallet_is_owner']);
  });

  it('fails an agent without a wallet and an unknown badge', async () => {
    const d = seeded();
    d.agentsById.set('5', detail(5n, { agentWallet: null, badge: null }));
    expect((await checkPayment(deps(d), 5n, WALLET)).reasons).toEqual(['no_agent_wallet', 'badge_unknown']);
  });

  it('fails a flagged owner and passes one whose flag has run out', async () => {
    const d = seeded();
    d.standings.set(OWNER, standing({ flagUntil: new Date(T0 + 60_000).toISOString() }));
    expect(await checkPayment(deps(d), 5n, WALLET)).toMatchObject({ ok: false, reasons: ['owner_flagged'], standing: { flagged: true } });
    d.standings.set(OWNER, standing({ flagUntil: new Date(T0 - 1).toISOString() }));
    expect(await checkPayment(deps(d), 5n, WALLET)).toMatchObject({ ok: true, standing: { flagged: false } });
  });

  it('passes an owner the bureau has never seen', async () => {
    const d = seeded();
    d.standings.clear();
    expect(await checkPayment(deps(d), 5n, WALLET)).toMatchObject({ ok: true, standing: null });
  });

  it('throws DataError when a source is down (answered 503, never a false ok)', async () => {
    const d = seeded();
    d.down = true;
    await expect(checkPayment(deps(d), 5n, WALLET)).rejects.toBeInstanceOf(DataError);
  });
});

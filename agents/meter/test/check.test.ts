import { describe, expect, it } from 'vitest';
import { BadgeCache, type BadgeCheck, checkPayment, DataError } from '../src/index.js';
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

  describe('after an agentWallet change inside the badge TTL', () => {
    // The chain: the agent's current agentWallet. The card still names WALLET, so a recomputed badge
    // is valid only while the registry's wallet is WALLET (the registry's wallet_matches check).
    function world() {
      const d = seeded();
      const clock = { ms: T0 };
      const chain = { wallet: WALLET as string | null, reads: 0, recomputes: 0 };
      const badges = new BadgeCache({
        data: d,
        ttlMs: 300_000,
        now: () => clock.ms,
        local: async () => {
          chain.recomputes++;
          return { badge: badge(chain.wallet === WALLET), agentWallet: chain.wallet };
        },
      });
      const walletOnChain = async () => {
        chain.reads++;
        return chain.wallet;
      };
      const check = (payTo: string) => checkPayment({ data: d, badges, walletOnChain, now: () => clock.ms }, 5n, payTo);
      const setWallet = (w: string, indexerFollows: boolean) => {
        chain.wallet = w;
        if (indexerFollows) d.agentsById.set('5', detail(5n, { agentWallet: w }));
      };
      return { d, chain, clock, check, setWallet };
    }

    it('does not answer ok with the badge computed for the previous wallet', async () => {
      const w = world();
      expect((await w.check(WALLET)).ok).toBe(true);
      w.setWallet(OTHER, true);
      w.clock.ms += 60_000;
      const r = await w.check(OTHER);
      expect(r).toMatchObject({ ok: false, reasons: ['badge_invalid'] });
      expect(r.badge?.valid).toBe(false);
      expect(w.chain.recomputes).toBe(2);
    });

    it('re-reads agent_wallet on chain before answering ok from the cache, ahead of a lagging indexer', async () => {
      const w = world();
      expect((await w.check(WALLET)).ok).toBe(true);
      // The indexer has not seen the change yet: it still says WALLET.
      w.setWallet(OTHER, false);
      w.clock.ms += 60_000;
      const r = await w.check(WALLET);
      expect(r.ok).toBe(false);
      expect(r.reasons).toEqual(['pay_to_mismatch', 'badge_invalid']);
    });

    it('serves the cached badge while the wallet on chain is unchanged', async () => {
      const w = world();
      expect((await w.check(WALLET)).ok).toBe(true);
      w.clock.ms += 60_000;
      expect((await w.check(WALLET)).ok).toBe(true);
      expect(w.chain.recomputes).toBe(1);
      expect(w.chain.reads).toBe(1);
    });

    it('answers 503 rather than ok when the chain cannot confirm the wallet behind a cached badge', async () => {
      const d = seeded();
      const chainDown = async (): Promise<string | null> => Promise.reject(new DataError('unavailable', 'registry: agentOf failed'));
      const local: BadgeCheck = async () => ({ badge: badge(true), agentWallet: WALLET });
      // A badge computed for this answer carries its own chain read: no extra read is needed.
      expect((await checkPayment({ data: d, badges: new BadgeCache({ data: d, local }), walletOnChain: chainDown }, 5n, WALLET)).ok).toBe(true);
      const cached = new BadgeCache({ data: d, local });
      await cached.get(5n);
      await expect(checkPayment({ data: d, badges: cached, walletOnChain: chainDown }, 5n, WALLET)).rejects.toBeInstanceOf(DataError);
    });
  });

  it('throws DataError when a source is down (answered 503, never a false ok)', async () => {
    const d = seeded();
    d.down = true;
    await expect(checkPayment(deps(d), 5n, WALLET)).rejects.toBeInstanceOf(DataError);
  });
});

import { jcs, toHex } from '@opentab/codec';
import { describe, expect, it } from 'vitest';
import { anchorPayload, buildPack, type BuildOptions, DrpError, type NormalizedCase, parseCase, PURPOSE } from '../src/index.js';
import { ACCOUNTS, B58, BUREAU, BUYER_A, BUYER_B, evidence, KEY_1, KEY_2, lineView, NOW, personalStrings, reportTx, SELLER_TOKEN, tabView, txHash, world } from './fixtures.js';

function opts(chain: BuildOptions['chain'], extra: Partial<BuildOptions> = {}): BuildOptions {
  return { chain, key: KEY_1, bureau: BUREAU, now: () => NOW, ...extra };
}

async function code(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    if (e instanceof DrpError) return e.code;
    throw e;
  }
  throw new Error('expected a DrpError');
}

describe('buildPack', () => {
  it('builds a pack from chain data only', async () => {
    const { chain, caseFile } = world();
    const { pack, root, bytes } = await buildPack(parseCase(caseFile), opts(chain));
    expect(pack.format).toBe('DRP-1');
    expect(pack.purpose).toBe(PURPOSE);
    expect(pack.network).toBe('ccd:4221332d34e1694168c2a0c0b3fd0f27');
    expect(pack.bureau).toBe(`<${BUREAU.index},0>`);
    expect(pack.builtAt).toBe('2026-11-19T12:00:00.000Z');
    expect(pack.claimant).toEqual({ sellerToken: SELLER_TOKEN.toString(), owner: B58.sellerOwner, wallet: B58.sellerWallet, sessionKey: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(pack.defaults.map((d) => [d.tabId, d.lineId, d.owner, d.unpaid])).toEqual([
      ['1', '10', B58.ownerA, '30000000'],
      ['2', '10', B58.ownerA, '15000000'],
      ['3', '11', B58.ownerB, '30000000'],
    ]);
    const d1 = pack.defaults[0];
    expect(d1?.standingKey).toBe(`account:${B58.ownerA}`);
    expect(pack.defaults.map((d) => d.ci)).toEqual([false, false, false]);
    expect(d1?.reports).toEqual([
      { txHash: txHash('r1'), blockHash: expect.stringMatching(/^[0-9a-f]{64}$/), blockHeight: '100', at: expect.any(String), evidenceHash: expect.stringMatching(/^[0-9a-f]{64}$/) },
    ]);
    expect(pack.subjects.map((s) => [s.owner, s.lines, s.agents])).toEqual([
      [B58.ownerA, ['10'], [{ token: BUYER_A.toString(), status: 'Active', currentOwner: B58.ownerA }]],
      [B58.ownerB, ['11'], [{ token: BUYER_B.toString(), status: 'Revoked', currentOwner: B58.ownerB }]],
    ].sort((a, b) => ((a[0] as string) < (b[0] as string) ? -1 : 1)));
    const cred = pack.subjects[0]?.credentials[0];
    expect(cred?.type).toBe('normal');
    expect(cred?.revocationThreshold).toBe(2);
    expect(cred?.arData).toHaveLength(3);
    expect(pack.pattern).toEqual({
      defaultedTabs: 3,
      ownerAccounts: 2,
      standingKeys: 2,
      sharedStandingKeys: [],
      identityProviders: [0],
      unpaidMicroCcd: '75000000',
      firstReportAt: expect.any(String),
      lastReportAt: expect.any(String),
    });
    expect(pack.legalBasis.map((i) => [i.id, i.status])).toEqual([
      ['proven_default', 'met'],
      ['claimant_is_seller', 'met'],
      ['still_unpaid', 'met'],
      ['pattern_across_accounts', 'met'],
      ['terms_signed', 'met'],
      ['identity_backed', 'met'],
      ['credential_policies_current', 'met'],
      ['no_ci_lines', 'met'],
      ['authority_route', 'claimant_to_confirm'],
      ['good_faith', 'claimant_to_confirm'],
    ]);
    expect(pack.readyForAuthority).toBe(true);
    expect(pack.integrity.root).toBe(root);
    expect(pack.integrity.anchor).toEqual({ payload: toHex(anchorPayload(root)), txHash: null });
    expect(toHex(bytes)).toBe(toHex(jcs(pack)));
  });

  it('is deterministic: same case, chain, key and clock give the same bytes', async () => {
    const a = world();
    const b = world();
    const shuffled = { ...b.caseFile, defaults: [...b.caseFile.defaults].reverse() };
    const first = await buildPack(parseCase(a.caseFile), opts(a.chain));
    const second = await buildPack(parseCase(shuffled), opts(b.chain));
    expect(toHex(second.bytes)).toBe(toHex(first.bytes));
    expect(second.root).toBe(first.root);
  });

  it('salts with the key: another key gives another root over the same values', async () => {
    const { chain, caseFile } = world();
    const a = await buildPack(parseCase(caseFile), opts(chain));
    const b = await buildPack(parseCase(caseFile), opts(chain, { key: KEY_2 }));
    const { integrity: ia, ...bodyA } = a.pack;
    const { integrity: ib, ...bodyB } = b.pack;
    expect(bodyB).toEqual(bodyA);
    expect(ib.root).not.toBe(ia.root);
    expect(ib.leafCount).toBe(ia.leafCount);
  });

  it('the anchored root reveals no identifier', async () => {
    const { chain, caseFile } = world();
    const { pack } = await buildPack(parseCase(caseFile), opts(chain));
    const anchored = pack.integrity.anchor.payload;
    for (const s of personalStrings(chain)) expect(anchored.includes(s)).toBe(false);
    expect(anchored.startsWith(toHex(new TextEncoder().encode('OTDRP1')))).toBe(true);
    expect(anchored).toHaveLength(76);
  });

  it('says which defaults are on CI lines (the flagged CI attestor), in the root, without blocking the pack', async () => {
    const { chain, caseFile } = world();
    const plain = await buildPack(parseCase(caseFile), opts(chain));
    chain.lines.set(10n, { ...lineView(ACCOUNTS.ownerA, ACCOUNTS.walletA, BUYER_A), ci: true });
    const { pack, root } = await buildPack(parseCase(caseFile), opts(chain));
    expect(pack.defaults.map((d) => [d.tabId, d.ci])).toEqual([
      ['1', true],
      ['2', true],
      ['3', false],
    ]);
    expect(pack.legalBasis.find((i) => i.id === 'no_ci_lines')).toEqual({
      id: 'no_ci_lines',
      requirement: expect.stringContaining('CI attestor'),
      status: 'not_met',
      required: false,
      detail: '2 of 3 defaults are on CI lines (ci = true on chain): a CI exercise between test identities, not a case for an Authority.',
    });
    expect(pack.readyForAuthority).toBe(true);
    expect(root).not.toBe(plain.root);
  });

  it('is not ready for an Authority with a single owner account', async () => {
    const { chain } = world();
    const c = parseCase({ format: 'DRP-1/case', claimantSellerToken: SELLER_TOKEN.toString(), defaults: [{ tabId: '1', reportTx: txHash('r1') }, { tabId: '2', reportTx: txHash('r2') }] });
    const { pack } = await buildPack(c, opts(chain));
    expect(pack.pattern.ownerAccounts).toBe(1);
    expect(pack.legalBasis.find((i) => i.id === 'pattern_across_accounts')?.status).toBe('not_met');
    expect(pack.readyForAuthority).toBe(false);
  });

  it('honours a higher pattern threshold and refuses one below 2', async () => {
    const { chain, caseFile } = world();
    const { pack } = await buildPack(parseCase(caseFile), opts(chain, { patternMinAccounts: 3 }));
    expect(pack.readyForAuthority).toBe(false);
    await expect(buildPack(parseCase(caseFile), opts(chain, { patternMinAccounts: 1 }))).rejects.toThrow(RangeError);
  });

  it('flags a tab settled since its report and leaves it out of the pattern', async () => {
    const { chain, caseFile } = world();
    chain.tabs.set(3n, tabView(11n, { reported: 30_000_000n, settled: 30_000_000n, status: 'Active' }));
    const { pack } = await buildPack(parseCase(caseFile), opts(chain));
    expect(pack.defaults.find((d) => d.tabId === '3')?.unpaid).toBe('0');
    expect(pack.pattern.ownerAccounts).toBe(1);
    expect(pack.legalBasis.find((i) => i.id === 'still_unpaid')).toMatchObject({ status: 'not_met', detail: expect.stringContaining('tab 3') });
    expect(pack.readyForAuthority).toBe(false);
  });

  it('counts a default the admin resolved after review as no longer owed, and leaves it out of the pattern', async () => {
    const { chain, caseFile } = world();
    // resolveDefault: the tab is Active again, its reported total still above what was settled.
    chain.tabs.set(3n, { ...tabView(11n, { status: 'Active' }), curedAt: BigInt(Date.UTC(2026, 10, 19, 9)) });
    const { pack } = await buildPack(parseCase(caseFile), opts(chain));
    const d3 = pack.defaults.find((d) => d.tabId === '3');
    expect([d3?.status, d3?.reportedTotal, d3?.settledTotal, d3?.unpaid]).toEqual(['Active', '30000000', '0', '0']);
    expect(pack.pattern).toMatchObject({ defaultedTabs: 2, ownerAccounts: 1, unpaidMicroCcd: '45000000' });
    expect(pack.legalBasis.find((i) => i.id === 'still_unpaid')).toMatchObject({
      status: 'not_met',
      detail: 'No longer in default, remove from the case: tab 3 (resolved without payment).',
    });
    expect(pack.legalBasis.find((i) => i.id === 'pattern_across_accounts')?.status).toBe('not_met');
    expect(pack.readyForAuthority).toBe(false);
  });

  it('counts a tab closed after its default ended as no longer owed', async () => {
    const { chain, caseFile } = world();
    chain.tabs.set(1n, tabView(10n, { status: 'Closed' }));
    chain.tabs.set(3n, tabView(11n, { status: 'Closed', reported: 30_000_000n, settled: 30_000_000n }));
    const { pack } = await buildPack(parseCase(caseFile), opts(chain));
    expect(pack.defaults.map((d) => [d.tabId, d.status, d.unpaid])).toEqual([
      ['1', 'Closed', '0'],
      ['2', 'Defaulted', '15000000'],
      ['3', 'Closed', '0'],
    ]);
    expect(pack.pattern).toMatchObject({ defaultedTabs: 1, ownerAccounts: 1, unpaidMicroCcd: '15000000' });
    expect(pack.legalBasis.find((i) => i.id === 'still_unpaid')?.detail).toBe('No longer in default, remove from the case: tab 1 (closed), tab 3 (settled).');
    expect(pack.readyForAuthority).toBe(false);
  });

  it('reports a T1 subject key shared by two owner accounts', async () => {
    const { chain, caseFile } = world();
    chain.lines.set(10n, lineView(ACCOUNTS.ownerA, ACCOUNTS.walletA, BUYER_A, 1));
    chain.lines.set(11n, lineView(ACCOUNTS.ownerB, ACCOUNTS.walletB, BUYER_B, 1));
    const { pack } = await buildPack(parseCase(caseFile), opts(chain));
    expect(pack.pattern.standingKeys).toBe(1);
    expect(pack.pattern.sharedStandingKeys).toEqual([expect.stringMatching(/^subject:[0-9a-f]{64}$/)]);
    expect(pack.defaults[0]?.tier).toBe(1);
  });

  it('notes initial accounts and lapsed policies without blocking readiness', async () => {
    const { chain, caseFile } = world();
    chain.evidence.set(B58.ownerB, evidence(B58.ownerB, 'B', { initial: true, validTo: '202610' }));
    const { pack } = await buildPack(parseCase(caseFile), opts(chain));
    expect(pack.subjects.find((s) => s.owner === B58.ownerB)?.isInitialAccount).toBe(true);
    expect(pack.legalBasis.find((i) => i.id === 'identity_backed')?.status).toBe('not_met');
    expect(pack.legalBasis.find((i) => i.id === 'credential_policies_current')?.status).toBe('not_met');
    expect(pack.readyForAuthority).toBe(true);
  });

  it('keeps later reports of the same tab, ordered by height', async () => {
    const { chain } = world();
    chain.txs.set(txHash('r1b'), reportTx('r1b', 1n, 99n));
    const c: NormalizedCase = parseCase({
      format: 'DRP-1/case',
      claimantSellerToken: SELLER_TOKEN.toString(),
      defaults: [{ tabId: '1', reportTx: txHash('r1') }, { tabId: '1', reportTx: txHash('r1b') }, { tabId: '3', reportTx: txHash('r3') }],
    });
    const { pack } = await buildPack(c, opts(chain));
    expect(pack.defaults[0]?.reports.map((r) => r.blockHeight)).toEqual(['99', '100']);
  });

  it('refuses an unknown claimant seller', async () => {
    const { chain, caseFile } = world();
    expect(await code(buildPack(parseCase({ ...caseFile, claimantSellerToken: '77' }), opts(chain)))).toBe('unknown_seller');
  });

  it('refuses a tab of another seller', async () => {
    const { chain, caseFile } = world();
    const c = parseCase({ ...caseFile, defaults: [...caseFile.defaults, { tabId: '4', reportTx: txHash('r4') }] });
    expect(await code(buildPack(c, opts(chain)))).toBe('not_claimant_tab');
  });

  it('refuses an unknown tab or line', async () => {
    const { chain, caseFile } = world();
    chain.tabs.delete(2n);
    expect(await code(buildPack(parseCase(caseFile), opts(chain)))).toBe('unknown_tab');
    const w = world();
    w.chain.lines.delete(11n);
    expect(await code(buildPack(parseCase(w.caseFile), opts(w.chain)))).toBe('unknown_line');
  });

  it('refuses a report that is unknown, not finalized, or about another tab', async () => {
    const { chain, caseFile } = world();
    chain.txs.delete(txHash('r3'));
    expect(await code(buildPack(parseCase(caseFile), opts(chain)))).toBe('report_not_found');
    const w = world();
    const c = parseCase({ ...w.caseFile, defaults: [{ tabId: '1', reportTx: txHash('r3') }] });
    expect(await code(buildPack(c, opts(w.chain)))).toBe('report_not_found');
  });

  it('turns chain failures into chain_unavailable without their messages', async () => {
    const { chain, caseFile } = world();
    chain.evidence.delete(B58.ownerB);
    try {
      await buildPack(parseCase(caseFile), opts(chain));
      throw new Error('expected a failure');
    } catch (e) {
      expect(e).toBeInstanceOf(DrpError);
      expect((e as DrpError).code).toBe('chain_unavailable');
      expect((e as DrpError).message).not.toContain(B58.ownerB);
    }
    const w = world();
    w.chain.failWith = new Error('UNAVAILABLE');
    expect(await code(buildPack(parseCase(w.caseFile), opts(w.chain)))).toBe('chain_unavailable');
  });

  it('refuses a key that is not 32 bytes', async () => {
    const { chain, caseFile } = world();
    expect(await code(buildPack(parseCase(caseFile), opts(chain, { key: new Uint8Array(16) })))).toBe('invalid_key');
  });
});

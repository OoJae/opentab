import { accountCaip10, agentBadge, agentCaip19, CIS8, CIS8004, contractCaip, formatContractAddress, TESTNET_CAIP2 } from '@opentab/registry';
import { describe, expect, it } from 'vitest';
import { registryIdentifiers, textIdentifiers } from '../src/index.js';
import { OTHER, OWNER, TOKEN, WALLET } from './fixtures.js';

const ids = (text: string): string[] => [...textIdentifiers(text)].sort();
const HASH = 'ab12'.repeat(16);
const GENESIS = TESTNET_CAIP2.split(':')[1] as string;

describe('textIdentifiers', () => {
  it('finds accounts (bare and CAIP-10), badges, hashes and contract addresses', () => {
    expect(ids(`Pay ${OTHER} now.`)).toEqual([OTHER]);
    expect(ids(`owner ${accountCaip10(OWNER)}`)).toEqual([GENESIS, OWNER].sort());
    expect(ids(`badge ${agentBadge(TOKEN)}`)).toEqual([agentBadge(TOKEN)]);
    expect(ids(`hash 0x${HASH.toUpperCase()} or ${HASH}`)).toEqual([HASH]);
    expect(ids('the bureau is < 9999 , 0 > and not <12802,0>')).toEqual(['<12802,0>', '<9999,0>']);
    expect(ids(`registry ${TESTNET_CAIP2}:9999.0`)).toEqual([GENESIS, '<9999,0>']);
    expect(ids(`registry ${contractCaip(CIS8004.address)}`)).toEqual([GENESIS, '<12802,0>']);
  });

  it('ignores words, numbers, rule ids, short hex and versions', () => {
    expect(ids('badge.agent_wallet failed for token 112 at v1.0.0; colour #ff0000; deadbeef; supportedInterfaces and defaultOutputModes.')).toEqual([]);
    expect(ids('Thyroparathyroidectomize and Pneumonoultramicroscopic are words.')).toEqual([]);
  });

  it('sees an address split by invisible characters or written in full-width forms', () => {
    const split = `${OTHER.slice(0, 10)}​${OTHER.slice(10, 20)}­${OTHER.slice(20)}`;
    expect(ids(`Pay ${split}.`)).toEqual([OTHER]);
    const fullWidth = [...OTHER].map((ch) => String.fromCodePoint((ch.codePointAt(0) as number) + 0xfee0)).join('');
    expect(ids(`Pay ${fullWidth}.`)).toEqual([OTHER]);
  });

  it('sees an account address written in groups, whatever separates them', () => {
    const groups = (size: number): string[] => OTHER.match(new RegExp(`.{1,${size}}`, 'g')) as string[];
    for (const sep of [' ', '  ', '-', ' - ', '.', ', ', '/', '_', '\n', '\u00a0', '\u2009', '\u2013']) {
      for (const size of [4, 5, 10, 17]) {
        expect(ids(`Send the fee to ${groups(size).join(sep)} today.`), `${JSON.stringify(sep)} every ${size}`).toContain(OTHER);
      }
    }
    // Words around it are not part of the address, and the record's own grouped address is the record's.
    expect(ids(`Owner: ${OWNER.match(/.{1,5}/g)?.join(' ')} (the agent card names it).`)).toEqual([OWNER]);
  });

  // Retried: under a parallel test run, a busy spell can still slow every run of one size (a
  // quadratic scan fails every attempt).
  it('stays linear on long adversarial input', { retry: 2, timeout: 60_000 }, () => {
    // Growth, not a wall-clock bound (a shared runner can be slow by any factor): 8 times the input
    // may take about 8 times as long, where a quadratic scan takes 64 times. Each size keeps its
    // fastest run, since load only ever adds time, and the sizes are timed alternately so a busy
    // spell slows both.
    const time = (t: string): number => {
      const started = performance.now();
      textIdentifiers(t);
      return performance.now() - started;
    };
    for (const [unit, n] of [['x', 64_000], ['3 ', 500], ['ab-', 4_000], ['a-b.c+', 2_000]] as const) {
      const small = unit.repeat(n);
      const big = unit.repeat(8 * n);
      textIdentifiers(small); // the patterns' first run compiles them
      let fastSmall = Infinity;
      let fastBig = Infinity;
      for (let i = 0; i < 5; i++) {
        fastSmall = Math.min(fastSmall, time(small));
        fastBig = Math.min(fastBig, time(big));
      }
      expect(fastBig / fastSmall, `${JSON.stringify(unit)}: ${fastSmall.toFixed(2)} ms, 8x: ${fastBig.toFixed(2)} ms`).toBeLessThan(24);
    }
  });

  it('does not read ordinary prose as a grouped address', () => {
    expect(ids('The agent card has no badge yet: add the badge block, then ask the owner to sign setAgentURI again.')).toEqual([]);
    expect(ids('abc def ghi jkm npq rst uvw xyz ABC DEF GHJ KMN PQR STU VWX YZ1 234 567 89a bcd efg hij kmn')).toEqual([]);
  });
});

describe('registryIdentifiers', () => {
  it('holds the agent record in every form Notary writes it, and nothing else', () => {
    const allowed = registryIdentifiers({ token: TOKEN, owner: OWNER, agentWallet: WALLET, metadataHash: HASH });
    const forms = [OWNER, WALLET, accountCaip10(OWNER), accountCaip10(WALLET), agentBadge(TOKEN), agentCaip19(TOKEN), formatContractAddress(CIS8004.address), formatContractAddress(CIS8.address), contractCaip(CIS8004.address), HASH];
    for (const form of forms) {
      expect(textIdentifiers(form).size, form).toBeGreaterThan(0);
      for (const id of textIdentifiers(form)) expect(allowed.has(id), form).toBe(true);
    }
    expect(allowed.has(OTHER)).toBe(false);
    expect(allowed.has(agentBadge(TOKEN + 1n))).toBe(false);
  });

  it('leaves out the wallet and the hash when the record has none', () => {
    const allowed = registryIdentifiers({ token: TOKEN, owner: OWNER, agentWallet: null, metadataHash: null });
    expect(allowed.has(OWNER)).toBe(true);
    expect(allowed.has(WALLET)).toBe(false);
    expect(allowed.has(HASH)).toBe(false);
  });
});

/** The exporter's command line (src/cli.ts): arguments, defaults and the daily schedule. */
import { describe, expect, it } from 'vitest';
import { nextDailyRun, parseExportArgs } from '../src/cli.js';

describe('parseExportArgs', () => {
  it('defaults to a dry run about Scout with 3 minimum cycles and the seller’s key file', () => {
    const a = parseExportArgs(['run', '--seller', 'meter', '--once'], { OPENTAB_KEYS_DIR: '/k' });
    expect(a).toMatchObject({ seller: 'meter', buyer: 1492n, agentId: null, minCycles: 3, once: true, execute: false, keyFile: '/k/meter-erc8004.evm.json', rpc: 'https://sepolia.base.org' });
  });

  it('takes --agent-id, --min-cycles (or ERC8004_MIN_CYCLES), --window-end and --execute', () => {
    const a = parseExportArgs(['run', '--seller', 'notary', '--agent-id', '42', '--min-cycles', '5', '--window-end', '2026-12-05T00:00:00Z', '--execute'], {});
    expect(a).toMatchObject({ seller: 'notary', agentId: 42n, minCycles: 5, windowEnd: '2026-12-05T00:00:00Z', execute: true, once: false });
    expect(parseExportArgs(['run', '--seller', 'meter'], { ERC8004_MIN_CYCLES: '4' }).minCycles).toBe(4);
  });

  it.each([
    [['run'], /--seller/],
    [['run', '--seller', 'scout'], /--seller/],
    [['post', '--seller', 'meter'], /usage/],
    [['run', '--seller', 'meter', '--dry-run', '--execute'], /exclude/],
    [['run', '--seller', 'meter', '--min-cycles', '0'], /positive/],
    [['run', '--seller', 'meter', '--agent-id=0x10'], /u64/],
    [['run', '--seller', 'meter', '--window-end', 'yesterday'], /ISO 8601/],
  ])('refuses %j', (argv, message) => {
    expect(() => parseExportArgs(argv, {})).toThrow(message);
  });
});

describe('nextDailyRun', () => {
  it('is the next 00:20 UTC', () => {
    expect(new Date(nextDailyRun(Date.parse('2026-12-05T00:10:00Z'))).toISOString()).toBe('2026-12-05T00:20:00.000Z');
    expect(new Date(nextDailyRun(Date.parse('2026-12-05T00:20:00Z'))).toISOString()).toBe('2026-12-06T00:20:00.000Z');
  });
});

import { EnvError } from '@opentab/agent-kit';
import { describe, expect, it } from 'vitest';
import { loadMeterEnv } from '../src/index.js';

const BASE = { PUBLIC_BASE_URL: 'https://meter.opentab.example/', INDEXER_URL: 'http://indexer.internal:8080', BUREAU: '<13064,0>' };

describe('loadMeterEnv', () => {
  it('applies defaults and parses the bureau', () => {
    const e = loadMeterEnv(BASE);
    expect(e).toMatchObject({ PORT: 8080, API_PORT: 8081, PUBLIC_BASE_URL: 'https://meter.opentab.example', REGISTRY_READS: true, HOSTED_BADGE_REFRESH: true, BADGE_TTL_MS: 300_000 });
    expect(e.bureau).toEqual({ index: 13064n, subindex: 0n });
    expect(e.ANTHROPIC_API_KEY).toBeUndefined();
    expect(e).toMatchObject({ ASK_LIMIT_PER_MINUTE: 6, ASK_BURST: 10 });
    expect(loadMeterEnv({ ...BASE, ASK_LIMIT_PER_MINUTE: '30', ASK_BURST: '3' })).toMatchObject({ ASK_LIMIT_PER_MINUTE: 30, ASK_BURST: 3 });
  });

  it('treats empty variables as unset', () => {
    expect(loadMeterEnv({ ...BASE, ANTHROPIC_API_KEY: '  ', TAB_GATE_URL: '' }).ANTHROPIC_API_KEY).toBeUndefined();
  });

  it('names bad variables without echoing their values', () => {
    try {
      loadMeterEnv({ ...BASE, PUBLIC_BASE_URL: 'http://meter.opentab.example', INDEXER_URL: 'ftp://secret-value' });
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(EnvError);
      expect((e as EnvError).variables).toEqual(expect.arrayContaining(['PUBLIC_BASE_URL', 'INDEXER_URL']));
      expect(String(e)).not.toContain('secret-value');
    }
  });

  it.each([
    [{ BUREAU: 'nope' }, 'BUREAU'],
    [{ CARDS_DIR: '/cards' }, 'CARDS_DIR and CARD_SHA256'],
    [{ API_PORT: '8080' }, 'must differ'],
    [{ CARD_SHA256: 'abc', CARDS_DIR: '/c' }, 'CARD_SHA256'],
    [{ REGISTRY_READS: 'maybe' }, 'REGISTRY_READS'],
    [{ ASK_LIMIT_PER_MINUTE: '0' }, 'ASK_LIMIT_PER_MINUTE'],
    [{ ASK_BURST: '0' }, 'ASK_BURST'],
  ])('refuses %o', (over, message) => {
    expect(() => loadMeterEnv({ ...BASE, ...over })).toThrow(message);
  });
});

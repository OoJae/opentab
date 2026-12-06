import { describe, expect, it } from 'vitest';
import { isAllowedServiceUrl, isSameOriginPath, runtimeConfigSchema, trimBase } from '../src/runtimeConfig.js';

const valid = {
  network: 'testnet',
  indexerUrl: 'https://indexer.opentab.example/',
  facilitatorUrl: 'https://facilitator.opentab.example',
  verifierUrl: 'https://verifier.opentab.example/base//',
  bureauIndex: '13064',
  evidenceUrl: '/evidence/demo.json',
  nodeUrl: 'https://node.opentab.example:20000',
};

describe('service URLs', () => {
  it('accepts https and local http only', () => {
    expect(isAllowedServiceUrl('https://indexer.opentab.example')).toBe(true);
    expect(isAllowedServiceUrl('http://localhost:8090')).toBe(true);
    expect(isAllowedServiceUrl('http://127.0.0.1:8090')).toBe(true);
    expect(isAllowedServiceUrl('http://indexer.opentab.example')).toBe(false);
    expect(isAllowedServiceUrl('ftp://opentab.example')).toBe(false);
    expect(isAllowedServiceUrl('javascript:alert(1)')).toBe(false);
    expect(isAllowedServiceUrl('not a url')).toBe(false);
  });

  it('refuses credentials, queries and fragments', () => {
    expect(isAllowedServiceUrl('https://user:pw@opentab.example')).toBe(false);
    expect(isAllowedServiceUrl('https://opentab.example/?x=1')).toBe(false);
    expect(isAllowedServiceUrl('https://opentab.example/#x')).toBe(false);
  });

  it('trims trailing slashes', () => {
    expect(trimBase('https://a.example/x///')).toBe('https://a.example/x');
  });

  it('accepts only clean same-origin paths', () => {
    expect(isSameOriginPath('/evidence/demo.json')).toBe(true);
    expect(isSameOriginPath('/evidence/../secret')).toBe(false);
    expect(isSameOriginPath('//evil.example/x')).toBe(false);
    expect(isSameOriginPath('evidence.json')).toBe(false);
  });
});

describe('runtimeConfigSchema', () => {
  it('parses and normalizes a valid configuration', () => {
    const c = runtimeConfigSchema.parse(valid);
    expect(c.indexerUrl).toBe('https://indexer.opentab.example');
    expect(c.verifierUrl).toBe('https://verifier.opentab.example/base');
    expect(c.evidenceUrl).toBe('/evidence/demo.json');
  });

  it('round-trips: the served JSON parses again unchanged', () => {
    const c = runtimeConfigSchema.parse(valid);
    expect(runtimeConfigSchema.parse(JSON.parse(JSON.stringify(c)))).toEqual(c);
  });

  it.each([
    ['another network', { network: 'mainnet' }],
    ['an http indexer', { indexerUrl: 'http://indexer.opentab.example' }],
    ['a non-numeric bureau', { bureauIndex: '13064a' }],
    ['a leading-zero bureau', { bureauIndex: '013064' }],
    ['a bureau beyond u64', { bureauIndex: '18446744073709551616' }],
    ['a relative evidence path', { evidenceUrl: 'demo.json' }],
    ['an http node', { nodeUrl: 'http://node.opentab.example:20000' }],
    ['an http Scout', { scoutUrl: 'http://scout.opentab.example' }],
    ['a Scout URL with a query', { scoutUrl: 'https://scout.opentab.example/?x=1' }],
    ['a node URL with a query', { nodeUrl: 'https://node.opentab.example:20000/?x=1' }],
    ['no node', { nodeUrl: undefined }],
    ['an unknown field', { extra: 1 }],
  ])('refuses %s', (_name, patch) => {
    expect(runtimeConfigSchema.safeParse({ ...valid, ...patch }).success).toBe(false);
  });

  it('allows no evidence bundle', () => {
    expect(runtimeConfigSchema.parse({ ...valid, evidenceUrl: null }).evidenceUrl).toBeNull();
  });

  it('names no Scout unless configured, so the live run stays hidden', () => {
    expect(runtimeConfigSchema.parse(valid).scoutUrl).toBeNull();
    expect(runtimeConfigSchema.parse({ ...valid, scoutUrl: 'https://scout.opentab.example/' }).scoutUrl).toBe('https://scout.opentab.example');
  });
});

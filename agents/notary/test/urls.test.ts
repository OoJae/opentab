import { describe, expect, it } from 'vitest';
import { cardHosts, cardUrls, textHosts, urlProblems } from '../src/index.js';
import { goodCardJson, legacyCardJson } from './fixtures.js';

describe('urlProblems', () => {
  it.each([
    ['https://agent.team.example/a2a', []],
    ['https://agent.team.example:8443/a2a', []],
    ['http://agent.team.example/a2a', ['not_https']],
    ['https://user:pw@agent.team.example/', ['credentials']],
    ['https://user@agent.team.example/', ['credentials']],
    ['https://127.0.0.1/a', ['ip_literal']],
    ['https://0x7f.1/a', ['ip_literal']],
    ['https://2130706433/a', ['ip_literal']],
    ['https://[::1]/a', ['ip_literal']],
    ['https://8.8.8.8/a', ['ip_literal']],
    ['https://localhost/a', ['private_host']],
    ['https://api.localhost/a', ['private_host']],
    ['https://printer.local/a', ['private_host']],
    ['https://svc.internal/a', ['private_host']],
    ['https://router.lan/a', ['private_host']],
    ['https://nas.home.arpa/a', ['private_host']],
    ['https://intranet/a', ['private_host']],
    ['ftp://files.team.example/a', ['not_https']],
    ['not a url', ['invalid']],
    ['/relative', ['invalid']],
  ])('%s → %o', (url, problems) => {
    expect(urlProblems(url)).toEqual(problems);
  });
});

describe('cardUrls and cardHosts', () => {
  it('finds URLs in v1.0, v0.3 and extension fields, marking the badge block', () => {
    const v03 = cardUrls(legacyCardJson()).map((u) => u.path);
    expect(v03).toEqual(['url', 'documentation_url', 'additionalInterfaces.0.url']);
    const good = cardUrls({ ...goodCardJson(), provider: { url: 'https://team.example', organization: 'T' }, services: [{ name: 'api', endpoint: 'https://api.team.example' }] });
    expect(good.map((u) => u.path)).toEqual(
      expect.arrayContaining(['provider.url', 'supportedInterfaces.0.url', 'services.0.endpoint', 'capabilities.extensions.0.params.verification.verifyUrl']),
    );
    expect(good.find((u) => u.path.includes('verifyUrl'))?.badge).toBe(true);
  });

  it('collects hosts outside the badge block', () => {
    expect([...cardHosts(goodCardJson())]).toEqual(['agent.team.example']);
    expect([...cardHosts({ url: 'no url' })]).toEqual(['unparseable:no url']);
    expect(cardHosts(null).size).toBe(0);
  });
});

describe('textHosts', () => {
  it('finds URLs and bare domains in prose', () => {
    expect([...textHosts('Visit https://evil.example/x or www.evil.example, or mail evil.co.')].sort()).toEqual(['evil.co', 'evil.example', 'www.evil.example']);
    expect(textHosts('Answers questions about probes, v1.0, e.g. fast.').size).toBe(0);
  });
});

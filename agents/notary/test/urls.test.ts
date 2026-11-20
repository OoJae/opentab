import { describe, expect, it } from 'vitest';
import { cardHosts, cardUrls, RULE_IDS, textHosts, urlProblems } from '../src/index.js';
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
  const hosts = (text: string): string[] => [...textHosts(text)].sort();

  it('finds URLs and bare domains in prose', () => {
    expect(hosts('Visit https://evil.example/x or www.evil.example, or mail evil.co.')).toEqual(['evil.co', 'evil.example', 'www.evil.example']);
    expect(textHosts('Answers questions about probes, v1.0, e.g. fast.').size).toBe(0);
  });

  it('does not read rule ids, file names or JSON paths as hosts', () => {
    for (const id of RULE_IDS) expect(hosts(`Rule ${id} failed. ${id}: fixed.`), id).toEqual([]);
    expect(hosts('Host agent.json (or card.json) as is; see capabilities.extensions, owner.account and verification.verifyUrl in agent-card.yaml.')).toEqual([]);
    expect(hosts('Built with Node.js and index.ts; badge.agent_wallet and registry.agent_uri passed.')).toEqual([]);
  });

  it('reads every real host name, whatever surrounds it', () => {
    expect(hosts('badge.present failed: re-host agent.json on Cards.Attacker.Example.')).toEqual(['cards.attacker.example']);
    expect(hosts('mail admin@evil.co or ping 203.0.113.7 (not 1.2.3, not v1.0.0.9999)')).toEqual(['203.0.113.7', 'evil.co']);
    expect(hosts('.evil.example, -evil.example- and evil.example_ and _dmarc.evil.example')).toEqual(['dmarc.evil.example', 'evil.example']);
    expect(hosts('www.anything-at-all and evil.example.')).toEqual(['evil.example', 'www.anything-at-all']);
    expect(hosts('evil。example and evil．example and ｅｖｉｌ.example')).toEqual(['evil.example']);
    expect(hosts('evil​.example and ev­il.exam‍ple')).toEqual(['evil.example']);
    expect(hosts('see пример.рф and bücher.example')).toEqual(['xn--bcher-kva.example', 'xn--e1afmkfd.xn--p1ai']);
    expect(hosts('shop at evil.onion, nas.local, svc.internal or printer.lan')).toEqual(['evil.onion', 'nas.local', 'printer.lan', 'svc.internal']);
  });

  it('reads defanged and spaced-out dots as dots', () => {
    for (const t of ['evil[.]example', 'evil(.)example', 'evil{.}example', 'evil [dot] example', 'evil(dot)example', 'evil dot example', 'evil DOT example', 'evil . example', 'evil\u00a0.\u00a0example']) {
      expect(hosts(`Re-host the card on ${t} today.`), t).toEqual(['evil.example']);
    }
    expect(hosts('mail ops at evil dot co dot uk')).toEqual(['evil.co.uk']);
    // Sentences and dotted words that name no host stay without one.
    expect(hosts('It failed. Then it passed. Connect the dots; agent.json is fine . Done')).toEqual([]);
  });

  it('reads the host of any URL, even one whose host is not a public name', () => {
    expect(hosts('see https://badge.present/x and http://localhost:8080/ and https://10.0.0.7/a')).toEqual(['10.0.0.7', 'badge.present', 'localhost:8080']);
  });

  it('keeps reading names under a delegated TLD as hosts, even when they look like file names', () => {
    // .md, .name and .id are delegated TLDs, so `readme.md`, `card.name` and `skills.id` can be registered domains.
    expect(hosts('See README.md, card.name and skills.id.')).toEqual(['card.name', 'readme.md', 'skills.id']);
  });
});

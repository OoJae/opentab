import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { METER_EXACT_PRICE_MICROCCD, METER_PRICES, meterPricesJson } from '../../agents/meter/src/prices.js';
import { NOTARY_PRICES, notaryPricesJson } from '../../agents/notary/src/prices.js';
import { DOCKERIGNORE, renderAll, servicesJson } from '../railway/render.js';
import {
  ACCOUNTS,
  AFTER_LINE,
  afterRegistration,
  AGENT_SLUGS,
  type AgentSlug,
  agentBaseUrl,
  agentRole,
  FIRST_TIER,
  PUBLIC_ROLES,
  type RailwayService,
  type Registration,
  resolveRegistrations,
  SERVICES,
  UNASSIGNED_ROLES,
} from '../railway/topology.js';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const byName = new Map(SERVICES.map((s) => [s.name, s]));
/** Every non-secret variable a service gets, at its first deployment or once the agents exist. */
const allEnv = (s: RailwayService): Record<string, string> => ({ ...s.env, ...s.envAfterAgents });

describe('topology', () => {
  it("gives each tab-gate the seller's exported price table", () => {
    expect(byName.get('tab-gate-meter')?.env.PRICES).toBe(meterPricesJson());
    expect(byName.get('tab-gate-notary')?.env.PRICES).toBe(notaryPricesJson());
    expect(JSON.parse(byName.get('tab-gate-meter')?.env.PRICES ?? '')).toEqual(METER_PRICES);
    expect(JSON.parse(byName.get('tab-gate-notary')?.env.PRICES ?? '')).toEqual(NOTARY_PRICES);
  });

  it("offers x402 exact on Meter's gate at Meter's exact price, and tabs only on Notary's", () => {
    expect(byName.get('tab-gate-meter')?.env.EXACT_PRICE_MICROCCD).toBe(METER_EXACT_PRICE_MICROCCD.toString());
    expect(byName.get('tab-gate-meter')?.env.EXACT_PRICE_MICROCCD).toBe('25000000');
    expect(byName.get('tab-gate-notary')?.env).not.toHaveProperty('EXACT_PRICE_MICROCCD');
  });

  it('runs the handshake checks on both gates and in both buyers, counting clients by the address the edge forwards', () => {
    for (const gate of ['tab-gate-meter', 'tab-gate-notary']) {
      const env = allEnv(byName.get(gate)!);
      // Private behind the agent's edge: the socket address is always the edge's.
      expect(byName.get(gate)?.publicRole, gate).toBeNull();
      expect(env.TRUST_PROXY, gate).toBe('1');
      // Every P1 check and limit stays at its default (on): nothing here turns one off.
      for (const name of ['HANDSHAKE_BADGE_CHECK', 'HANDSHAKE_CREDENTIAL_CHECK', 'HANDSHAKE_CARD_CHECK']) expect(env[name] ?? 'on', `${gate} ${name}`).toBe('on');
      for (const name of ['HANDSHAKE_BADGE_BURST', 'HANDSHAKE_SOURCE_BURST']) expect(env[name] ?? 'default', `${gate} ${name}`).not.toBe('0');
    }
    for (const buyer of ['scout', 'lapse', 'lapse-3']) expect(allEnv(byName.get(buyer)!).HANDSHAKE_SELLER_CHECKS ?? 'on', buyer).toBe('on');
    // The handshake's A2A binding: each gate answers at its agent's A2A endpoint, the one its card declares.
    expect(allEnv(byName.get('tab-gate-meter')!).HANDSHAKE_A2A_URL).toBe(`${allEnv(byName.get('tab-gate-meter')!).PUBLIC_URL}/a2a/v1`);
    expect(allEnv(byName.get('tab-gate-notary')!).HANDSHAKE_A2A_URL).toBe(`${allEnv(byName.get('tab-gate-notary')!).PUBLIC_URL}/a2a/v1`);
    // No other service trusts a forwarded address it was not given by its own proxy.
    expect(SERVICES.filter((s) => allEnv(s).TRUST_PROXY !== undefined).map((s) => s.name).sort()).toEqual(['indexer', 'tab-gate-meter', 'tab-gate-notary', 'verifier']);
  });

  it('assigns every public role at most once, and names the unassigned ones', () => {
    const roles = SERVICES.flatMap((s) => (s.publicRole === null ? [] : [s.publicRole]));
    expect(new Set(roles).size).toBe(roles.length);
    expect([...roles, ...UNASSIGNED_ROLES].sort()).toEqual([...PUBLIC_ROLES].sort());
  });

  it('hardcodes no domain of ours: every https URL is a role on the shared PUBLIC_DOMAIN (or the public testnet node)', () => {
    for (const s of SERVICES) {
      for (const [k, v] of Object.entries(allEnv(s))) {
        for (const url of v.match(/https:\/\/[^"\s,]+/g) ?? []) {
          if (url === 'https://grpc.testnet.concordium.com:20000') continue;
          // A path may follow (an agent's A2A endpoint), never another host.
          expect(url, `${s.name}.${k}`).toMatch(/^https:\/\/[a-z]+\.\$\{\{shared\.PUBLIC_DOMAIN\}\}(\/[a-z0-9._/-]*)?$/);
        }
      }
    }
  });

  it('runs keyd exactly where a service signs, with a key to load and durable lane state', () => {
    for (const s of SERVICES) {
      const keys = s.secrets.filter((v) => v.name.startsWith('KEYD_KEY__'));
      expect(keys.length > 0, s.name).toBe(s.keyd);
      if (s.keyd) {
        expect(s.volume, s.name).toBe('/data');
        expect(s.env.KEYD_STATE_DIR, s.name).toBe('/data/keyd-state');
      }
    }
  });

  it('names, in each keyd key setting, a key that one of the service’s KEYD_KEY__ secrets loads', () => {
    // keyd names a key by the `name` inside its key file (the entrypoint writes `<name>.key.json`),
    // not by the variable's label; a setting naming another key fails at the first signature.
    let seen = 0;
    for (const s of SERVICES) {
      const loaded = s.secrets.flatMap((v) => (v.source.kind === 'keyd-key' ? [v.source.name] : []));
      for (const [k, v] of Object.entries(allEnv(s))) {
        if (!/^KEYD_[A-Z_]+_KEY$/.test(k)) continue;
        seen++;
        expect(loaded, `${s.name}.${k}`).toContain(v);
      }
    }
    expect(seen).toBe(6);
  });

  it("loads the allow-listed attestor into the verifier's keyd by its keyd name, bureau-attestor", async () => {
    // The key allow-listed in <13064,0> (docs/deployments/testnet.json config.attestors[0],
    // 4caeea7e…ca49) is the keyd key named `bureau-attestor` (role attestor). With `attestor` the
    // secrets script finds no file, and the verifier's keyd would not hold the key it asks for.
    const verifier = byName.get('verifier');
    const secret = verifier?.secrets.find((v) => v.name === 'KEYD_KEY__ATTESTOR');
    expect(secret?.source).toEqual({ kind: 'keyd-key', name: 'bureau-attestor' });
    expect(verifier?.env.KEYD_ATTESTOR_KEY).toBe('bureau-attestor');
    const deployment = JSON.parse(await readFile(path.join(ROOT, 'docs/deployments/testnet.json'), 'utf8')) as { config: { attestors: string[] } };
    const allowListed = deployment.config.attestors[0] ?? '';
    expect(allowListed).toMatch(/^[0-9a-f]{64}$/);
    expect(secret?.purpose).toContain(`${allowListed.slice(0, 8)}…${allowListed.slice(-4)}`);
  });

  it('never sets the entrypoint’s local-test overrides (keyd as the service’s user, secrets on disk) or its own hand-over variable', () => {
    for (const s of SERVICES) {
      for (const name of ['OPENTAB_KEYD_SHARED_UID', 'OPENTAB_SECRETS_ALLOW_DISK', 'OPENTAB_SECRETS_DIR', 'OPENTAB_KEYD_UID', 'OPENTAB_RUN_UID']) expect(s.env[name], `${s.name}.${name}`).toBeUndefined();
    }
  });

  it("keeps the Bureau's DRP-1 nonces on its volume, so a redeploy or restart does not forget them", async () => {
    // The Bureau's default DRP_NONCE_DB is on /data; without a volume /data is the container's
    // ephemeral layer, and a request accepted before a restart could be replayed after it.
    const { DEFAULT_DRP_NONCE_DB } = await import('../../agents/bureau/src/drp.js');
    const bureau = byName.get('bureau');
    const db = bureau?.env.DRP_NONCE_DB ?? DEFAULT_DRP_NONCE_DB;
    expect(db).not.toBe('memory');
    expect(bureau?.volume).not.toBeNull();
    expect(path.dirname(db).startsWith(String(bureau?.volume))).toBe(true);
  });

  it('has the indexer expect the module of the verifiable build that <13064,0> runs', async () => {
    const deployment = JSON.parse(await readFile(path.join(ROOT, 'docs/deployments/testnet.json'), 'utf8')) as { moduleRef: string; verifiableBuild: boolean };
    const build = JSON.parse(await readFile(path.join(ROOT, 'docs/deployments/verifiable-build.json'), 'utf8')) as { module: { moduleRef: string } };
    const expected = SERVICES.find((s) => s.name === 'indexer')?.env.EXPECTED_BUREAU_MODULE;
    expect(expected).toBe('1d75944dfd9882a0b8f3b6106f1718529b6ad5164ad5c53c5d883f7fe2730ab0');
    expect(deployment.verifiableBuild).toBe(true);
    expect(expected).toBe(deployment.moduleRef);
    expect(expected).toBe(build.module.moduleRef);
  });

  it('serves only the uptime monitor at a Railway domain, probing the shared PUBLIC_DOMAIN from its volume', () => {
    expect(SERVICES.filter((s) => s.railwayDomain === true).map((s) => s.name)).toEqual(['uptime']);
    for (const s of SERVICES) if (s.railwayDomain === true) expect(s.publicRole, s.name).toBeNull();
    const uptime = byName.get('uptime')!;
    expect(uptime.env.DOMAIN).toBe('${{shared.PUBLIC_DOMAIN}}');
    expect(uptime.env.DATA_DIR?.startsWith(`${uptime.volume}/`)).toBe(true);
    expect([uptime.keyd, uptime.secrets.length]).toEqual([false, 0]);
    const json = JSON.parse(servicesJson()) as { services: { name: string; publicDomain: string | null }[] };
    expect(json.services.find((s) => s.name === 'uptime')?.publicDomain).toBe('railway-generated');
  });

  it('keeps volumes and in-process state on one replica', () => {
    for (const s of SERVICES) if (s.volume !== null) expect(s.singleReplica, s.name).toBe(true);
    for (const n of ['indexer', 'facilitator', 'notary', 'tab-gate-meter', 'tab-gate-notary']) expect(byName.get(n)?.singleReplica, n).toBe(true);
  });

  it('never puts a secret value in the topology, only where it comes from', () => {
    const text = servicesJson();
    expect(text).not.toMatch(/sk-ant-|"seed"|signKey|BEGIN [A-Z ]*PRIVATE KEY/);
    for (const s of SERVICES) for (const v of s.secrets) expect(allEnv(s)[v.name], `${s.name}.${v.name}`).toBeUndefined();
  });

  it('points every service at a Dockerfile that exists, and Meter and Notary at their tab-gates', async () => {
    for (const s of SERVICES) await expect(readFile(path.join(ROOT, s.dockerfile), 'utf8')).resolves.toContain('Generated by infra/railway/generate.ts');
    expect(byName.get('meter')?.env.TAB_GATE_URL).toBe('http://${{tab-gate-meter.RAILWAY_PRIVATE_DOMAIN}}:8403');
    expect(byName.get('tab-gate-meter')?.env.UPSTREAM_URL).toBe('http://${{meter.RAILWAY_PRIVATE_DOMAIN}}:8081');
    expect(byName.get('tab-gate-meter')?.env.PUBLIC_URL).toBe('https://meter.${{shared.PUBLIC_DOMAIN}}');
  });

  it("points the facilitator and the indexer at the project's one Postgres database (each keeps its tables in its own schema)", () => {
    expect(byName.get('facilitator')?.env.DATABASE_URL).toBe('${{Postgres.DATABASE_URL}}');
    expect(byName.get('indexer')?.env.DATABASE_URL).toBe('${{Postgres.DATABASE_URL}}');
    const withDatabase = SERVICES.filter((s) => s.env.DATABASE_URL !== undefined).map((s) => s.name);
    expect(withDatabase).toEqual(['facilitator', 'indexer']);
  });

  it("gives cvs a Railway health check on its monitoring port and keeps its API port for the verifier", () => {
    const cvs = byName.get('cvs');
    // cvs answers GET /health only on its monitoring address; Railway probes the path on PORT.
    expect(cvs?.healthcheckPath).toBe('/health');
    expect(cvs?.port).toBe(8001);
    expect(cvs?.env.PORT).toBe('8001');
    expect(cvs?.env.CREDENTIAL_VERIFICATION_SERVICE_MONITORING_ADDRESS).toBe('[::]:8001');
    // The API stays on 8000, reached on the private network only.
    expect(cvs?.env.CREDENTIAL_VERIFICATION_SERVICE_API_ADDRESS).toBe('[::]:8000');
    expect(cvs?.privatePorts).toEqual([8000]);
    expect(cvs?.publicRole).toBeNull();
    expect(byName.get('verifier')?.env.CVS_URL).toBe('http://${{cvs.RAILWAY_PRIVATE_DOMAIN}}:8000');
  });

  it('has Railway probe each health check on the port the service serves it on (PORT = port)', () => {
    for (const s of SERVICES) {
      expect(s.healthcheckPath, s.name).not.toBeNull();
      expect(s.env.PORT, s.name).toBe(String(s.port));
    }
  });

  it('points every private URL at a port its service listens on', () => {
    const ports = new Map(SERVICES.map((s) => [s.name, [s.port, ...(s.privatePorts ?? [])]]));
    let seen = 0;
    for (const s of SERVICES) {
      for (const [k, v] of Object.entries(allEnv(s))) {
        for (const m of v.matchAll(/http:\/\/\$\{\{([a-z0-9-]+)\.RAILWAY_PRIVATE_DOMAIN\}\}:(\d+)/g)) {
          seen++;
          expect(ports.get(m[1] ?? ''), `${s.name}.${k} -> ${m[1]}`).toContain(Number(m[2]));
        }
      }
    }
    expect(seen).toBeGreaterThan(5);
  });

  it('lets the first tier start before the agents and tab-gates exist: its variables reference only first-tier services and Postgres', () => {
    // The first deployment (README, step 5) runs before register-agents. Railway renders a reference
    // to a service that does not exist as an empty string, so the indexer's TAB_GATE_URLS would be
    // `http://:8403,http://:8403`, which its configuration rejects (Invalid URL): it would not start.
    expect([...FIRST_TIER]).toEqual(['facilitator', 'cvs', 'verifier', 'indexer', 'web']);
    const allowed = new Set([...FIRST_TIER, 'Postgres', 'shared']);
    let seen = 0;
    for (const name of FIRST_TIER) {
      const s = byName.get(name);
      expect(s, name).toBeDefined();
      for (const [k, v] of Object.entries(s?.env ?? {})) {
        for (const m of v.matchAll(/\$\{\{([A-Za-z0-9_-]+)\.[A-Za-z0-9_]+\}\}/g)) {
          seen++;
          expect(allowed.has(m[1] ?? ''), `${name}.${k} -> ${m[1]}`).toBe(true);
        }
      }
    }
    expect(seen).toBeGreaterThan(5);
  });

  it('keeps variables that wait for the agents on first-tier services only, apart from their first-deployment variables', () => {
    for (const s of SERVICES) {
      const later = Object.keys(s.envAfterAgents ?? {});
      if (later.length === 0) continue;
      expect(FIRST_TIER, s.name).toContain(s.name);
      for (const k of later) expect(s.env[k], `${s.name}.${k}`).toBeUndefined();
    }
    expect(byName.get('indexer')?.envAfterAgents?.TAB_GATE_URLS).toBe(
      'http://${{tab-gate-meter.RAILWAY_PRIVATE_DOMAIN}}:8403,http://${{tab-gate-notary.RAILWAY_PRIVATE_DOMAIN}}:8403',
    );
    const indexer = (JSON.parse(servicesJson()) as { services: { name: string; deployTier: number; variables: Record<string, string>; variablesAfterAgents: Record<string, string> }[] }).services.find((s) => s.name === 'indexer');
    expect(indexer?.deployTier).toBe(1);
    expect(indexer?.variables.TAB_GATE_URLS).toBeUndefined();
    expect(Object.keys(indexer?.variablesAfterAgents ?? {})).toEqual(['TAB_GATE_URLS']);
  });

  it('builds agent URLs on their subdomains (every Lapse agent on the lapse service)', () => {
    expect(agentBaseUrl('meter', 'opentab.example')).toBe('https://meter.opentab.example');
    expect(agentBaseUrl('lapse-2', 'opentab.example')).toBe('https://lapse.opentab.example');
    expect(agentBaseUrl('lapse-3', 'opentab.example')).toBe('https://lapse.opentab.example');
    expect(AGENT_SLUGS.map(agentRole)).toEqual(['scout', 'meter', 'notary', 'bureau', 'lapse', 'lapse', 'lapse']);
  });
});

describe('accounts that send transactions', () => {
  /** Every wallet export a service gets, with the services that get it. */
  function exportUsers(): Map<string, string[]> {
    const users = new Map<string, string[]>();
    for (const s of SERVICES) {
      for (const v of s.secrets) {
        if (v.source.kind !== 'keys-file' || !v.source.path.endsWith('.export')) continue;
        users.set(v.source.path, [...(users.get(v.source.path) ?? []), s.name]);
      }
    }
    return users;
  }

  it('give each account exactly one sending service, so no two services race for its nonce', () => {
    const users = exportUsers();
    for (const [file, services] of users) expect(services, file).toHaveLength(1);
    // ANCHOR: cvs's CCDVRA/CCDVAA anchors only; the indexer and the Bureau have accounts of their own.
    expect(users.get('ANCHOR.export')).toEqual(['cvs']);
    expect(users.get('ANCHOR_INDEX.export')).toEqual(['indexer']);
    expect(users.get('ANCHOR_DRP.export')).toEqual(['bureau']);
    expect(new Set([ACCOUNTS.ANCHOR, ACCOUNTS.ANCHOR_INDEX, ACCOUNTS.ANCHOR_DRP]).size).toBe(3);
  });

  it('name, next to each anchor key, the account it must be for (the code defaults name ANCHOR)', async () => {
    const indexer = byName.get('indexer');
    const bureau = byName.get('bureau');
    expect(indexer?.env.ANCHOR_ACCOUNT).toBe(ACCOUNTS.ANCHOR_INDEX);
    expect(bureau?.env.DRP_ANCHOR_ACCOUNT).toBe(ACCOUNTS.ANCHOR_DRP);
    const { DEFAULT_DRP_ANCHOR_ACCOUNT } = await import('../../agents/bureau/src/drp.js');
    expect(DEFAULT_DRP_ANCHOR_ACCOUNT).toBe(ACCOUNTS.ANCHOR);
    // The verifier names the account cvs sends its anchors from.
    expect(byName.get('verifier')?.env.ANCHOR_ACCOUNT).toBe(ACCOUNTS.ANCHOR);
  });

  it("keeps the indexer's daily anchor opt-in, and gives the Bureau its DRP-1 anchor key", () => {
    const anchor = byName.get('indexer')?.secrets.find((v) => v.name === 'SECRET_FILE__ANCHOR_KEY_FILE');
    expect(anchor).toMatchObject({ source: { kind: 'keys-file', path: 'ANCHOR_INDEX.export' }, required: false, optIn: true });
    const drp = byName.get('bureau')?.secrets.find((v) => v.name === 'SECRET_FILE__DRP_ANCHOR_KEY_FILE');
    expect(drp).toMatchObject({ source: { kind: 'keys-file', path: 'ANCHOR_DRP.export' }, required: true });
    expect(SERVICES.flatMap((s) => s.secrets.filter((v) => v.optIn === true).map((v) => `${s.name}.${v.name}`))).toEqual(['indexer.SECRET_FILE__ANCHOR_KEY_FILE']);
  });

  it('match the team-controlled accounts of docs/provenance.md', async () => {
    const text = await readFile(path.join(ROOT, 'docs/provenance.md'), 'utf8');
    const table = text.slice(text.indexOf('## Team-controlled accounts'), text.indexOf('\n## ', text.indexOf('## Team-controlled accounts') + 5));
    for (const [label, address] of Object.entries(ACCOUNTS)) expect(table, label).toContain(`| \`${label}\` | \`${address}\` |`);
  });
});

describe('Meter', () => {
  it("sets the per-buyer ask limit to Meter's code defaults", async () => {
    const { loadMeterEnv } = await import('../../agents/meter/src/config.js');
    const { DEFAULT_ASK_LIMIT } = await import('../../agents/meter/src/public.js');
    const defaults = loadMeterEnv({ PUBLIC_BASE_URL: 'https://meter.opentab.example', INDEXER_URL: 'http://indexer:8080', BUREAU: '<13064,0>' });
    const meter = byName.get('meter');
    expect(Number(meter?.env.ASK_LIMIT_PER_MINUTE)).toBe(defaults.ASK_LIMIT_PER_MINUTE);
    expect(Number(meter?.env.ASK_BURST)).toBe(defaults.ASK_BURST);
    expect({ perMinute: Number(meter?.env.ASK_LIMIT_PER_MINUTE), burst: Number(meter?.env.ASK_BURST) }).toEqual(DEFAULT_ASK_LIMIT);
  });
});

describe('values known after register-agents', () => {
  const registrations = new Map<AgentSlug, Registration>(
    AGENT_SLUGS.map((slug, i) => [slug, { tokenId: String(2000 + i), cardSha256: String(i).repeat(64) }]),
  );

  it('are placeholders that name their agent and field, or wait for a person (LINE_ID)', () => {
    let seen = 0;
    for (const s of SERVICES) {
      for (const [k, v] of Object.entries(allEnv(s))) {
        for (const m of v.matchAll(/<set after [^>]*>/g)) {
          seen++;
          const ok = m[0] === AFTER_LINE || AGENT_SLUGS.some((slug) => m[0] === afterRegistration(slug, 'tokenId') || m[0] === afterRegistration(slug, 'cardSha256'));
          expect(ok, `${s.name}.${k}: ${m[0]}`).toBe(true);
        }
      }
    }
    expect(seen).toBe(19);
  });

  it('resolve from the agents’ registrations, leaving out only what a person sets', () => {
    const resolved = new Map(SERVICES.map((s) => [s.name, resolveRegistrations(s.env, registrations)]));
    for (const [name, r] of resolved) {
      for (const [k, v] of Object.entries(r.env)) expect(v, `${name}.${k}`).not.toMatch(/<set after/);
      expect(r.pending, name).toEqual(name === 'scout' || name === 'lapse' || name === 'lapse-3' ? ['LINE_ID'] : []);
    }
    expect(resolved.get('tab-gate-meter')?.env.SELLER_TOKEN).toBe('2001');
    expect(resolved.get('tab-gate-notary')?.env.SELLER_TOKEN).toBe('2002');
    expect(resolved.get('notary')?.env).toMatchObject({ SELLER_TOKEN: '2002', CARD_SHA256: '2'.repeat(64) });
    expect(resolved.get('meter')?.env.CARD_SHA256).toBe('1'.repeat(64));
    expect(resolved.get('bureau')?.env.CARD_SHA256).toBe('3'.repeat(64));
    expect(resolved.get('lapse')?.env).toMatchObject({ METER_SELLER_TOKEN: '2001', AGENT_TOKEN: '2004', CARD_SHA256: '4'.repeat(64) });
    expect(resolved.get('scout')?.env).toMatchObject({ SCOUT_TOKEN: '2000', CARD_SHA256: '0'.repeat(64) });
    expect(JSON.parse(resolved.get('scout')?.env.SELLERS ?? '')).toEqual([
      { id: 'meter', origin: 'https://meter.${{shared.PUBLIC_DOMAIN}}', token: '2001', probePath: '/v1/agents?limit=1' },
      { id: 'notary', origin: 'https://notary.${{shared.PUBLIC_DOMAIN}}', token: '2002', api: 'notary', maxPricePerCallMicroCcd: '2000000' },
    ]);
    expect(resolved.get('verifier')?.env).toEqual(byName.get('verifier')?.env);
  });

  it('refuse a missing or malformed registration instead of deploying a placeholder', () => {
    const meter = byName.get('meter')?.env ?? {};
    expect(() => resolveRegistrations(meter, new Map())).toThrow(/no registration for agent meter/);
    const bad = new Map<AgentSlug, Registration>([['meter', { tokenId: '1', cardSha256: 'ABC' }]]);
    expect(() => resolveRegistrations(meter, bad)).toThrow(/cardSha256 of meter is malformed/);
    const notary = byName.get('notary')?.env ?? {};
    expect(() => resolveRegistrations(notary, new Map([['notary', { tokenId: '-1', cardSha256: 'a'.repeat(64) }]]))).toThrow(/tokenId of notary/);
  });
});

describe('generated files', () => {
  it('match what is committed (run `pnpm --dir infra generate` after changing the topology)', async () => {
    for (const [rel, content] of renderAll()) expect(await readFile(path.join(ROOT, rel), 'utf8'), rel).toBe(content);
  });

  it('start every Node service through the entrypoint as root, which drops to node', () => {
    for (const [rel, content] of renderAll()) {
      if (!rel.endsWith('Dockerfile') || rel.startsWith('infra/cvs')) continue;
      expect(content, rel).toContain('ENTRYPOINT ["node", "/repo/infra/entrypoint.mjs"]');
      expect(content, rel).toContain('pnpm install --frozen-lockfile');
      expect(content, rel).not.toMatch(/^USER /m);
      expect(content, rel).not.toMatch(/^ARG /m);
    }
  });

  it('keep every Rust target directory out of the build context, not only the workspace one', () => {
    // The verifiable build of tab_bureau writes its module and source archive under
    // contracts/tab_bureau/target; a root-only `target` pattern would copy them into every image.
    const lines = DOCKERIGNORE.split('\n');
    expect(lines).toContain('**/target');
    expect(lines).not.toContain('target');
  });

  it('pin the cvs image and its busybox to linux/amd64, the only platform the official image is published for', () => {
    // Without the pin an arm64 builder fails ("no match for platform in manifest"), and a busybox
    // of another architecture than the service binary could not run the entrypoint.
    const content = renderAll().get('infra/cvs/Dockerfile') ?? '';
    const froms = content.split('\n').filter((l) => l.startsWith('FROM '));
    expect(froms.length).toBe(2);
    for (const line of froms) expect(line).toMatch(/^FROM --platform=linux\/amd64 \S+/);
    // The pin is deliberate, so BuildKit's lint rule against constant platforms is skipped (parser directive, line 2).
    expect(content.split('\n')[1]).toBe('# check=skip=FromPlatformFlagConstDisallowed');
  });

  it('expose both cvs ports (monitoring, the health check and PORT; API) and list the private ports in services.json', () => {
    const content = renderAll().get('infra/cvs/Dockerfile') ?? '';
    expect(content).toMatch(/^EXPOSE 8001 8000$/m);
    const cvs = (JSON.parse(servicesJson()) as { services: { name: string; port: number; privatePorts: number[]; healthcheckPath: string | null }[] }).services.find((s) => s.name === 'cvs');
    expect(cvs).toMatchObject({ port: 8001, privatePorts: [8000], healthcheckPath: '/health' });
  });

  it('leave the code root-owned: the node user may write only the volume, not what root and keyd run', () => {
    // The entrypoint (root) and keyd (which holds the keys) run code from /repo. If the service's
    // user could rewrite it, a compromised service would run its code as root, or inside keyd, at
    // the next container start, and read every secret.
    for (const [rel, content] of renderAll()) {
      if (!rel.endsWith('Dockerfile') || rel.startsWith('infra/cvs')) continue;
      const chowns = content.split('\n').filter((l) => /\bchown\b/.test(l));
      expect(chowns.length, rel).toBeGreaterThan(0);
      for (const line of chowns) {
        expect(line, rel).toMatch(/chown -R node:node \/data\s*$/);
        expect(line, rel).not.toMatch(/\/repo/);
      }
    }
  });
});

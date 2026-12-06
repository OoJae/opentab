import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { METER_EXACT_PRICE_MICROCCD, METER_PRICES, meterPricesJson } from '../../agents/meter/src/prices.js';
import { NOTARY_PRICES, notaryPricesJson } from '../../agents/notary/src/prices.js';
import { BUSYBOX_IMAGE, CVS_IMAGE, DOCKERIGNORE, NODE_IMAGE, packageManagerPnpm, PNPM_VERSION, renderAll, servicesJson } from '../railway/render.js';
import {
  ACCOUNTS,
  AFTER_LINE,
  afterRegistration,
  AGENT_SLUGS,
  type AgentSlug,
  agentBaseUrl,
  agentRole,
  BUREAU_LLM_DRAFTS,
  FIRST_TIER,
  PUBLIC_ROLES,
  type RailwayService,
  type Registration,
  RESTART_POLICY,
  resolveRegistrations,
  SERVICES,
  UNASSIGNED_ROLES,
} from '../railway/topology.js';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const byName = new Map(SERVICES.map((s) => [s.name, s]));
/** Every non-secret variable a service gets, at its first deployment or once the agents exist. */
const allEnv = (s: RailwayService): Record<string, string> => ({ ...s.env, ...s.envAfterAgents });
/** Test registrations: agent i gets token 2000 + i. */
const TEST_REGISTRATIONS = new Map<AgentSlug, Registration>(AGENT_SLUGS.map((slug, i) => [slug, { tokenId: String(2000 + i), cardSha256: String(i).repeat(64) }]));
/**
 * A service's variables as Railway renders them on a test project: registrations filled, references
 * replaced (`${{shared.PUBLIC_DOMAIN}}` by opentab.example, `${{shared.BUREAU}}` by <13064,0>, a
 * private domain by `<service>.railway.internal`), and `extra` (what a person sets) added.
 */
function rendered(name: string, extra: Record<string, string> = {}): Record<string, string> {
  const { env } = resolveRegistrations(byName.get(name)?.env ?? {}, TEST_REGISTRATIONS);
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries({ ...env, ...extra })) {
    out[k] = v
      .replaceAll('${{shared.PUBLIC_DOMAIN}}', 'opentab.example')
      .replaceAll('${{shared.BUREAU}}', '<13064,0>')
      .replace(/\$\{\{([a-z0-9-]+)\.RAILWAY_PRIVATE_DOMAIN\}\}/g, '$1.railway.internal');
  }
  return out;
}

describe('topology', () => {
  it("gives each tab-gate the seller's exported price table", () => {
    expect(byName.get('tab-gate-meter')?.env.PRICES).toBe(meterPricesJson());
    expect(byName.get('tab-gate-notary')?.env.PRICES).toBe(notaryPricesJson());
    expect(JSON.parse(byName.get('tab-gate-meter')?.env.PRICES ?? '')).toEqual(METER_PRICES);
    expect(JSON.parse(byName.get('tab-gate-notary')?.env.PRICES ?? '')).toEqual(NOTARY_PRICES);
  });

  it("offers x402 exact on Meter's gate at Meter's exact price, and tabs only on Notary's", () => {
    expect(byName.get('tab-gate-meter')?.env.EXACT_PRICE_MICROCCD).toBe(METER_EXACT_PRICE_MICROCCD.toString());
    expect(byName.get('tab-gate-meter')?.env.EXACT_PRICE_MICROCCD).toBe('30000000');
    expect(byName.get('tab-gate-notary')?.env).not.toHaveProperty('EXACT_PRICE_MICROCCD');
  });

  it('runs the handshake checks on both gates and in both buyers, counting clients by the address the edge forwards', () => {
    for (const gate of ['tab-gate-meter', 'tab-gate-notary']) {
      const env = allEnv(byName.get(gate)!);
      // Private behind the agent's edge: the socket address is always the edge's.
      expect(byName.get(gate)?.publicRole, gate).toBeNull();
      expect(env.TRUST_PROXY, gate).toBe('railway');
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
    expect(expected).toBe('ab406c91f7f46490222bea01101c9d0cc7185f01052bf08499300f263907d96d');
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
    // No key: its one secret is the optional alert webhook, which a person sets.
    expect(uptime.keyd).toBe(false);
    expect(uptime.secrets.map((v) => [v.name, v.source.kind, v.required])).toEqual([['ALERT_WEBHOOK', 'manual', false]]);
    const json = JSON.parse(servicesJson()) as { services: { name: string; publicDomain: string | null }[] };
    expect(json.services.find((s) => s.name === 'uptime')?.publicDomain).toBe('railway-generated');
  });

  it('keeps volumes and in-process state on one replica', () => {
    for (const s of SERVICES) if (s.volume !== null) expect(s.singleReplica, s.name).toBe(true);
    // Meter: its per-buyer ask limit and cache are in process memory.
    for (const n of ['indexer', 'facilitator', 'notary', 'meter', 'tab-gate-meter', 'tab-gate-notary']) expect(byName.get(n)?.singleReplica, n).toBe(true);
    const json = JSON.parse(servicesJson()) as { services: { name: string; replicas: number | string }[] };
    expect(json.services.find((s) => s.name === 'meter')?.replicas).toBe(1);
  });

  it('restarts every service whenever it exits (ALWAYS), not at most 10 times (ON_FAILURE)', () => {
    // Railway probes the health check only while a deployment goes live; ON_FAILURE stops after its
    // retry limit and leaves the service down.
    expect(RESTART_POLICY).toBe('ALWAYS');
    const json = JSON.parse(servicesJson()) as { services: { name: string; restartPolicyType: string }[] };
    expect(json.services).toHaveLength(SERVICES.length);
    for (const s of json.services) expect(s.restartPolicyType, s.name).toBe('ALWAYS');
  });

  it("declares Scout's production settings, so a Scout rebuilt from the topology settles and runs as the live one", async () => {
    // The live variables on 29 Nov 2026 (names and non-secret values). Without RUN_EVERY_MS and
    // TAB_LIMIT_MICROCCD a rebuilt Scout would not run on schedule and would ask for 500 CCD tabs.
    expect(byName.get('scout')?.env).toMatchObject({
      ANCHOR_REPORTS: '1',
      MAX_AGENTS: '5000',
      MAX_PAID_CALLS: '4000',
      PLANNER_MAX_TURNS: '60',
      RUN_EVERY_MS: '604800000',
      TAB_CYCLE_MS: '1800000',
      TAB_LIMIT_MICROCCD: '20000000',
      SETTLE_EVERY_MS: '15000',
      RUN_ON_START: 'off',
      HANDSHAKE_BINDING: 'auto',
      OUTPUT_DIR: '/data/scout',
      KEYD_STATE_DIR: '/data/keyd-state',
      LINE_ID: AFTER_LINE,
    });
    // Scout's own configuration accepts them (the line id is what a person sets: 3 in production).
    const { loadRunEnv, loadServiceEnv } = await import('../../agents/scout/src/config.js');
    const env = rendered('scout', { LINE_ID: '3' });
    const run = loadRunEnv(env);
    expect([run.MAX_AGENTS, run.MAX_PAID_CALLS, run.PLANNER_MAX_TURNS, run.TAB_CYCLE_MS, run.TAB_LIMIT_MICROCCD, run.ANCHOR_REPORTS]).toEqual([5000, 4000, 60, 1_800_000, 20_000_000n, '1']);
    expect(run.SELLERS.map((s) => [s.id, s.token])).toEqual([
      ['meter', 2001n],
      ['notary', 2002n],
    ]);
    const service = loadServiceEnv(env);
    expect([service.RUN_EVERY_MS, service.RUN_ON_START, service.SETTLE_EVERY_MS, service.LINE_ID]).toEqual([604_800_000, 'off', 15_000, 3n]);
  });

  it('declares the AAuth variables by name only, so AAuth is off as deployed, and each service accepts them once set', async () => {
    const GATE = ['AAUTH_ISSUERS', 'AAUTH_AUTHORITY'];
    const SCOUT = ['AAUTH_PROVIDER', 'AAUTH_BADGE', 'KEYD_AAUTH_AUTHORITIES'];
    const json = JSON.parse(servicesJson()) as { services: { name: string; operatorVariables: { name: string }[] }[] };
    for (const [name, names] of [['tab-gate-meter', GATE], ['tab-gate-notary', GATE], ['scout', SCOUT]] as const) {
      expect(Object.keys(byName.get(name)?.operatorEnv ?? {})).toEqual(names);
      for (const n of names) expect(allEnv(byName.get(name)!)[n], `${name}.${n}`).toBeUndefined();
      expect(json.services.find((s) => s.name === name)?.operatorVariables.map((v) => v.name)).toEqual(names);
    }
    const provider = 'https://aauth-testnet.agentcards.site';
    // The gate: on with AAUTH_ISSUERS alone, buyers signing for its public host.
    const { loadEnv: loadGateEnv } = await import('../../services/tab-gate/src/config.js');
    expect(loadGateEnv(rendered('tab-gate-meter')).aauth).toBeNull();
    expect(loadGateEnv(rendered('tab-gate-meter', { AAUTH_ISSUERS: provider })).aauth).toEqual({ issuers: [provider], authority: 'meter.opentab.example' });
    // Scout and its keyd: the provider, and the hosts keyd signs AAuth requests for.
    const { loadRunEnv } = await import('../../agents/scout/src/config.js');
    expect(loadRunEnv(rendered('scout', { LINE_ID: '3' })).AAUTH_PROVIDER).toBeUndefined();
    expect(loadRunEnv(rendered('scout', { LINE_ID: '3', AAUTH_PROVIDER: provider })).AAUTH_PROVIDER).toBe(provider);
    const { daemonConfigFromEnv } = await import('../../packages/keyd/src/daemon.js');
    const keyd = { KEYD_BUREAU: '<13064,0>', KEYD_KEY_DIR: '/run/secrets/keyd', KEYD_STATE_DIR: '/data/keyd-state' };
    expect(daemonConfigFromEnv(keyd).aauthAuthorities ?? []).toEqual([]);
    expect(daemonConfigFromEnv({ ...keyd, KEYD_AAUTH_AUTHORITIES: 'aauth-testnet.agentcards.site,meter.opentab.example,notary.opentab.example' }).aauthAuthorities).toEqual([
      'aauth-testnet.agentcards.site',
      'meter.opentab.example',
      'notary.opentab.example',
    ]);
  });

  it("declares Lapse-1's and Lapse-3's drill settings, so a Lapse rebuilt from the topology proposes the tabs the live one does", async () => {
    // Without TAB_LIMIT_MICROCCD a rebuilt Lapse-1 would propose the code's 200 CCD default.
    expect(byName.get('lapse')?.env).toMatchObject({ TAB_LIMIT_MICROCCD: '10000000', SWITCH_AFTER_CALLS: '6', RUN_ON_START: 'off' });
    expect(byName.get('lapse-3')?.env).toMatchObject({ TAB_LIMIT_MICROCCD: '1000000', RUN_ON_START: 'off' });
    // DRILL_ID changes with every drill: a person sets it (lapse-drill.md), the topology only names it.
    expect(Object.keys(byName.get('lapse')?.operatorEnv ?? {})).toEqual(['DRILL_ID']);
    expect(allEnv(byName.get('lapse')!).DRILL_ID).toBeUndefined();
    const json = JSON.parse(servicesJson()) as { services: { name: string; operatorVariables: { name: string }[] }[] };
    expect(json.services.find((s) => s.name === 'lapse')?.operatorVariables.map((v) => v.name)).toEqual(['DRILL_ID']);
    // Lapse's own drill configuration accepts them, with what the entrypoint and a person add.
    const { loadDrillConfig } = await import('../../agents/lapse/src/config.js');
    const person = { KEYD_SOCKET: '/run/opentab-keyd/keyd.sock', WALLET_KEY_FILE: '/run/secrets/WALLET_KEY_FILE', METER_SELLER_TOKEN: '1494', ANTHROPIC_API_KEY: 'TEST-ONLY' };
    const run = loadDrillConfig(rendered('lapse', { ...person, LINE_ID: '4', DRILL_ID: '2026-12-01' }), 'run');
    expect([run.tabLimit, run.switchAfterCalls, run.drillId]).toEqual([10_000_000n, 6, '2026-12-01']);
    const probe = loadDrillConfig(rendered('lapse-3', { ...person, LINE_ID: '5' }), 'probe');
    expect(probe.tabLimit).toBe(1_000_000n);
  });

  it('gives the Bureau the Claude API key only while its drafts are on, and matches production (on, 10 an hour)', async () => {
    const bureau = byName.get('bureau')!;
    expect(BUREAU_LLM_DRAFTS).toBe('on');
    expect(bureau.env).toMatchObject({ LLM_DRAFTS: 'on', DRAFTS_PER_HOUR: '10' });
    const key = bureau.secrets.filter((v) => v.name === 'ANTHROPIC_API_KEY');
    expect(key.length).toBe(bureau.env.LLM_DRAFTS === 'on' ? 1 : 0);
    // On, the Bureau refuses to start without it, so the key is required.
    expect(key[0]?.required).toBe(true);
    const { loadBureauConfig } = await import('../../agents/bureau/src/config.js');
    expect(() => loadBureauConfig(rendered('bureau'))).toThrow(/ANTHROPIC_API_KEY/);
    const config = loadBureauConfig(rendered('bureau', { ANTHROPIC_API_KEY: 'TEST-ONLY' }));
    expect([config.anthropicApiKey, config.draftsPerHour]).toEqual(['TEST-ONLY', 10]);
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
      // One build argument only, the commit (no secret is ever a build argument).
      expect(content.match(/^ARG .*$/gm), rel).toEqual(['ARG OPENTAB_COMMIT=']);
    }
  });

  it('bake the commit they are built from into OPENTAB_COMMIT, after the install so it does not bust its cache', () => {
    for (const [rel, content] of renderAll()) {
      if (!rel.endsWith('Dockerfile') || rel.startsWith('infra/cvs')) continue;
      const lines = content.split('\n');
      const arg = lines.indexOf('ARG OPENTAB_COMMIT=');
      expect(lines[arg + 1], rel).toBe('ENV OPENTAB_COMMIT=$OPENTAB_COMMIT');
      expect(arg, rel).toBeGreaterThan(lines.findIndex((l) => l.startsWith('RUN pnpm install')));
    }
  });

  it('pin every base image by tag and sha256 digest, Node at the 26.13.1 LTS security release', () => {
    // A tag can move: busybox 1.37.0-musl, which decodes the ANCHOR export, was re-pushed on 30 Oct 2026.
    const pinned = /^[a-z0-9./-]+:[A-Za-z0-9._-]+@sha256:[0-9a-f]{64}$/;
    for (const image of [NODE_IMAGE, CVS_IMAGE, BUSYBOX_IMAGE]) expect(image).toMatch(pinned);
    expect(NODE_IMAGE.startsWith('node:26.13.1-bookworm-slim@')).toBe(true);
    let froms = 0;
    for (const [rel, content] of renderAll()) {
      for (const line of content.split('\n').filter((l) => l.startsWith('FROM '))) {
        froms++;
        const image = line.replace(/^FROM (--platform=\S+ )?/, '').replace(/ AS \S+$/, '');
        expect(image, rel).toMatch(pinned);
        expect([NODE_IMAGE, CVS_IMAGE, BUSYBOX_IMAGE], rel).toContain(image);
      }
    }
    // One FROM per Dockerfile, and the cvs image's busybox stage.
    expect(froms).toBe(new Set(SERVICES.map((s) => s.dockerfile)).size + 1);
  });

  it("install the pnpm the root package.json's packageManager names", async () => {
    const pkg = await readFile(path.join(ROOT, 'package.json'), 'utf8');
    expect(PNPM_VERSION).toBe(packageManagerPnpm(pkg));
    for (const [rel, content] of renderAll()) {
      if (rel.endsWith('Dockerfile') && !rel.startsWith('infra/cvs')) expect(content, rel).toContain(`RUN npm install --global pnpm@${PNPM_VERSION}\n`);
    }
    expect(packageManagerPnpm('{"packageManager":"pnpm@11.29.0"}')).toBe('11.29.0');
    expect(packageManagerPnpm(`{"packageManager":"pnpm@11.29.0+sha512.${'ab'.repeat(64)}"}`)).toBe('11.29.0');
    expect(() => packageManagerPnpm('{"packageManager":"npm@11.1.0"}')).toThrow(/packageManager/);
    expect(() => packageManagerPnpm('{}')).toThrow(/packageManager/);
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

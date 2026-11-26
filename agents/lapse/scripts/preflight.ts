/**
 * Read-only preflight of the STAGED refusal drill (docs/runbooks/lapse-drill.md): whether the next
 * step can run.
 *
 *   rtk proxy pnpm --dir agents/lapse preflight [--phase start|probe|cured] [--drill-id <id>]
 *       [--lapse3-line <id>] [--lapse1-line 4] [--lapse1-tab-limit 10000000] [--lapse3-tab-limit 1000000] [--json]
 *
 * It sends nothing but testnet node reads (tab_bureau, CIS-8004 and CIS-8 views; account info for
 * the owner's credentials) and HTTPS GETs: Lapse-1's public status page, Meter's 402 offer (an
 * unpaid GET, nothing is charged) and, in phase start, Lapse-1's card for its badge. No key is
 * loaded. `--drill-id` is the DRILL_ID the operator is about to set on `lapse`; without
 * `--lapse3-line` the newest Active line of Lapse-3 is used. Exit code 1 when a check fails.
 */
import { parseArgs } from 'node:util';
import { GrpcClientChain, PAYMENT_REQUIRED_HEADER, parsePaymentRequired } from '@opentab/client';
import { registryAdapters } from '@opentab/handshake';
import { createTestnetGrpcClient } from '@opentab/registry';
import deployment from '../../../docs/deployments/testnet.json' with { type: 'json' };
import { DRILL_PHASES, drillChecks, DrillIdSchema, type DrillPhase, type DrillReads, gatherDrillFacts, PROBE_MAX_TAB_LIMIT_MICROCCD, STAGED_NOTICE } from '../src/index.js';

const U64 = /^(0|[1-9][0-9]{0,19})$/;
const { values: args } = parseArgs({
  options: {
    phase: { type: 'string', default: 'start' },
    'drill-id': { type: 'string' },
    'lapse1-line': { type: 'string', default: '4' },
    'lapse3-line': { type: 'string' },
    // `TAB_LIMIT_MICROCCD` on `lapse` (10 CCD since 25 Nov); Lapse-3's probe proposes at most 1 CCD.
    'lapse1-tab-limit': { type: 'string', default: '10000000' },
    'lapse3-tab-limit': { type: 'string', default: PROBE_MAX_TAB_LIMIT_MICROCCD.toString() },
    'cycle-ms': { type: 'string', default: '120000' },
    'max-lanes': { type: 'string', default: '4' },
    domain: { type: 'string', default: 'useopentab.com' },
    json: { type: 'boolean', default: false },
  },
});

function fail(message: string): never {
  process.stderr.write(`preflight: ${message}\n`);
  process.exit(2);
}
function u64(name: string, value: string | undefined): bigint {
  if (value === undefined || !U64.test(value)) fail(`--${name} must be a u64 decimal`);
  return BigInt(value);
}
function tokenOf(slug: string): bigint {
  const a = deployment.agents.find((x) => x.slug === slug);
  if (a === undefined) fail(`docs/deployments/testnet.json lists no ${slug}`);
  return BigInt(a.tokenId);
}

const phase = args.phase as DrillPhase;
if (!DRILL_PHASES.includes(phase)) fail(`--phase must be one of ${DRILL_PHASES.join(', ')}`);
const drillId = args['drill-id'] === undefined ? null : DrillIdSchema.safeParse(args['drill-id']).data ?? fail('--drill-id: letters, digits, ".", "_" or "-", at most 64');
if (!/^[a-z0-9.-]{1,253}$/.test(args.domain)) fail('--domain must be a host name');
const bureau = { index: BigInt(deployment.instance.index), subindex: BigInt(deployment.instance.subindex) };
const meterToken = tokenOf('meter');
const lapse1Token = tokenOf('lapse-1');
const statusUrl = `https://lapse.${args.domain}/v1/status`;
// Lapse-1's first menu URL: the offer it opens its tab on.
const offerUrl = `https://meter.${args.domain}/v1/agents/${lapse1Token}`;

async function getJson(url: string): Promise<unknown> {
  const res = await fetch(url, { headers: { accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`${url} answered ${res.status}`);
  return res.json();
}

/** Meter's per-call price from the 402 of an unpaid GET (nothing is charged). */
async function meterPricePerCall(): Promise<bigint> {
  const res = await fetch(offerUrl, { headers: { accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(15_000) });
  await res.body?.cancel().catch(() => undefined);
  const header = res.headers.get(PAYMENT_REQUIRED_HEADER);
  if (res.status !== 402 || header === null) throw new Error(`${offerUrl} answered ${res.status} without ${PAYMENT_REQUIRED_HEADER}`);
  const { batch } = parsePaymentRequired(header);
  if (batch === null) throw new Error(`${offerUrl} offers no ccd-tab/v1 tab`);
  if (batch.sellerToken !== meterToken) throw new Error(`the offer names seller ${batch.sellerToken}, not Meter ${meterToken}`);
  return batch.maxPricePerCall;
}

async function main(): Promise<boolean> {
  const client = createTestnetGrpcClient();
  const adapters = registryAdapters({ client, bureau });
  const tabs = new GrpcClientChain(client, { bureau });
  const reads: DrillReads = {
    lineOf: (id) => adapters.chain.lineOf(id),
    tabOf: (id) => tabs.tabOf(id),
    sellerOf: (token) => adapters.chain.sellerOf(token),
    standingOf: (key) => adapters.chain.standingOf(key),
    agentOf: (token) => adapters.chain.agentOf(token),
    ownerOfKey: (key) => adapters.chain.ownerOfKey(key),
    registryModulesOk: () => adapters.chain.registryModulesOk(),
    lapse1Status: () => getJson(statusUrl),
    meterPricePerCall,
    credentialExpiries: (account) => adapters.credentials.credentialExpiries(account),
    verifyBadge: (token) => adapters.badges.verifyBadge(token),
  };
  const facts = await gatherDrillFacts(reads, {
    phase,
    nowMs: Date.now(),
    meterToken,
    lapse1Token,
    lapse1LineId: u64('lapse1-line', args['lapse1-line']),
    lapse3Token: tokenOf('lapse-3'),
    lapse3LineId: args['lapse3-line'] === undefined ? null : u64('lapse3-line', args['lapse3-line']),
    nextDrillId: drillId,
    lapse1TabLimit: u64('lapse1-tab-limit', args['lapse1-tab-limit']),
    lapse3TabLimit: u64('lapse3-tab-limit', args['lapse3-tab-limit']),
    cycleMs: u64('cycle-ms', args['cycle-ms']),
    maxLanes: Number(u64('max-lanes', args['max-lanes'])),
  });
  const checks = drillChecks(phase, facts);
  const ok = checks.every((c) => c.ok);
  if (args.json) {
    process.stdout.write(`${JSON.stringify({ staged: true, label: STAGED_NOTICE, phase, ok, lapse3LineId: facts.lapse3?.lineId.toString() ?? null, checks }, null, 2)}\n`);
    return ok;
  }
  const lines = [
    `STAGED refusal drill preflight, phase ${phase}, bureau <${bureau.index},${bureau.subindex}>, ${new Date(facts.nowMs).toISOString()} (read-only)`,
    `Lapse-1 ${lapse1Token} on line ${facts.lapse1.lineId}; Lapse-3 ${tokenOf('lapse-3')} on ${facts.lapse3 === null ? 'no line' : `line ${facts.lapse3.lineId}`}; Meter ${meterToken}`,
    '',
    ...checks.map((c) => `  ${c.ok ? 'ok  ' : 'FAIL'} ${c.id}: ${c.detail}`),
    '',
    ok ? `phase ${phase}: every check passes` : `phase ${phase}: ${checks.filter((c) => !c.ok).length} check(s) fail; do not go on`,
  ];
  process.stdout.write(`${lines.join('\n')}\n`);
  return ok;
}

// Exit explicitly: the gRPC channel would keep the process alive.
main().then(
  (ok) => process.exit(ok ? 0 : 1),
  (e: unknown) => {
    process.stderr.write(`preflight: ${e instanceof Error ? e.message : String(e)}\n`);
    process.exit(1);
  },
);

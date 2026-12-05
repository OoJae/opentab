/**
 * `opentab notary repair <badge> [--host-at <url>] [--out <file>]`: a probe of the Notary API
 * (`POST {OPENTAB_NOTARY_URL}/v1/repair {token, hostAt?}`, agents/notary). The repair is a paid x402
 * `exact` call and this command cannot pay, so against a paid Notary it stops at the 402 and reports
 * the price, for a paying agent (@opentab/client payExact) to make the call. When a Notary answers
 * with a repaired Agent Card (one run without payment, or a recorded answer), it re-checks what came
 * back instead of trusting it: the bytes hash to the stated SHA-256, the card is A2A v1.0, its badge
 * block passes for the agent as it is on chain (owner and agent wallet from agentOf), and the
 * setAgentURI parameter, decoded, pins exactly this agent, the URI to host the card at (`--host-at`
 * when given) and the card's hash. Only a parameter that passes is printed for the owner to sign.
 * Also prints the field diff and the hosting steps; `--out` writes the exact bytes to host.
 */
import { fromHex, toHex } from '@opentab/codec';
import { BADGE_EXTENSION_URI, parseAgentBadge } from '@opentab/registry';
import { agentCardSchema, badgeExtensionSchema, badgeIssues, decodeSetAgentUriParams, registrationSchema, sha256Hex } from '@opentab/onboard';
import { z } from 'zod';
import { setVariable } from '../config.js';
import { CliError } from '../errors.js';
import { type Report, ReportBuilder } from '../report.js';
import type { CommandEnv } from './env.js';

const MAX_ANSWER = 256 * 1024;

/** The Notary repair answer (`RepairResult` of agents/notary; the fields this command reads). */
export const repairAnswerSchema = z
  .object({
    token: z.string().regex(/^(0|[1-9][0-9]{0,19})$/),
    card: z.object({ sha256: z.string().regex(/^[0-9a-f]{64}$/), utf8: z.string().max(65_536) }).loose(),
    changes: z
      .object({
        diff: z.array(z.object({ path: z.string().max(512), op: z.enum(['add', 'remove', 'replace']), before: z.unknown().optional(), after: z.unknown().optional() }).loose()).max(500),
        unfixable: z.array(z.string().max(500)).max(64),
      })
      .loose(),
    hosting: z.object({ agentUri: z.string().max(2048), steps: z.array(z.string().max(2000)).max(32) }).loose(),
    setAgentUri: z.object({ parameterHex: z.string().regex(/^([0-9a-f]{2})+$/).max(8192) }).loose(),
  })
  .loose();

/** The price a 402 asks for, from its x402 `PAYMENT-REQUIRED` header (base64 JSON), when readable. */
function askedPrice(header: string | null): string | null {
  if (header === null || header.length > 16_384) return null;
  try {
    const json = JSON.parse(Buffer.from(header, 'base64').toString('utf8')) as { accepts?: { amount?: unknown }[] };
    const amount = json.accepts?.[0]?.amount;
    return typeof amount === 'string' && /^[0-9]{1,20}$/.test(amount) ? ccdText(BigInt(amount)) : null;
  } catch {
    return null;
  }
}

function ccdText(micro: bigint): string {
  const whole = micro / 1_000_000n;
  const frac = (micro % 1_000_000n).toString().padStart(6, '0').replace(/0+$/, '');
  return `${whole}${frac === '' ? '' : `.${frac}`} CCD`;
}

export async function notaryRepair(env: CommandEnv, a: { badge: string; out: string | null; hostAt?: string | null }): Promise<Report> {
  const base = env.config.notaryUrl;
  if (base === null) throw new CliError('usage', `${setVariable(env.io.env, 'OPENTAB_NOTARY_URL')}: the Notary API`);
  let tokenId: bigint;
  try {
    tokenId = parseAgentBadge(a.badge);
  } catch {
    throw new CliError('usage', `${a.badge} is not a testnet CIS-8004 badge`);
  }
  const rb = new ReportBuilder(`notary repair ${a.badge}`);
  const res = await env.io.fetch(`${base}/v1/repair`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ token: tokenId.toString(), ...(a.hostAt === undefined || a.hostAt === null ? {} : { hostAt: a.hostAt }) }),
    redirect: 'error',
    signal: AbortSignal.timeout(30_000),
  });
  if (res.status === 402) {
    const price = askedPrice(res.headers.get('PAYMENT-REQUIRED'));
    rb.check('repair answered', false, `the Notary API asks for an x402 exact payment${price === null ? '' : ` of ${price}`}; this command is a probe and cannot pay: call it from a paying agent (@opentab/client payExact). The free lint (POST /v1/lint) needs no payment`);
    return rb.build();
  }
  const text = await res.text();
  if (!rb.check('repair answered', res.ok && text.length <= MAX_ANSWER, `HTTP ${res.status}`)) return rb.build();
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    rb.check('answer is JSON', false);
    return rb.build();
  }
  const parsed = repairAnswerSchema.safeParse(json);
  if (!rb.check('answer has a card and its hash', parsed.success) || !parsed.success) return rb.build();
  const answer = parsed.data;
  const bytes = new TextEncoder().encode(answer.card.utf8);
  rb.check('repair is for this agent', answer.token === tokenId.toString(), answer.token);
  rb.check('card bytes hash to the stated SHA-256', sha256Hex(bytes) === answer.card.sha256, answer.card.sha256);
  let card: unknown = null;
  try {
    card = JSON.parse(answer.card.utf8);
  } catch {
    rb.check('card is JSON', false);
  }
  const a2a = agentCardSchema.safeParse(card);
  rb.check('card is an A2A v1.0 AgentCard', a2a.success);
  const agent = await (await env.onboardChain()).agentOf(tokenId);
  if (rb.check('agent exists on chain and is Active', agent?.status === 'Active') && agent !== null && a2a.success) {
    const ext = badgeExtensionSchema.safeParse(a2a.data.capabilities.extensions?.find((e) => e.uri === BADGE_EXTENSION_URI));
    const regs = z.array(registrationSchema).safeParse(a2a.data.registrations ?? []);
    if (rb.check('card carries a well-formed badge', ext.success && regs.success) && ext.success && regs.success) {
      if (agent.agentWallet === null) rb.check('agent has an agentWallet', false, 'set one before the badge (setAgentWallet)');
      else {
        const issues = badgeIssues({ extension: ext.data, registrations: regs.data }, { tokenId, owner: agent.ownerAccount, agentWallet: agent.agentWallet });
        rb.check('badge passes for the on-chain owner and agent wallet', issues.length === 0, issues.join('; '));
      }
    }
  }
  if (a.hostAt !== undefined && a.hostAt !== null) rb.check('hosting URI is the one --host-at asked for', answer.hosting.agentUri === a.hostAt, answer.hosting.agentUri);
  // The owner signs this parameter: it must pin this agent, the URI the card is to be hosted at and
  // the hash of the card just checked, or a wrong Notary could have another card pinned.
  let pin: ReturnType<typeof decodeSetAgentUriParams> | null = null;
  try {
    pin = decodeSetAgentUriParams(fromHex(answer.setAgentUri.parameterHex));
  } catch (err) {
    rb.check('setAgentURI parameter decodes', false, err instanceof Error ? err.message : String(err));
  }
  if (pin !== null) {
    const hash = pin.metadataHash === null ? null : toHex(pin.metadataHash);
    rb.check(
      'setAgentURI parameter pins this agent, the hosting URI and the card’s hash',
      pin.tokenId === tokenId && pin.agentUri === answer.hosting.agentUri && hash === answer.card.sha256 && sha256Hex(bytes) === answer.card.sha256,
      `token ${pin.tokenId}, agent_uri ${pin.agentUri ?? 'none'}, metadata_hash ${hash ?? 'none'}`,
    );
  }
  for (const d of answer.changes.diff) rb.fact(`${d.op} ${d.path}`, `${JSON.stringify(d.before ?? null)} → ${JSON.stringify(d.after ?? null)}`);
  for (const u of answer.changes.unfixable) rb.fact('not fixable here', u);
  rb.fact('host the card at', answer.hosting.agentUri);
  answer.hosting.steps.forEach((step, i) => rb.fact(`hosting step ${i + 1}`, step));
  // Printed for signing, and the card written for hosting, only when everything above passed.
  if (rb.failed) {
    rb.fact('setAgentURI parameter', 'not shown: a check above failed, so it is not safe to sign');
    if (a.out !== null) rb.fact('card not written', `${a.out}: a check above failed`);
    return rb.build();
  }
  rb.fact('setAgentURI parameter (owner signs)', answer.setAgentUri.parameterHex);
  if (a.out !== null) {
    await env.io.writeFile(a.out, bytes);
    rb.fact('card written to', `${a.out} (host these exact bytes, then pin them with setAgentURI)`);
  }
  return rb.build();
}

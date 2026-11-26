/**
 * The committed agent cards (`infra/cards/<role>/<sha256>.json`) are the bytes each agent pinned on
 * chain with `setAgentURI`, and an agent serves them only after checking that every file in its
 * `CARDS_DIR` hashes to its name (agent-kit's `loadCardSet`): one changed byte would stop the agent
 * at start and break its pin. So CI checks, with no network: every card hashes to its name, parses
 * as an A2A card whose own URLs are on its role's subdomain, and loads as the agent loads it; and
 * every `CARDS_DIR` and `CARD_SHA256` of the deployment (topology.ts and the generated
 * services.json) names committed cards of the service's role. A CI checkout holds exactly the
 * committed files, so a card that is only on someone's disk fails there. A card that carries
 * signatures (spec §2.12) must have every one verify over it with the key its kid names, a
 * `ccdtab` key in testnet CIS-8 `<12801,0>` (whether that key is bound to the agent's owner is
 * `opentab verify agents`' check: it needs the chain); a signature that names no CIS-8 key, which
 * verifiers do not hold against a card, is still a mistake in our own.
 */
import { createHash } from 'node:crypto';
import { cp, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CCD_TAB_EXTENSION_URI, MAX_CARD_BYTES, parseAgentCard } from '../../packages/agent-kit/src/a2a/card.js';
import { loadCardSet } from '../../packages/agent-kit/src/a2a/cardSet.js';
import { checkCardSignatures, describeForeignEntry } from '../../packages/registry/src/cardSignature.js';
import { afterRegistration, AGENT_SLUGS, agentRole, type PublicRole, SERVICES } from '../railway/topology.js';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const CARDS = path.join(ROOT, 'infra', 'cards');
/** Where the image holds the repository: topology's `CARDS_DIR` values are under it. */
const IMAGE_ROOT = '/repo';
/** The names loadCardSet serves; it skips any other file, which would sit here unserved. */
const CARD_NAME = /^([0-9a-f]{64})\.json$/;
const HEX64 = /^[0-9a-f]{64}$/;
const AGENT_ROLES: ReadonlySet<PublicRole> = new Set(AGENT_SLUGS.map(agentRole));
/** A directory's entries, less hidden ones (`.DS_Store` and the like are git-ignored and never served). */
const visible = async (dir: string): Promise<string[]> => (await readdir(dir)).filter((n) => !n.startsWith('.')).sort();

/** Every string in a JSON value that reads as an http(s) URL. */
function urlsIn(value: unknown): URL[] {
  if (typeof value === 'string') return URL.canParse(value) && /^https?:/.test(value) ? [new URL(value)] : [];
  if (Array.isArray(value)) return value.flatMap(urlsIn);
  if (typeof value === 'object' && value !== null) return Object.values(value).flatMap(urlsIn);
  return [];
}

/**
 * What is wrong with the cards in `dir` for `role`, one line each (empty when nothing is): a name
 * the agents do not serve, bytes that do not hash to the name, an oversized or invalid card, or a
 * URL of the card's own domain on another role's subdomain (the card was filed under the wrong role).
 */
async function cardProblems(dir: string, role: PublicRole): Promise<string[]> {
  const problems: string[] = [];
  const names = await visible(dir);
  if (names.length === 0) problems.push(`${role}/ holds no card`);
  for (const name of names) {
    const where = `${role}/${name}`;
    const m = CARD_NAME.exec(name);
    if (m === null) {
      problems.push(`${where}: not <sha256>.json, so no agent serves it`);
      continue;
    }
    const bytes = new Uint8Array(await readFile(path.join(dir, name)));
    const sha = createHash('sha256').update(bytes).digest('hex');
    if (sha !== m[1]) problems.push(`${where}: its bytes hash to ${sha}`);
    if (bytes.length > MAX_CARD_BYTES) problems.push(`${where}: ${bytes.length} bytes, over ${MAX_CARD_BYTES}`);
    const parsed = parseAgentCard(bytes);
    if (!parsed.ok) {
      problems.push(`${where}: not an A2A card (${parsed.issues.join('; ')})`);
      continue;
    }
    const scan = checkCardSignatures(parsed.card);
    if (scan.status === 'signed') {
      for (const p of scan.problems) problems.push(`${where}: signature ${p.index}: ${p.code} (${p.message})`);
    }
    // Our agents sign with their own CIS-8 keys only: a signature by another key here is a mistake.
    if (scan.status !== 'unsigned') {
      for (const f of scan.foreign) problems.push(`${where}: ${describeForeignEntry(f)} names no CIS-8 key`);
    }
    // The card's own domain is its A2A endpoint's apex; each URL on that domain names this role.
    const own = parsed.card.supportedInterfaces.map((i) => new URL(i.url).hostname);
    const apexes = new Set(own.map((h) => h.slice(h.indexOf('.') + 1)));
    for (const url of urlsIn(parsed.card)) {
      const [label, ...rest] = url.hostname.split('.');
      if (apexes.has(rest.join('.')) && label !== role) problems.push(`${where}: ${url.href} is not on ${role}.${rest.join('.')}`);
    }
  }
  return problems;
}

/**
 * What is wrong with a service's card variables. `CARDS_DIR` must be an agent role's
 * `infra/cards/<role>` in the image: the service's own, when it has a public role (a private agent
 * such as Lapse-3 loads its card from the directory of the role that serves it publicly). And
 * `CARD_SHA256` must be a committed card there, or the placeholder register-agents fills with the
 * card an agent of that role pinned.
 */
async function cardVariableProblems(service: string, publicRole: PublicRole | null, vars: Readonly<Record<string, string>>): Promise<string[]> {
  const dir = vars['CARDS_DIR'];
  const sha = vars['CARD_SHA256'];
  if (dir === undefined && sha === undefined) return [];
  if (dir === undefined || sha === undefined) return [`${service}: CARDS_DIR and CARD_SHA256 go together`];
  const role = [...AGENT_ROLES].find((r) => dir === `${IMAGE_ROOT}/infra/cards/${r}`);
  if (role === undefined) return [`${service}: CARDS_DIR ${dir} is no agent role's ${IMAGE_ROOT}/infra/cards/<role>`];
  const problems: string[] = [];
  if (publicRole !== null && publicRole !== role) problems.push(`${service}: CARDS_DIR ${dir} is not ${IMAGE_ROOT}/infra/cards/${publicRole}, its public role's`);
  if (HEX64.test(sha)) {
    const exists = (await stat(path.join(CARDS, role, `${sha}.json`)).catch(() => null)) !== null;
    if (!exists) problems.push(`${service}: CARD_SHA256 ${sha} is not a committed card in ${dir}`);
  } else if (!AGENT_SLUGS.some((slug) => agentRole(slug) === role && sha === afterRegistration(slug, 'cardSha256'))) {
    problems.push(`${service}: CARD_SHA256 is neither a card's SHA-256 nor the register-agents placeholder of a ${role} agent (${sha})`);
  }
  return problems;
}

describe('the committed agent cards', () => {
  it('are one directory per agent role, beside the README, and nothing else', async () => {
    const entries = (await readdir(CARDS, { withFileTypes: true })).filter((e) => !e.name.startsWith('.'));
    expect(entries.filter((e) => !e.isDirectory()).map((e) => e.name)).toEqual(['README.md']);
    expect(entries.filter((e) => e.isDirectory()).map((e) => e.name).sort()).toEqual([...AGENT_ROLES].sort());
  });

  it('each hash to their name, parse as A2A cards of their role, and load as the agents load them', async () => {
    let cards = 0;
    for (const role of AGENT_ROLES) {
      const dir = path.join(CARDS, role);
      expect(await cardProblems(dir, role), role).toEqual([]);
      for (const name of await visible(dir)) {
        const sha = name.slice(0, -'.json'.length);
        const set = await loadCardSet(dir, sha);
        expect(createHash('sha256').update(set.current).digest('hex'), `${role}/${name}`).toBe(sha);
        cards++;
      }
    }
    expect(cards).toBeGreaterThanOrEqual(AGENT_SLUGS.length);
  });
});

describe('the deployment’s card variables', () => {
  /** The services that load cards (they set CARD_SHA256), by name. */
  const withCards = (services: readonly { name: string; vars: Readonly<Record<string, string>> }[]): string[] =>
    services.filter((s) => s.vars['CARD_SHA256'] !== undefined).map((s) => s.name).sort();
  const topology = SERVICES.map((s) => ({ name: s.name, publicRole: s.publicRole, vars: { ...s.env, ...s.envAfterAgents } }));

  it('in topology.ts: every agent role serves its cards, and CARD_SHA256 names a committed card of the role (or waits for register-agents)', async () => {
    const served = new Set<PublicRole>();
    for (const s of topology) {
      expect(await cardVariableProblems(s.name, s.publicRole, s.vars), s.name).toEqual([]);
      if (s.vars['CARDS_DIR'] !== undefined && s.publicRole !== null) served.add(s.publicRole);
    }
    expect([...served].sort()).toEqual([...AGENT_ROLES].sort());
  });

  it('in the generated services.json, the same', async () => {
    const json = JSON.parse(await readFile(path.join(ROOT, 'infra', 'railway', 'services.json'), 'utf8')) as {
      services: { name: string; publicRole: PublicRole | null; variables: Record<string, string>; variablesAfterAgents: Record<string, string> }[];
    };
    const generated = json.services.map((s) => ({ name: s.name, publicRole: s.publicRole, vars: { ...s.variables, ...s.variablesAfterAgents } }));
    for (const s of generated) expect(await cardVariableProblems(s.name, s.publicRole, s.vars), s.name).toEqual([]);
    expect(withCards(generated)).toEqual(withCards(topology));
  });

  it('of an agent that relays the handshake\'s A2A binding, name only cards that declare urn:ccd-tab:v1', async () => {
    // Meter and Notary hand agent-kit's A2A route the handshake's extension whenever TAB_GATE_URL is
    // set, and the route refuses at start an extension its card does not declare. Any committed card
    // of the role may be the one register-agents pins, so a re-pin without it would stop the agent.
    const relaying = topology.filter((s) => s.vars['TAB_GATE_URL'] !== undefined && s.vars['CARDS_DIR'] !== undefined);
    expect(relaying.map((s) => s.name).sort()).toEqual(['meter', 'notary']);
    for (const s of relaying) {
      const dir = path.join(CARDS, path.basename(s.vars['CARDS_DIR'] as string));
      for (const name of await visible(dir)) {
        const parsed = parseAgentCard(new Uint8Array(await readFile(path.join(dir, name))));
        const declared = parsed.ok && (parsed.card.capabilities.extensions ?? []).some((e) => e.uri === CCD_TAB_EXTENSION_URI);
        expect(declared, `${s.name}: ${name}`).toBe(true);
      }
    }
  });
});

describe('the card checks themselves', () => {
  const dirs: string[] = [];
  afterEach(async () => {
    for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
  });

  /** A copy of the committed `role/` directory to break. */
  async function copyOf(role: PublicRole): Promise<{ dir: string; names: string[] }> {
    const root = await mkdtemp(path.join(tmpdir(), 'opentab-cards-'));
    dirs.push(root);
    const dir = path.join(root, role);
    await cp(path.join(CARDS, role), dir, { recursive: true });
    return { dir, names: await visible(dir) };
  }

  it('fail on one changed byte, as the agent does at start', async () => {
    const { dir, names } = await copyOf('meter');
    expect(await cardProblems(dir, 'meter')).toEqual([]);
    const name = names[0] as string;
    const bytes = await readFile(path.join(dir, name));
    // A space inside the description: still valid JSON, still a valid card, another hash.
    const at = bytes.indexOf(Buffer.from('"description":"')) + '"description":"'.length;
    bytes[at] = bytes[at] === 0x20 ? 0x21 : 0x20;
    await writeFile(path.join(dir, name), bytes);
    const problems = await cardProblems(dir, 'meter');
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(new RegExp(`^meter/${name}: its bytes hash to [0-9a-f]{64}$`));
    await expect(loadCardSet(dir, name.slice(0, -'.json'.length))).rejects.toThrow('does not hash to its name');
  });

  it('fail on a signature that does not verify over the committed card', async () => {
    const { dir, names } = await copyOf('meter');
    const signedName = await (async () => {
      for (const n of names) if ((await readFile(path.join(dir, n), 'utf8')).includes('"signatures"')) return n;
      return undefined;
    })();
    if (signedName === undefined) throw new Error('no signed meter card is committed');
    const card = JSON.parse(await readFile(path.join(dir, signedName), 'utf8')) as Record<string, unknown>;
    // Another card's signature under this card's content: valid JSON, wrong signature. Filed under its own hash.
    const forged = JSON.stringify({ ...card, description: `${String(card['description'])} (edited)` });
    const sha = createHash('sha256').update(forged).digest('hex');
    await writeFile(path.join(dir, `${sha}.json`), forged);
    expect(await cardProblems(dir, 'meter')).toEqual([`meter/${sha}.json: signature 0: bad_signature (the signature does not verify over the card)`]);
    // A signature by a key outside CIS-8 beside ours.
    await rm(path.join(dir, `${sha}.json`));
    const foreign = { protected: Buffer.from('{"alg":"ES256","kid":"k1"}').toString('base64url'), signature: Buffer.alloc(64).toString('base64url') };
    const extra = JSON.stringify({ ...card, signatures: [...(card['signatures'] as unknown[]), foreign] });
    const extraSha = createHash('sha256').update(extra).digest('hex');
    await writeFile(path.join(dir, `${extraSha}.json`), extra);
    expect(await cardProblems(dir, 'meter')).toEqual([`meter/${extraSha}.json: signature 1: alg "ES256", kid "k1" names no CIS-8 key`]);
  });

  it('fail on a card filed under another role, a stray file, and a CARD_SHA256 that is not committed', async () => {
    const { dir } = await copyOf('meter');
    expect(await cardProblems(dir, 'notary')).toEqual(expect.arrayContaining([expect.stringMatching(/https:\/\/meter\.[^ ]+ is not on notary\./)]));
    await writeFile(path.join(dir, 'notes.txt'), 'x');
    expect(await cardProblems(dir, 'meter')).toEqual(['meter/notes.txt: not <sha256>.json, so no agent serves it']);

    const vars = (sha: string, dirVar = '/repo/infra/cards/meter') => ({ CARDS_DIR: dirVar, CARD_SHA256: sha });
    const committed = (await visible(path.join(CARDS, 'meter')))[0]?.slice(0, -'.json'.length) as string;
    expect(await cardVariableProblems('meter', 'meter', vars(committed))).toEqual([]);
    expect(await cardVariableProblems('meter', 'meter', vars(afterRegistration('meter', 'cardSha256')))).toEqual([]);
    expect(await cardVariableProblems('meter', 'meter', vars('0'.repeat(64)))).toEqual([`meter: CARD_SHA256 ${'0'.repeat(64)} is not a committed card in /repo/infra/cards/meter`]);
    expect(await cardVariableProblems('meter', 'meter', vars(afterRegistration('notary', 'cardSha256')))).toHaveLength(1);
    expect(await cardVariableProblems('meter', 'meter', vars(committed, '/repo/infra/cards/notary'))).toEqual([
      "meter: CARDS_DIR /repo/infra/cards/notary is not /repo/infra/cards/meter, its public role's",
      `meter: CARD_SHA256 ${committed} is not a committed card in /repo/infra/cards/notary`,
    ]);
    expect(await cardVariableProblems('meter', 'meter', vars(committed, '/repo/infra/cards/api'))).toEqual(["meter: CARDS_DIR /repo/infra/cards/api is no agent role's /repo/infra/cards/<role>"]);
    expect(await cardVariableProblems('meter', 'meter', { CARD_SHA256: committed })).toEqual(['meter: CARDS_DIR and CARD_SHA256 go together']);
    // A private agent (no public role) loads its card from the role that serves it, as Lapse-3 does from lapse.
    const lapse = (sha: string) => vars(sha, '/repo/infra/cards/lapse');
    expect(await cardVariableProblems('private', null, lapse(afterRegistration('lapse-1', 'cardSha256')))).toEqual([]);
    expect(await cardVariableProblems('private', null, lapse(afterRegistration('meter', 'cardSha256')))).toHaveLength(1);
  });
});

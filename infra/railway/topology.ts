/**
 * The Railway deployment of OpenTab, as data: every service, what it runs, its Dockerfile, its
 * health check, its public subdomain role, its volume, and its environment (non-secret defaults
 * plus the names of the secret variables and where their values come from).
 *
 * `generate.ts` writes `infra/railway/services.json` and every service's Dockerfile from this
 * module; CI runs it with `--check`, so the files cannot drift from it. tab-gate's `PRICES` come
 * from each seller's exported price table, so the prices a gate charges are the ones the seller
 * policy's `price_schedule_hash` was computed from; Meter's gate's `MCP_TOOLS` come from Meter's
 * tool list over those same routes.
 *
 * No domain is hardcoded: public URLs are built from the shared Railway variable `PUBLIC_DOMAIN`
 * (`https://<role>.${{shared.PUBLIC_DOMAIN}}`), private URLs from Railway's reference variables
 * (`http://${{<service>.RAILWAY_PRIVATE_DOMAIN}}:<port>`).
 */
import { meterMcpToolsJson } from '../../agents/meter/src/mcp.js';
import { METER_EXACT_PRICE_MICROCCD, METER_PRICES } from '../../agents/meter/src/prices.js';
import { NOTARY_PRICES } from '../../agents/notary/src/prices.js';

/** Public subdomain roles: `<role>.<PUBLIC_DOMAIN>`. */
export const PUBLIC_ROLES = ['app', 'api', 'verify', 'meter', 'notary', 'scout', 'bureau', 'lapse', 'index', 'pay'] as const;
export type PublicRole = (typeof PUBLIC_ROLES)[number];

/** Where a secret variable's value comes from when `scripts/deploy/railway-secrets.ts` sets it. */
export type SecretSource =
  /** A wallet export or other file under the keys directory (`~/opentab-keys`), base64-encoded. */
  | { readonly kind: 'keys-file'; readonly path: string }
  /** A keyd key file (`<name>.key.json`) under the keyd key directory (`~/.opentab/keyd`), base64-encoded. */
  | { readonly kind: 'keyd-key'; readonly name: string }
  /** Set by a person in the Railway dashboard (an API key, a token); the script never touches it. */
  | { readonly kind: 'manual'; readonly how: string };

export interface SecretVar {
  /** The Railway variable name. `SECRET_FILE__<VAR>` and `KEYD_KEY__<LABEL>` are materialized by infra/entrypoint.mjs. */
  readonly name: string;
  readonly source: SecretSource;
  readonly required: boolean;
  /**
   * Turns on a feature that sends transactions, so it is never set by default: railway-secrets.ts
   * sets it only when named with `--opt-in <service>.<NAME>` (implies not required).
   */
  readonly optIn?: boolean;
  readonly purpose: string;
}

export interface RailwayService {
  /** The Railway service name (also its private DNS name, `<name>.railway.internal`). */
  readonly name: string;
  readonly description: string;
  /** The workspace package directory the process runs in. The build context is the repository root. */
  readonly root: string;
  /** Repository-relative Dockerfile (Railway: `RAILWAY_DOCKERFILE_PATH`). */
  readonly dockerfile: string;
  /** The process the image starts, run by infra/entrypoint.mjs after it materializes secrets. */
  readonly command: readonly string[];
  /** A build step after `pnpm install` (the web app's Vite build); null for none. */
  readonly buildCommand: string | null;
  /** HTTP health check path (Railway service setting), probed on `port`; null when the service has none. */
  readonly healthcheckPath: string | null;
  /** The public subdomain role, or null for a private service (reached on the private network only). */
  readonly publicRole: PublicRole | null;
  /**
   * Served publicly at Railway's generated domain (`<name>-production-….up.railway.app`) rather than
   * at a role on PUBLIC_DOMAIN (only a service without a public role).
   */
  readonly railwayDomain?: boolean;
  /**
   * The port Railway targets: the service's `PORT` variable, where Railway probes the health check
   * path, and the public domain's target port.
   */
  readonly port: number;
  /** Other ports the process listens on, reached by other services on the private network only. */
  readonly privatePorts?: readonly number[];
  /** Whether keyd runs beside the service (it signs with session or attestor keys). */
  readonly keyd: boolean;
  /** A Railway volume mount path for durable state, or null. */
  readonly volume: string | null;
  /** Exactly one replica: state lives in process or on the service's volume. */
  readonly singleReplica: boolean;
  /** Non-secret variables (Railway reference syntax allowed). */
  readonly env: Readonly<Record<string, string>>;
  /**
   * Non-secret variables of a first-tier service that reference second-tier services (the agents and
   * tab-gates): set, and the service redeployed, once those exist (README, "First deployment", step 7).
   * Railway renders a reference to a service that does not exist as an empty string, so in `env`
   * they would break the first deployment.
   */
  readonly envAfterAgents?: Readonly<Record<string, string>>;
  /**
   * Variables a person sets on Railway by hand, name → what it is for: for one drill (a docs/runbooks
   * step, kept set afterwards; the value changes from drill to drill), or to turn on an opt-in
   * feature that is off while they are unset (AAuth). Nothing here sets them; they are declared so
   * scripts/ops/railway-drift.ts knows them (listed when set, never drift).
   */
  readonly operatorEnv?: Readonly<Record<string, string>>;
  readonly secrets: readonly SecretVar[];
}

/**
 * The services of the first deployment (README, "First deployment", step 5), deployed before
 * register-agents. Their `env` references only each other and Postgres.
 */
export const FIRST_TIER: readonly string[] = ['facilitator', 'cvs', 'verifier', 'indexer', 'web'];

/** Railway's restart policies (`restartPolicyType` of a service instance). */
export type RestartPolicy = 'ALWAYS' | 'ON_FAILURE' | 'NEVER';
/**
 * The restart policy of every service. Railway's health check only gates a deployment going live
 * (it is not probed afterwards), and ON_FAILURE gives up after `restartPolicyMaxRetries` (10 by
 * default): a crash loop longer than that, for example while the public node is down, would leave
 * a service down until someone redeploys it. ALWAYS restarts on every exit, with no retry limit.
 */
export const RESTART_POLICY: RestartPolicy = 'ALWAYS';

/** The tab_bureau instance on testnet (docs/deployments/testnet.json). */
export const BUREAU = '<13064,0>';
const BUREAU_INDEX = '13064';
/**
 * The module the bureau runs: the verifiable build (docs/deployments/verifiable-build.json, also
 * `moduleRef` in docs/deployments/testnet.json). The indexer logs at error and reports degraded
 * while the live module differs; change it here after a reviewed upgrade.
 */
export const BUREAU_MODULE = 'ab406c91f7f46490222bea01101c9d0cc7185f01052bf08499300f263907d96d';
/** Shared Railway variables, set once on the project. */
export const SHARED_VARIABLES: Readonly<Record<string, string>> = {
  PUBLIC_DOMAIN: 'opentab.example',
  BUREAU,
};

const domain = '${{shared.PUBLIC_DOMAIN}}';
/** `https://<role>.<PUBLIC_DOMAIN>` as a Railway variable template. */
export const publicUrl = (role: PublicRole): string => `https://${role}.${domain}`;
const privateUrl = (service: string, port: number): string => `http://\${{${service}.RAILWAY_PRIVATE_DOMAIN}}:${port}`;
const shared = (name: keyof typeof SHARED_VARIABLES): string => `\${{shared.${name}}}`;
/**
 * The project's one Postgres database (Railway's private-network URL of the `Postgres` service). The
 * facilitator and the indexer share it: each keeps its tables, schema_migrations included, in its
 * own schema (`facilitator`, `indexer`), which its migration step creates and its pool selects.
 */
const DATABASE_URL = '${{Postgres.DATABASE_URL}}';

/**
 * Accounts from docs/provenance.md the services name (addresses only). Each account that sends
 * transactions has one sender, so no two services race for its nonce: ANCHOR pays the `cvs`
 * verification anchors (CCDVRA/CCDVAA; the verifier's ANCHOR_ACCOUNT), ANCHOR_INDEX the indexer's
 * daily standing root (opt-in) and ANCHOR_DRP the Bureau's DRP-1 roots.
 */
export const ACCOUNTS = {
  ANCHOR: '4HT2tWdvyiZ4TcZ6WnCWJhs8Vid8PTREVvTh597b9aTaYXMGeo',
  ANCHOR_INDEX: '3jdFXKP3cRiPKVJAgXW7Vi6DaV9Hmvryb9mQ93vSe16vsZQnH1',
  ANCHOR_DRP: '3mJWFAQpYYMSQLoTwWmGwNhBGSdL5XAaJYVwv7NnMuZmRgjE49',
  SPONSOR: '3DG5CPMm8SX6yFymJBs8C37ijkenDa3irdVF47pcUZ87KEkXrE',
  W_scout: '4Mv2yhiDpfZYvUvmUU8VPtXtXFuc1hPA8ErcLew8t34LFWTPgj',
  O2: '4s68H3GkZLJmAGUvjpc6oN7soAMqBTmkcxFcxPQDd5yNUXiS2X',
  W_notary: '3hC6uLjLrh2SZ95XrjykJWdxAKpnAnbEGka8vbAgPcwbuCZDo1',
  W_meter: '3Wpy6RiSnkqdFnQxwNQKGa4gxwP7Yy5QsYnnChYzYN3ggHirsE',
  O1: '3dEYKfpWvasEeGJyfeRPvu28exxzWgn6jiXh98QaEYPZ6CDNBG',
} as const;

const ANTHROPIC: SecretVar = {
  name: 'ANTHROPIC_API_KEY',
  source: { kind: 'manual', how: 'Anthropic Console > API keys; paste it as a sealed variable (infra/railway/README.md)' },
  required: false,
  purpose: 'Claude calls (claude-opus-5-5); without it the agent runs its deterministic paths only',
};

/**
 * The Bureau's model drafts of standing explanations (`?draft=1`), on in production since they were
 * turned on by hand (docs/decisions.md), at most 10 drafts an hour. The Bureau gets the Claude API
 * key only while drafts are on: with them off it makes no model call, so it holds no key.
 */
export const BUREAU_LLM_DRAFTS: 'on' | 'off' = 'on';
const BUREAU_DRAFTS_PER_HOUR = '10';

/**
 * The keyd name of the attestor key allow-listed in the bureau (`attestors[0]` in
 * docs/deployments/testnet.json): `~/.opentab/keyd/bureau-attestor.key.json`, role `attestor`. keyd
 * finds a key by the name inside its file, so the verifier's KEYD_ATTESTOR_KEY must be this name.
 */
export const ATTESTOR_KEY_NAME = 'bureau-attestor';
const ATTESTOR_KEY = ATTESTOR_KEY_NAME;
const ATTESTOR_PUBLIC_KEY = '4caeea7eb2e36885794559ab50a91d28b5a3c7454ed680b40f6ba8a2a6fbca49';

/** The agents scripts/testnet/register-agents.ts onboards, by its slugs. */
export const AGENT_SLUGS = ['scout', 'meter', 'notary', 'bureau', 'lapse-1', 'lapse-2', 'lapse-3'] as const;
export type AgentSlug = (typeof AGENT_SLUGS)[number];
/** The public role (subdomain, `infra/cards/<role>/`) of an agent: every Lapse agent's card lives on `lapse`. */
export const agentRole = (slug: AgentSlug): PublicRole => (slug === 'lapse-1' || slug === 'lapse-2' || slug === 'lapse-3' ? 'lapse' : slug);

/** What register-agents.ts produces for an agent that a deployment needs: its CIS-8004 token id and its pinned card's SHA-256. */
export type RegistrationField = 'tokenId' | 'cardSha256';
export interface Registration {
  /** u64 decimal. */
  readonly tokenId: string;
  /** 64 lowercase hex digits: the card `setAgentURI` pinned (`infra/cards/<role>/<sha256>.json`). */
  readonly cardSha256: string;
}
/**
 * A value known once register-agents.ts has run: `<set after register-agents: <slug> <field>>`. The
 * placeholder names its source, so `resolveRegistrations` fills it from the agent's onboarding plan
 * (scripts/deploy/domain-day.ts); services.json shows it as is.
 */
export const afterRegistration = (slug: AgentSlug, field: RegistrationField): string => `<set after register-agents: ${slug} ${field}>`;
const AFTER_REGISTRATION_RE = /<set after register-agents: ([a-z0-9-]+) (tokenId|cardSha256)>/g;
/** A value only a person can supply (the line id, once the owner opened the line in the web app). */
export const AFTER_LINE = '<set after the owner opens the line>';
const PLACEHOLDER_RE = /<set after [^>]*>/;

/** The variables of `env` that wait for register-agents.ts, with the agent and field each one needs. */
export function registrationInputs(env: Readonly<Record<string, string>>): { readonly key: string; readonly slug: AgentSlug; readonly field: RegistrationField }[] {
  const inputs: { key: string; slug: AgentSlug; field: RegistrationField }[] = [];
  for (const [key, v] of Object.entries(env)) {
    for (const m of v.matchAll(AFTER_REGISTRATION_RE)) inputs.push({ key, slug: m[1] as AgentSlug, field: m[2] as RegistrationField });
  }
  return inputs;
}

/**
 * `env` with every {@link afterRegistration} placeholder filled from `registrations`. Variables whose
 * value still waits for a person ({@link AFTER_LINE}) are left out and named in `pending`: a service
 * must not get the placeholder text, which its configuration would reject. Throws when an agent's
 * registration is missing or malformed.
 */
export function resolveRegistrations(
  env: Readonly<Record<string, string>>,
  registrations: ReadonlyMap<AgentSlug, Registration>,
): { readonly env: Record<string, string>; readonly pending: string[] } {
  const out: Record<string, string> = {};
  const pending: string[] = [];
  for (const [k, v] of Object.entries(env)) {
    const filled = v.replace(AFTER_REGISTRATION_RE, (_m, slug: string, field: RegistrationField) => {
      const r = registrations.get(slug as AgentSlug);
      if (r === undefined) throw new Error(`${k}: no registration for agent ${slug}`);
      const value = r[field];
      const ok = field === 'tokenId' ? /^(0|[1-9][0-9]{0,19})$/.test(value) && BigInt(value) < 1n << 64n : /^[0-9a-f]{64}$/.test(value);
      if (!ok) throw new Error(`${k}: the ${field} of ${slug} is malformed`);
      return value;
    });
    if (PLACEHOLDER_RE.test(filled)) pending.push(k);
    else out[k] = filled;
  }
  return { env: out, pending };
}

/** Where onboarding's pinned cards live in the image (`infra/cards/<slug>/<sha256>.json`, committed). */
const cardsDir = (slug: string): string => `/repo/infra/cards/${slug}`;

/** Notary's tab price of its detailed lint (microCCD), from the table its tab-gate serves. */
function notaryLintPrice(): string {
  const price = NOTARY_PRICES['POST /v1/lint/bulk'];
  if (price === undefined) throw new Error('NOTARY_PRICES has no POST /v1/lint/bulk');
  return price;
}

const TAB_GATE_PORT = 8403;
const AGENT_PORT = 8080;
const AGENT_API_PORT = 8081;
/** The credential-verification-service's API (the verifier's CVS_URL; private network only). */
const CVS_API_PORT = 8000;
/** Its monitoring address, the only one that answers `GET /health`. */
const CVS_MONITORING_PORT = 8001;

/**
 * AAuth (docs/decisions.md, 6 Dec 2026), off while these are unset: a gate verifies the AAuth agent
 * tokens buyers present, never refusing a request for one (services/tab-gate/README.md, "AAuth").
 */
const AAUTH_GATE_ENV: Readonly<Record<string, string>> = {
  AAUTH_ISSUERS:
    'turns on AAuth: the agent providers whose tokens the gate verifies, comma-separated issuer URLs (https://aauth-testnet.agentcards.site); verified agents reach the upstream as x-aauth-* headers, and tabgate_aauth_requests_total counts them',
  AAUTH_AUTHORITY: "with AAUTH_ISSUERS: the host buyers sign their requests for; default the host of PUBLIC_URL, the right one behind the agent's edge",
};

/** Scout's side of AAuth, off while AAUTH_PROVIDER is unset (agents/scout/README.md, "AAuth"). */
const AAUTH_SCOUT_ENV: Readonly<Record<string, string>> = {
  AAUTH_PROVIDER:
    "turns on AAuth: the AAuth agent provider (https://aauth-testnet.agentcards.site) that issues Scout's session key an agent token, which every request to the sellers presents; needs KEYD_AAUTH_AUTHORITIES, and a badge that links the key (scripts/testnet/aauth-link.ts)",
  AAUTH_BADGE: 'the badge the provider is told to read (its hint); default SCOUT_TOKEN',
  KEYD_AAUTH_AUTHORITIES:
    "keyd's opt-in to sign AAuth requests with Scout's key: the provider's host and the sellers' hosts (aauth-testnet.agentcards.site,meter.<PUBLIC_DOMAIN>,notary.<PUBLIC_DOMAIN>); keyd signs no AAuth request for any other host",
};

function tabGate(seller: 'meter' | 'notary', prices: Readonly<Record<string, string>>, extra: Readonly<Record<string, string>>): RailwayService {
  return {
    name: `tab-gate-${seller}`,
    description: `tab-gate in front of ${seller === 'meter' ? 'Meter' : 'Notary'}'s paid API: handshake, vouchers, receipts, auto-report of defaults`,
    root: 'services/tab-gate',
    dockerfile: 'services/tab-gate/Dockerfile',
    command: ['tsx', 'src/main.ts'],
    buildCommand: null,
    healthcheckPath: '/healthz',
    publicRole: null,
    port: TAB_GATE_PORT,
    keyd: true,
    volume: '/data',
    singleReplica: true,
    env: {
      HOST: '::',
      PORT: String(TAB_GATE_PORT),
      // The audience buyers dial: the agent's public origin, whose edge forwards tab routes here.
      PUBLIC_URL: publicUrl(seller),
      UPSTREAM_URL: privateUrl(seller, AGENT_API_PORT),
      SELLER_TOKEN: afterRegistration(seller, 'tokenId'),
      BUREAU: shared('BUREAU'),
      PRICES: JSON.stringify(prices),
      FACILITATOR_URL: privateUrl('facilitator', 8402),
      KEYD_SELLER_KEY: seller,
      MODE: 'full',
      STORE_PATH: '/data/tab-gate.sqlite',
      KEYD_STATE_DIR: '/data/keyd-state',
      // The handshake's P1 checks (badge, owner credentials, own card) and its rate limits are on by
      // default. Behind the agent's edge every request comes from the edge, which forwards the
      // headers Railway's edge set: per-client limits key on X-Real-IP, then the leftmost
      // X-Forwarded-For entry, an IPv6 client by its /64 ('1' meant the same on Railway).
      TRUST_PROXY: 'railway',
      // The handshake's A2A binding (spec §5.1): the agent's A2A endpoint, as its card declares it,
      // relays hellos here; they name that endpoint in aud.url.
      HANDSHAKE_A2A_URL: `${publicUrl(seller)}/a2a/v1`,
      ...extra,
    },
    operatorEnv: AAUTH_GATE_ENV,
    secrets: [
      {
        name: `KEYD_KEY__${seller.toUpperCase()}`,
        source: { kind: 'keyd-key', name: seller },
        required: true,
        purpose: `${seller}'s seller session key (signs receipts, close acks and reports)`,
      },
    ],
  };
}

/** Every Railway service, in deploy order (dependencies first). */
export const SERVICES: readonly RailwayService[] = [
  {
    name: 'facilitator',
    description: 'x402 facilitator: exact verify/settle, settleTab redemption, sponsored openLine/registerSeller, report relay',
    root: 'services/facilitator',
    dockerfile: 'services/facilitator/Dockerfile',
    command: ['tsx', 'src/main.ts'],
    buildCommand: null,
    healthcheckPath: '/healthz',
    publicRole: 'pay',
    port: 8402,
    keyd: false,
    volume: null,
    singleReplica: true,
    env: {
      HOST: '::',
      PORT: '8402',
      DATABASE_URL,
      BUREAU_INDEX,
      BUREAU_SUBINDEX: '0',
      CORS_ORIGINS: publicUrl('app'),
      // The per-owner daily sponsorship budget: on 25 Nov 2026 the €0.50 code default refused
      // Scout's first two attempts at one settlement (tab 33's first, 263abb10…), which then
      // landed 11 s late (docs/decisions.md).
      OWNER_DAILY_BUDGET_EUR: '5',
      // O1 owns Meter and Notary: their reports keep RELAY_RESERVED_DAILY_EUR (€2) of the report
      // cap, which no other seller owner can reach, and every other seller owner's reports stop at
      // RELAY_OWNER_DAILY_EUR (€0.50 by default), so no one seller can use up the reports that
      // guard the agents' tabs.
      RELAY_RESERVED_OWNERS: ACCOUNTS.O1,
      // About three days of SPONSOR's spend (about 530 CCD a day since 18 Nov): below it /healthz
      // is degraded with `sponsor_low_float` or `relay_low_float`, and the uptime check fails
      // (docs/runbooks/freeze.md).
      LOW_FLOAT_CCD: '1600',
    },
    secrets: [
      { name: 'SECRET_FILE__SPONSOR_KEY_FILE', source: { kind: 'keys-file', path: 'SPONSOR.export' }, required: true, purpose: `SPONSOR (${ACCOUNTS.SPONSOR}) co-signs sponsored transactions` },
      { name: 'SECRET_FILE__RELAY_KEY_FILE', source: { kind: 'keys-file', path: 'SPONSOR2.export' }, required: true, purpose: 'the relay account that sends reportDefault for sellers' },
    ],
  },
  {
    name: 'cvs',
    description: "Concordium's credential-verification-service 0.3.1 (private; anchors CCDVRA/CCDVAA from ANCHOR)",
    root: 'infra/cvs',
    dockerfile: 'infra/cvs/Dockerfile',
    command: ['credential-verification-service'],
    buildCommand: null,
    // The service answers GET /health on its monitoring port only, and Railway probes the health
    // check path on PORT, so PORT (which the service itself ignores) names the monitoring port.
    healthcheckPath: '/health',
    publicRole: null,
    port: CVS_MONITORING_PORT,
    privatePorts: [CVS_API_PORT],
    keyd: false,
    volume: null,
    singleReplica: true,
    env: {
      PORT: String(CVS_MONITORING_PORT),
      CREDENTIAL_VERIFICATION_SERVICE_NODE_GRPC_ENDPOINT: 'https://grpc.testnet.concordium.com:20000',
      CREDENTIAL_VERIFICATION_SERVICE_API_ADDRESS: `[::]:${CVS_API_PORT}`,
      CREDENTIAL_VERIFICATION_SERVICE_MONITORING_ADDRESS: `[::]:${CVS_MONITORING_PORT}`,
      CREDENTIAL_VERIFICATION_SERVICE_LOG_LEVEL: 'info',
      CREDENTIAL_VERIFICATION_SERVICE_TRANSACTION_EXPIRY: '300',
      CREDENTIAL_VERIFICATION_ANCHOR_WAIT_FOR_FINALIZATION_TIMEOUT: '60000',
      CREDENTIAL_VERIFICATION_SERVICE_REQUEST_TIMEOUT: '90000',
      CREDENTIAL_VERIFICATION_GRPC_NODE_REQUEST_TIMEOUT: '15000',
      CREDENTIAL_VERIFICATION_ACQUIRE_ACCOUNT_SEQUENCE_LOCK_TIMEOUT: '15000',
    },
    secrets: [
      {
        name: 'SECRET_FILE__CREDENTIAL_VERIFICATION_SERVICE_ACCOUNT',
        source: { kind: 'keys-file', path: 'ANCHOR.export' },
        required: true,
        purpose: `ANCHOR (${ACCOUNTS.ANCHOR}) pays the verification anchors`,
      },
    ],
  },
  {
    name: 'verifier',
    description: 'The Bureau consent attestor: verification requests bound to the line terms, ConsentAttestationV1',
    root: 'services/verifier',
    dockerfile: 'services/verifier/Dockerfile',
    command: ['tsx', 'src/main.ts'],
    buildCommand: null,
    healthcheckPath: '/healthz',
    publicRole: 'verify',
    port: 8080,
    keyd: true,
    volume: '/data',
    singleReplica: true,
    env: {
      VERIFIER_HOST: '::',
      VERIFIER_PORT: '8080',
      // The verifier listens on VERIFIER_PORT; PORT tells Railway where to probe /healthz and route the domain.
      PORT: '8080',
      CVS_URL: privateUrl('cvs', CVS_API_PORT),
      CVS_TIMEOUT_MS: '100000',
      BUREAU_CONTRACT: shared('BUREAU'),
      KEYD_BUREAU: shared('BUREAU'),
      ANCHOR_ACCOUNT: ACCOUNTS.ANCHOR,
      DB_PATH: '/data/verifier.sqlite',
      KEYD_ATTESTOR_KEY: ATTESTOR_KEY,
      KEYD_STATE_DIR: '/data/keyd-state',
      CORS_ORIGINS: publicUrl('app'),
      // Per-client limits key on X-Real-IP, then the leftmost X-Forwarded-For entry ('1' meant the
      // same on Railway).
      TRUST_PROXY: 'railway',
      // The consent page offers exactly the tiers /config lists: T0 only (docs/runbooks/verifier.md).
      OFFERED_TIERS: '0',
      // cvs answers GET /health on its monitoring port only; without this, /healthz takes any HTTP
      // answer from the API port as up.
      CVS_HEALTH_URL: `${privateUrl('cvs', CVS_MONITORING_PORT)}/health`,
      // keyd signs no attestation valid longer than the verifier asks for (ATTESTATION_TTL_MINUTES,
      // 60 by default); keyd's own default is its 7-day maximum.
      KEYD_MAX_ATTESTATION_TTL_MS: '3600000',
    },
    secrets: [
      {
        name: 'KEYD_KEY__ATTESTOR',
        source: { kind: 'keyd-key', name: ATTESTOR_KEY },
        required: true,
        purpose: `the allow-listed attestor key (docs/deployments/testnet.json attestors[0], ${ATTESTOR_PUBLIC_KEY.slice(0, 8)}…${ATTESTOR_PUBLIC_KEY.slice(-4)})`,
      },
      { name: 'SECRET_FILE__SUBJECT_HMAC_KEY_FILE', source: { kind: 'keys-file', path: 'verifier/subject-hmac.key' }, required: true, purpose: 'k_bureau for T1/T2 subject keys (back it up; rotating it unlinks standing)' },
      { name: 'SECRET_FILE__AUDIT_KEY_FILE', source: { kind: 'keys-file', path: 'verifier/audit.key' }, required: true, purpose: 'AES-256-GCM key of the audit records' },
    ],
  },
  {
    name: 'indexer',
    description: 'Indexer and standing API: follows finalized blocks, serves /v1 (services/indexer/API.md) and the SSE feed',
    root: 'services/indexer',
    dockerfile: 'services/indexer/Dockerfile',
    command: ['tsx', 'src/main.ts'],
    buildCommand: null,
    healthcheckPath: '/healthz',
    publicRole: 'index',
    port: 8080,
    keyd: false,
    volume: null,
    singleReplica: true,
    env: {
      HOST: '::',
      PORT: '8080',
      DATABASE_URL,
      // X-Real-IP, then the leftmost X-Forwarded-For entry ('true' meant the same on Railway).
      TRUST_PROXY: 'railway',
      CORS_ORIGINS: publicUrl('app'),
      FACILITATOR_URL: privateUrl('facilitator', 8402),
      NOTARY_WALLET: ACCOUNTS.W_notary,
      FOLLOW_CONCURRENCY: '6',
      EXPECTED_BUREAU_MODULE: BUREAU_MODULE,
      // The account its key file must be for (the default would be ANCHOR, which cvs sends from).
      ANCHOR_ACCOUNT: ACCOUNTS.ANCHOR_INDEX,
    },
    envAfterAgents: {
      // Scraped for metrics; the indexer rejects an empty host, which is what Railway renders while
      // the tab-gates do not exist.
      TAB_GATE_URLS: `${privateUrl('tab-gate-meter', TAB_GATE_PORT)},${privateUrl('tab-gate-notary', TAB_GATE_PORT)}`,
    },
    secrets: [
      {
        name: 'SECRET_FILE__ANCHOR_KEY_FILE',
        source: { kind: 'keys-file', path: 'ANCHOR_INDEX.export' },
        required: false,
        optIn: true,
        purpose: `turns on the daily OTSTD1 standing-root anchor, a RegisterData transaction a day from ANCHOR_INDEX (${ACCOUNTS.ANCHOR_INDEX}, ANCHOR_ACCOUNT); opt-in (railway-secrets.ts --opt-in indexer.SECRET_FILE__ANCHOR_KEY_FILE, then redeploy); unset, the roots are computed and served but not anchored`,
      },
      {
        name: 'REVIEW_WEBHOOK_URL',
        source: { kind: 'manual', how: 'a private ntfy topic URL or webhook the operator reads (a sealed variable; keep it out of logs and the repository)' },
        required: false,
        purpose: 'one notice (id and time only) for each stored standing-review request (docs/runbooks/review.md)',
      },
    ],
  },
  // Meter's gate also offers x402 exact for buyers without a tab, at Meter's exact price (30 CCD:
  // at least EUR 0.05 at the chain's CCD/EUR rate, at most the buyer client's default exact cap),
  // and serves Meter's paid routes as MCP tools at POST /mcp, which Meter's edge forwards.
  tabGate('meter', METER_PRICES, { UPSTREAM_TIMEOUT_MS: '60000', EXACT_PRICE_MICROCCD: METER_EXACT_PRICE_MICROCCD.toString(), MCP_TOOLS: meterMcpToolsJson() }),
  // Notary's gate sells the bulk lint on tabs only; Notary serves its exact-paid repair itself
  // (tab-gate has one exact price for every route it prices, agents/notary/README.md).
  tabGate('notary', NOTARY_PRICES, {}),
  {
    name: 'meter',
    description: 'Meter (seller): decoded Agent Registry data per call behind tab-gate, and Ask',
    root: 'agents/meter',
    dockerfile: 'agents/meter/Dockerfile',
    command: ['tsx', 'src/main.ts'],
    buildCommand: null,
    healthcheckPath: '/healthz',
    publicRole: 'meter',
    port: AGENT_PORT,
    // API_PORT: the paid API, reached only by tab-gate-meter.
    privatePorts: [AGENT_API_PORT],
    keyd: false,
    volume: null,
    // The per-buyer `ask` limit (askLimit.ts) and its cache live in process memory: N replicas
    // would give each buyer N times the model-call budget.
    singleReplica: true,
    env: {
      PORT: String(AGENT_PORT),
      API_PORT: String(AGENT_API_PORT),
      PUBLIC_BASE_URL: publicUrl('meter'),
      TAB_GATE_URL: privateUrl('tab-gate-meter', TAB_GATE_PORT),
      INDEXER_URL: privateUrl('indexer', 8080),
      BUREAU: shared('BUREAU'),
      // The per-buyer limit on `ask` model calls (Meter's code defaults, set explicitly).
      ASK_LIMIT_PER_MINUTE: '6',
      ASK_BURST: '10',
      CARDS_DIR: cardsDir('meter'),
      CARD_SHA256: afterRegistration('meter', 'cardSha256'),
    },
    secrets: [ANTHROPIC],
  },
  {
    name: 'notary',
    description: 'Notary (seller): free card lint, bulk lint on tabs, x402-exact card repair',
    root: 'agents/notary',
    dockerfile: 'agents/notary/Dockerfile',
    command: ['tsx', 'src/main.ts'],
    buildCommand: null,
    healthcheckPath: '/healthz',
    publicRole: 'notary',
    port: AGENT_PORT,
    // API_PORT: the tab-paid bulk lint, reached only by tab-gate-notary.
    privatePorts: [AGENT_API_PORT],
    keyd: false,
    volume: null,
    singleReplica: true,
    env: {
      PORT: String(AGENT_PORT),
      API_PORT: String(AGENT_API_PORT),
      PUBLIC_BASE_URL: publicUrl('notary'),
      TAB_GATE_URL: privateUrl('tab-gate-notary', TAB_GATE_PORT),
      BUREAU: shared('BUREAU'),
      FACILITATOR_URL: privateUrl('facilitator', 8402),
      SELLER_TOKEN: afterRegistration('notary', 'tokenId'),
      PAY_TO: ACCOUNTS.W_notary,
      CARDS_DIR: cardsDir('notary'),
      CARD_SHA256: afterRegistration('notary', 'cardSha256'),
    },
    secrets: [ANTHROPIC],
  },
  {
    name: 'scout',
    description: 'Scout (buyer): the Counterparty Readiness Report, paid per call on tabs',
    root: 'agents/scout',
    dockerfile: 'agents/scout/Dockerfile',
    command: ['tsx', 'src/bin/serve.ts'],
    buildCommand: null,
    healthcheckPath: '/healthz',
    publicRole: 'scout',
    port: AGENT_PORT,
    keyd: true,
    volume: '/data',
    singleReplica: true,
    env: {
      PORT: String(AGENT_PORT),
      PUBLIC_BASE_URL: publicUrl('scout'),
      OUTPUT_DIR: '/data/scout',
      BUREAU: shared('BUREAU'),
      KEYD_BUREAU: shared('BUREAU'),
      KEYD_STATE_DIR: '/data/keyd-state',
      KEYD_BUYER_KEY: 'scout',
      SCOUT_TOKEN: afterRegistration('scout', 'tokenId'),
      SCOUT_OWNER: ACCOUNTS.O2,
      SCOUT_WALLET: ACCOUNTS.W_scout,
      // Line 3 in production (29 Nov 2026). Set, it also starts the settlement check, with or
      // without scheduled runs.
      LINE_ID: AFTER_LINE,
      INDEXER_URL: privateUrl('indexer', 8080),
      NOTARY_URL: publicUrl('notary'),
      FACILITATOR_URL: privateUrl('facilitator', 8402),
      // Meter's registry data, and Notary's detailed lint on a tab of its own (2 CCD a call, over the
      // 1 CCD default cap, so its entry carries its own cap: Notary's tab price, from its table).
      SELLERS: JSON.stringify([
        { id: 'meter', origin: publicUrl('meter'), token: afterRegistration('meter', 'tokenId'), probePath: '/v1/agents?limit=1' },
        { id: 'notary', origin: publicUrl('notary'), token: afterRegistration('notary', 'tokenId'), api: 'notary', maxPricePerCallMicroCcd: notaryLintPrice() },
      ]),
      // The production settings (29 Nov 2026), so a service rebuilt from this file settles and runs
      // as the live one does. A report run every 7 days, none at start; each tab 20 CCD (the
      // code's 500 CCD default is over the line's limit) in 30-minute cycles; the settlement check
      // every 15 s. Scope and spend per run: at most 5,000 agents, 4,000 paid calls, 60 planner
      // turns; each report's hash anchored on chain from W_scout.
      RUN_EVERY_MS: '604800000',
      RUN_ON_START: 'off',
      TAB_LIMIT_MICROCCD: '20000000',
      TAB_CYCLE_MS: '1800000',
      SETTLE_EVERY_MS: '15000',
      MAX_AGENTS: '5000',
      MAX_PAID_CALLS: '4000',
      PLANNER_MAX_TURNS: '60',
      ANCHOR_REPORTS: '1',
      HANDSHAKE_BINDING: 'auto',
      // "Watch it live" on /verify (6 Dec 2026): a visitor starts a short paid run on Scout's Meter
      // tab; the defaults bound it (one run per 3 minutes, 30 a day, a reserve kept for the report).
      LIVE_RUN: 'on',
      CARDS_DIR: cardsDir('scout'),
      CARD_SHA256: afterRegistration('scout', 'cardSha256'),
    },
    operatorEnv: AAUTH_SCOUT_ENV,
    secrets: [
      { name: 'KEYD_KEY__SCOUT', source: { kind: 'keyd-key', name: 'scout' }, required: true, purpose: "Scout's line session key (signs vouchers and closes)" },
      { name: 'SECRET_FILE__WALLET_KEY_FILE', source: { kind: 'keys-file', path: 'W_scout.export' }, required: true, purpose: `W_scout (${ACCOUNTS.W_scout}) sends openTab and settleTab` },
      ANTHROPIC,
      {
        name: 'KEYD_ALERT_URL',
        source: { kind: 'manual', how: "the owner's ntfy topic URL (https://ntfy.sh/<long random topic>) or a webhook URL; the URL is the credential, so keep it out of logs and the repository" },
        required: false,
        purpose: "keyd's spend alerts to Scout's owner: a tab at 50, 80 and 100% of its limit, with a link to close the line (packages/keyd/README.md)",
      },
    ],
  },
  {
    name: 'bureau',
    description: 'Bureau (operator agent): standing explanations, review intake, DRP-1 packs',
    root: 'agents/bureau',
    dockerfile: 'agents/bureau/Dockerfile',
    command: ['tsx', 'src/main.ts'],
    buildCommand: null,
    healthcheckPath: '/healthz',
    publicRole: 'bureau',
    port: AGENT_PORT,
    keyd: false,
    // DRP-1's single-use request nonces (SQLite) must outlive a restart and a redeploy.
    volume: '/data',
    singleReplica: true,
    env: {
      PORT: String(AGENT_PORT),
      PUBLIC_BASE_URL: publicUrl('bureau'),
      DRP_NONCE_DB: '/data/drp-nonces.sqlite',
      INDEXER_URL: privateUrl('indexer', 8080),
      BUREAU: shared('BUREAU'),
      LLM_DRAFTS: BUREAU_LLM_DRAFTS,
      DRAFTS_PER_HOUR: BUREAU_DRAFTS_PER_HOUR,
      CARDS_DIR: cardsDir('bureau'),
      CARD_SHA256: afterRegistration('bureau', 'cardSha256'),
      // The account its DRP-1 anchor key file must be for (the code default is ANCHOR, which cvs sends from).
      DRP_ANCHOR_ACCOUNT: ACCOUNTS.ANCHOR_DRP,
    },
    secrets: [
      {
        name: 'SECRET_FILE__DRP_ANCHOR_KEY_FILE',
        source: { kind: 'keys-file', path: 'ANCHOR_DRP.export' },
        required: true,
        purpose: `ANCHOR_DRP (${ACCOUNTS.ANCHOR_DRP}, DRP_ANCHOR_ACCOUNT) anchors each DRP-1 pack root ("OTDRP1" ‖ root, RegisterData); without it packs are issued unanchored`,
      },
      // Mounted only while drafts are on; LLM_DRAFTS=on refuses to start without it.
      ...(BUREAU_LLM_DRAFTS === 'on' ? [{ ...ANTHROPIC, required: true, purpose: 'Claude drafts of standing explanations (LLM_DRAFTS=on; the Bureau refuses to start without it)' }] : []),
      { name: 'OPERATOR_TOKEN', source: { kind: 'manual', how: 'a random 32+ character token (openssl rand -hex 32)' }, required: false, purpose: 'the operator-only review memo route' },
    ],
  },
  {
    name: 'lapse',
    description: 'Lapse-1/Lapse-2 (STAGED demo defaulter): status, cards (Lapse-3\'s too); the drill runs on demand',
    root: 'agents/lapse',
    dockerfile: 'agents/lapse/Dockerfile',
    command: ['tsx', 'src/main.ts', 'serve'],
    buildCommand: null,
    healthcheckPath: '/healthz',
    publicRole: 'lapse',
    port: AGENT_PORT,
    keyd: true,
    volume: '/data',
    singleReplica: true,
    env: {
      PORT: String(AGENT_PORT),
      PUBLIC_BASE_URL: publicUrl('lapse'),
      LAPSE_AGENT: 'Lapse-1',
      BUREAU: shared('BUREAU'),
      KEYD_BUREAU: shared('BUREAU'),
      KEYD_STATE_DIR: '/data/keyd-state',
      STATE_FILE: '/data/lapse-state.json',
      RUN_ON_START: 'off',
      METER_URL: publicUrl('meter'),
      METER_SELLER_TOKEN: afterRegistration('meter', 'tokenId'),
      AGENT_TOKEN: afterRegistration('lapse-1', 'tokenId'),
      LINE_ID: AFTER_LINE,
      FACILITATOR_URL: privateUrl('facilitator', 8402),
      KEYD_BUYER_KEY: 'lapse1',
      // The drill settings the runbook keeps set between drills (docs/runbooks/lapse-drill.md, and
      // the preflight's defaults): a 10 CCD tab (the code's 200 CCD default is more than line 4
      // leaves for Meter) and 6 paid calls before the switch (at least 2: one call proves nothing).
      TAB_LIMIT_MICROCCD: '10000000',
      SWITCH_AFTER_CALLS: '6',
      CARDS_DIR: cardsDir('lapse'),
      // Lapse-1's card; Lapse-2's (also in infra/cards/lapse/) is served at its own hash path.
      CARD_SHA256: afterRegistration('lapse-1', 'cardSha256'),
    },
    operatorEnv: {
      DRILL_ID:
        'names the drill (docs/runbooks/lapse-drill.md, step 1): a value new to the state file starts a new drill; kept after the drill, so a RUN_ON_START=run set by mistake re-attaches to the cured tab and pays nothing',
    },
    secrets: [
      { name: 'KEYD_KEY__LAPSE1', source: { kind: 'keyd-key', name: 'lapse1' }, required: true, purpose: "Lapse-1's line session key (STAGED)" },
      { name: 'SECRET_FILE__WALLET_KEY_FILE', source: { kind: 'keys-file', path: 'W_lapse1.export' }, required: true, purpose: 'W_lapse1 sends openTab and the cure settleTab (STAGED)' },
      ANTHROPIC,
    ],
  },
  {
    name: 'lapse-3',
    description: "Lapse-3 (STAGED): the defaulted Lapse-1's owner's second agent, for the refusal check (probe on demand); its card is served by lapse",
    root: 'agents/lapse',
    dockerfile: 'agents/lapse/Dockerfile',
    command: ['tsx', 'src/main.ts', 'serve'],
    buildCommand: null,
    healthcheckPath: '/healthz',
    publicRole: null,
    port: AGENT_PORT,
    keyd: true,
    volume: '/data',
    singleReplica: true,
    env: {
      PORT: String(AGENT_PORT),
      PUBLIC_BASE_URL: publicUrl('lapse'),
      LAPSE_AGENT: 'Lapse-3',
      BUREAU: shared('BUREAU'),
      KEYD_BUREAU: shared('BUREAU'),
      KEYD_STATE_DIR: '/data/keyd-state',
      STATE_FILE: '/data/lapse-state.json',
      RUN_ON_START: 'off',
      METER_URL: publicUrl('meter'),
      METER_SELLER_TOKEN: afterRegistration('meter', 'tokenId'),
      AGENT_TOKEN: afterRegistration('lapse-3', 'tokenId'),
      LINE_ID: AFTER_LINE,
      FACILITATOR_URL: privateUrl('facilitator', 8402),
      KEYD_BUYER_KEY: 'lapse3',
      // 1 CCD, the preflight's default for Lapse-3 and the most a probe proposes whatever this says.
      TAB_LIMIT_MICROCCD: '1000000',
      CARDS_DIR: cardsDir('lapse'),
      // Lapse-3's card (in infra/cards/lapse/); the public copy is served by lapse at its hash path.
      CARD_SHA256: afterRegistration('lapse-3', 'cardSha256'),
    },
    secrets: [
      { name: 'KEYD_KEY__LAPSE3', source: { kind: 'keyd-key', name: 'lapse3' }, required: true, purpose: "Lapse-3's line session key (STAGED)" },
      { name: 'SECRET_FILE__WALLET_KEY_FILE', source: { kind: 'keys-file', path: 'W_lapse3.export' }, required: true, purpose: 'W_lapse3 sends openTab (STAGED)' },
      ANTHROPIC,
    ],
  },
  {
    name: 'web',
    description: 'The web app: terms and line consent, onboarding companion, dashboards, standing, verify this demo',
    root: 'apps/web',
    dockerfile: 'apps/web/Dockerfile',
    command: ['tsx', 'server.ts'],
    buildCommand: 'pnpm --dir apps/web build',
    healthcheckPath: '/healthz',
    publicRole: 'app',
    port: 8080,
    keyd: false,
    volume: null,
    singleReplica: false,
    env: {
      HOST: '::',
      PORT: '8080',
      INDEXER_URL: publicUrl('index'),
      FACILITATOR_URL: publicUrl('pay'),
      VERIFIER_URL: publicUrl('verify'),
      BUREAU_INDEX,
      NETWORK: 'testnet',
      EVIDENCE_URL: '/evidence/latest.json',
      // Scout's public origin, for "Watch it live" on /verify (the page also allows it in connect-src).
      SCOUT_URL: publicUrl('scout'),
    },
    secrets: [],
  },
  {
    name: 'uptime',
    description: "Uptime monitor: runs scripts/ops/uptime.ts's checks on every public endpoint once a minute, stores each round on its volume and serves the measured availability",
    root: 'services/uptime',
    dockerfile: 'services/uptime/Dockerfile',
    command: ['tsx', 'src/main.ts'],
    buildCommand: null,
    healthcheckPath: '/healthz',
    publicRole: null,
    // Not a role on PUBLIC_DOMAIN: the GitHub check (infra/test/uptime.test.ts) would then probe
    // it too, before its DNS records exist.
    railwayDomain: true,
    port: 8080,
    keyd: false,
    volume: '/data',
    singleReplica: true,
    env: {
      PORT: '8080',
      DOMAIN: domain,
      INTERVAL_MS: '60000',
      DATA_DIR: '/data/uptime',
    },
    secrets: [
      {
        name: 'ALERT_WEBHOOK',
        source: { kind: 'manual', how: 'an ntfy topic URL (https://ntfy.sh/<long random topic>) or a Discord or Slack incoming-webhook URL; the URL is the credential, so keep it out of logs and the repository' },
        required: false,
        purpose: 'push alerts: an endpoint down (after its retry) or up again, and rounds that cannot be stored (services/uptime/README.md)',
      },
    ],
  },
];

/**
 * `api.<PUBLIC_DOMAIN>` is the role of a stand-alone tab-gate put directly in front of an HTTP API
 * (PUBLIC_URL = https://api.<domain>). OpenTab's own sellers do not need it: their tab-gates are
 * private and reached through each agent's edge, so no service claims it by default.
 */
export const UNASSIGNED_ROLES: readonly PublicRole[] = ['api'];

/** The public base URL of an agent slug on a real domain (register-agents.ts): `https://<role>.<domain>`. */
export function agentBaseUrl(slug: AgentSlug, apexDomain: string): string {
  return `https://${agentRole(slug)}.${apexDomain}`;
}

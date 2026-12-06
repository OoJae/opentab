/**
 * `opentab verify attacks`: requests the live bureau `<13064,0>` must refuse, each dry-run on the
 * testnet node (dryRun.ts: InvokeInstance against the state of one block; nothing is signed with an
 * account key and nothing is sent), and the answer compared with the reject code the contract assigns
 * (contracts/tab_bureau/src/errors.rs, as @opentab/codec's BUREAU_ERRORS names them). Two controls
 * must succeed instead: the real close with exactly the amount due, and a spend within the limit.
 *
 * The cases are those of e2e/testnet/test/rejections.live.test.ts, plus the openLine the bureau
 * refused on chain while its owner was flagged. They start from public transactions of two CI run
 * records ({@link ATTACK_SOURCES}) and read everything else from the chain: the line terms, the
 * session key, the agreement, the close, the accounts that sent them, and the bureau's views at each
 * block. A case that needs history runs at the block of the run where it held (tab 10 Active, its
 * settlement due, the owner flagged); the rest run at the last finalized block, whose facts are read
 * first. Those facts decide what an openTab on line 0 answers there (BadSignature while the line is
 * usable; LineNotActive, Expired or Flagged otherwise), so the command does not go stale when the line
 * runs out (19 Dec 2026) or a stopped run leaves its owner flagged. At a past block the node runs the
 * module the bureau ran then; the report names it for each block (docs/deployments/testnet.json).
 *
 * Where a call needs an ed25519 signature, it carries one by a throwaway key made for this run (on no
 * allow-list, never stored or printed), all zeros, or one already public on chain. Every case runs
 * even when another fails, a few at a time, within the command's time limit (pool.ts).
 */
import {
  accountAddressFromBase58,
  accountAddressToBase58,
  bureauErrorCode,
  bureauErrorName,
  type BureauErrorName,
  ConsentAttestationV1Codec,
  type ContractAddress,
  contractAddress,
  contractAddressEqual,
  decodeLineOfResult,
  decodeOpenLineParams,
  decodeOpenTabParams,
  decodeSellerOfResult,
  decodeSpendDecision,
  decodeStandingOfResult,
  decodeTabOfResult,
  ed25519PublicKey,
  ed25519Sign,
  encodeCheckSpendParams,
  encodeClearFlagParams,
  encodeCloseTabParams,
  encodeLineOfParams,
  encodeOpenLineParams,
  encodeOpenTabParams,
  encodeRegisterSellerParams,
  encodeReportDefaultParams,
  encodeSellerOfParams,
  encodeStandingOfParams,
  encodeTabOfParams,
  type LineTermsV1,
  type LineView,
  type OpenLineParams,
  type SellerPolicy,
  type SellerView,
  sessionKeyHash,
  type SignedVoucher,
  type Standing,
  type StandingKey,
  type TabAgreementV1,
  type TabView,
  termsHash,
  testnetGenesis,
  zeroHash,
} from '@opentab/codec';
import { CliError } from '../errors.js';
import { printable, type Report, ReportBuilder } from '../report.js';
import type { TxRecord, VerifyChain } from './chain.js';
import { ranOutOfTime } from './deadline.js';
import { TESTNET_BUREAU_HISTORY } from './moduleHistory.js';
import type { BureauDryRunner, DryRunCall, DryRunOutcome } from './dryRun.js';
import { NOT_CHECKED_FACT, type PoolTask, runPool, timeDetail } from './pool.js';

const MINUTE = 60_000n;
const DAY = 86_400_000n;

/**
 * The public transactions the cases start from, all on the testnet bureau `<13064,0>` and listed in
 * the run records named (e2e/runs/, published at app.useopentab.com/evidence/<run>.json). Everything
 * else is read from the chain.
 */
export const ATTACK_SOURCES = {
  /** The CI golden-path run of 20 Nov 2026, the first on the verifiable build. */
  run: '2026-11-20-golden-path-003024Z',
  /** openLine of line 0 (19 Nov 2026), sent by the CI buyer agent's owner. */
  openLine: '0234fb20640e40b9fd3f46a8c61c44625c52f63fe74aaed94a15bb64e58c573f',
  /** openTab of tab 10 on line 0, sent by the buyer agent's wallet. */
  openTab: '6730e815aa2517c53e4004d76bedb866af3f1f9317f630fb957e95c7a5a3ad06',
  /** settleTab of tab 10 (0.4 CCD attached). */
  settleTab: '346aba03b76d859c60379e2e6bc055b47cd8c64861031a50949519b53d67a286',
  /** reportDefault of tab 11 (the same line), which flagged the line's owner. */
  reportDefault: 'b686a1bb0bfab6725f5dba989c0e49d3fa92ca685d5cf970d74d489158465d91',
  line: 0n,
  tab: 10n,
  defaultedTab: 11n,
  seller: 1311n,
  /** The CI run with optional legs of 20 Nov 2026. */
  extendedRun: '2026-11-20-golden-path-extended-082242Z',
  /** Its openLine by the same owner while flagged (tabs 15 and 16 in default), rejected on chain with Flagged. */
  flaggedOpenLine: 'fe4a699d9ccde74a08088ee3bf2ca791932595a947b57ab381ca45869d8d929d',
} as const;

// ------------------------------------------------------------------ facts

/** `Standing::is_flagged`. */
export function flaggedAt(s: Standing, nowMs: bigint): boolean {
  return s.openDefaults > 0 && nowMs < s.flagUntil;
}

/**
 * The standing keys contract.rs `owner_flagged` reads for a line: its own standing key and, for a
 * subject key (T1/T2), the owner's account key. A T0 line has one.
 */
export function standingKeysOf(line: Pick<LineView, 'standingKey' | 'owner'>): StandingKey[] {
  return line.standingKey.kind === 'subject' ? [line.standingKey, { kind: 'account', account: line.owner }] : [line.standingKey];
}

/** `owner_flagged`: any of `standings` is flagged at `nowMs`. */
export function ownerFlaggedAt(standings: readonly Standing[], nowMs: bigint): boolean {
  return standings.some((s) => flaggedAt(s, nowMs));
}

/**
 * The code `openTab` answers on `line` at `nowMs` for a fresh agreement whose signatures do not
 * verify, in the order contract.rs `open_tab` checks: the line exists, is Active, has not run out, its
 * owner is not flagged (`standings`: those of {@link standingKeysOf}); then the buyer's signature.
 */
export function junkOpenTabReject(line: LineView | null, standings: readonly Standing[], nowMs: bigint): BureauErrorName {
  if (line === null) return 'NotFound';
  if (line.status !== 'Active') return 'LineNotActive';
  if (nowMs >= line.validUntil) return 'Expired';
  if (ownerFlaggedAt(standings, nowMs)) return 'Flagged';
  return 'BadSignature';
}

/** What a block showed of a line and its owner, so that an expectation derived from it explains itself. */
export function factsText(lineId: bigint, line: LineView | null, standings: readonly Standing[], nowMs: bigint): string {
  if (line === null) return `line ${lineId} missing`;
  const left = line.validUntil > nowMs ? `${(Number(line.validUntil - nowMs) / 86_400_000) | 0} days left` : 'run out';
  const openDefaults = standings.map((s) => s.openDefaults).join('/');
  return `line ${lineId} ${line.status}, ${left}; owner ${ownerFlaggedAt(standings, nowMs) ? 'flagged' : 'not flagged'} (open defaults ${openDefaults})`;
}

// ------------------------------------------------------------------ answers

/** The expected text of a refusal: `-7308 NotAgentOwner`. */
export function refused(name: BureauErrorName): string {
  return `${bureauErrorCode(name)} ${name}`;
}

/** The node's answer as text: `-7308 NotAgentOwner`, `success`, or `failure <reason>`. */
export function outcomeText(o: DryRunOutcome): string {
  if (o.tag === 'reject') return `${o.code} ${bureauErrorName(o.code) ?? '(not a tab_bureau code)'}`;
  if (o.tag === 'success') return 'success';
  return `failure ${o.reason}`;
}

/** A `check_spend` answer as text: `Go`, `NoGo(9 OverLimit)`, or the call's own outcome when it failed. */
export function spendText(o: DryRunOutcome): string {
  if (o.tag !== 'success' || o.returnValue === null) return outcomeText(o);
  try {
    const d = decodeSpendDecision(o.returnValue);
    return d.go ? 'Go' : `NoGo(${d.code} ${d.reason})`;
  } catch (e) {
    return `undecodable SpendDecision: ${(e as Error).message}`;
  }
}

// ------------------------------------------------------------------ cases

/** A block a group of cases runs at. */
export interface AttackBlock {
  readonly hash: string;
  readonly height: bigint;
  /** Slot time, ms. */
  readonly timeMs: bigint;
}

/** One dry run: what it attempts, the entrypoint, the answer it must get and the call. */
interface CaseSpec<F> {
  readonly name: string;
  readonly entrypoint: string;
  /** The answer it must get (`refused(…)`, `success`, `Go`, `NoGo(…)`), from the block's facts. */
  readonly expect: (f: F) => string;
  readonly call: (f: F) => Omit<DryRunCall, 'entrypoint'>;
  /** A `check_spend` view: its SpendDecision is the answer. */
  readonly spend?: true;
  /** A request the bureau must accept, run next to the refusals it bounds. */
  readonly control?: true;
}

/** What a group's setup read: its block, the checks that make its cases meaningful, and facts to show. */
interface Prepared<F> {
  readonly block: AttackBlock;
  readonly facts: F;
  readonly checks: readonly { readonly name: string; readonly ok: boolean; readonly detail: string }[];
  readonly shown: Readonly<Record<string, string>>;
}

interface GroupSpec<F> {
  /** Where the cases run, e.g. `at the last finalized block`. */
  readonly title: string;
  /** Why at this block. */
  readonly why: string;
  readonly setup: () => Promise<Prepared<F>>;
  readonly cases: readonly CaseSpec<F>[];
}

/** A group with its facts' type erased: case names are known before the setup runs. */
export interface AttackGroup {
  readonly title: string;
  readonly why: string;
  readonly cases: readonly { readonly name: string; readonly entrypoint: string; readonly control?: true }[];
  prepare(): Promise<PreparedGroup>;
}

interface PreparedGroup {
  readonly block: AttackBlock;
  readonly checks: Prepared<unknown>['checks'];
  readonly shown: Readonly<Record<string, string>>;
  /** Runs case `i`: the answer expected and the one the node gave. */
  run(i: number, dry: BureauDryRunner): Promise<{ readonly expected: string; readonly got: string }>;
}

/** The module a bureau ran at a block, as the report names it: `0e9c4127…1229 (what build it is)`. */
export function moduleText(ref: string): string {
  const run = TESTNET_BUREAU_HISTORY.runs.find((r) => r.ref === ref);
  return `${ref.slice(0, 8)}…${ref.slice(-4)} (${run === undefined ? `not a module ${TESTNET_BUREAU_HISTORY.source} lists` : run.note})`;
}

/** `g` with its facts' type erased; `moduleAt`, when the chain can say it, names the module that answered at the block. */
function group<F>(g: GroupSpec<F>, moduleAt?: (blockHash: string) => Promise<string>): AttackGroup {
  return {
    title: g.title,
    why: g.why,
    cases: g.cases.map((c) => ({ name: c.name, entrypoint: c.entrypoint, ...(c.control === true ? { control: true as const } : {}) })),
    prepare: async () => {
      const p = await g.setup();
      // A fact, not a check: a read that fails leaves it unsaid rather than failing the block's cases.
      const module = moduleAt === undefined ? null : await moduleAt(p.block.hash).then(moduleText, (e: unknown) => `not read: ${e instanceof Error ? e.message : String(e)}`);
      return {
        block: p.block,
        checks: p.checks,
        shown: module === null ? p.shown : { ...p.shown, 'bureau module at this block': module },
        run: async (i, dry) => {
          const c = g.cases[i];
          if (c === undefined) throw new Error(`no case ${i}`);
          const expected = c.expect(p.facts);
          const out = await dry.invoke({ entrypoint: c.entrypoint, ...c.call(p.facts) }, p.block.hash);
          return { expected, got: c.spend === true ? spendText(out) : outcomeText(out) };
        },
      };
    },
  };
}

export interface AttackPorts {
  /**
   * Finalized transactions, bureau views at named blocks and, when the chain can read it, the module
   * the bureau ran there (memoized per run, memo.ts).
   */
  readonly chain: Pick<VerifyChain, 'transaction' | 'bureauView' | 'instanceModule'>;
  readonly dryRun: BureauDryRunner;
  readonly bureau: ContractAddress;
  /** Fresh random bytes (the throwaway key, nonces). Default: crypto.getRandomValues. */
  readonly randomBytes?: (n: number) => Uint8Array;
}

/** Runs `f` once, on first use; a failure is kept (each group that needs it reports it). */
function lazy<T>(f: () => Promise<T>): () => Promise<T> {
  let p: Promise<T> | undefined;
  return () => {
    p ??= f();
    return p;
  };
}

type Settled<T> = { readonly status: 'ready'; readonly value: T } | { readonly status: 'failed'; readonly error: string } | { readonly status: 'pending' };

/** {@link lazy}, and what it has come to so far, read without waiting. */
function settledOnce<T>(f: () => Promise<T>): { get(): Promise<T>; state(): Settled<T> } {
  let state: Settled<T> = { status: 'pending' };
  const get = lazy(() =>
    f().then(
      (value) => {
        state = { status: 'ready', value };
        return value;
      },
      (err: unknown) => {
        state = { status: 'failed', error: err instanceof Error ? err.message : String(err) };
        throw err;
      },
    ),
  );
  return { get, state: () => state };
}

/** The groups of cases, reading what they need through `ports` when prepared. */
export function attackGroups(ports: AttackPorts): AttackGroup[] {
  const { chain, dryRun, bureau } = ports;
  const instanceModule = chain.instanceModule?.bind(chain);
  const moduleAt = instanceModule === undefined ? undefined : (blockHash: string): Promise<string> => instanceModule(bureau, blockHash);
  const random = ports.randomBytes ?? ((n: number) => crypto.getRandomValues(new Uint8Array(n)));
  const throwaway = random(32);
  const junkSig = new Uint8Array(64);
  const nonce = (): bigint => random(8).reduce((acc, x) => (acc << 8n) | BigInt(x), 0n);
  const S = ATTACK_SOURCES;

  const tx = async (hash: string): Promise<TxRecord> => {
    const found = await chain.transaction(hash);
    if (found.status !== 'finalized') throw new CliError('chain_unreadable', `transaction ${hash} is ${found.status}`);
    return found.tx;
  };
  /** The parameter and amount of the (outermost) bureau call `entrypoint` of a recorded transaction. */
  const bureauCall = (record: TxRecord, entrypoint: string): { parameter: Uint8Array; amount: bigint } => {
    const call = record.calls.filter((c) => contractAddressEqual(c.contract, bureau) && c.receiveName === `tab_bureau.${entrypoint}`).at(-1);
    if (call === undefined) throw new CliError('chain_unreadable', `transaction ${record.hash} has no tab_bureau.${entrypoint} call`);
    return { parameter: call.parameter, amount: call.amount };
  };
  const view = async <T>(entrypoint: string, parameter: Uint8Array, at: string, decode: (b: Uint8Array) => T): Promise<T> => decode(await chain.bureauView(entrypoint, parameter, at));
  const lineAt = (lineId: bigint, at: string): Promise<LineView | null> => view('lineOf', encodeLineOfParams(lineId), at, decodeLineOfResult);
  const standingAt = (key: StandingKey, at: string): Promise<Standing> => view('standingOf', encodeStandingOfParams(key), at, decodeStandingOfResult);
  const tabAt = (tabId: bigint, at: string): Promise<TabView | null> => view('tabOf', encodeTabOfParams(tabId), at, decodeTabOfResult);
  const sellerAt = (token: bigint, at: string): Promise<SellerView | null> => view('sellerOf', encodeSellerOfParams(token), at, decodeSellerOfResult);
  const lineFactsAt = async (lineId: bigint, at: string): Promise<{ line: LineView | null; standings: Standing[] }> => {
    const line = await lineAt(lineId, at);
    return { line, standings: line === null ? [] : await Promise.all(standingKeysOf(line).map((k) => standingAt(k, at))) };
  };
  const blockOf = (t: TxRecord, which: 'its own' | 'before'): AttackBlock =>
    which === 'its own' ? { hash: t.blockHash, height: t.blockHeight, timeMs: t.blockTime } : { hash: t.parentBlock, height: t.blockHeight - 1n, timeMs: t.blockTime };

  // The run's own transactions, each read once whichever group needs it first.
  const lineSource = lazy(async () => {
    const t = await tx(S.openLine);
    const parameter = bureauCall(t, 'openLine').parameter;
    const params: OpenLineParams = decodeOpenLineParams(parameter);
    if (accountAddressToBase58(params.terms.owner) !== t.sender) throw new CliError('chain_unreadable', `openLine ${S.openLine} was not sent by the owner its terms name`);
    return { parameter, params, owner: t.sender };
  });
  const tabSource = lazy(async () => {
    const t = await tx(S.openTab);
    const parameter = bureauCall(t, 'openTab').parameter;
    const agreement: TabAgreementV1 = decodeOpenTabParams(parameter).agreement;
    if (agreement.lineId !== S.line || agreement.sellerToken !== S.seller) {
      throw new CliError('chain_unreadable', `openTab ${S.openTab} is on line ${agreement.lineId} with seller ${agreement.sellerToken}, not line ${S.line} with seller ${S.seller}`);
    }
    return { record: t, parameter, agreement, buyerWallet: t.sender };
  });

  /** Line terms for the CI buyer agent, as its owner would sign them, with `overrides`. */
  const lineTerms = (line: OpenLineParams, nowMs: bigint, overrides: Partial<LineTermsV1> = {}): LineTermsV1 => ({
    genesis: testnetGenesis(),
    bureau,
    buyerToken: line.terms.buyerToken,
    owner: line.terms.owner,
    sessionKeyHash: sessionKeyHash(line.sessionKey),
    lineLimit: 1_000_000n,
    perSellerMax: 500_000n,
    maxCycleMs: DAY,
    validUntil: nowMs + 7n * DAY,
    nonce: nonce(),
    expiry: nowMs + 15n * MINUTE,
    ...overrides,
  });
  /** openLine with a T0 attestation signed by the throwaway key (not an allow-listed attestor). */
  const openLineParams = (line: OpenLineParams, terms: LineTermsV1, nowMs: bigint): Uint8Array => {
    const attestation = {
      genesis: testnetGenesis(),
      bureau,
      owner: terms.owner,
      termsHash: termsHash(terms),
      vraTx: zeroHash(),
      vaaTx: zeroHash(),
      statementsHash: zeroHash(),
      tier: 0,
      subjectKey: zeroHash(),
      validUntil: nowMs + 15n * MINUTE,
    };
    return encodeOpenLineParams({
      terms,
      sessionKey: line.sessionKey,
      attestation,
      attestorKey: ed25519PublicKey(throwaway),
      attestationSig: ed25519Sign(ConsentAttestationV1Codec.encode(attestation), throwaway),
    });
  };
  /** openTab on `lineId` with the run's seller and all-zero signatures. */
  const openTabParams = (sellerWallet: Uint8Array, nowMs: bigint, lineId: bigint = S.line): Uint8Array => {
    const agreement: TabAgreementV1 = {
      genesis: testnetGenesis(),
      bureau,
      lineId,
      sellerToken: S.seller,
      sellerWallet,
      limit: 1_000_000n,
      cycleMs: 60n * MINUTE,
      graceMs: MINUTE,
      maxLanes: 1,
      priceScheduleHash: zeroHash(),
      termsHash: zeroHash(),
      handshakeHash: zeroHash(),
      nonce: nonce(),
      expiry: nowMs + 10n * MINUTE,
    };
    return encodeOpenTabParams({ agreement, buyerSig: junkSig, sellerSig: junkSig });
  };
  const policy = (overrides: Partial<SellerPolicy> = {}): SellerPolicy => ({
    maxTabLimit: 5_000_000n,
    minBuyerTier: 0,
    minBuyerK: 0,
    minCycleMs: MINUTE,
    maxCycleMs: 7n * DAY,
    maxNewTabsPerDay: 200,
    priceScheduleHash: zeroHash(),
    admitBadgeInvalid: false,
    ...overrides,
  });
  /** A voucher for `tabId` with an all-zero signature. */
  const junkVoucher = (tabId: bigint, lane: number, issuedAt: bigint): SignedVoucher => ({
    voucher: {
      genesis: testnetGenesis(),
      bureau,
      tabId,
      lane,
      seq: 1n,
      ackedCumulative: 1_000n,
      maxPrice: 1_000n,
      requestHash: zeroHash(),
      prevReceiptHash: zeroHash(),
      issuedAt,
    },
    sig: junkSig,
  });
  const check = (name: string, ok: boolean, detail = ''): { name: string; ok: boolean; detail: string } => ({ name, ok, detail });

  // ---------------------------------------------------------------- at the last finalized block
  interface Now {
    readonly timeMs: bigint;
    readonly line: OpenLineParams;
    readonly lineParameter: Uint8Array;
    readonly owner: string;
    readonly buyerWallet: string;
    readonly seller: SellerView;
    readonly closedTab: TabView;
    readonly openTabAnswer: BureauErrorName;
  }
  const now = group<Now>({
    title: 'at the last finalized block',
    why: 'what the bureau answers today; the facts read at this block decide what an openTab on line 0 answers',
    setup: async () => {
      const latest = await dryRun.lastFinalized();
      const [line, tab, facts, seller, closed] = await Promise.all([
        lineSource(),
        tabSource(),
        lineFactsAt(S.line, latest.hash),
        sellerAt(S.seller, latest.hash),
        tabAt(S.tab, latest.hash),
      ]);
      if (seller === null) throw new CliError('chain_unreadable', `seller ${S.seller} is not registered at the last finalized block`);
      if (closed === null) throw new CliError('chain_unreadable', `tab ${S.tab} does not exist at the last finalized block`);
      const openTabAnswer = junkOpenTabReject(facts.line, facts.standings, latest.timeMs);
      return {
        block: latest,
        facts: { timeMs: latest.timeMs, line: line.params, lineParameter: line.parameter, owner: line.owner, buyerWallet: tab.buyerWallet, seller, closedTab: closed, openTabAnswer },
        checks: [check(`tab ${S.tab} is Closed at this block`, closed.status === 'Closed', closed.status)],
        shown: { 'facts read': `${factsText(S.line, facts.line, facts.standings, latest.timeMs)}; tab ${S.tab} ${closed.status}` },
      };
    },
    cases: [
      {
        name: 'wrong owner: openLine sent by the agent wallet, not the agent owner',
        entrypoint: 'openLine',
        expect: () => refused('NotAgentOwner'),
        call: (f) => ({ parameter: openLineParams(f.line, lineTerms(f.line, f.timeMs), f.timeMs), invoker: f.buyerWallet }),
      },
      {
        name: `wrong owner: registerSeller of seller ${S.seller} sent by an account that does not own it`,
        entrypoint: 'registerSeller',
        expect: () => refused('NotAgentOwner'),
        call: (f) => ({ parameter: encodeRegisterSellerParams({ sellerToken: S.seller, sessionKey: f.seller.sessionKey, policy: policy() }), invoker: f.buyerWallet }),
      },
      {
        name: 'unknown attestor: openLine by the owner, attestation signed by a key on no allow-list',
        entrypoint: 'openLine',
        expect: () => refused('UnknownAttestor'),
        call: (f) => ({ parameter: openLineParams(f.line, lineTerms(f.line, f.timeMs), f.timeMs), invoker: f.owner }),
      },
      {
        name: 'expired message: openLine terms whose expiry has passed',
        entrypoint: 'openLine',
        expect: () => refused('Expired'),
        call: (f) => ({ parameter: openLineParams(f.line, lineTerms(f.line, f.timeMs, { expiry: f.timeMs - 1n }), f.timeMs), invoker: f.owner }),
      },
      {
        name: 'wrong domain: openLine terms for another bureau address',
        entrypoint: 'openLine',
        expect: () => refused('WrongDomain'),
        call: (f) => ({ parameter: openLineParams(f.line, lineTerms(f.line, f.timeMs, { bureau: contractAddress(bureau.index, bureau.subindex + 1n) }), f.timeMs), invoker: f.owner }),
      },
      {
        name: 'wrong key: openLine terms whose session key hash is not the pinned key’s',
        entrypoint: 'openLine',
        expect: () => refused('KeyNotBound'),
        call: (f) => ({ parameter: openLineParams(f.line, lineTerms(f.line, f.timeMs, { sessionKeyHash: zeroHash() }), f.timeMs), invoker: f.owner }),
      },
      {
        name: 'wrong agent: openLine for an agent token that does not exist',
        entrypoint: 'openLine',
        expect: () => refused('AgentNotActive'),
        call: (f) => ({ parameter: openLineParams(f.line, lineTerms(f.line, f.timeMs, { buyerToken: 1n << 62n }), f.timeMs), invoker: f.owner }),
      },
      {
        name: `wrong parameter: registerSeller of seller ${S.seller} by its owner with an invalid policy (min_cycle_ms = 0)`,
        entrypoint: 'registerSeller',
        expect: () => refused('SellerPolicy'),
        call: (f) => ({
          parameter: encodeRegisterSellerParams({ sellerToken: S.seller, sessionKey: f.seller.sessionKey, policy: policy({ minCycleMs: 0n }) }),
          invoker: accountAddressToBase58(f.seller.owner),
        }),
      },
      {
        name: `forged signatures: openTab on line ${S.line} with signatures that do not verify (the line's state at this block decides the code)`,
        entrypoint: 'openTab',
        expect: (f) => refused(f.openTabAnswer),
        call: (f) => ({ parameter: openTabParams(f.closedTab.sellerWallet, f.timeMs), invoker: f.buyerWallet }),
      },
      {
        name: 'openTab on a line that does not exist',
        entrypoint: 'openTab',
        expect: () => refused('NotFound'),
        call: (f) => ({ parameter: openTabParams(f.closedTab.sellerWallet, f.timeMs, 1n << 40n), invoker: f.buyerWallet }),
      },
      {
        name: `closeTab of a Closed tab (${S.tab}) by its seller wallet`,
        entrypoint: 'closeTab',
        expect: () => refused('TabNotActive'),
        call: (f) => ({ parameter: encodeCloseTabParams(S.tab), invoker: accountAddressToBase58(f.closedTab.sellerWallet) }),
      },
      {
        name: 'closeTab of a tab that does not exist',
        entrypoint: 'closeTab',
        expect: () => refused('NotFound'),
        call: (f) => ({ parameter: encodeCloseTabParams(1n << 40n), invoker: f.buyerWallet }),
      },
      {
        name: 'wrong amount: 1 µCCD attached to closeTab',
        entrypoint: 'closeTab',
        expect: () => refused('NonZeroAmount'),
        call: (f) => ({ parameter: encodeCloseTabParams(S.tab), invoker: f.buyerWallet, amount: 1n }),
      },
      {
        name: 'malformed parameter: closeTab parameter with a trailing byte',
        entrypoint: 'closeTab',
        expect: () => refused('ParseParams'),
        call: (f) => ({ parameter: Uint8Array.from([...encodeCloseTabParams(S.tab), 0]), invoker: f.buyerWallet }),
      },
      {
        name: 'not the admin: clearFlag of the owner’s standing sent by an account that is not the admin',
        entrypoint: 'clearFlag',
        expect: () => refused('Unauthorized'),
        call: (f) => ({ parameter: encodeClearFlagParams({ key: { kind: 'account', account: accountAddressFromBase58(f.owner) }, evidenceHash: zeroHash() }), invoker: f.buyerWallet }),
      },
      {
        name: `replayed line terms: line ${S.line}’s openLine parameter (public since 19 Nov 2026) sent again (refused by its expiry first)`,
        entrypoint: 'openLine',
        expect: () => refused('Expired'),
        call: (f) => ({ parameter: f.lineParameter, invoker: f.owner }),
      },
    ],
  }, moduleAt);

  // ---------------------------------------------------------------- while tab 10 was Active
  interface TabActive {
    readonly timeMs: bigint;
    readonly parameter: Uint8Array;
    readonly buyerWallet: string;
    readonly tab: TabView;
  }
  const tabActive = group<TabActive>({
    title: `while tab ${S.tab} was Active: the end of its openTab block`,
    why: `tab ${S.tab} Active, its signed agreement not yet expired, line ${S.line} usable and its owner not flagged (run ${S.run})`,
    setup: async () => {
      const { record, parameter, agreement, buyerWallet } = await tabSource();
      const at = blockOf(record, 'its own');
      const [tab, facts] = await Promise.all([tabAt(S.tab, at.hash), lineFactsAt(S.line, at.hash)]);
      if (tab === null) throw new CliError('chain_unreadable', `tab ${S.tab} does not exist at the end of its openTab block`);
      const answer = junkOpenTabReject(facts.line, facts.standings, at.timeMs);
      return {
        block: at,
        facts: { timeMs: at.timeMs, parameter, buyerWallet, tab },
        checks: [
          check(`tab ${S.tab} is Active at this block`, tab.status === 'Active', tab.status),
          check('its signed agreement has not expired at this block', agreement.expiry > at.timeMs, `expiry ${agreement.expiry}, block time ${at.timeMs}`),
          check(`line ${S.line} usable and its owner not flagged (an openTab with forged signatures meets the signature check)`, answer === 'BadSignature', factsText(S.line, facts.line, facts.standings, at.timeMs)),
        ],
        shown: { 'facts read': `${factsText(S.line, facts.line, facts.standings, at.timeMs)}; tab ${S.tab} ${tab.status}, limit ${tab.limit} µCCD, settled ${tab.settledTotal} µCCD` },
      };
    },
    cases: [
      {
        name: 'replayed agreement: the same signed TabAgreementV1 sent again before its expiry',
        entrypoint: 'openTab',
        expect: () => refused('Replay'),
        call: (f) => ({ parameter: f.parameter, invoker: f.buyerWallet }),
      },
      {
        name: `forged signatures: openTab on line ${S.line} with signatures that do not verify`,
        entrypoint: 'openTab',
        expect: () => refused('BadSignature'),
        call: (f) => ({ parameter: openTabParams(f.tab.sellerWallet, f.timeMs), invoker: f.buyerWallet }),
      },
      {
        name: 'over limit: check_spend at settled_total + limit + 1',
        entrypoint: 'check_spend',
        spend: true,
        expect: () => 'NoGo(9 OverLimit)',
        call: (f) => ({ parameter: encodeCheckSpendParams({ tabId: S.tab, amountAfter: f.tab.settledTotal + f.tab.limit + 1n }) }),
      },
      {
        name: 'control: check_spend at settled_total + limit (within the limit)',
        entrypoint: 'check_spend',
        spend: true,
        control: true,
        expect: () => 'Go',
        call: (f) => ({ parameter: encodeCheckSpendParams({ tabId: S.tab, amountAfter: f.tab.settledTotal + f.tab.limit }) }),
      },
      {
        name: 'early reportDefault: cycle 0 before its report window opens',
        entrypoint: 'reportDefault',
        expect: () => refused('TooEarly'),
        call: (f) => ({ parameter: encodeReportDefaultParams({ tabId: S.tab, cycle: 0, vouchers: [], reportSig: null }), invoker: accountAddressToBase58(f.tab.sellerWallet) }),
      },
    ],
  }, moduleAt);

  // ---------------------------------------------------------------- around the settlement of tab 10
  interface Settle {
    readonly parameter: Uint8Array;
    readonly amount: bigint;
    readonly sender: string;
  }
  const settleSource = lazy(async () => {
    const record = await tx(S.settleTab);
    return { record, ...bureauCall(record, 'settleTab') };
  });
  const settleChecks = (amount: bigint) => [check('the settleTab attached CCD (the amount due)', amount > 0n, `${amount} µCCD`)];
  const beforeSettle = group<Settle>({
    title: `just before tab ${S.tab} settled: the block before its settleTab`,
    why: `the real close of tab ${S.tab}, signed by the buyer's session key, was due for exactly the CCD its settleTab attached`,
    setup: async () => {
      const { record, parameter, amount } = await settleSource();
      return { block: blockOf(record, 'before'), facts: { parameter, amount, sender: record.sender }, checks: settleChecks(amount), shown: { 'amount due': `${amount} µCCD` } };
    },
    cases: [
      {
        name: 'wrong amount: the real signed close with the amount due + 1 µCCD attached',
        entrypoint: 'settleTab',
        expect: () => refused('AmountMismatch'),
        call: (f) => ({ parameter: f.parameter, invoker: f.sender, amount: f.amount + 1n }),
      },
      {
        name: 'wrong amount: the real signed close with the amount due - 1 µCCD attached',
        entrypoint: 'settleTab',
        expect: () => refused('AmountMismatch'),
        call: (f) => ({ parameter: f.parameter, invoker: f.sender, amount: f.amount - 1n }),
      },
      {
        name: 'control: the same close with exactly the amount due',
        entrypoint: 'settleTab',
        control: true,
        expect: () => 'success',
        call: (f) => ({ parameter: f.parameter, invoker: f.sender, amount: f.amount }),
      },
    ],
  }, moduleAt);
  const afterSettle = group<Settle>({
    title: `once tab ${S.tab} settled: the end of its settleTab block`,
    why: 'the same close again after it settled: nothing is due',
    setup: async () => {
      const { record, parameter, amount } = await settleSource();
      return { block: blockOf(record, 'its own'), facts: { parameter, amount, sender: record.sender }, checks: settleChecks(amount), shown: {} };
    },
    cases: [
      {
        name: 'replayed settlement: the same close and amount again after it settled',
        entrypoint: 'settleTab',
        expect: () => refused('AmountMismatch'),
        call: (f) => ({ parameter: f.parameter, invoker: f.sender, amount: f.amount }),
      },
    ],
  }, moduleAt);

  // ---------------------------------------------------------------- while the owner was flagged
  interface Flagged {
    readonly timeMs: bigint;
    readonly buyerWallet: string;
    readonly sellerWallet: string;
    readonly tab: TabView;
  }
  const report = (tab: bigint, vouchers: SignedVoucher[]): Uint8Array => encodeReportDefaultParams({ tabId: tab, cycle: 0, vouchers, reportSig: null });
  const cycleEnd = (t: TabView): bigint => t.openedAt + t.cycleMs;
  const flagged = group<Flagged>({
    title: `while the owner was flagged: the end of the reportDefault block of tab ${S.defaultedTab}`,
    why: `tab ${S.defaultedTab} Defaulted by the report and the owner of line ${S.line} flagged (run ${S.run})`,
    setup: async () => {
      const [record, { buyerWallet }] = await Promise.all([tx(S.reportDefault), tabSource()]);
      const at = blockOf(record, 'its own');
      const [tab, facts] = await Promise.all([tabAt(S.defaultedTab, at.hash), lineFactsAt(S.line, at.hash)]);
      if (tab === null) throw new CliError('chain_unreadable', `tab ${S.defaultedTab} does not exist at the end of its reportDefault block`);
      return {
        block: at,
        facts: { timeMs: at.timeMs, buyerWallet, sellerWallet: accountAddressToBase58(tab.sellerWallet), tab },
        checks: [
          check(`tab ${S.defaultedTab} is Defaulted at this block`, tab.status === 'Defaulted', tab.status),
          check(`the owner of line ${S.line} is flagged at this block`, junkOpenTabReject(facts.line, facts.standings, at.timeMs) === 'Flagged', factsText(S.line, facts.line, facts.standings, at.timeMs)),
        ],
        shown: { 'facts read': `${factsText(S.line, facts.line, facts.standings, at.timeMs)}; tab ${S.defaultedTab} ${tab.status}` },
      };
    },
    cases: [
      {
        name: `flagged owner: openTab on line ${S.line} while its owner is flagged`,
        entrypoint: 'openTab',
        expect: () => refused('Flagged'),
        call: (f) => ({ parameter: openTabParams(f.tab.sellerWallet, f.timeMs), invoker: f.buyerWallet }),
      },
      {
        name: `flagged owner: check_spend of the owner’s other tab (${S.tab})`,
        entrypoint: 'check_spend',
        spend: true,
        expect: () => 'NoGo(4 OwnerDefaulted)',
        call: () => ({ parameter: encodeCheckSpendParams({ tabId: S.tab, amountAfter: 1n }) }),
      },
      {
        name: `check_spend of the Defaulted tab (${S.defaultedTab})`,
        entrypoint: 'check_spend',
        spend: true,
        expect: () => 'NoGo(1 TabNotActive)',
        call: () => ({ parameter: encodeCheckSpendParams({ tabId: S.defaultedTab, amountAfter: 1n }) }),
      },
      {
        name: 'report with no debt: reportDefault with no new evidence (no vouchers)',
        entrypoint: 'reportDefault',
        expect: () => refused('NoDebt'),
        call: (f) => ({ parameter: report(S.defaultedTab, []), invoker: f.sellerWallet }),
      },
      {
        name: 'reportDefault with a voucher issued after the reported cycle',
        entrypoint: 'reportDefault',
        expect: () => refused('CycleOutOfRange'),
        call: (f) => ({ parameter: report(S.defaultedTab, [junkVoucher(S.defaultedTab, 0, cycleEnd(f.tab) + 1n)]), invoker: f.sellerWallet }),
      },
      {
        name: 'reportDefault with a voucher on a lane the tab does not have',
        entrypoint: 'reportDefault',
        expect: () => refused('LaneOutOfRange'),
        call: (f) => ({ parameter: report(S.defaultedTab, [junkVoucher(S.defaultedTab, f.tab.maxLanes, cycleEnd(f.tab))]), invoker: f.sellerWallet }),
      },
      {
        name: 'reportDefault with a voucher of another tab',
        entrypoint: 'reportDefault',
        expect: () => refused('WrongDomain'),
        call: (f) => ({ parameter: report(S.defaultedTab, [junkVoucher(S.tab, 0, cycleEnd(f.tab))]), invoker: f.sellerWallet }),
      },
      {
        name: 'reportDefault with a voucher whose signature does not verify',
        entrypoint: 'reportDefault',
        expect: () => refused('BadSignature'),
        call: (f) => ({ parameter: report(S.defaultedTab, [junkVoucher(S.defaultedTab, 0, cycleEnd(f.tab))]), invoker: f.sellerWallet }),
      },
      {
        name: 'reportDefault sent by an account that is not the seller, without a ReportV1 signature',
        entrypoint: 'reportDefault',
        expect: () => refused('Unauthorized'),
        call: (f) => ({ parameter: report(S.defaultedTab, []), invoker: f.buyerWallet }),
      },
    ],
  }, moduleAt);

  // ---------------------------------------------------------------- the openLine refused while flagged
  interface FlaggedLine {
    readonly parameter: Uint8Array;
    readonly sender: string;
  }
  const flaggedLine = group<FlaggedLine>({
    title: 'before the openLine the bureau refused on chain: the block before it',
    why: `its owner was flagged (tabs 15 and 16 in default, run ${S.extendedRun}); the terms and the CI attestation are real and valid`,
    setup: async () => {
      const record = await tx(S.flaggedOpenLine);
      const call = record.rejectedCall;
      if (call === undefined || call === null || !contractAddressEqual(call.contract, bureau) || call.receiveName !== 'tab_bureau.openLine') {
        throw new CliError('chain_unreadable', `transaction ${S.flaggedOpenLine} is not an openLine the bureau rejected`);
      }
      const at = blockOf(record, 'before');
      const params = decodeOpenLineParams(call.parameter);
      const key: StandingKey = params.attestation.tier === 0 ? { kind: 'account', account: params.terms.owner } : { kind: 'subject', subjectKey: params.attestation.subjectKey };
      const standings = await Promise.all(standingKeysOf({ standingKey: key, owner: params.terms.owner }).map((k) => standingAt(k, at.hash)));
      const onChain = record.rejectCode === null ? 'no reject code' : outcomeText({ tag: 'reject', code: record.rejectCode });
      return {
        block: at,
        facts: { parameter: call.parameter, sender: record.sender },
        checks: [
          check('the bureau rejected the transaction on chain with Flagged', record.rejectCode === bureauErrorCode('Flagged'), onChain),
          check('its owner is flagged at this block', ownerFlaggedAt(standings, at.timeMs), `open defaults ${standings.map((s) => s.openDefaults).join('/')}`),
        ],
        shown: { 'on chain': `${S.flaggedOpenLine.slice(0, 12)}… rejected ${onChain}` },
      };
    },
    cases: [
      {
        name: 'flagged owner: openLine with valid terms and a CI attestation while its owner is flagged (the real transaction)',
        entrypoint: 'openLine',
        expect: () => refused('Flagged'),
        call: (f) => ({ parameter: f.parameter, invoker: f.sender }),
      },
    ],
  }, moduleAt);

  return [now, tabActive, beforeSettle, afterSettle, flagged, flaggedLine];
}

// ------------------------------------------------------------------ the run

export interface AttacksOptions {
  /** Dry runs in flight at once. Default 6 (the public node rate-limits). */
  readonly concurrency?: number;
  /** Whole-command budget, ms. Default 60 000. */
  readonly deadlineMs?: number;
  /** When the budget started (the command's start). Default: now. */
  readonly startedAt?: number;
  readonly now?: () => number;
}

/** The facts of one case's report (what `renderAttacks` and `--json` read). */
export const CASE_FACTS = { entrypoint: 'entrypoint', expected: 'expected', got: 'got' } as const;

function caseReport(name: string, entrypoint: string, expected: string, got: string, ok: boolean): Report {
  const rb = new ReportBuilder(name);
  rb.check(`${entrypoint} answers ${expected}`, ok, `got ${got}`);
  rb.fact(CASE_FACTS.entrypoint, entrypoint);
  rb.fact(CASE_FACTS.expected, expected);
  rb.fact(CASE_FACTS.got, got);
  return rb.build();
}

/** Runs every case of `groups` (see the module comment) and reports each, by block. */
export async function verifyAttacks(groups: readonly AttackGroup[], dryRun: BureauDryRunner, opts: AttacksOptions & { readonly retries?: () => number; readonly title?: string } = {}): Promise<Report> {
  const now = opts.now ?? Date.now;
  const deadlineMs = opts.deadlineMs ?? 60_000;
  const started = opts.startedAt ?? now();
  // A group's setup reads its block's facts once; its cases wait for it inside the pool, so the
  // setups run within the same bound and time limit. The pool takes the groups' first cases first
  // (then their second ones, and so on), so every setup starts at once; the report keeps the order.
  const prepared = groups.map((g) => settledOnce(() => g.prepare()));
  const tasks: PoolTask[] = groups.flatMap((g, gi) =>
    g.cases.map((c, ci) => ({
      subject: c.name,
      run: async (): Promise<Report> => {
        let ready: PreparedGroup;
        try {
          ready = await prepared[gi]!.get();
        } catch (err) {
          // The block's facts could not be read: the case was not run. A read that ran out of time
          // is rethrown, so the pool counts the case as not checked.
          if (ranOutOfTime(err)) throw err;
          return caseReport(c.name, c.entrypoint, '?', `not run: ${err instanceof Error ? err.message : String(err)}`, false);
        }
        const { expected, got } = await ready.run(ci, dryRun);
        return caseReport(c.name, c.entrypoint, expected, got, got === expected);
      },
    })),
  );
  const position = groups.flatMap((g) => g.cases.map((_, ci) => ci));
  const order = tasks.map((_, i) => i).sort((a, b) => position[a]! - position[b]! || a - b);
  const pooled = await runPool(
    order.map((i) => tasks[i]!),
    { concurrency: opts.concurrency ?? 6, deadlineMs, startedAt: started, now },
  );
  const results: Report[] = new Array<Report>(tasks.length);
  order.forEach((i, at) => {
    results[i] = pooled.results[at]!;
  });
  const elapsed = now() - started;

  const rb = new ReportBuilder(opts.title ?? 'tab_bureau <13064,0>: requests it must refuse, dry-run on testnet');
  let k = 0;
  let passed = 0;
  groups.forEach((g, gi) => {
    // Settled unless none of its cases started, or the pool abandoned them at the deadline.
    const setup = prepared[gi]!.state();
    const ready = setup.status === 'ready' ? setup.value : null;
    const gb = new ReportBuilder(ready === null ? g.title : `${g.title}, height ${ready.block.height}`);
    gb.fact('why', g.why);
    if (ready !== null) {
      gb.fact('block', ready.block.hash);
      for (const [name, value] of Object.entries(ready.shown)) gb.fact(name, value);
      for (const c of ready.checks) gb.check(c.name, c.ok, c.detail);
    } else gb.check('the block and its facts read', false, setup.status === 'failed' ? setup.error : 'not read in time');
    for (let ci = 0; ci < g.cases.length; ci++, k++) {
      const c = g.cases[ci]!;
      const r = results[k]!;
      // A case the pool could not run (out of time, or it threw) comes back as an error report.
      const row = r.facts[CASE_FACTS.got] === undefined ? caseReport(c.name, c.entrypoint, '?', r.checks[0]?.detail ?? 'not run', false) : r;
      if (row.ok) passed++;
      gb.child(row);
    }
    rb.child(gb.build());
  });
  const total = k;
  // The controls must be accepted (the exact amount due settles; a spend within the limit is Go).
  const controls = groups.reduce((n, g) => n + g.cases.filter((c) => c.control === true).length, 0);
  rb.check('every request answered as expected', passed === total, `${passed} of ${total} (${total - controls} refusals, ${controls} controls)`);
  rb.check(`checked in under ${deadlineMs / 1000} s`, pooled.timedOut === 0 && elapsed < deadlineMs, timeDetail(elapsed, pooled.timedOut, 'case', deadlineMs));
  rb.fact('how', 'dry runs (InvokeInstance) against the state of each block named; nothing signed with an account key, nothing sent');
  rb.fact('cases from', `the public transactions of the CI runs ${ATTACK_SOURCES.run} and ${ATTACK_SOURCES.extendedRun}, and the chain`);
  if (pooled.timedOut > 0) rb.fact(NOT_CHECKED_FACT, `${pooled.timedOut} of ${total}`);
  const retries = opts.retries?.() ?? 0;
  if (retries > 0) rb.fact('node reads retried', retries);
  return rb.build();
}

// ------------------------------------------------------------------ text

function pad(text: string, width: number): string {
  return text + ' '.repeat(Math.max(0, width - [...text].length));
}

/** Widest a table column is padded to; a longer value (an error) runs past it on its own row. */
const MAX_COLUMN = 24;

/**
 * `verify attacks` as text: the verdict, then per block what it is, why the cases run there and the
 * facts read, and a table of the cases (result, entrypoint, expected, got, what it attempts). Every
 * value is printed escaped (report.ts `printable`): nothing from the chain reaches the terminal as a
 * control.
 */
export function renderAttacks(r: Report): string {
  const p = (t: string): string => printable(t);
  const lines = [`${r.ok ? 'PASS' : 'FAIL'} ${p(r.subject)}`];
  for (const c of r.checks) lines.push(`  ${c.ok ? 'ok  ' : 'FAIL'} ${p(c.name)}${c.detail === '' ? '' : `: ${p(c.detail)}`}`);
  for (const [k, v] of Object.entries(r.facts)) lines.push(`  ·    ${p(k)}: ${p(v)}`);
  const rows = r.children.flatMap((g) => g.children);
  const width = (key: string, head: string): number => Math.max(head.length, ...rows.map((c) => Math.min(MAX_COLUMN, [...p(c.facts[key] ?? '')].length)));
  const we = width(CASE_FACTS.entrypoint, 'ENTRYPOINT');
  const wx = width(CASE_FACTS.expected, 'EXPECTED');
  const wg = width(CASE_FACTS.got, 'GOT');
  for (const g of r.children) {
    lines.push('', `${g.ok ? 'PASS' : 'FAIL'} ${p(g.subject)}`);
    for (const [k, v] of Object.entries(g.facts)) lines.push(`  ·    ${p(k)}: ${p(v)}`);
    for (const c of g.checks) lines.push(`  ${c.ok ? 'ok  ' : 'FAIL'} ${p(c.name)}${c.detail === '' ? '' : `: ${p(c.detail)}`}`);
    lines.push(`  RESULT  ${pad('ENTRYPOINT', we)}  ${pad('EXPECTED', wx)}  ${pad('GOT', wg)}  ATTEMPT`);
    for (const c of g.children) {
      lines.push(`  ${c.ok ? 'PASS' : 'FAIL'}    ${pad(p(c.facts[CASE_FACTS.entrypoint] ?? ''), we)}  ${pad(p(c.facts[CASE_FACTS.expected] ?? ''), wx)}  ${pad(p(c.facts[CASE_FACTS.got] ?? ''), wg)}  ${p(c.subject)}`);
    }
  }
  return lines.join('\n');
}

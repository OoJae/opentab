/**
 * A tab_bureau scenario on the fake chain, from the bureau's init block on: one team seller, a team
 * buyer line with two settlements, exact payments, an external T1 buyer that defaults, cures and is
 * cleared, a CIS-8004 registration (a recorded testnet transaction) and a CI line. With `ciTab`, the
 * CI line also opens a tab and settles two cycles (sponsored), as the nightly CI run does.
 */
import { type BureauEvent, encodeClearFlagParams, type LineView, sha256, type Standing, type StandingKey, type TabView, toHex, utf8 } from '@opentab/codec';
import { BureauReader } from '../../src/bureau/reader.js';
import { formatStandingKey } from '../../src/bureau/views.js';
import type { EventSource } from '../../src/chain/types.js';
import { KV, setKv } from '../../src/db/kv.js';
import type { StreamItem } from '../../src/db/rows.js';
import type { Sql } from '../../src/db/sql.js';
import type { Relevance } from '../../src/ingest/fetch.js';
import { Follower } from '../../src/ingest/follower.js';
import type { PinnedModules } from '../../src/ingest/undecodable.js';
import { type Logger, silentLogger } from '../../src/log.js';
import {
  accountBytes,
  addr,
  bureauTx,
  bytes,
  lineView,
  O1,
  O2,
  reportParams,
  sellerView,
  settleParams,
  SPONSOR,
  tabView,
  TEAM,
  transferTx,
  upgradeTx,
  W_METER,
  W_NOTARY,
  W_SCOUT,
} from './builders.js';
import { type BureauState, FakeChain, WATCHED } from './chain.js';
import { recordedBlock } from './fixtures.js';

export const START = 1_000n;
export const DEPLOYER = '3sd3fK6BbwyKVaV3HKFX4e11tJvwKtc71R7driob1jCH1pPx7y';
export const CI_OWNER = '3bo3GZpLcA5mNakdq8uBndAR2JMk2rxYVAryTa3eh1pUYryBNP';
export const CI_WALLET = '4jynW1xpkbChDBbbsSsJTkqzwAZtLvAQemVdLsU5wAiQaPEDF1';
export const EXT_OWNER = addr('external owner');
export const EXT_WALLET = addr('external wallet');
export const EXT_PAYER = addr('external payer');
export const SUBJECT: StandingKey = { kind: 'subject', subjectKey: bytes('subject document') };
export const SUBJECT_TEXT = formatStandingKey(SUBJECT);
export const O2_KEY: StandingKey = { kind: 'account', account: accountBytes(O2) };
export const SELLER_TOKEN = 7n;
export const FLAG_UNTIL = 1_900_000_000_000n;
/** The cut-over: CIS-8004 events above it come from the follower. */
export const CUTOVER = START + 11n;
/** The module the world's bureau is initialized with (synthetic). */
export const INIT_MODULE = toHex(sha256(utf8('module: tab_bureau at init')));

const ZERO: Standing = { k: 0, openLimits: 0n, openDefaults: 0, flagUntil: 0n, defaultsTotal: 0, onTimeCycles: 0 };

interface Mutable {
  sellers: Map<bigint, ReturnType<typeof sellerView>>;
  lines: Map<bigint, LineView>;
  tabs: Map<bigint, TabView>;
  standing: Map<string, Standing>;
  caps: Map<string, bigint>;
}

function snapshot(m: Mutable): BureauState {
  return { sellers: new Map(m.sellers), lines: new Map(m.lines), tabs: new Map(m.tabs), standing: new Map(m.standing), caps: new Map(m.caps) };
}

export interface World {
  readonly chain: FakeChain;
  readonly relevance: Relevance;
  /** Heights of interesting blocks. */
  readonly at: Readonly<Record<string, bigint>>;
}

/**
 * `upgradeTo`: after everything else, DEPLOYER upgrades the bureau from {@link INIT_MODULE} to this
 * module (block `upgrade`).
 */
export function buildWorld(opts: { readonly ciTab?: boolean; readonly upgradeTo?: string } = {}): World {
  const chain = new FakeChain();
  const m: Mutable = { sellers: new Map(), lines: new Map(), tabs: new Map(), standing: new Map(), caps: new Map() };
  const at: Record<string, bigint> = {};
  let h = START;
  const block = (name: string, txs: Parameters<FakeChain['addBlock']>[1], mutate?: () => void): void => {
    mutate?.();
    chain.addBlock(h, txs);
    chain.setBureau(h, snapshot(m));
    at[name] = h;
    h += 1n;
  };
  const ev = (...e: BureauEvent[]): BureauEvent[] => e;

  block('init', [{ ...bureauTx({ label: 'init', sender: DEPLOYER, entrypoint: 'init' }), kind: 'initContract', traces: [], init: { contract: WATCHED.bureau, initName: 'init_tab_bureau', events: [], moduleRef: INIT_MODULE } }]);
  block('registerSeller', [bureauTx({ label: 'registerSeller', sender: O1, entrypoint: 'registerSeller', events: ev({ type: 'SellerRegistered', tokenId: SELLER_TOKEN, policyHash: bytes('policy') }) })], () => {
    m.sellers.set(SELLER_TOKEN, sellerView(O1, W_METER));
  });
  block('openLine', [bureauTx({ label: 'openLine', sender: O2, sponsor: SPONSOR, entrypoint: 'openLine', cost: 40_000n, events: ev({ type: 'LineOpened', lineId: 1n, commitment: bytes('c1') }) })], () => {
    m.lines.set(1n, lineView({ owner: O2, wallet: W_SCOUT, buyerToken: 9n, openTabs: [] }));
    m.standing.set(formatStandingKey(O2_KEY), { ...ZERO, openLimits: 500_000_000n });
    m.caps.set(`${formatStandingKey(O2_KEY)}/0`, 500_000_000n);
  });
  block('openTab', [bureauTx({ label: 'openTab', sender: W_SCOUT, sponsor: SPONSOR, entrypoint: 'openTab', cost: 30_000n, events: ev({ type: 'TabOpened', tabId: 1n, lineId: 1n, sellerToken: SELLER_TOKEN }) })], () => {
    m.tabs.set(1n, tabView({ lineId: 1n, sellerToken: SELLER_TOKEN, sellerOwner: O1, sellerWallet: W_METER }));
    m.lines.set(1n, { ...(m.lines.get(1n) as LineView), openTotal: 100_000_000n, openTabs: [1n] });
  });
  block(
    'settle0',
    [
      bureauTx({
        label: 'settle0',
        sender: W_SCOUT,
        sponsor: SPONSOR,
        entrypoint: 'settleTab',
        cost: 50_000n,
        amount: 3_000_000n,
        parameter: settleParams(1n, 0, [
          { lane: 0, seq: 2n, charged: 2_000_000n },
          { lane: 1, seq: 1n, charged: 1_000_000n },
        ]),
        transfers: [{ to: W_METER, amount: 3_000_000n }],
        events: ev({ type: 'TabSettled', tabId: 1n, cycle: 0, onTime: true, acked: true }, { type: 'CapStepped', lineId: 1n, k: 1 }),
      }),
    ],
    () => {
      m.standing.set(formatStandingKey(O2_KEY), { ...ZERO, k: 1, openLimits: 500_000_000n, onTimeCycles: 1 });
      m.caps.set(`${formatStandingKey(O2_KEY)}/0`, 1_000_000_000n);
    },
  );
  block(
    'settle1',
    [
      bureauTx({
        label: 'settle1',
        sender: W_SCOUT,
        sponsor: SPONSOR,
        entrypoint: 'settleTab',
        cost: 20_000n,
        amount: 3_000_000n,
        parameter: settleParams(1n, 1, [
          { lane: 0, seq: 5n, charged: 5_000_000n },
          { lane: 1, seq: 1n, charged: 1_000_000n },
        ]),
        transfers: [{ to: W_METER, amount: 3_000_000n }],
        events: ev({ type: 'TabSettled', tabId: 1n, cycle: 1, onTime: true, acked: false }),
      }),
    ],
    () => m.standing.set(formatStandingKey(O2_KEY), { ...ZERO, k: 1, openLimits: 500_000_000n, onTimeCycles: 2 }),
  );
  block('exact', [
    { ...transferTx('repair', W_SCOUT, W_NOTARY, 20_000_000n, SPONSOR, 6_000n), index: 0 },
    { ...transferTx('externalExact', EXT_PAYER, W_METER, 1_000_000n, SPONSOR, 4_000n), index: 1 },
    { ...transferTx('unsponsored', EXT_PAYER, addr('somebody'), 1n, null), index: 2 },
  ]);
  block('openLine2', [bureauTx({ label: 'openLine2', sender: EXT_OWNER, sponsor: SPONSOR, entrypoint: 'openLine', cost: 40_000n, events: ev({ type: 'LineOpened', lineId: 2n, commitment: bytes('c2') }) })], () => {
    m.lines.set(2n, lineView({ owner: EXT_OWNER, wallet: EXT_WALLET, buyerToken: 50n, tier: 1, key: SUBJECT }));
    m.standing.set(SUBJECT_TEXT, { ...ZERO, openLimits: 500_000_000n });
    m.standing.set(EXT_OWNER, { ...ZERO });
    m.caps.set(`${SUBJECT_TEXT}/1`, 2_000_000_000n);
    m.caps.set(`${EXT_OWNER}/0`, 500_000_000n);
  });
  block('openTab2', [bureauTx({ label: 'openTab2', sender: EXT_WALLET, sponsor: SPONSOR, entrypoint: 'openTab', events: ev({ type: 'TabOpened', tabId: 2n, lineId: 2n, sellerToken: SELLER_TOKEN }) })], () => {
    m.tabs.set(2n, tabView({ lineId: 2n, sellerToken: SELLER_TOKEN, sellerOwner: O1, sellerWallet: W_METER }));
  });
  block(
    'report',
    [bureauTx({ label: 'report', sender: O1, entrypoint: 'reportDefault', parameter: reportParams(2n, 0, 2), events: ev({ type: 'DefaultReported', tabId: 2n, evidenceHash: bytes('evidence') }) })],
    () => {
      m.tabs.set(2n, { ...(m.tabs.get(2n) as TabView), status: 'Defaulted' });
      const flagged = { ...ZERO, openLimits: 500_000_000n, openDefaults: 1, flagUntil: FLAG_UNTIL, defaultsTotal: 1 };
      m.standing.set(SUBJECT_TEXT, flagged);
      m.standing.set(EXT_OWNER, { ...flagged, openLimits: 0n });
    },
  );
  block(
    'cure',
    [
      bureauTx({
        label: 'cure',
        sender: EXT_WALLET,
        entrypoint: 'settleTab',
        amount: 4_000_000n,
        parameter: settleParams(2n, 0, [{ lane: 0, seq: 4n, charged: 4_000_000n }]),
        transfers: [{ to: W_METER, amount: 4_000_000n }],
        events: ev({ type: 'TabSettled', tabId: 2n, cycle: 0, onTime: false, acked: false }, { type: 'DefaultCured', tabId: 2n }),
      }),
    ],
    () => {
      m.tabs.set(2n, { ...(m.tabs.get(2n) as TabView), status: 'Active' });
      m.standing.set(SUBJECT_TEXT, { ...ZERO, openLimits: 500_000_000n, flagUntil: FLAG_UNTIL, defaultsTotal: 1 });
      m.standing.set(EXT_OWNER, { ...ZERO, flagUntil: FLAG_UNTIL, defaultsTotal: 1 });
    },
  );
  block(
    'clearFlag',
    [
      bureauTx({
        label: 'clearFlag',
        sender: DEPLOYER,
        entrypoint: 'clearFlag',
        parameter: encodeClearFlagParams({ key: SUBJECT, evidenceHash: bytes('cleared') }),
        events: ev({ type: 'FlagCleared', evidenceHash: bytes('cleared') }),
      }),
    ],
    () => m.standing.set(SUBJECT_TEXT, { ...ZERO, openLimits: 500_000_000n, flagUntil: 1_700_000_100_000n, defaultsTotal: 1 }),
  );
  const reg = recordedBlock('CIS-8004 token 1004');
  block('agent', reg.txs);
  block('cis8', recordedBlock('CIS-8 Active').txs);
  block('ciLine', [bureauTx({ label: 'ciLine', sender: CI_OWNER, sponsor: SPONSOR, entrypoint: 'openLine', events: ev({ type: 'LineOpened', lineId: 3n, commitment: bytes('c3') }) })], () => {
    m.lines.set(3n, lineView({ owner: CI_OWNER, wallet: null, buyerToken: 77n, ci: true }));
    m.standing.set(CI_OWNER, { ...ZERO, openLimits: 500_000_000n });
  });
  if (opts.ciTab === true) {
    block('ciOpenTab', [bureauTx({ label: 'ciOpenTab', sender: CI_WALLET, sponsor: SPONSOR, entrypoint: 'openTab', cost: 70_000n, events: ev({ type: 'TabOpened', tabId: 3n, lineId: 3n, sellerToken: SELLER_TOKEN }) })], () => {
      m.tabs.set(3n, tabView({ lineId: 3n, sellerToken: SELLER_TOKEN, sellerOwner: O1, sellerWallet: W_METER }));
      m.lines.set(3n, { ...(m.lines.get(3n) as LineView), openTotal: 100_000_000n, openTabs: [3n] });
    });
    const ciSettle = (label: string, cycle: number, seq: bigint, cost: bigint): void =>
      block(label, [
        bureauTx({
          label,
          sender: CI_WALLET,
          sponsor: SPONSOR,
          entrypoint: 'settleTab',
          cost,
          amount: 1_000_000n,
          parameter: settleParams(3n, cycle, [{ lane: 0, seq, charged: seq * 1_000_000n }]),
          transfers: [{ to: W_METER, amount: 1_000_000n }],
          events: ev({ type: 'TabSettled', tabId: 3n, cycle, onTime: true, acked: true }),
        }),
      ]);
    ciSettle('ciSettle0', 0, 1n, 900_000n);
    ciSettle('ciSettle1', 1, 2n, 800_000n);
  }
  if (opts.upgradeTo !== undefined) block('upgrade', [upgradeTx('upgrade', DEPLOYER, INIT_MODULE, opts.upgradeTo)]);

  const relevance: Relevance = {
    watched: WATCHED,
    sponsors: new Set([SPONSOR]),
    team: new Set([...TEAM, DEPLOYER, CI_OWNER]),
    include: (s: EventSource, height: bigint) => s !== 'cis8004' || height > CUTOVER,
  };
  return { chain, relevance, at };
}

/** A follower over the world; the cursor is reset to just before START unless `resume` is set. */
export async function worldFollower(
  sql: Sql,
  w: World,
  published: StreamItem[] = [],
  opts: { concurrency?: number; window?: number; resume?: boolean; log?: Logger; pinned?: PinnedModules } = {},
): Promise<Follower> {
  if (opts.resume !== true) await setKv(sql, KV.followHeight, (START - 1n).toString());
  return new Follower(
    {
      sql,
      chain: w.chain,
      reader: new BureauReader(w.chain, WATCHED.bureau),
      relevance: w.relevance,
      log: opts.log ?? silentLogger,
      publish: (items) => published.push(...items),
      ...(opts.pinned === undefined ? {} : { pinned: opts.pinned }),
    },
    { concurrency: opts.concurrency ?? 3, window: opts.window ?? 100, pollMs: 1, errorDelayMs: 1 },
  );
}

/** Applies every block of the world. */
export async function followAll(f: Follower): Promise<void> {
  while ((await f.runOnce()) > 0) {
    // keep going until caught up
  }
}

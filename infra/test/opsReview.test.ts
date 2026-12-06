/**
 * scripts/ops/review: the decision record, the command line, the checks before and after the
 * admin's clearFlag / resolveDefault, and the run against a fake chain and a fake admin sender. A
 * dry run never opens the admin key; an execute run refuses a key that is not the bureau's admin.
 * Nothing here talks to a node or reads a key file.
 */
import { spawn } from 'node:child_process';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  accountAddressFromBase58,
  accountAddressToBase58,
  type BureauEvent,
  contractAddress,
  decodeClearFlagParams,
  decodeResolveDefaultParams,
  type LineView,
  sha256,
  type Standing,
  type StandingKey,
  type TabView,
  toHex,
  utf8,
} from '../../packages/codec/src/index.js';
import { reportingSends, reportingSigns, sendReported } from '../../scripts/ops/review/adapters.js';
import { parseReviewArgs } from '../../scripts/ops/review/cli.js';
import { DECISION_FORMAT, DecisionError, decisionTemplate, duplicateTopLevelKey, evidenceHash, parseDecision, PLACEHOLDER } from '../../scripts/ops/review/decision.js';
import { LIST_LIMIT, listDatabaseUrl, listReviews, listSql, type ReviewQueryable } from '../../scripts/ops/review/list.js';
import {
  type AdminSender,
  afterProblems,
  type BureauUpdate,
  decisionProblems,
  eventProblems,
  preconditionProblems,
  recordProblems,
  type ReviewAction,
  type ReviewChain,
  runReview,
  type SendProgress,
  TransactionRejected,
} from '../../scripts/ops/review/review.js';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const BUREAU = contractAddress(13064n, 0n);
const BUREAU_TEXT = '<13064,0>';
const OWNER = accountAddressToBase58(sha256(utf8('test account: owner')));
const ADMIN = accountAddressToBase58(sha256(utf8('test account: admin')));
const OWNER_KEY: StandingKey = { kind: 'account', account: accountAddressFromBase58(OWNER) };
const NOW = 1_795_000_000_000n;
const MODULE_REF = '1d'.repeat(32);
const ZERO: Standing = { k: 0, openLimits: 0n, openDefaults: 0, flagUntil: 0n, defaultsTotal: 0, onTimeCycles: 0 };
const FLAGGED: Standing = { ...ZERO, openLimits: 20_000_000n, openDefaults: 1, defaultsTotal: 1, flagUntil: NOW + 3_600_000n };

/** The template with the operator's reasons written in. */
function filledIn(template: string): string {
  const record = JSON.parse(template) as Record<string, unknown>;
  return `${JSON.stringify({ ...record, reviewer: 'OPS-1', reasons: 'The report was a test double; the seller withdrew it.' }, null, 2)}\n`;
}

function decisionBytes(over: Record<string, unknown> = {}): Uint8Array {
  return utf8(
    JSON.stringify({
      format: DECISION_FORMAT,
      network: 'testnet',
      bureau: BUREAU_TEXT,
      reviewId: '0b6b7a8e-2c36-4a4e-9b0e-5f3c2d1e0a9f',
      action: 'clear_flag',
      standingKey: OWNER,
      decidedAt: '2026-11-26T10:00:00.000Z',
      reviewer: 'OPS-1',
      reasons: 'The report was a test double; the seller withdrew it.',
      transactions: ['ab'.repeat(32)],
      ...over,
    }),
  );
}

describe('the decision record', () => {
  it('parses a valid record and hashes its exact bytes', () => {
    const bytes = decisionBytes();
    expect(parseDecision(bytes)).toMatchObject({ action: 'clear_flag', standingKey: OWNER });
    expect(toHex(evidenceHash(bytes))).toBe(toHex(sha256(bytes)));
    // Whitespace is part of the file: another layout is another evidence hash.
    const spaced = utf8(`${new TextDecoder().decode(bytes)}\n`);
    expect(toHex(evidenceHash(spaced))).not.toBe(toHex(evidenceHash(bytes)));
  });

  it('refuses unknown fields, a tab on clear_flag, no tab on resolve_default, and malformed values', () => {
    const bad = (over: Record<string, unknown>): string => {
      try {
        parseDecision(decisionBytes(over));
        return 'ok';
      } catch (e) {
        expect(e).toBeInstanceOf(DecisionError);
        return (e as Error).message;
      }
    };
    expect(bad({ contact: 'someone@example.com' })).toMatch(/unknown field contact/);
    expect(bad({ tabId: '7' })).toMatch(/clear_flag names no tab/);
    expect(bad({ action: 'resolve_default' })).toMatch(/resolve_default names the tab/);
    expect(bad({ action: 'resolve_default', tabId: '7' })).toBe('ok');
    expect(bad({ action: 'no_change' })).toMatch(/^action/);
    expect(bad({ standingKey: 'nobody' })).toMatch(/^standingKey/);
    expect(bad({ decidedAt: 'yesterday' })).toMatch(/^decidedAt/);
    expect(bad({ transactions: ['xyz'] })).toMatch(/^transactions/);
    expect(bad({ reviewer: '' })).toMatch(/^reviewer/);
    expect(bad({ network: 'mainnet' })).toMatch(/^network/);
    expect(() => parseDecision(utf8('not json'))).toThrow(DecisionError);
  });

  it('writes a template that is refused until the operator writes the reasons', () => {
    const t = decisionTemplate({ bureau: BUREAU_TEXT, reviewId: 'r-1', action: 'resolve_default', standingKey: OWNER, tabId: '9', now: new Date('2026-11-26T10:00:00Z') });
    expect(() => parseDecision(utf8(t))).toThrow(/^reasons: still the template's "FILL IN" text/);
    expect(parseDecision(utf8(filledIn(t)))).toMatchObject({ action: 'resolve_default', tabId: '9', reviewId: 'r-1', decidedAt: '2026-11-26T10:00:00.000Z' });
  });

  it('refuses the placeholder wherever it is left, and only in capitals', () => {
    const msg = (over: Record<string, unknown>): string => {
      try {
        parseDecision(decisionBytes(over));
        return 'ok';
      } catch (e) {
        return (e as Error).message;
      }
    };
    expect(msg({ reasons: `${PLACEHOLDER}: what the request said` })).toMatch(/^reasons: still the template/);
    expect(msg({ reasons: `The seller withdrew the report. ${PLACEHOLDER}: the chain facts` })).toMatch(/^reasons: still the template/);
    expect(msg({ reviewer: `${PLACEHOLDER}` })).toMatch(/^reviewer: still the template/);
    expect(msg({ reasons: 'The owner was asked to fill in the seller’s form; the seller withdrew the report.' })).toBe('ok');
  });

  it('refuses a record whose template reviewer was not replaced', () => {
    const t = decisionTemplate({ bureau: BUREAU_TEXT, reviewId: 'r-1', action: 'clear_flag', standingKey: OWNER, now: new Date('2026-11-26T10:00:00Z') });
    const reasonsOnly = `${JSON.stringify({ ...(JSON.parse(t) as object), reasons: 'The seller withdrew the report.' }, null, 2)}\n`;
    expect(() => parseDecision(utf8(reasonsOnly))).toThrow(/^reviewer: still the template's "FILL IN" text/);
  });

  it('refuses a field that appears twice, whatever the parser would keep', () => {
    const twice = new TextDecoder().decode(decisionBytes()).replace('"reviewer":"OPS-1"', '"reviewer":"OPS-1","reviewer":"OPS-2"');
    expect(() => parseDecision(utf8(twice))).toThrow(/^field reviewer appears twice$/);
    // A repeated key inside a string value is text, not a field.
    expect(parseDecision(decisionBytes({ reasons: 'It said {"reviewer":"x","reviewer":"y"} and \\"quoted\\" text.' }))).toMatchObject({ reviewer: 'OPS-1' });
    expect(duplicateTopLevelKey('{"a":1,"b":[{"a":2}],"c":"a"}')).toBeNull();
    expect(duplicateTopLevelKey('{"a":1, "b":2 ,\n "a" :3}')).toBe('a');
  });

  it('refuses a decision time in the future beyond the clock skew', () => {
    const now = Date.parse('2026-12-06T05:00:00.000Z');
    expect(parseDecision(decisionBytes({ decidedAt: '2026-12-06T05:04:59.000Z' }), now)).toMatchObject({ decidedAt: '2026-12-06T05:04:59.000Z' });
    expect(() => parseDecision(decisionBytes({ decidedAt: '2026-12-06T05:05:01.000Z' }), now)).toThrow(/^decidedAt: .* is in the future/);
  });
});

describe('the command line', () => {
  it('parses both calls and the template, and refuses the rest', () => {
    expect(parseReviewArgs(['clear-flag', '--key', OWNER, '--decision', 'd.json'])).toMatchObject({ command: 'call', action: { kind: 'clearFlag' }, execute: false });
    expect(parseReviewArgs(['resolve-default', '--tab', '7', '--decision', 'd.json', '--execute'])).toMatchObject({ command: 'call', action: { kind: 'resolveDefault', tabId: 7n }, execute: true });
    expect(parseReviewArgs(['template', '--review', 'r-1', '--action', 'clear_flag', '--key', 'ab'.repeat(32)])).toMatchObject({ command: 'template', decisionAction: 'clear_flag' });
    for (const argv of [
      [],
      ['clear-flag', '--decision', 'd.json'],
      ['clear-flag', '--key', 'nope', '--decision', 'd.json'],
      ['clear-flag', '--key', OWNER],
      ['clear-flag', '--key', OWNER, '--tab', '7', '--decision', 'd.json'],
      ['resolve-default', '--decision', 'd.json'],
      ['resolve-default', '--tab', '-1', '--decision', 'd.json'],
      ['resolve-default', '--tab', '7', '--key', OWNER, '--decision', 'd.json'],
      ['template', '--review', 'r-1', '--action', 'resolve_default', '--key', OWNER],
      ['raise', '--decision', 'd.json'],
      ['clear-flag', '--key', OWNER, '--decision', 'd.json', '--force'],
      ['list', '--execute'],
      ['list', '--key', OWNER],
      ['clear-flag', '--key', OWNER, '--decision', 'd.json', '--all'],
    ]) {
      expect(parseReviewArgs(argv), argv.join(' ')).toHaveProperty('error');
    }
  });

  it('parses the read-only list', () => {
    expect(parseReviewArgs(['list'])).toEqual({ command: 'list', all: false, reasons: false });
    expect(parseReviewArgs(['list', '--all', '--reasons'])).toEqual({ command: 'list', all: true, reasons: true });
  });
});

describe('review.ts list', () => {
  const MOD = 'a'.repeat(64);
  type Stored = { id: string; standing_key: string; created_at_ms: string; status: string; has_contact: boolean; tx_hash: string | null; reason: string };
  const TWO: readonly Stored[] = [
    { id: 'r-1', standing_key: OWNER, created_at_ms: String(Number(NOW) - 30 * 3_600_000), status: 'open', has_contact: true, tx_hash: null, reason: 'The default is wrong.' },
    { id: 'r-2', standing_key: 'cd'.repeat(32), created_at_ms: String(Number(NOW) - 90 * 60_000), status: 'resolved', has_contact: false, tx_hash: MOD, reason: 'Paid.' },
  ];
  /** A database holding `stored` (two requests, one of them decided); honours the order and LIMIT; records every query. */
  function db(columns: readonly string[], stored: readonly Stored[] = TWO): ReviewQueryable & { readonly queries: string[] } {
    const queries: string[] = [];
    return {
      queries,
      async query<T>(text: string, params?: readonly unknown[]): Promise<T[]> {
        queries.push(text);
        if (text.includes('information_schema.columns')) return columns.map((column_name) => ({ column_name })) as T[];
        const rows = (text.includes("WHERE status = 'open'") ? stored.filter((r) => r.status === 'open') : [...stored]).sort((a, b) => Number(a.created_at_ms) - Number(b.created_at_ms));
        if (text.includes('created_at_ms DESC')) rows.reverse();
        return rows.slice(0, Number(params?.[0])) as T[];
      },
    };
  }

  it('lists the open requests by id, age and key, never the contact, and reasons only when asked', async () => {
    const d = db(['id', 'standing_key', 'reason', 'contact', 'created_at_ms', 'status', 'tx_hash']);
    const open = await listReviews(d, { all: false, reasons: false, nowMs: Number(NOW) });
    expect(open).toEqual({
      requests: [{ id: 'r-1', received: new Date(Number(NOW) - 30 * 3_600_000).toISOString(), ageHours: 30, status: 'open', standingKey: OWNER, txHash: null, contactGiven: true }],
      order: 'oldest first',
      truncated: false,
    });
    // Every status, newest first.
    const all = await listReviews(d, { all: true, reasons: true, nowMs: Number(NOW) });
    expect(all.order).toBe('newest first');
    expect(all.requests.map((r) => [r.id, r.ageHours, r.txHash, r.reason])).toEqual([
      ['r-2', 1.5, MOD, 'Paid.'],
      ['r-1', 30, null, 'The default is wrong.'],
    ]);
    // Every query only reads, and none selects the contact itself.
    for (const q of d.queries) {
      expect(q).toMatch(/^SELECT /);
      expect(q.replace("(contact IS NOT NULL AND contact <> '') AS has_contact", '')).not.toMatch(/contact/);
    }
  });

  it("reads a database without migration 004's tx_hash column", async () => {
    const d = db(['id', 'standing_key', 'reason', 'contact', 'created_at_ms', 'status']);
    expect((await listReviews(d, { all: false, reasons: false, nowMs: Number(NOW) })).requests[0]?.txHash).toBeNull();
    expect(d.queries.at(-1)).not.toContain('tx_hash');
    expect(listSql({ all: false, reasons: false, txHash: true })).toContain('tx_hash');
  });

  it('--all past the limit keeps the newest requests and says that the rest were left out', async () => {
    const stored: Stored[] = Array.from({ length: LIST_LIMIT + 2 }, (_, i) => ({ ...TWO[1]!, id: `r-${i}`, created_at_ms: String(Number(NOW) - (LIST_LIMIT + 2 - i) * 60_000) }));
    const all = await listReviews(db(['id', 'tx_hash'], stored), { all: true, reasons: false, nowMs: Number(NOW) });
    expect(all.truncated).toBe(true);
    expect(all.requests).toHaveLength(LIST_LIMIT);
    // The newest request is listed; the two oldest are the ones left out.
    expect(all.requests[0]?.id).toBe(`r-${LIST_LIMIT + 1}`);
    expect(all.requests.map((r) => r.id)).not.toContain('r-0');
    expect(all.requests.map((r) => r.id)).not.toContain('r-1');
    const exact = await listReviews(db(['id'], stored.slice(2)), { all: true, reasons: false, nowMs: Number(NOW) });
    expect([exact.requests.length, exact.truncated]).toEqual([LIST_LIMIT, false]);
  });

  it("connects to the public URL under `railway run`, which also sets the private one a laptop cannot reach", () => {
    const PRIVATE = 'postgresql://u:TEST-ONLY@postgres.railway.internal:5432/railway';
    const PUBLIC = 'postgresql://u:TEST-ONLY@proxy.example.test:40000/railway';
    expect(listDatabaseUrl({ DATABASE_URL: PRIVATE, DATABASE_PUBLIC_URL: PUBLIC })).toBe(PUBLIC);
    expect(listDatabaseUrl({ DATABASE_URL: PRIVATE })).toBe(PRIVATE);
    expect(listDatabaseUrl({ DATABASE_URL: PRIVATE, DATABASE_PUBLIC_URL: '' })).toBe(PRIVATE);
    expect(listDatabaseUrl({ DATABASE_URL: '' })).toBeNull();
    expect(listDatabaseUrl({})).toBeNull();
  });
});

const CLEAR: ReviewAction = { kind: 'clearFlag', key: OWNER_KEY };
const RESOLVE: ReviewAction = { kind: 'resolveDefault', tabId: 7n };

function tab(status: TabView['status']): TabView {
  return { lineId: 4n, status } as unknown as TabView;
}
function line(): LineView {
  return { standingKey: OWNER_KEY } as unknown as LineView;
}

describe('the checks', () => {
  it('ties the decision to this bureau, action and key or tab', () => {
    const d = parseDecision(decisionBytes());
    expect(decisionProblems(d, CLEAR, BUREAU_TEXT)).toEqual([]);
    expect(decisionProblems(d, CLEAR, '<1,0>')).toHaveLength(1);
    expect(decisionProblems(d, { kind: 'clearFlag', key: { kind: 'subject', subjectKey: new Uint8Array(32) } }, BUREAU_TEXT)).toHaveLength(1);
    expect(decisionProblems(d, RESOLVE, BUREAU_TEXT)).toHaveLength(2);
    const r = parseDecision(decisionBytes({ action: 'resolve_default', tabId: '7' }));
    expect(decisionProblems(r, RESOLVE, BUREAU_TEXT)).toEqual([]);
    expect(decisionProblems(r, { kind: 'resolveDefault', tabId: 8n }, BUREAU_TEXT)).toHaveLength(1);
  });

  it('sends clearFlag only for a flagged key with a record, resolveDefault only for a Defaulted tab of the decided key', () => {
    const d = parseDecision(decisionBytes());
    expect(preconditionProblems(CLEAR, { nowMs: NOW, standing: FLAGGED }, d)).toEqual([]);
    expect(preconditionProblems(CLEAR, { nowMs: NOW, standing: ZERO }, d)[0]).toMatch(/no record/);
    expect(preconditionProblems(CLEAR, { nowMs: FLAGGED.flagUntil, standing: FLAGGED }, d)[0]).toMatch(/not flagged/);
    const r = parseDecision(decisionBytes({ action: 'resolve_default', tabId: '7' }));
    expect(preconditionProblems(RESOLVE, { nowMs: NOW, tab: tab('Defaulted'), line: line() }, r)).toEqual([]);
    expect(preconditionProblems(RESOLVE, { nowMs: NOW, tab: null }, r)[0]).toMatch(/does not exist/);
    expect(preconditionProblems(RESOLVE, { nowMs: NOW, tab: tab('Active'), line: line() }, r)[0]).toMatch(/not Defaulted/);
    const other = parseDecision(decisionBytes({ action: 'resolve_default', tabId: '7', standingKey: 'cd'.repeat(32) }));
    expect(preconditionProblems(RESOLVE, { nowMs: NOW, tab: tab('Defaulted'), line: line() }, other)[0]).toMatch(/the decision names/);
  });

  it('expects exactly the events of the call, and the state after', () => {
    const ev = sha256(utf8('evidence'));
    const cleared: BureauEvent = { type: 'FlagCleared', evidenceHash: ev };
    const cured: BureauEvent = { type: 'DefaultCured', tabId: 7n };
    expect(eventProblems(CLEAR, ev, [cleared])).toEqual([]);
    expect(eventProblems(CLEAR, ev, [{ type: 'FlagCleared', evidenceHash: sha256(utf8('other')) }])).toHaveLength(1);
    expect(eventProblems(RESOLVE, ev, [cured, cleared])).toEqual([]);
    expect(eventProblems(RESOLVE, ev, [cleared, cured])).toHaveLength(1);
    expect(eventProblems(RESOLVE, ev, [cured])).toHaveLength(1);
    expect(afterProblems(CLEAR, { nowMs: NOW, standing: { ...FLAGGED, flagUntil: NOW } })).toEqual([]);
    expect(afterProblems(CLEAR, { nowMs: NOW, standing: FLAGGED })).toHaveLength(1);
    expect(afterProblems(RESOLVE, { nowMs: NOW, tab: tab('Active') })).toEqual([]);
    expect(afterProblems(RESOLVE, { nowMs: NOW, tab: tab('Defaulted') })).toHaveLength(1);
  });
});

class FakeChain implements ReviewChain {
  standing: Standing = FLAGGED;
  tabStatus: TabView['status'] = 'Defaulted';
  dryRunResult: Awaited<ReturnType<ReviewChain['dryRun']>> = { ok: true, usedEnergy: 1_234n };
  readonly dryRuns: BureauUpdate[] = [];
  reads = 0;
  async assertTestnet() {
    this.reads++;
  }
  async admin() {
    this.reads++;
    return ADMIN;
  }
  moduleRefValue = MODULE_REF;
  async moduleRef() {
    this.reads++;
    return this.moduleRefValue;
  }
  async standingOf() {
    this.reads++;
    return this.standing;
  }
  async tabOf() {
    this.reads++;
    return tab(this.tabStatus);
  }
  async lineOf() {
    this.reads++;
    return line();
  }
  async dryRun(u: BureauUpdate) {
    this.dryRuns.push(u);
    return this.dryRunResult;
  }
}

class FakeSender implements AdminSender {
  readonly address: string;
  readonly sent: BureauUpdate[] = [];
  closed = false;
  events: BureauEvent[] = [];
  onSend: () => void = () => undefined;
  /**
   * Fails the send before it is signed (`'before'`), after signing but before the node answered
   * (`'signed'`: a lost gRPC answer), or after the node accepted it (`'after'`: a finalization
   * timeout, or a TransactionRejected).
   */
  failure: { readonly when: 'before' | 'signed' | 'after'; readonly error: Error } | null = null;
  constructor(address = ADMIN) {
    this.address = address;
  }
  async send(u: BureauUpdate, progress?: SendProgress) {
    this.sent.push(u);
    if (this.failure?.when === 'before') throw this.failure.error;
    progress?.signed?.('ef'.repeat(32));
    if (this.failure?.when === 'signed') throw this.failure.error;
    progress?.accepted?.('ef'.repeat(32));
    if (this.failure?.when === 'after') throw this.failure.error;
    this.onSend();
    return { txHash: 'ef'.repeat(32), events: this.events };
  }
  close() {
    this.closed = true;
  }
}

function run(o: {
  action?: ReviewAction;
  bytes?: Uint8Array;
  execute?: boolean;
  chain?: FakeChain;
  sender?: FakeSender;
  expected?: { moduleRef: string; admin: string };
  logs?: { msg: string; fields?: Record<string, unknown> }[];
}) {
  const chain = o.chain ?? new FakeChain();
  let opened = 0;
  const sender = o.sender ?? new FakeSender();
  return {
    chain,
    sender,
    opened: () => opened,
    result: runReview({
      action: o.action ?? CLEAR,
      decisionBytes: o.bytes ?? decisionBytes(),
      execute: o.execute ?? false,
      bureau: BUREAU,
      bureauText: BUREAU_TEXT,
      chain,
      now: () => Number(NOW),
      expected: o.expected ?? { moduleRef: MODULE_REF, admin: ADMIN },
      log: (msg, fields) => o.logs?.push({ msg, ...(fields === undefined ? {} : { fields }) }),
      openSender: async () => {
        opened++;
        return sender;
      },
    }),
  };
}

describe('runReview', () => {
  it('dry run: checks, dry-runs as the admin with the evidence hash, and never opens the key', async () => {
    const bytes = decisionBytes();
    const r = run({ bytes });
    const result = await r.result;
    expect(result).toMatchObject({ ok: true, mode: 'dry-run', admin: ADMIN, dryRunEnergy: 1_234n, txHash: null, evidenceHash: toHex(sha256(bytes)) });
    expect(r.opened()).toBe(0);
    const u = r.chain.dryRuns[0]!;
    expect(u).toMatchObject({ sender: ADMIN, receiveName: 'tab_bureau.clearFlag', amount: 0n });
    const p = decodeClearFlagParams(u.parameter);
    expect(toHex(p.evidenceHash)).toBe(toHex(sha256(bytes)));
    expect(p.key).toEqual(OWNER_KEY);
  });

  it('stops before the chain on a decision for something else, and before the dry run on a key that is not flagged', async () => {
    const mismatch = run({ bytes: decisionBytes({ standingKey: 'cd'.repeat(32) }) });
    expect((await mismatch.result).ok).toBe(false);
    expect(mismatch.chain.reads).toBe(0);
    const chain = new FakeChain();
    chain.standing = { ...FLAGGED, openDefaults: 0 };
    const clean = run({ chain });
    expect((await clean.result).problems[0]).toMatch(/not flagged/);
    expect(chain.dryRuns).toHaveLength(0);
  });

  it('reports a rejected dry run with its error name', async () => {
    const chain = new FakeChain();
    chain.dryRunResult = { ok: false, rejectCode: -7302, reason: 'RejectedReceive' };
    expect((await run({ chain }).result).problems[0]).toMatch(/rejected: RejectedReceive -7302/);
  });

  it('execute: refuses a key that is not the admin, and closes it', async () => {
    const sender = new FakeSender(OWNER);
    const r = run({ execute: true, sender });
    const result = await r.result;
    expect(result.ok).toBe(false);
    expect(result.problems[0]).toMatch(/is not|admin is/);
    expect(sender.sent).toHaveLength(0);
    expect(sender.closed).toBe(true);
  });

  it('execute: sends from the admin and checks the events and the state after', async () => {
    const bytes = decisionBytes();
    const chain = new FakeChain();
    const sender = new FakeSender();
    sender.events = [{ type: 'FlagCleared', evidenceHash: sha256(bytes) }];
    sender.onSend = () => {
      chain.standing = { ...FLAGGED, flagUntil: NOW };
    };
    const result = await run({ bytes, chain, sender, execute: true }).result;
    expect(result).toMatchObject({ ok: true, mode: 'execute', txHash: 'ef'.repeat(32), problems: [] });
    expect(sender.closed).toBe(true);

    const quiet = new FakeSender();
    const failed = await run({ bytes, sender: quiet, execute: true }).result;
    expect(failed.ok).toBe(false);
    expect(failed.problems).toHaveLength(2);
  });

  it('stops before the dry run when the node disagrees with docs/deployments/testnet.json', async () => {
    expect(recordProblems({ moduleRef: MODULE_REF, admin: ADMIN }, { moduleRef: MODULE_REF, admin: ADMIN })).toEqual([]);
    const chain = new FakeChain();
    chain.moduleRefValue = '2e'.repeat(32);
    const moved = await run({ chain }).result;
    expect(moved.ok).toBe(false);
    expect(moved.problems).toEqual([`the bureau runs module ${'2e'.repeat(32)}, docs/deployments/testnet.json records ${MODULE_REF}`]);
    expect(chain.dryRuns).toHaveLength(0);
    const other = await run({ expected: { moduleRef: MODULE_REF, admin: OWNER } }).result;
    expect(other.problems).toEqual([`the bureau's admin is ${ADMIN}, docs/deployments/testnet.json records ${OWNER}`]);
  });

  it('execute: logs the hash once the node has the transaction, and returns it when the wait then fails', async () => {
    const sender = new FakeSender();
    sender.failure = { when: 'after', error: new Error('timed out waiting for finalization') };
    const logs: { msg: string; fields?: Record<string, unknown> }[] = [];
    const result = await run({ execute: true, sender, logs }).result;
    expect(logs.map((l) => l.msg)).toEqual(['dry run passed', 'signed, sending', 'sent']);
    expect(logs.find((l) => l.msg === 'sent')?.fields).toEqual({ action: 'clearFlag', txHash: 'ef'.repeat(32) });
    expect(result).toMatchObject({ ok: false, mode: 'execute', txHash: 'ef'.repeat(32) });
    expect(result.problems[0]).toMatch(new RegExp(`^transaction ${'ef'.repeat(32)} was sent, but its outcome is not known: timed out .*opentab verify tx ${'ef'.repeat(32)}.*a second clearFlag`));
    expect(sender.closed).toBe(true);

    const refused = new FakeSender();
    refused.failure = { when: 'before', error: new Error('dry run rejected') };
    const notSent = await run({ execute: true, sender: refused }).result;
    expect(notSent).toMatchObject({ ok: false, txHash: null });
    expect(notSent.problems[0]).toBe('the call was not sent: dry run rejected');
  });

  it('execute: a send whose answer was lost after signing may have landed, and says to check its hash', async () => {
    const sender = new FakeSender();
    sender.failure = { when: 'signed', error: new Error('DEADLINE_EXCEEDED') };
    const result = await run({ execute: true, sender }).result;
    expect(result).toMatchObject({ ok: false, txHash: 'ef'.repeat(32) });
    expect(result.problems[0]).toMatch(new RegExp(`^transaction ${'ef'.repeat(32)} may not have been sent: DEADLINE_EXCEEDED\\. Check it \\(opentab verify tx ${'ef'.repeat(32)}\\)`));
    expect(result.problems[0]).not.toMatch(/was not sent/);
  });

  it('execute: a transaction that finalized rejected is reported as rejected, not as unknown', async () => {
    const sender = new FakeSender();
    sender.failure = { when: 'after', error: new TransactionRejected('ef'.repeat(32), 'RejectedReceive code -12') };
    const result = await run({ execute: true, sender }).result;
    expect(result).toMatchObject({ ok: false, txHash: 'ef'.repeat(32) });
    expect(result.problems).toEqual([`transaction ${'ef'.repeat(32)} was rejected on chain: RejectedReceive code -12. It changed nothing; a second run sends a new transaction`]);
  });

  it('sendReported: reports the hash when signed and when accepted, and turns a finalized rejection into TransactionRejected', async () => {
    const HASH = 'cd'.repeat(32);
    const update: BureauUpdate = { sender: ADMIN, contract: BUREAU, receiveName: 'tab_bureau.clearFlag', parameter: new Uint8Array([1]), amount: 0n };
    const order: string[] = [];
    function chainWith(finalize: () => Promise<Record<string, unknown>>) {
      return {
        dryRun: async () => ({ ok: true, usedEnergy: 1_000n }),
        nextNonce: async () => 7n,
        send: async (hex: string) => {
          order.push(`send ${hex}`);
          return HASH;
        },
        waitForFinalization: async () => {
          order.push('wait');
          return finalize();
        },
      } as unknown as Parameters<typeof sendReported>[1];
    }
    const signer = {
      address: ADMIN,
      signUpdate: async () => {
        order.push('sign');
        return { txHash: HASH, blockItemHex: 'beef' };
      },
    };
    const progress: SendProgress = { signed: (h) => order.push(`signed ${h}`), accepted: (h) => order.push(`accepted ${h}`) };
    const outcome = { txHash: HASH, blockHash: 'aa'.repeat(32), ok: true, sender: ADMIN, rejectReason: null, rejectCode: null, contractEvents: [] };
    expect(await sendReported(update, chainWith(async () => outcome), signer, progress)).toEqual(outcome);
    expect(order).toEqual(['sign', `signed ${HASH}`, 'send beef', `accepted ${HASH}`, 'wait']);

    const rejected = sendReported(update, chainWith(async () => ({ ...outcome, ok: false, rejectReason: 'RejectedReceive', rejectCode: -12 })), signer, progress);
    await expect(rejected).rejects.toBeInstanceOf(TransactionRejected);
    await expect(rejected).rejects.toMatchObject({ txHash: HASH, reason: 'RejectedReceive code -12' });

    // A finalization timeout stays an unknown outcome: the error as it came.
    const lost = sendReported(update, chainWith(async () => Promise.reject(new Error('timed out waiting for finalization'))), signer, progress);
    await expect(lost).rejects.toThrow('timed out waiting for finalization');
    await expect(lost).rejects.not.toBeInstanceOf(TransactionRejected);
  });

  it('reportingSigns reports each signed hash and leaves the signer its own `this`', async () => {
    class Signer {
      readonly #address = ADMIN;
      get address() {
        return this.#address;
      }
      async signUpdate() {
        return { txHash: `${this.#address.length}`.padStart(64, '0'), blockItemHex: '00' };
      }
    }
    const seen: string[] = [];
    const watched = reportingSigns(new Signer() as unknown as Parameters<typeof reportingSigns>[0], (h) => seen.push(h));
    expect(watched.address).toBe(ADMIN);
    const signed = await watched.signUpdate({} as never, { energy: 1n, nonce: 1n, expiry: 1n });
    expect(seen).toEqual([signed.txHash]);
  });

  it('reportingSends reports the hash the node returns and leaves every other call to the chain', async () => {
    class Chain {
      readonly #hash = 'ab'.repeat(32);
      async send(_hex: string) {
        return this.#hash;
      }
      async nextNonce(_a: string) {
        return this.#hash.length;
      }
    }
    const seen: string[] = [];
    const watched = reportingSends(new Chain() as unknown as Parameters<typeof reportingSends>[0], (h) => seen.push(h));
    expect(await watched.send('00')).toBe('ab'.repeat(32));
    expect(seen).toEqual(['ab'.repeat(32)]);
    // Methods keep their own `this` (private fields included).
    expect(await watched.nextNonce('x')).toBe(64);
  });

  it('execute: resolveDefault returns the Defaulted tab to Active', async () => {
    const bytes = decisionBytes({ action: 'resolve_default', tabId: '7' });
    const chain = new FakeChain();
    const sender = new FakeSender();
    sender.events = [
      { type: 'DefaultCured', tabId: 7n },
      { type: 'FlagCleared', evidenceHash: sha256(bytes) },
    ];
    sender.onSend = () => {
      chain.tabStatus = 'Active';
    };
    const result = await run({ action: RESOLVE, bytes, chain, sender, execute: true }).result;
    expect(result).toMatchObject({ ok: true, action: 'resolveDefault', subject: 'tab 7' });
    expect(decodeResolveDefaultParams(sender.sent[0]!.parameter).tabId).toBe(7n);
  });
});

/** Runs scripts/ops/review.ts where no key could be. */
function script(args: readonly string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const c = spawn(process.execPath, ['--import', 'tsx', path.join(ROOT, 'scripts/ops/review.ts'), ...args], {
      cwd: ROOT,
      env: { PATH: process.env.PATH ?? '', HOME: '/nonexistent', OPENTAB_KEYS_DIR: '/nonexistent/keys' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    c.stdout.on('data', (d: Buffer) => (stdout += d.toString()));
    c.stderr.on('data', (d: Buffer) => (stderr += d.toString()));
    c.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

describe('scripts/ops/review.ts', () => {
  it('exits 2 with the usage on bad arguments', async () => {
    const r = await script(['clear-flag']);
    expect(r.code).toBe(2);
    expect(r.stderr).toMatch(/usage:/);
  });

  it('list needs the indexer database and says so, printing nothing else', async () => {
    const r = await script(['list']);
    expect(r.code).toBe(2);
    expect(r.stdout).toBe('');
    expect(r.stderr).toMatch(/list reads the indexer database: set DATABASE_URL/);
  });

  it('prints a decision template for the deployed bureau without a node or a key', async () => {
    const r = await script(['template', '--review', 'r-1', '--action', 'clear_flag', '--key', OWNER]);
    expect(r.code).toBe(0);
    expect(() => parseDecision(utf8(r.stdout))).toThrow(DecisionError);
    expect(parseDecision(utf8(filledIn(r.stdout)))).toMatchObject({ bureau: BUREAU_TEXT, standingKey: OWNER, action: 'clear_flag' });
  });
});

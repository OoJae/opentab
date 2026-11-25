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
import { parseReviewArgs } from '../../scripts/ops/review/cli.js';
import { DECISION_FORMAT, DecisionError, decisionTemplate, evidenceHash, parseDecision, PLACEHOLDER } from '../../scripts/ops/review/decision.js';
import {
  type AdminSender,
  afterProblems,
  type BureauUpdate,
  decisionProblems,
  eventProblems,
  preconditionProblems,
  type ReviewAction,
  type ReviewChain,
  runReview,
} from '../../scripts/ops/review/review.js';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const BUREAU = contractAddress(13064n, 0n);
const BUREAU_TEXT = '<13064,0>';
const OWNER = accountAddressToBase58(sha256(utf8('test account: owner')));
const ADMIN = accountAddressToBase58(sha256(utf8('test account: admin')));
const OWNER_KEY: StandingKey = { kind: 'account', account: accountAddressFromBase58(OWNER) };
const NOW = 1_795_000_000_000n;
const ZERO: Standing = { k: 0, openLimits: 0n, openDefaults: 0, flagUntil: 0n, defaultsTotal: 0, onTimeCycles: 0 };
const FLAGGED: Standing = { ...ZERO, openLimits: 20_000_000n, openDefaults: 1, defaultsTotal: 1, flagUntil: NOW + 3_600_000n };

/** The template with the operator's reasons written in. */
function filledIn(template: string): string {
  const record = JSON.parse(template) as Record<string, unknown>;
  return `${JSON.stringify({ ...record, reasons: 'The report was a test double; the seller withdrew it.' }, null, 2)}\n`;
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
    ]) {
      expect(parseReviewArgs(argv), argv.join(' ')).toHaveProperty('error');
    }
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
  constructor(address = ADMIN) {
    this.address = address;
  }
  async send(u: BureauUpdate) {
    this.sent.push(u);
    this.onSend();
    return { txHash: 'ef'.repeat(32), events: this.events };
  }
  close() {
    this.closed = true;
  }
}

function run(o: { action?: ReviewAction; bytes?: Uint8Array; execute?: boolean; chain?: FakeChain; sender?: FakeSender }) {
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

  it('prints a decision template for the deployed bureau without a node or a key', async () => {
    const r = await script(['template', '--review', 'r-1', '--action', 'clear_flag', '--key', OWNER]);
    expect(r.code).toBe(0);
    expect(() => parseDecision(utf8(r.stdout))).toThrow(DecisionError);
    expect(parseDecision(utf8(filledIn(r.stdout)))).toMatchObject({ bureau: BUREAU_TEXT, standingKey: OWNER, action: 'clear_flag' });
  });
});

/**
 * The contract-ops run's journal: a hash is on disk before its transaction is sent, a transaction
 * whose note cannot be written is never sent, a failed run leaves a partial record listing every
 * hash that went out, and a finished one leaves only its complete record. The disk and the chain are
 * fakes; the transactions go through the real `submitUpdate`.
 */
import { type ContractUpdate, type OnboardChain, type OwnerSigner, submitUpdate } from '@opentab/onboard';
import { describe, expect, it } from 'vitest';
import { ACCOUNTS, BUREAU } from '../src/config.js';
import { IN_PROGRESS, type JournalFiles, noting, RunJournal } from '../src/contractOps/journal.js';
import { kindOfEntrypoint, type PartialRun } from '../src/contractOps/record.js';

const H1 = 'a1'.repeat(32);
const H2 = 'b2'.repeat(32);

const CLOSE_LINE: ContractUpdate = { sender: ACCOUNTS.CI_OWNER, contract: BUREAU, receiveName: 'tab_bureau.closeLine', parameter: new Uint8Array(8), amount: 0n };

/** An in-memory e2e/runs: `run.*` is the complete record, `run-partial.*` the partial one. */
function disk(o: { readonly fails?: (file: string) => boolean } = {}) {
  const files = new Map<string, { readonly partial: PartialRun | null; readonly sent: readonly string[] }>();
  const ops: string[] = [];
  const io: JournalFiles<string> = {
    write: async (partial, sent) => {
      const base = partial === null ? 'run' : 'run-partial';
      for (const file of [`${base}.json`, `${base}.md`]) {
        if (o.fails?.(file) === true) throw new Error(`disk full writing ${file}`);
        files.set(file, { partial, sent: sent.map((t) => t.hash) });
      }
      ops.push(`write ${base} [${sent.map((t) => t.hash.slice(0, 2)).join(' ')}]`);
      return base;
    },
    remove: async (partial) => {
      const base = partial ? 'run-partial' : 'run';
      files.delete(`${base}.json`);
      files.delete(`${base}.md`);
      ops.push(`remove ${base}`);
    },
  };
  return { files, ops, io };
}

/** A node that accepts every transaction; `ops` records what was sent, in order. */
function node(ops: string[]): OnboardChain {
  const unused = async (): Promise<never> => {
    throw new Error('not used by submitUpdate');
  };
  return {
    assertTestnet: unused,
    agentOf: unused,
    agentWalletNonce: unused,
    ownerOfKey: unused,
    sellerOf: unused,
    balance: unused,
    status: unused,
    nextNonce: async () => 7n,
    dryRun: async () => ({ ok: true, usedEnergy: 1_000n }),
    send: async (item) => {
      ops.push(`send ${item.slice(0, 2)}`);
      return item;
    },
    waitForFinalization: async (txHash) => ({ txHash, blockHash: 'cc'.repeat(32), ok: true, sender: ACCOUNTS.CI_OWNER, rejectReason: null, rejectCode: null, contractEvents: [] }),
  };
}

/** A key file signer whose block item is its hash, so the fake node hands the hash back. */
function signer(ops: string[], hashes: string[]): OwnerSigner {
  return {
    address: ACCOUNTS.CI_OWNER,
    signUpdate: async () => {
      const txHash = hashes.shift() ?? 'ff'.repeat(32);
      ops.push(`sign ${txHash.slice(0, 2)}`);
      return { txHash, blockItemHex: txHash };
    },
  };
}

/** Sends `update` as run.ts does: the journal notes it between signing and sending. */
function sendWith(journal: RunJournal<string>, ops: string[], hashes: string[], update = CLOSE_LINE) {
  const recorded = noting(signer(ops, hashes), (hash) => journal.note({ hash, kind: kindOfEntrypoint(update.receiveName), sender: 'CI_OWNER', what: 'closeLine 9' }));
  return submitUpdate(update, { chain: node(ops), signer: recorded });
}

describe('the contract-ops journal', () => {
  it('writes each hash to the partial record after signing and before sending', async () => {
    const d = disk();
    const journal = new RunJournal(d.io, () => 'close-line');
    await sendWith(journal, d.ops, [H1]);
    expect(d.ops).toEqual(['sign a1', 'write run-partial [a1]', 'send a1']);
    expect(d.files.get('run-partial.json')).toEqual({ partial: { stoppedIn: 'close-line', reason: IN_PROGRESS }, sent: [H1] });
    expect(journal.sent.map((t) => [t.hash, t.kind, t.sender])).toEqual([[H1, 'closeLine', 'CI_OWNER']]);
  });

  it('never sends a transaction whose note could not be written, nor lists it', async () => {
    const d = disk({ fails: (file) => file === 'run-partial.md' });
    const journal = new RunJournal(d.io, () => 'close-line');
    await expect(sendWith(journal, d.ops, [H1])).rejects.toThrow('disk full writing run-partial.md');
    expect(d.ops).toEqual(['sign a1']);
    expect(journal.sent).toEqual([]);
    // Nothing went out, so a failed run has nothing to record, and the half-written note (its .json
    // names a1) is removed rather than left to list a hash that never went out.
    expect(d.files.get('run-partial.json')?.sent).toEqual([H1]);
    expect(await journal.fail(new Error('stopped'))).toEqual({ kind: 'nothing sent' });
    expect(d.files.size).toBe(0);
  });

  it('keeps the hash of a transaction that went out when the run then fails', async () => {
    const d = disk();
    let stepNow = 'close-line';
    const journal = new RunJournal(d.io, () => stepNow);
    await sendWith(journal, d.ops, [H1]);
    await journal.persist();
    stepNow = 'raise-limit';
    const failed = await journal.fail(new Error('raiseLimit dry run rejected'));
    expect(failed).toEqual({ kind: 'partial written', stoppedIn: 'raise-limit', record: 'run-partial' });
    expect(d.files.get('run-partial.json')).toEqual({ partial: { stoppedIn: 'raise-limit', reason: 'raiseLimit dry run rejected' }, sent: [H1] });
    expect(d.files.has('run.json')).toBe(false);
  });

  it('writes the complete record, then removes the partial one; a later failure leaves it as it is', async () => {
    const d = disk();
    const journal = new RunJournal(d.io, () => 'evidence');
    await sendWith(journal, d.ops, [H1]);
    await sendWith(journal, d.ops, [H2]);
    expect(await journal.finish()).toBe('run');
    expect(d.ops.slice(-2)).toEqual(['write run [a1 b2]', 'remove run-partial']);
    expect([...d.files.keys()].sort()).toEqual(['run.json', 'run.md']);
    // verify demo failing after the record was written: the complete record stands, alone.
    expect(await journal.fail(new Error('verify demo did not pass'))).toEqual({ kind: 'complete' });
    expect([...d.files.keys()].sort()).toEqual(['run.json', 'run.md']);
  });

  it('never leaves a complete .json beside a partial record when writing the complete one fails part way', async () => {
    const d = disk({ fails: (file) => file === 'run.md' });
    const journal = new RunJournal(d.io, () => 'evidence');
    await sendWith(journal, d.ops, [H1]);
    await expect(journal.finish()).rejects.toThrow('disk full writing run.md');
    expect(d.files.has('run.json')).toBe(true);
    const failed = await journal.fail(new Error('disk full writing run.md'));
    expect(failed.kind).toBe('partial written');
    expect([...d.files.keys()].sort()).toEqual(['run-partial.json', 'run-partial.md']);
    expect(d.files.get('run-partial.json')?.partial).toEqual({ stoppedIn: 'evidence', reason: 'disk full writing run.md' });
  });

  it('returns the hashes handed to the node when even the partial record cannot be written', async () => {
    let full = false;
    const d = disk({ fails: () => full });
    const journal = new RunJournal(d.io, () => 'prune');
    await sendWith(journal, d.ops, [H1]);
    full = true;
    // The second transaction's note fails, so it is never sent and is not among the hashes.
    await expect(sendWith(journal, d.ops, [H2])).rejects.toThrow('disk full');
    const failed = await journal.fail(new Error('disk full'));
    expect(failed.kind).toBe('unwritten');
    expect(failed.kind === 'unwritten' ? failed.sent : null).toEqual([H1]);
    expect(d.ops.filter((op) => op.startsWith('send'))).toEqual(['send a1']);
  });
});

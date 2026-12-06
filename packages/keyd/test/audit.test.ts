import { promises as fsp } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  AUDIT_GENESIS_HASH,
  type AuditRecord,
  auditEntryHash,
  FileAuditLog,
  MemoryAuditLog,
  sealedSegmentPath,
  verifyAuditChain,
  verifyAuditLog,
  verifyAuditText,
} from '../src/audit/log.js';
import { KeydError } from '../src/errors.js';
import { tempDir } from './helpers.js';

const record = (i: number): AuditRecord => ({
  method: 'signVoucher',
  keyName: 'buyer',
  keyId: 'ab'.repeat(32),
  messageHash: i.toString(16).padStart(64, '0'),
  outcome: i % 3 === 0 ? 'refused' : 'signed',
  ...(i % 3 === 0 ? { error: 'seq_not_next' } : {}),
});

async function logWith(n: number): Promise<{ file: string; lines: string[] }> {
  const file = path.join(await tempDir(), 'audit', 'audit.jsonl');
  const log = await FileAuditLog.open(file);
  for (let i = 1; i <= n; i++) await log.append(record(i));
  await log.close();
  const text = await fsp.readFile(file, 'utf8');
  return { file, lines: text.slice(0, -1).split('\n') };
}

async function rewrite(file: string, lines: string[]): Promise<void> {
  await fsp.writeFile(file, lines.map((l) => `${l}\n`).join(''), { mode: 0o600 });
}

describe('audit hash chain', () => {
  it('chains each entry to the previous hash with contiguous seq and verifies', async () => {
    const { file, lines } = await logWith(5);
    const entries = lines.map((l) => JSON.parse(l));
    expect(entries[0].prev).toBe(AUDIT_GENESIS_HASH);
    for (let i = 1; i < entries.length; i++) {
      expect(entries[i].prev).toBe(entries[i - 1].hash);
      expect(entries[i].seq).toBe(i + 1);
    }
    const { hash, ...body } = entries[2];
    expect(auditEntryHash(body)).toBe(hash);
    expect(await verifyAuditLog(file)).toEqual({
      ok: true,
      entries: 5,
      start: { seq: 0, hash: AUDIT_GENESIS_HASH },
      head: { seq: 5, hash: entries[4].hash },
    });
    expect((await fsp.stat(file)).mode & 0o777).toBe(0o600);
    expect((await fsp.stat(path.dirname(file))).mode & 0o777).toBe(0o700);
  });

  it('shares fsyncs between concurrent appends and keeps the chain in call order', async () => {
    const file = path.join(await tempDir(), 'audit', 'audit.jsonl');
    const log = await FileAuditLog.open(file);
    const entries = await Promise.all(Array.from({ length: 20 }, (_, i) => log.append(record(i + 1))));
    expect(entries.map((e) => e.seq)).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
    await log.close();
    expect(await verifyAuditLog(file)).toMatchObject({ ok: true, entries: 20 });
  });

  it('continues the chain across reopen', async () => {
    const { file } = await logWith(2);
    const log = await FileAuditLog.open(file);
    expect(log.head().seq).toBe(2);
    await log.append(record(3));
    await log.close();
    expect(await verifyAuditLog(file)).toMatchObject({ ok: true, entries: 3 });
  });

  it('detects an edited field', async () => {
    const { file, lines } = await logWith(4);
    lines[1] = lines[1]!.replace('"signed"', '"refused"');
    await rewrite(file, lines);
    expect(await verifyAuditLog(file)).toEqual({ ok: false, line: 2, reason: 'the entry hash does not match its content' });
  });

  it('detects an edited entry whose own hash was recomputed (the next link breaks)', async () => {
    const { file, lines } = await logWith(4);
    const e = JSON.parse(lines[1]!);
    e.messageHash = 'ff'.repeat(32);
    const { hash: _old, ...body } = e;
    e.hash = auditEntryHash(body);
    lines[1] = JSON.stringify(e);
    await rewrite(file, lines);
    expect(await verifyAuditLog(file)).toMatchObject({ ok: false, line: 3, reason: 'prev does not match the previous entry hash' });
  });

  it('detects a deleted, reordered or duplicated entry, and a cut-off beginning', async () => {
    const { file, lines } = await logWith(4);
    await rewrite(file, lines.slice(2));
    expect(await verifyAuditLog(file)).toMatchObject({ ok: false, line: 1, reason: 'expected seq 1, found 3' });
    await rewrite(file, [lines[0]!, lines[2]!, lines[3]!]);
    expect(await verifyAuditLog(file)).toMatchObject({ ok: false, line: 2 });
    await rewrite(file, [lines[0]!, lines[2]!, lines[1]!, lines[3]!]);
    expect(await verifyAuditLog(file)).toMatchObject({ ok: false, line: 2 });
    await rewrite(file, [lines[0]!, lines[1]!, lines[1]!, lines[2]!]);
    expect(await verifyAuditLog(file)).toMatchObject({ ok: false, line: 3 });
  });

  it('detects garbage, foreign fields and an incomplete last line', () => {
    expect(verifyAuditText('not json\n')).toEqual({ ok: false, line: 1, reason: 'not valid JSON' });
    expect(verifyAuditText('{"v":1}\n')).toEqual({ ok: false, line: 1, reason: 'not an audit entry' });
    expect(verifyAuditText('{"v":1')).toMatchObject({ ok: false, reason: 'the last line is incomplete' });
    const genesis = { seq: 0, hash: AUDIT_GENESIS_HASH };
    expect(verifyAuditText('')).toEqual({ ok: true, entries: 0, start: genesis, head: genesis });
  });

  it('refuses to open a tampered log (keyd will not start on it)', async () => {
    const { file, lines } = await logWith(3);
    lines[0] = lines[0]!.replace('"buyer"', '"other"');
    await rewrite(file, lines);
    await expect(FileAuditLog.open(file)).rejects.toSatisfy((e: unknown) => e instanceof KeydError && e.code === 'audit_corrupt');
  });

  it('cuts a torn last line (a crash mid-append, no signature released) and records the recovery', async () => {
    const { file } = await logWith(3);
    await fsp.appendFile(file, '{"v":1,"seq":4,"ti');
    const log = await FileAuditLog.open(file);
    expect(log.head().seq).toBe(4);
    await log.close();
    const result = await verifyAuditLog(file);
    expect(result).toMatchObject({ ok: true, entries: 4 });
    const last = JSON.parse((await fsp.readFile(file, 'utf8')).trim().split('\n').at(-1)!);
    expect(last).toMatchObject({ outcome: 'recovered', method: 'audit' });
  });

  it('refuses a group-readable log file', async () => {
    const { file } = await logWith(1);
    await fsp.chmod(file, 0o640);
    await expect(FileAuditLog.open(file)).rejects.toSatisfy((e: unknown) => e instanceof KeydError && e.code === 'insecure_permissions');
  });

  it('memory log produces the same verifiable chain', async () => {
    const log = new MemoryAuditLog();
    for (let i = 1; i <= 4; i++) await log.append(record(i));
    expect(verifyAuditText(log.text())).toMatchObject({ ok: true, entries: 4, head: log.head() });
  });
});

describe('audit segments', () => {
  /** A log sealed `times` times: each time `n` more entries, then a start that seals it. */
  async function segmented(times: number, n = 3): Promise<string> {
    const file = path.join(await tempDir(), 'audit', 'audit.jsonl');
    let i = 0;
    for (let t = 0; t <= times; t++) {
      const log = await FileAuditLog.open(file, undefined, { rotateAtBytes: 1 });
      for (let k = 0; k < n; k++) await log.append(record(++i));
      await log.close();
    }
    return file;
  }

  it('seals a large log at startup under its last seq, and the new log continues its chain', async () => {
    const { file, lines } = await logWith(6);
    const last = JSON.parse(lines[5]!);
    const log = await FileAuditLog.open(file, undefined, { rotateAtBytes: 1 });
    expect(log.head().seq).toBe(7);
    await log.append(record(7));
    await log.close();
    const sealed = sealedSegmentPath(file, 6);
    expect(path.basename(sealed)).toBe('audit.6.jsonl');
    expect((await fsp.readFile(sealed, 'utf8')).trim().split('\n')).toEqual(lines);
    expect((await fsp.stat(sealed)).mode & 0o777).toBe(0o600);
    const current = (await fsp.readFile(file, 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
    expect(current[0]).toMatchObject({ seq: 7, prev: last.hash, method: 'audit', outcome: 'rotated', error: 'continues audit.6.jsonl' });
    // The startup check reads the current log alone; the chain check reads every segment and link.
    expect(await verifyAuditLog(file)).toMatchObject({ ok: true, entries: 2, start: { seq: 6, hash: last.hash } });
    expect(await verifyAuditChain(file)).toMatchObject({
      ok: true,
      entries: 8,
      start: { seq: 0, hash: AUDIT_GENESIS_HASH },
      head: { seq: 8 },
      segments: [{ file: sealed, entries: 6 }, { file, entries: 2 }],
    });
    // A small log is not sealed.
    const again = await FileAuditLog.open(file);
    await again.close();
    expect(await verifyAuditChain(file)).toMatchObject({ ok: true, segments: [{}, {}] });
  });

  it('checks every link: an edited or missing segment fails, segments moved away before the oldest do not', async () => {
    const file = await segmented(2);
    const check = await verifyAuditChain(file);
    expect(check).toMatchObject({ ok: true, entries: 11, segments: [{ entries: 3 }, { entries: 4 }, { entries: 4 }] });
    if (!check.ok) return;
    const middle = check.segments[1]!.file;
    const text = await fsp.readFile(middle, 'utf8');
    await fsp.writeFile(middle, text.replace('"signed"', '"refused"'), { mode: 0o600 });
    expect(await verifyAuditChain(file)).toMatchObject({ ok: false, file: middle });
    await fsp.rm(middle);
    expect(await verifyAuditChain(file)).toMatchObject({ ok: false, file, line: 1, reason: expect.stringMatching(/does not continue/) });
    // The oldest segments may be archived off the volume: the chain then starts where the oldest present one does.
    const file2 = await segmented(2);
    const first = (await verifyAuditChain(file2)) as { segments: { file: string; head: unknown }[] };
    await fsp.rm(first.segments[0]!.file);
    expect(await verifyAuditChain(file2)).toMatchObject({ ok: true, entries: 8, start: first.segments[0]!.head });
  });

  it('repeats a seal that stopped after the segment was linked, and refuses a foreign file in its place', async () => {
    const { file } = await logWith(4);
    await fsp.link(file, sealedSegmentPath(file, 4)); // a start that crashed right after this step
    await (await FileAuditLog.open(file, undefined, { rotateAtBytes: 1 })).close();
    expect(await verifyAuditChain(file)).toMatchObject({ ok: true, entries: 5, segments: [{ entries: 4 }, { entries: 1 }] });

    const { file: other } = await logWith(4);
    await fsp.writeFile(sealedSegmentPath(other, 4), 'not this log\n', { mode: 0o600 });
    await expect(FileAuditLog.open(other, undefined, { rotateAtBytes: 1 })).rejects.toSatisfy(
      (e: unknown) => e instanceof KeydError && e.code === 'audit_corrupt',
    );
  });

  it('keeps the log whole on a file system without hard links', async () => {
    const { file } = await logWith(4);
    const link = vi.spyOn(fsp, 'link').mockRejectedValueOnce(Object.assign(new Error('operation not permitted'), { code: 'EPERM' }));
    try {
      const log = await FileAuditLog.open(file, undefined, { rotateAtBytes: 1 });
      expect(log.head().seq).toBe(4);
      await log.close();
    } finally {
      link.mockRestore();
    }
    expect(await verifyAuditChain(file)).toMatchObject({ ok: true, entries: 4, segments: [{ file }] });
  });
});

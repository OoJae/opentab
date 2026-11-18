import { promises as fsp } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  AUDIT_GENESIS_HASH,
  type AuditRecord,
  auditEntryHash,
  FileAuditLog,
  MemoryAuditLog,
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
    expect(await verifyAuditLog(file)).toEqual({ ok: true, entries: 5, head: { seq: 5, hash: entries[4].hash } });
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

  it('detects a deleted, reordered or duplicated entry', async () => {
    const { file, lines } = await logWith(4);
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
    expect(verifyAuditText('')).toEqual({ ok: true, entries: 0, head: { seq: 0, hash: AUDIT_GENESIS_HASH } });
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

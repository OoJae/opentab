import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DailyOwnerBudget } from '@opentab/handshake';
import { afterEach, describe, expect, it } from 'vitest';
import { SqliteOwnerBudgetStore } from '../src/ownerBudgetStore.js';

const DAY = 86_400_000n;
const NOW = 1_764_000_000_000n;
const OWNER = new Uint8Array(32).fill(7);

describe('SqliteOwnerBudgetStore', () => {
  let dir: string | null = null;
  afterEach(async () => {
    if (dir !== null) await rm(dir, { recursive: true, force: true });
    dir = null;
  });

  it("keeps the day's new tabs per owner across a restart, and starts afresh the next UTC day", async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'tabgate-owner-tabs-'));
    const file = path.join(dir, 'gate.sqlite');
    const before = new SqliteOwnerBudgetStore(file);
    const budget = new DailyOwnerBudget(2, before);
    expect(budget.take(OWNER, NOW)).not.toBeNull();
    const release = budget.take(OWNER, NOW);
    expect(budget.take(OWNER, NOW)).toBeNull();
    release?.();
    expect(budget.take(OWNER, NOW)).not.toBeNull();
    before.close();

    // Before the fix the counts lived in memory: a restarted gate gave every owner its allowance again.
    const after = new SqliteOwnerBudgetStore(file);
    const restarted = new DailyOwnerBudget(2, after);
    expect(restarted.used(OWNER, NOW)).toBe(2);
    expect(restarted.take(OWNER, NOW)).toBeNull();
    expect(restarted.take(OWNER, NOW + DAY)).not.toBeNull();
    // The earlier day's rows are dropped once a new day is written.
    expect(after.used(NOW / DAY, '07'.repeat(29))).toBe(0);
    after.close();
  });
});

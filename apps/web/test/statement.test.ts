import { describe, expect, it } from 'vitest';
import { lineComplete, lineTabIds, reconcile, settlementCounts, statementCsv, statementTotals, tabStatement } from '../src/lib/statement.js';
import { statementLine, statementTabs, tx } from './statementWorld.js';

describe('a tab’s statement', () => {
  it('lists its settlements in chain order and checks them against the bureau’s settled total', () => {
    const t = tabStatement(statementTabs()['33']);
    expect(t.openTx).toBe(tx(0x30));
    expect(t.complete).toBe(true);
    expect(t.settlements.map((s) => [s.cycle, s.amount, s.onTime, s.txHash])).toEqual([
      ['0', 6_490_000n, false, tx(0x31)],
      ['3', 6_495_000n, true, tx(0x32)],
    ]);
    expect(t.listedTotal).toBe(12_985_000n);
    expect(t.bureauTotal).toBe(12_985_000n);
    expect(t.matches).toBe(true);
  });

  it('tells a cure by payment from a resolution after review', () => {
    const t = tabStatement(statementTabs()['35']);
    // A DefaultCured beside a settlement of the tab is settleTab's cure; one alone is resolveDefault.
    expect(t.entries.map((e) => e.kind)).toEqual(['defaultReported', 'settled', 'cured', 'defaultReported', 'resolved']);
  });

  it('does not match when the settled total differs, or when a settlement has no amount', () => {
    const record = statementTabs()['33'];
    expect(tabStatement({ ...record, view: { ...record.view, settledTotal: '12985001' } }).matches).toBe(false);
    const events = record.events.map((e) => (e.txHash === tx(0x32) ? { ...e, data: { ...e.data, amountMicroCcd: null } } : e));
    const missing = tabStatement({ ...record, events });
    expect(missing.listedTotal).toBeNull();
    expect(missing.matches).toBe(false);
  });

  it('is incomplete without its TabOpened (the indexer returns a record’s latest 500 events)', () => {
    const record = statementTabs()['33'];
    const t = tabStatement({ ...record, events: record.events.slice(1) });
    expect(t.complete).toBe(false);
    expect(t.openTx).toBeNull();
  });
});

describe('a line’s statement', () => {
  it('names the tabs of the line’s TabOpened events and its open tabs, in id order', () => {
    const line = statementLine();
    expect(lineTabIds(line)).toEqual(['32', '33', '35']);
    expect(lineTabIds({ ...line, view: { ...line.view, openTabs: ['100', '9'] } })).toEqual(['9', '32', '33', '100']);
    expect(lineComplete(line)).toBe(true);
    expect(lineComplete({ ...line, events: line.events.slice(1) })).toBe(false);
  });

  it('adds up the tabs and reconciles only when every tab matches and every tab was read', () => {
    const tabs = Object.values(statementTabs()).map(tabStatement);
    expect(statementTotals(tabs)).toEqual({ settlements: 4, onTime: 2, onTimeUnacked: 0, late: 2, defaults: 2, listed: 32_993_000n, bureau: 32_993_000n });
    expect(settlementCounts(statementTotals(tabs))).toBe('4 (2 on time, 2 late)');
    expect(reconcile({ lineComplete: true, tabs, unread: [] })).toEqual({ ok: true, problems: [] });

    const off = tabStatement({ ...statementTabs()['33'], view: { ...statementTabs()['33'].view, settledTotal: '13000000' } });
    expect(reconcile({ lineComplete: true, tabs: [off], unread: [] }).problems).toEqual([
      'the settlements listed for tab 33 add up to 12.985 CCD; the bureau’s settled total is 13 CCD',
    ]);
    expect(reconcile({ lineComplete: false, tabs, unread: ['35'] })).toEqual({
      ok: false,
      problems: ['the indexer returned only the line’s latest events, so tabs opened before them are not listed', 'tab 35 could not be read'],
    });
  });

  it('writes one CSV row per settlement, in chain order, with exact CCD amounts', () => {
    const settlements = Object.values(statementTabs())
      .map(tabStatement)
      .reverse()
      .flatMap((t) => t.settlements);
    expect(statementCsv(settlements)).toBe(
      [
        'line,tab,seller,cycle,amount_ccd,on_time,tx_hash,block_time,acked,calls',
        `3,32,1494,0,20,true,${tx(0x21)},2026-11-25T14:03:22.000Z,true,20`,
        `3,33,1494,0,6.49,false,${tx(0x31)},2026-11-25T15:30:10.000Z,true,1298`,
        `3,33,1494,3,6.495,true,${tx(0x32)},2026-11-25T16:57:26.000Z,true,1299`,
        `3,35,1495,3,0.008,false,${tx(0x52)},2026-11-26T09:10:00.000Z,true,2`,
        '',
      ].join('\r\n'),
    );
    expect(statementCsv([])).toBe('line,tab,seller,cycle,amount_ccd,on_time,tx_hash,block_time,acked,calls\r\n');
  });

  it('counts an on-time settlement the seller did not acknowledge apart, as the standing record does, and says so in the CSV', () => {
    // Line 1 on testnet: tab 13's settlement of cycle 0 was on time with an empty ack_sig
    // (TabSettled acked false); the owner's standing counts it in onTimeUnackedCycles, not onTimeCycles.
    const record = statementTabs()['32'];
    const events = record.events.map((e) => (e.kind === 'TabSettled' ? { ...e, data: { ...e.data, acked: 'false' } } : e));
    const tabs = [tabStatement({ ...record, events }), tabStatement(statementTabs()['33'])];
    const totals = statementTotals(tabs);
    expect(totals).toMatchObject({ settlements: 3, onTime: 1, onTimeUnacked: 1, late: 1 });
    expect(settlementCounts(totals)).toBe('3 (1 on time, 1 on time without the seller’s acknowledgement, 1 late)');
    expect(statementCsv(tabs.flatMap((t) => t.settlements)).split('\r\n')[1]).toBe(`3,32,1494,0,20,true,${tx(0x21)},2026-11-25T14:03:22.000Z,false,20`);
  });

  it('writes a CSV that a CSV parser reads back: one record per settlement, every field in its column', () => {
    const settlements = Object.values(statementTabs()).flatMap((t) => tabStatement(t).settlements);
    // A cycle the event does not carry as a decimal is written as `?`; a missing amount or call count as an empty field.
    const odd = { ...settlements[0]!, cycle: '?', amount: null, calls: null };
    const rows = parseCsv(statementCsv([...settlements, odd]));
    expect(rows[0]).toEqual(['line', 'tab', 'seller', 'cycle', 'amount_ccd', 'on_time', 'tx_hash', 'block_time', 'acked', 'calls']);
    expect(rows.slice(1).every((r) => r.length === 10)).toBe(true);
    expect(rows).toHaveLength(1 + settlements.length + 1);
    expect(rows.filter((r) => r[3] === '?')).toEqual([['3', '32', '1494', '?', '', 'true', tx(0x21), '2026-11-25T14:03:22.000Z', 'true', '']]);
    // The amounts add up, in CCD, to the bureau's settled totals.
    const micro = rows.slice(1).reduce((sum, r) => sum + (r[4] === '' ? 0n : BigInt(Math.round(Number(r[4]) * 1_000_000))), 0n);
    expect(micro).toBe(32_993_000n);
  });
});

/** A strict RFC 4180 reader (CRLF records, quoted fields with doubled quotes), to read the CSV back. */
function parseCsv(text: string): string[][] {
  expect(text.endsWith('\r\n')).toBe(true);
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') {
        field += '"';
        i++;
      } else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"' && field === '') quoted = true;
    else if (c === ',') {
      row.push(field);
      field = '';
    } else if (c === '\r' && text[i + 1] === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
      i++;
    } else field += c;
  }
  expect(quoted).toBe(false);
  return rows;
}

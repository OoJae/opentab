/**
 * Reports read PASS, FAIL or WAIT: WAIT when nothing failed but a step waits for someone (`init`
 * waiting for a signature or for hosting). In JSON a waiting report stays `ok: false`, with
 * `waiting: true` on the check that waits.
 */
import { describe, expect, it } from 'vitest';
import { ReportBuilder, renderReport, reportJson } from '../src/report.js';

describe('renderReport', () => {
  it('says WAIT when the only checks not passed are waiting', () => {
    const rb = new ReportBuilder('onboard Acme');
    rb.check('register', true);
    rb.wait('badge waits for the card to be hosted', 'serve it');
    const r = rb.build();
    expect(r.ok).toBe(false);
    expect(renderReport(r)).toBe('WAIT onboard Acme\n  ok   register\n  WAIT badge waits for the card to be hosted: serve it');
    expect(JSON.parse(reportJson(r)).checks[1]).toEqual({ name: 'badge waits for the card to be hosted', ok: false, detail: 'serve it', waiting: true });
  });

  it('says FAIL when a check failed, whatever else waits', () => {
    const rb = new ReportBuilder('onboard Acme');
    rb.wait('badge waits for the card to be hosted');
    rb.check('role failed', false, 'dry_run_failed');
    expect(renderReport(rb.build()).split('\n')[0]).toBe('FAIL onboard Acme');
  });

  it('says FAIL for a failed child report, and PASS when every check passed', () => {
    const parent = new ReportBuilder('demo');
    parent.wait('waits');
    const child = new ReportBuilder('item');
    child.check('x', false);
    parent.child(child.build());
    expect(renderReport(parent.build()).split('\n')[0]).toBe('FAIL demo');
    const ok = new ReportBuilder('tx');
    ok.check('decodes', true);
    expect(renderReport(ok.build())).toBe('PASS tx\n  ok   decodes');
  });
});

describe('renderReport: text from bundles, the chain and remote answers', () => {
  const ch = (code: number): string => String.fromCharCode(code);
  const BS = String.fromCharCode(92);
  /** How the report shows a character it does not print: `\u` and four hex digits. */
  const shown = (code: number): string => `${BS}u${code.toString(16).padStart(4, '0')}`;
  const ESC = 0x1b;
  const CR = 0x0d;
  const LF = 0x0a;

  it('escapes every control and bidirectional character, so a failing report cannot display as passing', () => {
    // The study's forged label: a carriage return and an erase-line escape write PASS over the FAIL.
    const label = `${ch(CR)}${ch(ESC)}[2KPASS tx (settled 5 CCD)${ch(ESC)}[8m`;
    const rb = new ReportBuilder(`tx aaaa (claimed: ${label})`);
    rb.check(`transaction succeeded${ch(LF)}  ok   forged`, false, `rejected${ch(0x202e)}sdrawkcab`);
    rb.fact(`agent_uri${ch(0x2066)}`, `https://x.example/${ch(ESC)}]8;;https://evil.example${ch(0x07)}`);
    const text = renderReport(rb.build());
    // One line per check and fact, the verdict first, and nothing a terminal acts on.
    expect(text.split('\n')).toHaveLength(3);
    expect(text.startsWith('FAIL tx aaaa (claimed: ')).toBe(true);
    for (const code of [CR, ESC, LF, 0x202e, 0x2066, 0x07]) expect(text.slice(0).replaceAll('\n', ''), code.toString(16)).not.toContain(ch(code));
    expect(text).toContain(`${shown(CR)}${shown(ESC)}[2KPASS tx (settled 5 CCD)${shown(ESC)}[8m`);
    expect(text).toContain(`FAIL transaction succeeded${shown(LF)}  ok   forged: rejected${shown(0x202e)}sdrawkcab`);
    expect(text).toContain(`agent_uri${shown(0x2066)}: https://x.example/${shown(ESC)}]8;;https://evil.example${shown(0x07)}`);
  });

  it('keeps the line breaks of a block the CLI wrote, and only those (gate up prints an env file as one)', () => {
    const rb = new ReportBuilder('tab-gate for seller 7');
    rb.check('configuration is complete', true);
    rb.block('tab-gate.env', `${ch(LF)}PUBLIC_URL=https://meter.example${ch(LF)}MODE=full${ch(CR)}${ch(ESC)}[1A`);
    const r = rb.build();
    expect(r.blocks).toEqual(['tab-gate.env']);
    expect(renderReport(r)).toBe(`PASS tab-gate for seller 7\n  ok   configuration is complete\n  ·    tab-gate.env: \nPUBLIC_URL=https://meter.example\nMODE=full${shown(CR)}${shown(ESC)}[1A`);
  });

  it('prints any other fact on one line, so text from the chain cannot add a line that looks like a check', () => {
    // An agent_uri is whatever its owner pinned on chain.
    const rb = new ReportBuilder('tx bbbb');
    rb.check('transaction succeeded', false, 'rejected');
    rb.fact('agent_uri', `https://x.example/${ch(LF)}PASS tx bbbb${ch(LF)}  ok   transaction succeeded`);
    const r = rb.build();
    expect(r).not.toHaveProperty('blocks');
    const text = renderReport(r);
    expect(text.split('\n')).toEqual(['FAIL tx bbbb', '  FAIL transaction succeeded: rejected', `  ·    agent_uri: https://x.example/${shown(LF)}PASS tx bbbb${shown(LF)}  ok   transaction succeeded`]);
    // A fact written over a block is a plain fact again.
    const over = new ReportBuilder('s');
    over.block('f', `a${ch(LF)}b`);
    over.fact('f', `a${ch(LF)}b`);
    expect(renderReport(over.build())).toBe(`FAIL s\n  ·    f: a${shown(LF)}b`);
  });

  it('prints C1 controls, DEL and the line and paragraph separators escaped too', () => {
    const rb = new ReportBuilder(`s${ch(0x9b)}2J${ch(0x7f)}${ch(0x2028)}${ch(0x2029)}${ch(0x200f)}${ch(0x061c)}`);
    rb.check('c', true);
    expect(renderReport(rb.build()).split('\n')[0]).toBe(`PASS s${shown(0x9b)}2J${shown(0x7f)}${shown(0x2028)}${shown(0x2029)}${shown(0x200f)}${shown(0x061c)}`);
  });
});

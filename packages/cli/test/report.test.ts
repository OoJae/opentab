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

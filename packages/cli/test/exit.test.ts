/**
 * The CLI ends with `process.exit` (gRPC channels keep the event loop alive). When stdout is a pipe,
 * Node writes to it asynchronously on macOS, so exiting at once cut `verify demo` reports after the
 * first 64 KiB (seen on the 55-item report of e2e/runs/2026-11-20-golden-path-extended-082242Z).
 * The exit must wait until what was written has been flushed.
 */
import { Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { exitAfterFlush } from '../src/io.js';

/** A stream that takes `delayMs` per chunk, recording what it finished writing. */
function slowStream(name: string, done: string[], delayMs = 5): Writable {
  return new Writable({
    highWaterMark: 16,
    write(chunk: Buffer, _enc, cb) {
      setTimeout(() => {
        if (chunk.length > 0) done.push(`${name}:${chunk.length}`);
        cb();
      }, delayMs);
    },
  });
}

describe('exitAfterFlush', () => {
  it('exits only after everything written to stdout and stderr has been flushed', async () => {
    const done: string[] = [];
    const out = slowStream('out', done);
    const err = slowStream('err', done);
    out.write('x'.repeat(200_000));
    out.write('y'.repeat(70_000));
    err.write('e');
    let exited: { code: number; flushed: number } | null = null;
    await exitAfterFlush(3, [out, err], (code) => {
      exited = { code, flushed: done.length };
    });
    expect(exited).toEqual({ code: 3, flushed: 3 });
    expect(done).toEqual(['out:200000', 'err:1', 'out:70000']);
  });

  it('still exits when a stream never flushes, after the time limit', async () => {
    const stuck = new Writable({ write: () => undefined });
    stuck.write('never');
    const started = Date.now();
    let code: number | null = null;
    await exitAfterFlush(1, [stuck], (c) => {
      code = c;
    }, 50);
    expect(code).toBe(1);
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it('still exits when a stream is already closed', async () => {
    const closed = new Writable({ write: (_c, _e, cb) => cb() });
    closed.destroy();
    let code: number | null = null;
    await exitAfterFlush(0, [closed], (c) => {
      code = c;
    }, 1_000);
    expect(code).toBe(0);
  });
});

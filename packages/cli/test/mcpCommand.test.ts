/**
 * `opentab mcp` hands the proxy this CLI's release and its stdout (DOC-34): `opentab mcp tab list`
 * prints the tab records on stdout, not stderr.
 */
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { runMcp } from '../src/commands/mcp.js';
import type { CliIo } from '../src/io.js';

describe('opentab mcp tab list', () => {
  it('prints the records on stdout', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'opentab-mcp-'));
    const state = path.join(dir, 'tabs.json');
    const out: string[] = [];
    const err: string[] = [];
    const io = { stdout: (t: string) => out.push(t), stderr: (t: string) => err.push(t), env: { HOME: dir }, now: () => 0 } as unknown as CliIo;
    expect(await runMcp(['tab', 'list', '--state', state, '--json'], io)).toBe(0);
    expect(err).toEqual([]);
    expect(JSON.parse(out.join(''))).toMatchObject({ file: state, tabs: [] });
  });
});

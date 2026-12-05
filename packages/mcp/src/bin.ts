#!/usr/bin/env node
/**
 * `opentab-mcp`: the buyer's local MCP proxy over stdio. An MCP host starts it (README: `claude mcp
 * add`); stdout carries the MCP stream, so every log line goes to stderr. When the host closes stdin
 * or stops the process, finished cycles are settled (with --settle-on-exit, the current one too),
 * each tab with an amount still unsettled is logged with the command that settles it, and the tabs
 * are released for the next run before it exits. `opentab-mcp tab list` prints the tab records.
 */
import { serveStdio, stderrLog } from './live.js';
import { PROXY_VERSION } from './version.js';

serveStdio(process.argv.slice(2), process.env, stderrLog, undefined, PROXY_VERSION).then(
  (code) => process.exit(code),
  (e: unknown) => {
    stderrLog('error', 'opentab-mcp failed', { error: e instanceof Error ? e.message : String(e) });
    process.exit(1);
  },
);

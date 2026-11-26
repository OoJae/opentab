#!/usr/bin/env node
/**
 * `opentab-mcp`: the buyer's local MCP proxy over stdio. An MCP host starts it (README: `claude mcp
 * add`); stdout carries the MCP stream, so every log line goes to stderr. When the host closes stdin
 * or stops the process, finished cycles are settled (with --settle-on-exit, the current one too)
 * before it exits.
 */
import { serveStdio, stderrLog } from './live.js';

serveStdio(process.argv.slice(2), process.env).then(
  (code) => process.exit(code),
  (e: unknown) => {
    stderrLog('error', 'opentab-mcp failed', { error: e instanceof Error ? e.message : String(e) });
    process.exit(1);
  },
);

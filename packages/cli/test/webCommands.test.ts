/**
 * The `opentab` commands the web app's /build and /verify pages and agentWallet guide show
 * (apps/web/src/guides/commands.ts) must work: each parses with this CLI's own options, names a
 * command its usage lists, and, unless the page marks it as needing the next release, uses only
 * what @useopentab/cli 0.1.4, the latest on npm, has.
 */
import { describe, expect, it } from 'vitest';
import { COMMANDS } from '../../../apps/web/src/guides/commands.js';
import { runCli, USAGE } from '../src/cli.js';
import { RENAMED_VARS } from '../src/config.js';
import type { CliIo } from '../src/io.js';

/** Splits shell text into words: quotes, backslash-newline continuations, leading VAR=value dropped. */
function shellWords(text: string): string[] {
  const out: string[] = [];
  let word: string | null = null;
  let quote: string | null = null;
  for (const ch of text.replace(/\\\n\s*/g, ' ')) {
    if (quote !== null) {
      if (ch === quote) quote = null;
      else word = (word ?? '') + ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      word ??= '';
    } else if (/\s/.test(ch)) {
      if (word !== null) out.push(word);
      word = null;
    } else word = (word ?? '') + ch;
  }
  if (word !== null) out.push(word);
  while (out[0] !== undefined && /^[A-Z_]+=/.test(out[0])) out.shift();
  return out;
}

/**
 * What @useopentab/cli 0.1.6 on npm accepts: the commands of its usage and its options (its
 * `--help`, read 6 Dec 2026 from the published tarball; 0.1.6 lists the same as 0.1.5, its new
 * `--aauth-provider` being an option of `mcp`'s own; `--description` and `--image` are parsed but
 * not listed there, as in dist/bin.js of 0.1.2, read 27 Nov). 0.1.5 adds `verify attacks` and
 * `watch` (with `--notify`). 0.1.4 added `verify erc8004`,
 * `mcp tab list`, `--key-type` and `--namespace` (an EVM session key), `--rpc`, and the options of
 * `mcp tab list`. 0.1.1 to 0.1.3 had the rest; 0.1.0 lacked `verify agents` and `mcp` (`mcp` parses
 * options of its own).
 */
const NPM_LATEST = {
  version: '0.1.6',
  commands: ['verify tx', 'verify settlement', 'verify line', 'verify tab', 'verify receipts', 'verify demo', 'verify agents', 'verify erc8004', 'verify attacks', 'watch', 'init', 'line open', 'line status', 'line close', 'tab status', 'tab settle', 'notary repair', 'gate up', 'mcp'],
  options: [
    'json', 'help', 'version', 'tx', 'settlement', 'bundle', 'offline', 'timeout', 'role', 'name', 'description', 'owner', 'wallet', 'base-url', 'key-name', 'plan', 'cards-dir',
    'owner-key', 'wallet-key', 'step', 'wallet-signature', 'prices', 'max-tab-ccd', 'min-tier', 'min-k', 'tabs-per-day', 'admit-badge-invalid', 'yes', 'no-mcp', 'token',
    'session-key', 'url', 'key', 'max-price', 'through', 'out', 'host-at', 'seller-token', 'upstream', 'public-url', 'mode', 'exact-price', 'image',
    'key-type', 'namespace', 'rpc', 'state', 'seller', 'buyer-token', 'line', 'notify',
  ],
};

const entries = Object.entries(COMMANDS) as [string, { readonly text: string; readonly unreleased?: boolean }][];
const cliCommands = entries.filter(([, c]) => /\bnpx @useopentab\/cli\b/.test(c.text));

function quietIo(err: string[]): CliIo {
  return {
    stdout: () => undefined,
    stderr: (t) => void err.push(t),
    env: {},
    readFile: async () => new Uint8Array(),
    writeFile: async () => undefined,
    fetch: async () => new Response(null, { status: 599 }),
    now: () => 0,
    prompt: async () => '',
  };
}

describe('the commands the web pages show', () => {
  it('splits shell text as a shell would for these commands', () => {
    expect(shellWords(`A=1 npx x init --name "Acme Bot" \\\n  --prices '{"GET /*":"1"}'`)).toEqual(['npx', 'x', 'init', '--name', 'Acme Bot', '--prices', '{"GET /*":"1"}']);
  });

  it('includes every opentab command of both pages', () => {
    expect(cliCommands.length).toBeGreaterThanOrEqual(12);
  });

  it.each(cliCommands)('%s parses with the CLI’s own options', async (_name, c) => {
    const argv = shellWords(c.text).slice(2);
    const err: string[] = [];
    // --help answers once every option has parsed (strictly), before any configuration or network.
    const code = await runCli([...argv, '--help'], quietIo(err), () => {
      throw new Error('no environment in this test');
    });
    expect(code, err.join('')).toBe(0);
    // The command words come before the first option: `init`, or a command and its subcommand.
    const firstOption = argv.findIndex((w) => w.startsWith('--'));
    const lead = firstOption === -1 ? argv : argv.slice(0, firstOption);
    const command = lead.slice(0, lead[0] === 'init' ? 1 : 2).join(' ');
    expect(USAGE).toContain(`\n  ${command} `);
    if (c.unreleased !== true) {
      expect(NPM_LATEST.commands, `${command} is not in ${NPM_LATEST.version}: mark the command unreleased`).toContain(command);
      for (const option of argv.filter((w) => w.startsWith('--')).map((w) => w.slice(2))) {
        expect(NPM_LATEST.options, `--${option} is not in ${NPM_LATEST.version}: mark the command unreleased`).toContain(option);
      }
    }
  });

  it('sets only the variable names the CLI reads: from 0.1.4 the OPENTAB_ names, not the ones 0.1.3 read', () => {
    const old = new Set<string>(Object.values(RENAMED_VARS));
    for (const [name, c] of cliCommands) {
      const vars = [...c.text.replace(/\\\n\s*/g, ' ').matchAll(/(?:^|\s)([A-Z_]+)=/g)].map((m) => m[1]!);
      for (const v of vars) expect(old.has(v), `${name} sets ${v}`).toBe(false);
    }
    expect(COMMANDS.initSeller.text).toMatch(/^OPENTAB_PUBLIC_BASE_URL=/);
    expect(COMMANDS.gateUpFull.text).toMatch(/^OPENTAB_FACILITATOR_URL=/);
  });

  it('shows what 0.1.1 brought as released: verify agents, the companion links, verify demo alone', () => {
    for (const name of ['verifyAgent', 'verifyAgents', 'initBuyerBrowserWallet', 'initResume', 'verifyDemo'] as const) {
      expect('unreleased' in COMMANDS[name], name).toBe(false);
    }
    expect(COMMANDS.verifyDemo.text).toBe('npx @useopentab/cli verify demo');
  });
});

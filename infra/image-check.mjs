#!/usr/bin/env node
/**
 * What .github/workflows/images.yml runs as the service of a built image, through the image's own
 * entrypoint (started as root, as Railway starts it), to check what the entrypoint promises:
 *
 *   node /repo/infra/image-check.mjs --commit <sha> [--uid 1000]
 *   node /repo/infra/image-check.mjs --commit <sha> --keyd-uid 1001 --keyd-state <dir> [--uid 1000]
 *
 * - the service runs as `--uid` (the image's node user, 1000);
 * - it sees the commit the image was built from (OPENTAB_COMMIT, which /healthz reports);
 * - with `--keyd-uid` (the run was given a TEST-ONLY keyd key): keyd runs as that uid (its own user,
 *   1001), its socket answers `opentab-keyd status` for the service, and the service cannot list
 *   keyd's lane state (`--keyd-state`) when the two uids differ.
 *
 * keyd is found as the `opentab-keyd … serve` process started by the same parent (the entrypoint),
 * from /proc (`--proc` in tests), or from `ps` where there is no /proc. Plain Node, no dependency.
 * Exit 0 when every check passes, 1 with one line per failed check, 2 on usage.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';

const KEYD_BIN = path.join(import.meta.dirname, '..', 'packages', 'keyd', 'bin', 'opentab-keyd.mjs');

/** @param {readonly string[]} argv */
const isKeydServe = (argv) => {
  const bin = argv.findIndex((a) => a.endsWith('opentab-keyd.mjs'));
  return bin !== -1 && argv[bin + 1] === 'serve';
};

/**
 * The real uid of every `opentab-keyd … serve` process whose parent is `parent`, from a /proc tree.
 * @param {string} proc
 * @param {number} parent
 * @returns {number[]}
 */
export function keydUids(proc, parent) {
  /** @type {number[]} */
  const out = [];
  for (const pid of readdirSync(proc).filter((p) => /^\d+$/.test(p))) {
    let argv;
    let status;
    try {
      argv = readFileSync(path.join(proc, pid, 'cmdline'), 'utf8').split('\0');
      status = readFileSync(path.join(proc, pid, 'status'), 'utf8');
    } catch {
      continue; // gone, or not ours to read
    }
    if (!isKeydServe(argv) || /^PPid:\s+(\d+)/m.exec(status)?.[1] !== String(parent)) continue;
    const uid = /^Uid:\s+(\d+)/m.exec(status)?.[1];
    if (uid !== undefined) out.push(Number(uid));
  }
  return out;
}

/**
 * The same from `ps -axo uid=,ppid=,command=` output (no /proc: macOS).
 * @param {string} text
 * @param {number} parent
 * @returns {number[]}
 */
export function keydUidsFromPs(text, parent) {
  /** @type {number[]} */
  const out = [];
  for (const line of text.split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (m !== null && Number(m[2]) === parent && isKeydServe(m[3]?.split(/\s+/) ?? [])) out.push(Number(m[1]));
  }
  return out;
}

/**
 * Why this process does not meet `o`; empty when it does.
 * @param {{ commit: string; uid: number; keydUid: number | null; keydState: string | null; proc: string }} o
 * @param {NodeJS.ProcessEnv} env
 * @returns {string[]}
 */
export function imageProblems(o, env) {
  const problems = [];
  const own = typeof process.getuid === 'function' ? process.getuid() : -1;
  if (own !== o.uid) problems.push(`the service runs as uid ${own}, not ${o.uid}`);
  if (env.OPENTAB_COMMIT !== o.commit) problems.push(`the service sees OPENTAB_COMMIT=${JSON.stringify(env.OPENTAB_COMMIT ?? null)}, not ${o.commit}`);
  if (o.keydUid === null) return problems;
  const socket = env.KEYD_SOCKET;
  if (socket === undefined || socket === '') {
    problems.push('the service got no KEYD_SOCKET: keyd did not start');
    return problems;
  }
  const uids = existsSync(o.proc) ? keydUids(o.proc, process.ppid) : keydUidsFromPs(spawnSync('ps', ['-axo', 'uid=,ppid=,command='], { encoding: 'utf8' }).stdout ?? '', process.ppid);
  if (uids.length !== 1 || uids[0] !== o.keydUid) problems.push(`keyd runs as uid ${uids.join(', ') || 'none'}, not ${o.keydUid}`);
  const status = spawnSync(process.execPath, [KEYD_BIN, 'status', '--socket', socket], { encoding: 'utf8', timeout: 30_000 });
  if (status.status !== 0) problems.push(`keyd's socket did not answer status for the service (exit ${status.status}): ${(status.stderr ?? '').trim().split('\n')[0] ?? ''}`);
  if (o.keydState !== null && o.keydUid !== own) {
    try {
      readdirSync(o.keydState);
      problems.push(`the service can list keyd's lane state (${o.keydState})`);
    } catch (e) {
      const code = /** @type {NodeJS.ErrnoException} */ (e).code;
      if (code !== 'EACCES') problems.push(`keyd's lane state (${o.keydState}) could not be checked: ${code ?? String(e)}`);
    }
  }
  return problems;
}

function main() {
  let values;
  try {
    ({ values } = parseArgs({
      options: { commit: { type: 'string' }, uid: { type: 'string', default: '1000' }, 'keyd-uid': { type: 'string' }, 'keyd-state': { type: 'string' }, proc: { type: 'string', default: '/proc' } },
      strict: true,
    }));
  } catch (e) {
    process.stderr.write(`${e instanceof Error ? e.message : String(e)}\n`);
    return 2;
  }
  const int = (/** @type {string | undefined} */ v) => (v !== undefined && /^\d+$/.test(v) ? Number(v) : null);
  const uid = int(values.uid);
  const keydUid = values['keyd-uid'] === undefined ? null : int(values['keyd-uid']);
  if (values.commit === undefined || values.commit === '' || uid === null || (values['keyd-uid'] !== undefined && keydUid === null)) {
    process.stderr.write('usage: image-check.mjs --commit <sha> [--uid 1000] [--keyd-uid 1001 --keyd-state <dir>] [--proc /proc]\n');
    return 2;
  }
  const problems = imageProblems({ commit: values.commit, uid, keydUid, keydState: values['keyd-state'] ?? null, proc: values.proc }, process.env);
  for (const p of problems) process.stderr.write(`image check: ${p}\n`);
  if (problems.length === 0) process.stdout.write(`image check: ok (service uid ${uid}${keydUid === null ? '' : `, keyd uid ${keydUid}`}, commit ${values.commit})\n`);
  return problems.length === 0 ? 0 : 1;
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
  process.exitCode = main();
}

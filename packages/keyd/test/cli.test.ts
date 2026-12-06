import { promises as fsp } from 'node:fs';
import path from 'node:path';
import {
  accountAddressToBase58,
  contractAddress,
  decodeRegisterExternalKeyParams,
  ed25519PublicKey,
  ed25519Verify,
  fromHex,
  PROOF_SCHEME_SOLANA_ED25519,
  SESSION_KEY_NAMESPACE,
  TESTNET_CIS8,
  toHex,
  VoucherV1Codec,
  verifyCis8Canonical,
} from '@opentab/codec';
import { afterEach, describe, expect, it } from 'vitest';
import { type CliIo, runCli } from '../src/cli.js';
import { DEFAULT_PRUNE_INTERVAL_MS, daemonConfigFromEnv, MIN_PRUNE_INTERVAL_MS, type RunningDaemon, startDaemon } from '../src/daemon.js';
import { KeydError } from '../src/errors.js';
import { generateKeyFile } from '../src/keys/keyfile.js';
import { KeydClient } from '../src/rpc/client.js';
import { StaticTabDirectory } from '../src/policy/tabs.js';
import { BUREAU, Lane, tabTerms, tempDir, testBytes32, testSeed } from './helpers.js';

function io(env: NodeJS.ProcessEnv = {}): CliIo & { out: string; err: string } {
  const sink = {
    out: '',
    err: '',
    env,
    stdout: (t: string) => {
      sink.out += t;
    },
    stderr: (t: string) => {
      sink.err += t;
    },
  };
  return sink;
}

const OWNER_ADDR = accountAddressToBase58(testBytes32('cli owner'));

describe('opentab-keyd CLI', () => {
  it('keygen prints only the public key and the CIS-8 ExternalKeyId, and writes a 0600 file', async () => {
    const dir = path.join(await tempDir(), 'keys');
    const t = io({ KEYD_KEY_DIR: dir });
    expect(await runCli(['keygen', '--role', 'buyer', '--name', 'scout'], t)).toBe(0);
    const out = JSON.parse(t.out);
    expect(out).toMatchObject({ name: 'scout', role: 'buyer', externalKeyId: { namespace: SESSION_KEY_NAMESPACE, keyType: 'ed25519' } });
    expect(Object.keys(out).sort()).toEqual(['externalKeyId', 'externalKeyIdHex', 'file', 'name', 'publicKey', 'role', 'sessionKeyHash']);
    const file = JSON.parse(await fsp.readFile(path.join(dir, 'scout.key.json'), 'utf8'));
    expect(t.out).not.toContain(file.seed);
    expect(ed25519PublicKey(fromHex(file.seed, 32))).toEqual(fromHex(out.publicKey, 32));
    expect((await fsp.stat(path.join(dir, 'scout.key.json'))).mode & 0o777).toBe(0o600);
    // never overwrites
    const again = io({ KEYD_KEY_DIR: dir });
    expect(await runCli(['keygen', '--role', 'seller', '--name', 'scout'], again)).toBe(1);
    expect(again.err).toMatch(/key_file_invalid/);
  });

  it('keygen validates its arguments', async () => {
    const dir = await tempDir();
    const t = io();
    expect(await runCli(['keygen', '--role', 'admin', '--key-dir', dir], t)).toBe(1);
    expect(t.err).toMatch(/invalid_params/);
    expect(await runCli(['keygen', '--key-dir', dir], io())).toBe(1);
    expect(await runCli(['keygen', '--role', 'buyer', '--bogus', 'x'], io())).toBe(1);
  });

  it('cis8-proof signs the CIS-8 canonical bytes (solana-ed25519) and builds the registerExternalKey parameter', async () => {
    const dir = await tempDir();
    const key = await generateKeyFile(dir, 'scout', 'buyer');
    const t = io();
    expect(await runCli(['cis8-proof', '--key', 'scout', '--account', OWNER_ADDR, '--key-dir', dir], t)).toBe(0);
    const out = JSON.parse(t.out);
    expect(out.proofScheme).toBe(PROOF_SCHEME_SOLANA_ED25519);
    expect(out.contract).toBe('<12801,0>');
    const input = { account: testBytes32('cli owner'), externalKey: key.keyId, proofScheme: PROOF_SCHEME_SOLANA_ED25519, contract: TESTNET_CIS8 };
    expect(verifyCis8Canonical(input, fromHex(out.signature, 64))).toBe(true);
    const params = decodeRegisterExternalKeyParams(fromHex(out.registerExternalKeyParameter));
    expect(params.externalKey).toEqual(key.keyId);
    expect(params.proof).toEqual({ scheme: PROOF_SCHEME_SOLANA_ED25519, signature: fromHex(out.signature, 64) });

    const custom = io();
    expect(await runCli(['cis8-proof', '--key', 'scout', '--account', OWNER_ADDR, '--key-dir', dir, '--contract', '9,0'], custom)).toBe(0);
    const c = JSON.parse(custom.out);
    expect(verifyCis8Canonical({ ...input, contract: contractAddress(9n) }, fromHex(c.signature, 64))).toBe(true);

    expect(await runCli(['cis8-proof', '--key', 'scout', '--account', 'nope', '--key-dir', dir], io())).toBe(1);
    expect(await runCli(['cis8-proof', '--key', 'missing', '--account', OWNER_ADDR, '--key-dir', dir], io())).toBe(1);
  });

  it('agent-wallet-proof raw-signs the 162-byte message from an exported wallet', async () => {
    const seed = testSeed('cli wallet');
    const address = accountAddressToBase58(testBytes32('cli wallet address'));
    const file = path.join(await tempDir(), 'w.json');
    const json = {
      type: 'concordium-browser-wallet-account',
      v: 0,
      environment: 'testnet',
      value: {
        address,
        accountKeys: { keys: { '0': { keys: { '0': { signKey: toHex(seed), verifyKey: toHex(ed25519PublicKey(seed)) } }, threshold: 1 } }, threshold: 1 },
        credentials: { '0': 'aa' },
      },
    };
    await fsp.writeFile(file, JSON.stringify(json), { mode: 0o600 });
    const t = io();
    const args = ['agent-wallet-proof', '--wallet', file, '--token-id', '1004', '--owner', OWNER_ADDR, '--nonce', '0', '--deadline', '1900000000000'];
    expect(await runCli(args, t)).toBe(0);
    const out = JSON.parse(t.out);
    expect(out.newWallet).toBe(address);
    expect(fromHex(out.message)).toHaveLength(162);
    expect(ed25519Verify(fromHex(out.signature, 64), fromHex(out.message), ed25519PublicKey(seed))).toBe(true);
    expect(t.out).not.toContain(toHex(seed));
    expect(await runCli([...args.slice(0, -1), 'soon'], io())).toBe(1);
  });

  it('prints usage for unknown commands', async () => {
    const t = io();
    expect(await runCli(['sign-bytes'], t)).toBe(2);
    expect(t.err).toMatch(/usage/);
    expect(await runCli([], io())).toBe(2);
  });
});

describe('daemon', () => {
  const running: RunningDaemon[] = [];
  afterEach(async () => {
    for (const d of running.splice(0)) await d.close();
  });

  it('reads its configuration from the environment and refuses bad values', () => {
    expect(() => daemonConfigFromEnv({})).toThrow(KeydError);
    const cfg = daemonConfigFromEnv({
      KEYD_BUREAU: '4242,0',
      KEYD_STATE_DIR: '/s',
      KEYD_CI_OWNERS: `${OWNER_ADDR}, ${OWNER_ADDR}`,
      KEYD_MAX_TAB_LIMIT: '1000',
      KEYD_RESTORED: '2026-11-29T10:00',
    });
    expect(cfg).toMatchObject({
      stateDir: '/s',
      auditLog: '/s/audit.jsonl',
      maxTabLimit: 1000n,
      restoreFlag: '2026-11-29T10:00',
      init: false,
      maxAttestationTtlMs: undefined,
      pruneIntervalMs: DEFAULT_PRUNE_INTERVAL_MS,
      grpcPort: 20000,
      signCards: false,
    });
    // KEYD_RESTORED is the restore's date and time, applied once (see durability.test.ts); the old `1` is refused.
    expect(daemonConfigFromEnv({ KEYD_BUREAU: '1,0', KEYD_RESTORED: '2026-11-29T10:00:00Z' }).restoreFlag).toBe('2026-11-29T10:00:00Z');
    expect(daemonConfigFromEnv({ KEYD_BUREAU: '1,0', KEYD_INIT: '1' }).init).toBe(true);
    expect(daemonConfigFromEnv({ KEYD_BUREAU: '1,0', KEYD_MAX_ATTESTATION_TTL_MS: '3600000' }).maxAttestationTtlMs).toBe(3_600_000);
    expect(daemonConfigFromEnv({ KEYD_BUREAU: '1,0', KEYD_PRUNE_INTERVAL_MS: '0' }).pruneIntervalMs).toBe(0);
    expect(daemonConfigFromEnv({ KEYD_BUREAU: '1,0', KEYD_PRUNE_INTERVAL_MS: '60000' }).pruneIntervalMs).toBe(MIN_PRUNE_INTERVAL_MS);
    expect(daemonConfigFromEnv({ KEYD_BUREAU: '1,0', KEYD_SIGN_CARDS: '1' }).signCards).toBe(true);
    expect(daemonConfigFromEnv({ KEYD_BUREAU: '1,0', KEYD_SIGN_CARDS: 'yes' }).signCards).toBe(false);
    expect(cfg.ciOwners).toHaveLength(2);
    expect(cfg.bureau).toEqual(contractAddress(4242n));
    for (const bad of [
      { KEYD_BUREAU: 'x' },
      { KEYD_BUREAU: '1,0', KEYD_CI_OWNERS: 'nope' },
      { KEYD_BUREAU: '1,0', KEYD_MAX_PRICE: '1.5' },
      { KEYD_BUREAU: '1,0', KEYD_GENESIS: 'abcd' },
      { KEYD_BUREAU: '1,0', KEYD_GRPC_PORT: 'http' },
      { KEYD_BUREAU: '1,0', KEYD_RESTORED: 'restored from backup' },
      { KEYD_BUREAU: '1,0', KEYD_RESTORED: '1' },
      { KEYD_BUREAU: '1,0', KEYD_RESTORED: '2026-11-29' },
      { KEYD_BUREAU: '1,0', KEYD_PRUNE_INTERVAL_MS: '1' },
      { KEYD_BUREAU: '1,0', KEYD_PRUNE_INTERVAL_MS: '59999' },
      { KEYD_BUREAU: '1,0', KEYD_MAX_ATTESTATION_TTL_MS: '0' },
      { KEYD_BUREAU: '1,0', KEYD_MAX_ATTESTATION_TTL_MS: String(7 * 24 * 3_600_000 + 1) },
    ]) {
      expect(() => daemonConfigFromEnv(bad)).toThrow(KeydError);
    }
  });

  async function start(root: string, env: NodeJS.ProcessEnv = {}): Promise<RunningDaemon> {
    const tabs = new StaticTabDirectory();
    tabs.set(tabTerms(7n, { openedAt: BigInt(Date.now()) - 60_000n }));
    const cfg = daemonConfigFromEnv({
      KEYD_BUREAU: `${BUREAU.index},${BUREAU.subindex}`,
      KEYD_KEY_DIR: path.join(root, 'keys'),
      KEYD_STATE_DIR: path.join(root, 'state'),
      KEYD_SOCKET: path.join(root, 'run', 'k.sock'),
      ...env,
    });
    const d = await startDaemon(cfg, tabs);
    running.push(d);
    return d;
  }

  it('refuses signCard over its socket unless KEYD_SIGN_CARDS=1 (only the offline card scripts sign cards)', async () => {
    const root = await tempDir();
    await fsp.mkdir(path.join(root, 'keys'), { mode: 0o700 });
    (await generateKeyFile(path.join(root, 'keys'), 'scout', 'buyer')).secret.destroy();
    const socketPath = path.join(root, 'run', 'k.sock');
    const codeOf = async (env: NodeJS.ProcessEnv): Promise<string> => {
      const d = await start(root, env);
      const client = new KeydClient({ socketPath });
      try {
        await client.buyer('scout').signCard({ name: 'n' });
        return 'ok';
      } catch (e) {
        return e instanceof KeydError ? e.code : String(e);
      } finally {
        client.close();
        await d.close();
        running.splice(0);
      }
    };
    expect(await codeOf({})).toBe('method_disabled');
    // Turned on, the card's own checks run (this one is not a complete A2A card).
    expect(await codeOf({ KEYD_SIGN_CARDS: '1' })).toBe('invalid_message');
    const audit = await fsp.readFile(path.join(root, 'state', 'audit.jsonl'), 'utf8');
    expect(audit).toContain('"error":"method_disabled"');
  });

  it('serves keys from the key directory, persists across restarts, and the CLI can read status and verify the audit log', async () => {
    const root = await tempDir();
    const noKeys = (e: unknown): boolean => e instanceof KeydError && e.code === 'key_file_invalid';
    await expect(start(root)).rejects.toSatisfy(noKeys);
    await fsp.mkdir(path.join(root, 'keys'), { mode: 0o700 });
    await expect(start(root)).rejects.toSatisfy(noKeys);
    const key = await generateKeyFile(path.join(root, 'keys'), 'scout', 'buyer');
    // The operator's first start: no state is expected.
    let d = await start(root, { KEYD_INIT: '1' });
    expect(d.core.status()).toMatchObject({ restored: false, warnings: [] });
    const socket = path.join(root, 'run', 'k.sock');
    const client = new KeydClient({ socketPath: socket });
    const lane = new Lane(7n, 0);
    const v = lane.next(100n, BigInt(Date.now()));
    const sig = await client.buyer('scout').signVoucher(v, { tabLimit: 1_000n });
    expect(VoucherV1Codec.verify(v, sig, key.secret.publicKey)).toBe(true);
    client.close();
    await d.close();
    running.splice(0);

    d = await start(root);
    const c2 = new KeydClient({ socketPath: socket });
    await expect(c2.buyer('scout').signVoucher(v, { tabLimit: 1_000n })).rejects.toSatisfy(
      (e: unknown) => e instanceof KeydError && e.code === 'seq_not_next',
    );
    c2.close();

    const st = io({ KEYD_SOCKET: socket });
    expect(await runCli(['status'], st)).toBe(0);
    expect(JSON.parse(st.out)).toMatchObject({ restored: false, keys: [{ name: 'scout', role: 'buyer' }] });
    await d.close();
    running.splice(0);

    const audit = io({ KEYD_STATE_DIR: path.join(root, 'state') });
    expect(await runCli(['audit-verify'], audit)).toBe(0);
    expect(JSON.parse(audit.out)).toMatchObject({ ok: true });
    const log = path.join(root, 'state', 'audit.jsonl');
    const text = await fsp.readFile(log, 'utf8');
    await fsp.writeFile(log, text.replace('"scout"', '"other"'), { mode: 0o600 });
    const bad = io();
    expect(await runCli(['audit-verify', '--log', log], bad)).toBe(1);
    expect(JSON.parse(bad.out)).toMatchObject({ ok: false });
  });

  it('treats a missing state without KEYD_INIT=1 as a lost volume, and reports a KEYD_INIT left set', async () => {
    const root = await tempDir();
    await fsp.mkdir(path.join(root, 'keys'), { mode: 0o700 });
    (await generateKeyFile(path.join(root, 'keys'), 'scout', 'buyer')).secret.destroy();
    // An empty (for example unmounted) state directory: tab 7, opened a minute ago, may have lanes keyd signed on.
    let d = await start(root);
    expect(d.core.status()).toMatchObject({ restored: true, restoreReason: expect.stringMatching(/no policy state was found/) });
    const client = new KeydClient({ socketPath: path.join(root, 'run', 'k.sock') });
    await expect(client.buyer('scout').signVoucher(new Lane(7n, 0).next(100n, BigInt(Date.now())), { tabLimit: 1_000n })).rejects.toSatisfy(
      (e: unknown) => e instanceof KeydError && e.code === 'lane_unsynced',
    );
    client.close();
    await d.close();
    running.splice(0);
    // A state exists now: KEYD_INIT changes nothing, and status says to remove it.
    d = await start(root, { KEYD_INIT: '1' });
    expect(d.core.status().restoreReason).toBeNull();
    expect(d.core.status().warnings).toEqual([expect.stringMatching(/KEYD_INIT is set but a policy state \(or its marker\) exists/)]);
  });

  /** A key directory with one buyer key, under a fresh root. */
  async function withKey(): Promise<string> {
    const root = await tempDir();
    await fsp.mkdir(path.join(root, 'keys'), { mode: 0o700 });
    (await generateKeyFile(path.join(root, 'keys'), 'scout', 'buyer')).secret.destroy();
    return root;
  }

  it('reports a failed persist in status (the CLI exits 1) and through `failure`', async () => {
    const root = await withKey();
    const d = await start(root, { KEYD_INIT: '1' });
    let failed: string | undefined;
    void d.failure.then((reason) => {
      failed = reason;
    });
    const socket = path.join(root, 'run', 'k.sock');
    const client = new KeydClient({ socketPath: socket });
    const lane = new Lane(7n, 0);
    await client.buyer('scout').signVoucher(lane.next(100n, BigInt(Date.now())), { tabLimit: 1_000n });
    const stateDir = path.join(root, 'state');
    await fsp.chmod(stateDir, 0o500); // the volume stops taking writes
    try {
      await expect(client.buyer('scout').signVoucher(new Lane(7n, 1).next(100n, BigInt(Date.now())), { tabLimit: 1_000n })).rejects.toSatisfy(
        (e: unknown) => e instanceof KeydError && e.code === 'persist_failed',
      );
    } finally {
      await fsp.chmod(stateDir, 0o700);
      client.close();
    }
    await Promise.resolve();
    expect(failed).toMatch(/persisting the policy state failed/);
    const st = io({ KEYD_SOCKET: socket });
    expect(await runCli(['status'], st)).toBe(1);
    expect(JSON.parse(st.out).failure).toMatch(/persisting the policy state failed/);
  });

  it('serve exits 1 once keyd stops signing, and 0 on a stop request', async () => {
    const serveIo = (root: string, stop: Promise<void>) => {
      const tabs = new StaticTabDirectory();
      tabs.set(tabTerms(7n, { openedAt: BigInt(Date.now()) - 60_000n }));
      return Object.assign(
        io({
          KEYD_BUREAU: `${BUREAU.index},${BUREAU.subindex}`,
          KEYD_KEY_DIR: path.join(root, 'keys'),
          KEYD_STATE_DIR: path.join(root, 'state'),
          KEYD_SOCKET: path.join(root, 'run', 'k.sock'),
          KEYD_INIT: '1',
        }),
        { tabs, signals: { wait: () => stop, release: () => undefined } },
      );
    };
    const ready = async (socket: string): Promise<void> => {
      for (let i = 0; i < 200; i++) {
        if (await fsp.stat(socket).then(() => true, () => false)) return;
        await new Promise((r) => setTimeout(r, 10));
      }
      throw new Error('serve did not listen');
    };

    // A stop request: exit 0.
    let stop!: () => void;
    const root = await withKey();
    const calm = serveIo(root, new Promise<void>((r) => (stop = r)));
    const served = runCli(['serve'], calm);
    await ready(path.join(root, 'run', 'k.sock'));
    stop();
    expect(await served).toBe(0);

    // A failed persist: exit 1, without a stop request.
    const root2 = await withKey();
    const t = serveIo(root2, new Promise<void>(() => undefined));
    const serving = runCli(['serve'], t);
    const socket = path.join(root2, 'run', 'k.sock');
    await ready(socket);
    const client = new KeydClient({ socketPath: socket });
    const stateDir = path.join(root2, 'state');
    await fsp.chmod(stateDir, 0o500);
    try {
      await expect(client.buyer('scout').signVoucher(new Lane(7n, 0).next(100n, BigInt(Date.now())), { tabLimit: 1_000n })).rejects.toSatisfy(
        (e: unknown) => e instanceof KeydError && e.code === 'persist_failed',
      );
      expect(await serving).toBe(1);
    } finally {
      await fsp.chmod(stateDir, 0o700);
      client.close();
    }
    expect(t.err).toMatch(/keyd stopped signing: persisting the policy state failed .*exiting so it can be restarted/);
  });
});

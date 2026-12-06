/**
 * x402 `exact` payments when processes stop or answers are lost (LOCAL SIMULATION).
 *
 * Real code everywhere except the chain: the facilitator over HTTP with a PGlite ledger and the
 * real @x402/concordium scheme, seller tab-gates in full mode over HTTP that keep their exact
 * delivery state in a table of their SQLite store file (as `main.ts` runs them), and the buyer
 * client's `ExactPayer`, which builds and signs the sponsored transfer. The chain is
 * {@link TransferNode}: it checks the sender and sponsor signatures and the nonce of each transfer
 * and moves the CCD. A stopped process is simulated as in `chaos.test.ts`: it is held forever, its
 * connections are cut, and a new process starts over the same state.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { AccountTransactionType, AccountTransactionV1, type AccountInfo, type Transaction } from '@concordium/web-sdk';
import { PGlite } from '@electric-sql/pglite';
import { ExactPayer, exactOffer } from '@opentab/client';
import { caip2FromGenesis, sha256, toHex, utf8 } from '@opentab/codec';
import {
  type AccountTokenState,
  type ChainPort,
  type ChainRates,
  createFacilitator,
  defaultPolicy,
  type DryRunResult,
  type Facilitator,
  Ledger,
  migrate,
  silentLogger,
  type SqlClient,
  type TokenState,
  transactionHash,
  type TxOutcome,
} from '@opentab/facilitator';
import type { HandshakeChain } from '@opentab/handshake';
import { createLocalSigners, type LocalSigners } from '@opentab/keyd';
import { type BureauPort, type RelayPort, SqliteSellerStore } from '@opentab/seller';
import { createTabGate, exactPayload, exactPaymentId, ExactPaymentLog, parsePrices, SqliteExactDeliveryStore, type TabGate } from '@opentab/tab-gate';
import { afterEach, describe, expect, it } from 'vitest';
import { accountInfo, BUREAU, CCD, GENESIS, listen, NODE_RATES, type SwitchableServer, testAccount, type TestAccount } from '../src/index.js';

const NETWORK = caip2FromGenesis(GENESIS);
const SELLER_TOKEN = 301n;
/** The gate's exact price: 2 CCD per call. */
const EXACT_PRICE = 2n * CCD;

/** A TEST-ONLY node that executes sponsored CCD transfers (the facilitator's `ChainPort`). */
class TransferNode implements ChainPort {
  readonly #accounts = new Map<string, { account: TestAccount; nonce: bigint; balance: bigint }>();
  readonly #outcomes = new Map<string, TxOutcome>();
  readonly agentWallets = new Map<bigint, string>();
  /** Transfers the node executed. */
  readonly sent: { hash: string; to: string; amount: bigint }[] = [];
  /** Runs before a finalization wait answers; a promise that never settles freezes the waiter there. */
  beforeFinalization: (() => Promise<void>) | null = null;

  addAccount(account: TestAccount, balance: bigint): void {
    this.#accounts.set(account.address, { account, nonce: 1n, balance });
  }

  #state(address: string) {
    const s = this.#accounts.get(address);
    if (s === undefined) throw new Error(`account ${address} does not exist`);
    return s;
  }

  nonceOf(address: string): bigint {
    return this.#state(address).nonce;
  }

  balanceOf(address: string): bigint {
    return this.#state(address).balance;
  }

  #info(address: string): AccountInfo {
    const s = this.#state(address);
    return accountInfo(s.account, s.nonce, s.balance);
  }

  async sendTransaction(tx: Transaction.Finalized): Promise<string> {
    if (tx.version !== 1) throw new Error('only sponsored version 1 transactions are expected here');
    const unsigned = { version: 1 as const, header: tx.header, payload: tx.payload };
    if (!(await AccountTransactionV1.verifySignature(unsigned, tx.signatures.sender, this.#info(tx.header.sender.address)))) throw new Error('invalid sender signature');
    const sponsor = tx.header.sponsor?.address;
    if (sponsor === undefined || tx.signatures.sponsor === undefined || !(await AccountTransactionV1.verifySignature(unsigned, tx.signatures.sponsor, this.#info(sponsor)))) {
      throw new Error('invalid sponsor signature');
    }
    const sender = this.#state(tx.header.sender.address);
    if (tx.header.nonce.value !== sender.nonce) throw new Error(`nonce ${tx.header.nonce.value}, expected ${sender.nonce}`);
    if (tx.payload.type !== AccountTransactionType.Transfer) throw new Error(`unexpected transaction type ${tx.payload.type}`);
    sender.nonce += 1n;
    const amount = tx.payload.amount.microCcdAmount;
    const to = this.#state(tx.payload.toAddress.address);
    sender.balance -= amount;
    to.balance += amount;
    const hash = transactionHash(tx);
    this.sent.push({ hash, to: to.account.address, amount });
    this.#outcomes.set(hash, {
      txHash: hash,
      blockHash: toHex(sha256(utf8(`block of ${hash}`))),
      ok: true,
      sender: sender.account.address,
      sponsor,
      feeMicroCcd: 150_000n,
      energyUsed: 3_000n,
      rejectCode: null,
      rejectReason: null,
      transfer: { to: to.account.address, amount, asset: 'CCD' },
    });
    return hash;
  }

  async transactionStatus(txHash: string): Promise<'unknown' | 'pending' | 'finalized'> {
    return this.#outcomes.has(txHash) ? 'finalized' : 'unknown';
  }

  async dryRun(): Promise<DryRunResult> {
    return { ok: true, usedEnergy: 3_000n };
  }

  async waitForFinalization(txHash: string): Promise<TxOutcome> {
    if (this.beforeFinalization !== null) await this.beforeFinalization();
    const outcome = this.#outcomes.get(txHash);
    if (outcome === undefined) throw new Error(`unknown transaction ${txHash}`);
    return outcome;
  }

  async getAccountInfo(address: string): Promise<AccountInfo> {
    return this.#info(address);
  }

  async getNextAccountNonce(address: string): Promise<bigint> {
    return this.nonceOf(address);
  }

  async getBlockChainParameters(): Promise<ChainRates> {
    return NODE_RATES;
  }

  async getAgentWallet(tokenId: bigint): Promise<string | null> {
    return this.agentWallets.get(tokenId) ?? null;
  }

  async tabOf(): Promise<null> {
    return null;
  }

  async lineOf(): Promise<null> {
    return null;
  }

  async getTokenState(): Promise<TokenState | null> {
    return null;
  }

  async getAccountTokenState(): Promise<AccountTokenState | null> {
    return null;
  }
}

/** One tab-gate process over the seller's SQLite file. */
interface GateProcess {
  readonly gate: TabGate;
  /** Set when the process is stopped: its pending facilitator answers never reach it. */
  dead: boolean;
  close(): void;
}

interface World {
  readonly node: TransferNode;
  readonly ledger: Ledger;
  readonly buyer: TestAccount;
  readonly seller: TestAccount;
  readonly facilitatorServer: SwitchableServer;
  readonly gateServer: SwitchableServer;
  /** Upstream API calls; while `held` is set they wait for it. */
  readonly upstream: { calls: number; held: Promise<void> | null };
  /** Replaces the facilitator process (same database); runs its recover() before it serves. */
  restartFacilitator(): Promise<void>;
  /** Stops the gate process with its requests in flight and starts a new one over the same file. */
  restartGate(): void;
  /** Builds and signs one exact payment from the buyer wallet; the nonce is the chain's next one. */
  pay(): Promise<string>;
  /** Sends a paid call to the gate. */
  send(header: string): Promise<Response>;
  close(): Promise<void>;
}

const worlds: World[] = [];

afterEach(async () => {
  for (const w of worlds.splice(0)) await w.close();
});

async function database(): Promise<SqlClient> {
  const pg = new PGlite();
  const sql: SqlClient = {
    async query<R>(text: string, params: readonly unknown[] = []) {
      return { rows: (await pg.query<R>(text, [...params])).rows };
    },
    async exec(text: string) {
      await pg.exec(text);
    },
  };
  await migrate(sql);
  return sql;
}

async function startWorld(): Promise<World> {
  const tmp = await mkdtemp(path.join(tmpdir(), 'ote-exact-'));
  const node = new TransferNode();
  const buyer = testAccount('exact buyer wallet');
  const seller = testAccount('exact seller wallet');
  const sponsor = testAccount('exact sponsor');
  const relay = testAccount('exact relay');
  node.addAccount(buyer, 100n * CCD);
  node.addAccount(seller, 0n);
  node.addAccount(sponsor, 1_000n * CCD);
  node.addAccount(relay, 1_000n * CCD);
  node.agentWallets.set(SELLER_TOKEN, seller.address);

  const sql = await database();
  const ledger = new Ledger(sql, () => new Date());
  const newFacilitator = (): Facilitator =>
    createFacilitator({
      chain: node,
      ledger: new Ledger(sql, () => new Date()),
      sponsor: sponsor.signer,
      relay: relay.signer,
      // The simulated old process is gone for good when one restarts: recover its rows at once
      // (deployed, `recoveryGraceMs` waits for a previous process still serving).
      policy: { ...defaultPolicy(BUREAU), finalizationTimeoutMs: 5_000, recoveryGraceMs: 0 },
      log: silentLogger,
    });
  const facilitatorServer = await listen();
  const fac = newFacilitator();
  facilitatorServer.setHandler((req) => fac.app.fetch(req));

  const upstream = { calls: 0, held: null as Promise<void> | null };
  const signers: LocalSigners = await createLocalSigners({ bureau: BUREAU, sellerSeed: sha256(utf8('opentab e2e TEST-ONLY exact seller key')) });
  const bureau: BureauPort = { tabOf: async () => null, lineOf: async () => null, sellerOf: async () => null, checkSpend: async () => ({ go: true }) };
  const relayPort: RelayPort = {
    relay: async () => {
      throw new Error('no reports in this scenario');
    },
  };
  const gateServer = await listen();
  const storePath = path.join(tmp, 'seller.sqlite');
  const startGate = (): GateProcess => {
    const store = new SqliteSellerStore(storePath);
    const deliveries = new SqliteExactDeliveryStore(storePath);
    const proc: GateProcess = {
      dead: false,
      gate: undefined as unknown as TabGate,
      close() {
        proc.gate.stop();
        deliveries.close();
        store.close();
      },
    };
    (proc as { gate: TabGate }).gate = createTabGate({
      config: {
        genesis: GENESIS,
        bureau: BUREAU,
        sellerToken: SELLER_TOKEN,
        publicUrl: gateServer.url,
        payTo: seller.address,
        upstream: new URL('https://upstream.internal'),
        prices: parsePrices('{"GET /v1/*": "1000"}'),
        mode: 'full',
      },
      signer: signers.seller,
      bureau,
      store,
      relay: relayPort,
      handshakeChain: {} as HandshakeChain,
      fetch: async () => {
        upstream.calls++;
        if (upstream.held !== null) await upstream.held;
        return Response.json({ answer: upstream.calls });
      },
      exact: {
        priceMicroCcd: EXACT_PRICE,
        feePayer: sponsor.address,
        facilitatorUrl: facilitatorServer.url,
        // A stopped process never runs another line: a facilitator answer arriving later is not seen.
        fetch: async (input, init) => {
          const res = await fetch(input, init);
          return proc.dead ? new Promise<Response>(() => undefined) : res;
        },
        log: () => undefined,
      },
      exactPayments: new ExactPaymentLog({ store: deliveries }),
    });
    gateServer.setHandler((req) => proc.gate.app.fetch(req));
    return proc;
  };
  const processes = [startGate()];

  const payer = new ExactPayer({ wallet: buyer.signer, network: NETWORK, nextNonce: async (address) => node.nonceOf(address) });
  const world: World = {
    node,
    ledger,
    buyer,
    seller,
    facilitatorServer,
    gateServer,
    upstream,
    async restartFacilitator() {
      const next = newFacilitator();
      await next.recover();
      facilitatorServer.setHandler((req) => next.app.fetch(req));
    },
    restartGate() {
      const old = processes[processes.length - 1];
      if (old !== undefined) old.dead = true;
      gateServer.dropConnections();
      processes.push(startGate());
    },
    async pay() {
      const unpaid = await fetch(`${gateServer.url}/v1/quote`);
      await unpaid.body?.cancel();
      const offer = exactOffer(unpaid.headers.get('PAYMENT-REQUIRED') ?? '', NETWORK);
      if (offer === null) throw new Error('the gate offers no exact payment');
      return (await payer.pay(offer)).header;
    },
    send: (header) => fetch(`${gateServer.url}/v1/quote`, { headers: { 'PAYMENT-SIGNATURE': header } }),
    async close() {
      await gateServer.close();
      await facilitatorServer.close();
      for (const p of processes) {
        try {
          p.close();
        } catch {
          // a stopped process's store may be closed already
        }
      }
      await signers.keyring.close();
      await rm(tmp, { recursive: true, force: true });
    },
  };
  worlds.push(world);
  return world;
}

function settlement(res: Response): Record<string, unknown> {
  return JSON.parse(Buffer.from(res.headers.get('PAYMENT-RESPONSE') ?? '', 'base64').toString('utf8')) as Record<string, unknown>;
}

async function until(what: string, done: () => boolean | Promise<boolean>): Promise<void> {
  for (let i = 0; i < 400; i++) {
    if (await done()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** A hold that a test releases; `entered` tells whether anything waits on it. */
function hold() {
  let release!: () => void;
  const h = {
    entered: false,
    promise: new Promise<void>((resolve) => {
      release = resolve;
    }),
    release: () => release(),
  };
  return h;
}

describe('x402 exact: a settled payment whose call was not delivered (LOCAL SIMULATION)', () => {
  it('the facilitator stops after the transfer landed: its recover() records it, and the buyer’s resend is served once', async () => {
    const w = await startWorld();
    const header = await w.pay();
    // The facilitator process stops after the node took the transfer, before it recorded the outcome.
    const frozen = hold();
    w.node.beforeFinalization = () => {
      frozen.entered = true;
      return new Promise<void>(() => undefined);
    };
    const first = w.send(header);
    await until('the transfer to reach the node', () => frozen.entered);
    w.facilitatorServer.dropConnections();
    const lost = await first;
    expect(lost.status).toBe(402);
    expect(await lost.json()).toMatchObject({ error: 'exact_payment_refused', message: 'settlement_unavailable' });
    expect(w.node.sent).toHaveLength(1);

    // A new facilitator process: recover() finds the transfer on chain and records the settlement.
    w.node.beforeFinalization = null;
    await w.restartFacilitator();
    const tx = w.node.sent[0]!.hash;
    expect(await w.ledger.findByTxHash(tx)).toMatchObject({ kind: 'exact', status: 'finalized', paidCalls: 1n });

    // The buyer sends the same signed payment again: served once, nothing transferred again.
    const served = await w.send(header);
    expect(served.status).toBe(200);
    expect(await served.json()).toEqual({ answer: 2 });
    expect(settlement(served)).toMatchObject({ success: true, transaction: tx });
    const replay = await w.send(header);
    expect(replay.status).toBe(402);
    expect(await replay.json()).toMatchObject({ message: 'payment_already_used', transaction: tx });
    expect(settlement(replay)).toMatchObject({ success: true, transaction: tx });

    expect(w.upstream.calls).toBe(2);
    expect(w.node.sent).toHaveLength(1);
    expect(w.node.balanceOf(w.seller.address)).toBe(EXACT_PRICE);
    expect(w.node.nonceOf(w.buyer.address)).toBe(2n);
  });

  it('the tab-gate stops while it waits for /settle: the restarted gate serves the resent payment once', async () => {
    const w = await startWorld();
    const header = await w.pay();
    const finality = hold();
    w.node.beforeFinalization = () => {
      finality.entered = true;
      return finality.promise;
    };
    const first = w.send(header).catch((e: unknown) => e);
    await until('the transfer to reach the node', () => finality.entered);
    // The gate process stops; the buyer's connection is cut.
    w.restartGate();
    expect(await first).toBeInstanceOf(Error);
    // The facilitator finishes and records the settlement; its answer never reaches the stopped gate.
    finality.release();
    const tx = w.node.sent[0]!.hash;
    await until('the settlement to be recorded', async () => (await w.ledger.findByTxHash(tx))?.status === 'finalized');

    const served = await w.send(header);
    expect(served.status).toBe(200);
    expect(await served.json()).toEqual({ answer: 2 });
    expect(settlement(served)).toMatchObject({ success: true, transaction: tx });

    // Every later process refuses the replay from the record on disk, without an upstream call.
    w.restartGate();
    const replay = await w.send(header);
    expect(replay.status).toBe(402);
    expect(await replay.json()).toMatchObject({ message: 'payment_already_used', transaction: tx });
    expect(w.upstream.calls).toBe(2);
    expect(w.node.sent).toHaveLength(1);
    expect(w.node.balanceOf(w.seller.address)).toBe(EXACT_PRICE);
  });
});

describe('x402 exact: payments that share one sender nonce (LOCAL SIMULATION)', () => {
  it('only one of three transfers signed with one nonce reaches the upstream; the others get 409 without one', async () => {
    const w = await startWorld();
    // Three distinct transfers, all built while the wallet's next nonce is 1. Built in the same
    // second they would be the same signed transfer (one payment to the gate); a new second gives
    // each its own expiry, so its own signature and payment id.
    const headers: string[] = [];
    for (let i = 0; i < 3; i++) {
      const second = Math.floor(Date.now() / 1000);
      if (i > 0) await until('the next second', () => Math.floor(Date.now() / 1000) !== second);
      headers.push(await w.pay());
    }
    expect(new Set(headers.map((h) => exactPaymentId(exactPayload(h) ?? {}))).size).toBe(3);
    expect(w.node.nonceOf(w.buyer.address)).toBe(1n);
    const upstream = hold();
    w.upstream.held = upstream.promise;
    const answers = headers.map((h) => w.send(h));
    await until('one call at the upstream', () => w.upstream.calls === 1);
    const refused = (await Promise.all(answers.map((a) => Promise.race([a, new Promise<null>((resolve) => setTimeout(() => resolve(null), 200))])))).filter(
      (r): r is Response => r !== null,
    );
    expect(refused.map((r) => r.status)).toEqual([409, 409]);
    for (const r of refused) expect(await r.json()).toMatchObject({ error: 'exact_payment_refused', message: 'nonce_in_use' });
    upstream.release();
    w.upstream.held = null;
    const statuses = (await Promise.all(answers)).map((r) => r.status).sort();
    expect(statuses).toEqual([200, 409, 409]);
    expect(w.upstream.calls).toBe(1);
    expect(w.node.sent).toHaveLength(1);
    expect(w.node.balanceOf(w.seller.address)).toBe(EXACT_PRICE);
  });
});

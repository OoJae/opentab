/**
 * An in-memory `ChainPort` that behaves like a node for the paths the facilitator uses: it checks
 * nonces and every signature of a submitted transaction, charges fees, and records concurrency.
 */
import {
  AccountTransactionType,
  AccountTransactionV0,
  AccountTransactionV1,
  Parameter,
  ReceiveName,
  type AccountInfo,
  type Transaction,
} from '@concordium/web-sdk';
import { encodeStandingOfParams, toHex, type LineView, type SellerView, type Standing, type StandingKey, type TabView } from '@opentab/codec';
import type {
  AccountTokenState,
  ChainPort,
  ChainRates,
  DryRunRequest,
  DryRunResult,
  TokenState,
  TxOutcome,
} from '../../src/chain/port.js';
import { energyToMicroCcd } from '../../src/cost.js';
import { transactionHash } from '../../src/tx/wire.js';
import { accountInfo, type TestAccount } from './accounts.js';

/** euroPerEnergy 1/1 000 000 EUR, 50 CCD per EUR: 3 000 NRG cost 0.003 EUR = 0.15 CCD. */
export const TEST_RATES: ChainRates = {
  euroPerEnergy: { numerator: 1n, denominator: 1_000_000n },
  microCcdPerEuro: { numerator: 50_000_000n, denominator: 1n },
};

interface AccountState {
  account: TestAccount;
  nonce: bigint;
  balance: bigint;
}

export interface SentTx {
  readonly hash: string;
  readonly tx: Transaction.Finalized;
  readonly sender: string;
  readonly receiveName: string | null;
}

export type DryRunHandler = (request: DryRunRequest) => DryRunResult;

/** The map key of a standing key in {@link FakeChain.standings}. */
export function standingId(key: StandingKey): string {
  return toHex(encodeStandingOfParams(key));
}

/** A standing record pruneExpired acts on: nothing open, a flag that expired at `flagUntil`. */
export function expiredStanding(flagUntil = 1_700_000_000_000n): Standing {
  return { k: 0, openLimits: 0n, openDefaults: 0, flagUntil, defaultsTotal: 1, onTimeCycles: 0 };
}

export class FakeChain implements ChainPort {
  readonly accounts = new Map<string, AccountState>();
  readonly tabs = new Map<bigint, TabView>();
  readonly lines = new Map<bigint, LineView>();
  /** Seller records by token; a missing token reads as null, like the contract. */
  readonly sellers = new Map<bigint, SellerView>();
  readonly agentWallets = new Map<bigint, string>();
  readonly tokens = new Map<string, TokenState>();
  readonly tokenAccounts = new Map<string, AccountTokenState>();
  /** Standing records by {@link standingId}; a missing key reads as all zeros, like the contract. */
  readonly standings = new Map<string, Standing>();
  /** Standing reads, in order. */
  readonly standingReads: StandingKey[] = [];
  readonly sent: SentTx[] = [];
  readonly dryRuns: DryRunRequest[] = [];
  readonly outcomes = new Map<string, TxOutcome>();
  rates: ChainRates = TEST_RATES;
  dryRunHandler: DryRunHandler = () => ({ ok: true, usedEnergy: 2_871n });
  /** Energy a submitted transaction uses (the fee is charged for it). */
  usedEnergy = 3_000n;
  /** When set, the next submitted transaction is rejected on chain with this reject code. */
  rejectNext: number | null = null;
  /** Hashes whose finalization wait times out. */
  readonly timeouts = new Set<string>();
  /** Milliseconds every finalization wait takes. */
  finalizationDelayMs = 0;
  /** Called for each successful UpdateContract (tests mutate tab state here). */
  onUpdate: (receiveName: string, sender: string, amount: bigint, parameter: Uint8Array) => void = () => {};
  sendFailure: Error | null = null;
  /**
   * Restart tests: runs before the node looks at a submitted transaction. A promise that never
   * settles freezes the caller there, as if its process had stopped before submission.
   */
  beforeSend: ((tx: Transaction.Finalized) => Promise<void>) | null = null;
  /**
   * Restart tests: runs after the node accepted and executed a transaction, before its hash is
   * returned. A promise that never settles freezes the caller after submission, before it can
   * record anything.
   */
  afterSend: ((hash: string) => Promise<void>) | null = null;
  /** When set, the node accepts and executes the next transaction but answers with this error (a lost answer). */
  lostAnswer: Error | null = null;
  /** While set, `transactionStatus` cannot be read. */
  statusDown = false;
  chainDown = false;
  #inFlight = new Map<string, number>();
  maxInFlight = new Map<string, number>();

  addAccount(account: TestAccount, balance = 1_000_000_000n, nonce = 1n): void {
    this.accounts.set(account.address, { account, nonce, balance });
  }

  #state(address: string): AccountState {
    const s = this.accounts.get(address);
    if (s === undefined) throw new Error(`account ${address} does not exist`);
    return s;
  }

  async sendTransaction(tx: Transaction.Finalized): Promise<string> {
    if (this.beforeSend !== null) await this.beforeSend(tx);
    if (this.sendFailure !== null) throw this.sendFailure;
    const sender = this.#state(tx.header.sender.address);
    const unsigned = { ...tx, signatures: undefined };
    if (tx.version === 1) {
      if (!(await AccountTransactionV1.verifySignature(unsigned as never, tx.signatures.sender, accountInfo(sender.account, 1n, 0n)))) {
        throw new Error('invalid sender signature');
      }
      if (tx.header.sponsor !== undefined) {
        const sponsor = this.#state(tx.header.sponsor.address);
        if (tx.signatures.sponsor === undefined) throw new Error('missing sponsor signature');
        if (!(await AccountTransactionV1.verifySignature(unsigned as never, tx.signatures.sponsor, accountInfo(sponsor.account, 1n, 0n)))) {
          throw new Error('invalid sponsor signature');
        }
      }
    } else if (!(await AccountTransactionV0.verifySignature(unsigned as never, tx.signature, accountInfo(sender.account, 1n, 0n)))) {
      throw new Error('invalid sender signature');
    }
    if (tx.header.nonce.value !== sender.nonce) throw new Error(`nonce ${tx.header.nonce.value} != ${sender.nonce}`);
    sender.nonce += 1n;
    const hash = transactionHash(tx);
    const inFlight = (this.#inFlight.get(sender.account.address) ?? 0) + 1;
    this.#inFlight.set(sender.account.address, inFlight);
    this.maxInFlight.set(sender.account.address, Math.max(inFlight, this.maxInFlight.get(sender.account.address) ?? 0));

    const sponsorAddress = tx.version === 1 ? (tx.header.sponsor?.address ?? null) : null;
    const fee = energyToMicroCcd(this.usedEnergy, this.rates);
    const payer = this.#state(sponsorAddress ?? sender.account.address);
    payer.balance -= fee;
    let transfer: TxOutcome['transfer'] = null;
    let receiveName: string | null = null;
    const reject = this.rejectNext;
    this.rejectNext = null;
    const payload = tx.payload;
    if (reject === null) {
      if (payload.type === AccountTransactionType.Transfer || payload.type === AccountTransactionType.TransferWithMemo) {
        transfer = { to: payload.toAddress.address, amount: payload.amount.microCcdAmount, asset: 'CCD' };
        sender.balance -= payload.amount.microCcdAmount;
        const to = this.accounts.get(payload.toAddress.address);
        if (to !== undefined) to.balance += payload.amount.microCcdAmount;
      } else if (payload.type === AccountTransactionType.Update) {
        receiveName = ReceiveName.toString(payload.receiveName);
        this.onUpdate(receiveName, sender.account.address, payload.amount.microCcdAmount, Parameter.toBuffer(payload.message));
      }
    } else if (payload.type === AccountTransactionType.Update) {
      receiveName = ReceiveName.toString(payload.receiveName);
    }
    this.sent.push({ hash, tx, sender: sender.account.address, receiveName });
    this.outcomes.set(hash, {
      txHash: hash,
      blockHash: 'b'.repeat(64),
      ok: reject === null,
      sender: sender.account.address,
      sponsor: sponsorAddress,
      feeMicroCcd: fee,
      energyUsed: this.usedEnergy,
      rejectCode: reject,
      rejectReason: reject === null ? null : 'RejectedReceive',
      transfer,
    });
    if (this.afterSend !== null) await this.afterSend(hash);
    const lost = this.lostAnswer;
    this.lostAnswer = null;
    if (lost !== null) throw lost;
    return hash;
  }

  /** What the node knows of a transaction: every accepted transaction is final at once here. */
  async transactionStatus(txHash: string): Promise<'unknown' | 'pending' | 'finalized'> {
    if (this.statusDown) throw new Error('node unreachable');
    return this.outcomes.has(txHash) ? 'finalized' : 'unknown';
  }

  async dryRun(request: DryRunRequest): Promise<DryRunResult> {
    this.dryRuns.push(request);
    return this.dryRunHandler(request);
  }

  async waitForFinalization(txHash: string): Promise<TxOutcome> {
    if (this.finalizationDelayMs > 0) await new Promise((r) => setTimeout(r, this.finalizationDelayMs));
    const outcome = this.outcomes.get(txHash);
    try {
      if (this.timeouts.has(txHash)) throw new Error('timed out waiting for finalization');
      if (outcome === undefined) throw new Error(`unknown transaction ${txHash}`);
      return outcome;
    } finally {
      if (outcome !== undefined) {
        const n = this.#inFlight.get(outcome.sender) ?? 1;
        this.#inFlight.set(outcome.sender, n - 1);
      }
    }
  }

  async getAccountInfo(address: string): Promise<AccountInfo> {
    if (this.chainDown) throw new Error('node unreachable');
    const s = this.accounts.get(address);
    // As the node answers: gRPC NOT_FOUND.
    if (s === undefined) throw Object.assign(new Error(`account ${address} does not exist`), { code: 'NOT_FOUND' });
    return accountInfo(s.account, s.nonce, s.balance);
  }

  async getNextAccountNonce(address: string): Promise<bigint> {
    return this.#state(address).nonce;
  }

  async getBlockChainParameters(): Promise<ChainRates> {
    if (this.chainDown) throw new Error('node unreachable');
    return this.rates;
  }

  async getAgentWallet(tokenId: bigint): Promise<string | null> {
    return this.agentWallets.get(tokenId) ?? null;
  }

  async tabOf(tabId: bigint): Promise<TabView | null> {
    return this.tabs.get(tabId) ?? null;
  }

  async lineOf(lineId: bigint): Promise<LineView | null> {
    return this.lines.get(lineId) ?? null;
  }

  async sellerOf(tokenId: bigint): Promise<SellerView | null> {
    if (this.chainDown) throw new Error('node unreachable');
    return this.sellers.get(tokenId) ?? null;
  }

  async standingOf(key: StandingKey): Promise<Standing> {
    if (this.chainDown) throw new Error('node unreachable');
    this.standingReads.push(key);
    return this.standings.get(standingId(key)) ?? { k: 0, openLimits: 0n, openDefaults: 0, flagUntil: 0n, defaultsTotal: 0, onTimeCycles: 0 };
  }

  async getTokenState(tokenId: string): Promise<TokenState | null> {
    return this.tokens.get(tokenId) ?? null;
  }

  async getAccountTokenState(address: string, tokenId: string): Promise<AccountTokenState | null> {
    return this.tokenAccounts.get(`${address}/${tokenId}`) ?? null;
  }

  /** The nonce the account's next transaction must use. */
  nonceOf(address: string): bigint {
    return this.#state(address).nonce;
  }

  balanceOf(address: string): bigint {
    return this.#state(address).balance;
  }

  setBalance(address: string, balance: bigint): void {
    this.#state(address).balance = balance;
  }
}

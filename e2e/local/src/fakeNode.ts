/**
 * A TEST-ONLY in-memory node in front of {@link FakeBureau}. It implements every chain port the
 * services use, so they run unchanged against it:
 *
 * - the facilitator's `ChainPort`: it verifies every sender and sponsor signature and the nonce of
 *   a submitted transaction, charges the fee to the sponsor (or the sender), moves the attached CCD
 *   and executes `tab_bureau` updates; dry runs execute on a copy of the state;
 * - the buyer client's `ClientChain`, the seller's `BureauPort` and `ChainEventSource`, the
 *   handshake's `HandshakeChain` and keyd's `TabDirectory`.
 *
 * Every finalized bureau event is delivered to the event subscribers (the tab-gates' check_spend
 * caches), as the finalized-block watcher does on a real node.
 */
import {
  AccountTransactionType,
  AccountTransactionV0,
  AccountTransactionV1,
  ContractAddress as SdkContractAddress,
  Parameter,
  ReceiveName,
  type AccountInfo,
  type Transaction,
} from '@concordium/web-sdk';
import { ClientError, type ClientChain, type DryRunInput } from '@opentab/client';
import {
  accountAddressToBase58,
  BUREAU_CONTRACT_NAME,
  type BureauEvent,
  bytesEqual,
  type LineView,
  type SpendDecision,
  sha256,
  type TabView,
  toHex,
  utf8,
} from '@opentab/codec';
import {
  type AccountTokenState,
  type ChainPort,
  type ChainRates,
  type DryRunRequest,
  type DryRunResult,
  energyToMicroCcd,
  type TokenState,
  transactionHash,
  type TxOutcome,
} from '@opentab/facilitator';
import type { HandshakeChain } from '@opentab/handshake';
import type { TabDirectory, TabTerms } from '@opentab/keyd';
import type { BureauPort, ChainEventHandler, ChainEventSource } from '@opentab/seller';
import { BureauReject, type FakeBureau } from './fakeBureau.js';
import { accountInfo, type TestAccount } from './world.js';

/** 1 microEUR per NRG ÷ 1 000 000, 50 CCD per EUR: 3 000 NRG cost 0.15 CCD. */
export const NODE_RATES: ChainRates = {
  euroPerEnergy: { numerator: 1n, denominator: 1_000_000n },
  microCcdPerEuro: { numerator: 50_000_000n, denominator: 1n },
};

interface AccountState {
  readonly account: TestAccount;
  nonce: bigint;
  balance: bigint;
}

/** A transaction the node accepted. */
export interface SentTransaction {
  readonly hash: string;
  readonly sender: string;
  readonly sponsor: string | null;
  /** `tab_bureau.<entrypoint>` of an update, else null. */
  readonly receiveName: string | null;
  readonly parameter: Uint8Array | null;
  readonly amount: bigint;
  readonly ok: boolean;
  readonly rejectCode: number | null;
  readonly events: readonly BureauEvent[];
}

/** A transaction handed to the node, before the node looks at it. */
export interface PendingTransaction {
  readonly sender: string;
  /** `tab_bureau.<entrypoint>` of an update, else null. */
  readonly receiveName: string | null;
  readonly finalized: Transaction.Finalized;
}

export class FakeNode implements ChainPort {
  readonly bureau: FakeBureau;
  readonly #now: () => number;
  readonly #accounts = new Map<string, AccountState>();
  readonly #outcomes = new Map<string, TxOutcome>();
  readonly #listeners = new Set<ChainEventHandler>();
  readonly sent: SentTransaction[] = [];
  /** Execution energy every bureau call uses. */
  readonly usedEnergy = 3_000n;
  /** While set, the sellers' bureau reads fail (the node is unreachable from the tab-gates). */
  sellerReadsDown = false;
  /**
   * Chaos: asked before every seller bureau read; an error it returns is thrown by that read (for
   * example a gRPC `UNAVAILABLE`, which is how the public node's HTTP 429 reaches a client).
   */
  sellerReadFault: (() => Error | null) | null = null;
  /**
   * Chaos: runs before the node looks at a submitted transaction. A promise that never settles
   * freezes the submitting process there, as if it had stopped before submission.
   */
  beforeSend: ((tx: PendingTransaction) => Promise<void>) | null = null;
  /**
   * Chaos: runs after the node accepted and executed a transaction, before its hash is returned. A
   * promise that never settles freezes the submitter after submission, before it records anything.
   */
  afterSend: ((sent: SentTransaction) => Promise<void>) | null = null;
  /** Chaos: runs before a finalization wait answers (a promise that never settles freezes the waiter). */
  beforeFinalization: ((txHash: string) => Promise<void>) | null = null;

  constructor(bureau: FakeBureau, now: () => number) {
    this.bureau = bureau;
    this.#now = now;
  }

  addAccount(account: TestAccount, balance: bigint): void {
    this.#accounts.set(account.address, { account, nonce: 1n, balance });
  }

  balanceOf(address: string): bigint {
    return this.#state(address).balance;
  }

  nonceOf(address: string): bigint {
    return this.#state(address).nonce;
  }

  #state(address: string): AccountState {
    const s = this.#accounts.get(address);
    if (s === undefined) throw new Error(`account ${address} does not exist`);
    return s;
  }

  #blockTime(): bigint {
    return BigInt(this.#now());
  }

  // -- the facilitator's ChainPort -----------------------------------------

  async sendTransaction(tx: Transaction.Finalized): Promise<string> {
    if (this.beforeSend !== null) {
      const receiveName = tx.payload.type === AccountTransactionType.Update ? ReceiveName.toString(tx.payload.receiveName) : null;
      await this.beforeSend({ sender: tx.header.sender.address, receiveName, finalized: tx });
    }
    const sender = this.#state(tx.header.sender.address);
    let sponsor: AccountState | null = null;
    if (tx.version === 1) {
      const unsigned = { version: 1 as const, header: tx.header, payload: tx.payload };
      if (!(await AccountTransactionV1.verifySignature(unsigned, tx.signatures.sender, this.#info(sender)))) throw new Error('invalid sender signature');
      if (tx.header.sponsor !== undefined) {
        sponsor = this.#state(tx.header.sponsor.address);
        if (tx.signatures.sponsor === undefined || !(await AccountTransactionV1.verifySignature(unsigned, tx.signatures.sponsor, this.#info(sponsor)))) {
          throw new Error('invalid sponsor signature');
        }
      }
    } else if (!(await AccountTransactionV0.verifySignature({ version: 0, header: tx.header, payload: tx.payload } as never, tx.signature, this.#info(sender)))) {
      throw new Error('invalid sender signature');
    }
    if (tx.header.nonce.value !== sender.nonce) throw new Error(`nonce ${tx.header.nonce.value}, expected ${sender.nonce}`);
    sender.nonce += 1n;
    const hash = transactionHash(tx);
    const fee = energyToMicroCcd(this.usedEnergy, NODE_RATES);
    (sponsor ?? sender).balance -= fee;

    const payload = tx.payload;
    let receiveName: string | null = null;
    let parameter: Uint8Array | null = null;
    let amount = 0n;
    let rejectCode: number | null = null;
    let events: BureauEvent[] = [];
    if (payload.type === AccountTransactionType.Update) {
      receiveName = ReceiveName.toString(payload.receiveName);
      parameter = Uint8Array.from(Parameter.toBuffer(payload.message));
      amount = payload.amount.microCcdAmount;
      try {
        events = this.#update(sender, payload.address, receiveName, parameter, amount, true);
      } catch (e) {
        if (!(e instanceof BureauReject)) throw e;
        rejectCode = e.code;
      }
    } else {
      rejectCode = -1;
    }
    const ok = rejectCode === null;
    const sent: SentTransaction = { hash, sender: sender.account.address, sponsor: sponsor?.account.address ?? null, receiveName, parameter, amount, ok, rejectCode, events };
    this.sent.push(sent);
    this.#outcomes.set(hash, {
      txHash: hash,
      blockHash: toHex(sha256(utf8(`block of ${hash}`))),
      ok,
      sender: sender.account.address,
      sponsor: sponsor?.account.address ?? null,
      feeMicroCcd: fee,
      energyUsed: this.usedEnergy,
      rejectCode,
      rejectReason: ok ? null : 'RejectedReceive',
      transfer: null,
    });
    for (const event of events) for (const listener of this.#listeners) listener({ source: 'bureau', event });
    if (this.afterSend !== null) await this.afterSend(sent);
    return hash;
  }

  /** What the node knows of a transaction hash: every accepted transaction is final at once here. */
  async transactionStatus(txHash: string): Promise<'unknown' | 'pending' | 'finalized'> {
    return this.#outcomes.has(txHash) ? 'finalized' : 'unknown';
  }

  /** Executes a bureau update from `sender`; moves the attached and forwarded CCD when it commits. */
  #update(sender: AccountState, address: SdkContractAddress.Type, receiveName: string, parameter: Uint8Array, amount: bigint, commit: boolean): BureauEvent[] {
    const bureau = this.bureau.config.address;
    if (address.index !== bureau.index || address.subindex !== bureau.subindex) throw new BureauReject('NotFound');
    const prefix = `${BUREAU_CONTRACT_NAME}.`;
    if (!receiveName.startsWith(prefix)) throw new BureauReject('ParseParams');
    if (sender.balance < amount) throw new BureauReject('TransferFailed');
    const fx = this.bureau.execute(receiveName.slice(prefix.length), parameter, { sender: sender.account.raw, amount, now: this.#blockTime() }, commit);
    if (commit) {
      sender.balance -= amount;
      for (const t of fx.transfers) this.#state(accountAddressToBase58(t.to)).balance += t.amount;
    }
    return fx.events;
  }

  async dryRun(request: DryRunRequest): Promise<DryRunResult> {
    try {
      this.#update(
        this.#state(request.invoker),
        SdkContractAddress.create(request.contract.index, request.contract.subindex),
        request.receiveName,
        request.parameter,
        request.amount,
        false,
      );
      return { ok: true, usedEnergy: this.usedEnergy };
    } catch (e) {
      if (!(e instanceof BureauReject)) throw e;
      return { ok: false, usedEnergy: this.usedEnergy, rejectCode: e.code, reason: 'RejectedReceive' };
    }
  }

  async waitForFinalization(txHash: string): Promise<TxOutcome> {
    if (this.beforeFinalization !== null) await this.beforeFinalization(txHash);
    const outcome = this.#outcomes.get(txHash);
    if (outcome === undefined) throw new Error(`unknown transaction ${txHash}`);
    return outcome;
  }

  #info(s: AccountState): AccountInfo {
    return accountInfo(s.account, s.nonce, s.balance);
  }

  async getAccountInfo(address: string): Promise<AccountInfo> {
    return this.#info(this.#state(address));
  }

  async getNextAccountNonce(address: string): Promise<bigint> {
    return this.#state(address).nonce;
  }

  async getBlockChainParameters(): Promise<ChainRates> {
    return NODE_RATES;
  }

  async getAgentWallet(tokenId: bigint): Promise<string | null> {
    const wallet = this.bureau.agentOf(tokenId)?.agentWallet ?? null;
    return wallet === null ? null : accountAddressToBase58(wallet);
  }

  async tabOf(tabId: bigint): Promise<TabView | null> {
    return this.bureau.tabOf(tabId);
  }

  async lineOf(lineId: bigint): Promise<LineView | null> {
    return this.bureau.lineOf(lineId);
  }

  async getTokenState(): Promise<TokenState | null> {
    return null;
  }

  async getAccountTokenState(): Promise<AccountTokenState | null> {
    return null;
  }

  // -- the other services' ports --------------------------------------------

  /** The buyer client's chain port. */
  clientChain(): ClientChain {
    return {
      tabOf: async (tabId) => this.bureau.tabOf(tabId),
      lineOf: async (lineId) => this.bureau.lineOf(lineId),
      nextNonce: async (address) => this.nonceOf(address),
      dryRun: async (input: DryRunInput) => {
        const res = await this.dryRun({
          invoker: input.invoker,
          contract: this.bureau.config.address,
          receiveName: `${BUREAU_CONTRACT_NAME}.${input.entrypoint}`,
          parameter: input.parameter,
          amount: input.amount,
          energy: 25_000n,
        });
        if (res.ok) return res.usedEnergy;
        throw new ClientError('dry_run_failed', `${input.entrypoint} would be rejected (${res.rejectCode})`, { details: { rejectCode: res.rejectCode } });
      },
    };
  }

  /**
   * The seller's tab_bureau views; they throw while {@link FakeNode.sellerReadsDown} is set and
   * whenever {@link FakeNode.sellerReadFault} returns an error.
   */
  sellerBureau(): BureauPort {
    const up = (): void => {
      if (this.sellerReadsDown) throw new Error('the node is unreachable');
      const fault = this.sellerReadFault?.() ?? null;
      if (fault !== null) throw fault;
    };
    return {
      tabOf: async (tabId) => (up(), this.bureau.tabOf(tabId)),
      lineOf: async (lineId) => (up(), this.bureau.lineOf(lineId)),
      sellerOf: async (tokenId) => (up(), this.bureau.sellerOf(tokenId)),
      checkSpend: async (tabId, amountAfter): Promise<SpendDecision> => (up(), this.bureau.checkSpend(tabId, amountAfter, this.#blockTime())),
    };
  }

  /** Finalized bureau events, as the finalized-block watcher delivers them. */
  events(): ChainEventSource {
    return {
      subscribe: (handler) => {
        this.#listeners.add(handler);
        return () => this.#listeners.delete(handler);
      },
    };
  }

  /** The handshake's registry and bureau reads. */
  handshakeChain(): HandshakeChain {
    return {
      agentOf: async (tokenId) => this.bureau.agentOf(tokenId),
      ownerOfKey: async (key) => this.bureau.ownerOfKey(key),
      lineOf: async (lineId) => this.bureau.lineOf(lineId),
      sellerOf: async (tokenId) => this.bureau.sellerOf(tokenId),
      standingOf: async (key) => this.bureau.standingOf(key),
      registryModulesOk: async () => true,
    };
  }

  /** keyd's tab directory: lane count, cycle clock, the tab's seller key snapshot and its on-chain bound. */
  tabDirectory(): TabDirectory {
    return {
      tabTerms: async (tabId): Promise<TabTerms | null> => {
        const tab = this.bureau.tabOf(tabId);
        if (tab === null) return null;
        const seller = this.bureau.sellerOf(tab.sellerToken);
        const current = seller !== null && bytesEqual(seller.owner, tab.sellerOwner) ? [seller.sessionKey.publicKey] : [];
        return {
          tabId,
          maxLanes: tab.maxLanes,
          openedAt: tab.openedAt,
          cycleMs: tab.cycleMs,
          sellerKeys: [tab.sellerKey, ...current],
          onChainLimit: tab.settledTotal + tab.limit,
        };
      },
    };
  }
}

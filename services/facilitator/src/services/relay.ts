/**
 * POST /relay: send an allow-listed bureau call (`reportDefault` with a seller-signed ReportV1, or
 * `pruneExpired`) from the relay account R, which pays its own fee.
 *
 * Every relay shares one queue lane (R's nonce), so a request is checked before it takes the lane:
 * a malformed call, a report for a missing or closed tab, a report the seller did not sign, or a
 * prune of a key that is not prunable never waits in it. A prune is relayed only when every key it
 * names is prunable now; the contract skips any other key, so a prune of unknown keys would cost R
 * a fee and change nothing.
 */
import {
  AccountAddress,
  CcdAmount,
  ContractAddress as SdkContractAddress,
  Energy,
  Parameter,
  ReceiveName,
  SequenceNumber,
  Transaction,
  TransactionExpiry,
} from '@concordium/web-sdk';
import {
  accountAddressToBase58,
  BUREAU_CONTRACT_NAME,
  BUREAU_ENTRYPOINTS,
  bytesEqual,
  decodePruneExpiredParams,
  decodeReportDefaultParams,
  encodeStandingOfParams,
  KEY_TYPE_ED25519,
  reportFor,
  ReportV1Codec,
  SESSION_KEY_NAMESPACE,
  toHex,
  type ExternalKeyId,
  type ReportDefaultParams,
  type SellerView,
  type Standing,
  type StandingKey,
  type TabView,
} from '@opentab/codec';
import { withMargin } from '../cost.js';
import { badRequest, FacilitatorError, forbidden, messageOf } from '../errors.js';
import { fingerprint } from '../hash.js';
import type { Pipeline, Prepared, Reply } from '../pipeline.js';
import { arrayBuffer } from '../tx/wire.js';

/** Entrypoints /relay sends. */
export const RELAY_ENTRYPOINTS: readonly string[] = [BUREAU_ENTRYPOINTS.reportDefault, BUREAU_ENTRYPOINTS.pruneExpired];

/** Most standing keys one relayed pruneExpired may carry. */
export const MAX_PRUNE_KEYS = 64;

/**
 * A key counts as prunable only once its flag ran out at least this long ago by this service's
 * clock, so a clock slightly ahead of the chain's does not relay a prune the contract would skip.
 */
export const PRUNE_CLOCK_MARGIN_MS = 60_000n;

/**
 * Whether `pruneExpired` would act on a key with this standing at `nowMs` (spec §3.8): nothing
 * open, and a flag that was set and has expired.
 */
export function isPrunable(s: Standing, nowMs: bigint): boolean {
  return s.openLimits === 0n && s.openDefaults === 0 && s.flagUntil !== 0n && nowMs >= s.flagUntil;
}

/** The ed25519 key of a well-formed ccd-tab session key (namespace, key type, 32 bytes), else null. */
function sessionEd25519(key: ExternalKeyId): Uint8Array | null {
  return key.namespace === SESSION_KEY_NAMESPACE && key.keyType === KEY_TYPE_ED25519 && key.publicKey.length === 32 ? key.publicKey : null;
}

/**
 * The key the contract checks a tab's `ReportV1` signature against (`seller_key_for`): the
 * seller's current pinned session key while the seller record still belongs to the tab's seller
 * owner, so the seller can rotate keys; the key the tab snapshotted at `openTab` once the seller
 * agent has changed hands. `seller` is `sellerOf(tab.sellerToken)`, or undefined when the chain
 * port has no `sellerOf` (then the snapshot).
 */
export function reportKeyFor(tab: TabView, seller: SellerView | null | undefined): Uint8Array {
  if (seller !== undefined && seller !== null && bytesEqual(seller.owner, tab.sellerOwner)) {
    return sessionEd25519(seller.sessionKey) ?? tab.sellerKey;
  }
  return tab.sellerKey;
}

/** A relay call that passed the checks that need no relay nonce. */
interface Checked {
  readonly entrypoint: string;
  readonly parameter: Uint8Array;
  /** The budget owner: the tab's seller owner for a report, R itself for a prune. */
  readonly owner: string;
  readonly keys: readonly StandingKey[];
}

export class RelayService {
  readonly #pipeline: Pipeline;

  constructor(pipeline: Pipeline) {
    this.#pipeline = pipeline;
  }

  async relay(entrypoint: string, parameter: Uint8Array): Promise<Reply> {
    if (!RELAY_ENTRYPOINTS.includes(entrypoint)) throw forbidden('entrypoint_not_allowed', `/relay does not send ${entrypoint}`);
    const pipeline = this.#pipeline;
    const hash = fingerprint(entrypoint, parameter);
    const key = `relay:${hash}`;
    const existing = await pipeline.deps.ledger.find(key);
    // A recorded relay is replayed before the parameter is checked against the chain again.
    const recorded = existing === null ? null : pipeline.replay(existing, hash);
    if (recorded !== null) return recorded;
    // An unfinished row is followed in the lane (`run`): the chain may already show what the relayed
    // call itself changed, so it is checked again only if it must be prepared again.
    const checked = existing === null || existing.status === 'released' ? await this.#check(entrypoint, parameter) : null;
    // One lane for the relay account: its transactions are sent one nonce at a time.
    return pipeline.inLane(pipeline.deps.relay.address, () =>
      pipeline.run(key, hash, async () =>
        checked === null ? this.#prepare(await this.#check(entrypoint, parameter), key, hash) : this.#prepare(checked, key, hash, true),
      ),
    );
  }

  /** Decodes the parameter strictly and checks it against the chain (no relay nonce needed). */
  async #check(entrypoint: string, parameter: Uint8Array): Promise<Checked> {
    if (entrypoint === BUREAU_ENTRYPOINTS.pruneExpired) {
      let keys: StandingKey[];
      try {
        keys = decodePruneExpiredParams(parameter);
      } catch (e) {
        throw badRequest('invalid_parameter', `not a PruneParams: ${messageOf(e)}`);
      }
      if (keys.length === 0 || keys.length > MAX_PRUNE_KEYS) {
        throw badRequest('invalid_parameter', `pruneExpired takes 1..${MAX_PRUNE_KEYS} keys`);
      }
      const seen = new Set<string>();
      for (const k of keys) {
        const id = toHex(encodeStandingOfParams(k));
        if (seen.has(id)) throw badRequest('invalid_parameter', 'pruneExpired names a key twice');
        seen.add(id);
      }
      await this.#checkPrunable(keys);
      return { entrypoint, parameter, owner: this.#pipeline.deps.relay.address, keys };
    }
    let params;
    try {
      params = decodeReportDefaultParams(parameter);
    } catch (e) {
      throw badRequest('invalid_parameter', `not a ReportDefaultParams: ${messageOf(e)}`);
    }
    if (params.reportSig === null) throw badRequest('missing_report_sig', 'a relayed report needs the seller-signed ReportV1');
    const tab = await this.#pipeline.deps.chain.tabOf(params.tabId);
    if (tab === null) throw new FacilitatorError('tab_not_found', 404, `tab ${params.tabId} does not exist`);
    if (tab.status === 'Closed') throw new FacilitatorError('tab_closed', 409, `tab ${params.tabId} is closed`);
    await this.#checkReportSig(params, params.reportSig, tab);
    return { entrypoint, parameter, owner: accountAddressToBase58(tab.sellerOwner), keys: [] };
  }

  /**
   * 403 `invalid_report_sig` unless `reportSig` verifies over the `ReportV1` the contract rebuilds
   * for this report (spec §2.8: our genesis and bureau, the tab, the cycle, the hash of exactly these
   * vouchers, `issued_at` = the end of the cycle) under the key the contract checks it against. Only
   * reports a seller signed wait in the relay lane. Verified with ZIP-215 rules, as the contract's
   * `verify_ed25519_signature` does, so nothing the contract accepts is refused here.
   */
  async #checkReportSig(params: ReportDefaultParams, reportSig: Uint8Array, tab: TabView): Promise<void> {
    const pipeline = this.#pipeline;
    const { chain, policy } = pipeline.deps;
    let seller: SellerView | null | undefined;
    if (chain.sellerOf !== undefined) {
      try {
        seller = await chain.sellerOf(tab.sellerToken);
      } catch (e) {
        throw pipeline.unavailable('cannot read the seller record', e);
      }
    }
    let valid: boolean;
    try {
      const report = reportFor({
        genesis: policy.genesis,
        bureau: policy.bureau,
        tabId: params.tabId,
        cycle: params.cycle,
        vouchers: params.vouchers,
        openedAt: tab.openedAt,
        cycleMs: tab.cycleMs,
      });
      valid = ReportV1Codec.verify(report, reportSig, reportKeyFor(tab, seller), { strict: false });
    } catch {
      // A cycle whose end does not fit a timestamp: the contract refuses that report too.
      valid = false;
    }
    if (!valid) {
      throw forbidden('invalid_report_sig', "reportSig is not the seller's ReportV1 signature for this tab, cycle and vouchers");
    }
  }

  /** 422 `nothing_to_prune` unless every key is prunable now (`standingOf`). */
  async #checkPrunable(keys: readonly StandingKey[]): Promise<void> {
    const { chain, now } = this.#pipeline.deps;
    if (chain.standingOf === undefined) {
      throw new FacilitatorError('prune_unavailable', 503, 'this facilitator cannot read standing records, so it relays no pruneExpired');
    }
    const at = BigInt(now()) - PRUNE_CLOCK_MARGIN_MS;
    for (const [i, k] of keys.entries()) {
      let standing: Standing;
      try {
        standing = await chain.standingOf(k);
      } catch (e) {
        throw this.#pipeline.unavailable('cannot read a standing record', e);
      }
      if (!isPrunable(standing, at)) {
        throw new FacilitatorError(
          'nothing_to_prune',
          422,
          `key ${i} is not prunable now: pruneExpired acts only on a key with nothing open whose flag has expired`,
          { key: i },
        );
      }
    }
  }

  /** `recheck`: the call was checked before it took the lane, and a prune's keys are read again. */
  async #prepare(checked: Checked, requestKey: string, requestHash: string, recheck = false): Promise<Prepared> {
    const pipeline = this.#pipeline;
    const { chain, relay, policy, now } = pipeline.deps;
    const { entrypoint, parameter, owner } = checked;
    // An earlier prune in the lane may have pruned these keys since they were checked.
    if (recheck && checked.keys.length > 0) await this.#checkPrunable(checked.keys);
    const receiveName = `${BUREAU_CONTRACT_NAME}.${entrypoint}`;
    const used = await pipeline.dryRun({ invoker: relay.address, contract: policy.bureau, receiveName, parameter, amount: 0n });
    const nonce = await chain.getNextAccountNonce(relay.address);
    const expiry = BigInt(Math.floor(now() / 1000) + policy.buildExpirySeconds);
    const signable = Transaction.updateContract(
      {
        amount: CcdAmount.zero(),
        address: SdkContractAddress.create(policy.bureau.index, policy.bureau.subindex),
        receiveName: ReceiveName.fromString(receiveName),
        message: Parameter.fromBuffer(arrayBuffer(parameter)),
      },
      Energy.create(withMargin(used, policy.energyMarginPct)),
    )
      .addMetadata({
        sender: AccountAddress.fromBase58(relay.address),
        nonce: SequenceNumber.create(nonce),
        expiry: TransactionExpiry.fromEpochSeconds(expiry),
      })
      .build();
    const totalEnergy = Transaction.preFinalized(signable).header.energyAmount.value;
    pipeline.checkEnergyCap(totalEnergy);
    const quote = await pipeline.quote(totalEnergy, relay.address);
    const finalized = Transaction.finalize(Transaction.addSignature(signable, await relay.signAsSender(signable)));
    return {
      finalized,
      reservation: {
        kind: 'relay',
        requestKey,
        requestHash,
        owner,
        sender: relay.address,
        feePayer: relay.address,
        entrypoint,
        energyLimit: totalEnergy,
        costMicroCcd: quote.microCcd,
        costMicroEur: quote.microEur,
        amountMicroCcd: 0n,
        paidCalls: 0n,
      },
    };
  }
}

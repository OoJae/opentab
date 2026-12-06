/**
 * The tab_bureau contract interface, checked against the contract's own encoding.
 *
 * spec/vectors/contract-types.json is written by contracts/tab_bureau/tests/vectors.rs from the
 * contract's types with concordium-std `to_bytes`: the init parameter, every entrypoint
 * parameter, every view return value, every event and every reject code. This test:
 *  - rebuilds every entrypoint parameter from `fields` with the codec's public encoder for that
 *    entrypoint and requires the exact Rust bytes;
 *  - decodes every view return value with the codec's public decoder for that view;
 *  - round-trips every entry and rejects a trailing byte, as the contract's strict parser does;
 *  - checks the NoGo reasons, ParamsChanged.what values and reject codes by name;
 *  - checks the hashes and signatures the contract recomputes on-chain over the same values;
 *  - enforces coverage both ways against the entrypoints declared in the contract source: every
 *    entrypoint, view and event has a vector and a codec function, and every vector type has a
 *    TS mapping.
 */
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  type AnyFieldCodec,
  agreementHash,
  attestationHash,
  BUREAU_ENTRYPOINTS,
  BUREAU_ERRORS,
  BUREAU_EVENT_TAGS,
  type BureauConfig,
  type BureauEvent,
  bureauConfig,
  bureauErrorCode,
  bureauErrorName,
  bureauEvent,
  CloseAckV1Codec,
  CloseVoucherV1Codec,
  ConsentAttestationV1Codec,
  capOfParams,
  checkSpendParams,
  clearFlagParams,
  closeAckFor,
  concatBytes,
  decodeBureauEvent,
  decodeCapOfParams,
  decodeCapOfResult,
  decodeCheckSpendParams,
  decodeClearFlagParams,
  decodeConfig,
  decodeConfigResult,
  decodeExternalKeyId,
  decodeIdParams,
  decodeLineOfResult,
  decodeOpenLineParams,
  decodeOpenTabParams,
  decodePruneExpiredParams,
  decodeRaiseLimitParams,
  decodeRegisterSellerParams,
  decodeRepinRegistryParams,
  decodeReportDefaultParams,
  decodeResolveDefaultParams,
  decodeSellerOfResult,
  decodeSellerPolicy,
  decodeSetAllowListsParams,
  decodeSetParamsParams,
  decodeSettleTabParams,
  decodeSpendDecision,
  decodeStandingKey,
  decodeStandingOfResult,
  decodeTabOfResult,
  decodeUpgradeParams,
  type ExternalKeyId,
  encodeBureauEvent,
  encodeCapOfParams,
  encodeCapOfResult,
  encodeCheckSpendParams,
  encodeClearFlagParams,
  encodeCloseLineParams,
  encodeCloseTabParams,
  encodeExternalKeyId,
  encodeInitParams,
  encodeLineOfParams,
  encodeLineOfResult,
  encodeOpenLineParams,
  encodeOpenTabParams,
  encodePruneExpiredParams,
  encodeRaiseLimitParams,
  encodeRegisterSellerParams,
  encodeRepinRegistryParams,
  encodeReportDefaultParams,
  encodeResolveDefaultParams,
  encodeSellerOfParams,
  encodeSellerOfResult,
  encodeSellerPolicy,
  encodeSetAllowListsParams,
  encodeSetParamsParams,
  encodeSettleTabParams,
  encodeSignedVouchers,
  encodeSpendDecision,
  encodeStanding,
  encodeStandingKey,
  encodeStandingOfParams,
  encodeTabOfParams,
  encodeTabOfResult,
  encodeUpgradeParams,
  fromHex,
  LimitV1Codec,
  type LineOpenedEvent,
  LineTermsV1Codec,
  type LineView,
  lineCommitment,
  lineView,
  MESSAGE_CODECS,
  type MessageName,
  type OpenLineParams,
  type OpenTabParams,
  openLineParams,
  openTabParams,
  PARAMS_CHANGED_WHAT,
  policyHash,
  pruneExpiredParams,
  type RaiseLimitParams,
  type RegisterSellerParams,
  type ReportDefaultParams,
  ReportV1Codec,
  raiseLimitParams,
  registerSellerParams,
  repinRegistryParams,
  reportDefaultParams,
  reportFor,
  resolveDefaultParams,
  SPEND_NOGO_REASONS,
  type SellerPolicy,
  type SellerRegisteredEvent,
  type SellerView,
  type SettleTabParams,
  type StandingKey,
  sellerPolicy,
  sellerView,
  secp256k1KeyId,
  sessionKeyHash,
  sessionKeyScheme,
  setAllowListsParams,
  setParamsParams,
  settleTabParams,
  spendDecision,
  standing,
  standingKey,
  standingKeyFor,
  TabAgreementV1Codec,
  type TabView,
  tabView,
  termsHash,
  toHex,
  upgradeParams,
  VoucherV1Codec,
  verifySessionSignature,
  vouchersHash,
  wire,
} from '../src/index.js';
import { coerce, explainMismatch, parseJsonExact, type VectorCase } from './vectors-lib.js';

const VECTORS_DIR = fileURLToPath(new URL('../../../spec/vectors/', import.meta.url));
const CONTRACT_TYPES = `${VECTORS_DIR}contract-types.json`;
const CONTRACT_RS = fileURLToPath(new URL('../../../contracts/tab_bureau/src/contract.rs', import.meta.url));

/** One entry of contract-types.json; some carry extra keys (hash, vouchers_hash, reason_name, ...). */
interface Entry {
  name: string;
  type: string;
  fields: unknown;
  bytes: string;
  [extra: string]: unknown;
}

// The encoders differ in their value type; the vectors check the table instead of the compiler.
type AnyEncoder = (value: any) => Uint8Array;

interface WireType {
  /** A codec with the contract's layout, used to read `fields`. */
  codec: AnyFieldCodec;
  encode: AnyEncoder;
  decode: (bytes: Uint8Array) => unknown;
}

/** The contract's `PruneParams { keys }`: the codec's pruneExpired takes the key list itself. */
const pruneParams = wire.struct<{ keys: StandingKey[] }>('PruneParams', [['keys', pruneExpiredParams]]);
const encodePrune = (p: { keys: StandingKey[] }): Uint8Array => encodePruneExpiredParams(p.keys);

/** Every Rust type in contract-types.json (the generator's `type`), with the codec's functions for it. */
const WIRE_TYPES: Readonly<Record<string, WireType>> = {
  ExternalKeyId: { codec: wire.externalKeyId, encode: encodeExternalKeyId, decode: decodeExternalKeyId },
  Config: { codec: bureauConfig, encode: encodeInitParams, decode: decodeConfig },
  SellerPolicy: { codec: sellerPolicy, encode: encodeSellerPolicy, decode: decodeSellerPolicy },
  RegisterSellerParams: {
    codec: registerSellerParams,
    encode: encodeRegisterSellerParams,
    decode: decodeRegisterSellerParams,
  },
  OpenLineParams: { codec: openLineParams, encode: encodeOpenLineParams, decode: decodeOpenLineParams },
  OpenTabParams: { codec: openTabParams, encode: encodeOpenTabParams, decode: decodeOpenTabParams },
  SettleTabParams: { codec: settleTabParams, encode: encodeSettleTabParams, decode: decodeSettleTabParams },
  ReportDefaultParams: {
    codec: reportDefaultParams,
    encode: encodeReportDefaultParams,
    decode: decodeReportDefaultParams,
  },
  CheckSpendParams: { codec: checkSpendParams, encode: encodeCheckSpendParams, decode: decodeCheckSpendParams },
  StandingKey: { codec: standingKey, encode: encodeStandingKey, decode: decodeStandingKey },
  CapOfParams: { codec: capOfParams, encode: encodeCapOfParams, decode: decodeCapOfParams },
  ClearFlagParams: { codec: clearFlagParams, encode: encodeClearFlagParams, decode: decodeClearFlagParams },
  ResolveDefaultParams: {
    codec: resolveDefaultParams,
    encode: encodeResolveDefaultParams,
    decode: decodeResolveDefaultParams,
  },
  PruneParams: { codec: pruneParams, encode: encodePrune, decode: (b) => ({ keys: decodePruneExpiredParams(b) }) },
  RaiseLimitParams: { codec: raiseLimitParams, encode: encodeRaiseLimitParams, decode: decodeRaiseLimitParams },
  SetParamsParams: { codec: setParamsParams, encode: encodeSetParamsParams, decode: decodeSetParamsParams },
  SetAllowListsParams: {
    codec: setAllowListsParams,
    encode: encodeSetAllowListsParams,
    decode: decodeSetAllowListsParams,
  },
  RepinParams: { codec: repinRegistryParams, encode: encodeRepinRegistryParams, decode: decodeRepinRegistryParams },
  UpgradeParams: { codec: upgradeParams, encode: encodeUpgradeParams, decode: decodeUpgradeParams },
  u64: { codec: wire.u64, encode: encodeCloseTabParams, decode: decodeIdParams },
  SpendDecision: { codec: spendDecision, encode: encodeSpendDecision, decode: decodeSpendDecision },
  Standing: { codec: standing, encode: encodeStanding, decode: decodeStandingOfResult },
  Amount: { codec: wire.amount, encode: encodeCapOfResult, decode: decodeCapOfResult },
  'Option<Seller>': { codec: wire.option(sellerView), encode: encodeSellerOfResult, decode: decodeSellerOfResult },
  'Option<Line>': { codec: wire.option(lineView), encode: encodeLineOfResult, decode: decodeLineOfResult },
  'Option<Tab>': { codec: wire.option(tabView), encode: encodeTabOfResult, decode: decodeTabOfResult },
  Event: { codec: bureauEvent, encode: encodeBureauEvent, decode: decodeBureauEvent },
};

/** The i32 a rejected call returns (spec §3.10); not a codec value, checked by name below. */
const REJECT_CODE = 'RejectCode';

/** The codec's parameter encoder for every entrypoint that takes a parameter, by receive name. */
const PARAMETER_ENCODERS: Readonly<Record<string, AnyEncoder>> = {
  init_tab_bureau: encodeInitParams,
  registerSeller: encodeRegisterSellerParams,
  openLine: encodeOpenLineParams,
  openTab: encodeOpenTabParams,
  settleTab: encodeSettleTabParams,
  reportDefault: encodeReportDefaultParams,
  closeTab: encodeCloseTabParams,
  closeLine: encodeCloseLineParams,
  clearFlag: encodeClearFlagParams,
  resolveDefault: encodeResolveDefaultParams,
  pruneExpired: encodePrune,
  raiseLimit: encodeRaiseLimitParams,
  setParams: encodeSetParamsParams,
  setAllowLists: encodeSetAllowListsParams,
  repinRegistry: encodeRepinRegistryParams,
  upgrade: encodeUpgradeParams,
  check_spend: encodeCheckSpendParams,
  lineOf: encodeLineOfParams,
  tabOf: encodeTabOfParams,
  sellerOf: encodeSellerOfParams,
  standingOf: encodeStandingOfParams,
  capOf: encodeCapOfParams,
};

/** The codec's return-value decoder for every view, by receive name. */
const RETURN_DECODERS: Readonly<Record<string, (bytes: Uint8Array) => unknown>> = {
  check_spend: decodeSpendDecision,
  lineOf: decodeLineOfResult,
  tabOf: decodeTabOfResult,
  sellerOf: decodeSellerOfResult,
  standingOf: decodeStandingOfResult,
  capOf: decodeCapOfResult,
  config: decodeConfigResult,
};

// ---------------------------------------------------------------------------
// Loading

const entries: Entry[] = existsSync(CONTRACT_TYPES)
  ? (parseJsonExact(readFileSync(CONTRACT_TYPES, 'utf8')) as Entry[])
  : [];

function entry(name: string): Entry {
  const e = entries.find((x) => x.name === name);
  if (!e) throw new Error(`spec/vectors/contract-types.json has no entry named ${JSON.stringify(name)}`);
  return e;
}

function wireType(e: Entry): WireType {
  const t = WIRE_TYPES[e.type];
  if (!t) throw new Error(`${e.name}: no TS mapping for the Rust type ${e.type}`);
  return t;
}

/** The entry's `fields` as a codec value. */
function valueOf<T>(e: Entry): T {
  return coerce(wireType(e).codec, e.fields, e.type) as T;
}

const named = <T>(name: string): T => valueOf<T>(entry(name));

/** Case `index` of spec/vectors/<message>.json, as a codec value plus its full signed bytes. */
function message<T>(name: MessageName, index: number): { value: T; bytes: Uint8Array } {
  const cases = parseJsonExact(readFileSync(`${VECTORS_DIR}${name}.json`, 'utf8')) as VectorCase[];
  const c = cases[index];
  if (!c) throw new Error(`spec/vectors/${name}.json has no case ${index}`);
  return { value: coerce(MESSAGE_CODECS[name].body, c.fields, name) as T, bytes: fromHex(c.bytes) };
}

function expectBytes(e: Entry, encode: AnyEncoder, value: unknown, what: string): void {
  const built = encode(value);
  const expected = fromHex(e.bytes);
  if (toHex(built) !== toHex(expected)) {
    const t = wireType(e);
    const why = explainMismatch({ name: e.type, codec: t.codec, encode: t.encode, decode: t.decode }, value, expected, built);
    throw new Error(`${e.name}: ${what} built different bytes: ${why}`);
  }
}

/** The entrypoints declared in the contract source: receive name, schema parameter and return types. */
interface Declared {
  name: string;
  parameter: string | null;
  returnValue: string | null;
  event: string | null;
}

function declaredEntrypoints(source: string): Declared[] {
  const out: Declared[] = [];
  for (const m of source.matchAll(/#\[(init|receive)\(([^\]]*)\)\]/g)) {
    const attrs = m[2] ?? '';
    const get = (key: string) => attrs.match(new RegExp(`\\b${key}\\s*=\\s*"([^"]*)"`))?.[1] ?? null;
    const name = m[1] === 'init' ? `init_${get('contract')}` : get('name');
    if (name === null) throw new Error(`receive attribute without a name: ${attrs}`);
    out.push({ name, parameter: get('parameter'), returnValue: get('return_value'), event: get('event') });
  }
  return out;
}

// ---------------------------------------------------------------------------

if (entries.length === 0) {
  describe('tab_bureau contract types (spec/vectors/contract-types.json)', () => {
    it('contract-types.json is present and not empty', () => {
      throw new Error(`no contract-type vectors in ${CONTRACT_TYPES}: the Rust tests write them (contracts/tab_bureau/tests/vectors.rs)`);
    });
  });
} else {
  describe('every contract-types.json entry round-trips through the codec', () => {
    it('every Rust type has a TS mapping', () => {
      const unknown = entries.filter((e) => e.type !== REJECT_CODE && !(e.type in WIRE_TYPES));
      expect(unknown.map((e) => `${e.name} (${e.type})`)).toEqual([]);
    });

    const mapped = entries.filter((e) => e.type in WIRE_TYPES);
    it.each(mapped.map((e) => [e.name, e] as const))('%s', (_name, e) => {
      const t = wireType(e);
      const value = valueOf<unknown>(e);
      const bytes = fromHex(e.bytes);
      expectBytes(e, t.encode, value, 'the encoder');
      expect(t.decode(bytes)).toEqual(value);
      // Strict like the contract's parse_exact: one trailing byte is an error.
      expect(() => t.decode(concatBytes(bytes, Uint8Array.of(0)))).toThrow(/trailing/);
    });
  });

  describe('coverage against the entrypoints declared in contracts/tab_bureau/src/contract.rs', () => {
    if (!existsSync(CONTRACT_RS)) {
      it('the contract source is present', () => {
        throw new Error(`contract source not found: ${CONTRACT_RS}`);
      });
      return;
    }
    const declared = declaredEntrypoints(readFileSync(CONTRACT_RS, 'utf8'));
    const ofType = (type: string) => entries.filter((e) => e.type === type);

    it('BUREAU_ENTRYPOINTS names exactly the receive functions of the contract', () => {
      const receive = declared.filter((d) => !d.name.startsWith('init_')).map((d) => d.name);
      expect(receive.length).toBeGreaterThan(0);
      expect([...receive].sort()).toEqual(Object.values(BUREAU_ENTRYPOINTS).sort());
    });

    const withParameter = declared.filter((d) => d.parameter !== null);
    it.each(withParameter.map((d) => [d.name, d.parameter, d] as const))(
      '%s(%s): the codec encoder reproduces every Rust parameter vector',
      (name, parameter, _d) => {
        const encode = PARAMETER_ENCODERS[name];
        if (!encode) throw new Error(`no parameter encoder for ${name} in PARAMETER_ENCODERS`);
        const vectors = ofType(parameter as string);
        expect(vectors.length, `vectors of type ${parameter}`).toBeGreaterThan(0);
        for (const e of vectors) expectBytes(e, encode, valueOf<unknown>(e), `the ${name} encoder`);
      },
    );

    it('only entrypoints that take a parameter have an encoder', () => {
      expect(Object.keys(PARAMETER_ENCODERS).sort()).toEqual(withParameter.map((d) => d.name).sort());
    });

    const views = declared.filter((d) => d.returnValue !== null);
    it.each(views.map((d) => [d.name, d.returnValue, d] as const))(
      '%s -> %s: the codec decoder reads every Rust return vector',
      (name, returnValue, _d) => {
        const decode = RETURN_DECODERS[name];
        if (!decode) throw new Error(`no return decoder for ${name} in RETURN_DECODERS`);
        const vectors = ofType(returnValue as string);
        expect(vectors.length, `vectors of type ${returnValue}`).toBeGreaterThan(0);
        for (const e of vectors) expect(decode(fromHex(e.bytes)), e.name).toEqual(valueOf<unknown>(e));
      },
    );

    it('only views have a return decoder', () => {
      expect(Object.keys(RETURN_DECODERS).sort()).toEqual(views.map((d) => d.name).sort());
    });

    it('every event has a vector, and the contract logs the Event type', () => {
      expect(declared.find((d) => d.name.startsWith('init_'))?.event).toBe('Event');
      const variants = new Set(ofType('Event').map((e) => (e.fields as { variant: string }).variant));
      expect([...variants].sort()).toEqual(Object.keys(BUREAU_EVENT_TAGS).sort());
      for (const e of ofType('Event')) {
        const f = e.fields as { variant: keyof typeof BUREAU_EVENT_TAGS; tag: bigint | string };
        expect(BigInt(f.tag), e.name).toBe(BigInt(BUREAU_EVENT_TAGS[f.variant]));
      }
    });
  });

  describe('names the contract gives to codes', () => {
    it('every NoGo reason of check_spend (spec §3.8)', () => {
      const seen: string[] = [];
      for (const e of entries.filter((x) => x.type === 'SpendDecision' && x.reason_name !== undefined)) {
        const d = decodeSpendDecision(fromHex(e.bytes));
        if (d.go) throw new Error(`${e.name} decodes as Go`);
        expect(d.reason, e.name).toBe(e.reason_name);
        seen.push(d.reason);
      }
      expect(seen.sort()).toEqual(Object.values(SPEND_NOGO_REASONS).sort());
    });

    it('every ParamsChanged.what (the admin entrypoint that changed the configuration)', () => {
      const seen: string[] = [];
      for (const e of entries.filter((x) => x.type === 'Event' && x.what_name !== undefined)) {
        const name = e.what_name as keyof typeof PARAMS_CHANGED_WHAT;
        expect(decodeBureauEvent(fromHex(e.bytes)), e.name).toEqual({ type: 'ParamsChanged', what: PARAMS_CHANGED_WHAT[name] });
        seen.push(name);
      }
      expect(seen.sort()).toEqual(Object.keys(PARAMS_CHANGED_WHAT).sort());
    });

    it('every reject code (spec §3.10), as the little-endian i32 a rejected call returns', () => {
      const rejects = entries.filter((e) => e.type === REJECT_CODE);
      for (const e of rejects) {
        const { variant, code } = e.fields as { variant: string; code: string };
        const n = Number(code);
        expect(bureauErrorName(n), e.name).toBe(variant);
        expect(bureauErrorCode(variant as Parameters<typeof bureauErrorCode>[0]), e.name).toBe(n);
        const le = new Uint8Array(4);
        new DataView(le.buffer).setInt32(0, n, true);
        expect(toHex(le), e.name).toBe(e.bytes);
      }
      const names = rejects.map((e) => (e.fields as { variant: string }).variant);
      expect(names.sort()).toEqual(Object.values(BUREAU_ERRORS).sort());
    });
  });

  describe('values the contract recomputes on-chain hold over the vector values', () => {
    const buyerKey = () => named<ExternalKeyId>('ExternalKeyId/buyer session key');
    const sellerKey = () => named<RegisterSellerParams>('RegisterSellerParams/1').sessionKey;
    const tab0 = () => {
      const t = named<TabView | null>('Option<Tab>/Some (tabOf)');
      if (t === null) throw new Error('Option<Tab>/Some (tabOf) is None');
      return t;
    };

    it('session_key_hash = H(serialize(ExternalKeyId)), as LineTermsV1 and openLine use it', () => {
      const e = entry('ExternalKeyId/buyer session key');
      const key = buyerKey();
      expect(toHex(sessionKeyHash(key))).toBe(e.hash);
      expect(message<{ sessionKeyHash: Uint8Array }>('LineTermsV1', 0).value.sessionKeyHash).toEqual(sessionKeyHash(key));
      const ol = named<OpenLineParams>('OpenLineParams/1 (LineTermsV1/1 + ConsentAttestationV1/1)');
      expect(ol.sessionKey).toEqual(key);
      expect(ol.terms.sessionKeyHash).toEqual(sessionKeyHash(ol.sessionKey));
    });

    it('SellerRegistered.policy_hash = H(serialize(SellerPolicy)); sellerOf holds the registered policy and key', () => {
      const e = entry('SellerPolicy/1 (policy_hash preimage)');
      const policy = valueOf<SellerPolicy>(e);
      expect(toHex(policyHash(policy))).toBe(e.hash);
      const rs = named<RegisterSellerParams>('RegisterSellerParams/1');
      expect(rs.policy).toEqual(policy);
      const ev = named<BureauEvent>('Event/SellerRegistered') as SellerRegisteredEvent;
      expect(ev.tokenId).toBe(rs.sellerToken);
      expect(ev.policyHash).toEqual(policyHash(policy));
      const seller = named<SellerView | null>('Option<Seller>/Some (sellerOf)');
      expect(seller?.policy).toEqual(policy);
      expect(seller?.sessionKey).toEqual(rs.sessionKey);
    });

    it('openLine: the bodies are LineTermsV1/1 and ConsentAttestationV1/1; signature, commitment and line record', () => {
      const ol = named<OpenLineParams>('OpenLineParams/1 (LineTermsV1/1 + ConsentAttestationV1/1)');
      expect(LineTermsV1Codec.encode(ol.terms)).toEqual(message('LineTermsV1', 0).bytes);
      expect(ConsentAttestationV1Codec.encode(ol.attestation)).toEqual(message('ConsentAttestationV1', 0).bytes);
      expect(ol.attestation.termsHash).toEqual(termsHash(ol.terms));
      expect(ConsentAttestationV1Codec.verify(ol.attestation, ol.attestationSig, ol.attestorKey)).toBe(true);
      expect(named<BureauConfig>('Config/testnet').attestors).toContainEqual(ol.attestorKey);
      const ev = named<BureauEvent>('Event/LineOpened') as LineOpenedEvent;
      expect(ev.commitment).toEqual(lineCommitment(termsHash(ol.terms), attestationHash(ol.attestation)));
      const line = named<LineView | null>('Option<Line>/Some (lineOf)');
      expect(line?.termsHash).toEqual(termsHash(ol.terms));
      expect(line?.sessionKey).toEqual(ol.sessionKey);
      expect(line?.buyerToken).toBe(ol.terms.buyerToken);
      expect(line?.standingKey).toEqual(standingKeyFor(ol.attestation.tier, ol.terms.owner, ol.attestation.subjectKey));
    });

    it('openTab: the body is TabAgreementV1/1, both session keys sign it, tabOf holds its hash', () => {
      const ot = named<OpenTabParams>('OpenTabParams/1 (TabAgreementV1/1)');
      expect(TabAgreementV1Codec.encode(ot.agreement)).toEqual(message('TabAgreementV1', 0).bytes);
      expect(TabAgreementV1Codec.verify(ot.agreement, ot.buyerSig, buyerKey().publicKey)).toBe(true);
      expect(TabAgreementV1Codec.verify(ot.agreement, ot.sellerSig, sellerKey().publicKey)).toBe(true);
      const tab = tab0();
      expect(tab.agreementHash).toEqual(agreementHash(ot.agreement));
      expect(tab.sellerToken).toBe(ot.agreement.sellerToken);
      expect(tab.sellerWallet).toEqual(ot.agreement.sellerWallet);
      expect(tab.sellerKey).toEqual(sellerKey().publicKey);
      expect(tab.maxLanes).toBe(tab.lanes.length);
      expect(tab.settleWindowMs).toBe(named<BureauConfig>('Config/testnet').settleWindowMs);
    });

    it('settleTab: the ack is the CloseAckV1 rebuilt with issued_at = the close voucher issued_at', () => {
      const withAck = named<SettleTabParams>('SettleTabParams/with CloseAck (CloseVoucherV1/1)');
      const without = named<SettleTabParams>('SettleTabParams/without CloseAck (CloseVoucherV1/1)');
      expect(CloseVoucherV1Codec.encode(withAck.close)).toEqual(message('CloseVoucherV1', 0).bytes);
      expect(CloseVoucherV1Codec.verify(withAck.close, withAck.buyerSig, buyerKey().publicKey)).toBe(true);
      const ack = closeAckFor(withAck.close);
      if (withAck.ackSig === null) throw new Error('the with-ack vector has no ack_sig');
      expect(CloseAckV1Codec.verify(ack, withAck.ackSig, sellerKey().publicKey)).toBe(true);
      expect(CloseAckV1Codec.verify({ ...ack, issuedAt: ack.issuedAt + 1n }, withAck.ackSig, sellerKey().publicKey)).toBe(false);
      expect(without.ackSig).toBeNull();
      expect(without.close).toEqual(withAck.close);
      // tabOf after this settlement records the stated lanes and the total.
      const tab = tab0();
      expect(tab.settledTotal).toBe(withAck.close.total);
      for (const l of withAck.close.lanes) {
        expect(tab.lanes[l.lane]).toEqual({ seq: l.seq, chargedCumulative: l.chargedCumulative });
      }
    });

    it('reportDefault: vouchers_hash = H(u16 count ‖ (body ‖ sig)*) = DefaultReported.evidence_hash', () => {
      const reports = entries.filter((e) => e.type === 'ReportDefaultParams');
      expect(reports.length).toBeGreaterThan(1);
      for (const e of reports) {
        const rd = valueOf<ReportDefaultParams>(e);
        expect(toHex(encodeSignedVouchers(rd.vouchers)), e.name).toBe(e.vouchers_bytes);
        expect(toHex(vouchersHash(rd.vouchers)), e.name).toBe(e.vouchers_hash);
        for (const sv of rd.vouchers) expect(VoucherV1Codec.verify(sv.voucher, sv.sig, buyerKey().publicKey)).toBe(true);
      }
      const first = entry('ReportDefaultParams/1 (signed by ReportV1/1)');
      const ev = named<BureauEvent>('Event/DefaultReported');
      expect(ev.type === 'DefaultReported' && toHex(ev.evidenceHash)).toBe(first.vouchers_hash);
    });

    it('reportDefault: report_sig is over the ReportV1 rebuilt with issued_at = the end of the cycle', () => {
      const rd = named<ReportDefaultParams>('ReportDefaultParams/1 (signed by ReportV1/1)');
      const v0 = rd.vouchers[0];
      if (!v0 || rd.reportSig === null) throw new Error('ReportDefaultParams/1 needs a voucher and a report_sig');
      const tab = tab0();
      const report = reportFor({
        genesis: v0.voucher.genesis,
        bureau: v0.voucher.bureau,
        tabId: rd.tabId,
        cycle: rd.cycle,
        vouchers: rd.vouchers,
        openedAt: tab.openedAt,
        cycleMs: tab.cycleMs,
      });
      expect(ReportV1Codec.encode(report)).toEqual(message('ReportV1', 0).bytes);
      expect(ReportV1Codec.verify(report, rd.reportSig, sellerKey().publicKey)).toBe(true);
      expect(named<ReportDefaultParams>('ReportDefaultParams/2 (sent by the seller owner: lanes 0 and 3, no report_sig)').reportSig).toBeNull();
    });

    it('raiseLimit: the body is LimitV1/1, its tab_id repeats the parameter, the seller key signs it', () => {
      const rl = named<RaiseLimitParams>('RaiseLimitParams/1 (LimitV1/1)');
      expect(LimitV1Codec.encode(rl.limit)).toEqual(message('LimitV1', 0).bytes);
      expect(rl.tabId).toBe(rl.limit.tabId);
      expect(LimitV1Codec.verify(rl.limit, rl.sellerSig, sellerKey().publicKey)).toBe(true);
    });

    it('buyer signatures verify under the pinned key id (verifySession) as under the raw ed25519 key', () => {
      const ot = named<OpenTabParams>('OpenTabParams/1 (TabAgreementV1/1)');
      expect(sessionKeyScheme(buyerKey())).toBe('ed25519');
      expect(TabAgreementV1Codec.verifySession(ot.agreement, ot.buyerSig, buyerKey())).toBe(true);
      const st = named<SettleTabParams>('SettleTabParams/with CloseAck (CloseVoucherV1/1)');
      expect(CloseVoucherV1Codec.verifySession(st.close, st.buyerSig, buyerKey())).toBe(true);
      for (const e of entries.filter((x) => x.type === 'ReportDefaultParams')) {
        for (const sv of valueOf<ReportDefaultParams>(e).vouchers) expect(VoucherV1Codec.verifySession(sv.voucher, sv.sig, buyerKey())).toBe(true);
      }
      // A seller key id is an ed25519 session key too; the seller signature is not the buyer's.
      expect(TabAgreementV1Codec.verifySession(ot.agreement, ot.sellerSig, sellerKey())).toBe(true);
      expect(TabAgreementV1Codec.verifySession(ot.agreement, ot.sellerSig, buyerKey())).toBe(false);
    });
  });

  describe('EVM buyer session keys (spec §1.2, §2.0; draft 0.8)', () => {
    const EVM_KEY = 'ExternalKeyId/evm session key (eip155:84532, secp256k1-compressed)';
    const EVM_OPEN_LINE = 'OpenLineParams/evm (LineTermsV1/1 pinning the EVM session key)';
    const EVM_LINE = 'Option<Line>/Some, EVM session key (lineOf)';
    const EVM_OPEN_TAB = 'OpenTabParams/evm (TabAgreementV1/1, buyer_sig by the EVM session key)';
    const evmKey = () => named<ExternalKeyId>(EVM_KEY);
    const edBuyerKey = () => named<ExternalKeyId>('ExternalKeyId/buyer session key');
    const sellerKey = () => named<RegisterSellerParams>('RegisterSellerParams/1').sessionKey;
    const tabAgreementCase = () => (parseJsonExact(readFileSync(`${VECTORS_DIR}TabAgreementV1.json`, 'utf8')) as VectorCase[])[0]!;

    it('the four entries are present', () => {
      for (const name of [EVM_KEY, EVM_OPEN_LINE, EVM_LINE, EVM_OPEN_TAB]) expect(entries.some((e) => e.name === name), name).toBe(true);
    });

    it('the key id is eip155:84532 / secp256k1-compressed / the TEST-ONLY key, 77 bytes, and its hash is session_key_hash', () => {
      const e = entry(EVM_KEY);
      const key = evmKey();
      const pk33 = fromHex(tabAgreementCase().evm!.public_key_compressed, 33);
      expect(key).toEqual(secp256k1KeyId(pk33));
      expect(sessionKeyScheme(key)).toBe('secp256k1');
      expect(encodeExternalKeyId(key).length).toBe(77);
      expect(toHex(encodeExternalKeyId(key))).toBe(e.bytes);
      expect(decodeExternalKeyId(fromHex(e.bytes))).toEqual(key);
      expect(toHex(sessionKeyHash(key))).toBe(e.hash);
    });

    it('openLine pins the EVM key: LineTermsV1/1 with its session_key_hash, the attestor still ed25519', () => {
      const ol = named<OpenLineParams>(EVM_OPEN_LINE);
      const edOl = named<OpenLineParams>('OpenLineParams/1 (LineTermsV1/1 + ConsentAttestationV1/1)');
      expect(ol.sessionKey).toEqual(evmKey());
      expect(ol.terms.sessionKeyHash).toEqual(sessionKeyHash(evmKey()));
      expect({ ...ol.terms, sessionKeyHash: edOl.terms.sessionKeyHash }).toEqual(edOl.terms);
      expect(ol.attestation.termsHash).toEqual(termsHash(ol.terms));
      expect(ConsentAttestationV1Codec.verify(ol.attestation, ol.attestationSig, ol.attestorKey)).toBe(true);
      expect(named<BureauConfig>('Config/testnet').attestors).toContainEqual(ol.attestorKey);
      expect(toHex(encodeOpenLineParams(ol))).toBe(entry(EVM_OPEN_LINE).bytes);
      expect(decodeOpenLineParams(fromHex(entry(EVM_OPEN_LINE).bytes))).toEqual(ol);
    });

    it('lineOf answers the EVM key byte for byte', () => {
      const line = named<LineView | null>(EVM_LINE);
      const ol = named<OpenLineParams>(EVM_OPEN_LINE);
      expect(line?.sessionKey).toEqual(evmKey());
      expect(line?.termsHash).toEqual(termsHash(ol.terms));
      expect(toHex(encodeLineOfResult(line))).toBe(entry(EVM_LINE).bytes);
      expect(decodeLineOfResult(fromHex(entry(EVM_LINE).bytes))).toEqual(line);
    });

    it('openTab: buyer_sig is the EIP-191 signature of TabAgreementV1/1, the seller signature unchanged', () => {
      const ot = named<OpenTabParams>(EVM_OPEN_TAB);
      const edOt = named<OpenTabParams>('OpenTabParams/1 (TabAgreementV1/1)');
      const bytes = message('TabAgreementV1', 0).bytes;
      expect(TabAgreementV1Codec.encode(ot.agreement)).toEqual(bytes);
      expect(ot.agreement).toEqual(edOt.agreement);
      expect(toHex(ot.buyerSig)).toBe(tabAgreementCase().evm!.signature);
      expect(TabAgreementV1Codec.verifySession(ot.agreement, ot.buyerSig, evmKey())).toBe(true);
      expect(verifySessionSignature(evmKey(), ot.buyerSig, bytes)).toBe(true);
      // The scheme follows the pinned key: neither buyer signature verifies under the other key.
      expect(TabAgreementV1Codec.verifySession(ot.agreement, ot.buyerSig, edBuyerKey())).toBe(false);
      expect(TabAgreementV1Codec.verifySession(ot.agreement, edOt.buyerSig, evmKey())).toBe(false);
      expect(TabAgreementV1Codec.verify(ot.agreement, ot.buyerSig, evmKey().publicKey)).toBe(false);
      // The seller signs with ed25519 as before; the agreement hash stays SHA-256 of the same bytes.
      expect(ot.sellerSig).toEqual(edOt.sellerSig);
      expect(TabAgreementV1Codec.verify(ot.agreement, ot.sellerSig, sellerKey().publicKey)).toBe(true);
      expect(agreementHash(ot.agreement)).toEqual(agreementHash(edOt.agreement));
      expect(toHex(encodeOpenTabParams(ot))).toBe(entry(EVM_OPEN_TAB).bytes);
      expect(decodeOpenTabParams(fromHex(entry(EVM_OPEN_TAB).bytes))).toEqual(ot);
    });
  });
}

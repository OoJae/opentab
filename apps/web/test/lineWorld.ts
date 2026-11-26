/**
 * A line as `opentab verify line` reads it from a node, for the /verify page's line checks: its
 * openLine (terms, session key, a ConsentAttestationV1 signed by an attestor), the LineOpened
 * commitment, the bureau config at the block before, the stored line, and, for a production line,
 * its CCDVRA and CCDVAA anchors from the CLI's pinned anchor account. Keys and accounts are made up;
 * the chain answers come from a FakeNode.
 */
import {
  accountAddressFromBase58,
  attestationHash,
  type BureauConfig,
  type ConsentAttestationV1,
  ed25519PublicKey,
  ed25519Sign,
  encodeBureauEvent,
  encodeConsentAttestationV1,
  encodeInitParams,
  encodeLineOfParams,
  encodeLineOfResult,
  encodeOpenLineParams,
  fromHex,
  type LineTermsV1,
  lineCommitment,
  SESSION_KEY_NAMESPACE,
  sessionKeyHash,
  sha256,
  TESTNET_CIS8,
  TESTNET_CIS8004,
  termsHash,
  testnetGenesis,
  utf8,
} from '@opentab/codec';
import { TESTNET_ANCHOR_ACCOUNT, type TxRecord } from '@useopentab/cli/browser';
import { BUREAU, blockHash, blockTime } from './extended.js';
import { addressFrom, ATTESTOR_PUB, ATTESTOR_SEED, CI_ATTESTOR_PUB, CI_ATTESTOR_SEED, type FakeNode, OWNER, SESSION_PUB } from './fakes.js';

const CCD = 1_000_000n;
const VRA_BLOCK = 10;
const VAA_BLOCK = 11;
const OPEN_BLOCK = 20;

/** The anchors' and the openLine's transaction hashes. */
export const LINE_VRA = '5a'.repeat(32);
export const LINE_VAA = '6b'.repeat(32);
export const LINE_OPEN = '7c'.repeat(32);

/** A CCDVRA / CCDVAA anchor payload as the verifier registers it (CBOR `{type, version: 1, hash}`). */
function cborAnchor(type: 'CCDVRA' | 'CCDVAA', hash: Uint8Array): Uint8Array {
  const text = (s: string): number[] => [0x60 + s.length, ...utf8(s)];
  return Uint8Array.from([0xa3, ...text('type'), ...text(type), ...text('version'), 0x01, ...text('hash'), 0x58, 0x20, ...hash]);
}

function baseTx(hash: string, height: number, sender: string, patch: Partial<TxRecord>): TxRecord {
  return {
    hash,
    blockHash: blockHash(height),
    blockHeight: BigInt(height),
    parentBlock: blockHash(height - 1),
    blockTime: blockTime(height),
    type: 'update',
    sender,
    sponsor: null,
    costMicroCcd: 20n * CCD,
    ok: true,
    rejectReason: null,
    rejectCode: null,
    rejectedCall: null,
    calls: [],
    interruptedEvents: [],
    transfers: [],
    accountTransfer: null,
    registeredData: null,
    ...patch,
  };
}

export interface LineWorldOptions {
  /** The flagged CI attestor signs and the line names no anchors (a CI line). Default false. */
  readonly ci?: boolean;
  /** The key that signs the attestation (default: the attestor the config allow-lists). */
  readonly signer?: Uint8Array;
}

/** Sets up line `lineId` on `node`, opened by OWNER at block 20; returns the bundle's `lines` entry. */
export function setLine(node: FakeNode, lineId: bigint, opts: LineWorldOptions = {}): { lineId: string; openTx: string } {
  const ci = opts.ci === true;
  const sessionKey = { namespace: SESSION_KEY_NAMESPACE, keyType: 'ed25519', publicKey: SESSION_PUB };
  const terms: LineTermsV1 = {
    genesis: testnetGenesis(),
    bureau: BUREAU,
    buyerToken: 41n,
    owner: accountAddressFromBase58(OWNER),
    sessionKeyHash: sessionKeyHash(sessionKey),
    lineLimit: 400n * CCD,
    perSellerMax: 200n * CCD,
    maxCycleMs: 86_400_000n,
    validUntil: blockTime(OPEN_BLOCK) + 30n * 86_400_000n,
    nonce: 5n,
    expiry: blockTime(OPEN_BLOCK) + 600_000n,
  };
  const attestation: ConsentAttestationV1 = {
    genesis: testnetGenesis(),
    bureau: BUREAU,
    owner: accountAddressFromBase58(OWNER),
    termsHash: termsHash(terms),
    vraTx: ci ? new Uint8Array(32) : fromHex(LINE_VRA, 32),
    vaaTx: ci ? new Uint8Array(32) : fromHex(LINE_VAA, 32),
    statementsHash: new Uint8Array(32),
    tier: 0,
    subjectKey: new Uint8Array(32),
    validUntil: blockTime(OPEN_BLOCK) + 3_600_000n,
  };
  const seed = opts.signer ?? (ci ? CI_ATTESTOR_SEED : ATTESTOR_SEED);
  const parameter = encodeOpenLineParams({
    terms,
    sessionKey,
    attestation,
    attestorKey: ed25519PublicKey(seed),
    attestationSig: ed25519Sign(encodeConsentAttestationV1(attestation), seed),
  });
  const opened = encodeBureauEvent({ type: 'LineOpened', lineId, commitment: lineCommitment(termsHash(terms), attestationHash(attestation)) });
  node.setTx(baseTx(LINE_OPEN, OPEN_BLOCK, OWNER, { calls: [{ contract: BUREAU, receiveName: 'tab_bureau.openLine', amount: 0n, parameter, events: [opened] }] }));
  if (!ci) {
    node.setTx(baseTx(LINE_VRA, VRA_BLOCK, TESTNET_ANCHOR_ACCOUNT, { type: 'registerData', registeredData: cborAnchor('CCDVRA', sha256(utf8('request'))) }));
    node.setTx(baseTx(LINE_VAA, VAA_BLOCK, TESTNET_ANCHOR_ACCOUNT, { type: 'registerData', registeredData: cborAnchor('CCDVAA', sha256(utf8('audit'))) }));
  }
  const config: BureauConfig = {
    genesis: testnetGenesis(),
    cis8004: TESTNET_CIS8004,
    cis8004Module: new Uint8Array(32),
    cis8: TESTNET_CIS8,
    cis8Module: new Uint8Array(32),
    admin: accountAddressFromBase58(addressFrom(9)),
    allowedIdps: [0],
    attestors: [ATTESTOR_PUB],
    ciAttestors: [CI_ATTESTOR_PUB],
    tierBase: [500n * CCD, 2000n * CCD, 5000n * CCD],
    maxSteps: 7,
    minStep: 100n * CCD,
    maxLanes: 16,
    settleWindowMs: 600_000n,
    flagTtlMs: 86_400_000n,
    minIdentityAgeMs: [0n, 0n, 0n],
  };
  node.setView('config', new Uint8Array(), encodeInitParams(config), blockHash(OPEN_BLOCK - 1));
  node.setView(
    'lineOf',
    encodeLineOfParams(lineId),
    encodeLineOfResult({
      buyerToken: terms.buyerToken,
      owner: terms.owner,
      buyerWallet: null,
      sessionKey,
      tier: 0,
      standingKey: { kind: 'account', account: terms.owner },
      lineLimit: terms.lineLimit,
      perSellerMax: terms.perSellerMax,
      maxCycleMs: terms.maxCycleMs,
      validUntil: terms.validUntil,
      openTotal: 0n,
      ci,
      status: 'Active',
      steppedBy: [],
      openTabs: [],
      termsHash: termsHash(terms),
      openedAt: blockTime(OPEN_BLOCK),
    }),
    blockHash(OPEN_BLOCK),
  );
  return { lineId: lineId.toString(), openTx: LINE_OPEN };
}

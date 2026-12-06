/**
 * `opentab verify line <id>`: a credit line is re-derived from its openLine transaction.
 *
 * - the transaction is a finalized, successful `tab_bureau.openLine` sent by the terms' owner;
 * - `LineOpened(line_id, commitment)` with `commitment = H(terms_hash ‖ H(attestation))`;
 * - the terms name this network and bureau and pin exactly the session key the line holds, a buyer
 *   session key of either form of spec §1.2: `ccdtab:session-v1` ed25519, or `eip155:<chain id>`
 *   compressed secp256k1 (reported with its EIP-55 address). Its scheme is how the tab, settlement
 *   and report checks verify the buyer's signatures;
 * - the ConsentAttestationV1 is for the same owner and terms, signed by an allow-listed attestor
 *   (a flagged CI attestor is reported as such) in the bureau's config before the block;
 * - its CCDVRA and CCDVAA anchors are finalized RegisterData transactions from the verifier's
 *   anchor account, decode as those anchor types, and came before the line; a line attested by the
 *   flagged CI attestor that names no anchors (both hashes zero) is reported as having no anchored
 *   identity proof instead. The report names both anchors (`verify demo` refuses two lines that share
 *   one) and says that their binding to the line is attested ({@link IDENTITY_BINDING});
 * - the stored line (lineOf) matches the terms and the attestation;
 * - with the bureau's module history in the context, the bureau ran the module it lists for the
 *   line's block.
 */
import {
  accountAddressToBase58,
  attestationHash,
  bytesEqual,
  contractAddressEqual,
  decodeOpenLineParams,
  ed25519Verify,
  encodeConsentAttestationV1,
  externalKeyIdEqual,
  lineCommitment,
  sessionKeyHash,
  sessionKeyScheme,
  termsHash,
  toHex,
} from '@opentab/codec';
import { VerificationAuditRecordV1, VerificationRequestV1 } from '@concordium/web-sdk';
import { type Report, ReportBuilder } from '../report.js';
import type { TxRecord } from './chain.js';
import { attempt, bureauCall, bureauConfig, bureauEvents, ccd, finalizedTx, lineOf, sessionKeyFacts, verifyBureauModule, type VerifyContext } from './common.js';

/** The facts naming a line's CCDVRA and CCDVAA transactions (`verify demo` flags two lines that share one). */
export const ANCHOR_FACTS = ['CCDVRA anchor', 'CCDVAA anchor'] as const;

/**
 * What the kit can and cannot show about the proof: the anchors exist, come from the anchor account
 * and precede the line, but the proof's context (the hex terms hash the verifier asked for) is not on
 * chain, so that the proof is about this line's terms rests on the attestor's signature.
 */
export const IDENTITY_BINDING =
  'attested, not re-derived: the attestor signed that the anchored proof is for these terms; the anchors hold only hashes, so the kit cannot recompute that the proof names this line';

async function checkAnchor(ctx: VerifyContext, rb: ReportBuilder, kind: 'CCDVRA' | 'CCDVAA', hash: string, line: TxRecord): Promise<void> {
  const anchor = await finalizedTx(ctx, hash, rb, kind);
  if (anchor === null) return;
  rb.check(`${kind} is a RegisterData`, anchor.type === 'registerData' && anchor.registeredData !== null, anchor.type);
  rb.check(`${kind} sent by the verifier’s anchor account`, anchor.sender === ctx.anchorAccount, anchor.sender);
  rb.check(`${kind} finalized before the line`, anchor.blockHeight <= line.blockHeight, `block ${anchor.blockHeight}`);
  if (anchor.registeredData === null) return;
  const data = anchor.registeredData;
  const decoded = attempt(rb, `${kind} payload decodes`, () =>
    kind === 'CCDVRA' ? VerificationRequestV1.decodeAnchor(data) : VerificationAuditRecordV1.decodeAnchor(data),
  );
  if (decoded !== null) {
    rb.check(`${kind} payload decodes`, true, `anchor hash ${toHex(decoded.hash)}`);
  }
}

export async function verifyLine(ctx: VerifyContext, lineId: bigint, openTx: string): Promise<Report> {
  const rb = new ReportBuilder(`line ${lineId}`);
  const tx = await finalizedTx(ctx, openTx, rb, 'openLine');
  if (tx === null) return rb.build();
  const call = bureauCall(ctx, tx, 'openLine');
  if (!rb.check('calls tab_bureau.openLine on this bureau', call !== undefined) || call === undefined) return rb.build();
  await verifyBureauModule(ctx, tx, rb);
  const params = attempt(rb, 'openLine parameter decodes', () => decodeOpenLineParams(call.parameter));
  if (params === null) return rb.build();
  const { terms, attestation } = params;
  const tHash = termsHash(terms);

  const events = attempt(rb, 'bureau events decode', () => bureauEvents(ctx, tx));
  const opened = events?.find((e) => e.type === 'LineOpened');
  rb.check('logged LineOpened for this line', opened?.type === 'LineOpened' && opened.lineId === lineId);
  rb.check(
    'commitment = H(terms_hash ‖ H(attestation))',
    opened?.type === 'LineOpened' && bytesEqual(opened.commitment, lineCommitment(tHash, attestationHash(attestation))),
  );

  const owner = accountAddressToBase58(terms.owner);
  rb.check('terms name this network and bureau', bytesEqual(terms.genesis, ctx.genesis) && contractAddressEqual(terms.bureau, ctx.bureau));
  rb.check('sent by the owner the terms name', tx.sender === owner, tx.sender);
  rb.check('terms pin this session key', bytesEqual(sessionKeyHash(params.sessionKey), terms.sessionKeyHash));
  const scheme = sessionKeyScheme(params.sessionKey);
  rb.check(
    'the session key is a buyer session key (ed25519, or EVM secp256k1)',
    scheme !== null,
    scheme === 'ed25519' ? 'ed25519 (ccdtab:session-v1)' : scheme === 'secp256k1' ? `EVM secp256k1 (${params.sessionKey.namespace}), signing with EIP-191 personal_sign` : `${params.sessionKey.namespace} / ${params.sessionKey.keyType}, ${params.sessionKey.publicKey.length} bytes`,
  );
  rb.check(
    'attestation is for this owner, network, bureau and terms',
    bytesEqual(attestation.owner, terms.owner) &&
      bytesEqual(attestation.termsHash, tHash) &&
      bytesEqual(attestation.genesis, ctx.genesis) &&
      contractAddressEqual(attestation.bureau, ctx.bureau),
  );
  rb.check('attestation signature verifies', ed25519Verify(params.attestationSig, encodeConsentAttestationV1(attestation), params.attestorKey));
  const config = await bureauConfig(ctx, tx.parentBlock);
  const production = config.attestors.some((k) => bytesEqual(k, params.attestorKey));
  const ci = config.ciAttestors.some((k) => bytesEqual(k, params.attestorKey));
  rb.check('attestor is allow-listed in the bureau config', production || ci, toHex(params.attestorKey));
  rb.fact('attestor', ci ? 'CI attestor (flagged; the line is left out of the usage metrics)' : production ? 'production attestor' : 'unknown');

  // A CI line (flagged CI attestor) may be opened without a verifier proof: it then names no anchors
  // at all (both hashes zero), and says so. Every other line must name both anchors.
  const zero = new Uint8Array(32);
  if (ci && !production && bytesEqual(attestation.vraTx, zero) && bytesEqual(attestation.vaaTx, zero)) {
    rb.fact('identity proof', 'none anchored: a CI line, attested by the flagged CI attestor without a CCDVRA/CCDVAA proof (left out of the usage metrics)');
  } else {
    await checkAnchor(ctx, rb, 'CCDVRA', toHex(attestation.vraTx), tx);
    await checkAnchor(ctx, rb, 'CCDVAA', toHex(attestation.vaaTx), tx);
    rb.fact(ANCHOR_FACTS[0], toHex(attestation.vraTx));
    rb.fact(ANCHOR_FACTS[1], toHex(attestation.vaaTx));
    rb.fact('identity proof binding', IDENTITY_BINDING);
  }

  const line = await lineOf(ctx, lineId, tx.blockHash);
  if (rb.check('lineOf has the line', line !== null) && line !== null) {
    rb.check(
      'stored line matches the terms',
      line.buyerToken === terms.buyerToken &&
        bytesEqual(line.owner, terms.owner) &&
        bytesEqual(line.termsHash, tHash) &&
        line.lineLimit === terms.lineLimit &&
        line.perSellerMax === terms.perSellerMax &&
        line.maxCycleMs === terms.maxCycleMs &&
        line.validUntil === terms.validUntil,
    );
    rb.check('stored line pins the session key and tier', externalKeyIdEqual(line.sessionKey, params.sessionKey) && line.tier === attestation.tier);
    rb.check('stored CI flag matches the attestor', line.ci === ci);
  }
  rb.fact('owner', owner);
  rb.fact('buyer token', terms.buyerToken);
  rb.fact('tier', `T${attestation.tier}`);
  rb.fact('line limit', ccd(terms.lineLimit));
  rb.fact('per-seller max', ccd(terms.perSellerMax));
  rb.fact('valid until', new Date(Number(terms.validUntil)).toISOString());
  rb.fact('terms hash', toHex(tHash));
  for (const [name, value] of sessionKeyFacts(params.sessionKey)) rb.fact(name, value);
  return rb.build();
}

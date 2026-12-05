/**
 * `opentab verify erc8004 <Base Sepolia tx hash>`: re-derives an OpenTab ERC-8004 post from both
 * chains. Browser-safe: it reads a Base Sepolia JSON-RPC and a Concordium node through ports
 * (@opentab/erc8004-export/core), and uses the indexer only to locate transactions.
 *
 * Checks, in order:
 *  1. Base: chain 84532; the transaction succeeded, went to the Reputation Registry and logged
 *     exactly one NewFeedback; both registries answer getVersion() = "2.0.0" at its block; the
 *     post is stored and not revoked.
 *  2. The file: a data:application/json;base64 URI of bytes in their own JCS form, whose keccak256
 *     is the logged feedbackHash, and whose fields equal the log's.
 *  3. The window: its boundary blocks on Concordium are the ones the file names.
 *  4. The seller: the poster's key is the seller agent's CIS-8004 external reference and is Active
 *     in CIS-8 under the agent's owner at the window's end; its address is the poster.
 *  5. The buyer: its external reference is an EVM key Active under its owner, which owns the ERC-8004
 *     identity on Base, whose registration file links back to the CIS-8004 token.
 *  6. The consent: the metadata at the recorded block hashes to the file's valueSha256 and was valid.
 *  7. The standing: recomputed from tab_bureau events (node-confirmed) at the window's end equals
 *     the file's counts, listed settlements and root.
 *  8. The rule: value ≥ 95.00 %, = floor(10000·ok/settled), at least rules.minCycles cycles, no default.
 */
import { accountAddressToBase58, decodeExternalKeyId, evmAddressEqual, evmAddressOfKeyId, type ExternalKeyId, externalKeyIdEqual, fromHex, keccak256, toHex } from '@opentab/codec';
import {
  AGENT_REGISTRY_ID,
  BUREAU_ID,
  type BureauEventLocator,
  caip10,
  CCD_AGENT_REGISTRY_ID,
  type CcdReads,
  checkWindowBlocks,
  collectStandingEvents,
  computeStanding,
  CONSENT_KEY,
  consentValueSha256,
  decodeNewFeedback,
  evaluateBuyerLink,
  evaluateConsent,
  evaluateSellerLink,
  type EvmReader,
  type FeedbackFile,
  type FeedbackWindow,
  isoSeconds,
  jcsBytes,
  MIN_VALUE,
  newestSettlements,
  type NewFeedbackLog,
  parseJcs,
  parseJsonDataUri,
  REGISTRY_VERSION,
  registrationsOf,
  REPUTATION_REGISTRY,
  settlementsRoot,
  TAG1,
  TAG2,
  VALUE_DECIMALS,
  WINDOW_DAYS,
} from '@opentab/erc8004-export/core';
import { type Report, ReportBuilder } from '../report.js';

export interface Erc8004VerifyDeps {
  readonly evm: EvmReader;
  readonly ccd: CcdReads;
  readonly locator: BureauEventLocator;
  /** Where the locator looks (for the report), e.g. the indexer URL. */
  readonly locatorName: string;
}

const TX_RE = /^0x[0-9a-f]{64}$/;

function str(v: unknown, what: string): string {
  if (typeof v !== 'string') throw new Error(`${what} is not a string`);
  return v;
}
function num(v: unknown, what: string): number {
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0) throw new Error(`${what} is not a whole number`);
  return v;
}
function dec(v: unknown, what: string): bigint {
  if (typeof v !== 'string' || !/^(0|[1-9][0-9]{0,19})$/.test(v)) throw new Error(`${what} is not a decimal string`);
  return BigInt(v);
}

interface Claims {
  readonly file: FeedbackFile;
  readonly buyer: bigint;
  readonly seller: bigint;
  readonly sellerKey: ExternalKeyId;
  readonly window: FeedbackWindow;
  readonly minCycles: number;
}

/** The file's OpenTab claims, type-checked (throws with the first problem). */
function claimsOf(file: FeedbackFile): Claims {
  const c = file.ccdTab as FeedbackFile['ccdTab'] | undefined;
  if (c === undefined || c === null || typeof c !== 'object' || c.v !== 1) throw new Error('ccdTab is missing or not version 1');
  const w = c.window;
  const fromMs = BigInt(Date.parse(str(w?.from, 'window.from')));
  const toMs = BigInt(Date.parse(str(w?.to, 'window.to')));
  if (isoSeconds(fromMs) !== w.from || isoSeconds(toMs) !== w.to) throw new Error('the window times are not ISO 8601 UTC with seconds');
  const toBlock = str(w.toBlock, 'window.toBlock');
  if (!/^[0-9a-f]{64}$/.test(toBlock)) throw new Error('window.toBlock is not a block hash');
  return {
    file,
    buyer: dec(c.buyer?.tokenId, 'buyer.tokenId'),
    seller: dec(c.seller?.tokenId, 'seller.tokenId'),
    sellerKey: decodeExternalKeyId(fromHex(str(c.seller.keyId, 'seller.keyId'))),
    window: { fromMs, toMs, fromHeight: dec(w.fromHeight, 'window.fromHeight'), toHeight: dec(w.toHeight, 'window.toHeight'), toBlock },
    minCycles: num(c.rules?.minCycles, 'rules.minCycles'),
  };
}

export async function verifyErc8004(d: Erc8004VerifyDeps, txHash: string): Promise<Report> {
  const hash = txHash.toLowerCase();
  const rb = new ReportBuilder(`ERC-8004 post eip155:84532:${hash}`);
  if (!rb.check('transaction hash is well formed', TX_RE.test(hash), hash)) return rb.build();

  // 1. Base Sepolia
  const chainId = await d.evm.chainId();
  if (!rb.check('the RPC is Base Sepolia (84532)', chainId === 84532, `chain ${chainId}`)) return rb.build();
  const receipt = await d.evm.receipt(hash);
  if (!rb.check('the transaction is mined and succeeded', receipt !== null && receipt.status === 'success', receipt === null ? 'no receipt' : `${receipt.status}, block ${receipt.blockNumber}`)) return rb.build();
  const r = receipt!;
  rb.check('it was sent to the Reputation Registry', r.to !== null && evmAddressEqual(r.to, REPUTATION_REGISTRY), r.to ?? 'contract creation');
  const logs = r.logs.filter((l) => evmAddressEqual(l.address, REPUTATION_REGISTRY));
  let post: NewFeedbackLog | null = null;
  try {
    const posts = logs.map(decodeNewFeedback);
    if (posts.length === 1) post = posts[0]!;
    rb.check('it logged exactly one NewFeedback', posts.length === 1, `${posts.length} NewFeedback logs`);
  } catch (e) {
    rb.check('it logged exactly one NewFeedback', false, (e as Error).message);
  }
  if (post === null) return rb.build();
  rb.check('the poster sent it', evmAddressEqual(r.from, post.clientAddress), `${r.from}`);
  const [iv, rv] = await Promise.all([d.evm.getVersion(d.evm.identity, r.blockNumber), d.evm.getVersion(d.evm.reputation, r.blockNumber)]);
  rb.check(`both registries are version ${REGISTRY_VERSION} at the post's block`, iv === REGISTRY_VERSION && rv === REGISTRY_VERSION, `IdentityRegistry ${iv}, ReputationRegistry ${rv}`);
  const stored = await d.evm.readFeedback(post.agentId, post.clientAddress, post.feedbackIndex).catch(() => null);
  rb.check(
    'the post is stored and not revoked',
    stored !== null && !stored.isRevoked && stored.value === post.value && stored.valueDecimals === post.valueDecimals && stored.tag1 === post.tag1 && stored.tag2 === post.tag2,
    stored === null ? 'readFeedback failed' : stored.isRevoked ? 'revoked' : `index ${post.feedbackIndex}`,
  );
  rb.fact('ERC-8004 agent', post.agentId);
  rb.fact('poster', post.clientAddress);
  rb.fact('feedback index', post.feedbackIndex);
  rb.fact('value', `${post.value} (${post.valueDecimals} decimals), ${post.tag1}/${post.tag2}`);

  // 2. The file
  let bytes: Uint8Array;
  let file: FeedbackFile;
  try {
    bytes = parseJsonDataUri(post.feedbackUri);
    file = parseJcs(bytes) as FeedbackFile;
    rb.check('feedbackURI is a data: URI of JCS bytes', true, `${bytes.length} bytes`);
  } catch (e) {
    rb.check('feedbackURI is a data: URI of JCS bytes', false, (e as Error).message);
    return rb.build();
  }
  rb.check('keccak256(file) = feedbackHash', toHex(keccak256(bytes)) === toHex(post.feedbackHash), `0x${toHex(post.feedbackHash)}`);
  const fieldsMatch =
    file.agentRegistry === AGENT_REGISTRY_ID &&
    BigInt(file.agentId) === post.agentId &&
    file.clientAddress === caip10(post.clientAddress) &&
    BigInt(file.value) === post.value &&
    file.valueDecimals === post.valueDecimals &&
    file.tag1 === post.tag1 &&
    file.tag2 === post.tag2 &&
    post.tag1 === TAG1 &&
    post.tag2 === TAG2 &&
    post.valueDecimals === VALUE_DECIMALS &&
    post.endpoint === '';
  rb.check('the file’s registry, agent, client, value and tags equal the log’s', fieldsMatch, `${file.agentRegistry} ${file.agentId} ${file.clientAddress}`);
  let claims: Claims;
  try {
    claims = claimsOf(file);
    rb.check('the file’s OpenTab claims are well formed', file.ccdTab.bureau === BUREAU_ID && file.createdAt === file.ccdTab.window.to, `bureau ${file.ccdTab.bureau}`);
  } catch (e) {
    rb.check('the file’s OpenTab claims are well formed', false, (e as Error).message);
    return rb.build();
  }
  const { window } = claims;
  rb.fact('window', `${file.ccdTab.window.from} to ${file.ccdTab.window.to}, blocks ${window.fromHeight}..${window.toHeight}`);

  // 3. The window's blocks
  const windowProblems = await checkWindowBlocks(d.ccd, window).catch((e: unknown) => [(e as Error).message]);
  rb.check('the window’s boundary blocks are right', windowProblems.length === 0, windowProblems.join('; ') || `${window.toBlock}`);
  const at = window.toBlock;

  // 4. The seller's key
  const seller = await d.ccd.agentOf(claims.seller, at);
  const sellerReg = await d.ccd.ownerOfKey(claims.sellerKey, at);
  const sellerLink = evaluateSellerLink({ seller, registration: sellerReg, poster: post.clientAddress });
  rb.check(
    'the poster is the seller agent’s external reference, bound in CIS-8 to its owner (at the window’s end)',
    sellerLink.ok && sellerLink.key !== null && externalKeyIdEqual(sellerLink.key, claims.sellerKey),
    sellerLink.ok ? `agent ${claims.seller}, owner ${seller === null ? '?' : accountAddressToBase58(seller.ownerAccount)}` : sellerLink.reasons.join('; '),
  );
  rb.check('keccak256 of the bound key gives the poster address', evmAddressEqual(evmAddressOfKeyId(claims.sellerKey), post.clientAddress), evmAddressOfKeyId(claims.sellerKey));
  const tip = await d.ccd.finalizedBlock();
  const sellerNow = evaluateSellerLink({ seller: await d.ccd.agentOf(claims.seller, tip.hash), registration: await d.ccd.ownerOfKey(claims.sellerKey, tip.hash), poster: post.clientAddress });
  rb.fact('seller key now', sellerNow.ok ? 'still bound' : sellerNow.reasons.join('; '));

  // 5. The buyer's ERC-8004 identity
  const buyer = await d.ccd.agentOf(claims.buyer, at);
  const buyerRef = buyer?.externalReference ?? null;
  const buyerReg = buyerRef === null ? null : await d.ccd.ownerOfKey(buyerRef.key, at);
  const erc8004Owner = await d.evm.ownerOf(post.agentId, r.blockNumber);
  const buyerLink = evaluateBuyerLink({ buyer, registration: buyerReg, erc8004Owner, erc8004AgentId: post.agentId });
  rb.check('the buyer’s bound EVM key owns the ERC-8004 identity', buyerLink.ok, buyerLink.ok ? `${buyerLink.address}` : buyerLink.reasons.join('; '));
  const uri = await d.evm.tokenURI(post.agentId, r.blockNumber);
  const regs = uri === null ? 'the identity has no agent URI' : registrationsOf(uri);
  rb.check(
    `its registration file links back to CIS-8004 token ${claims.buyer}`,
    typeof regs !== 'string' && regs.some((x) => BigInt(x.agentId) === claims.buyer && x.agentRegistry === CCD_AGENT_REGISTRY_ID),
    typeof regs === 'string' ? regs : `${regs.length} registrations`,
  );

  // 6. Consent at the recorded block
  const consent = file.ccdTab.consent;
  const recordedAtEnd = consent?.key === CONSENT_KEY && consent.block === window.toBlock;
  const value = recordedAtEnd ? await d.ccd.getMetadata(claims.buyer, CONSENT_KEY, consent.block) : null;
  const hashOk = value !== null && consentValueSha256(value) === consent.valueSha256;
  const verdict = evaluateConsent({
    value,
    agent: buyer === null ? null : { owner: accountAddressToBase58(buyer.ownerAccount), status: buyer.status },
    atMs: window.toMs,
    sellerToken: claims.seller,
    erc8004AgentId: post.agentId,
  });
  rb.check('the buyer owner’s consent at the window’s end hashes to the file’s and was valid', recordedAtEnd && hashOk && verdict.ok, !recordedAtEnd ? 'the consent is not recorded at the window’s end block' : !hashOk ? 'the metadata does not hash to valueSha256' : verdict.reasons.join('; ') || 'valid');
  const buyerNow = await d.ccd.agentOf(claims.buyer, tip.hash);
  const consentNow = evaluateConsent({
    value: await d.ccd.getMetadata(claims.buyer, CONSENT_KEY, tip.hash),
    agent: buyerNow === null ? null : { owner: accountAddressToBase58(buyerNow.ownerAccount), status: buyerNow.status },
    atMs: tip.timeMs,
    sellerToken: claims.seller,
    erc8004AgentId: post.agentId,
  });
  rb.fact('consent now', consentNow.ok ? 'still given' : consentNow.reasons.join('; '));

  // 7. Standing, recomputed
  const collected = await collectStandingEvents(d.ccd, d.locator, claims.buyer, { hash: window.toBlock, height: window.toHeight, timeMs: window.toMs - 1n });
  rb.check('every located tab_bureau event is final on the node and the tab views agree', collected.problems.length === 0, collected.problems.join('; ') || `${collected.events.length} events, located by ${d.locatorName}`);
  let flagged = false;
  for (const key of collected.standingKeys) {
    const s = await d.ccd.standingOf(key, window.toBlock);
    if (s.openDefaults > 0 || s.flagUntil > window.toMs) flagged = true;
  }
  const standing = computeStanding({ events: collected.events, buyerLines: collected.buyerLines, sellerToken: claims.seller, window, minCycles: Math.max(1, claims.minCycles), flagged });
  const c = file.ccdTab;
  const countsMatch = c.settledCycles === standing.settledCycles && c.onTimeAckedCycles === standing.onTimeAckedCycles && c.openDefaults === standing.openDefaults && c.defaultsInWindow === standing.defaultsInWindow;
  rb.check(
    'the standing recomputes from tab_bureau events',
    countsMatch && c.settlementsRoot === settlementsRoot(standing.settlements) && toHex(jcsBytes(c.settlements)) === toHex(jcsBytes(newestSettlements(standing.settlements))),
    `file ${c.onTimeAckedCycles}/${c.settledCycles}, chain ${standing.onTimeAckedCycles}/${standing.settledCycles}; ${standing.openDefaults} open defaults, ${standing.defaultsInWindow} in the window`,
  );
  const settleTxs = await Promise.all(c.settlements.map((s) => d.ccd.bureauTx(s.tx)));
  rb.check(
    'each listed settlement is a tab_bureau.settleTab that logged its TabSettled',
    settleTxs.every((t, i) => t !== null && t.ok && t.entrypoints.includes('tab_bureau.settleTab') && t.events.some((e) => e.type === 'TabSettled' && e.tabId.toString() === c.settlements[i]!.tab && e.cycle === c.settlements[i]!.cycle)),
    `${c.settlements.length} listed`,
  );

  // 8. The rule
  const expected = standing.settledCycles === 0 ? -1 : Math.floor((10_000 * standing.onTimeAckedCycles) / standing.settledCycles);
  rb.check(
    'the value follows the rule (≥ 95.00%, the recomputed share, enough cycles, no default)',
    Number(post.value) >= MIN_VALUE &&
      Number(post.value) === expected &&
      standing.settledCycles >= claims.minCycles &&
      claims.minCycles >= 1 &&
      c.rules.minValue === MIN_VALUE &&
      c.rules.windowDays === WINDOW_DAYS &&
      standing.openDefaults === 0 &&
      standing.defaultsInWindow === 0 &&
      !flagged,
    `${post.value} posted, ${expected} recomputed; minimum ${claims.minCycles} cycles`,
  );
  rb.fact('standing', `${standing.onTimeAckedCycles} of ${standing.settledCycles} cycles on time and acknowledged`);
  return rb.build();
}

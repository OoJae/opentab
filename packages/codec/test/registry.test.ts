import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  accountAddressFromBase58,
  agentCaip19,
  CIS8_CANONICAL_TAG,
  cis8CanonicalMessage,
  contractAddress,
  decodeAgentOfResult,
  decodeAgentWalletNonceResult,
  decodeAccountSignatures,
  decodeAgentWalletResult,
  decodeOwnerOfKeyResult,
  decodeRegisterExternalKeyParams,
  decodeSetAgentWalletMessage,
  decodeSetAgentWalletParams,
  ed25519KeyId,
  ed25519PublicKey,
  ed25519Sign,
  ed25519Verify,
  encodeAccountSignatures,
  encodeAgentOfParams,
  encodeAgentOfResult,
  encodeExternalKeyId,
  encodeOwnerOfKeyParams,
  encodeOwnerOfKeyResult,
  encodeRegisterExternalKeyParams,
  encodeSetAgentWalletParams,
  fromHex,
  isKeyBoundTo,
  PROOF_SCHEME_SOLANA_ED25519,
  SESSION_KEY_NAMESPACE,
  SET_AGENT_WALLET_MESSAGE_LENGTH,
  setAgentWalletMessage,
  signCis8Canonical,
  singleKeyAccountSignatures,
  TESTNET_CAIP2,
  TESTNET_CIS8,
  TESTNET_CIS8004,
  testnetGenesis,
  toHex,
  verifyCis8Canonical,
} from '../src/index.js';
import {
  asciiBytes,
  BUYER_OWNER,
  BUYER_SESSION_KEY,
  BUYER_SESSION_PUB,
  BUYER_SESSION_SEED,
  bstrBytes,
  contractBytes,
  layoutMismatch,
  le,
  strBytes,
  testBytes32,
  testSeed,
  tokenBytes,
} from './helpers.js';

interface TestnetFixtures {
  setAgentWallet: {
    transaction: string;
    sender: string;
    parameter: string;
    walletSetNonce: string;
    newWalletVerifyKey: string;
  };
  agentOf: Record<'0' | '5', string>;
  getAgentWalletNonce: Record<'0', string>;
  registerExternalKey: { transaction: string; sender: string; parameter: string };
  ownerOfKey: { key: { namespace: string; keyType: string; publicKey: string }; result: string; unboundResult: string };
}

const live = JSON.parse(
  readFileSync(new URL('./fixtures/testnet-registry.json', import.meta.url), 'utf8'),
) as TestnetFixtures;

describe('CIS-8004 setAgentWallet signed message', () => {
  const walletSeed = testSeed('agent wallet account key');
  const input = {
    tokenId: 42n,
    owner: BUYER_OWNER,
    newWallet: ed25519PublicKey(walletSeed).slice(),
    walletSetNonce: 3n,
    deadline: 1_795_000_000_000n,
  };

  it('is exactly 162 bytes in the CIS-8004 order, token id as a raw u64', () => {
    const bytes = setAgentWalletMessage(input);
    expect(bytes.length).toBe(162);
    expect(SET_AGENT_WALLET_MESSAGE_LENGTH).toBe(162);
    expect(
      layoutMismatch(bytes, [
        ['tag', asciiBytes('CIS-8004/v1/setAgentWallet')],
        ['token_id', le(42n, 8)],
        ['owner', input.owner],
        ['new_wallet', input.newWallet],
        ['wallet_set_nonce', le(3n, 8)],
        ['deadline', le(input.deadline, 8)],
        ['contract_address', contractBytes(TESTNET_CIS8004)],
        ['genesis_hash', testnetGenesis()],
      ]),
    ).toBeNull();
    expect(asciiBytes('CIS-8004/v1/setAgentWallet').length).toBe(26);
  });

  it('round-trips and takes explicit contract and genesis', () => {
    const other = { ...input, contract: contractAddress(9n, 1n), genesis: testBytes32('genesis') };
    const decoded = decodeSetAgentWalletMessage(setAgentWalletMessage(other));
    expect(decoded).toEqual(other);
    expect(decodeSetAgentWalletMessage(setAgentWalletMessage(input)).contract).toEqual(TESTNET_CIS8004);
  });

  it('is signed with raw ed25519 by the new wallet key and wrapped as AccountSignatures', () => {
    const sig = ed25519Sign(setAgentWalletMessage(input), walletSeed);
    expect(ed25519Verify(sig, setAgentWalletMessage(input), ed25519PublicKey(walletSeed))).toBe(true);
    const wrapped = singleKeyAccountSignatures(sig);
    expect(wrapped.length).toBe(69);
    expect(toHex(wrapped.subarray(0, 5))).toBe('0100010000');
    expect(wrapped.subarray(5)).toEqual(sig);
    const params = encodeSetAgentWalletParams({
      tokenId: 42n,
      newWallet: input.newWallet,
      deadline: input.deadline,
      signature: wrapped,
    });
    expect(
      layoutMismatch(params, [
        ['token_id', tokenBytes(42n)],
        ['new_wallet', input.newWallet],
        ['deadline', le(input.deadline, 8)],
        ['signature', bstrBytes(wrapped)],
      ]),
    ).toBeNull();
  });

  it('matches a real testnet setAgentWallet (the wallet key signed exactly these 162 bytes)', () => {
    const tx = live.setAgentWallet;
    const param = decodeSetAgentWalletParams(fromHex(tx.parameter));
    expect(param.tokenId).toBe(1060n);
    // The parameter re-encodes to the exact on-chain bytes (signature as a u32-length byte list).
    expect(toHex(encodeSetAgentWalletParams(param))).toBe(tx.parameter);
    const sigs = decodeAccountSignatures(param.signature);
    expect(sigs.map((s) => [s.credential, s.key])).toEqual([[0, 0]]);
    expect(singleKeyAccountSignatures(sigs[0]!.signature)).toEqual(param.signature);

    const message = setAgentWalletMessage({
      tokenId: param.tokenId,
      owner: accountAddressFromBase58(tx.sender),
      newWallet: param.newWallet,
      walletSetNonce: BigInt(tx.walletSetNonce),
      deadline: param.deadline,
    });
    expect(message.length).toBe(162);
    const walletKey = fromHex(tx.newWalletVerifyKey);
    expect(ed25519Verify(sigs[0]!.signature, message, walletKey)).toBe(true);
    // A different nonce (the replay guard) or owner gives different bytes.
    const replay = setAgentWalletMessage({
      tokenId: param.tokenId,
      owner: accountAddressFromBase58(tx.sender),
      newWallet: param.newWallet,
      walletSetNonce: BigInt(tx.walletSetNonce) + 1n,
      deadline: param.deadline,
    });
    expect(ed25519Verify(sigs[0]!.signature, replay, walletKey)).toBe(false);
  });

  it('AccountSignatures are ordered by credential then key index', () => {
    const s = (n: number) => new Uint8Array(64).fill(n);
    const bytes = encodeAccountSignatures([
      { credential: 1, key: 0, signature: s(3) },
      { credential: 0, key: 2, signature: s(2) },
      { credential: 0, key: 1, signature: s(1) },
    ]);
    expect(toHex(bytes.subarray(0, 4))).toBe('02000201');
    expect(bytes.length).toBe(1 + (2 + 2 * 66) + (2 + 66));
    expect(() => encodeAccountSignatures([{ credential: 0, key: 0, signature: s(1) }, { credential: 0, key: 0, signature: s(1) }])).toThrow(/duplicate/);
  });
});

describe('CIS-8 canonical signed message', () => {
  it('has the cis-8.rst layout (205 bytes for an OpenTab session key)', () => {
    const bytes = cis8CanonicalMessage({
      account: BUYER_OWNER,
      externalKey: BUYER_SESSION_KEY,
      proofScheme: PROOF_SCHEME_SOLANA_ED25519,
    });
    expect(bytes.length).toBe(205);
    expect(
      layoutMismatch(bytes, [
        ['tag', asciiBytes(CIS8_CANONICAL_TAG)],
        ['concordium_account', BUYER_OWNER],
        ['contract_address', contractBytes(TESTNET_CIS8)],
        ['concordium_genesis_hash', testnetGenesis()],
        ['external_namespace', strBytes(SESSION_KEY_NAMESPACE)],
        ['external_key', encodeExternalKeyId(BUYER_SESSION_KEY)],
        ['proof_scheme', strBytes('solana-ed25519')],
      ]),
    ).toBeNull();
    expect(asciiBytes(CIS8_CANONICAL_TAG).length).toBe(18);
  });

  it('signs with the session key (solana-ed25519 = raw ed25519 over the bytes)', () => {
    const input = { account: BUYER_OWNER, externalKey: BUYER_SESSION_KEY, proofScheme: PROOF_SCHEME_SOLANA_ED25519 };
    const sig = signCis8Canonical(input, BUYER_SESSION_SEED);
    expect(verifyCis8Canonical(input, sig)).toBe(true);
    expect(verifyCis8Canonical({ ...input, account: testBytes32('someone else') }, sig)).toBe(false);
    expect(ed25519Verify(sig, cis8CanonicalMessage(input), BUYER_SESSION_PUB)).toBe(true);
  });

  it('matches a real testnet registerExternalKey proof (verified by the live CIS-8 contract)', () => {
    const tx = live.registerExternalKey;
    const param = decodeRegisterExternalKeyParams(fromHex(tx.parameter));
    expect(param.externalKey.keyType).toBe('ed25519');
    expect(param.proof.scheme).toBe('solana-ed25519');
    // The parameter re-encodes to the exact on-chain bytes.
    expect(toHex(encodeRegisterExternalKeyParams(param))).toBe(tx.parameter);

    const input = {
      account: accountAddressFromBase58(tx.sender),
      externalKey: param.externalKey,
      proofScheme: param.proof.scheme,
    };
    expect(ed25519Verify(param.proof.signature, cis8CanonicalMessage(input), param.externalKey.publicKey)).toBe(true);
    expect(verifyCis8Canonical(input, param.proof.signature)).toBe(true);

    // Any change to the domain breaks it: wrong account, contract, genesis or namespace.
    const wrong = [
      { ...input, account: testBytes32('x') },
      { ...input, contract: TESTNET_CIS8004 },
      { ...input, genesis: testBytes32('mainnet?') },
      { ...input, externalNamespace: 'other' },
    ];
    for (const w of wrong) expect(verifyCis8Canonical(w, param.proof.signature)).toBe(false);
  });
});

describe('live CIS-8004 return values', () => {
  it('decodes agentOf as Option<AgentView> with on_chain_metadata (token 0)', () => {
    const bytes = fromHex(live.agentOf['0']);
    const view = decodeAgentOfResult(bytes);
    expect(view).not.toBeNull();
    expect(view!.tokenId).toBe(0n);
    expect(view!.status).toBe('Active');
    expect(view!.agentUri).toMatch(/^https:\/\//);
    expect(view!.metadataHash?.length).toBe(32);
    expect(view!.externalReference).toBeNull();
    expect(view!.agentWallet).toEqual(view!.ownerAccount);
    expect(view!.revokedAt).toBeNull();
    expect(view!.revocationReason).toBeNull();
    expect(view!.onChainMetadata).toEqual([]);
    expect(toHex(encodeAgentOfResult(view))).toBe(live.agentOf['0']);
  });

  it('decodes a Cis8 external reference (token 5)', () => {
    const view = decodeAgentOfResult(fromHex(live.agentOf['5']))!;
    expect(view.tokenId).toBe(5n);
    expect(view.externalReference).not.toBeNull();
    const ref = view.externalReference!;
    expect(ref.kind).toBe('Cis8');
    // The reference points at the CIS-8 registry, as CIS-8004 cross-contract verification requires.
    expect(ref.contract).toEqual(TESTNET_CIS8);
    expect(ref.key.namespace).toBe('eip155:1');
    expect(ref.key.keyType).toBe('secp256k1-uncompressed');
    expect(ref.key.publicKey.length).toBe(65);
    expect(toHex(encodeAgentOfResult(view))).toBe(live.agentOf['5']);
  });

  it('is strict: trailing bytes, a missing Option tag and the .rst layout are rejected', () => {
    const bytes = fromHex(live.agentOf['0']);
    expect(() => decodeAgentOfResult(Uint8Array.from([...bytes, 0]))).toThrow(/trailing/);
    // cis-8004.rst's bare AgentView (no Option tag, no on_chain_metadata):
    expect(() => decodeAgentOfResult(bytes.subarray(1, bytes.length - 4))).toThrow();
    expect(decodeAgentOfResult(Uint8Array.of(0))).toBeNull();
  });

  it('rejects a view of another token when the asked-for token is given (as tab_bureau does)', () => {
    const bytes = fromHex(live.agentOf['5']);
    expect(decodeAgentOfResult(bytes, 5n)?.tokenId).toBe(5n);
    expect(() => decodeAgentOfResult(bytes, 6n)).toThrow(/token 5, not 6/);
    expect(decodeAgentOfResult(Uint8Array.of(0), 6n)).toBeNull();
  });

  it('getAgentWalletNonce is Option<u64>; getAgentWallet is Option<AccountAddress>', () => {
    expect(decodeAgentWalletNonceResult(fromHex(live.getAgentWalletNonce['0']))).toBe(0n);
    expect(decodeAgentWalletNonceResult(Uint8Array.of(0))).toBeNull();
    expect(decodeAgentWalletResult(Uint8Array.of(1, ...BUYER_OWNER))).toEqual(BUYER_OWNER);
    expect(decodeAgentWalletResult(Uint8Array.of(0))).toBeNull();
  });

  it('agentOf takes the 9-byte AgentTokenId', () => {
    expect(toHex(encodeAgentOfParams(5n))).toBe('080500000000000000');
  });
});

describe('live CIS-8 ownerOfKey and the displacement check', () => {
  const key = {
    namespace: live.ownerOfKey.key.namespace,
    keyType: live.ownerOfKey.key.keyType,
    publicKey: fromHex(live.ownerOfKey.key.publicKey),
  };
  const owner = accountAddressFromBase58(live.registerExternalKey.sender);

  it('decodes Option<Registration>', () => {
    const reg = decodeOwnerOfKeyResult(fromHex(live.ownerOfKey.result))!;
    expect(reg.owner).toEqual(owner);
    expect(reg.externalKey).toEqual(key);
    expect(reg.proofScheme).toBe('solana-ed25519');
    expect(reg.status).toBe('Active');
    expect(reg.metadata.map((m) => m.key).sort()).toEqual(['agent_id', 'origin']);
    expect(reg.lastUpdated).toBeGreaterThan(0n);
    expect(toHex(encodeOwnerOfKeyResult(reg))).toBe(live.ownerOfKey.result);
    expect(decodeOwnerOfKeyResult(fromHex(live.ownerOfKey.unboundResult))).toBeNull();
    expect(encodeOwnerOfKeyParams(key)).toEqual(encodeExternalKeyId(key));
  });

  it('a key is bound only if Active, owned by the owner and byte-identical to the pinned key', () => {
    const reg = decodeOwnerOfKeyResult(fromHex(live.ownerOfKey.result));
    expect(isKeyBoundTo(reg, owner, key)).toBe(true);
    expect(isKeyBoundTo(reg, BUYER_OWNER, key)).toBe(false);
    expect(isKeyBoundTo(reg, owner, { ...key, namespace: SESSION_KEY_NAMESPACE })).toBe(false);
    expect(isKeyBoundTo(reg, owner, ed25519KeyId(key.publicKey, 'concordium'))).toBe(true);
    expect(isKeyBoundTo(reg && { ...reg, status: 'Revoked' }, owner, key)).toBe(false);
    expect(isKeyBoundTo(null, owner, key)).toBe(false);
  });
});

describe('CAIP-19 agent ids', () => {
  it('is ccd:<genesis prefix>/cis-2:<token address>', () => {
    const id = agentCaip19(TESTNET_CAIP2, TESTNET_CIS8004, 10n);
    expect(id.startsWith('ccd:4221332d34e1694168c2a0c0b3fd0f27/cis-2:')).toBe(true);
    // Cross-checked with @concordium/web-sdk tokenAddressToBase58({<12802,0>}, '0a00000000000000').
    expect(id).toBe('ccd:4221332d34e1694168c2a0c0b3fd0f27/cis-2:JyP9U5M1MYBf9hvGf1MDP');
  });
});

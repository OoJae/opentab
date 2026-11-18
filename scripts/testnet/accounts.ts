/**
 * Testnet bootstrap for OpenTab's own identities and accounts, without a browser wallet.
 *
 *   tsx scripts/testnet/accounts.ts seed                         create the project wallet (once)
 *   tsx scripts/testnet/accounts.ts identity <idx> <profile>     issue identity <idx> at "Concordium testnet IP" with a test profile
 *                                                                 (seller | buyer | lapse | ops); without a profile, prints the form URL
 *   tsx scripts/testnet/accounts.ts identity-done <idx> <url>    finish a manual issuance from the URL the provider redirected to
 *   tsx scripts/testnet/accounts.ts account <idx> <cred> <name>  deploy account <name>, write its key file, request faucet CCD
 *   tsx scripts/testnet/accounts.ts status                       list accounts with balances
 *
 * Secrets (the recovery phrase and account signing keys) are written only under OPENTAB_KEYS_DIR
 * (default ~/opentab-keys) with mode 0600 and are never printed. Account key files use the
 * Browser Wallet export format, so @concordium/web-sdk's parseWallet/buildAccountSigner read them.
 * The recovery phrase can be restored into Concordium Wallet to see the same identities and accounts.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  AccountAddress,
  ConcordiumHdWallet,
  createCredentialPayload,
  createIdentityRequest,
  getAccountAddress,
  serializeCredentialDeploymentPayload,
  signCredentialTransaction,
  TransactionExpiry,
  TransactionHash,
  type ArInfo,
  type CryptographicParameters,
  type IdentityObjectV1,
  type IpInfo,
} from '@concordium/web-sdk';
import { ConcordiumGRPCNodeClient, credentials } from '@concordium/web-sdk/nodejs';
import { generateMnemonic, mnemonicToSeedSync, validateMnemonic } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english';

const NET = 'Testnet' as const;
const WALLET_PROXY = 'https://wallet-proxy.testnet.concordium.com';
const GRPC_HOST = 'grpc.testnet.concordium.com';
const IP_INDEX = 0; // "Concordium testnet IP"
/** Never loaded: the provider redirects here and we read the code_uri from the URL fragment. */
const REDIRECT_URI = 'http://localhost:4799/confirm-identity';

const KEYS = process.env.OPENTAB_KEYS_DIR ?? join(homedir(), 'opentab-keys');
const WALLET_FILE = join(KEYS, 'project-wallet.json');
const BOOK_FILE = join(KEYS, 'accounts.json');

interface Book {
  identities: Record<string, { status: 'pending' | 'done'; formUrl?: string }>;
  accounts: Record<string, { address: string; identityIndex: number; credNumber: number; deployTx: string; faucetTx?: string }>;
}

function ensureKeysDir(): void {
  mkdirSync(join(KEYS, 'identities'), { recursive: true, mode: 0o700 });
  chmodSync(KEYS, 0o700);
  chmodSync(join(KEYS, 'identities'), 0o700);
}

function writeSecret(path: string, data: unknown): void {
  writeFileSync(path, JSON.stringify(data, null, 2) + '\n', { mode: 0o600, flag: 'w' });
  chmodSync(path, 0o600);
}

function readJson<T>(path: string): T {
  return JSON.parse(readFileSync(path, 'utf8')) as T;
}

function loadBook(): Book {
  return existsSync(BOOK_FILE) ? readJson<Book>(BOOK_FILE) : { identities: {}, accounts: {} };
}

function seedHex(): string {
  const { mnemonic } = readJson<{ mnemonic: string }>(WALLET_FILE);
  if (!validateMnemonic(mnemonic, wordlist)) throw new Error(`invalid recovery phrase in ${WALLET_FILE}`);
  return Buffer.from(mnemonicToSeedSync(mnemonic)).toString('hex');
}

async function provider(): Promise<{ ipInfo: IpInfo; arsInfos: Record<string, ArInfo>; issuanceStart: string }> {
  const res = await fetch(`${WALLET_PROXY}/v1/ip_info`);
  if (!res.ok) throw new Error(`ip_info: HTTP ${res.status}`);
  const list = (await res.json()) as { ipInfo: IpInfo; arsInfos: Record<string, ArInfo>; metadata: { issuanceStart: string } }[];
  const p = list.find((x) => x.ipInfo.ipIdentity === IP_INDEX);
  if (!p) throw new Error(`identity provider ${IP_INDEX} not offered by the wallet proxy`);
  return { ipInfo: p.ipInfo, arsInfos: p.arsInfos, issuanceStart: p.metadata.issuanceStart };
}

function grpc(): ConcordiumGRPCNodeClient {
  return new ConcordiumGRPCNodeClient(GRPC_HOST, 20000, credentials.createSsl(), { timeout: 30_000 });
}

async function globalContext(): Promise<CryptographicParameters> {
  return grpc().getCryptographicParameters();
}

function intArg(v: string | undefined, name: string): number {
  if (v === undefined || !/^\d+$/.test(v)) throw new Error(`${name} must be a non-negative integer`);
  return Number(v);
}

async function cmdSeed(): Promise<void> {
  ensureKeysDir();
  if (existsSync(WALLET_FILE)) {
    console.log(`project wallet already exists: ${WALLET_FILE}`);
    return;
  }
  writeSecret(WALLET_FILE, { mnemonic: generateMnemonic(wordlist, 256), network: NET, createdAt: new Date().toISOString() });
  console.log(`created project wallet (24-word recovery phrase, not printed): ${WALLET_FILE}`);
}

async function cmdIdentity(idx: number, profileName?: string): Promise<void> {
  const { ipInfo, arsInfos, issuanceStart } = await provider();
  const idObjectRequest = createIdentityRequest({
    ipInfo,
    arsInfos,
    globalContext: await globalContext(),
    arThreshold: Math.min(Object.keys(arsInfos).length - 1, 255),
    seed: seedHex(),
    net: NET,
    identityIndex: idx,
  });
  const params = new URLSearchParams({
    scope: 'identity',
    response_type: 'code',
    redirect_uri: REDIRECT_URI,
    state: JSON.stringify({ idObjectRequest }),
  });
  const res = await fetch(`${issuanceStart}?${params.toString()}`);
  if (!res.redirected) throw new Error(`provider did not redirect (HTTP ${res.status})`);
  const book = loadBook();
  book.identities[String(idx)] = { status: 'pending', formUrl: res.url };
  writeSecret(BOOK_FILE, book);
  if (!profileName) {
    console.log(res.url);
    return;
  }
  // The testnet provider's page is a plain HTML form: post the profile's test attributes to it.
  const profile = PROFILES[profileName];
  if (!profile) throw new Error(`unknown profile ${profileName}; one of ${Object.keys(PROFILES).join(', ')}`);
  const html = await res.text();
  const hidden = (name: string): string => {
    const m = new RegExp(`name="${name}" value="([0-9a-zA-Z]+)"`).exec(html);
    if (!m?.[1]) throw new Error(`form field ${name} not found`);
    return m[1];
  };
  const form = new URLSearchParams({
    id_cred_pub: hidden('id_cred_pub'),
    endpoint_version: hidden('endpoint_version'),
    id_cred_pub_signature: hidden('id_cred_pub_signature'),
    fail_delay: '10',
    ...profile,
  });
  let next = await fetch(new URL('/api/submit', res.url), {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: form.toString(),
    redirect: 'manual',
  });
  for (let hop = 0; hop < 5; hop++) {
    const location = next.headers.get('location');
    if (!location) throw new Error(`provider answered HTTP ${next.status} without a redirect: ${(await next.text()).slice(0, 300)}`);
    if (location.startsWith(REDIRECT_URI)) {
      await cmdIdentityDone(idx, location);
      return;
    }
    next = await fetch(new URL(location, next.url || res.url), { redirect: 'manual' });
  }
  throw new Error('too many redirects from the provider');
}

/** Test attributes typed into the testnet provider (IdP 0 issues test identities without documents). */
const PROFILES: Record<string, Record<string, string>> = {
  seller: person('Sam', 'Seller-Test', '19900115', 'DK', 'DK-TEST-0001', 'SELLER'),
  buyer: person('Bea', 'Buyer-Test', '19880620', 'DE', 'DE-TEST-0002', 'BUYER'),
  lapse: person('Lee', 'Lapse-Test', '19920303', 'NL', 'NL-TEST-0003', 'LAPSE'),
  ops: person('Opal', 'Ops-Test', '19850909', 'IE', 'IE-TEST-0004', 'OPS'),
};

function person(first: string, last: string, dob: string, country: string, docNo: string, tag: string): Record<string, string> {
  return {
    expiry: '2030-12',
    firstName: first,
    lastName: last,
    sex: '0',
    dob,
    countryOfResidence: country,
    nationality: country,
    idDocType: '1',
    idDocNo: docNo,
    idDocIssuer: country,
    idDocIssuedAt: '20240101',
    idDocExpiresAt: '20340101',
    nationalIdNo: `N-${tag}-0001`,
    taxIdNo: `T-${tag}-0001`,
  };
}

async function cmdIdentityDone(idx: number, redirected: string): Promise<void> {
  const codeUri = redirected.split('#code_uri=')[1];
  if (!codeUri) throw new Error('URL has no #code_uri= fragment');
  const url = decodeURIComponent(codeUri);
  for (let attempt = 0; attempt < 60; attempt++) {
    const body = (await (await fetch(url)).json()) as {
      status: 'pending' | 'done' | 'error';
      token?: { identityObject: { value: IdentityObjectV1 } };
      detail?: string;
    };
    if (body.status === 'done' && body.token) {
      writeSecret(join(KEYS, 'identities', `${idx}.json`), body.token.identityObject.value);
      const book = loadBook();
      book.identities[String(idx)] = { status: 'done' };
      writeSecret(BOOK_FILE, book);
      console.log(`identity ${idx} issued`);
      return;
    }
    if (body.status === 'error') throw new Error(`identity ${idx} rejected: ${body.detail ?? 'no detail'}`);
    await new Promise((r) => setTimeout(r, 5000));
  }
  throw new Error(`identity ${idx} still pending after 5 minutes`);
}

/** The faucet relays through the wallet proxy, so its transaction can reach our node a little later. */
async function waitFinalized(client: ConcordiumGRPCNodeClient, hash: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await client.waitForTransactionFinalization(TransactionHash.fromHexString(hash));
      return;
    } catch (e) {
      if (attempt >= 12 || !String(e instanceof Error ? e.message : e).includes('not found')) throw e;
      await new Promise((r) => setTimeout(r, 5000));
    }
  }
}

async function requestFaucet(address: string): Promise<string> {
  const res = await fetch(`${WALLET_PROXY}/v0/testnetGTUDrop/${address}`, { method: 'PUT' });
  if (!res.ok) throw new Error(`faucet: HTTP ${res.status} ${await res.text()}`);
  const { submissionId } = (await res.json()) as { submissionId: string };
  return submissionId;
}

async function cmdAccount(idx: number, cred: number, name: string): Promise<void> {
  if (!/^[A-Za-z][A-Za-z0-9_]{0,31}$/.test(name)) throw new Error('name must be alphanumeric/underscore');
  const book = loadBook();
  if (book.accounts[name]) throw new Error(`${name} already exists: ${book.accounts[name].address}`);
  const clash = Object.entries(book.accounts).find(([, a]) => a.identityIndex === idx && a.credNumber === cred);
  if (clash) throw new Error(`identity ${idx} credential ${cred} is already ${clash[0]}`);

  const { ipInfo, arsInfos } = await provider();
  const idObject = readJson<IdentityObjectV1>(join(KEYS, 'identities', `${idx}.json`));
  const seed = seedHex();
  const wallet = ConcordiumHdWallet.fromHex(seed, NET);
  const client = grpc();
  const payload = createCredentialPayload(
    { ipInfo, arsInfos, globalContext: await client.getCryptographicParameters(), idObject, revealedAttributes: [], seedAsHex: seed, net: NET, identityIndex: idx, credNumber: cred },
    TransactionExpiry.futureMinutes(10),
  );
  const signKey = wallet.getAccountSigningKey(IP_INDEX, idx, cred).toString('hex');
  const verifyKey = wallet.getAccountPublicKey(IP_INDEX, idx, cred).toString('hex');
  const signature = await signCredentialTransaction(payload, signKey);
  const deployHash = await client.sendCredentialDeploymentTransaction(serializeCredentialDeploymentPayload([signature], payload), payload.expiry);
  const address = AccountAddress.toBase58(getAccountAddress(payload.unsignedCdi.credId));
  console.log(`${name}: ${address} deploying ${TransactionHash.toHexString(deployHash)}`);
  await client.waitForTransactionFinalization(deployHash);

  writeSecret(join(KEYS, `${name}.export`), {
    type: 'concordium-browser-wallet-account',
    v: 0,
    environment: 'testnet',
    value: {
      accountKeys: { keys: { 0: { keys: { 0: { signKey, verifyKey } }, threshold: 1 } }, threshold: 1 },
      credentials: { 0: payload.unsignedCdi.credId },
      address,
    },
  });
  book.accounts[name] = { address, identityIndex: idx, credNumber: cred, deployTx: TransactionHash.toHexString(deployHash) };
  writeSecret(BOOK_FILE, book);

  const faucetTx = await requestFaucet(address);
  await waitFinalized(client, faucetTx);
  book.accounts[name].faucetTx = faucetTx;
  writeSecret(BOOK_FILE, book);
  console.log(`${name}: faucet ${faucetTx} finalized`);
}

async function cmdStatus(): Promise<void> {
  const client = grpc();
  for (const [name, a] of Object.entries(loadBook().accounts)) {
    const info = await client.getAccountInfo(AccountAddress.fromBase58(a.address));
    const ccd = Number(info.accountAmount.microCcdAmount) / 1e6;
    console.log(`${name.padEnd(10)} ${a.address}  id ${a.identityIndex} cred ${a.credNumber}  ${ccd.toFixed(2)} CCD`);
  }
}

const [cmd, a1, a2, a3] = process.argv.slice(2);
const run: Record<string, () => Promise<void>> = {
  seed: cmdSeed,
  identity: () => cmdIdentity(intArg(a1, 'idx'), a2),
  'identity-done': () => cmdIdentityDone(intArg(a1, 'idx'), a2 ?? ''),
  account: () => cmdAccount(intArg(a1, 'idx'), intArg(a2, 'cred'), a3 ?? ''),
  status: cmdStatus,
};
const fn = cmd ? run[cmd] : undefined;
if (!fn) {
  console.error('usage: accounts.ts seed | identity <idx> | identity-done <idx> <url> | account <idx> <cred> <name> | status');
  process.exit(2);
}
fn().catch((e: unknown) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});

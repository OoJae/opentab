/**
 * Every command the /build page, the agentWallet guide, the line statement page and /verify show, in one
 * place so the tests can check each of them: an `opentab` command must parse with the CLI's own options (and, unless it is marked
 * `unreleased`, use only what @useopentab/cli 0.1.4, the latest on npm, has); a command run from a checkout must
 * name files and scripts the repository has.
 */

/** OpenTab's web app: the consent page, the onboarding companion and these guides. */
export const WEB_APP = 'https://app.useopentab.com';
/** The facilitator that sponsors openTab, settleTab and exact payments on testnet. */
export const FACILITATOR = 'https://pay.useopentab.com';
/** Meter, OpenTab's data seller: decoded registry data at 0.005 CCD a call. */
export const METER = 'https://meter.useopentab.com';
/** OpenTab's indexer: the standing API the pages read. */
export const INDEXER = 'https://index.useopentab.com';

export interface Command {
  /** Shell text, shown as is. Lines may continue with a trailing backslash. */
  readonly text: string;
  /** Needs a CLI version that is not on npm yet (npm has 0.1.4). */
  readonly unreleased?: boolean;
  /** Runs from a checkout of the repository (not published as a package). */
  readonly checkout?: boolean;
}

const OWNER_FLAGS = '--owner <owner account> --wallet <agent wallet account>';

/**
 * `verify tab` with the indexer only finding the tab's transactions (0.1.4 needs --tx or
 * OPENTAB_INDEXER_URL); every one it finds is checked on chain.
 */
export function verifyTabCommand(indexerUrl: string, tabId: string): string {
  return `OPENTAB_INDEXER_URL=${indexerUrl} npx @useopentab/cli verify tab ${tabId}`;
}

/** `verify tab` on exactly the transactions given, with no indexer: the openTab and each settlement. */
export function verifyTabTxsCommand(tabId: string, openTx: string, settlements: readonly string[]): string {
  return [`npx @useopentab/cli verify tab ${tabId} --tx ${openTx}`, ...settlements.map((h) => `  --settlement ${h}`)].join(' \\\n');
}

export const COMMANDS = {
  /** Buyer onboarding with key files. OPENTAB_PUBLIC_BASE_URL links the consent page on OpenTab's app (0.1.0 to 0.1.3 read PUBLIC_BASE_URL). */
  initBuyerKeyFiles: {
    text: `OPENTAB_PUBLIC_BASE_URL=${WEB_APP} npx @useopentab/cli init --role buyer --name "Acme Buyer" \\
  ${OWNER_FLAGS} \\
  --base-url https://cards.acme.example/buyer \\
  --owner-key ~/keys/owner.export --wallet-key ~/keys/agent-wallet.export`,
  },
  /** Buyer onboarding where Browser Wallet signs every owner call (companion links). */
  initBuyerBrowserWallet: {
    text: `npx @useopentab/cli init --role buyer --name "Acme Buyer" \\
  ${OWNER_FLAGS} \\
  --base-url https://cards.acme.example/buyer \\
  --wallet-key ~/keys/agent-wallet.export`,
  },
  /** Resuming after the companion page sent a step's transaction. */
  initResume: {
    text: `npx @useopentab/cli init --role buyer --name "Acme Buyer" \\
  ${OWNER_FLAGS} \\
  --base-url https://cards.acme.example/buyer \\
  --wallet-key ~/keys/agent-wallet.export --step register --tx <transaction hash>`,
  },
  /**
   * setAgentWallet with a signature made elsewhere (raw ed25519 over the 162 bytes init printed). The
   * owner's key file sends the call, as 0.1.0 has no companion link for it.
   */
  initWalletSignature: {
    text: `OPENTAB_PUBLIC_BASE_URL=${WEB_APP} npx @useopentab/cli init --role buyer --name "Acme Buyer" \\
  ${OWNER_FLAGS} \\
  --base-url https://cards.acme.example/buyer --owner-key ~/keys/owner.export \\
  --step setAgentWallet --wallet-signature <128 hex digits>`,
  },
  /** The proof from a checkout, with keyd's offline helper. */
  keydWalletProof: {
    text: `pnpm --dir packages/keyd keyd agent-wallet-proof --wallet ~/keys/agent-wallet.export \\
  --token-id <agent token> --owner <owner account> --nonce <wallet nonce> --deadline <unix ms>`,
    checkout: true,
  },
  /** A link to the consent page for an agent onboarded another way. */
  lineOpen: {
    text: `OPENTAB_PUBLIC_BASE_URL=${WEB_APP} npx @useopentab/cli line open --token <agent token> \\
  --owner <owner account> --session-key <session public key hex>`,
  },
  lineStatus: { text: 'npx @useopentab/cli line status <line id>' },
  /** keyd holds the session key init generated, and signs vouchers (buyers) or receipts (sellers). */
  keydServe: { text: 'KEYD_BUREAU=13064,0 pnpm --dir packages/keyd keyd serve', checkout: true },
  buyerExample: {
    text: `BUYER_TOKEN=<agent token> LINE_ID=<line id> KEYD_BUYER_KEY=acme-buyer \\
WALLET_KEY_FILE=~/keys/agent-wallet.export pnpm --dir packages/client exec tsx examples/buyer.ts`,
    checkout: true,
  },
  tabStatus: { text: 'npx @useopentab/cli tab status <tab id>' },
  /** Seller onboarding: the base URL is the origin tab-gate will answer on. */
  initSeller: {
    text: `OPENTAB_PUBLIC_BASE_URL=${WEB_APP} npx @useopentab/cli init --role seller --name "Acme Data" \\
  ${OWNER_FLAGS} \\
  --base-url https://api.acme.example --prices '{"GET /v1/*":"1000000"}' --max-tab-ccd 100 \\
  --owner-key ~/keys/owner.export --wallet-key ~/keys/agent-wallet.export`,
  },
  gateBuild: { text: 'docker build -f services/tab-gate/Dockerfile -t opentab-tab-gate .', checkout: true },
  /**
   * 0.1.0 parses both gate up lines but writes PRICES in single quotes, which docker's --env-file
   * keeps; the page says to delete them (fixed in the next release).
   */
  gateUpFull: {
    text: `OPENTAB_FACILITATOR_URL=${FACILITATOR} npx @useopentab/cli gate up --seller-token <seller token> \\
  --key acme-data --upstream http://api:8080 --public-url https://api.acme.example \\
  --prices '{"GET /v1/*":"1000000"}' --mode full`,
  },
  gateUpPassthrough: {
    text: `OPENTAB_FACILITATOR_URL=${FACILITATOR} npx @useopentab/cli gate up --seller-token <seller token> \\
  --key acme-data --upstream http://api:8080 --public-url https://api.acme.example \\
  --prices '{"GET /v1/*":"1000000"}' --mode passthrough`,
  },
  /** The checks `opentab verify agents` makes, for any agent. */
  verifyAgent: { text: 'npx @useopentab/cli verify agents --token <agent token>' },
  verifyAgents: { text: 'npx @useopentab/cli verify agents' },
  verifyDemo: { text: 'npx @useopentab/cli verify demo' },
  /** The line statement page's command for each tab, and the same check without the indexer. */
  verifyTab: { text: verifyTabCommand(INDEXER, '<tab id>') },
  verifyTabTxs: { text: verifyTabTxsCommand('<tab id>', '<openTab transaction hash>', ['<settleTab transaction hash>', '<settleTab transaction hash>']) },
  /** /verify's "Try to break it": requests the bureau must refuse, dry-run on testnet (CLI 0.1.5). */
  verifyAttacks: { text: 'npx @useopentab/cli verify attacks', unreleased: true },
} as const satisfies Record<string, Command>;

export type CommandName = keyof typeof COMMANDS;

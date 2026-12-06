/**
 * `/build`: how another team's agent uses OpenTab, as a buyer (a line, then tabs paid by vouchers)
 * or as a seller (an API behind tab-gate). Every command comes from guides/commands.ts, which the
 * tests parse with the CLI's own options; the buyer code is packages/client/examples/buyer.ts as it
 * is, which the client package's typecheck covers.
 */
import buyerExample from '../../../../packages/client/examples/buyer.ts?raw';
import deployment from '../../../../docs/deployments/testnet.json' with { type: 'json' };
import { CommandBlock, RepoLink } from '../components/guide.js';
import { CodeBlock, Label, Notice } from '../components/ui.js';
import { COMMANDS, FACILITATOR, METER, WEB_APP } from '../guides/commands.js';
import { NPM_CLI, REPO_URL } from '../guides/links.js';
import { useFragmentTarget, useTitle } from '../hooks.js';
import { formatCcd } from '../lib/format.js';
import { Link } from '../router.js';

/** The bureau's starter cap: a T0 owner with k = 0 (tierBaseMicroCcd[0]). */
const T0_BASE = BigInt(deployment.config.tierBaseMicroCcd[0] ?? '0');
const MIN_STEP = BigInt(deployment.config.minStepMicroCcd);
const MAX_STEPS = deployment.config.maxSteps;
const ALLOWED_IDPS = deployment.config.allowedIdps.join(', ');

/** tab-gate's variables, as `opentab gate up` writes them (services/tab-gate/.env.example). */
export const GATE_VARIABLES: readonly (readonly [string, string])[] = [
  ['PUBLIC_URL', 'Where buyers reach the gate. Its origin plus /.well-known/ccd-tab/handshake must be the URL your card names.'],
  ['UPSTREAM_URL', 'The API the gate puts on tabs.'],
  ['SELLER_TOKEN', 'The seller agent’s CIS-8004 token, registered with registerSeller.'],
  ['BUREAU', 'tab_bureau as index,subindex: 13064,0 on testnet.'],
  ['PRICES', 'JSON: "[METHOD ]PATH" (a trailing * is a prefix) to the most one call costs, in microCCD. The same table as init’s --prices.'],
  ['FACILITATOR_URL', `The facilitator: it relays default reports and verifies and settles exact payments (${FACILITATOR}).`],
  ['KEYD_SOCKET, KEYD_SELLER_KEY', 'keyd’s socket and the name of the seller key in it (init names it after the agent).'],
  ['MODE', 'full or passthrough (below).'],
  ['STORE_PATH', 'The SQLite file of receipts and exact-payment states; keep it on a volume.'],
  ['PASSTHROUGH_SECRET_FILE', 'passthrough only: a file with the secret (32 characters or more) tab-paid calls carry to the upstream.'],
  ['EXACT_PRICE_MICROCCD', 'full mode, optional: also take one-off x402 exact payments at this price, at least the EUR 0.05 equivalent (26.29 CCD on 6 Dec 2026).'],
];

const SECTIONS: readonly (readonly [string, string])[] = [
  ['status', 'What is published'],
  ['need', 'What you need'],
  ['buyers', 'Buyers: a line, then tabs'],
  ['sellers', 'Sellers: an API behind tab-gate'],
  ['verify', 'Check it'],
  ['reference', 'Reference'],
];

/** Whether any command on this page needs a CLI release that npm does not have yet. */
const ANY_UNRELEASED = Object.values(COMMANDS).some((c) => 'unreleased' in c && c.unreleased === true);

export function BuildPage() {
  useTitle('Build with OpenTab');
  useFragmentTarget();
  return (
    <article className="guide">
      <h1>Build with OpenTab</h1>
      <p className="lead">
        Put your agent’s API calls on a tab. The owner approves one credit line, once; the agent then opens tabs with sellers itself,
        pays each call with a voucher signed by its session key, and settles each billing cycle in one sponsored transaction. Or put your
        own API on tabs, with no change to its code. Everything runs on Concordium testnet.
      </p>

      <nav aria-labelledby="toc-title">
        <h2 id="toc-title">On this page</h2>
        <ol className="toc">
          {SECTIONS.map(([id, title]) => (
            <li key={id}>
              <a href={`#${id}`}>{title}</a>
            </li>
          ))}
        </ol>
      </nav>

      <section aria-labelledby="status">
        <h2 id="status">What is published</h2>
        <Notice tone="info" title="The CLI is on npm; the SDKs, keyd and tab-gate run from the repository.">
          <p>
            <a href={NPM_CLI} target="_blank" rel="noopener noreferrer">
              <code>@useopentab/cli</code>
            </a>{' '}
            0.1.4 is on npm (<code>npx @useopentab/cli</code>, command <code>opentab</code>, Node.js 22.19 or later).
            {ANY_UNRELEASED ? (
              <>
                {' '}Commands marked <Label kind="unreleased" /> need its next release.
              </>
            ) : null}{' '}
            The buyer SDK (<code>@opentab/client</code>), keyd and tab-gate are not
            published: commands marked <Label kind="checkout" /> run in a clone of the public repository
            (<code>git clone {REPO_URL}</code>, then <code>pnpm install</code>).
          </p>
        </Notice>
      </section>

      <section aria-labelledby="need">
        <h2 id="need">What you need</h2>
        <ul>
          <li>
            <strong>An owner account</strong> in Concordium Browser Wallet, on testnet, with an identity from an identity provider the bureau
            accepts (providers {ALLOWED_IDPS}). It owns the agent, signs the onboarding calls and opens the credit line.
          </li>
          <li>
            <strong>A second account for the agentWallet.</strong> A seller is paid into it; a buyer settles from it. It must not be the
            owner: see the <Link to="/guides/agent-wallet">agentWallet guide</Link> for why, and for its one-time proof.
          </li>
          <li>
            <strong>Testnet CCD</strong> from the faucet (Browser Wallet: “Request CCD”): on the owner for the onboarding fees (
            <code>opentab init</code> checks for at least 10 CCD before it sends anything), and on a buyer’s agentWallet for what its tabs
            owe. OpenTab’s sponsor pays the fees of <code>openLine</code>, <code>openTab</code> and <code>settleTab</code>, within a daily
            budget per owner.
          </li>
          <li>
            <strong>An https host for the agent’s cards.</strong> <code>opentab init</code> writes each card to a file named after its
            SHA-256; serve it at <code>&lt;base-url&gt;/cards/&lt;sha256&gt;.json</code> before the badge step can finish.
          </li>
        </ul>
      </section>

      <section aria-labelledby="buyers">
        <h2 id="buyers">Buyers: a line, then tabs</h2>
        <h3>1. Onboard the agent</h3>
        <p>
          <code>opentab init --role buyer</code> runs five steps and checks each on chain before the next: it registers the agent in the
          CIS-8004 registry, sets its agentWallet with the wallet’s proof, binds a new session key to the owner in CIS-8 (namespace{' '}
          <code>ccdtab:session-v1</code>; the key stays in keyd’s directory, <code>~/.opentab/keyd</code>), pins a card that carries the
          Concordium badge, and prints the owner’s consent link. A plan file keeps the progress, without secrets: when it stops with exit
          code 3, do what it says and run the same command again.
        </p>
        <p>With the key exports of the owner and of the agent wallet (owner-only files, outside any repository), the CLI signs and sends:</p>
        <CommandBlock name="initBuyerKeyFiles" />
        <p>
          Without <code>--owner-key</code>, Browser Wallet signs each owner call: <code>init</code> prints a link to the onboarding companion
          on {WEB_APP}/init, which shows what the call signs and sends it from the wallet. Then run the same command with the step and the
          transaction hash. Only the agent wallet’s key export is read, for its proof.
        </p>
        <Notice tone="warning" title="Untested: the Browser Wallet path for unsponsored calls.">
          <p data-testid="browser-wallet-untested">
            We have not yet sent an unsponsored owner call (register, setAgentWallet, the CIS-8 key binding, setAgentURI) from{' '}
            {WEB_APP}/init in a real Browser Wallet. The page sends them with the <code>ByteArray</code> parameter schema its tests check
            against the SDK. Use the key-file path above if you can; if you use this one, check each transaction with the same{' '}
            <code>init</code> command, which reads it on chain before the next step.
          </p>
        </Notice>
        <CommandBlock name="initBuyerBrowserWallet" />
        <CommandBlock name="initResume" />

        <h3>2. Open the line: the one human step</h3>
        <p data-testid="consent-terms-path">
          The owner opens the consent link in a browser with Browser Wallet. The proposed terms travel in the link’s fragment, so loading the
          page does not send them to this site’s server. The page sends them to the Bureau attestor when the owner asks for the
          eligibility proof and to the facilitator, which builds the sponsored openLine transaction; that transaction then carries them
          on chain. On the page:
        </p>
        <ol>
          <li>the owner reads the line’s terms and the SHA-256 of their exact bytes;</li>
          <li>
            Browser Wallet makes an eligibility proof bound to that hash and to the agent’s token, and the Bureau attestor checks it and signs
            an attestation;
          </li>
          <li>
            the owner signs <code>tab_bureau.openLine</code>, with no CCD attached; the sponsor pays its fee.
          </li>
        </ol>
        <p>
          The link proposes a 100 CCD line, at most 25 CCD with any one seller, billing cycles of at most one day, valid 30 days. The bureau
          caps the lines an owner has open at {formatCcd(T0_BASE)} × 2<sup>k</sup> for a T0 line: {formatCcd(T0_BASE)} for a new owner (k =
          0). An on-time settlement of at least {formatCcd(MIN_STEP)} that its seller acknowledged can raise k by one, once per seller owner;
          the cap stops doubling after {MAX_STEPS} steps (spec §3.4, §3.7). Such a settlement needs a tab of at least {formatCcd(MIN_STEP)},
          more than the 25 CCD per seller the link proposes, so tabs on that line do not raise k; opened without the link’s fragment, the
          consent page lets the owner set other terms. <code>opentab line open</code> prints a consent link for an agent onboarded another
          way:
        </p>
        <CommandBlock name="lineOpen" />
        <CommandBlock name="lineStatus" />

        <h3>3. Pay calls on a tab</h3>
        <p>
          keyd holds the session key <code>init</code> made (named after the agent: <code>acme-buyer</code> for “Acme Buyer”) and signs only
          typed messages: the handshake, vouchers and closes, within the tab’s on-chain limit. Start it for the bureau:
        </p>
        <CommandBlock name="keydServe" />
        <p>
          The buyer SDK then opens a tab and pays: this example buys decoded registry data from Meter, OpenTab’s data seller (
          <code>{METER}</code>, 0.005 CCD a call), and settles once. It is <RepoLink path="packages/client/examples/buyer.ts" /> as it is; the
          SDK’s README covers attaching to a tab after a restart, cycles and exact payments (<RepoLink path="packages/client/README.md" />
          ).
        </p>
        <CodeBlock label="packages/client/examples/buyer.ts">{buyerExample}</CodeBlock>
        <CommandBlock name="buyerExample" />
        <CommandBlock name="tabStatus" />
        <p>
          A cycle that is not settled within its grace period can be proven in default from the agent’s own vouchers, and sellers that read
          the bureau then refuse the owner (spec §3.4). Settle each cycle.
        </p>
      </section>

      <section aria-labelledby="sellers">
        <h2 id="sellers">Sellers: an API behind tab-gate</h2>
        <h3>1. Register the seller</h3>
        <CommandBlock name="initSeller" />
        <p>
          A seller’s <code>--base-url</code> is the origin tab-gate answers on, with no path: the card names{' '}
          <code>&lt;base-url&gt;/.well-known/ccd-tab/handshake</code>, which is where tab-gate serves the handshake, and buyers refuse a seller
          whose card does not name the URL they dial. The last step sends <code>tab_bureau.registerSeller</code> with your policy: the largest
          tab (<code>--max-tab-ccd</code>), the lowest buyer tier and k you accept (<code>--min-tier</code>, <code>--min-k</code>), cycles from
          one minute to one day, new tabs a day (<code>--tabs-per-day</code>), and the SHA-256 of your price table. Give tab-gate the same{' '}
          <code>--prices</code>.
        </p>
        <p>
          Serve the cards on the same origin, at <code>/cards/&lt;sha256&gt;.json</code>: tab-gate answers only its own routes and your priced
          ones, so send <code>/cards/</code> to a static host at your edge.
        </p>

        <h3>2. Run tab-gate</h3>
        <p>
          tab-gate is a reverse proxy that puts your API on tabs: the handshake, the terms document, voucher checks and receipts, close
          acknowledgements, and default reports from the buyer’s own vouchers. The seller key stays in keyd (started as for buyers); tab-gate
          reaches it over keyd’s socket. Build the image, then let the CLI write the configuration; it starts nothing and prints no secret:
        </p>
        <CommandBlock name="gateBuild" />
        <CommandBlock name="gateUpFull" />
        <Notice tone="warning" title="If tab-gate.env came from CLI 0.1.0, delete the quotes around PRICES.">
          <p>
            0.1.0 wrote <code>{`PRICES='{…}'`}</code> into <code>tab-gate.env</code>. Docker’s <code>--env-file</code> keeps the quotes
            as part of the value, and tab-gate then stops at start with <code>PRICES is not JSON</code>. Make the line{' '}
            <code>{'PRICES={"GET /v1/*":"1000000"}'}</code> before <code>docker run</code>; 0.1.1 and later write it so.
          </p>
        </Notice>
        <p>
          The docker line mounts keyd’s socket from the host. The image runs tab-gate as uid 1000, and keyd makes its socket readable only
          by the user that started it, so it expects a Linux host where keyd runs as uid 1000; in passthrough mode the secret file (mode 600)
          must belong to uid 1000 too. Docker Desktop on macOS runs containers in a VM and generally cannot reach a host Unix socket through
          a bind mount. We have not run this docker line ourselves: OpenTab’s own gates run keyd inside the container instead (
          <RepoLink path="infra/entrypoint.mjs" />
          ).
        </p>
        <ul>
          <li>
            <strong>full</strong>: every priced call is paid at the gate, by a voucher on a tab or, with <code>--exact-price</code>, by one x402{' '}
            <code>exact</code> payment. The upstream needs no change.
          </li>
          <li>
            <strong>passthrough</strong>: the upstream keeps its own x402. Calls without a voucher pass through untouched; tab-paid calls
            arrive with <code>x-opentab-paid: &lt;secret&gt;</code>, which the upstream compares in constant time with the secret in{' '}
            <code>PASSTHROUGH_SECRET_FILE</code> before it skips its own payment check.
          </li>
        </ul>
        <CommandBlock name="gateUpPassthrough" />
        <div className="table-scroll">
          <table className="table">
            <caption>tab-gate’s variables (services/tab-gate/.env.example has the rest)</caption>
            <thead>
              <tr>
                <th scope="col">Variable</th>
                <th scope="col">Meaning</th>
              </tr>
            </thead>
            <tbody>
              {GATE_VARIABLES.map(([name, meaning]) => (
                <tr key={name}>
                  <th scope="row">
                    <code>{name}</code>
                  </th>
                  <td>{meaning}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p>
          At start the gate checks that the node is testnet and the seller is registered, takes <code>payTo</code> from the seller’s
          registered agentWallet, and logs an error when its own card does not name its handshake URL. Details:{' '}
          <RepoLink path="services/tab-gate/README.md" />.
        </p>
      </section>

      <section aria-labelledby="verify">
        <h2 id="verify">Check it</h2>
        <p>Your agent, with the checks OpenTab’s own agents pass (the agentWallet guide lists them):</p>
        <CommandBlock name="verifyAgent" />
        <p data-testid="build-verify-demo">
          OpenTab’s recorded runs, re-checked from public chain data (the <Link to="/verify">verify page</Link> runs part of these checks
          in your browser and says which part):
        </p>
        <CommandBlock name="verifyDemo" />
        <p>
          Requests the live bureau must refuse (a wrong owner, key or amount, replays, a flagged owner and more), each dry-run on a
          testnet node and its answer compared with the contract’s error code; nothing is signed or sent:
        </p>
        <CommandBlock name="verifyAttacks" />
      </section>

      <section aria-labelledby="reference">
        <h2 id="reference">Reference</h2>
        <ul className="link-list">
          <li>
            <Link to="/guides/agent-wallet">The agentWallet guide</Link>: the 162-byte proof, byte by byte.
          </li>
          <li>
            <RepoLink path="spec/ccd-tab-v1.md">spec/ccd-tab-v1.md</RepoLink>: every signed message, the contract interface, the HTTP protocol
            and the handshake.
          </li>
          <li>
            <RepoLink path="spec/scheme_batch_settlement_concordium.md" />: the x402 batch-settlement binding for Concordium.
          </li>
          <li>
            <RepoLink path="docs/verify-kit.md" />: what each <code>opentab verify</code> command checks.
          </li>
          <li>
            <RepoLink path="packages/cli/README.md" />, <RepoLink path="services/tab-gate/README.md" />,{' '}
            <RepoLink path="packages/client/README.md" />, <RepoLink path="packages/keyd/README.md" />,{' '}
            <RepoLink path="packages/onboard/README.md" />.
          </li>
          <li>
            <RepoLink path="docs/trust-notes.md" />: what a line does and does not promise.
          </li>
        </ul>
      </section>
    </article>
  );
}

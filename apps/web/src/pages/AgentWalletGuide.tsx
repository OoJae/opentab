/**
 * `/guides/agent-wallet`: how to set a CIS-8004 agentWallet that is not the owner, with the raw
 * ed25519 proof over the 162-byte setAgentWallet message. Every byte detail comes from
 * @opentab/codec and its tests; the worked example is spike S1's transaction, rebuilt and checked
 * here in the browser with the codec; the by-hand code is a tested file shown as it is.
 */
import {
  accountAddressFromBase58,
  accountAddressToBase58,
  decodeAccountSignatures,
  decodeSetAgentWalletParams,
  ed25519Verify,
  fromHex,
  SET_AGENT_WALLET_MESSAGE_LENGTH,
  setAgentWalletMessage,
  toHex,
} from '@opentab/codec';
import { useMemo } from 'react';
import { CommandBlock, RepoLink } from '../components/guide.js';
import { CodeBlock, Facts, Label, Notice, TxLink } from '../components/ui.js';
import byHandSource from '../guides/agentWalletByHand.ts?raw';
import { WEB_APP } from '../guides/commands.js';
import { agentBadge, checkBadgeUrl } from '../guides/links.js';
import { S1 } from '../guides/s1Example.js';
import { WALLET_COUNT } from '../guides/walletCount.js';
import { useFragmentTarget, useTitle } from '../hooks.js';
import { formatCount, formatUtc, shortHex } from '../lib/format.js';
import { Link } from '../router.js';

/** The 162 bytes, field by field, in the order the codec writes them (spec §1.3). */
export const MESSAGE_FIELDS: readonly { readonly name: string; readonly size: number; readonly encoding: string; readonly source: string }[] = [
  { name: 'tag', size: 26, encoding: 'ASCII "CIS-8004/v1/setAgentWallet", no length prefix', source: 'constant' },
  { name: 'token_id', size: 8, encoding: 'u64, little-endian: the bare id, not the 9-byte TokenIdU64 of parameters', source: 'the agent' },
  { name: 'owner', size: 32, encoding: 'AccountAddress, 32 raw bytes', source: 'the agent’s current owner, which sends the transaction' },
  { name: 'new_wallet', size: 32, encoding: 'AccountAddress', source: 'the agent wallet W' },
  { name: 'wallet_set_nonce', size: 8, encoding: 'u64, little-endian', source: 'CIS-8004 getAgentWalletNonce, read just before signing' },
  { name: 'deadline', size: 8, encoding: 'u64, little-endian, milliseconds since the epoch', source: 'your choice; opentab init uses 10 minutes ahead' },
  { name: 'contract_address', size: 16, encoding: 'index u64 ‖ subindex u64, little-endian', source: 'the registry, <12802,0> on testnet' },
  { name: 'genesis_hash', size: 32, encoding: '32 raw bytes', source: 'testnet: 4221332d…f796' },
];

/** Each field with its first byte. */
const MESSAGE_ROWS = MESSAGE_FIELDS.map((f, i) => ({ ...f, start: MESSAGE_FIELDS.slice(0, i).reduce((n, g) => n + g.size, 0) }));

/** The setAgentWallet parameter (the live module's layout; spec §1.3). */
export const PARAMETER_FIELDS: readonly { readonly name: string; readonly size: string; readonly encoding: string }[] = [
  { name: 'token_id', size: '9', encoding: 'TokenIdU64: the byte 8, then the id as u64' },
  { name: 'new_wallet', size: '32', encoding: 'AccountAddress: W' },
  { name: 'deadline', size: '8', encoding: 'u64: the same deadline the message carries' },
  { name: 'signature', size: '4 + 69', encoding: 'a u32 byte length (69), then AccountSignatures: 01 00 01 00 00 (one credential, index 0; one key, index 0; scheme 0 = Ed25519) and the 64-byte signature' },
];

const SECTIONS: readonly (readonly [string, string])[] = [
  ['why', 'Why the agentWallet must not be the owner'],
  ['message', 'The 162 bytes'],
  ['signature', 'The signature and the parameter'],
  ['nonce', 'The nonce and the deadline'],
  ['mcp', 'Cross-check with the hosted registry'],
  ['example', 'Worked example: spike S1'],
  ['init', 'Do it with opentab init'],
  ['by-hand', 'Do it by hand with @concordium/web-sdk'],
  ['check', 'Check the result'],
  ['mistakes', 'Mistakes that make the proof fail'],
  ['reference', 'Reference implementation'],
];

/** S1's transaction, decoded and checked with the codec. */
function useS1() {
  return useMemo(() => {
    const parameter = decodeSetAgentWalletParams(fromHex(S1.parameterHex));
    const signature = decodeAccountSignatures(parameter.signature)[0]?.signature ?? new Uint8Array(64);
    const message = setAgentWalletMessage({
      tokenId: parameter.tokenId,
      owner: accountAddressFromBase58(S1.agent.owner),
      newWallet: parameter.newWallet,
      walletSetNonce: S1.walletSetNonce,
      deadline: parameter.deadline,
    });
    const fields: { name: string; hex: string }[] = [];
    let at = 0;
    for (const f of MESSAGE_FIELDS) {
      fields.push({ name: f.name, hex: toHex(message.subarray(at, at + f.size)) });
      at += f.size;
    }
    return {
      tokenId: parameter.tokenId,
      wallet: accountAddressToBase58(parameter.newWallet),
      deadline: parameter.deadline,
      signature: toHex(signature),
      length: message.length,
      fields,
      verifies: ed25519Verify(signature, message, fromHex(S1.walletVerifyKey)),
    };
  }, []);
}

export function AgentWalletGuide() {
  useTitle('agentWallet guide');
  useFragmentTarget();
  const s1 = useS1();
  const c = WALLET_COUNT;
  return (
    <article className="guide">
      <h1>Setting an agentWallet that is not the owner</h1>
      <p className="lead">
        Every agent in the Concordium Agent Registry (CIS-8004) has an owner account and may name an agentWallet: the account its
        payments go to. Setting it takes a proof from the new wallet itself, a raw ed25519 signature over a 162-byte message. This guide
        shows that message byte by byte, how to sign it, and how to check the result.
      </p>
      <Notice tone="info" title={`${formatCount(String(c.separate))} of ${formatCount(String(c.active))} Active testnet agents have an agentWallet that is not their owner.`}>
        <p>
          Counted {formatUtc(BigInt(Date.parse(c.countedAt)))}, at block {formatCount(c.blockHeight)}, read-only: {c.separateOurs} of them are
          OpenTab’s own agents <Label kind="ours" />, and {c.separateOthers} belong to {c.separateOtherOwners} other owners. Of the other Active agents,{' '}
          {formatCount(String(c.walletIsOwner))} name the owner itself as their agentWallet and {formatCount(String(c.noWallet))} have none. Every
          one of the {formatCount(String(c.registered))} registered agents was read with <code>agentOf</code> on the public testnet node at that
          one block (hash <span className="mono" data-testid="wallet-count-block">{shortHex(c.blockHash)}</span>), and the{' '}
          {formatCount(String(c.active))} Active ones were classified: none of them names an alias of its owner; the{' '}
          {formatCount(String(c.registered - c.active))} Revoked agents were not classified.{' '}
          <RepoLink path="scripts/testnet/count-agent-wallets.ts">The script</RepoLink> counts again at the node’s current last finalized block,
          not at this one, so a new count gives that day’s figures.
        </p>
      </Notice>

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

      <section aria-labelledby="why">
        <h2 id="why">Why the agentWallet must not be the owner</h2>
        <ul>
          <li>
            <strong>Payments go to the agentWallet.</strong> A settlement forwards the CCD due to the seller’s agentWallet as it stood when
            the tab opened (spec §3.7), tab-gate’s x402 <code>exact</code> offer names the same wallet as <code>payTo</code>, and{' '}
            <code>registerSeller</code> refuses an agent without one (<code>NoAgentWallet</code>, -7309). A buyer agent opens and settles its
            tabs from its own agentWallet.
          </li>
          <li>
            <strong>Registering does not give an agent a wallet of its own.</strong> When agent {S1.agent.tokenId.toString()} was registered,
            the testnet registry set its agentWallet to its owner: its record names the owner as agentWallet at the block of its{' '}
            <code>register</code>, and the wallet changed only with its <code>setAgentWallet</code>. {formatCount(String(c.walletIsOwner))} Active
            agents still pay to their owner. Only <code>setAgentWallet</code>, with the new wallet’s own proof, gives an agent a wallet of
            its own.
          </li>
          <li>
            <strong>The owner keeps the identity.</strong> The owner account carries the identity credential behind a credit line, and the
            payment standing that follows it. It signs the onboarding calls, <code>openLine</code> and <code>closeLine</code>; the agent never
            needs its keys. The agent’s host holds the agentWallet’s key. With agentWallet = owner, that host would hold the keys of the
            account that carries the identity, and the agent would spend from it.
          </li>
          <li>
            <strong>The badge binds it.</strong> The Concordium badge in the agent’s card names the agentWallet next to the owner, and the
            card’s SHA-256 is pinned on chain. The hosted <code>build_agent_badge</code> names the owner unless you pass{' '}
            <code>agent_wallet</code>, and onboarding refuses a badge that names the owner. The hosted check-badge does not compare the card’s
            agentWallet with the registry’s; OpenTab’s own recomputation does (<code>wallet_matches</code> in{' '}
            <RepoLink path="packages/registry/src/badge.ts" />
            ), and OpenTab’s Scout reports a card whose agentWallet differs from the registry’s as failing.
          </li>
        </ul>
      </section>

      <section aria-labelledby="message">
        <h2 id="message">The 162 bytes</h2>
        <p>
          The new wallet signs exactly these bytes, in this order. Integers are little-endian. The codec writes them in{' '}
          <RepoLink path="packages/codec/src/registry.ts">setAgentWalletMessage</RepoLink>, and its tests check the layout field by field
          and against a real testnet signature (<RepoLink path="packages/codec/test/registry.test.ts" />).
        </p>
        <div className="table-scroll">
          <table className="table table-wide">
            <caption>The setAgentWallet message ({SET_AGENT_WALLET_MESSAGE_LENGTH} bytes)</caption>
            <thead>
              <tr>
                <th scope="col">Bytes</th>
                <th scope="col">Field</th>
                <th scope="col">Encoding</th>
                <th scope="col">Where it comes from</th>
              </tr>
            </thead>
            <tbody>
              {MESSAGE_ROWS.map((f) => (
                <tr key={f.name}>
                  <td className="num">
                    {f.start}–{f.start + f.size - 1} ({f.size})
                  </td>
                  <th scope="row">
                    <code>{f.name}</code>
                  </th>
                  <td>{f.encoding}</td>
                  <td>{f.source}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <section aria-labelledby="signature">
        <h2 id="signature">The signature and the parameter</h2>
        <p>
          The new wallet’s account key (credential 0, key 0) signs the 162 bytes with plain ed25519: no hashing and no prefix. A wallet’s
          “sign message” feature does not make this signature. Concordium’s <code>signMessage</code> signs SHA-256(account address ‖ 8 zero
          bytes ‖ message), which the registry does not accept. The signature therefore comes from the wallet’s key itself: its key export,
          loaded by a tool you run (as <code>opentab init --wallet-key</code> does), or a signer that signs raw bytes.
        </p>
        <p>The owner then sends <code>CIS-8004.setAgentWallet</code> with this parameter and no CCD:</p>
        <div className="table-scroll">
          <table className="table">
            <caption>The setAgentWallet parameter (122 bytes for one key)</caption>
            <thead>
              <tr>
                <th scope="col">Field</th>
                <th scope="col">Bytes</th>
                <th scope="col">Encoding</th>
              </tr>
            </thead>
            <tbody>
              {PARAMETER_FIELDS.map((f) => (
                <tr key={f.name}>
                  <th scope="row">
                    <code>{f.name}</code>
                  </th>
                  <td className="num">{f.size}</td>
                  <td>{f.encoding}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p>
          The signature field is the serialized AccountSignatures inside a length-prefixed byte list: the live registry module takes it so,
          where <code>cis-8004.rst</code> describes it otherwise. After the call, <code>agentOf</code> shows the new wallet and the registry
          logs <code>AgentWalletSet</code>.
        </p>
      </section>

      <section aria-labelledby="nonce">
        <h2 id="nonce">The nonce and the deadline</h2>
        <ul>
          <li>
            Read the nonce right before signing: <code>CIS-8004.getAgentWalletNonce(token)</code>, or the hosted registry’s{' '}
            <code>get_agent_wallet_nonce</code>. The live module answers <code>Option&lt;u64&gt;</code>: <code>00</code> when there is no such
            agent, else <code>01</code> and the u64.
          </li>
          <li>
            The nonce moves on after a successful <code>setAgentWallet</code>, so a proof is good once. S1’s message carried nonce{' '}
            {S1.walletSetNonce.toString()}, read at the block before it; on 26 Nov 2026 the hosted registry answered{' '}
            {S1.nonceAfter.toString()} for agent {S1.agent.tokenId.toString()}. The message also names the current owner, so a proof made
            before the agent changed hands does not fit.
          </li>
          <li>
            The deadline is in milliseconds; the registry refuses the proof after it. <code>opentab init</code> signs with a deadline 10
            minutes ahead and builds a new message, with a fresh nonce, when less than a minute is left.
          </li>
        </ul>
      </section>

      <section aria-labelledby="mcp">
        <h2 id="mcp">Cross-check with the hosted registry</h2>
        <p>
          The hosted Agent Registry MCP (<code>https://agent-registry-mcp.concordium.com/mcp</code>) builds the same bytes from the chain.
          Pass <code>network: "testnet"</code> on every call: the service defaults to mainnet.
        </p>
        <ul>
          <li>
            <code>set_agent_wallet_canonical_bytes</code> (<code>token_id</code>, <code>new_wallet</code>, <code>deadline_unix_ms</code>)
            reads the owner and the nonce itself and answers <code>bytes_hex</code>, <code>owner_account</code> and{' '}
            <code>wallet_set_nonce</code>.
          </li>
          <li>
            <code>build_set_agent_wallet</code> (the same three, <code>signature_hex</code> and <code>sender</code>) wraps a raw 64-byte
            signature as AccountSignatures and answers the parameter.
          </li>
        </ul>
        <p>
          Onboarding compares both answers with the codec byte for byte and sends nothing when they differ (<code>mcp_mismatch</code>,{' '}
          <RepoLink path="packages/onboard/src/mcp.ts" />
          ). On spike S1 both matched (<RepoLink path="docs/deployments/testnet-spikes.json" />
          ). Bytes built by hand and bytes from the MCP should agree before anything is signed.
        </p>
      </section>

      <section aria-labelledby="example">
        <h2 id="example">Worked example: spike S1</h2>
        <p>
          Spike S1 set the agentWallet of OpenTab’s CI agent {S1.agent.tokenId.toString()} <Label kind="ci" /> on 19 Nov 2026 (
          <RepoLink path="docs/decisions.md" />, table of spikes): register <TxLink hash={S1.registerTx} />, then setAgentWallet{' '}
          <TxLink hash={S1.setAgentWalletTx} />. This page decodes that transaction’s parameter and rebuilds the message with the codec:
        </p>
        <Facts
          items={[
            ['Agent', `${s1.tokenId.toString()} (badge ${agentBadge(s1.tokenId)})`],
            ['Owner, the sender', <span key="o" className="mono">{S1.agent.owner}</span>],
            ['New agentWallet', <span key="w" className="mono">{s1.wallet}</span>],
            ['Nonce', S1.walletSetNonce.toString()],
            ['Deadline', `${s1.deadline.toString()} (${formatUtc(s1.deadline)}; the block is at ${formatUtc(BigInt(Date.parse(S1.setAgentWalletAt)))})`],
          ]}
        />
        <div className="byte-fields" aria-label={`The ${s1.length} bytes, field by field`}>
          {s1.fields.map((f) => (
            <span key={f.name}>
              <b>{f.name}</b>
              {f.hex}
            </span>
          ))}
        </div>
        <Facts
          items={[
            ['Signature (raw ed25519)', <span key="s" className="mono wrap">{s1.signature}</span>],
            ['Wallet key (credential 0, key 0)', <span key="k" className="mono wrap">{S1.walletVerifyKey}</span>],
          ]}
        />
        {s1.verifies ? (
          <Notice tone="success" title="The signature verifies over these 162 bytes with the agent wallet’s key (checked in your browser)." />
        ) : (
          <Notice tone="error" title="The signature does not verify over these bytes." />
        )}
      </section>

      <section aria-labelledby="init">
        <h2 id="init">Do it with opentab init</h2>
        <p>
          <code>opentab init</code> registers the agent, sets its agentWallet with this proof, binds a session key and pins a badged card,
          checking each step on chain. It reads the nonce, builds the message, cross-checks it with the MCP, signs it with the agent
          wallet’s key export (<code>--wallet-key</code>) and sends the call from the owner. The owner’s key never touches the agent wallet’s
          proof, and the wallet’s key never signs a transaction here.
        </p>
        <CommandBlock name="initBuyerKeyFiles" />
        <p>
          Leave out <code>--owner-key</code> and Browser Wallet signs each owner call on {WEB_APP}/init, a path not yet tried in a real
          Browser Wallet for an unsponsored call; see <Link to="/build">Build with OpenTab</Link>. Without <code>--wallet-key</code>,{' '}
          <code>init</code> prints the 162 bytes and waits for their signature, made any way this guide describes; run it again with the
          signature:
        </p>
        <CommandBlock name="initWalletSignature" />
        <p>From a checkout, keyd’s offline helper makes the proof and the whole parameter from the wallet’s key export:</p>
        <CommandBlock name="keydWalletProof" />
      </section>

      <section aria-labelledby="by-hand">
        <h2 id="by-hand">Do it by hand with @concordium/web-sdk</h2>
        <p>
          The same steps with web-sdk 12, from the new wallet’s key export to the owner’s send in Browser Wallet. This is{' '}
          <RepoLink path="apps/web/src/guides/agentWalletByHand.ts" /> as it is; its tests compare every function with the codec and with
          S1’s transaction, and turn the send’s JSON parameter and schema back into S1’s bytes with web-sdk’s{' '}
          <code>serializeTypeValue</code>. OpenTab’s onboarding companion sends owner calls with the same <code>ByteArray</code> schema; we have not yet tried
          that in a real Browser Wallet for an unsponsored call.
        </p>
        <Notice tone="warning" title="Keep the wallet’s sign key on the machine that holds its export.">
          <p>
            Steps 0 and 3 read the new wallet’s private key. Run them in a script of your own where the key export already is: never paste
            the export or the key into a web page, a browser console, a chat or a hosted tool, this site included. Only the 64-byte signature
            needs to leave that machine; the owner’s steps (5 and 6) need no key.
          </p>
        </Notice>
        <CodeBlock label="agentWalletByHand.ts">{byHandSource}</CodeBlock>
      </section>

      <section aria-labelledby="check">
        <h2 id="check">Check the result</h2>
        <p>
          The hosted check-badge reads the agent on chain, fetches its card and checks the badge:{' '}
          <code>https://agent-registry-mcp.concordium.com/v1/check-badge/&lt;badge&gt;?network=testnet</code>. For example,{' '}
          <a href={checkBadgeUrl(1492n)} target="_blank" rel="noopener noreferrer">
            Scout’s (agent 1492)
          </a>
          . <code>opentab verify agents</code> makes these checks, for OpenTab’s seven agents or, with <code>--token</code>, for yours:
        </p>
        <ol>
          <li>
            <code>agentOf</code> finds the agent in the registry <code>&lt;12802,0&gt;</code>, after both registries’ module references are
            checked against the pinned ones;
          </li>
          <li>its status is Active;</li>
          <li>its agentWallet is set and is neither its owner nor an alias of the owner;</li>
          <li>the card served at its <code>agent_uri</code> hashes to the <code>metadata_hash</code> pinned on chain;</li>
          <li>
            the hosted check-badge answers <code>badge_valid: true</code>.
          </li>
        </ol>
        <CommandBlock name="verifyAgent" />
        <p>
          <code>opentab init</code> finishes its badge step only when the served card hashes to the pinned hash and the local badge
          recomputation passes with the registry’s wallet. It also asks the hosted check-badge, when it can reach it, and waits while that
          answers <code>badge_valid: false</code>. When the service cannot be reached the step finishes without its verdict (the plan
          notes the skip), and <code>--no-mcp</code> skips it. Run <code>verify agents --token</code> afterwards for the hosted verdict.
        </p>
      </section>

      <section aria-labelledby="mistakes">
        <h2 id="mistakes">Mistakes that make the proof fail</h2>
        <ul>
          <li>Signing with the wallet’s message signing, which hashes a prefix with the message.</li>
          <li>Signing with the owner’s key instead of the new wallet’s.</li>
          <li>Writing the token id as TokenIdU64 (9 bytes) in the message; it is a bare u64 there, and TokenIdU64 only in the parameter.</li>
          <li>Putting the new wallet in the owner field: the owner is the agent’s current owner, the account that sends the call.</li>
          <li>A nonce read before another <code>setAgentWallet</code>: read it just before signing.</li>
          <li>A deadline in seconds, or one already past when the call executes.</li>
          <li>Passing the bare 64-byte signature as the parameter’s signature field instead of the length-prefixed AccountSignatures.</li>
          <li>Calling the hosted MCP without <code>network: "testnet"</code>.</li>
          <li>Building the badge without <code>agent_wallet</code>, so that it names the owner.</li>
        </ul>
      </section>

      <section aria-labelledby="reference">
        <h2 id="reference">Reference implementation</h2>
        <ul className="link-list">
          <li>
            <RepoLink path="packages/codec/src/registry.ts" />: the message, AccountSignatures and the parameter; tests in{' '}
            <RepoLink path="packages/codec/test/registry.test.ts" />, including a real testnet signature.
          </li>
          <li>
            <RepoLink path="packages/keyd/src/account/agentWalletProof.ts" />: the proof from a wallet key export (credential 0, key 0).
          </li>
          <li>
            <RepoLink path="packages/onboard/src/onboarder.ts" />: the setAgentWallet step of onboarding (nonce, deadline, MCP cross-check,
            dry run, the events it waits for); <RepoLink path="packages/onboard/README.md" />.
          </li>
          <li>
            <RepoLink path="packages/cli/src/verify/agents.ts" />: the checks of <code>verify agents</code>.
          </li>
          <li>
            <RepoLink path="spec/ccd-tab-v1.md" />, §1.3: the message and the parameter as OpenTab reads the live registry.
          </li>
          <li>
            <RepoLink path="docs/decisions.md" />: spike S1, proven on testnet on 19 Nov 2026.
          </li>
        </ul>
      </section>
    </article>
  );
}

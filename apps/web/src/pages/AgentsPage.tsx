/**
 * `/agents`: OpenTab's own agents, as docs/deployments/testnet.json lists them (token, name, role,
 * staged, cardSigned), with what the chain and their pinned cards say about them, checked rather
 * than taken on trust: token,
 * owner, agentWallet, the hosted badge verdict, the card signature and its signer, the card's A2A
 * endpoint, its MCP endpoint and its handshake bindings, and the six checks of
 * `opentab verify agents` (lib/agentChecks.ts says who reads and who checks what).
 */
import type { ReactNode } from 'react';
import { AgentCheckList, AgentSources, agentsSummary, checkOf, Signer, STATUS_CLASS, STATUS_ICON, useOpenTabAgents, VERDICT_TEXT } from '../components/agents.js';
import { ErrorNotice, Facts, Label, Loading } from '../components/ui.js';
import { agentBadge, checkBadgeUrl } from '../guides/links.js';
import { useTitle } from '../hooks.js';
import type { AgentResult } from '../lib/agentChecks.js';
import { accountExplorerUrl, instanceExplorerUrl } from '../lib/format.js';
import { Link } from '../router.js';

/** The testnet CIS-8004 registry the agents are tokens of. */
const REGISTRY = { index: '12802', subindex: '0' } as const;

function External({ href, children }: { href: string; children: string }) {
  return (
    <a href={href} target="_blank" rel="noopener noreferrer">
      {children}
      <span className="visually-hidden"> (opens in a new tab)</span>
    </a>
  );
}

function Account({ address }: { address: string | null }) {
  if (address === null) return <>none</>;
  return (
    <a className="mono wrap" href={accountExplorerUrl(address)} target="_blank" rel="noopener noreferrer">
      {address}
      <span className="visually-hidden"> (opens CCDExplorer in a new tab)</span>
    </a>
  );
}

function BadgeVerdict({ result }: { result: AgentResult }) {
  const h = result.hostedBadge;
  if (h === null) return <span className="status-warn">! {checkOf(result, 'badge')?.detail ?? 'not checked'}</span>;
  return (
    <>
      <span className={h.badgeValid ? 'status-ok' : 'status-bad'}>{h.badgeValid ? '✓ badge_valid true' : '✗ badge_valid false'}</span>{' '}
      <span className="small">
        (the hosted check-badge, asked by the server
        {h.cardSha256 === null || result.cardSha256 === null ? '' : h.cardSha256 === result.cardSha256 ? '; it read the same card' : '; it read another card than the server'})
      </span>
      {h.issues.length === 0 ? null : <span className="small"> Issues: {h.issues.slice(0, 3).join('; ')}</span>}
    </>
  );
}

function SignatureVerdict({ result }: { result: AgentResult }) {
  const check = checkOf(result, 'signature');
  if (check === undefined) return null;
  return (
    <>
      <span className={STATUS_CLASS[check.status]} data-testid={`agent-signature-${result.agent.tokenId}`}>
        {STATUS_ICON[check.status]} {result.signature ?? (check.status === 'unchecked' ? 'not checked' : 'not valid')}
      </span>{' '}
      <span className="small">{check.detail}</span>
      {result.signer === null ? null : (
        <>
          <br />
          <Signer result={result} />
        </>
      )}
      {result.unsignedMembers.length === 0 ? null : (
        <>
          <br />
          <span className="small muted">
            Not covered by the signature (outside the A2A schema), only by the on-chain metadata_hash: {result.unsignedMembers.join(', ')}.
          </span>
        </>
      )}
    </>
  );
}

function CardFacts({ result }: { result: AgentResult }) {
  const uri = result.view?.agentUri ?? null;
  return (
    <>
      {uri === null ? 'no agent_uri on chain' : uri.startsWith('https://') ? <External href={uri}>{uri}</External> : <span className="mono wrap">{uri}</span>}
      {result.cardSha256 === null ? null : (
        <span className="small">
          {' '}
          · {result.cardBytes} bytes, SHA-256 <span className="mono wrap">{result.cardSha256}</span>{' '}
          <span className={result.pinned ? 'status-ok' : 'status-bad'}>{result.pinned ? '✓ the on-chain metadata_hash' : '✗ not the on-chain metadata_hash'}</span>
        </span>
      )}
    </>
  );
}

/** A field that comes from the card: shown only from the pinned card. */
function fromCard(result: AgentResult, value: () => ReactNode): ReactNode {
  if (!result.pinned) return <span className="muted">not shown: no card that hashes to the pin was read</span>;
  return value();
}

function Bindings({ result }: { result: AgentResult }) {
  if (result.bindingsStated) return <span className="mono">{result.handshakeBindings.join(', ')}</span>;
  return <span className="muted">{result.agent.role === 'seller' ? 'none stated: the HTTP binding only' : 'none stated (only a seller answers handshakes)'}</span>;
}

function AgentSection({ result }: { result: AgentResult }) {
  const token = result.agent.tokenId;
  const v = result.view;
  const chainNote = result.chainSource === 'server' ? ' (read by the server: this browser could not read the node)' : '';
  return (
    <section className="card" aria-labelledby={`agent-${token}`} data-testid={`agent-${token}`}>
      <h2 id={`agent-${token}`}>
        {result.agent.name} <span className="muted">agent {token.toString()}</span>
      </h2>
      <p className={STATUS_CLASS[result.verdict]} data-testid={`agent-verdict-${token}`}>
        {STATUS_ICON[result.verdict]} {VERDICT_TEXT[result.verdict]}
      </p>
      {result.agent.staged ? (
        <p className="small">
          <Label kind="staged" /> A labelled demo agent, not a customer.
        </p>
      ) : null}
      <Facts
        items={[
          ['Token', <span key="t">CIS-8004 token {token.toString()} on {`<${REGISTRY.index},${REGISTRY.subindex}>`}, badge <span className="mono wrap">{agentBadge(token)}</span></span>],
          ['Role', `${result.agent.role ?? 'unknown'} (docs/deployments/testnet.json)`],
          ['Status', v === null ? 'not read' : `${v.status}${chainNote}`],
          ['Owner', v === null ? 'not read' : <Account key="o" address={v.ownerAccount} />],
          ['agentWallet', v === null ? 'not read' : <Account key="w" address={v.agentWallet} />],
          ['Badge', <BadgeVerdict key="b" result={result} />],
          ['Card signature', <SignatureVerdict key="s" result={result} />],
          ['A2A endpoint', fromCard(result, () => (result.a2aEndpoint === null ? 'none' : <span className="mono wrap" data-testid={`agent-a2a-${token}`}>{result.a2aEndpoint}</span>))],
          [
            'MCP endpoint',
            fromCard(result, () =>
              result.mcpEndpoints.length === 0 ? (
                'none'
              ) : (
                <span data-testid={`agent-mcp-${token}`}>
                  {result.mcpEndpoints.map((e) => (
                    <span key={e.url}>
                      <span className="mono wrap">{e.url}</span>
                      {e.version === null ? '' : ` (MCP ${e.version})`}{' '}
                    </span>
                  ))}
                  <span className="small muted">from the card’s services</span>
                </span>
              ),
            ),
          ],
          ['Handshake bindings', fromCard(result, () => <Bindings result={result} />)],
          ['Card', <CardFacts key="c" result={result} />],
          [
            'Links',
            <ul key="l" className="inline-list">
              {v !== null ? (
                <li>
                  <External href={accountExplorerUrl(v.ownerAccount)}>owner on CCDExplorer</External>
                </li>
              ) : null}
              {v?.agentWallet ? (
                <li>
                  <External href={accountExplorerUrl(v.agentWallet)}>agentWallet on CCDExplorer</External>
                </li>
              ) : null}
              <li>
                <External href={instanceExplorerUrl(REGISTRY.index, REGISTRY.subindex)}>the registry on CCDExplorer</External>
              </li>
              <li>
                <External href={checkBadgeUrl(token)}>hosted check-badge</External>
              </li>
              {v?.agentUri?.startsWith('https://') === true ? (
                <li>
                  <External href={v.agentUri}>the card</External>
                </li>
              ) : null}
            </ul>,
          ],
        ]}
      />
      <details>
        <summary>The six checks of opentab verify agents</summary>
        <AgentCheckList result={result} />
      </details>
    </section>
  );
}

export function AgentsPage() {
  useTitle('Agents');
  const state = useOpenTabAgents();
  return (
    <>
      <h1>OpenTab’s agents</h1>
      <p className="lead">
        The agents OpenTab runs on testnet, each a CIS-8004 token in the Concordium Agent Registry. Which tokens are OpenTab’s, with
        their names, roles, demo labels and <code>cardSigned</code> flags, come from the project’s deployment record; <code>cardSigned</code>{' '}
        makes the signature check strict, so an unsigned card fails. Everything else is read from the chain and from the card each agent
        pinned there, and checked: the card must hash to its on-chain metadata_hash, its signature must verify with a key its owner bound
        in CIS-8, and the hosted check-badge is asked for its verdict. These are the checks of <code>opentab verify agents</code>, with the CLI’s own code;{' '}
        <Link to="/verify">/verify</Link> lists them for every agent.
      </p>
      {state.status === 'loading' ? <Loading what="the agents from the node and the server" /> : null}
      {state.status === 'error' ? <ErrorNotice error={state.error} onRetry={state.reload} /> : null}
      {state.status === 'ready' ? (
        <>
          <p className={STATUS_CLASS[agentsSummary(state.data).status]} data-testid="agents-summary">
            {agentsSummary(state.data).text}
          </p>
          <AgentSources report={state.data} />
          {state.data.agents.map((r) => (
            <AgentSection key={r.agent.tokenId.toString()} result={r} />
          ))}
        </>
      ) : null}
    </>
  );
}

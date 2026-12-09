/**
 * OpenTab's agents as the /agents and /verify pages show them: the loading hook and the pieces both
 * pages use (the six checks with where each was read, the signer and its CIS-8 binding).
 */
import { useAsync } from '../hooks.js';
import type { AgentCheck, AgentResult, AgentsReport, CheckStatus, SignerView } from '../lib/agentChecks.js';
import { describeError } from '../lib/errors.js';
import { formatUtc, shortHex } from '../lib/format.js';
import { useServices } from '../services.js';

/**
 * Checks OpenTab's agents: the server's reads and this browser's node reads in parallel, then the
 * CLI's checks (lib/agentChecks.ts, loaded on demand).
 */
export function useOpenTabAgents() {
  const services = useServices();
  return useAsync(async () => {
    const lib = await import('../lib/agentChecks.js');
    const server = services.agentReads().then(
      (reads) => ({ ok: true as const, reads }),
      (e: unknown) => ({ ok: false as const, reason: describeError(e).title }),
    );
    return lib.checkOpenTabAgents({ node: services.registry, nodeUrl: services.config.nodeUrl, server });
  }, [services]);
}

export const STATUS_CLASS: Readonly<Record<CheckStatus, string>> = { ok: 'status-ok', bad: 'status-bad', unchecked: 'status-warn' };
export const STATUS_ICON: Readonly<Record<CheckStatus, string>> = { ok: '✓', bad: '✗', unchecked: '!' };
/** An agent's verdict in words, after its icon. */
export const VERDICT_TEXT: Readonly<Record<CheckStatus, string>> = { ok: 'passes the six checks', bad: 'fails a check', unchecked: 'not checked in full' };

/**
 * One line for all the agents. A pass is a pass of this browser's own registry read: when some
 * records are the server's read instead (this browser could not read the node for them), the line
 * says so with "!", never a bare ✓.
 */
export function agentsSummary(report: AgentsReport): { readonly status: CheckStatus; readonly text: string } {
  const n = report.agents.length;
  const bad = report.agents.filter((a) => a.verdict === 'bad').length;
  const unchecked = report.agents.filter((a) => a.verdict === 'unchecked').length;
  const fromServer = report.agents.filter((a) => a.chainSource === 'server').length;
  if (bad > 0) return { status: 'bad', text: `✗ ${bad} of ${n} agents fail a check.` };
  if (unchecked > 0) return { status: 'unchecked', text: `! ${unchecked} of ${n} agents could not be checked in full; none fails a check.` };
  if (fromServer > 0) {
    return {
      status: 'unchecked',
      text: `! All ${n} agents pass the six checks, but this browser could not read the node for ${fromServer} of them: ${fromServer === 1 ? 'its registry record is' : 'their registry records are'} the server’s read.`,
    };
  }
  return { status: 'ok', text: `✓ All ${n} agents pass the six checks of opentab verify agents.` };
}

/**
 * Where the reads came from: this browser's node read (and how many agents fell back to the
 * server's registry read, one by one, when this browser's read of them failed) and the server's
 * reads.
 */
export function AgentSources({ report }: { report: AgentsReport }) {
  const { config } = useServices();
  const n = report.agents.length;
  const fallback = report.agents.filter((a) => a.chainSource === 'server').length;
  const changed = report.agents.filter((a) => a.registryChanged).length;
  const unread = report.agents.filter((a) => a.chainSource === null && !a.registryChanged).length;
  return (
    <ul className="small" data-testid="agents-sources">
      <li data-testid="agents-sources-node">
        {report.node.ok ? (
          <>
            Registry records read from the node in this browser (<span className="mono wrap">{config.nodeUrl}</span>), every agent at
            its last finalized block <span className="mono" title={report.node.block}>{shortHex(report.node.block)}</span>, after both
            registries’ module refs were checked against their pins.
            {fallback === 0 ? null : (
              <span className="status-warn">
                {' '}
                ! For {fallback} of {n} agents this browser’s node read failed, so the server’s registry read is used for {fallback === 1 ? 'it' : 'them'}, and
                {fallback === 1 ? ' its' : ' their'} checks say so.
              </span>
            )}
            {changed === 0 ? null : (
              <span className="status-bad">
                {' '}
                ✗ A registry runs another module than its pin, so this browser trusts none of its records: the registry check fails for{' '}
                {changed} of {n} agents.
              </span>
            )}
            {unread === 0 ? null : (
              <span className="status-warn">
                {' '}
                ! {unread} of {n} agents could not be read from the node, here or by the server.
              </span>
            )}
          </>
        ) : (
          <span className="status-warn">! This browser could not read the node ({report.node.reason}); the server’s registry reads are shown instead, and labelled so.</span>
        )}
      </li>
      <li>
        {report.server.ok ? (
          <>
            Cards, the CIS-8 registrations of their signing keys and the hosted check-badge’s verdicts read by this site’s server at{' '}
            {formatUtc(report.server.readAt)}, with the CLI’s own reads. A card can be on any origin an agent_uri names, so the server
            fetches it with the CLI’s SSRF-safe fetch; this page’s Content Security Policy lets it connect only to this site’s services
            and the node. The CLI’s CIS-8 and check-badge reads run on Node.js only, so the page uses the server’s for now. This browser hashes
            the card bytes against its own registry read and verifies the signature itself; it applies the binding rules to the
            server’s CIS-8 registrations and shows the server’s hosted verdict, taking both on the server’s word.
          </>
        ) : (
          <span className="status-warn">! This site’s server did not answer ({report.server.reason}): the card, its signature and the hosted check-badge are not checked.</span>
        )}
      </li>
    </ul>
  );
}

function SignerLine({ signer, owner }: { signer: SignerView; owner: string | null }) {
  const binding = !signer.bindingRead
    ? 'CIS-8 registration not read'
    : signer.registration === null
      ? 'no CIS-8 registration'
      : `${signer.registration.status} in CIS-8 <12801,0>, bound to ${signer.registration.owner === owner ? 'the agent’s owner' : signer.registration.owner}`;
  return (
    <span className="small" data-testid="agent-signer">
      Signer: <span className="mono">{signer.namespace}</span> {signer.keyType} key{' '}
      <span className="mono wrap" title={signer.kid}>
        {signer.publicKey}
      </span>
      ; {binding}.
    </span>
  );
}

/** The signer of the agent's card, its key and its CIS-8 binding. */
export function Signer({ result }: { result: AgentResult }) {
  if (result.signer === null) return null;
  return <SignerLine signer={result.signer} owner={result.view?.ownerAccount ?? null} />;
}

function CheckItem({ check, result }: { check: AgentCheck; result: AgentResult }) {
  return (
    <li>
      <span className={STATUS_CLASS[check.status]}>
        {STATUS_ICON[check.status]} {check.name}
      </span>
      : {check.detail} <span className="muted small">({check.where})</span>
      {check.key === 'signature' && result.signer !== null ? (
        <>
          <br />
          <Signer result={result} />
        </>
      ) : null}
    </li>
  );
}

/** The six checks of one agent, each with its verdict, detail and where it was read. */
export function AgentCheckList({ result }: { result: AgentResult }) {
  return (
    <ul className="agent-checks" data-testid={`agent-checks-${result.agent.tokenId}`}>
      {result.checks.map((c) => (
        <CheckItem key={c.name} check={c} result={result} />
      ))}
    </ul>
  );
}

/** One of an agent's six checks, by key. */
export function checkOf(result: AgentResult, key: AgentCheck['key']): AgentCheck | undefined {
  return result.checks.find((c) => c.key === key);
}

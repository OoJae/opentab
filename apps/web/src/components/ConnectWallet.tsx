/** The wallet connection control shared by the consent and onboarding pages. */
import type { ConnectState } from '../wallet/useOwnerWallet.js';
import { ErrorNotice, Progress } from './ui.js';

export function ConnectWallet({ state, onConnect, disabled = false }: { state: ConnectState; onConnect: () => void; disabled?: boolean }) {
  if (state.status === 'done') {
    return (
      <p className="connected">
        Connected: <span className="mono">{state.account}</span>
      </p>
    );
  }
  return (
    <div className="connect">
      <button type="button" className="button button-primary" onClick={onConnect} disabled={disabled || state.status === 'running'}>
        Connect Browser Wallet
      </button>
      {state.status === 'running' ? <Progress>Waiting for Browser Wallet…</Progress> : null}
      {state.status === 'error' ? <ErrorNotice error={state.error} /> : null}
    </div>
  );
}

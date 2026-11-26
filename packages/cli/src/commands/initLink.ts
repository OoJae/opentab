/**
 * The onboarding companion link `opentab init` prints when a step waits for the owner's signature:
 * `<web>/init#p=<base64url InitRequestV1>` (apps/web/src/lib/initPayload.ts, apps/web/README.md
 * "Hand-over formats"). The page decodes the unsigned call, shows what it signs, and asks Browser
 * Wallet to send it from the owner. The request is in the fragment, so it never reaches a server.
 *
 * This module depends on nothing but its input shapes, so the web app's tests can build a link with
 * it and check that the page accepts it.
 */

/** The unsigned owner call a step waits for (@opentab/onboard's `UnsignedPayload`). */
export interface CompanionPayload {
  readonly kind: 'UpdateContract';
  readonly sender: string;
  readonly contract: { readonly index: string; readonly subindex: string };
  readonly receiveName: string;
  readonly amountMicroCcd: string;
  readonly parameterHex: string;
  readonly maxContractExecutionEnergy: string;
}

export interface CompanionStep {
  readonly role: 'buyer' | 'seller';
  /** The agent's token id once it is registered. */
  readonly agent: string | null;
  /** What the page calls the step, e.g. "Register the agent". */
  readonly label: string;
  readonly payload: CompanionPayload;
}

/** The page's label for each onboarding call, by receive name. */
const LABELS: Readonly<Record<string, string>> = {
  'CIS-8004.register': 'Register the agent in the CIS-8004 registry',
  'CIS-8004.setAgentWallet': 'Set the agent wallet (with the wallet’s proof)',
  'CIS-8.registerExternalKey': 'Bind the session key in CIS-8',
  'CIS-8004.setAgentURI': 'Pin the badged card',
  'tab_bureau.registerSeller': 'Register as a seller in tab_bureau',
};

/** The label `opentab init` gives a call on the companion page. */
export function companionLabel(receiveName: string): string {
  return LABELS[receiveName] ?? receiveName;
}

/**
 * The companion page link for one waiting step. Refuses a payload the page would refuse anyway:
 * attached CCD (no onboarding call attaches any) or a role the page does not onboard.
 */
export function companionUrl(webUrl: string, step: CompanionStep): string {
  if (step.payload.amountMicroCcd !== '0') throw new Error('an onboarding call never attaches CCD');
  const request = {
    v: 1,
    network: 'testnet',
    role: step.role,
    sender: step.payload.sender,
    ...(step.agent === null ? {} : { agent: step.agent }),
    steps: [
      {
        kind: 'update',
        label: step.label,
        contract: { index: step.payload.contract.index, subindex: step.payload.contract.subindex },
        receiveName: step.payload.receiveName,
        maxEnergy: step.payload.maxContractExecutionEnergy,
        parameter: step.payload.parameterHex.toLowerCase(),
      },
    ],
  };
  const fragment = Buffer.from(JSON.stringify(request), 'utf8').toString('base64url');
  return `${webUrl.replace(/\/+$/, '')}/init#p=${fragment}`;
}

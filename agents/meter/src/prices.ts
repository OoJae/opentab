/**
 * Meter's prices and catalog.
 *
 * {@link METER_PRICES} is the table tab-gate serves (`PRICES`: `"[METHOD ]PATH"` → microCCD, a
 * trailing `*` is a prefix). It is the same table the seller policy's `price_schedule_hash` was
 * computed from at registration, so it must not change without re-registering the policy.
 */

/** microCCD in one CCD. */
export const CCD = 1_000_000n;

/**
 * microCCD per data call: 0.005 CCD. A full Scout report (every Active agent's record and wallet
 * history, every owner's keys: about 2,650 calls) then fits one 20 CCD tab cycle. It was 1 CCD until
 * 25 Nov 2026.
 */
export const DATA_CALL_MICROCCD = CCD / 200n;

/** tab-gate's `PRICES` for Meter. Every GET under /v1 is 0.005 CCD; `ask` (a model call) is 3 CCD. */
export const METER_PRICES: Readonly<Record<string, string>> = Object.freeze({
  'GET /v1/*': DATA_CALL_MICROCCD.toString(),
  'POST /v1/ask': (3n * CCD).toString(),
});

/** {@link METER_PRICES} as the JSON value of tab-gate's `PRICES` variable. */
export function meterPricesJson(): string {
  return JSON.stringify(METER_PRICES);
}

/**
 * tab-gate's `EXACT_PRICE_MICROCCD` for Meter: what one x402 `exact` CCD payment costs on any paid
 * route (tab-gate has one exact price for all of them), for a buyer without a tab. 30 CCD:
 *
 * - at least €0.05 (spec §4, tab-gate's `EXACT_FLOOR_MICRO_EUR`), so the sponsored transfer's fee
 *   (about €0.013, paid by the facilitator's sponsor) stays a small share of the payment. At the
 *   testnet chain's `microGTUPerEuro` on 6 Dec 2026 (525.74 CCD per EUR) that is 26.29 CCD; 30 CCD
 *   stays above it while the rate is under 600 CCD per EUR (it was 418.37 on 25 Nov and 462 on
 *   4 Nov; the 25 CCD it was until 6 Dec held only up to 500). tab-gate warns at start when the
 *   price is under the floor at the current rate;
 * - at most 30 CCD, the most one exact payment may cost by default in @opentab/client
 *   (`DEFAULT_MAX_EXACT_AMOUNT`) and in Scout (`MAX_EXACT_MICROCCD`), so default buyers can pay it.
 *
 * A tab call costs 0.005 CCD: exact pays for a one-off call, a tab for volume. Exact prices are not
 * in the seller policy's `price_schedule_hash`, so this changes without registering again.
 */
export const METER_EXACT_PRICE_MICROCCD = 30n * CCD;

export interface CatalogEndpoint {
  readonly method: 'GET' | 'POST';
  /** Path template; `:name` marks a path parameter. */
  readonly path: string;
  /** microCCD per call on a tab, as a decimal string; null for free routes. */
  readonly priceMicroCcd: string | null;
  /**
   * `tab`: paid by a ccd-tab/v1 voucher at `priceMicroCcd`, or by one x402 exact payment of the
   * catalog's `exact.priceMicroCcd`; `free`: no payment.
   */
  readonly payment: 'tab' | 'free';
  readonly query?: readonly string[];
  readonly description: string;
}

/** Every route Meter serves, with its price. */
export const METER_ENDPOINTS: readonly CatalogEndpoint[] = Object.freeze([
  { method: 'GET', path: '/v1/catalog', priceMicroCcd: null, payment: 'free', description: 'This catalog.' },
  {
    method: 'GET',
    path: '/v1/agents',
    priceMicroCcd: '5000',
    payment: 'tab',
    query: ['status', 'owner', 'limit', 'cursor'],
    description: 'CIS-8004 agents, newest first: Active lists and lists by owner, with cached badge results.',
  },
  {
    method: 'GET',
    path: '/v1/agents/:token',
    priceMicroCcd: '5000',
    payment: 'tab',
    description:
      'One agent with its decoded CIS-8004 and CIS-2 history and its CIS-8 keys. When the index cannot answer, the current registry record alone (source "registry", no history or keys), not charged.',
  },
  { method: 'GET', path: '/v1/agents/:token/wallet-history', priceMicroCcd: '5000', payment: 'tab', description: 'Every agentWallet the agent has had.' },
  {
    method: 'GET',
    path: '/v1/agents/:token/badge',
    priceMicroCcd: '5000',
    payment: 'tab',
    description: 'The cached badge result: local recomputation from the chain and the card, and the last hosted check-badge.',
  },
  {
    method: 'GET',
    path: '/v1/cis8/keys',
    priceMicroCcd: '5000',
    payment: 'tab',
    query: ['owner', 'namespace', 'status', 'limit', 'cursor'],
    description: 'CIS-8 external keys by owner and namespace.',
  },
  {
    method: 'GET',
    path: '/v1/cis8/keys/:namespace/:keyId',
    priceMicroCcd: '5000',
    payment: 'tab',
    query: ['keyType'],
    description: 'One exact ExternalKeyId (keyType defaults to ed25519).',
  },
  {
    method: 'GET',
    path: '/v1/check',
    priceMicroCcd: '5000',
    payment: 'tab',
    query: ['token', 'payTo'],
    description: 'Per-payment check: the agent is Active, payTo is its agentWallet and not its owner, its badge is valid, and its owner account is not flagged in the bureau.',
  },
  {
    method: 'POST',
    path: '/v1/ask',
    priceMicroCcd: '3000000',
    payment: 'tab',
    description:
      'A question in plain language, turned into one of the queries above and answered from the index. Refused or unanswerable questions, and answers that are a registry-only agent record, are not charged.',
  },
] satisfies CatalogEndpoint[]);

export interface Catalog {
  readonly name: 'Meter';
  readonly asset: 'CCD';
  readonly unit: 'microCCD';
  /** Where the paid routes, the terms and the handshake are served. */
  readonly baseUrl: string;
  readonly termsUrl: string;
  readonly handshakeUrl: string;
  /** The one-off alternative to a tab, the same price on every `tab` route. */
  readonly exact: { readonly scheme: 'exact'; readonly priceMicroCcd: string; readonly description: string };
  readonly endpoints: readonly CatalogEndpoint[];
}

/** The free catalog for buyers and agents choosing what to buy. */
export function meterCatalog(publicBaseUrl: string): Catalog {
  const base = publicBaseUrl.replace(/\/+$/, '');
  return {
    name: 'Meter',
    asset: 'CCD',
    unit: 'microCCD',
    baseUrl: base,
    termsUrl: `${base}/.well-known/ccd-tab/terms`,
    handshakeUrl: `${base}/.well-known/ccd-tab/handshake`,
    exact: {
      scheme: 'exact',
      priceMicroCcd: METER_EXACT_PRICE_MICROCCD.toString(),
      description:
        'Without a tab, any paid route takes one x402 exact CCD payment per call at this price, to the agentWallet the 402 names, its fee sponsored by the facilitator. It is settled only for an answer below 400, and not for a registry-only agent record.',
    },
    endpoints: METER_ENDPOINTS,
  };
}

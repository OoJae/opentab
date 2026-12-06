/**
 * Notary's prices and catalog.
 *
 * - The detailed lint is sold on tabs through tab-gate: {@link NOTARY_PRICES} is its `PRICES` (the
 *   table the seller policy's `price_schedule_hash` was registered with). One call is one check.
 * - The repair API is sold only as a one-off x402 `exact` payment of {@link REPAIR_PRICE_MICROCCD}
 *   (tab-gate has one exact price for all routes and accepts vouchers on every priced route, so
 *   Notary serves this route itself with @x402/core's resource server and our facilitator).
 * - Lint, rules, recheck and the catalog are free.
 */

/** microCCD in one CCD. */
export const CCD = 1_000_000n;

/** tab-gate's `PRICES` for Notary. */
export const NOTARY_PRICES: Readonly<Record<string, string>> = Object.freeze({ 'POST /v1/lint/bulk': (2n * CCD).toString() });

/**
 * The repair API's exact price: 30 CCD. An x402 exact accept asks at least the €0.05 equivalent
 * (spec §4): at the testnet chain's `microGTUPerEuro` on 6 Dec 2026 (525.74 CCD per EUR) that is
 * 26.29 CCD, so the 25 CCD it was (from 25 Nov, when the floor was 20.92 CCD) had fallen under it;
 * 30 CCD holds up to 600 CCD per EUR. It is also the most an exact payment may cost by default in
 * @opentab/client, so default buyers can pay. Not in the seller policy's `price_schedule_hash`
 * (tab prices only).
 */
export const REPAIR_PRICE_MICROCCD = 30n * CCD;

/** {@link NOTARY_PRICES} as the JSON value of tab-gate's `PRICES` variable. */
export function notaryPricesJson(): string {
  return JSON.stringify(NOTARY_PRICES);
}

export interface CatalogEndpoint {
  readonly method: 'GET' | 'POST';
  readonly path: string;
  readonly priceMicroCcd: string | null;
  /** `free`, `tab` (a ccd-tab/v1 voucher through tab-gate) or `exact` (one x402 exact CCD payment). */
  readonly payment: 'free' | 'tab' | 'exact';
  readonly description: string;
}

export const NOTARY_ENDPOINTS: readonly CatalogEndpoint[] = Object.freeze([
  { method: 'GET', path: '/v1/catalog', priceMicroCcd: null, payment: 'free', description: 'This catalog.' },
  { method: 'GET', path: '/v1/rules', priceMicroCcd: null, payment: 'free', description: 'Every lint rule: id, severity and what it checks.' },
  { method: 'POST', path: '/v1/lint', priceMicroCcd: null, payment: 'free', description: 'Pass or fail and the failed rule ids, for { token } (the registered card) or { card } (a draft), or both.' },
  { method: 'POST', path: '/v1/lint/bulk', priceMicroCcd: '2000000', payment: 'tab', description: 'The detailed lint of one card: every rule with its status, message and the fields it concerns. One check per call.' },
  {
    method: 'POST',
    path: '/v1/repair',
    priceMicroCcd: REPAIR_PRICE_MICROCCD.toString(),
    payment: 'exact',
    description: 'A repaired card: field diff, exact bytes and SHA-256, hosting steps and the setAgentURI parameter for the owner to sign. Hosts are never changed. Charged only when a repair is delivered.',
  },
  { method: 'POST', path: '/v1/recheck/:token', priceMicroCcd: null, payment: 'free', description: 'Lint the registered card again and ask the hosted check-badge, after the owner has signed setAgentURI.' },
] satisfies CatalogEndpoint[]);

export interface Catalog {
  readonly name: 'Notary';
  readonly asset: 'CCD';
  readonly unit: 'microCCD';
  readonly baseUrl: string;
  readonly termsUrl: string;
  readonly handshakeUrl: string;
  readonly endpoints: readonly CatalogEndpoint[];
}

export function notaryCatalog(publicBaseUrl: string): Catalog {
  const base = publicBaseUrl.replace(/\/+$/, '');
  return {
    name: 'Notary',
    asset: 'CCD',
    unit: 'microCCD',
    baseUrl: base,
    termsUrl: `${base}/.well-known/ccd-tab/terms`,
    handshakeUrl: `${base}/.well-known/ccd-tab/handshake`,
    endpoints: NOTARY_ENDPOINTS,
  };
}

/**
 * @opentab/tab-gate: a reverse proxy that puts any HTTP API on OpenTab tabs. `createTabGate` builds
 * the Hono app over its ports; `main.ts` wires the testnet adapters and keyd.
 */
export { createTabGate, type TabGate, type TabGateConfig, type TabGateDeps, type TabGateMode } from './app.js';
export { loadEnv, type TabGateEnv } from './config.js';
export {
  DEFAULT_EXACT_MAX_RESPONSE_BYTES,
  type ExactLog,
  type ExactOffer,
  exactPayload,
  exactPayment,
  ExactPaymentLog,
  exactPaymentId,
  exactRequirement,
} from './exact.js';
export { Metrics } from './metrics.js';
export { maxPrice, parsePrices, type PriceRule, priceOf } from './prices.js';
export { forward, INTERNAL_PAID_HEADER, PAYMENT_HEADERS, type ProxyOptions, upstreamUrl } from './proxy.js';
export { TERMS_PATH, termsDocument, type TermsDocument, type TermsInput } from './terms.js';

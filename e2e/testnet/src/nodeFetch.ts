/**
 * Imported first by a runner that reads response headers from Node's built-in fetch over https
 * (notary-repair.ts: x402's PAYMENT-REQUIRED and PAYMENT-RESPONSE).
 *
 * Importing undici, which @opentab/registry's safeFetch does, installs undici's own Agent as the
 * process-wide dispatcher when none is set yet (`Symbol.for('undici.globalDispatcher.2')`), and
 * Node's built-in fetch uses that global too. Node 26.0.0 bundles undici 8.0.2 and the workspace
 * pins 8.12.4; on that Agent, Node's fetch answered every https request with no headers at all
 * (measured 26 Nov 2026 against notary.useopentab.com and example.com; plain http to 127.0.0.1 kept
 * them). Creating a Headers object loads Node's fetch, which installs its own dispatcher first, and
 * undici's import then leaves it alone. ES modules evaluate their imports in order, so this module
 * must be the entry script's first import.
 */
void new Headers();

export {};

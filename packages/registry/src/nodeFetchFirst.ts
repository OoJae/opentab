/**
 * Loads Node's built-in fetch before undici: safeFetch.ts imports this module first.
 *
 * Importing undici installs undici's own Agent as the process-wide dispatcher when none is set yet
 * (`Symbol.for('undici.globalDispatcher.2')`), and Node's built-in fetch uses that global too. Node
 * 26.0.0 bundles undici 8.0.2 and the workspace pins 8.12.4; on the 8.12.4 Agent, Node's fetch
 * answers every https request with no headers at all (measured 26 Nov 2026: 0 headers instead of
 * 16 from app.useopentab.com/healthz; plain http kept them). So every process that imported
 * @opentab/registry before its first fetch lost the headers of its https fetches (x402's
 * PAYMENT-REQUIRED and PAYMENT-RESPONSE, a seller's receipt) unless something had touched fetch
 * first. Creating a Headers object loads Node's fetch, which installs its own dispatcher, and
 * undici's import then leaves it alone. ES modules evaluate imports in order, so this runs before
 * undici wherever registry is imported as modules (tsx, Node, vitest). safeFetch passes its own
 * Agent to every request and never uses the global one.
 *
 * Not in a bundle that inlines this module and keeps `undici` external: there the chunk's
 * `import "undici"` runs before its inlined body, this guard included. The CLI's bundle imports this
 * module (`@opentab/registry/nodeFetchFirst`) first from its entry, so it runs before any chunk
 * loads undici (packages/cli/src/bin.ts, build/build.test.ts). A bundled entry of its own must do
 * the same.
 */
void new Headers();

export {};

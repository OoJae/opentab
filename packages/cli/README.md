# @useopentab/cli

The OpenTab command line, for Concordium **testnet**.

- **The verify kit** (`opentab verify …`) re-checks OpenTab transactions, credit lines, tabs,
  settlements, receipt logs and whole evidence bundles from public chain data and signed bytes,
  decoded with `@opentab/codec`. Nothing is taken on trust: the indexer, when configured, only
  locates transaction hashes. See [docs/verify-kit.md](https://github.com/OoJae/opentab/blob/main/docs/verify-kit.md).
- `opentab init` onboards an agent wallet-first through `@opentab/onboard`.
- `opentab line`, `opentab tab`, `opentab notary repair` and `opentab gate up`.

Every command prints a report (`PASS`/`FAIL` per check, then facts); `--json` prints it as JSON.
Exit codes: `0` passed, `1` a check failed or an error, `2` usage, `3` run again (`init` is waiting
for a signature or for the card to be hosted).

## Install

Published on npm as `@useopentab/cli`. Run it with `npx`, or install it globally
(`npm i -g @useopentab/cli`) and use the command `opentab`:

```sh
npx @useopentab/cli verify demo --bundle <path-or-url of an opentab-evidence/v1 bundle>
npx @useopentab/cli verify tx <hash>
npx @useopentab/cli --help
```

It needs Node.js 22.19 or later (the floor of its dependency `undici` 8). The package is one
JavaScript file, `dist/bin.js`: the OpenTab workspace packages it uses are bundled into it, and npm
installs the third-party packages (`@concordium/web-sdk` and ten others) at the exact versions the
repository's tests ran with. Most of the install is `@concordium/web-sdk` and its Rust bindings
(about 375 MB of `node_modules` in total, LOCAL, 20 Nov 2026). It is a command line only: the
published package exports no library entry points.

## Commands

| Command | What it does |
|---|---|
| `verify tx <hash>` | Decodes any transaction (calls, events, transfers, anchors) and runs the checks of its kind (inferred from the entrypoint; a DRP-1 anchor, `"OTDRP1" ‖ root` from the anchor account, is `anchorDRP`) |
| `verify settlement <txHash>` | settleTab on this bureau; close signed by the line key; `TabSettled`; attached = total − settled before; exactly one transfer of that amount to the tab's snapshot seller wallet; bureau balance 0 after the block; `acked` matches the CloseAck signature |
| `verify line <id> [--tx <openLine>]` | `LineOpened` commitment = H(terms_hash ‖ H(attestation)); terms pin the session key; attestation signed by an allow-listed attestor (CI attestor flagged); CCDVRA/CCDVAA anchors are RegisterData from the anchor account, decode, and precede the line (a line attested by the flagged CI attestor that names no anchors, both hashes zero, is reported as "no anchored identity proof" instead); lineOf matches |
| `verify tab <id> [--tx <openTab>] [--settlement <hash>]…` | `TabOpened`; agreement hash = tab's; buyer and seller signatures; tabOf matches the agreement; then each settlement |
| `verify receipts <file> [--offline]` | Every voucher (buyer key) and receipt (seller key) signature; receipt answers its voucher; charged ≤ max_price; cumulative arithmetic; per-lane seq 1, 2, 3…, ack and `prev_receipt_hash` chain; request/response hashes; on chain: the keys are the line's and the tab's, settled lanes are covered |
| `verify demo [--bundle <path-or-url>] [--timeout <s>]` | All of the above for every item of an evidence bundle (default `<PUBLIC_BASE_URL>/evidence/latest.json`), 8 at a time, within `--timeout` (default 60 s) from the command's start, node retries included (below). A bundle can also expect an on-chain rejection (`expect.rejectCode`: failed, rejected by that entrypoint with that code; for a `Flagged` openLine, the owner flagged at the block before), a ladder step or none (`expect.capStepped`) and a DRP-1 anchor's root (`expect.drpRoot`); see [docs/verify-kit.md](https://github.com/OoJae/opentab/blob/main/docs/verify-kit.md) |
| `init --role buyer\|seller …` | Register, setAgentWallet (raw proof), CIS-8 session key, badge, then registerSeller or the consent URL. Checks the owner's balance and prompts for the faucet before any transaction, then asks for confirmation (`--yes` skips the prompts and fails when unfunded). Key-file mode with `--owner-key`/`--wallet-key`; without `--owner-key` it prints unsigned payloads, and `--step <s> --tx <hash>` (or `--wallet-signature <hex>`) resumes |
| `line open --token --owner --session-key` | Prints the web consent URL (`<PUBLIC_BASE_URL>/line/<token>#p=<LineProposalV1>`, default terms 100 CCD line, 25 CCD per seller, 1-day cycle, valid 30 days); the owner signs openLine in Browser Wallet there |
| `line status <id>` | lineOf and the standing of its key |
| `line close <id> --owner <acct> [--owner-key <export>]` | closeLine from the owner (key file), or the unsigned payload |
| `tab status <id>` | tabOf: status, totals, cycle, lanes |
| `tab settle <id> --url <seller> --wallet-key <export> --key <keyd buyer key>` | Resyncs lanes from the seller (`GET /tab/:id`), signs the close through keyd, collects the CloseAck and sends one sponsored settleTab through the facilitator (`@opentab/client`) |
| `notary repair <badge> [--host-at <url>] [--out <file>]` | Calls Notary's `POST /v1/repair {token, hostAt?}` and re-checks the answer: bytes hash to the stated SHA-256, A2A v1.0, badge valid for the on-chain owner and agent wallet; prints the field diff, what could not be fixed, the hosting steps and the setAgentURI parameter. The repair is an x402 exact payment: a 402 is reported with its price |
| `gate up --seller-token --upstream [--public-url] [--prices] [--mode]` | Prints the tab-gate env file and `docker run` line (no secrets) |

## Configuration (environment)

| Variable | Default | Used by |
|---|---|---|
| `OPENTAB_GRPC_HOST` / `OPENTAB_GRPC_PORT` | `grpc.testnet.concordium.com` / `20000` (TLS) | all chain reads |
| `OPENTAB_BUREAU` | `13064,0` | everything |
| `OPENTAB_ANCHOR_ACCOUNT` | ANCHOR from docs/provenance.md | `verify line`, CCDVRA/CCDVAA anchors |
| `OPENTAB_DRP_ANCHOR_ACCOUNTS` | ANCHOR_DRP,ANCHOR (comma-separated) | DRP-1 anchors (`anchorDRP`) |
| `INDEXER_URL` | none | `verify line`/`tab` without `--tx` (locator only, read with @opentab/indexer-client) |
| `PUBLIC_BASE_URL` | none | `verify demo` default bundle, `line open`, `init` defaults |
| `NOTARY_URL` | none | `notary repair` |
| `FACILITATOR_URL` | none | `tab settle`, `gate up` |
| `KEYD_SOCKET` | `~/.opentab/run/keyd.sock` | `tab settle`, `gate up` |
| `KEYD_KEY_DIR` | `~/.opentab/keyd` | `init` (session keys) |

URLs must be https (http only for localhost). No domain is built in.

## When the node is busy (`verify …`)

The public testnet node rate-limits (HTTP 429) and has slow spells (deadline exceeded, "Waiting for
LB pick"). Every chain read of the verify kit (`src/verify/grpc.ts`, with `retryRead` from
`@opentab/registry`) asks again after such an error, and only then:

- retried: `UNAVAILABLE` (HTTP 429, 502, 503, 504), `DEADLINE_EXCEEDED`, `RESOURCE_EXHAUSTED`, a
  dropped or refused connection; never an answer (`NOT_FOUND` is an absent transaction, a failed
  view or check fails at once);
- waits of 0.25–0.5 s doubling up to 4–8 s, random within each range; at most 12 attempts and 60 s
  per read;
- `verify demo` has one deadline, `--timeout` seconds from the command's start: no wait goes past
  it, a read still waiting is abandoned, items not started are "not checked", so the command ends
  by then. The report shows `node reads retried: N` when there were retries;
- when retries run out: `opentab: node_unavailable: <read>: gave up after 12 attempts in 50.1 s; last
  error: Received HTTP status code 429 (UNAVAILABLE)` (exit 1). The kit only reads; run it again.

LOCAL, 20 Nov 2026 (laptop, public node, read-only): 8 consecutive `verify demo --bundle
e2e/runs/<id>.json` runs over the four recorded bundles all passed in 3.8–26.6 s (as the report
measures it); three of them retried 36–68 reads. Details: [docs/verify-kit.md](https://github.com/OoJae/opentab/blob/main/docs/verify-kit.md#when-the-node-is-busy).

## Run

```sh
pnpm --dir packages/cli opentab verify tx <hash>          # tsx src/bin.ts
rtk proxy pnpm --dir packages/cli exec vitest run
LIVE=1 rtk proxy pnpm --dir packages/cli exec vitest run test/live.test.ts   # read-only testnet
pnpm --dir packages/cli typecheck
```

## Build and publish

```sh
rtk proxy pnpm --dir packages/cli build      # dist/bin.js (tsx build/run.ts); `prepack` runs it too
pnpm --dir packages/cli publish              # prepublishOnly: build, then every test of this package
```

`build/build.ts` bundles `src/bin.ts` with esbuild (already in the lockfile through tsx and Vite)
into `dist/bin.js`, with a `#!/usr/bin/env node` line, no source map and no minification. Each
`@opentab/*` package is bundled. Every other package stays an import. The build fails unless:

- `dependencies` lists exactly the packages the bundle imports;
- each of them is pinned to the version the workspace resolves;
- the output holds no absolute path of the machine that built it.

`build/build.test.ts` builds the bundle and runs it with plain `node`, so it resolves its imports
only from this package's own dependencies.

In this repository the package's `exports` point at the TypeScript source, for the workspace
(`e2e/*`, `apps/web`). `publishConfig.exports` replaces them with `./package.json` only, and pnpm
replaces the `workspace:` ranges of the bundled `@opentab/*` devDependencies. Only `pnpm publish`
or `pnpm pack` does both, so `prepublishOnly` refuses `npm publish` in this directory. To publish
with npm, pack with pnpm first: `pnpm pack`, then `npm publish opentab-0.1.0.tgz`. `npm pack` also
yields a working CLI, but its manifest keeps the development `exports`.

A fresh checkout prints `Failed to create bin … packages/cli/dist/bin.js` warnings during
`pnpm install` for the workspace packages that depend on `opentab`, because `dist/` is built and
not committed. They are harmless. In development, run the source with
`pnpm --dir packages/cli opentab …`.

## Mocked vs live

Unit tests build a fully signed history (seller, line with attestation and anchors, tab, settlement,
receipts on two lanes, a default report) with the codec and real ed25519 signatures, served by a fake
chain, and tamper with it to hit every failing check. `test/expectations.test.ts` adds an openLine
refused with `Flagged`, settlements with and without `CapStepped`, and a DRP-1 anchor, each with the
ways it can fail. An injected flaky node client (HTTP 429,
deadline exceeded, NOT_FOUND, a failed view) tests the retries, the final `node_unavailable` error
and the `verify demo` deadline. `init` runs end to end against the onboarding
fake node with real key files. The `LIVE=1` test (read-only) checks that the live `<13064,0>` config
view equals `docs/deployments/testnet.json` and that `verify tx` passes the S1/S2 spike transactions.

## Needs testnet accounts, services or the domain

- `verify demo` with no `--bundle` needs `PUBLIC_BASE_URL` serving `/evidence/latest.json` (the web
  app serves the newest hosted record of `e2e/runs` there, else the newest golden-path default record). The bundle schema is also exported as
  `opentab/bundle` (codec and zod only) inside this repository, which the web app's `/verify` page uses.
- `verify line`/`tab` without `--tx` need the indexer (`INDEXER_URL`).
- `tab settle` needs a live tab, keyd serving the line key, the buyer wallet's key export and the
  facilitator; `line close` and `init` need funded owners; `notary repair` needs the Notary API.

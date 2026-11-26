# @useopentab/cli

The OpenTab command line, for Concordium **testnet**.

- **The verify kit** (`opentab verify …`) re-checks OpenTab transactions, credit lines, tabs,
  settlements, receipt logs and whole evidence bundles from public chain data and signed bytes,
  decoded with `@opentab/codec`, and OpenTab's own agents in the Concordium Agent Registry. Nothing
  is taken on trust: the indexer, when configured, only locates transaction hashes. See
  [docs/verify-kit.md](https://github.com/OoJae/opentab/blob/main/docs/verify-kit.md).
- `opentab init` onboards an agent wallet-first through `@opentab/onboard`.
- `opentab line`, `opentab tab`, `opentab notary repair` and `opentab gate up`.

Every command prints a report (`PASS`/`FAIL` per check, then facts); `--json` prints it as JSON.
`init` marks a step that waits for someone `WAIT` (in JSON `ok: false` and `waiting: true`).
Exit codes: `0` passed, `1` a check failed or an error, `2` usage, `3` run again (`init` is waiting
for a signature or for the card to be hosted).

## Install

Published on npm as `@useopentab/cli`. Run it with `npx`, or install it globally
(`npm i -g @useopentab/cli`) and use the command `opentab`. No checkout, account or configuration
is needed to check OpenTab's public record:

```sh
npx @useopentab/cli verify demo      # the latest recorded run, https://app.useopentab.com/evidence/latest.json
npx @useopentab/cli verify agents    # OpenTab's seven agents in the testnet Agent Registry
npx @useopentab/cli verify demo --bundle <path-or-url of an opentab-evidence/v1 bundle>
npx @useopentab/cli verify tx <hash>
npx @useopentab/cli --help
```

`verify agents` and `verify demo` without `--bundle` are new in 0.1.1
([CHANGELOG.md](https://github.com/OoJae/opentab/blob/main/packages/cli/CHANGELOG.md)); 0.1.0 has
neither, so with it pass `verify demo --bundle https://app.useopentab.com/evidence/latest.json`.

To onboard an agent of your own (`init`), open its line and put an API on tabs, see "Build with
OpenTab" (`https://app.useopentab.com/build`) and the agentWallet guide
(`https://app.useopentab.com/guides/agent-wallet`).

`verify demo` with no argument downloads the evidence bundle of OpenTab's latest recorded run from
its web app and re-checks every transaction, line, tab, settlement and receipt log in it on chain.
The bundle only says what to look at: a bundle that claims something the chain does not show fails.
`OPENTAB_EVIDENCE_URL` (or `--bundle`) points it at another bundle.

`verify agents` checks each of OpenTab's seven production agents (Scout 1492, Meter 1494, Notary 1495,
Bureau 1496, and the STAGED demo agents Lapse-1 1497, Lapse-2 1498 and Lapse-3 1513; the list is
`agents` in [docs/deployments/testnet.json](https://github.com/OoJae/opentab/blob/main/docs/deployments/testnet.json),
built into the package): registered in the CIS-8004 registry `<12802,0>` and Active, its
agentWallet set and not its owner, the card served at its `agent_uri` hashing to the on-chain
`metadata_hash`, and the hosted check-badge
(`https://agent-registry-mcp.concordium.com/v1/check-badge/<badge>?network=testnet`) answering
`badge_valid: true`, and the card's signature, when it carries one (an A2A JWS by an ed25519 key,
spec §2.12), verifying with a key CIS-8 `<12801,0>` binds Active to the agent's owner (the kid names
the exact key id). An unsigned card is reported as `unsigned` and passes, and so does a card
signed only by keys outside CIS-8 (a stock A2A SDK's, reported as `unverifiable`, not checked),
unless the agent's entry says `cardSigned: true`. Exit code 0 means every check of every agent passed.

It needs Node.js 22.19 or later (the floor of its dependency `undici` 8). The package is bundled
JavaScript, `dist/bin.js` and the chunks each command loads when it runs: the OpenTab workspace
packages it uses are bundled into them, and npm installs the third-party packages (`@concordium/web-sdk` and ten others) at the exact versions the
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
| `verify demo [--bundle <path-or-url>] [--timeout <s>]` | All of the above for every item of an evidence bundle (default `OPENTAB_EVIDENCE_URL`, else `<PUBLIC_BASE_URL>/evidence/latest.json`, else `https://app.useopentab.com/evidence/latest.json`), 8 at a time, within `--timeout` (default 60 s) from the command's start, node retries included (below). A bundle can also expect an on-chain rejection (`expect.rejectCode`: failed, rejected by that entrypoint with that code; for a `Flagged` openLine, the owner flagged at the block before), a ladder step or none (`expect.capStepped`), a DRP-1 anchor's root (`expect.drpRoot`), an exact payment to an agent's registry agentWallet (`expect.payeeAgent`), and a setAgentURI's agent, URI, card hash and pinned badge (`agentToken`, `agentUri`, `metadataHash`, `badgeValid`); see [docs/verify-kit.md](https://github.com/OoJae/opentab/blob/main/docs/verify-kit.md) |
| `verify agents [--token <id>] [--timeout <s>]` | For each agent listed in `docs/deployments/testnet.json` (built in), or for the one agent `--token` names (any team's; not in 0.1.0): `agentOf` on the CIS-8004 registry `<12802,0>` (both registries' module refs checked against the pinned ones) finds it, Active; agentWallet set, not the owner and not an alias of it; the card at the on-chain `agent_uri` (SSRF-safe fetch, https only) hashes to the on-chain `metadata_hash`; the hosted check-badge answers `badge_valid: true`; a card signature, when present, verifies with a CIS-8 key the owner bound (`unsigned`, and `unverifiable` for signatures by keys outside CIS-8, pass unless the agent is listed with `cardSigned: true`). 3 agents at a time within `--timeout` (default 60 s) from the command's start; node reads, card fetches and check-badge requests are retried as below |
| `init --role buyer\|seller …` | Register, setAgentWallet (raw proof), CIS-8 session key, badge, then registerSeller or the consent URL. `--base-url` is where the cards will be served (a seller's: an origin with no path, the one tab-gate answers on). Checks the owner's balance (in CCD) and prompts for the faucet before any transaction; with `--owner-key` it then asks for confirmation (`--yes` skips the prompts and fails when unfunded). Key-file mode with `--owner-key`/`--wallet-key`. Without `--owner-key` it sends nothing: each owner call is printed as a link to the web app's onboarding companion (`<web>/init#p=…`), with the payload and the `--step <s> --tx <hash>` to resume with; without `--wallet-key`, the 162 bytes the agent wallet signs (then `--wallet-signature <hex>`). The plan file wins over the options: options naming another agent are refused (`plan_mismatch`). A finished seller is shown its `gate up` command, with `FACILITATOR_URL` and its price table |
| `line open --token --owner --session-key` | Prints the web consent URL (`<web>/line/<token>#p=<LineProposalV1>`, where `<web>` is `PUBLIC_BASE_URL`, else `https://app.useopentab.com`; default terms 100 CCD line, 25 CCD per seller, 1-day cycle, valid 30 days); the owner signs openLine in Browser Wallet there |
| `line status <id>` | lineOf and the standing of its key |
| `line close <id> --owner <acct> [--owner-key <export>]` | closeLine from the owner (key file), or the unsigned payload |
| `tab status <id>` | tabOf: status, totals, cycle, lanes |
| `tab settle <id> --url <seller> --wallet-key <export> --key <keyd buyer key>` | Resyncs lanes from the seller (`GET /tab/:id`), signs the close through keyd, collects the CloseAck and sends one sponsored settleTab through the facilitator (`@opentab/client`) |
| `notary repair <badge> [--host-at <url>] [--out <file>]` | Calls Notary's `POST /v1/repair {token, hostAt?}` and re-checks the answer: bytes hash to the stated SHA-256, A2A v1.0, badge valid for the on-chain owner and agent wallet; prints the field diff, what could not be fixed, the hosting steps and the setAgentURI parameter. The repair is an x402 exact payment: a 402 is reported with its price |
| `gate up --seller-token --upstream [--public-url] [--key] [--prices] [--mode]` | Prints the tab-gate env file and `docker run` line (no secrets). `--key` is the seller key's name in keyd (default `seller`; `init` names it after the agent). `--prices` defaults to `{"GET /*":"1000000"}`, as `init` does; give both the same table. The line mounts keyd's socket: tab-gate runs as uid 1000 in the image, so the socket (and a passthrough secret file) must belong to uid 1000 on a Linux host. 0.1.0 wrote `PRICES` in single quotes, which `--env-file` keeps: delete them |
| `mcp --seller <origin> …` | A local MCP server over stdio for an MCP host (`claude mcp add`): lists the seller's paid tools (its `POST /mcp`) and pays each call from your tab, the voucher signed through keyd in `_meta["x402/payment"]` and the receipt verified before the answer is returned; attaches `--tab` or the tab it recorded, or opens one with `--open-limit`, and settles finished cycles while it runs. Its options and setup: [packages/mcp/README.md](https://github.com/OoJae/opentab/blob/main/packages/mcp/README.md) (`opentab mcp --help`). Prints no report: stdout is the MCP stream |

## Configuration (environment)

| Variable | Default | Used by |
|---|---|---|
| `OPENTAB_GRPC_HOST` / `OPENTAB_GRPC_PORT` | `grpc.testnet.concordium.com` / `20000` (TLS) | all chain reads |
| `OPENTAB_BUREAU` | `13064,0` | everything |
| `OPENTAB_ANCHOR_ACCOUNT` | ANCHOR from docs/provenance.md | `verify line`, CCDVRA/CCDVAA anchors |
| `OPENTAB_DRP_ANCHOR_ACCOUNTS` | ANCHOR_DRP,ANCHOR (comma-separated) | DRP-1 anchors (`anchorDRP`) |
| `OPENTAB_EVIDENCE_URL` | `<PUBLIC_BASE_URL>/evidence/latest.json` when `PUBLIC_BASE_URL` is set, else `https://app.useopentab.com/evidence/latest.json` | `verify demo` without `--bundle` |
| `INDEXER_URL` | none | `verify line`/`tab` without `--tx` (locator only, read with @opentab/indexer-client) |
| `PUBLIC_BASE_URL` | none (links: `https://app.useopentab.com`) | `verify demo` default bundle (when `OPENTAB_EVIDENCE_URL` is unset); the web app the links of `line open` and `init` point at (consent page, onboarding companion, guides) |
| `NOTARY_URL` | none | `notary repair` |
| `FACILITATOR_URL` | none | `tab settle`, `gate up`, `mcp` |
| `KEYD_SOCKET` | `~/.opentab/run/keyd.sock` | `tab settle`, `gate up`, `mcp` |
| `KEYD_KEY_DIR` | `~/.opentab/keyd` | `init` (session keys) |

Every URL, from the environment or `--bundle`, must be https; http only to this machine (`localhost`,
`127.0.0.1`), for a service run locally. Built in: the public testnet node, the default evidence
bundle above, and for `verify agents` the hosted Agent Registry's check-badge and the agent list.
Every other address comes from the environment.

## When the node is busy (`verify …`)

The public testnet node rate-limits (HTTP 429) and has slow spells (deadline exceeded, "Waiting for
LB pick"). Every chain read of the verify kit (`src/verify/grpc.ts`, with `retryRead` from
`@opentab/registry`) asks again after such an error, and only then:

- retried: `UNAVAILABLE` (HTTP 429, 502, 503, 504), `DEADLINE_EXCEEDED`, `RESOURCE_EXHAUSTED`, a
  dropped or refused connection; never an answer (`NOT_FOUND` is an absent transaction, a failed
  view or check fails at once);
- waits of 0.25–0.5 s doubling up to 4–8 s, random within each range; at most 12 attempts and 60 s
  per read;
- `verify demo` and `verify agents` have one deadline, `--timeout` seconds from the command's
  start: no retry or wait starts past it, and a read still waiting then is abandoned and its gRPC
  call cancelled. The report shows `node reads retried: N` when there were retries;
- when retries run out: `opentab: node_unavailable: <read>: gave up after 12 attempts in 50.1 s; last
  error: Received HTTP status code 429 (UNAVAILABLE)` (exit 1). The kit only reads; run it again.

The same deadline bounds every HTTP request of these commands, and the time `verify agents` waits
between them:

- `verify demo` downloads its bundle once, within 20 s or the time left, whichever is shorter. When
  the download fails in transit, it says why and what to do, for example `opentab: bundle_unavailable:
  cannot download https://app.useopentab.com/evidence/latest.json: fetch failed (getaddrinfo ENOTFOUND
  app.useopentab.com); check the network connection, or pass --bundle <path-or-url>` (exit 1);
- `verify agents` asks again for a card after a timeout, a refused, dropped or unresolved connection,
  or HTTP 429 or 5xx: up to 4 attempts of up to 15 s each, with waits of 0.5–1 s doubling to 2–4 s
  (or the server's `Retry-After`, up to 10 s). A 404, a card over 64 KiB or a refused address is an
  answer and is never retried. The hosted check-badge is asked again on the same failures, and when
  its verdict only says that the service could not read the chain itself ("on-chain lookup failed"):
  up to 4 requests of up to 15 s each. Each attempt gets at most the time left, and a wait that would
  reach the deadline is not started. A card or verdict the deadline cut that way was not answered,
  so the agent is "not checked" with the last error, for example `not checked: card at https://…:
  TIMEOUT: no complete response within 9500 ms; out of time after 2 attempts in 25.0 s`. A request
  whose 4 attempts, or whose own 60 s, ran out before the deadline fails its check. A request that
  has not ended a quarter of a second after its own time limit is aborted and counted as a timeout.

So the deadline is hard (from 0.1.2, unreleased; 0.1.1 on npm gives up each read at the deadline
but can leave its gRPC call open for up to 30 s more): whatever the node or a host does (accepts the connection and never answers,
stops halfway through an answer, resets every connection, answers after the deadline), the command
reports and exits by `--timeout` plus one second. Anything still pending a second after the deadline
is abandoned: before the items, the command fails with `opentab: timeout: no result within the 60 s
limit while <step>`; an item still running is reported `not checked: still running at the 60 s limit,
abandoned`. Items not started are "not checked" too, and so is an item one of whose node reads ran
out of time, or one of whose card fetches or check-badge requests the deadline cut (in `verify
agents`, the agent's CIS-8 signer read included; in `verify demo`, a pinned badge's card). A read
or request that got no answer in time proves nothing, so such an item is never a failed check. It
says which read or request it was, the report counts them (`not checked in time: 3 of 26`), and its
`checked in under 60 s` line fails with what to do, for example `61.0 s; 3 items not checked in
time: the node or a host was slow; run it again, or allow more time with --timeout 120` (twice the
limit it had). An answer still fails its item, even one that came after the deadline.

If the machine sleeps during a run (a laptop's lid closed), nothing runs until it wakes, and the reads
in flight then fail as out of time minutes later. The report says so, with `process paused: this
process did not run for 1054 s during the check (the machine slept, or the process was suspended)
…`, adding that what was in flight then ran out of time when something did, and so does an error
that ends the command before its items.

`init` checks the agent's hosted card with the same fetch and the same retries. It has no
`--timeout`, so a card host that cannot be reached halts it at `pending_hosting` after up to 60 s;
a 404 halts it at once.

LOCAL, 20 Nov 2026 (laptop, public node, read-only): 8 consecutive `verify demo --bundle
e2e/runs/<id>.json` runs over the four recorded bundles all passed in 3.8–26.6 s (as the report
measures it); three of them retried 36–68 reads. LOCAL, 26 Nov 2026 (a loaded laptop, public node,
read-only, default bundle and agent list): `verify demo` (26 items) and `verify agents` (7 agents),
four runs each (one alone, three with both started together), all passed: demo in 9.5–28.0 s,
agents in 5.4–21.9 s, with 0–12 node reads retried. So 60 s stays the default. Details: [docs/verify-kit.md](https://github.com/OoJae/opentab/blob/main/docs/verify-kit.md#when-the-node-is-busy).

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

Publishing needs the npm account that owns `@useopentab/cli` and its two-factor code (`--otp`).
`prepublishOnly` also refuses a CHANGELOG.md whose entry for this version has no release date:
change `## 0.1.2 (unreleased)` to the day's date, in the form `## 0.1.0 (25 Nov 2026)`, first.
`pnpm pack` does not check it, so date the entry before packing a tarball for `npm publish`.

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
with npm, pack with pnpm first: `pnpm pack`, then `npm publish useopentab-cli-0.1.2.tgz`. `npm pack` also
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
fake node with real key files. `test/agents.test.ts` runs `verify agents` over a fake registry, card
host and check-badge (a revoked agent, a wallet equal to or an alias of the owner, a swapped or
missing card, an invalid or rate-limited badge, the time limit, a card host that never answers in
time on a fake clock), its registry reads over recorded testnet answers, and the check-badge client
over a fake fetch. `test/httpRetry.test.ts` proves the HTTP retries on a fake clock: what is retried,
the waits, and that no attempt or wait passes the deadline. `test/deadline.test.ts` holds both
commands to `--timeout` plus a second over real transports: the verify kit's reads through a web-sdk
gRPC client against a local HTTP/2 node that never answers, stops mid-answer, answers late or resets
every connection (every item "not checked", every stream reset at the deadline, no attempt after
it), the live environment against a node whose TLS handshake never completes, and the process entry,
which exits as soon as its output is out. `verify demo`'s default bundle is tested with a fake fetch,
offline included. The `LIVE=1` test (read-only) checks that the live `<13064,0>` config
view equals `docs/deployments/testnet.json`, that `verify tx` passes the S1/S2 spike transactions,
and that `verify agents` passes against the testnet node, the hosted cards and the hosted
check-badge.

## Needs testnet accounts, services or the domain

- `verify demo` with no `--bundle` reads `https://app.useopentab.com/evidence/latest.json` (the web
  app serves there the newest hosted record of `e2e/runs`, else the newest golden-path record), or
  the bundle at `OPENTAB_EVIDENCE_URL`.
- `verify agents` reads the testnet node, the agents' cards on `*.useopentab.com` and the hosted
  Agent Registry. The bundle schema is also exported as
  `opentab/bundle` (codec and zod only) inside this repository, which the web app's `/verify` page uses.
  Inside this repository too, `opentab/browser` exports `verifyAgent` (the six checks, over ports
  the caller gives) and `listedAgents`, which the web app's `/agents` and `/verify` pages run in the
  browser, and `@useopentab/cli/agents` exports the live reads of `verify agents` (registry reader,
  SSRF-safe card fetch, hosted check-badge), which the web server makes for them (`/agents.json`).
- `verify line`/`tab` without `--tx` need the indexer (`INDEXER_URL`).
- `tab settle` needs a live tab, keyd serving the line key, the buyer wallet's key export and the
  facilitator; `line close` and `init` need funded owners; `notary repair` needs the Notary API.

## Changes

See [CHANGELOG.md](https://github.com/OoJae/opentab/blob/main/packages/cli/CHANGELOG.md) (also in
the package).

# @opentab/mcp

MCP tools on ccd-tab/v1 tabs (spec §4.1). A seller serves its paid routes as MCP tools; a buyer's
MCP host (Claude Code, Claude Desktop, any MCP client) calls them through a local proxy that pays
each call from the buyer's tab. The payment follows the x402 MCP transport
(`specs/transports-v2/mcp.md` upstream): the voucher in the request's `_meta["x402/payment"]`, the
seller's receipt in the result's `_meta["x402/payment-response"]`, and an unpaid or refused call
answered `isError` with an x402 PaymentRequired.

| Module | Side | What |
|---|---|---|
| `wire.ts` (`@opentab/mcp/wire`) | both | the binding, tool definitions over a paid HTTP route, the translation between an HTTP answer and a tool result. No MCP SDK |
| `server.ts` (`@opentab/mcp/server`) | seller | a stateless Streamable HTTP endpoint whose calls run through the seller's own payment pipeline (tab-gate's `POST /mcp`) |
| `buyer.ts` | buyer | `toolCallFetch` (tool calls as the buyer client's requests) and `createBuyerProxy` (the local MCP server) |
| `tabs.ts` | buyer | `TabKeeper` and the tab records: every tab the proxy opens or attaches, kept per seller, buyer and line; attach and settle them, open one on the first paid call |
| `live.ts`, `bin.ts` (`@opentab/mcp/live`) | buyer | the proxy over stdio with the live testnet adapters: `opentab-mcp`, also `opentab mcp` in the CLI |

## The binding

- **Request.** A tool call's voucher binds the request `POST /mcp/tools/<name>` whose body is the
  RFC 8785 (JCS) form of the arguments: `request_hash = H("POST /mcp/tools/" ‖ name ‖ "\n" ‖
  JCS(arguments))`. No HTTP route of a seller serves that path, so a voucher for a tool call cannot
  pay an HTTP request, and the reverse. Key order in the arguments does not matter.
- **Payment.** `_meta["x402/payment"]` holds the PaymentPayload, as a JSON object, in either form
  tab-gate accepts in `PAYMENT-SIGNATURE` (the compact `{ x402Version, scheme, network, payload }`
  or the x402 v2 form with `accepted`); an exact payment's PaymentPayload works too, as over HTTP.
  Any other value (a string, an array) is refused `malformed_payment`, never decoded.
- **One message per POST.** The seller endpoint refuses a JSON-RPC batch (400, -32600).
- **Paid answer.** One content item with the route's response body (text when it is UTF-8, kept
  byte for byte, a leading byte-order mark included; otherwise an embedded base64 blob). The
  receipt's `response_hash` covers those bytes. `_meta["x402/payment-response"]` is an x402
  SettleResponse `{ success: true, transaction: "", network, amount: "", extra: { commitmentId,
  charged, receipt, sig } }` (plus `retained: false` for a replay whose response was not kept), the
  binding's SDK form. An answer of 400 or more is `isError` and receipted at 0.
- **Refusal.** `isError`, `structuredContent` = the PaymentRequired of the tool (`resource.url` =
  `mcp://tool/<name>`, `error` = the refusal code, `accepts` = the route's offer, `extensions` = the
  corrective lane when there is one), `content[0].text` = its JSON.
- **Status.** Every answer of a paid tool carries `_meta["ccd-tab/v1"].status`, the HTTP status
  tab-gate gives the same answer; a refusal adds `refusal`, tab-gate's JSON body (message, details,
  the lanes of a corrective).
- **Prices.** `tools/list` is free. Each tool's price is in its description and in
  `_meta["ccd-tab/v1"] = { asset: "CCD", priceMicroCcd, exactPriceMicroCcd? }`.

## Buyer: add a seller's tools to an MCP host

What you need first, as for any OpenTab buyer: a registered buyer agent with an open credit line
(`opentab init --role buyer`, then `opentab line open` and the owner's consent), keyd running with
the line's session key (`KEYD_SOCKET`, default `~/.opentab/run/keyd.sock`), the agent wallet's key
export (it sends `openTab` and `settleTab`; the facilitator sponsors their fees), and the
facilitator's URL.

Claude Code, with the published CLI:

```sh
claude mcp add --transport stdio \
  --env FACILITATOR_URL=https://pay.useopentab.com \
  --env OPENTAB_BUYER_TOKEN=<your agent token> \
  --env OPENTAB_LINE_ID=<your line id> \
  --env OPENTAB_WALLET_KEY_FILE=/path/to/agent-wallet.export \
  meter -- npx -y @useopentab/cli@0.1.6 mcp --seller https://meter.useopentab.com --open-limit 20000000
```

The version is pinned on purpose: the proxy reads the agent-wallet export and reaches keyd, so a
host should start the release it was set up with, not whatever is newest on npm (threat model
finding 17). Raise the pin deliberately when you update.

The tab records, the takeover of stopped proxies' tabs, the sharing of idle tabs and the exit
warnings described below are in the release on npm since 0.1.4 (6 Dec 2026). 0.1.3 records one tab
per seller origin and settles only that one at start: with 0.1.3, settle every tab you paid on by
hand (the recovery steps below), or raise the pin.

From a checkout of this repository (to run changes not yet on npm), run the proxy with the
workspace's tsx:

```sh
claude mcp add --transport stdio --env FACILITATOR_URL=… --env OPENTAB_BUYER_TOKEN=… \
  --env OPENTAB_LINE_ID=… --env OPENTAB_WALLET_KEY_FILE=… \
  meter -- /path/to/opentab/node_modules/.bin/tsx /path/to/opentab/packages/mcp/src/bin.ts \
  --seller https://meter.useopentab.com --open-limit 20000000
```

Claude Desktop (`claude_desktop_config.json`):

```json
{
  "mcpServers": {
    "meter": {
      "command": "npx",
      "args": ["-y", "@useopentab/cli@0.1.6", "mcp", "--seller", "https://meter.useopentab.com", "--open-limit", "20000000"],
      "env": {
        "FACILITATOR_URL": "https://pay.useopentab.com",
        "OPENTAB_BUYER_TOKEN": "<your agent token>",
        "OPENTAB_LINE_ID": "<your line id>",
        "OPENTAB_WALLET_KEY_FILE": "/path/to/agent-wallet.export"
      }
    }
  }
}
```

Then `/mcp` in Claude Code lists `meter` with Meter's tools (`meter_agent`, `meter_key`,
`meter_check`, `meter_ask`, …) and the proxy's own free `opentab_tab_status`.

Options (`opentab mcp --help`): `--seller` (required), `--mcp-url` (default `<seller>/mcp`),
`--buyer-token`, `--line`, `--key` (keyd's buyer key, default `buyer`), `--wallet-key`,
`--facilitator`, `--tab <id>`, `--open-limit <microCCD>` with `--cycle-ms` (default 1 day) and
`--lanes` (default 4), `--max-price <microCCD>` (default 3 CCD), `--settle-every <s>` (default
60), `--settle-on-exit`, `--no-seller-checks`, `--state` (default `~/.opentab/mcp/tabs.json`),
`--aauth-provider <url>` (AAuth, below; also `OPENTAB_AAUTH_PROVIDER`). `OPENTAB_GRPC_HOST`, `OPENTAB_GRPC_PORT` and `OPENTAB_BUREAU` as for the CLI. From a checkout,
the proxy also reads `OPENTAB_FACILITATOR_URL`, `OPENTAB_KEYD_SOCKET` and `OPENTAB_KEYD_BUYER_KEY`
before `FACILITATOR_URL`, `KEYD_SOCKET` and `KEYD_BUYER_KEY` (0.1.3 reads only the bare names). A
`--seller` on `http://localhost` or `http://127.0.0.1` is dialled as a local seller; any other
seller must be https on a public host. Every log line goes to stderr as a JSON line; stdout is the
MCP stream.

**AAuth (opt-in).** With `--aauth-provider https://aauth-testnet.agentcards.site`, every request
the proxy sends to the seller (its MCP endpoint, the handshake, tab status and close) presents an
AAuth agent token (AAuth Protocol draft -11) for the line's session key, signed per request by keyd
(RFC 9421, `signAAuthRequest`). The proxy enrols the key at the provider with the hint
`{ namespace: ccdtab:session-v1, badge: --buyer-token }`; the provider issues a token only when that
badge links the key on chain (`scripts/testnet/aauth-link.ts` sets the link). The local keyd must
allow it: `KEYD_AAUTH_AUTHORITIES=aauth-testnet.agentcards.site,<the seller's host>`
(`packages/keyd/README.md`, "AAuth request signatures"). A tab-gate with `AAUTH_ISSUERS` verifies
the token and names the agent to its upstream. Without a token (keyd not allowing it, the provider
refusing or down) the requests go out as before and the reason is logged once a minute; payments,
receipts and tools are the same with it or without it.

`opentab mcp tab list [--state <file>] [--seller <origin>] [--buyer-token <id>] [--line <id>]
[--json]` prints the tab records: each tab with its seller, buyer and line, the proxy process that
holds it (running or stopped) or whether it is idle, and any `openTab` that started and has no tab
recorded yet. It reads only the file.

What the proxy does:

- **Lists** the seller's tools (refreshed every minute) and its own `opentab_tab_status` (free and
  local: the tab's receipted, settled and outstanding amounts and its lanes, and any other tab the
  proxy holds with that seller). A priced tool is listed with `readOnlyHint: false` and
  `idempotentHint: false`, whatever the seller declares: every call of it spends from the tab, so a
  host should not skip its approval as read-only or retry it as idempotent. While the seller's MCP
  endpoint does not answer, the host's listing gets `opentab_tab_status` alone; once the seller
  lists its tools again (tried on every `--settle-every` tick), the proxy sends
  `notifications/tools/list_changed` so the host lists them. A host that ignores that notification
  shows the seller's tools after a restart.
- **The tab records.** Every tab the proxy opens or attaches is recorded in `--state` under the
  seller's origin, your agent and your line, until the tab is Closed. A running proxy holds the tab
  it pays with and the tabs it still has to settle (the record names its process), and two proxies
  never pay on one tab. A held tab that owes nothing (Active, nothing receipted beyond its settled
  total, no lane waiting for a resync) and that the proxy does not pay with is released as idle, at
  start, after each settlement and at exit; a proxy that needs a tab claims an idle one before it
  opens a new one. So a second MCP host started with the same seller, agent and line takes an idle
  tab if there is one, and opens its own only when every tab is held: new tabs are opened only for
  hosts that pay at the same time, not on every overlap. The file is changed under a lock file (`<state>.lock`), so
  proxies that run at once keep each other's records; a lock left by a process that stopped is
  broken by one proxy at a time. A record written by an earlier release (one tab per seller origin)
  is claimed by the first proxy of that tab's line. A record is dropped when the chain shows its tab
  on another line or not there at all; the seller's answer that it does not know the tab (404) does
  not drop it. A hold is a lease: the record names its holder by process id and the time the
  holder last renewed it, which it does on every settlement tick and before each settlement. A hold
  not renewed for two settlement intervals (at least 10 minutes) counts as stopped, even while
  another process has that id (a proxy that was killed, crashed or lost power, then the id was
  reused), so the next proxy takes the tab over and settles it. While one or more proxies for the
  seller, agent and line run, each recorded tab is settled by the one that holds it.
- **The tab.** At start the proxy attaches `--tab` and every recorded tab that no running proxy
  holds and that may still owe. A paid call pays with `--tab`, else with the newest held tab that is
  Active, else with an idle recorded tab (the newest). With none and `--open-limit` set, the first
  paid call opens one: the seller's offer comes from that call's
  unpaid answer (checked: network, bureau, terms on the seller's origin), then the handshake (with
  the seller's badge and card checks, as Scout runs them) and one sponsored `openTab` from your
  wallet. The open is recorded before the `openTab` is sent; if the proxy stops before the tab is
  recorded, the next run finds the tab among the line's open tabs with that seller and records it.
  Without `--open-limit` it never opens a tab: paid calls answer `no_tab`, or `tabs_held` with the
  process id of the running proxy that holds every recorded tab (stop that host, or allow this one
  to open its own tab). A recorded tab that is no longer Active pays nothing more: a Defaulted one is
  still settled, and pays again if that settlement cures it. A recorded tab that cannot be attached
  is tried again on every settlement and paid call, and logged at exit with the command that settles
  it. Only a reason that may pass (no answer from the seller, the node or keyd, a timeout, an HTTP
  5xx, 408 or 429) keeps a second tab from opening beside it (`tab_unavailable`); a seller's other
  answer (401, 404 `unknown_tab`, …) does not.
- **Each call** is paid at the tool's listed price (`Tab.priced`), never above `--max-price`: a
  dearer tool is refused locally (`over_max_price`, nothing sent). If the seller asks more than it
  listed (`402 max_price_too_low`), it pays the 402 price once when that is within the cap. The
  voucher is signed through keyd, which enforces the lane rules, the tab limit above what is
  settled and the cycle budget, and the receipt is verified (seller key, voucher, response bytes)
  before the host sees the answer. A refusal comes back as `isError` with `paid: false` and the
  seller's reason; nothing was charged.
- **Settlement is your duty**, as with any tab. The proxy settles the finished cycles (`previous`)
  of every tab it holds: at start, in the background while the host is already served and before it
  connects to the seller's MCP endpoint (settling needs the chain, keyd, the facilitator and the
  seller's HTTP tab endpoints, so it goes on while that endpoint does not answer), every
  `--settle-every` seconds while it runs, and when the host stops it (with `--settle-on-exit`, the
  current cycle too; the tab then takes no calls until that cycle ends). On each tick it also takes
  over the tabs of proxies that have stopped. When a cycle with an amount not yet settled ends within
  15 minutes (or two `--settle-every` periods, if that is longer), it logs a warning once; when the
  settlement of a cycle that has ended does not succeed, it logs that cycle's deadline (its end plus
  the grace period) and the command once per cycle, and tries again on every tick. At exit it logs
  each tab still owing, with the amount, the first cycle that may hold it, its end, the end of its
  grace period and the command that settles it: to run now when that cycle has ended, otherwise
  after it ends.

  **Recovery.** A cycle that ends while no proxy runs must still be settled within its grace
  period. Either start the proxy again for that seller, agent and line at any time after the cycle
  ends and before the grace period does: it attaches every recorded tab that no running proxy holds
  and that may still owe, and settles their finished cycles at start. Or run the command the exit warning logged, of the
  form `OPENTAB_FACILITATOR_URL=<facilitator> FACILITATOR_URL=<facilitator>
  OPENTAB_KEYD_SOCKET=<socket> KEYD_SOCKET=<socket> opentab tab settle <tab id> --url <seller>
  --wallet-key <export> --key <keyd key> --max-price <microCCD> --through previous`. It sets both
  names of each variable: the CLI 0.1.3 reads `FACILITATOR_URL` and `KEYD_SOCKET`, later releases
  only the `OPENTAB_` names.
  `opentab mcp tab list` shows every recorded tab, and `opentab tab status <tab id>` shows one on
  chain. A cycle left unsettled past its grace period is past due at the seller and then reported
  in default from your own vouchers.
- Tool descriptions and results are the seller's text, shown to the model as any MCP server's are.

## Seller: serve tools

tab-gate serves them (`services/tab-gate/README.md`, "MCP tools"): set `MCP_TOOLS` to a JSON list of
tool definitions, each over one priced route:

```json
{ "name": "meter_agent", "title": "Agent lookup", "description": "…",
  "inputSchema": { "type": "object", "properties": { "token": { "type": "string" } }, "required": ["token"] },
  "route": { "method": "GET", "path": "/v1/agents/{token}" } }
```

`{arg}` path arguments are percent-encoded (`.` and `..` refused), `query` arguments go to the query
string in order, `body` arguments to a JSON object body (POST). Every argument the schema declares
must be placed, and nothing else is accepted. Meter's list is `meterMcpToolsJson()`
(`agents/meter/src/mcp.ts`), rendered into Railway by `infra/railway/topology.ts`; Meter's edge
forwards `POST /mcp` to its tab-gate.

## Run

```sh
pnpm --dir packages/mcp test
pnpm --dir packages/mcp typecheck
node_modules/.bin/tsx packages/mcp/src/bin.ts --help
node_modules/.bin/tsx packages/mcp/src/bin.ts tab list
```

## Mocked vs live

Unit tests use fakes: a seller pipeline that answers canned HTTP answers, a fake tab, an in-memory
MCP transport, and tab records in memory or in a temporary file (two proxies on one file, two
hosts that overlap every day sharing idle tabs, a proxy that stops between its `openTab` and its
record, a lock left by a stopped process and broken by several proxies at once).
`agents/meter/test/mcpRoundtrip.test.ts` runs an MCP host through this proxy, a real
`Tab` (keyd's in-process signers), Meter's edge, the real tab-gate's MCP endpoint and Meter's paid
API, with the bureau faked. `e2e/local/test/mcp.test.ts` runs the whole buyer flow over real HTTP on
127.0.0.1 with keyd's socket and the facilitator: the proxy opens the tab (handshake, sponsored
`openTab`), pays 25 calls with zero chain transactions, and settles the cycle with one `settleTab`.
Nothing here reaches a chain or the network.

## Proven on testnet

- **Paid MCP tool calls on a live tab.** The golden path's default path (`e2e/testnet`) pays four
  calls on tab B over MCP through this package's buyer proxy (in process, with an MCP SDK client as the host), next to
  four over HTTP, against the live bureau through a local tab-gate's MCP endpoint, and settles them
  on time with a CloseAck: for example tab 45 in
  [`e2e/runs/2026-11-28-golden-path-115933Z`](../../e2e/runs/2026-11-28-golden-path-115933Z.md).
  Each MCP receipt is in the run's receipt log as `POST /mcp/tools/<name>`, and `opentab verify
  demo` recomputes its `request_hash`.
- **Meter's hosted MCP endpoint answers.** `POST https://meter.useopentab.com/mcp` `tools/list`
  lists Meter's priced tools, free; the uptime monitor checks it once a minute.

Not shown on testnet yet: a paid call to Meter's hosted MCP endpoint through `opentab mcp` (it
needs a buyer agent with an open line, keyd serving its session key, the wallet's key export and
the facilitator, as for Scout), and the changes of 29 Nov 2026 to this package (records held per
seller, buyer and line under a lock; settlement at start; the exit warnings). The npm 0.1.3 CLI
ships the earlier proxy.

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
| `tabs.ts` | buyer | `TabKeeper`: attach a known tab or open one on the first paid call; settle finished cycles |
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
  meter -- npx -y @useopentab/cli@0.1.2 mcp --seller https://meter.useopentab.com --open-limit 20000000
```

The version is pinned on purpose: the proxy reads the agent-wallet export and reaches keyd, so a
host should start the release it was set up with, not whatever is newest on npm (threat model
finding 17). Raise the pin deliberately when you update.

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
      "args": ["-y", "@useopentab/cli@0.1.2", "mcp", "--seller", "https://meter.useopentab.com", "--open-limit", "20000000"],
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
60), `--settle-on-exit`, `--no-seller-checks`, `--state` (default `~/.opentab/mcp/tabs.json`).
`OPENTAB_GRPC_HOST`, `OPENTAB_GRPC_PORT` and `OPENTAB_BUREAU` as for the CLI. Every log line goes
to stderr; stdout is the MCP stream.

What the proxy does:

- **Lists** the seller's tools (refreshed every minute) and its own `opentab_tab_status` (free and
  local: the tab's receipted, settled and outstanding amounts and its lanes).
- **The tab.** It attaches `--tab`, or the tab it recorded for that seller in `--state`. With none
  and `--open-limit` set, the first paid call opens one: the seller's offer comes from that call's
  unpaid answer (checked: network, bureau, terms on the seller's origin), then the handshake (with
  the seller's badge and card checks, as Scout runs them) and one sponsored `openTab` from your
  wallet. Without `--open-limit` it never opens a tab: paid calls answer `no_tab`. A recorded tab
  that is no longer Active pays nothing more: with `--open-limit`, the next paid call opens a new
  tab (and records it). A Defaulted one is still settled while the proxy runs, and pays again if
  that settlement cures it before a new tab is opened. A `--tab` is used as given.
- **Each call** is paid at the tool's listed price (`Tab.priced`), never above `--max-price`: a
  dearer tool is refused locally (`over_max_price`, nothing sent). If the seller asks more than it
  listed (`402 max_price_too_low`), it pays the 402 price once when that is within the cap. The
  voucher is signed through keyd, which enforces the lane rules, the tab limit above what is
  settled and the cycle budget, and the receipt is verified (seller key, voucher, response bytes)
  before the host sees the answer. A refusal comes back as `isError` with `paid: false` and the
  seller's reason; nothing was charged.
- **Settlement is your duty**, as with any tab. The proxy settles finished cycles (`previous`) at
  start and every `--settle-every` seconds while it runs, each with one sponsored `settleTab`.
  When the host stops it, it settles finished cycles again (with `--settle-on-exit`, the current
  cycle too). A cycle that ends while no proxy runs must still be settled within its grace period:
  start the proxy again, or run `opentab tab settle <tab id> --url <seller> --wallet-key <export>
  --key <keyd key>`. A cycle left unsettled past its grace is past due at the seller and then
  reported in default from your own vouchers.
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
rtk proxy pnpm --dir packages/mcp exec vitest run
pnpm --dir packages/mcp typecheck
node_modules/.bin/tsx packages/mcp/src/bin.ts --help
```

## Mocked vs live

Unit tests use fakes: a seller pipeline that answers canned HTTP answers, a fake tab, an in-memory
MCP transport. `agents/meter/test/mcpRoundtrip.test.ts` runs an MCP host through this proxy, a real
`Tab` (keyd's in-process signers), Meter's edge, the real tab-gate's MCP endpoint and Meter's paid
API, with the bureau faked. `e2e/local/test/mcp.test.ts` runs the whole buyer flow over real HTTP on
127.0.0.1 with keyd's socket and the facilitator: the proxy opens the tab (handshake, sponsored
`openTab`), pays 25 calls with zero chain transactions, and settles the cycle with one `settleTab`.
Nothing here reaches a chain or the network.

## Needs testnet accounts or the deployment

- A live call needs Meter's tab-gate deployed with `MCP_TOOLS` and Meter's edge forwarding `/mcp`.
- A buyer agent with an open line, keyd serving its session key, the wallet's key export and the
  facilitator, as for Scout.

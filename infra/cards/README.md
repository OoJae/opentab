# Pinned agent cards

`scripts/testnet/register-agents.ts` writes each agent's built card to
`~/.opentab/onboard/cards/<agent>/<sha256>.json` and pins its hash on chain (`setAgentURI`). Copy them
here, one directory per public role (`scout/`, `meter/`, `notary/`, `bureau/`, and `lapse/` for both
Lapse agents), and set the service's `CARD_SHA256` to the pinned card. Each agent serves every file
here at `/cards/<sha256>.json` after checking it hashes to its name (`CARDS_DIR=/repo/infra/cards/<role>`).
Cards are public; nothing secret belongs in this directory.

Signed cards (spec §2.12) carry an A2A `signatures` entry by the agent's own CIS-8 key (its session
key; the Bureau's attestor key). `scripts/testnet/render-cards.ts --domain <domain>` writes them here
directly, signed through keyd with the same keyd key directory register-agents uses, sends nothing,
and prints the re-pin plan: commit and deploy the new files first, then
`register-agents.ts --domain <domain> --execute` pins each one with `setAgentURI` (it refuses a card
that is not served yet), then set each service's `CARD_SHA256`. Keep the older cards: an agent
serves every card here by hash, so nothing breaks before the re-pin. To add a card field, change the
agent's definition or the card builder and run render-cards again.

CI (`infra/test/cards.test.ts`, no network) fails when a card here does not hash to its name (one
changed byte is enough), is not a valid A2A card, names another role's subdomain, or carries a signature that does not verify
with the key its kid names, and when a
service's `CARDS_DIR` or `CARD_SHA256` in `infra/railway/topology.ts` does not point at committed
cards of its role. Never edit a card in place: a changed card is a new file, pinned again on chain.

# Pinned agent cards

`scripts/testnet/register-agents.ts` writes each agent's built card to
`~/.opentab/onboard/cards/<agent>/<sha256>.json` and pins its hash on chain (`setAgentURI`). Copy them
here, one directory per public role (`scout/`, `meter/`, `notary/`, `bureau/`, and `lapse/` for both
Lapse agents), and set the service's `CARD_SHA256` to the pinned card. Each agent serves every file
here at `/cards/<sha256>.json` after checking it hashes to its name (`CARDS_DIR=/repo/infra/cards/<role>`).
Cards are public; nothing secret belongs in this directory.

CI (`infra/test/cards.test.ts`, no network) fails when a card here does not hash to its name (one
changed byte is enough), is not a valid A2A card, or names another role's subdomain, and when a
service's `CARDS_DIR` or `CARD_SHA256` in `infra/railway/topology.ts` does not point at committed
cards of its role. Never edit a card in place: a changed card is a new file, pinned again on chain.

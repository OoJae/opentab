# CI agent cards

The exact bytes a CI agent pinned on testnet with setAgentURI, one file per repair run:
`agent-<token>-<YYYY-MM-DD>-<HHMMSS>Z.json`. `e2e/testnet/notary-repair.ts` writes them from a paid
Notary repair; the web app serves them at `https://app.useopentab.com/ci/cards/<name>.json`
(`apps/web/server/ciCards.ts`, `CI_CARDS_DIR`), which is the agent's on-chain `agent_uri`.

- **Never edit or rewrite a file.** Its SHA-256 is the agent's on-chain `metadata_hash`; one changed
  byte makes the badge invalid. A new repair writes a new file, and the old ones stay so older run
  records remain checkable.
- `docs/deployments/testnet-ci.json` (`buyerCard`) names the file the CI buyer, agent 1307, pins now,
  its hash and the transactions that bought and pinned it. `test/ciCards.test.ts` checks every file
  against that record.
- CI only: these are cards of the golden path's CI agents (docs/provenance.md), not of the public
  agents, whose cards live in `infra/cards/`.

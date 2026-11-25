# Runbook: human review of a standing record

A buyer owner who thinks a flag or a default on their standing is wrong can ask for a human review.
A person reads the request, decides, and only then may the bureau's admin change anything on chain:
`clearFlag` (the flag ends now) or `resolveDefault` (a Defaulted tab returns to Active without
payment). Each call carries the SHA-256 of the operator's written decision as its `evidence_hash`,
which `FlagCleared` publishes. Models may draft a memo for the reviewer; they decide nothing.

Most requests end in **no change**: a default the bureau recorded was proven on chain from the
buyer's own signed vouchers, and the owner clears it by paying (`settleTab` cures it at once). A flag
also expires by itself after the bureau's `flag_ttl_ms` (currently 24 hours) once nothing is open.

## 1. Where requests come from

Both paths store the request in the indexer's Postgres table `indexer.reviews` (`id`, `standing_key`,
`reason`, optional `contact`, `created_at_ms`, `status`, which starts as `open`):

- the web app's `/standing/<key>` page, "Ask for a human review" (it posts to the indexer's
  `POST /v1/review`); the requester gets the review id as a reference;
- the Bureau agent (`https://bureau.useopentab.com`): its A2A skill `review-request`
  (`{ key, reason, contact? }`) or `POST /v1/review`, which validate the request and forward it to
  the same indexer route.

The `contact` column is personal data. Read it only to answer the requester, never copy it into the
repository, a decision record, a commit or a log.

## 2. Read the open requests

```sh
railway connect Postgres     # the project's database; the indexer's tables are in schema "indexer"
```

```sql
SELECT id, standing_key, reason, to_timestamp(created_at_ms / 1000) AS created
FROM indexer.reviews WHERE status = 'open' ORDER BY created_at_ms;
```

## 3. Gather the facts

For each request, from public data only:

- the standing and its explanation: `https://bureau.useopentab.com/v1/standing/<key>/explain`
  (deterministic; add `?draft=1` for a labelled model draft when drafts are on), or the web app's
  `/standing/<key>`;
- the lines and tabs behind it: `pnpm --dir packages/cli opentab line status <line>`,
  `opentab tab status <tab>`;
- the default itself: `opentab verify tx <reportDefault hash>` re-proves it from the buyer's own
  vouchers; `opentab verify settlement <hash>` for any cure;
- optionally a non-binding memo: `POST https://bureau.useopentab.com/v1/review/memo` with
  `Authorization: Bearer $OPERATOR_TOKEN` and `{ key, reason }` (404 while `OPERATOR_TOKEN` is unset
  on the Bureau). The memo lists considerations for `clear_flag`, `resolve_default` and `no_change`
  and recommends none.

## 4. Decide

| Decision | When | What changes on chain |
|---|---|---|
| no change | the default stands (proven from the buyer's vouchers, not cured), or the flag is about to expire anyway | nothing; answer the requester |
| `clear_flag` | the flag should not hold back new credit now, but the debt record stands (for example the seller agreed to wait for payment) | `flag_until = now`; `open_defaults` and the Defaulted tab stay; logs `FlagCleared(evidence_hash)` |
| `resolve_default` | the default should not stand (for example the seller withdrew its claim, or it rests on a seller-side fault) | the tab returns to Active without payment, `open_defaults` drops by one on both keys, `reported_total` is kept (the same evidence cannot be reported again); logs `DefaultCured(tab)` then `FlagCleared(evidence_hash)` |

`clearFlag` works on a standing key; `resolveDefault` on one tab. A key with two Defaulted tabs needs
one `resolveDefault` per tab. Ask the seller that reported the default before resolving it: the
seller loses the flag that pressed for payment, not the debt (the tab is Active again and the buyer
can still settle it).

## 5. Write the decision record

```sh
mkdir -p -m 700 ~/.opentab/reviews
pnpm exec tsx scripts/ops/review.ts template --review <review id> --action clear_flag --key <standing key> \
  > ~/.opentab/reviews/<review id>.json
# resolve_default also takes --tab <id>
```

Fill in `reviewer` (a role or initials, never a name) and `reasons`, and list the transactions the
decision rests on (`transactions`: the report, the settlements). Set `decidedAt` to the time of
the decision, in UTC: the template writes the time it was made, which is not the decision's. The
tool refuses a record whose `reasons` or `reviewer` still holds the template's `FILL IN` text. The
record format is `opentab-review-decision/v1` (`scripts/ops/review/decision.ts`); unknown fields
are refused. Keep the file outside the repository, `chmod 600`, and do not edit it after the call:
its SHA-256 over the exact bytes is the on-chain `evidence_hash`, so it can be shown later to
anyone checking the decision.

## 6. Send the admin call

The admin is `DEPLOYER` (`docs/provenance.md`); the bureau instance comes from
`docs/deployments/testnet.json`.

```sh
# dry run: checks the record against the call, the testnet genesis, the key's or tab's state, and an
# InvokeInstance as the admin. Loads no key, sends nothing.
pnpm exec tsx scripts/ops/review.ts clear-flag --key <standing key> --decision ~/.opentab/reviews/<id>.json
pnpm exec tsx scripts/ops/review.ts resolve-default --tab <tab> --decision ~/.opentab/reviews/<id>.json

# the same with --execute sends it from DEPLOYER
pnpm exec tsx scripts/ops/review.ts clear-flag --key <standing key> --decision ~/.opentab/reviews/<id>.json --execute
```

The tool refuses before signing when the record is for another bureau, action, key or tab; when the
key has no record or is not flagged (clearFlag); when the tab is not Defaulted or its line's standing
key is not the decided one (resolveDefault); when the dry run is rejected; and when the key file is
not the bureau's admin. `--execute` reads the key file by path (`--admin-key`, `DEPLOYER_KEY_FILE`,
or `~/opentab-keys/DEPLOYER.export`; `OPENTAB_KEYS_DIR` moves the directory) and never prints it.
It prints one JSON object: the action, the subject, the review id, the evidence hash, the dry run's
energy, the transaction hash with its CCDExplorer link and the verify command. Exit 0 means every
check passed; 1 means a check failed (read `problems`); 2 is a usage error.

## 7. Check the event

- `clearFlag`: exactly one bureau event, `FlagCleared { evidence_hash }` (tag 10), with the record's
  hash; the key is no longer flagged (`opentab line status <line>` shows `flagged now: false`).
- `resolveDefault`: `DefaultCured { tab_id }` (tag 7), then `FlagCleared { evidence_hash }`; the tab
  is Active again (`opentab tab status <tab>`).

The tool checks both after finalization; check them independently with
`pnpm --dir packages/cli opentab verify tx <hash>`, which also checks that the sender was the
bureau's admin at the block before. The indexer shows the event on the key's standing page.

## 8. Close the request

```sql
UPDATE indexer.reviews SET status = 'resolved' WHERE id = '<review id>';   -- or 'declined' for no change
```

Answer the requester through the contact they gave (if any), outside the repository. For the
decisions log, give the lead: the date, the review id, the decision, the transaction hash and the
evidence hash. Nothing else: no contact, no reasons text that names a person.

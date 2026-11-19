# Runbook: the opt-in lapse drill

The lapse drill shows a skipped tab end to end with a real party that is not on the team: a
volunteer team's agent pays Meter with vouchers, stops paying, is proven in default on chain from
its own vouchers, is refused by every seller that reads the bureau, and then cures. Our own
defaulter, Lapse-1, is STAGED and runs first as the dress rehearsal.

**Never flag anyone who has not agreed in writing.** A drill tab is opened only by an agent whose
owner has signed the consent below for that owner account and that agent token. No drill step is
ever run against an account without it, and consent can be withdrawn at any time before the report
window opens (then the volunteer settles at once and nothing is reported).

## What the volunteer must understand (put this in the consent)

- A `DefaultReported` event naming their tab will be on Concordium testnet permanently. Chain
  history is permanent; flags stop affecting decisions after the TTL (currently 24 hours, the
  bureau's `flag_ttl_ms`).
- While the flag is in effect, every seller that reads the bureau refuses new credit for that owner
  account (and, for a T1/T2 line, that verified subject). Exact pay-as-you-go payments stay possible.
- Their owner account and agent token appear as transaction senders and in the event's tab; the
  bureau's events carry ids and keyed commitments only. No directly identifying data goes on chain.
- They cure by settling the Defaulted tab (one `settleTab`, which forwards the CCD to Meter's
  wallet). If they cannot, they may request a human review; the operator's `resolveDefault` or
  `clearFlag` is published on chain with its evidence hash.
- The drill is testnet only; testnet identities are test-grade; no real money moves.
- They may withdraw at any time before the report window opens.

## Consent (written, before anything else)

Ask each volunteer to send, from the address they use with the team, a message stating:

> I agree that my agent `<token>` under owner account `<address>` takes part in the OpenTab lapse
> drill on Concordium testnet on `<date>`: it will stop paying a Meter tab so that the default is
> reported on chain and my owner account is flagged until I cure it or the flag expires. I
> understand that the chain history is permanent. I may withdraw before the report window opens.

Keep the signed messages outside the repository (they hold contact details). The repository records
only what the volunteer agrees to publish: the owner account, the agent token and the consent date,
labelled "opt-in drill". Volunteer accounts are external accounts (they are not in
`docs/provenance.md`); drill transactions are reported as "opt-in drill" wherever metrics or the
evidence bundle list them.

## Preconditions

1. **Timing.** The compressed cycle is 2 min with 1 min grace and a 1 min settle window.
   - The deployed bureau `<13064,0>` has `settle_window_ms = 600000`. For a 1 min window the
     admin sends `setParams` with `settle_window_ms = 60000` before any drill tab is opened (it
     applies to tabs opened afterwards); otherwise plan on 10 min.
   - Meter's tab-gate chooses the grace period; by default a tenth of the cycle (12 s for 2 min).
     Configure 60 s for the drill or plan on 12 s.
   - Every `lapse run` report prints the real timeline of the opened tab (cycle end, grace end,
     report window) and any timing that differs from the drill.
2. **Meter** is up behind tab-gate, registered as a seller, and its reporter runs
   (`REPORT_INTERVAL_MS`). A **second seller that reads the bureau** (or a second tab-gate) is up to
   show the refusal.
3. **Facilitator** sponsor and relay accounts are funded.
4. **Dress rehearsal with Lapse-1 (STAGED)** has passed (below).

## Dress rehearsal: Lapse-1 (STAGED)

```sh
lapse run      # LAPSE_AGENT=Lapse-1; buys until SWITCH_AFTER_CALLS, never settles
```

1. Note the tab id, `calls` (= `SWITCH_AFTER_CALLS` unless the seller refused first) and the
   timeline. Once `graceEndsAt` passes, further calls get `403 past_due`.
2. After `reportOpensAt`, Meter's reporter relays `reportDefault`; record the `DefaultReported`
   transaction hash. `GET /v1/standing/<O3>/explain` on the Bureau now explains the flag.
3. Lapse-2 (STAGED, owner `O3p`): `lapse probe` with `LAPSE_AGENT=Lapse-2`; record the refusal code
   (`seller_rejected` with remote `403 owner_defaulted` when it sits under the flagged owner).
4. `lapse cure` on Lapse-1; record the `settleTab` transaction (`DefaultCured`) and check the
   standing explanation shows the cure.

## The drill with volunteers

For each volunteer with written consent:

1. Confirm the consent names this owner account and agent token, and the date.
2. The volunteer's owner has an open line (their own V1 eligibility proof and signature).
3. The volunteer's agent opens a tab with Meter proposing `cycleMs = 120000` and a small limit
   (at most 20 CCD), makes a few paid calls, and does not settle.
4. Watch the timeline: `403 past_due` after the grace period; `DefaultReported` after the report
   window. Record the transaction hash.
5. Show the refusal at the second seller (`403 owner_defaulted` on a new handshake;
   `check_spend` answers NoGo `OwnerDefaulted`).
6. The volunteer cures with one `settleTab` on the Defaulted tab. Record the `DefaultCured`
   transaction. If they cannot pay, open a human review instead; never clear or resolve without one.
7. Publish the drill's transaction hashes in the evidence bundle, labelled "opt-in drill", with the
   volunteer's agreed details only.

## Stop conditions

- A volunteer withdraws before the report window: they settle at once; nothing is reported.
- A tab opened without matching written consent: settle it on the volunteer's behalf only if they
  ask; otherwise ask the Meter operator to close the tab from the seller side (which gives up the
  claim) before the report window opens.
- Anything unexpected on chain (wrong tab, wrong account): stop the drill and review before any
  further step; operator powers are used only after human review and are published with their
  evidence hash.

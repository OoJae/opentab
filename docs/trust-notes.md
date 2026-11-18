# Trust notes

What OpenTab does and does not guarantee. These notes are shown in the README and the demo video.

- **Accountable, not endorsed.** A credit line proves that an ID-backed account owns the buyer agent
  and signed these terms after an eligibility proof bound to them. It does not prove that the owner
  will pay or that the agent behaves well. A Concordium badge is not an endorsement.
- **The seller underwrites.** Unlike the intermediary in x402's generic credit-backed model, nobody
  guarantees repayment. Each seller's exposure is bounded by the limit its session key signed within
  its on-chain policy. The bureau is a deterrent and a router of facts, not a debt collector.
- **Identity is not uniqueness.** T0 standing is per owner account. One person can hold several
  identities and many accounts per identity, so worst-case T0 extraction is about the T0 cap times
  the accounts used. T1 and T2 key standing to a verified document or company, which bounds it by
  documents rather than accounts. A T1/T2 line is also linked to its owner's account, so a default
  under any tier blocks that owner under every tier; but a T0 default cannot follow the person to a
  fresh account. On testnet, IdP 0 attributes are typed freely, so the tiers and the cap ladder can
  be farmed there. One identity can also run several seller accounts and earn one ladder step from
  each; mainnet restricts ladder-eligible sellers.
- **The eligibility attestor is trusted.** Contracts cannot verify ZK proofs, so an allow-listed
  attestor (run by us in v1) checks each V1 presentation off-chain. For the T1 tier it sees the
  revealed document number and issuer; it keeps only an HMAC and stores audit records encrypted with
  a retention limit. The CCDVRA and CCDVAA anchors show that the proof request and its verification
  happened.
- **CCD settlement needs no witness.** Payment and record are one transaction, forwarded to the
  seller's snapshot agentWallet; the contract holds nothing between transactions. PLT settlement
  (extended tier) still needs a witness, because contracts cannot see PLT transfers.
- **The lawful route is for malpractice.** Identity disclosure needs an Authority, a court order in
  the Privacy Guardians' jurisdiction, two of three Guardians and the identity provider. It is not a
  way to collect a tab, and it cannot run on testnet: our demo shows a labelled local simulation.
- **Testnet identities are test-grade.** IdP 0 issues them without documents.
- **Staged and simulated parts are labelled:** the team-owned defaulter (Lapse), compressed cycles, and
  the Privacy Guardian simulation. Lines opened by CI use a flagged attestor and are excluded from
  metrics.
- **Operator powers.** On testnet one hardware-backed admin key can change parameters, re-pin the
  registry module refs, clear a flag after human review, and upgrade `tab_bureau`. Every action emits
  an event. Mainnet moves to a 2-of-3 multisig with a timelock.
- **Single-operator services.** We run the facilitator, sponsor, relay, verifier, attestor and indexer.
  If the sponsor runs dry, sponsored transactions fail. Other facilitators and attestors can be
  allow-listed.
- **Session keys are hot.** Anything signed before a revocation binds the line up to its limits. A
  CIS-8 revocation or displacement stops new tabs at once and new credit at the next `check_spend`.
  A provable default is capped at the tab's settled total plus its limit, so a leaked key cannot
  prove more debt than the limits the owner approved.
- **Lateness is seen by the seller.** The contract records OnTime from block time and cannot see
  when calls were served; tab-gate enforces "pay past-due cycles first" from its signed receipts.
- **Registry dependency.** `tab_bureau` pins the CIS-8004 and CIS-8 module refs and halts new credit
  after a registry upgrade until the admin re-pins after review.
- **No directly identifying data on-chain.** Our events carry ids and keyed commitments only. Owner
  accounts still appear as transaction senders, and a settlement's transfer shows its amount and
  recipient. Chain history is permanent; flags stop affecting decisions after their TTL.
- **Payment standing is not a credit rating.** It comes from deterministic rules with no AI scoring.
  LLMs only draft text; humans decide reviews.

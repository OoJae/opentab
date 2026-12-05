# LOCAL SIMULATION: Privacy Guardian identity disclosure (sim/pg-offline)

> **LOCAL SIMULATION.** Generated 2026-11-29T19:26:41Z by `sim/pg-offline` on one machine, with keys it generated. No real identity was disclosed, no real credential was decrypted and nothing was sent to any chain.

## LOCAL SIMULATION: Privacy Guardian disclosure on this machine: what is simulated, what is real

- LOCAL SIMULATION: generated 2026-11-29T19:26:41Z by sim/pg-offline
- LOCAL SIMULATION: simulated: every key: three Privacy Guardians (PG-1, PG-2, PG-3), the identity provider IP-0 and the global context, generated on this machine from seed "default"
- LOCAL SIMULATION: simulated: the people: PERSON-A and the control PERSON-B have synthetic attributes (firstName SIMULATED, country ZZ, which no country has)
- LOCAL SIMULATION: simulated: the identities and the accounts: issued and created with concordium\_base, checked with its chain-side verify\_cdi, never sent to any chain
- LOCAL SIMULATION: simulated: the Authority and the court orders: none exists
- LOCAL SIMULATION: simulated: the link between the DRP-1 pack's subjects and the local accounts: local stand-ins, chosen by this program
- LOCAL SIMULATION: real: the cryptography: concordium\_base 11.0.0's identity issuance, credential creation and checks, and the guardians' decryption and combination as Concordium's identity\_disclosure tool performs them
- LOCAL SIMULATION: real: nothing from the DRP-1 pack sim/pg-offline/test/fixtures/drp-1.test-fixture.json: it records no anchor (the default pack is a test fixture that services/drp builds from a fake chain)
- LOCAL SIMULATION: not done: no real credential was decrypted and no real identity disclosed. A testnet credential's shares are encrypted to Concordium's own Privacy Guardians, and only they hold the keys
- LOCAL SIMULATION: not done: nothing was sent to or read from any chain

## LOCAL SIMULATION: 1. Local parties

- LOCAL SIMULATION: Privacy Guardians PG-1, PG-2, PG-3: ElGamal key pairs on BLS12-381 G1, generated here
- LOCAL SIMULATION: identity provider IP-0: Pointcheval-Sanders signing key, generated here

## LOCAL SIMULATION: 2. One identity, issued to a synthetic person

- LOCAL SIMULATION: PERSON-A: firstName=SIMULATED lastName=PERSON-A countryOfResidence=ZZ idDocType=0 idDocNo=SIM-A-0001 (synthetic)
- LOCAL SIMULATION: the wallet's request shares idCredPub's secret and the linking key among PG-1, PG-2 and PG-3, threshold 2
- LOCAL SIMULATION: IP-0 checked the request's proofs, signed the identity and kept its identity record: idCredPub 95f68b7f96e6…, the linking key encrypted to the guardians, maxAccounts 25

## LOCAL SIMULATION: 3. Two accounts from that identity, and a control

- LOCAL SIMULATION: account 1 (credential counter 0): address 3QqRJey7XiRw3ovJWqycJbeTeQRMRBEK2RdY4qtEd1eMc19Q5h, credId ac99de94bfdc…; the chain-side check verify\_cdi: accepted
- LOCAL SIMULATION: account 2 (credential counter 1): address 454GCCoEBHGXxgpQxrEAnJZ5xkHeEfuJkLfhvsReXVgm8wSi9w, credId a507a1c6fdb9…; the chain-side check verify\_cdi: accepted
- LOCAL SIMULATION: control, PERSON-B's account (credential counter 0): address 4omiyKhudpjo9owMkNpg5y2EivznJxXWFVrVWr5Kjy43vbhBrL, credId a6fd0c0c11fc…; the chain-side check verify\_cdi: accepted
- LOCAL SIMULATION: on chain accounts 1 and 2 share nothing visible: different credIds, different addresses, and fresh encryptions of idCredPub's shares (PG-1 share: 81d8ea8785a8… and 81a51b3345e1…)

## LOCAL SIMULATION: 4. The Authority's request: a DRP-1 pack

- LOCAL SIMULATION: pack sim/pg-offline/test/fixtures/drp-1.test-fixture.json: sha256 9cbbe62ef961…, DRP-1, network field testnet, bureau \<9000000000000000000,0\>, root 87e9825f0e8b…, readyForAuthority true
- LOCAL SIMULATION: anchor: none recorded, so the pack was never registered on a chain (a test fixture or an unsent pack)
- LOCAL SIMULATION: pattern: 3 defaulted tab(s) across 2 owner accounts, 75000000 microCCD unpaid
- LOCAL SIMULATION: subjects\[0\]: 1 credential(s); the first is normal, threshold 2, encrypted shares for guardians 1, 2, 3
- LOCAL SIMULATION: subjects\[1\]: 1 credential(s); the first is normal, threshold 2, encrypted shares for guardians 1, 2, 3
- LOCAL SIMULATION: a real pack's shares are encrypted to the network's own Privacy Guardians: nobody here holds their keys, so the scene continues on local stand-ins
- LOCAL SIMULATION: stand-ins: subjects\[0\] is account 1, subjects\[1\] is account 2. The Authority's question: are they one person?
- LOCAL SIMULATION: court order from the guardians' jurisdiction: SIMULATED (none exists)

## LOCAL SIMULATION: 5. 2 of 3 guardians decrypt (legal scenario 1: account to person)

- LOCAL SIMULATION: PG-1 decrypts its share of account 1's idCredPub: b41127d4158a…
- LOCAL SIMULATION: PG-3 decrypts its share of account 1's idCredPub: 88df86d34050…
- LOCAL SIMULATION: PG-1 decrypts its share of account 2's idCredPub: a17b330b61cd…
- LOCAL SIMULATION: PG-3 decrypts its share of account 2's idCredPub: b8d6aa9781a5…
- LOCAL SIMULATION: PG-1 decrypts its share of the control account's idCredPub: 984bbdf0717c…
- LOCAL SIMULATION: PG-3 decrypts its share of the control account's idCredPub: b63b0c32f03d…
- LOCAL SIMULATION: PG-2 is not asked: two of three is the threshold
- LOCAL SIMULATION: PG-1's share alone: refused (1 share(s), the threshold is 2). Interpolated anyway it gives b41127d4158a…, which matches no identity record
- LOCAL SIMULATION: PG-1 + PG-3 combined, account 1: idCredPub 95f68b7f96e6…
- LOCAL SIMULATION: PG-1 + PG-3 combined, account 2: idCredPub 95f68b7f96e6…: the same identity
- LOCAL SIMULATION: PG-1 + PG-3 combined, control: idCredPub b3ee42f8f66d…: a different identity

## LOCAL SIMULATION: 6. The identity provider looks up idCredPub

- LOCAL SIMULATION: court order for the identity provider: SIMULATED (needed again if it sits in another jurisdiction)
- LOCAL SIMULATION: IP-0 finds the identity record for 95f68b7f96e6…: firstName=SIMULATED lastName=PERSON-A countryOfResidence=ZZ idDocType=0 idDocNo=SIM-A-0001 (synthetic)
- LOCAL SIMULATION: the record also holds the linking key, encrypted in shares to PG-1, PG-2 and PG-3

## LOCAL SIMULATION: 7. The linking key finds every account of the identity

- LOCAL SIMULATION: court order for the linking key: SIMULATED
- LOCAL SIMULATION: baby-step giant-step table, 2^16 entries: 0.4 s
- LOCAL SIMULATION: PG-1 decrypts its linking-key share: 8 chunks of 32 bits, each a discrete logarithm: 0.3 s
- LOCAL SIMULATION: PG-3 decrypts its linking-key share: 8 chunks of 32 bits, each a discrete logarithm: 1.0 s
- LOCAL SIMULATION: PG-1's linking-key share alone: refused (1 share(s), the threshold is 2). Interpolated anyway, its credIds find 0 of the accounts
- LOCAL SIMULATION: PG-1 + PG-3 combined: the linking key (not printed)
- LOCAL SIMULATION: credIds for counters 0 to 25: 26 computed and matched against the accounts
- LOCAL SIMULATION: counter 0: credId ac99de94bfdc…, address 3QqRJey7XiRw3ovJWqycJbeTeQRMRBEK2RdY4qtEd1eMc19Q5h: account 1
- LOCAL SIMULATION: counter 1: credId a507a1c6fdb9…, address 454GCCoEBHGXxgpQxrEAnJZ5xkHeEfuJkLfhvsReXVgm8wSi9w: account 2
- LOCAL SIMULATION: the other 24 counters: credIds of accounts this identity has not opened
- LOCAL SIMULATION: the control account: not among them

## LOCAL SIMULATION: Result

- LOCAL SIMULATION: subjects\[0\] and subjects\[1\] (stand-ins: accounts 1 and 2): one identity, idCredPub 95f68b7f96e6…, the synthetic PERSON-A
- LOCAL SIMULATION: the linking key lists both accounts (counters \[0, 1\]) and not the control
- LOCAL SIMULATION: one guardian alone could do neither

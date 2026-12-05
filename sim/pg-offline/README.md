# sim/pg-offline: LOCAL SIMULATION of Privacy Guardian disclosure

**Everything this command shows is a LOCAL SIMULATION.** It runs Concordium's identity-disclosure
cryptography end to end on one machine, with three Privacy Guardians, an identity provider and
synthetic people that it creates itself. It reads one file, a DRP-1 pack, as the Authority's
request; it connects to nothing and decrypts no real credential.

It is the last step of the case that [`services/drp`](../../services/drp) prepares: when skipped tabs
look like malpractice across accounts, a seller can give a DRP-1 complaint pack to a competent
Authority. Whether two owner accounts belong to one person is then a question only the lawful
disclosure process can answer. This crate shows what that process does, on keys we hold.

## Run

```sh
pnpm --dir sim/pg-offline start                 # = cargo run --release --locked -- (from sim/pg-offline)
pnpm --dir sim/pg-offline start --pace-ms 120   # one line every 120 ms, for a screen recording
pnpm --dir sim/pg-offline test                  # = cargo test --release --locked (shares the start build)
```

`pnpm` only forwards to `cargo`; this directory is not a pnpm workspace package. It needs Rust 1.85
or later. CI and the verifiable build use 1.96.0, but the repository has no `rust-toolchain` file,
so a local `cargo` uses your default toolchain. Options:

| Option | Default | |
|---|---|---|
| `--drp <pack.json>` | `test/fixtures/drp-1.test-fixture.json` | The Authority's request. |
| `--out <dir>` | `sim/pg-offline/out` (ignored by git) | Where the transcripts go. |
| `--seed <label>` | `default` | Derives every key, identity and credential id. |
| `--pace-ms <n>` | `0` | Pause after each printed line (at most 5000). |
| `--no-files` | | Print only. |

A relative `--drp` or `--out` path is relative to the directory the command runs in, and
`pnpm --dir sim/pg-offline start` runs it in `sim/pg-offline`: from the repository root, pass an
absolute path (or `~/...`) or one relative to `sim/pg-offline`.

It prints the transcript as it goes, then writes it as
`LOCAL-SIMULATION-pg-offline-<YYYY-MM-DD-HHMMSS>Z.json` and `.md` (never over an existing file) and
names them on its last two lines, without the home directory: `sim/pg-offline/out/...` for the
default directory, `~/...` for one under your home. Every line a run prints, every non-blank
Markdown line, every entry of the JSON's `transcript` array and both file names carry
`LOCAL SIMULATION`, and the JSON has a top-level `"label": "LOCAL SIMULATION"`. The usage text
(`--help`, bad usage) is not a transcript and is not labelled line by line. Exit code 0
means the disclosure behaved as threshold disclosure must (the JSON's `outcome` block: two of three
guardians link accounts 1 and 2 and not the control, one guardian links nothing), 1 that it did not
or that the pack could not be read, 2 bad usage.

A run takes about 7 s with an optimized build, most of it the linking key's discrete logarithms.
The first `cargo` build compiles `concordium_base` and arkworks: 2 min 15 s for the release build on
a busy 10-core laptop, 7 min 26 s for plain `cargo test` (its own profile) on the same machine.

A sample run is kept in [`transcripts/`](transcripts).

## The real process

Concordium's documentation describes identity disclosure as "reserved for exceptional cases of
malpractice", requiring "a court order to authorise the request", in two legal scenarios
([Identity disclosure processes][idp]):

**Scenario 1, investigation of on-chain activity (account to person).**

1. The Authority obtains a court order from the Privacy Guardians' jurisdiction.
2. It presents the order to the Privacy Guardians, with the encrypted public holder identifier of
   the account under investigation, "obtained from blockchain data".
3. Each Privacy Guardian decrypts its share and returns it to the Authority.
4. With the threshold of shares ("currently 2 out of 3"), the Authority reconstructs the public
   holder identifier.
5. The Authority submits it to the identity provider (with another court order if the provider is
   in another jurisdiction).
6. The identity provider finds the matching record and sends the account holder identity record to
   the Authority.

Finding the person's other accounts after that "can be done via a full person to accounts
disclosure scenario ... or via encrypted mapping information stored in the IDP. Both are dependent
on a court order."

**Scenario 2, investigation of a person of interest (person to accounts).** The identity
providers send the matching identity records to the Authority. "Each record contains an encrypted
linking key." The Privacy Guardians decrypt their shares of it under a court order from their
jurisdiction, the Authority reconstructs the key from the threshold of shares and "retrieves the
list of all accounts associated with each account holder identity record".

In both, "all communication occurs through the Authority - there is no direct communication between
Identity Providers and Privacy Guardians." No single party can link an identity to its accounts: "A
single Privacy Guardian cannot decrypt a user's Identity Disclosure Data", and identity providers
"cannot identify a user's account" ([Principles of privacy][privacy]). A Privacy Guardian is an
"authorized entity" whose keys "enable them to decrypt partial shares of encrypted identity
information";
the linking key "allows finding all accounts of a given account holder" and "is stored in encrypted
form in the identity record" ([Glossary][glossary]).

Concordium's prototype tool for the cryptographic steps is `identity_disclosure` in
concordium-base ([source][tool]): `decrypt` and `combine` for the public holder identifier,
`decrypt-linking-key` and `combine-linking-key` for the linking key, and `compute-credids` for the
account credential ids. This crate performs the same operations with the same library functions.

## What the simulation does

| Real | In this simulation |
|---|---|
| The network's Privacy Guardians, their keys held by each guardian | PG-1, PG-2, PG-3: ElGamal key pairs on BLS12-381 G1 generated from the seed |
| An identity provider that verifies a real person | IP-0, a Pointcheval-Sanders key generated from the seed; it verifies the wallet's request with `verify_credentials_v1` and signs synthetic attributes (`firstName=SIMULATED`, `lastName=PERSON-A`, `countryOfResidence=ZZ`, `idDocNo=SIM-A-0001`) |
| The person's wallet creates account credentials; a node checks them | `create_credential` for counters 0 and 1 (accounts 1 and 2), checked with the chain's own `verify_cdi`, never sent anywhere. PERSON-B gets one credential as a control |
| An Authority with a court order | None. The DRP-1 pack stands for the request; every court order is printed as SIMULATED |
| The encrypted public holder identifier, read from the chain | The DRP-1 pack carries exactly this for each subject (`subjects[].credentials[].arData`), but encrypted to the network's guardians. The simulation states its shape, then uses account 1 for `subjects[0]` and account 2 for `subjects[1]` |
| Two of three guardians decrypt their shares; the Authority combines them | PG-1 and PG-3 decrypt (`SecretKey::decrypt` of `encIdCredPubShare`); `reveal_id_cred_pub` combines. PG-1 alone is refused, and its share interpolated alone matches no record |
| The identity provider looks the identifier up | `IdentityProvider::find` over IP-0's records returns PERSON-A's synthetic record |
| Guardians decrypt their linking-key shares; the Authority reconstructs it and lists the accounts | PG-1 and PG-3 decrypt their shares from the record (eight 32-bit chunks in the exponent, baby-step giant-step with 2^16 entries); `reveal_prf_key` combines; credential ids for counters 0 to 25 are `g^(1/(key + counter))` and the account address is SHA-256 of the credential id. Counters 0 and 1 are accounts 1 and 2; the control is not found |

The two accounts look unrelated on chain (different credential ids, addresses and ciphertexts).
Disclosed, both give the same idCredPub, the one IP-0 issued to PERSON-A.

## Simulated and real

- **Simulated:** every key (guardians, identity provider, the global context, derived from a local
  label instead of a genesis), the people and their identities, the accounts, the Authority and the
  court orders, and the link between the pack's subjects and the local accounts.
- **Real:** the cryptography. `concordium_base` 11.0.0's identity issuance, credential creation and
  check, and disclosure functions are the code Concordium's own tools use.
- **Real when the pack has one:** the DRP-1 pack's anchor. The transcript names the RegisterData
  transaction the pack records, labelled as not checked offline; check it with
  `pnpm --dir services/drp drp verify <root> --pack <pack.json> --key <key.hex> --check-anchor`.
  The default pack is a test fixture with no anchor, so nothing from it is real.
- **Not done:** no real credential is decrypted. A testnet credential's shares are encrypted to
  Concordium's own Privacy Guardians, and only they hold the keys. A test shows that guardians with
  the same identities 1, 2, 3 but other keys reveal nothing.

The transcript never copies an account, a credential id or an encrypted share from the pack (as
`services/drp`'s own logs do not): it gives the pack's SHA-256, root, anchor, counts and the shape
of each subject's first credential. With `--drp` it names the pack by its file name only, so no
home directory reaches a transcript.

## The DRP-1 pack

`test/fixtures/drp-1.test-fixture.json` is a TEST FIXTURE (synthetic). `services/drp` builds it
from its test-only fake chain (two owner accounts derived from public labels, three defaulted tabs)
with the pack key `SHA-256("opentab test-only seed: drp pg-offline fixture pack")`. Its bureau
(`<9000000000000000000,0>`) and its agent tokens (9000000000000000012 and up) are synthetic ids that
no testnet contract or agent can have, so the pack names no real operator. Its `purpose` says that
it is a synthetic test fixture and that no value in it is chain data, in place of DRP-1's fixed
wording. Its `network` field is testnet's id, and it has no anchor. The transcript reports the
network field as a field and copies no `purpose`. `services/drp/test/pgSimFixture.test.ts` fails
when it is no longer the pack that service builds and verifies, or when it names a real id;
regenerate it with

```sh
UPDATE_PG_SIM_FIXTURE=1 pnpm --dir services/drp exec vitest run test/pgSimFixture.test.ts
```

A pack from the golden path's `drp` leg (kept with the claimant, `~/.opentab/golden-path/drp/packs/<run id>/pack.json`,
never in the repository) can be passed with `--drp`; its anchor transaction is then real. The
simulation needs a pack that names at least two owner accounts.

This crate reads the fields it needs and checks the format, the hex shapes and that the anchor
payload is `"OTDRP1" ‖ root`. It does not recompute the root: that needs the claimant's pack key
and is what `drp verify` does.

## Tests

`pnpm --dir sim/pg-offline test` (about 20 s after the build):

- `test/disclosure.rs`: every pair of the three guardians reveals idCredPub for both accounts; one
  guardian is refused, and its share alone is not idCredPub and matches no record; a guardian
  listed twice is refused, even beside a second guardian (`[1, 1, 3]`), because interpolating a
  repeated share gives a wrong value; the revealed idCredPub is the same for both accounts and is PERSON-A's record
  at IP-0; a credential of another identity reveals another idCredPub, and shares mixed across
  credentials match nothing; guardian keys of another network reveal nothing; the linking key from
  any two shares finds exactly counters 0 and 1 and not the control, and one share finds nothing;
  the seed fixes keys, identities and credential ids.
- `test/cli.rs`: the command on the fixture exits 0, every stdout line, non-blank Markdown line and
  JSON `transcript` entry carries the label, both file names start with `LOCAL-SIMULATION-`, the
  written `outcome` is as expected, no subject value of the pack is in any output, the output
  reports the fixture's network as a field and never says "on testnet", and stdout never shows the
  home directory; a pack with one subject, a wrong anchor payload or another format is refused; bad
  usage exits 2.
- Unit tests for the transcript rendering, the pack's hex checks and how written paths are shown.

## Its own workspace

The crate has a `[workspace]` table and its own `Cargo.lock`, like `contracts/tab_bureau_props`. The
root `Cargo.lock` is part of `tab_bureau`'s verifiable build source archive; adding this crate to
the root workspace would add `concordium_base`'s identity layer to it and change that archive. The
lock file here was seeded from the root one and adds no crate version of its own, so `--offline`
builds work from the root workspace's crate cache. Dependencies are optimized in test builds too:
unoptimized arkworks makes the discrete logarithms tens of times slower.

It is not in CI: a cold build of `concordium_base` and arkworks takes more than two minutes (see
Run), too long for a step that guards a local simulation. Run `pnpm --dir sim/pg-offline test`
after changing this crate. `services/drp`'s CI tests do cover its input: they fail when the
fixture pack drifts from DRP-1.

## Sources

- [Identity disclosure processes][idp], Concordium documentation (fetched 25 Nov 2026).
- [Principles of privacy][privacy], Concordium documentation.
- [Glossary][glossary] (Identity disclosure, Identity record, Linking key, Privacy guardian),
  Concordium documentation.
- [`identity_disclosure.rs`][tool], concordium-base `rust-bins`: Concordium's prototype tool for the
  same steps.
- [`concordium_base` 11.0.0](https://docs.rs/concordium_base/11.0.0/concordium_base/id/index.html):
  `id::anonymity_revoker`, `id::account_holder`, `id::identity_provider`, `id::chain`.

[idp]: https://docs.concordium.com/en/mainnet/learn/identity/identity-disclosure-processes.html
[privacy]: https://docs.concordium.com/en/mainnet/learn/identity/principles-of-privacy.html
[glossary]: https://docs.concordium.com/en/mainnet/technical-reference/glossary.html
[tool]: https://github.com/Concordium/concordium-base/blob/main/rust-bins/src/bin/identity_disclosure.rs

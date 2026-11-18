# Security

## Secrets policy

- **No keys in the repository, ever.** Not in code, tests, fixtures, CI logs or commit history.
  `.gitignore` blocks the common file names, but the rule is about content, not names.
- Account keys (agent wallets, sponsors, relay, deployer, admin, verifier anchor account) live in
  `@ccd-agent-kit/ccd-signer` (encrypted file backend, YubiKey optional) on the host that uses them.
- Session keys and the Bureau attestor key live only in `keyd`, which exposes typed,
  policy-checked signing and has no endpoint that signs arbitrary bytes.
- LLM agents never hold keys and have no signing or payment tool.
- Test vectors use fixed throwaway seeds that are clearly labelled and never funded.
- Nobody is ever asked for a seed phrase. Owners sign in Browser Wallet.

## Reporting

Please report vulnerabilities privately through GitHub security advisories on this repository.
This is testnet software; do not use it with real funds.

# Runbook: the web app

This deploys `apps/web` (the consent page, onboarding companion, dashboard, standing explorer and
verify page) as one Railway service in the `opentab` project. The app and its routes are described
in `apps/web/README.md`.

One build serves any domain: the browser reads every service URL from `GET /config.json`, which the
server builds from its environment. Nothing in the image names a domain.

## What you need

- The indexer, the facilitator and the Bureau attestor deployed, each on its own https URL.
- `tab_bureau` deployed (`docs/deployments/testnet.json`, instance index `13064` today).
- The domain for the web app (for example `app.<domain>`), or Railway's generated domain until it is
  bought.
- Optional: the published evidence bundle for `/verify`.

## 1. Create the service

1. In the Railway project `opentab`, add a service from the GitHub repository.
2. Settings → Build: builder **Dockerfile**, Dockerfile path `apps/web/Dockerfile`, root directory
   `/` (the build needs the whole pnpm workspace).
3. Settings → Deploy: health check path `/healthz`.
4. Railway sets `PORT`; the server listens on it.

## 2. Set the variables

| Variable | Value |
|---|---|
| `INDEXER_URL` | `https://<indexer host>` |
| `FACILITATOR_URL` | `https://<facilitator host>` |
| `VERIFIER_URL` | `https://<attestor host>` |
| `BUREAU_INDEX` | `13064` |
| `NETWORK` | `testnet` |
| `EVIDENCE_URL` | the bundle's https URL, or `/evidence/demo.json` if it ships in the build (step 5) |

All values are public; none of them is a secret. Use Railway's reference variables
(`https://${{indexer.RAILWAY_PUBLIC_DOMAIN}}`) if the services run in the same project, so a domain
change does not need a manual edit here. The server refuses to start, and logs which variable is
wrong, if a URL is not https or the bureau index is not a number.

## 3. Allow the web origin at each service

The browser calls the three services directly, so each must answer CORS for the web app's origin
(`https://app.<domain>`, and the Railway domain while it is in use):

- attestor: `CORS_ORIGINS` (see `services/verifier/README.md`);
- indexer and facilitator: their CORS setting for browser origins.

The page's Content-Security-Policy only allows calls to the three configured origins, so a service
that is not configured cannot be reached from the page at all.

## 4. Custom domain

1. Settings → Networking → Custom domain: add `app.<domain>`.
2. At the DNS provider, create the CNAME record Railway shows. Railway issues the TLS certificate.
3. Add `https://app.<domain>` to the services' CORS lists (step 3).
4. The server sends HSTS (two years, subdomains included), so serve the domain over https only.

No rebuild is needed when the domain changes: only the services' CORS lists and, if they moved, the
three URL variables.

## 5. Evidence bundle (optional)

Either host the bundle anywhere on https and set `EVIDENCE_URL` to it (its origin is added to the
CSP), or put it at `apps/web/public/evidence/demo.json` before the build and set
`EVIDENCE_URL=/evidence/demo.json`. Visitors can also load a bundle file from disk on `/verify`.

## 6. Check the deployment

```sh
curl -s https://app.<domain>/healthz                 # {"status":"ok"}
curl -s https://app.<domain>/config.json             # the four URLs and the bureau index
curl -sI https://app.<domain>/line/7 | grep -i -E 'content-security-policy|strict-transport|x-frame'
```

Then, in a browser:

- `/` renders, and the footer and labels are present;
- `/dashboard` shows measurements or "not measured yet" (never placeholder numbers);
- `/verify` (the hosted record `latest.json`): every transaction "✓ on chain"; the lines pass on the
  node ("✓ All N lines pass on the node", or "✓ The line passes on the node" for one); the record's
  one verdict above the details is ✓; the voucher and receipt signatures of its receipt log verify
  in the browser (the hosted records from 28 Nov 2026 on carry the 400-call burst's log; those of
  25 and 26 Nov 2026 carry none, and then the page says "! This record carries no receipt log"); and
  the "Not checked on this page" line names what is left to `opentab verify demo`;
- `/verify/<id>` of a golden-path record from the run list: "✓ All N voucher and receipt signatures
  verify in this browser", and its CI line passes on the node; a contract-operations record
  (`<date>-contract-ops-<time>Z`) opens there too, as kind `ops`;
- an unknown path such as `/no-such-page` answers 404 with the app's not-found page, and any path
  with a segment that starts with a dot (`/.env`, `/.git/config`) answers 404:

  ```sh
  curl -s -o /dev/null -w '%{http_code}\n' https://app.<domain>/no-such-page   # 404
  curl -s -o /dev/null -w '%{http_code}\n' https://app.<domain>/.git/config    # 404
  ```

- `/line/<buyer token>` shows the terms and their hash, and the developer console shows no
  Content-Security-Policy violations.

## 7. First line on testnet

Opening a line needs, on testnet:

- a funded `SPONSOR` account behind the facilitator (it pays the `openLine` fee);
- a funded `ANCHOR` account behind the attestor (about €0.02 per proof anchor);
- the attestor's key allow-listed in `tab_bureau`;
- the owner's account in Concordium Browser Wallet, set to testnet, with a test identity from an
  accepted identity provider, and the buyer agent registered with an active `ccdtab:session-v1` key.

Open `https://app.<domain>/line/<token>` (the CLI's `opentab line open` produces the link with the
terms in its fragment), connect the owner's account, prove eligibility, then open the line. The
page follows the transaction until the indexer reports `LineOpened`.

## Logs

One JSON line per request: method, the first path segment, status and duration. Paths after the
first segment (which can carry account addresses), queries and bodies are never logged.

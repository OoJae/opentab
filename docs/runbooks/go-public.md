# Runbook: making the repository public

The repository `OoJae/opentab` is private, and with it the release `tab_bureau-v1` (the bureau's
source archive) and every link into GitHub. This is the checklist for the day it becomes public.
Who: the repository owner, who alone can change its visibility and settings. Written 29 Nov 2026;
none of it has been done yet. Nothing here sends a transaction.

Go through it in order. Items 1 to 4 come **before** the switch: once the repository is public,
its whole history, its releases, and the logs and artifacts of past workflow runs can be read and
copied by anyone, and making it private again does not take back what was copied.

## Before the switch

1. **Scan the whole history for secrets again**, with the current rules, on a fresh clone (so
   nothing untracked or ignored is in the way):

   ```sh
   git clone git@github.com:OoJae/opentab.git /tmp/opentab-public-check && cd /tmp/opentab-public-check
   gitleaks git . --config .gitleaks.toml --redact --no-banner --exit-code 1
   ```

   CI runs the same scan on every push (`ci.yml`, job `secrets`), but run it here too, on the
   commit you will publish, with gitleaks 8.30.1 or later. Any finding stops the switch: a key in
   history must be treated as leaked (move funds, revoke it in CIS-8, replace it), and only then
   removed from history. Also read the latest CI run's `secrets` job.
2. **Decide the commit e-mail address.** Every commit carries its author's e-mail address, which
   becomes public with the history (list them with `git log --format='%ae' | sort -u`). Either
   keep it, or rewrite the history to a GitHub `noreply` address before the switch
   (`git filter-repo --mailmap`). Rewriting changes every commit hash after the first rewritten
   one, and commit hashes are cited in the repository: the run records' "Produced by" lines, the
   pinned-commit table in [`freeze.md`](freeze.md), the decisions log, the release tag
   `tab_bureau-v1` and the commits named in docs and CHANGELOG entries. Choose before the switch,
   not after: after it, the old history may already be copied. For future commits, set
   `git config user.email <id>+<user>@users.noreply.github.com`, and turn on GitHub's "Block
   command line pushes that expose my email" (account settings, Emails).
3. **Read the past workflow runs.** Their logs, job summaries and unexpired artifacts become
   readable with the repository: the nightly's `e2e-runs` and `golden-path-state` artifacts (receipt
   stores, keyd lane state and plans; no key), the uptime and audit summaries. Secrets are masked in
   logs, but check the newest runs of each workflow for anything that should not be public, and
   delete those runs (`gh run delete <id>`) if needed.
4. **Read the repository for personal data** one more time: no person's name in decision records,
   no review contacts, no e-mail address outside the commit metadata
   (`git grep -n -I -E '[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[a-z]{2,}' -- ':!pnpm-lock.yaml'`, and
   read what it finds).

## The switch

5. Settings, General, Danger Zone, "Change repository visibility", Public.

## Right after it

6. **Private vulnerability reporting**: Settings, Code security, "Private vulnerability reporting",
   Enable. Then [`SECURITY.md`](../../SECURITY.md)'s "Report a vulnerability" path works for anyone:
   update its "Today the repository is private" paragraph (item 11).
7. **Secret scanning and push protection**: Settings, Code security, enable "Secret Protection"
   (secret scanning) and "Push protection", so a pushed key is blocked before it lands. Turn on
   Dependabot alerts there too.
8. **Protect `main`**: a branch ruleset that blocks force pushes and deletion and requires the
   `ci.yml` checks (`typescript`, `contract`, `secrets`) to pass before a merge. Keep the
   `testnet-nightly` environment limited to `main`, and add a required reviewer to it. Under
   Settings, Actions, General, require approval before workflows run for pull requests from
   outside collaborators: the nightly's secrets must never reach a fork's code.
9. **Check the bureau module on CCDExplorer.** With the release public, the module's source link
   resolves, so the module alone verifies:

   ```sh
   cargo concordium verify-build --module tab_bureau-sourcelink.wasm.v1
   ```

   It must download the archive from the link in its build info and print "Source and module
   match." Then open `https://ccdexplorer.io/testnet/module/ab406c91f7f46490222bea01101c9d0cc7185f01052bf08499300f263907d96d`
   and check that it shows the module as verified, and that `<13064,0>` runs it (do the same for
   the earlier module `1d75944dfd9882a0b8f3b6106f1718529b6ad5164ad5c53c5d883f7fe2730ab0`, release
   `tab_bureau-v1`)
   ([`docs/verify-kit.md`](../verify-kit.md), "The bureau module"). Record the result, with the
   date, in the decisions log.
10. **The uptime workflow's schedule.** Actions minutes are free for a public repository, so set
    `.github/workflows/uptime.yml`'s cron from `*/30 * * * *` to `*/15 * * * *` (its header says
    so), and update its test (`infra/test/uptime.test.ts`, "every 30 minutes while the repository is
    private") and the sentences that state the schedule (item 11). GitHub sends its failure e-mail
    to whoever last changed the `cron` line, so that person must be watching.
11. **Update every "private" sentence** in one commit, the same day. Find them with
    `git grep -n -i -e 'private until' -e 'repository is private' -e 'once the repository is public' -e 'once the release is public'`.
    On 29 Nov 2026 they were:
    - `README.md` ("What runs on testnet": the release and the link are private until submission;
      the uptime workflow's schedule);
    - `SECURITY.md` ("Reporting a vulnerability");
    - `docs/verify-kit.md` ("The bureau module": who can download the release, and the step that
      works once the release is public);
    - `docs/decisions.md` (the entries that say so; add a dated entry rather than editing old ones);
    - `docs/runbooks/freeze.md` ("Watching the window": the uptime workflow's schedule);
    - `infra/railway/README.md` (the files table: the uptime workflow's schedule);
    - `.github/workflows/uptime.yml` and `verify-demo.yml` (their headers about billed minutes);
    - the web app's `/build` page (`apps/web/src/pages/BuildPage.tsx`), which says some commands run
      in a clone of the repository: say where the clone comes from.
12. **Check the links from outside.** In a browser that is not signed in to GitHub, open the
    release `https://github.com/OoJae/opentab/releases/tag/tab_bureau-v1`, the CHANGELOG link in the
    CLI's npm page, and the repository links of the web app's `/build` and `/guides/agent-wallet`.
    Each must open without a sign-in.
13. Run the uptime check and the verify kit once more (`node scripts/ops/uptime.ts`,
    `npx @useopentab/cli verify demo`), and write the switch, with its date and what was checked,
    in the decisions log.

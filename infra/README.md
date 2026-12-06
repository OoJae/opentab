# infra (@opentab/infra)

The Railway deployment of OpenTab: [railway/README.md](railway/README.md) has the services, how
secrets reach a container, the Claude API key and domain steps, domain day
(`scripts/deploy/domain-day.ts`), and the first-deployment order.

- `railway/topology.ts`: every service as data; `railway/generate.ts` renders `railway/services.json`
  and each service's Dockerfile from it (`pnpm --dir infra generate`; CI runs `pnpm --dir infra check`).
- `entrypoint.mjs`: the container entrypoint (base64 secrets to 0600 files on a tmpfs, a re-exec so
  no process keeps the secret variables, keyd beside the service as its own user, privilege drop,
  signal forwarding).
- `image-check.mjs`: what `.github/workflows/images.yml` runs as the service of each built image,
  through the entrypoint as root: the service's uid (1000) and commit, and, given a TEST-ONLY keyd
  key, keyd on its own uid (1001) answering on its socket while its lane state stays closed to the
  service.
- `cvs/`: the credential-verification-service image with a busybox entrypoint for its secret.
- `cards/<role>/`: onboarding's pinned agent cards, served by each agent (`CARDS_DIR`).
- `test/`: the topology and generated files, the entrypoint (including a real keyd, and its own
  environment read back through `/proc/<pid>/environ` or `ps eww`), the secrets
  script (`scripts/deploy/railway-secrets.ts`: its dry run, and a run against a stand-in `railway`
  binary), `scripts/testnet/register-agents.ts` (its dry run and its exports), the domain-day
  orchestrator (`scripts/deploy/domain-day.ts`, against in-memory fakes of Railway, DNS, git and
  register-agents: order, dry run, resume after a failure in every step, idempotency), the
  CCDExplorer link checker (`scripts/ci/check-explorer-links.ts`, run records and their `.md`
  companions), the CI line's validity (`scripts/ci/ci-line-validity.ts`), the secret scan's
  configuration (`.gitleaks.toml`), the GitHub workflows, the review tool (`scripts/ops/review.ts`),
  the names-only Railway drift check (`scripts/ops/railway-drift.ts`), the backup
  (`scripts/ops/backup.ts`, against a stand-in `railway` binary) and the image check
  (`image-check.mjs`, through the entrypoint with a TEST-ONLY keyd key).

```sh
pnpm --dir infra exec vitest run
pnpm --dir infra typecheck
```

No test runs a Railway command, deploys or sends a transaction.

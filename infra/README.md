# infra (@opentab/infra)

The Railway deployment of OpenTab: [railway/README.md](railway/README.md) has the services, how
secrets reach a container, the Claude API key and domain steps, and the first-deployment order.

- `railway/topology.ts`: every service as data; `railway/generate.ts` renders `railway/services.json`
  and each service's Dockerfile from it (`pnpm --dir infra generate`; CI runs `pnpm --dir infra check`).
- `entrypoint.mjs`: the container entrypoint (base64 secrets to 0600 files on a tmpfs, a re-exec so
  no process keeps the secret variables, keyd beside the service as its own user, privilege drop,
  signal forwarding).
- `cvs/`: the credential-verification-service image with a busybox entrypoint for its secret.
- `cards/<role>/`: onboarding's pinned agent cards, served by each agent (`CARDS_DIR`).
- `test/`: the topology and generated files, the entrypoint (including a real keyd, and its own
  environment read back through `/proc/<pid>/environ` or `ps eww`), the secrets
  script (`scripts/deploy/railway-secrets.ts`, dry run only) and the CCDExplorer link checker
  (`scripts/ci/check-explorer-links.ts`).

```sh
rtk proxy pnpm --dir infra exec vitest run
pnpm --dir infra typecheck
```

No test runs a Railway command, deploys or sends a transaction.

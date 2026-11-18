# @opentab/facilitator. Build from the repository root:
#   docker build -f services/facilitator/Dockerfile -t opentab-facilitator .
# Run with the key files mounted read-only from outside the repository:
#   docker run --env-file services/facilitator/.env \
#     -v "$HOME/opentab-keys:/keys:ro" -e SPONSOR_KEY_FILE=/keys/sponsor.export \
#     -e RELAY_KEY_FILE=/keys/relay.export -p 8402:8402 opentab-facilitator
FROM node:26-slim

ENV CI=true
# Node 25+ no longer bundles corepack; install the pinned pnpm directly.
RUN npm install -g pnpm@11.1.2

WORKDIR /repo
# The workspace packages are consumed as TypeScript source and run with tsx.
COPY . .
RUN pnpm install --frozen-lockfile && chown -R node:node /repo

USER node
WORKDIR /repo/services/facilitator
ENV NODE_ENV=production
EXPOSE 8402
HEALTHCHECK --interval=30s --timeout=5s CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8402)+'/healthz').then(r=>process.exit(r.status===503?1:0)).catch(()=>process.exit(1))"
CMD ["pnpm", "start"]

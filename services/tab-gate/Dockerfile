# @opentab/tab-gate. Build from the repository root:
#   docker build -f services/tab-gate/Dockerfile -t opentab-tab-gate .
# Run next to keyd (the seller session key never enters this container) with its socket mounted:
#   docker run --env-file services/tab-gate/.env \
#     -v "$HOME/.opentab/run:/run/opentab" -e KEYD_SOCKET=/run/opentab/keyd.sock \
#     -v tab-gate-data:/data -p 8403:8403 opentab-tab-gate
FROM node:26-slim

ENV CI=true
# Node 25+ no longer bundles corepack; install the pinned pnpm directly.
RUN npm install -g pnpm@11.1.2

WORKDIR /repo
# The workspace packages are consumed as TypeScript source and run with tsx.
COPY . .
RUN pnpm install --frozen-lockfile && mkdir -p /data && chown -R node:node /repo /data

USER node
WORKDIR /repo/services/tab-gate
ENV NODE_ENV=production
EXPOSE 8403
HEALTHCHECK --interval=30s --timeout=5s CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8403)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["pnpm", "start"]

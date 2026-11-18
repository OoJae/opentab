# The Bureau attestor image. Build from the repository root (the pnpm workspace):
#   docker compose -f services/verifier/docker-compose.yml build attestor
# Files excluded from the build context are listed in Dockerfile.dockerignore (keys, env files,
# node_modules and build output never enter the image).

FROM node:26.0.0-bookworm-slim

WORKDIR /app
RUN npm install --global pnpm@11.1.2 && mkdir -p /data

# The whole workspace is copied so the frozen lockfile matches; only the verifier runs.
COPY . .
RUN pnpm install --frozen-lockfile

ENV NODE_ENV=production
USER node
EXPOSE 8080
CMD ["./node_modules/.bin/tsx", "services/verifier/src/main.ts"]

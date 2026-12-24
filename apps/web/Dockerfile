# Build from the repository root: docker build -f apps/web/Dockerfile .
# NEXT_PUBLIC_* values are compiled in, so changing one needs a new build.
FROM node:22-slim AS build
WORKDIR /repo
RUN npm install --global pnpm@10.28.0
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc tsconfig.base.json ./
COPY packages/config packages/config
COPY packages/protocol packages/protocol
COPY packages/sdk packages/sdk
COPY apps/web apps/web
COPY deployments deployments
RUN pnpm install --frozen-lockfile --filter "@infer/web..."
ARG NEXT_PUBLIC_CHAIN_ID
ARG NEXT_PUBLIC_SITE_URL
ARG NEXT_PUBLIC_STAGE
ARG NEXT_PUBLIC_TOKEN_ADDRESS
ARG NEXT_PUBLIC_TOKEN_RPC
ARG NEXT_PUBLIC_VAULT_ADDRESS
ARG NEXT_PUBLIC_RPC_PRIMARY
ARG NEXT_PUBLIC_RPC_SECONDARY
ARG NEXT_PUBLIC_API_URL
ARG NEXT_PUBLIC_GATEWAY_URL
ARG NEXT_PUBLIC_EVIDENCE_URL
ARG NEXT_PUBLIC_MARKETPLACE_URL
ARG NEXT_PUBLIC_FAUCET_URL
ARG NEXT_PUBLIC_POINTS
ARG NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID
ARG ALLOW_MISSING_DEPLOYMENT
ARG DEPLOYMENT_URL
ENV NEXT_STANDALONE=1 NEXT_TELEMETRY_DISABLED=1
# Without a chain id the build would silently be one for a local chain.
RUN test -n "$NEXT_PUBLIC_CHAIN_ID"
RUN node apps/web/scripts/fetch-deployment.mjs && pnpm --filter "@infer/web..." build

FROM node:22-slim
WORKDIR /app
COPY --from=build --chown=root:root /repo/apps/web/.next/standalone ./
COPY --from=build --chown=root:root /repo/apps/web/.next/static apps/web/.next/static
COPY --from=build --chown=root:root /repo/apps/web/public apps/web/public
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 HOSTNAME=0.0.0.0 PORT=3000
USER node
EXPOSE 3000
CMD ["node", "apps/web/server.js"]

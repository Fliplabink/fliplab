# Build from the repository root: docker build -f services/faucet/Dockerfile .
FROM node:22-slim AS build
WORKDIR /repo
RUN npm install --global pnpm@10.28.0
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc tsconfig.base.json ./
COPY packages/config packages/config
COPY packages/protocol packages/protocol
COPY services/faucet services/faucet
RUN pnpm install --frozen-lockfile --filter "@infer/faucet..."
RUN pnpm --filter "@infer/faucet..." build
RUN pnpm --filter @infer/faucet deploy --legacy --prod /out

FROM node:22-slim
WORKDIR /app
COPY --from=build --chown=root:root /out ./
COPY scripts/docker/healthcheck.mjs /healthcheck.mjs
RUN mkdir /data && chown node:node /data
ENV NODE_ENV=production FAUCET_STATE_DIR=/data
USER node
EXPOSE 4006
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s CMD ["node", "/healthcheck.mjs", "4006"]
CMD ["node", "dist/index.js"]

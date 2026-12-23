# Build from the repository root: docker build -f services/mcp/Dockerfile .
FROM node:22-slim AS build
WORKDIR /repo
RUN npm install --global pnpm@10.28.0
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc tsconfig.base.json ./
COPY packages/config packages/config
COPY packages/protocol packages/protocol
COPY services/mcp services/mcp
RUN pnpm install --frozen-lockfile --filter "@infer/mcp..."
RUN pnpm --filter "@infer/mcp..." build
RUN pnpm --filter @infer/mcp deploy --legacy --prod /out

FROM node:22-slim
WORKDIR /app
COPY --from=build --chown=root:root /out ./
COPY scripts/docker/healthcheck.mjs /healthcheck.mjs
COPY apps/web/src/content/docs /app/docs
ENV NODE_ENV=production DOCS_DIR=/app/docs
USER node
EXPOSE 4005
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s CMD ["node", "/healthcheck.mjs", "4005"]
CMD ["node", "dist/index.js"]

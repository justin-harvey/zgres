# Zettel-Gres application image: zettel-api, zettel-worker, zettel-mcp, the
# zg admin CLI and the operator scripts, one image (ADR-0001 D18). Node 24
# runs the TypeScript sources directly (type stripping), so there is no
# build step and the image runs exactly the code the tests ran.
#
#   docker build -f deploy/Dockerfile -t zgres .
#   docker run --rm zgres                                   # zettel-api
#   docker run --rm zgres packages/worker/src/main.ts       # worker
#   docker run --rm -i zgres packages/mcp/src/main.ts       # MCP over stdio
#   docker run --rm zgres packages/cli/src/main.ts help     # zg
#   docker run --rm zgres scripts/migrate.ts                # migrations

# Pinned digest (node 24.24.0, bookworm-slim, multi-arch index).
FROM node:24-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8 AS deps
RUN npm install -g pnpm@12.29.0 && npm cache clean --force
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/api/package.json packages/api/
COPY packages/cli/package.json packages/cli/
COPY packages/control-center/package.json packages/control-center/
COPY packages/core/package.json packages/core/
COPY packages/llm/package.json packages/llm/
COPY packages/mcp/package.json packages/mcp/
COPY packages/sme/package.json packages/sme/
COPY packages/store/package.json packages/store/
COPY packages/worker/package.json packages/worker/
RUN pnpm install --frozen-lockfile --prod --ignore-scripts

FROM node:24-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8
ARG VERSION=dev
LABEL org.opencontainers.image.title="zgres" \
      org.opencontainers.image.description="Zettel-Gres: governed graph memory for small local LLMs" \
      org.opencontainers.image.source="https://github.com/justin-harvey/zgres" \
      org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.licenses="MIT"
ENV NODE_ENV=production ZG_VERSION=${VERSION}
WORKDIR /app
COPY --from=deps --chown=node:node /app /app
COPY --chown=node:node package.json tsconfig.base.json ./
COPY --chown=node:node db/migrations db/migrations
COPY --chown=node:node scripts scripts
COPY --chown=node:node packages packages
USER node
EXPOSE 8787 8788 8789
HEALTHCHECK --interval=10s --timeout=3s --retries=6 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8787)+'/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
ENTRYPOINT ["node"]
CMD ["packages/api/src/main.ts"]

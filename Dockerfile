FROM --platform=$BUILDPLATFORM oven/bun:1.4.2-slim@sha256:cb3bbbb08e13a4a2ff400f24c7a2a1d5efa83f6ef8544d52d95a519631e2fc61 AS dependencies
WORKDIR /app
COPY package.json bun.lock ./
COPY client/package.json client/
COPY server/package.json server/
RUN bun install --frozen-lockfile --production

FROM oven/bun:1.4.2-slim@sha256:cb3bbbb08e13a4a2ff400f24c7a2a1d5efa83f6ef8544d52d95a519631e2fc61
WORKDIR /app
ENV NODE_ENV=production
COPY --from=dependencies /app ./
COPY LICENSE NOTICE ./
COPY client/src client/src
COPY server/src server/src
USER bun
EXPOSE 3971
HEALTHCHECK --interval=5s --timeout=3s --start-period=10s --retries=12 \
  CMD ["bun", "-e", "const {ok} = await fetch(`http://127.0.0.1:${process.env.SEARCH_HTTP_PORT ?? 3971}/readyz`); process.exit(ok ? 0 : 1)"]
CMD ["bun", "server/src/main.ts"]

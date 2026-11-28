FROM docker.io/oven/bun:1-alpine
WORKDIR /app

ENV NODE_ENV=production
ENV PORT=8318
ENV DATA_DIR=/data
ENV TZ=America/Chicago

RUN apk add --no-cache tzdata

COPY package.json bun.lock* ./
RUN bun install --frozen-lockfile --production

COPY src ./src
COPY public ./public

RUN mkdir -p /data

EXPOSE 8318

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- "http://127.0.0.1:${PORT:-8318}/healthz" >/dev/null 2>&1 || exit 1

CMD ["bun", "src/index.ts"]

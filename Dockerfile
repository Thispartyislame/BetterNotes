# BetterNotes home server. Multi-arch base image: runs on Raspberry Pi (arm64 / armv7) and x86.
FROM node:22-alpine

ENV NODE_ENV=production \
    PORT=8080 \
    DATA_DIR=/data \
    PUBLIC_DIR=/app/public \
    AUDIOBOOKS_DIR=/audiobooks

WORKDIR /app
COPY server/package.json server/package-lock.json ./server/
RUN cd server && npm ci --omit=dev && npm cache clean --force

COPY server/*.js ./server/
COPY public ./public

# Run as the unprivileged "node" user; /data holds all notes, workouts and push keys.
RUN mkdir -p /data && chown node:node /data
USER node
VOLUME ["/data"]
EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
  CMD wget -qO- http://127.0.0.1:8080/api/health >/dev/null || exit 1

CMD ["node", "server/server.js"]

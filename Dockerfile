FROM node:22-alpine

WORKDIR /app

COPY package.json server.mjs game.mjs party.mjs qr.mjs telemetry.mjs ./
COPY public ./public

RUN mkdir -p /app/data \
  && chown -R node:node /app

ENV NODE_ENV=production
ENV PORT=3225
ENV ROOM_DB=/app/data/rooms.sqlite

USER node
EXPOSE 3225

HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:3225/api/health').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "--no-warnings", "server.mjs"]

# FreeNexaNode v2 — two-stage build.
# Stage 1 downloads the official Xray-core release (SHA256 verified) and keeps only
# the binary; stage 2 is a bare Node runtime with no npm, no build tools, no geo data.
FROM node:22-alpine AS fetch
WORKDIR /app
ENV XRAY_SKIP_GEO=1
COPY package.json ./
COPY scripts ./scripts
RUN node scripts/download-xray.js

FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production \
    PORT=3000 \
    XRAY_BIN=/app/xray/xray
COPY --from=fetch /app/xray ./xray
COPY package.json ./
COPY server.js ./
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=3s --start-period=15s --retries=3 \
  CMD node -e "require('http').get('http://127.0.0.1:'+(process.env.PORT||3000)+'/healthz',r=>process.exit(r.statusCode===200?0:1)).on('error',()=>process.exit(1))"
CMD ["node", "server.js"]

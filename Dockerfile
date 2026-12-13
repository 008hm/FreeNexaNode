FROM node:22-bookworm-slim

# 构建时下载官方 Xray-core(固定版本 + SHA256 校验),打进镜像,运行时不再下载
ARG XRAY_VERSION=v26.11.9
RUN apt-get update \
 && apt-get install -y --no-install-recommends curl unzip ca-certificates \
 && rm -rf /var/lib/apt/lists/* \
 && mkdir -p /app/xray \
 && curl -fsSL -o /tmp/xray.zip "https://github.com/XTLS/Xray-core/releases/download/${XRAY_VERSION}/Xray-linux-64.zip" \
 && curl -fsSL -o /tmp/xray.zip.dgst "https://github.com/XTLS/Xray-core/releases/download/${XRAY_VERSION}/Xray-linux-64.zip.dgst" \
 && EXPECTED=$(grep -oE 'SHA2-256=[[:space:]]*[0-9a-fA-F]{64}' /tmp/xray.zip.dgst | grep -oE '[0-9a-fA-F]{64}') \
 && ACTUAL=$(sha256sum /tmp/xray.zip | cut -d' ' -f1) \
 && [ -n "$EXPECTED" ] && [ "$EXPECTED" = "$ACTUAL" ] \
 && unzip -o /tmp/xray.zip -d /app/xray \
 && chmod +x /app/xray/xray \
 && rm -f /tmp/xray.zip /tmp/xray.zip.dgst

WORKDIR /app
COPY package.json server.js ./
EXPOSE 3000
CMD ["node", "server.js"]

# syntax=docker/dockerfile:1

# Downloads Kiro CLI with the official installer, which verifies the archive checksum.
FROM node:22-bookworm-slim AS kiro-cli
ARG KIRO_CLI_VERSION=3.11.1
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl unzip \
 && rm -rf /var/lib/apt/lists/*
RUN curl -fsSL https://cli.kiro.dev/install -o /tmp/install.sh \
 && mkdir -p /opt/kiro \
 && cd /opt/kiro \
 && HOME=/opt/kiro bash /tmp/install.sh --no-modify-path --version "$KIRO_CLI_VERSION" </dev/null \
 && /opt/kiro/.local/bin/kiro-cli --version \
 && rm -f /tmp/install.sh

FROM node:22-bookworm-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates \
 && rm -rf /var/lib/apt/lists/*
COPY --from=kiro-cli /opt/kiro/.local/bin/kiro-cli /usr/local/bin/kiro-cli
WORKDIR /opt/kiro-api
COPY package.json server.mjs kiro.mjs ./
RUN mkdir -p /data /config && chown node:node /data && chmod 0700 /data
USER node
ENV NODE_ENV=production \
    KIRO_API_HOST=0.0.0.0 \
    KIRO_API_PORT=8080 \
    KIRO_API_STATE_DIR=/data \
    KIRO_API_PROFILES=/config/profiles.json \
    KIRO_API_CLI=/usr/local/bin/kiro-cli
VOLUME ["/data"]
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+process.env.KIRO_API_PORT+'/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "server.mjs"]

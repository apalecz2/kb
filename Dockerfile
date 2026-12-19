# Study KB for a home server. Claude is not installed here: it runs in claude-runner.
# Build and start it with deploy/compose.yml. Study data is mounted at /data, never copied in.
FROM node:24-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates git poppler-utils python3 \
 && rm -rf /var/lib/apt/lists/*

# Debian's yt-dlp is too old for YouTube. When captions stop downloading, bump the version and the
# checksum (SHA2-256SUMS on the release page).
ADD --checksum=sha256:64dc23fcd1838b1c085d20b4e60c63add7d8847f93348f58f28dc91ddf9a07cf --chmod=755 \
  https://github.com/yt-dlp/yt-dlp/releases/download/2026.12.12/yt-dlp /usr/local/bin/yt-dlp

WORKDIR /srv/kb
COPY package.json CLAUDE.md ./
COPY app app

ENV NODE_ENV=production HOME=/tmp
USER node
EXPOSE 8765
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
  CMD node -e "fetch('http://127.0.0.1:8765/style.css').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "app/cli.js", "serve", "--host", "0.0.0.0", "--port", "8765", "--root", "/data"]

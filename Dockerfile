FROM node:24-trixie-slim

# Chromium from Debian (no Puppeteer browser download), plus fonts so common
# scripts and emoji don't render as empty boxes. Rebuild the image to pick up
# Chromium security updates.
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        chromium fonts-liberation fonts-noto-core fonts-noto-color-emoji fonts-noto-cjk \
    && rm -rf /var/lib/apt/lists/*

ENV NODE_ENV=production \
    PUPPETEER_SKIP_DOWNLOAD=1 \
    CHROME_PATH=/usr/bin/chromium \
    RENDERS_DIR=/renders \
    PORT=3026 \
    HOME=/tmp \
    XDG_CONFIG_HOME=/tmp/.config \
    XDG_CACHE_HOME=/tmp/.cache

# WebRTC sends UDP (STUN) straight to any address, which would skip the app's
# proxy. This managed policy stops it; the matching command-line switch does
# not.
COPY chromium-policy.json /etc/chromium/policies/managed/webrender.json

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force
COPY index.js ./
COPY src ./src

USER node
EXPOSE 3026
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
    CMD node -e "fetch('http://127.0.0.1:'+process.env.PORT+'/').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "index.js"]

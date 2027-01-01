# Headless Chrome and its system libraries come with the Playwright image.
FROM mcr.microsoft.com/playwright:v1.49.1-jammy

# Package managers and site generators that repos may use.
RUN npm install -g pnpm@10 yarn@1 bun@1 \
 && apt-get update && apt-get install -y --no-install-recommends git hugo \
 && rm -rf /var/lib/apt/lists/*

# Google Chrome, for pictures of pages with films: Playwright's Chromium can't play MP4. If it can't
# be installed, the service still works and films show their cover picture (see render.mjs).
RUN (curl -fsSL -o /tmp/chrome.deb https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb \
 && apt-get update && apt-get install -y --no-install-recommends /tmp/chrome.deb) \
 || echo "Google Chrome was not installed"; \
 rm -rf /tmp/chrome.deb /var/lib/apt/lists/*

WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm install --omit=dev --no-audit --no-fund
COPY src ./src

# The image's own Chromium is found through PLAYWRIGHT_BROWSERS_PATH.
ENV NODE_ENV=production \
    IMPORT_DIR=/data/imports
# Repos are built as an unprivileged user.
RUN mkdir -p /data/imports && chown -R pwuser /data /app
USER pwuser
EXPOSE 8080
CMD ["node", "src/server.mjs"]

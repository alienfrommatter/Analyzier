# syntax=docker/dockerfile:1
# HiveNest Analyzer images (Stack Standard: Docker Compose, Next.js standalone).
# One file, three targets:
#   app      Next.js API (standalone server), port 3000
#   worker   checks and Website Watch, with Chromium (sandboxed) and Lighthouse
#   migrate  applies ./drizzle migrations with the migration account, then exits
# Every target runs as a non-root user. Nothing secret is baked in: settings come
# from the environment at run time (see .env.example and deploy/README.md).

ARG NODE_IMAGE=node:22-bookworm-slim
# Must match playwright-core in package.json (the browsers are built for that version).
ARG PLAYWRIGHT_IMAGE=mcr.microsoft.com/playwright:v1.63.0-noble

FROM ${NODE_IMAGE} AS deps
WORKDIR /src
COPY package.json package-lock.json .npmrc ./
# Optional: building behind a TLS-inspecting proxy? Pass its CA as a build secret
# (docker build --secret id=build_ca,src=ca.crt). It is used for this step only, never stored.
RUN --mount=type=secret,id=build_ca,required=false \
    if [ -s /run/secrets/build_ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/build_ca; fi; \
    npm ci --no-audit --no-fund

FROM deps AS build
COPY . .
ENV NEXT_TELEMETRY_DISABLED=1
RUN npm run build && npm run build:worker

FROM ${NODE_IMAGE} AS prod-deps
WORKDIR /src
COPY package.json package-lock.json .npmrc ./
# Optional: building behind a TLS-inspecting proxy? Pass its CA as a build secret
# (docker build --secret id=build_ca,src=ca.crt). It is used for this step only, never stored.
RUN --mount=type=secret,id=build_ca,required=false \
    if [ -s /run/secrets/build_ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/build_ca; fi; \
    npm ci --omit=dev --no-audit --no-fund && npm cache clean --force

# ---------------------------------------------------------------- app
FROM ${NODE_IMAGE} AS app
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 PORT=3000 HOSTNAME=0.0.0.0
WORKDIR /app
# Files stay owned by root: the app user can read them but not change them.
COPY --from=build /src/.next/standalone ./
COPY --from=build /src/.next/static ./.next/static
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:3000/api/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
CMD ["node", "server.js"]

# ---------------------------------------------------------------- worker
# Chromium only: Microsoft's Playwright image (exact version) is just the source of the
# browser builds; Firefox, WebKit and ffmpeg are dropped. Node 22 as in the other images.
# The worker never loads Next.js or its image library (see dist/worker.mjs imports): ~470 MB less.
# Removed in their own stage, because deleting in a later layer would not make the image smaller.
FROM prod-deps AS worker-deps
RUN rm -rf node_modules/next node_modules/@next node_modules/@img

FROM ${PLAYWRIGHT_IMAGE} AS browsers
# Only chrome-headless-shell is used (Playwright's headless runs and Lighthouse; see
# grader/lighthouse.ts), so full Chromium goes too: "chromium-*" doesn't match
# "chromium_headless_shell-*".
RUN rm -rf /ms-playwright/firefox-* /ms-playwright/webkit-* /ms-playwright/ffmpeg-* /ms-playwright/chromium-*

FROM ubuntu:24.04 AS worker
ENV NODE_ENV=production PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
COPY --from=deps /usr/local/bin/node /usr/local/bin/node
WORKDIR /app
COPY --from=worker-deps /src/node_modules ./node_modules
# Chromium's system libraries and fonts, exactly as Playwright lists them for this Ubuntu.
RUN node node_modules/playwright-core/cli.js install-deps chromium \
    && rm -rf /var/lib/apt/lists/* /var/cache/apt/*
COPY --from=browsers /ms-playwright /ms-playwright
COPY --from=build /src/dist/worker.mjs ./dist/worker.mjs
COPY package.json ./
# Not root, so Chromium keeps its sandbox (compose.yaml gives it the seccomp
# profile and the one capability it needs for that).
RUN useradd --uid 1001 --create-home --shell /usr/sbin/nologin pwuser
USER pwuser
CMD ["node", "--conditions=react-server", "dist/worker.mjs"]

# ---------------------------------------------------------------- migrate
FROM ${NODE_IMAGE} AS migrate
ENV NODE_ENV=production
WORKDIR /app
COPY --from=prod-deps /src/node_modules ./node_modules
COPY --from=build /src/dist/migrate.mjs ./dist/migrate.mjs
COPY drizzle ./drizzle
USER node
CMD ["node", "dist/migrate.mjs"]

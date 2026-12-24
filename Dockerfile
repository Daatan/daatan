# Node base: name the full version, not only `24`. Dependabot opens one PR per version name, so
# under a tag that never changes, one closed PR stops every later digest update (#2099).
# package.json / package-lock.json with the root version pinned to 0.0.0. Every
# commit bumps the version (repo rule), so copying the real files would change the
# npm ci layer's key on every build; these change only with a real dependency change.
FROM node:24.24.0-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202 AS manifests
WORKDIR /m
COPY package.json package-lock.json ./
RUN node -e ' \
  const fs = require("fs"); \
  for (const f of ["package.json", "package-lock.json"]) { \
    const j = JSON.parse(fs.readFileSync(f, "utf8")); \
    j.version = "0.0.0"; \
    if (j.packages && j.packages[""]) j.packages[""].version = "0.0.0"; \
    fs.writeFileSync(f, JSON.stringify(j, null, 2) + "\n"); \
  }'

# Build stage
FROM node:24.24.0-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202 AS builder

# Install OpenSSL for Prisma during build
RUN apt-get update && apt-get install -y --no-install-recommends openssl libssl-dev && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Stable build args (rarely change — declared before npm ci to maximise layer cache)
ARG DATABASE_URL
ARG NEXTAUTH_URL
ARG NEXT_PUBLIC_VAPID_PUBLIC_KEY

# Hardcoded fallback values for the build phase only (@t3-oss/env-nextjs validates at runtime; skip during build)
ENV SKIP_ENV_VALIDATION=1
ENV DATABASE_URL=${DATABASE_URL:-"postgresql://daatan:dummy@localhost:5432/daatan"}
ENV NEXTAUTH_SECRET="dummy-secret-for-build"
ENV NEXTAUTH_URL=${NEXTAUTH_URL:-"http://localhost:3000"}
ENV GOOGLE_CLIENT_ID=123456789-dummy.apps.googleusercontent.com
ENV GOOGLE_CLIENT_SECRET=dummysecret12
ENV NEXT_PUBLIC_VAPID_PUBLIC_KEY=$NEXT_PUBLIC_VAPID_PUBLIC_KEY

# Copy package files and install dependencies.
# The manifests come version-stripped from the stage above, so this layer is
# cached until a dependency (or the Prisma schema) actually changes; `COPY . .`
# below restores the real files before the build.
# IMPORTANT: volatile per-build args (APP_VERSION, GIT_COMMIT) are declared
# AFTER this block so they don't bust the npm ci cache on every deploy.
COPY --from=manifests /m/package.json /m/package-lock.json ./
COPY prisma ./prisma/
COPY prisma.config.ts ./prisma.config.ts

RUN --mount=type=cache,target=/root/.npm npm ci

# Per-build args — injected after npm ci so that version/commit changes
# do not invalidate the expensive dependency install layer above.
ARG NEXT_PUBLIC_APP_VERSION
ARG GIT_COMMIT="unknown"
ENV NEXT_PUBLIC_APP_VERSION=$NEXT_PUBLIC_APP_VERSION
ENV GIT_COMMIT=$GIT_COMMIT

# Copy source
COPY . .

# Build Next.js
# (prisma generate already ran during `npm ci`'s postinstall hook above —
# schema/config were copied before that step for exactly this reason)
RUN --mount=type=cache,target=/app/.next/cache \
    npm run build 2>&1 || (echo "Build failed!" && cat .next/build-error.log 2>/dev/null && exit 1)

# Migrations stage — the Prisma CLI with everything it loads, and nothing else of the app.
# Runs as a short-lived container during deploy (docker run --rm), and on self-hosted installs
# also `npx prisma db seed` for admins (docs/SELF_HOSTING.md §4e). The demo seed needs src/ and
# runs from a source checkout only. npm resolves the packages from our own
# lock file cut down to the ones named here, so transitive deps (@prisma/dev, effect, pathe, …)
# arrive by themselves at the locked versions (docs/PRISMA_MIGRATE_DEPLOY_DEPS.md).
FROM node:24.24.0-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202 AS migrations
RUN apt-get update && apt-get install -y --no-install-recommends openssl && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=manifests /m/package.json /m/package-lock.json ./
COPY prisma ./prisma/
COPY prisma.config.ts ./
RUN --mount=type=cache,target=/root/.npm node -e ' \
  const fs = require("fs"); \
  const keep = ["prisma", "tsx", "@prisma/client", "@prisma/adapter-pg", "pg"]; \
  const pkg = JSON.parse(fs.readFileSync("package.json", "utf8")); \
  const lock = JSON.parse(fs.readFileSync("package-lock.json", "utf8")); \
  const all = { ...pkg.dependencies, ...pkg.devDependencies }; \
  const dependencies = Object.fromEntries(keep.map((name) => { \
    if (!all[name]) throw new Error(name + " is no longer in package.json"); \
    return [name, all[name]]; \
  })); \
  for (const root of [pkg, lock.packages[""]]) { \
    root.dependencies = dependencies; \
    delete root.devDependencies; \
    delete root.optionalDependencies; \
  } \
  pkg.scripts = { postinstall: "prisma generate" }; \
  fs.writeFileSync("package.json", JSON.stringify(pkg, null, 2)); \
  fs.writeFileSync("package-lock.json", JSON.stringify(lock, null, 2));' \
  && npm install --no-audit --no-fund
CMD ["node", "node_modules/prisma/build/index.js", "migrate", "deploy"]

# Production stage
FROM node:24.24.0-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202 AS runner

# Install OpenSSL for Prisma and wget for health checks
RUN apt-get update && apt-get install -y --no-install-recommends openssl wget && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Pass GIT_COMMIT from build stage
ARG GIT_COMMIT="unknown"
ENV GIT_COMMIT=$GIT_COMMIT

ENV NODE_ENV=production
ENV PORT=3000
ENV HOSTNAME="0.0.0.0"

# Create non-root user
RUN addgroup --system --gid 1001 nodejs && \
    adduser --system --uid 1001 nodejs

# Copy standalone build and static files
COPY --from=builder --chown=nodejs:nodejs /app/public ./public
COPY --from=builder --chown=nodejs:nodejs /app/.next/standalone ./
COPY --from=builder --chown=nodejs:nodejs /app/.next/static ./.next/static

# Copy generated Prisma client (needed by the app at runtime)
COPY --from=builder --chown=nodejs:nodejs /app/node_modules/.prisma ./node_modules/.prisma
COPY --from=builder --chown=nodejs:nodejs /app/node_modules/@prisma ./node_modules/@prisma
# Note: node_modules/prisma (CLI) and migration deps are NOT copied here.
# Migrations now run in the dedicated migrations container, which has its own.
# Copy sharp for Next.js Image optimization (required in standalone mode)
COPY --from=builder --chown=nodejs:nodejs /app/node_modules/sharp ./node_modules/sharp
# Copy pg driver (used by @prisma/adapter-pg for database connections)
COPY --from=builder --chown=nodejs:nodejs /app/node_modules/pg ./node_modules/pg
COPY --from=builder --chown=nodejs:nodejs /app/node_modules/pg-pool ./node_modules/pg-pool
COPY --from=builder --chown=nodejs:nodejs /app/node_modules/pg-protocol ./node_modules/pg-protocol
COPY --from=builder --chown=nodejs:nodejs /app/node_modules/pg-types ./node_modules/pg-types

# Verify @prisma/adapter-pg and its deps are present (fails build if missing)
RUN node -e "require('./node_modules/@prisma/adapter-pg')" && echo "Prisma adapter OK"

# Local uploads (STORAGE_DRIVER=local, #2507). The deploy mounts a named volume here; Docker seeds
# a new, empty named volume from the image's directory, ownership included, so nodejs can write.
RUN mkdir -p /data/uploads && chown nodejs:nodejs /data/uploads

USER nodejs

EXPOSE 3000

# Start Next.js using the standalone server
CMD ["node", "server.js"]

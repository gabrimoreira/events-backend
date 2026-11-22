# Image for any backend service: docker build --build-arg APP=<auth-service|catalog-service|sales-service|processing-worker>
# Target "migrate" applies Prisma migrations and seeds an empty database.

# ---- deps: workspace install (also generates the Prisma Client) ----
FROM node:22-alpine AS deps
WORKDIR /repo
ENV NPM_CONFIG_FETCH_RETRIES=5 NPM_CONFIG_FETCH_TIMEOUT=120000
COPY package.json package-lock.json ./
COPY packages/shared/package.json packages/shared/
COPY packages/db/package.json packages/db/prisma.config.ts packages/db/
COPY packages/db/prisma packages/db/prisma
COPY apps/auth-service/package.json apps/auth-service/
COPY apps/catalog-service/package.json apps/catalog-service/
COPY apps/sales-service/package.json apps/sales-service/
COPY apps/processing-worker/package.json apps/processing-worker/
RUN npm ci
COPY . .

# ---- migrate: one-shot job run by docker compose before the services ----
FROM deps AS migrate
ENV SEED_IF_EMPTY=true
CMD ["sh", "-c", "npm run migrate:deploy -w @eventflow/db && npm run seed -w @eventflow/db"]

# ---- build: bundles one service with tsup ----
FROM deps AS build
ARG APP
RUN test -n "$APP" && npm run build -w "apps/$APP"
RUN npm prune --omit=dev

# ---- runtime ----
FROM node:22-alpine AS runtime
ARG APP
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /repo/node_modules ./node_modules
COPY --from=build /repo/apps/$APP/dist ./dist
USER node
CMD ["node", "--enable-source-maps", "dist/main.js"]

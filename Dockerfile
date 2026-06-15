# syntax=docker/dockerfile:1

# ---- build: compile TypeScript (needs dev deps) ----
FROM node:26-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

# ---- deps: production node_modules only ----
FROM node:26-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

# ---- runtime ----
FROM node:26-alpine
ENV NODE_ENV=production
ENV PORT=8787
# Path prefix the app is served under. The client mounts this behind a shared ALB at /minerva
# (AWS ALB path rules forward the full path — they do not strip the prefix — so the app must own
# it). Set MINERVA_BASE_PATH="" to serve at root.
ENV MINERVA_BASE_PATH=/minerva
WORKDIR /app

COPY --from=deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
# replay.ts resolves fixtures via dist/server/../../fixtures, and index.ts serves
# web/ relative to the cwd — keep all three side by side under /app.
COPY fixtures ./fixtures
COPY web ./web
COPY package.json ./

USER node
EXPOSE 8787

HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
  CMD wget -qO- "http://127.0.0.1:${PORT}${MINERVA_BASE_PATH}/api/health" || exit 1

CMD ["node", "dist/index.js"]

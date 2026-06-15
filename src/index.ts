// Minerva — objective-driven optimization agent.
// Local + container entry point: one Hono server that serves BOTH the static site (web/) and the
// API (/api/*) on a single origin. In production-on-Vercel this file is unused — Vercel invokes the
// app via `api/index.ts` (static on the CDN, the same Hono app as a function). This entry is what
// the Docker image / Fargate task runs.
//
// Base path: the app can be mounted under a path prefix (e.g. a shared ALB that routes /minerva/*
// to this service). AWS ALB path rules forward the FULL path — they don't strip the prefix — so the
// app owns it. `MINERVA_BASE_PATH` controls it (default "/minerva"); set "" to serve at root.

import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { Hono } from 'hono';
import { createApp } from './server/app.js';

// Load .env (Node ≥20.12) so MINERVA_LIVE mode has DT_ENVIRONMENT / GEMINI_API_KEY. Harmless in
// fixture mode, and a no-op if .env is absent.
try {
  (process as { loadEnvFile?: (path?: string) => void }).loadEnvFile?.();
} catch {
  /* no .env — rely on the ambient environment */
}

const port = Number(process.env.PORT ?? 8787);

// Normalize the base path: a leading slash, no trailing slash; "" means "serve at root".
const raw = (process.env.MINERVA_BASE_PATH ?? '/minerva').trim().replace(/\/+$/, '');
const base = raw && !raw.startsWith('/') ? '/' + raw : raw;

const root = new Hono();

// API + everything createApp registers (CORS, /api/*), mounted under the base path. `route` merges
// the sub-app's routes into the parent with the prefix, so they still fall through to the static
// handlers below on a miss.
root.route(base || '/', createApp());

// Bare prefix without a trailing slash (GET /minerva) → redirect to /minerva/ so the index.html's
// relative asset paths resolve under the prefix rather than at root. Registered BEFORE the static
// handlers so they don't serve index.html at a slashless URL (which would break asset resolution).
if (base) {
  root.get(base, (c) => c.redirect(`${base}/`));
}

// The app shell at the base root (e.g. GET /minerva/ → web/index.html).
root.get(`${base}/`, serveStatic({ path: './web/index.html' }));

// Static assets under the base path. serveStatic strips the prefix before the disk lookup and falls
// through (calls next) on a miss, so the /api/* routes above still win for those paths.
root.use(`${base}/*`, serveStatic({
  root: './web',
  rewriteRequestPath: (path) => path.slice(base.length) || '/',
}));

serve({ fetch: root.fetch, port }, (info) => {
  const shown = base || '';
  console.log('Minerva — You bring the goal. Minerva finds the wisest move, proven by your data.');
  console.log(`  ↳ http://localhost:${info.port}${shown}/  (site + API, one origin)`);
  console.log(`     GET  ${shown}/                          → the app`);
  console.log(`     POST ${shown}/api/objectives            → { runId }`);
  console.log(`     GET  ${shown}/api/objectives/:id/events → SSE stream`);
});

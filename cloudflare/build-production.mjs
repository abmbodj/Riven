// Builds the client for rivenos.com (Worker riven-production, wrangler.production.jsonc).
//
//   node cloudflare/build-production.mjs
//   npx wrangler@4.163.0 deploy --config cloudflare/wrangler.production.jsonc
//
// Build settings come from production-build-config.json (public values only; they ship in the
// bundle). Optional extras such as VITE_SENTRY_DSN or VITE_PUBLIC_POSTHOG_KEY can be added
// from the environment; the committed file wins for every key it sets, so a stray local .env
// cannot point production at another project.
import { cp, readFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const directory = path.dirname(fileURLToPath(import.meta.url));
const client = path.resolve(directory, '../client');
const config = JSON.parse(await readFile(path.join(directory, 'production-build-config.json'), 'utf8'));
const settings = Object.fromEntries(Object.entries(config).filter(([key]) => key.startsWith('VITE_')));

const build = spawnSync('npm', ['run', 'build'], {
  cwd: client,
  stdio: 'inherit',
  env: { ...process.env, ...settings, NODE_ENV: 'production' },
});
if (build.status !== 0) process.exit(build.status ?? 1);

// Keep the previous release's hashed assets: browsers (and the service worker) still running
// it request them lazily, and a missing chunk breaks the page (Cloudflare cutover, 2026-11-06).
await cp(path.join(directory, 'legacy-assets', 'assets'), path.join(client, 'dist', 'assets'), {
  recursive: true,
  force: false,
  errorOnExist: false,
});
console.log('Built client/dist for rivenos.com');

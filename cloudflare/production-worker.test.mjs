import { test } from 'node:test';
import assert from 'node:assert/strict';
import worker from './production-worker.mjs';

test('forwards verified API endpoints and refuses other API routes', async () => {
  let calls = 0;
  const env = { API: { fetch: async () => { calls++; return Response.json({ ok: true }); } } };
  assert.equal((await worker.fetch(new Request('https://rivenos.com/api/health'), env)).status, 200);
  const rejected = await worker.fetch(new Request('https://rivenos.com/api/auth/register', { method: 'POST' }), env);
  assert.equal(rejected.status, 503);
  assert.equal(rejected.headers.get('x-robots-tag'), null);
  assert.equal(calls, 1);
});

test('serves the app shell for navigation but returns 404 for missing assets', async () => {
  const env = { ASSETS: { fetch: async (req) => new URL(req.url).pathname === '/'
    ? new Response('<html>app</html>', { headers: { 'Content-Type': 'text/html' } })
    : new Response('not found', { status: 404 }) } };
  const page = await worker.fetch(new Request('https://rivenos.com/dashboard', { headers: { Accept: 'text/html' } }), env);
  assert.equal(page.status, 200);
  const missing = await worker.fetch(new Request('https://rivenos.com/assets/missing.js'), env);
  assert.equal(missing.status, 404);
});

test('sends the security headers on pages and assets (formerly from client/vercel.json)', async () => {
  const env = { ASSETS: { fetch: async (req) => new URL(req.url).pathname === '/'
    ? new Response('<html>app</html>', { headers: { 'Content-Type': 'text/html' } })
    : new Response('asset', { headers: { 'Content-Type': 'text/javascript', 'Cache-Control': 'public, max-age=31536000, immutable' } }) } };
  for (const path of ['/', '/assets/app.js']) {
    const response = await worker.fetch(new Request(`https://rivenos.com${path}`, { headers: { Accept: 'text/html' } }), env);
    assert.equal(response.headers.get('x-frame-options'), 'DENY');
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    assert.match(response.headers.get('strict-transport-security'), /max-age=63072000/);
    assert.match(response.headers.get('content-security-policy-report-only'), /frame-ancestors 'none'/);
  }
  const asset = await worker.fetch(new Request('https://rivenos.com/assets/app.js'), env);
  assert.equal(asset.headers.get('cache-control'), 'public, max-age=31536000, immutable');
});

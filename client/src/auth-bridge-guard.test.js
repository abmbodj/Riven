import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const srcDir = path.dirname(fileURLToPath(import.meta.url));

describe('client auth bridge guard', () => {
  it('limits auth route bridge usage in the API layer to the approved compatibility surface', async () => {
    // authApi.js was split into domain modules (RIV-025); scan every non-test API source so
    // the approved surface cannot grow anywhere in the API layer.
    const apiDir = path.resolve(srcDir, 'api');
    const files = (await readdir(apiDir, { recursive: true }))
      .filter((file) => /\.(js|ts)$/.test(file) && !/\.test\.(js|ts)$/.test(file));
    const sources = await Promise.all(files.map((file) => readFile(path.join(apiDir, file), 'utf8')));

    const bridgedRoutes = sources.flatMap((source) => [
      ...source.matchAll(/authFetch\('\/auth\/([^']+)'/g),
    ].map((match) => match[1]));

    expect([...new Set(bridgedRoutes)].sort()).toEqual([
      '2fa/disable',
      '2fa/login',
      '2fa/setup',
      '2fa/verify',
      'account',
      'forgot-password',
      'login',
      'me',
      'oauth/apple',
      'oauth/google',
      'supabase-token',
      'verify-email',
    ]);
  });
});

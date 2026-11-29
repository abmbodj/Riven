import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const srcDir = path.dirname(fileURLToPath(import.meta.url));

describe('client auth bridge guard', () => {
  it('limits auth route bridge usage in the API layer to the approved compatibility surface', async () => {
    // The transport core moved to api/core/session.ts (RIV-025); scan every file that
    // can call authFetch so the approved surface cannot grow in either place.
    const sources = await Promise.all(['api/authApi.js', 'api/core/session.ts'].map(
      (file) => readFile(path.resolve(srcDir, file), 'utf8'),
    ));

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

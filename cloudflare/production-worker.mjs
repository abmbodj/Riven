import { isAllowedApiRequest } from './api-route-policy.mjs';

// Security headers for the app and its assets. They used to come from client/vercel.json and
// were lost when rivenos.com moved to this Worker (2026-11-06). The CSP is report-only, as it
// was on Vercel, so it cannot block anything.
export const SECURITY_HEADERS = {
  'X-Frame-Options': 'DENY',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Strict-Transport-Security': 'max-age=63072000; includeSubDomains; preload',
  'Permissions-Policy': 'camera=(self), microphone=(self), geolocation=()',
  'Content-Security-Policy-Report-Only': [
    "default-src 'self'",
    "script-src 'self' https://pagead2.googlesyndication.com https://us-assets.i.posthog.com",
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' data: https://fonts.gstatic.com",
    "img-src 'self' data: blob: https:",
    "connect-src 'self' https://*.supabase.co wss://*.supabase.co https://*.ingest.sentry.io https://*.ingest.us.sentry.io https://api.revenuecat.com https://www.googleapis.com https://oauth2.googleapis.com https://api.stripe.com https://challenges.cloudflare.com https://us.i.posthog.com https://us-assets.i.posthog.com",
    'frame-src https://js.stripe.com https://challenges.cloudflare.com https://accounts.google.com',
    "worker-src 'self' blob:",
    "object-src 'none'",
    "base-uri 'self'",
    "frame-ancestors 'none'",
  ].join('; '),
};

const withSecurityHeaders = (response) => {
  const secured = new Response(response.body, response);
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) secured.headers.set(name, value);
  return secured;
};

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname !== '/api' && !url.pathname.startsWith('/api/')) {
      const response = await env.ASSETS.fetch(request);
      if (response.status !== 404 || !['GET', 'HEAD'].includes(request.method) || !request.headers.get('accept')?.includes('text/html')) return withSecurityHeaders(response);
      if (url.pathname.startsWith('/assets/')) return withSecurityHeaders(response);
      return withSecurityHeaders(await env.ASSETS.fetch(new Request(new URL('/', url), request)));
    }
    if (isAllowedApiRequest(request) && env.API) return env.API.fetch(request);
    return Response.json({ error: 'API temporarily unavailable' }, {
      status: 503,
      headers: { 'Cache-Control': 'no-store' },
    });
  },
};

/* @vitest-environment jsdom */
// Characterization of the streaming edge-function transport (SSE parsing, error shape),
// written before moving it out of authApi.js (RIV-025) and run against both versions.
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

vi.mock('@capacitor/core', () => ({ Capacitor: { isNativePlatform: () => false } }));
vi.mock('../../lib/supabaseClient', () => ({
  supabase: {
    from: vi.fn(),
    rpc: vi.fn(),
    channel: vi.fn(),
    removeChannel: vi.fn(),
    auth: {
      getSession: vi.fn(),
      refreshSession: vi.fn(),
      getUser: vi.fn(),
      signOut: vi.fn().mockResolvedValue({ error: null }),
      setSession: vi.fn(),
    },
  },
}));

import * as authApi from '../authApi';

const b64 = (value: object) => btoa(JSON.stringify(value)).replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
const validJwt = `${b64({ alg: 'HS256' })}.${b64({ aud: 'authenticated', sub: 'u', exp: Math.floor(Date.now() / 1000) + 3600 })}.sig`;

const sseResponse = (pieces: string[]) => {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const piece of pieces) controller.enqueue(encoder.encode(piece));
      controller.close();
    },
  });
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
};

let fetchMock: Mock;
beforeEach(() => {
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
  authApi.setToken(validJwt);
});
afterEach(() => vi.unstubAllGlobals());

const collect = async (stream: { chunks: () => AsyncGenerator<unknown> }) => {
  const out: unknown[] = [];
  for await (const event of stream.chunks()) out.push(event);
  return out;
};

describe('streaming edge functions', () => {
  it('posts stream: true with the auth headers and parses SSE events split across chunks', async () => {
    fetchMock.mockResolvedValue(sseResponse([
      'event: progress\ndata: {"pct":10}\n\n',
      'data: {"card":',
      '1}\n\nevent: done\n',
      'data: {"ok":true}\n\n',
      'data: not-json\n\n',
      '\n\n',
    ]));

    const stream = await authApi.generateAiDeckStream('notes', null, 'Deck', null, null, null);
    await expect(collect(stream)).resolves.toEqual([
      { type: 'progress', data: { pct: 10 } },
      { type: 'chunk', data: { card: 1 } },
      { type: 'done', data: { ok: true } },
    ]);

    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toMatch(/\/functions\/v1\/generate-deck$/);
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body)).toMatchObject({ notes: 'notes', deckName: 'Deck', stream: true });
    expect(init.headers.Authorization).toBe(`Bearer ${validJwt}`);
    expect(init.headers['x-supabase-auth']).toBe(validJwt);
  });

  it('turns a JSON error response into an error with status, code and body', async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ error: 'Quota exceeded', code: 'QUOTA' }), {
      status: 429,
      headers: { 'content-type': 'application/json' },
    }));
    await expect(authApi.generateAiGuideStream('n', null, 'T', null, null, null)).rejects.toMatchObject({
      message: 'Quota exceeded',
      status: 429,
      code: 'QUOTA',
      body: { error: 'Quota exceeded', code: 'QUOTA' },
    });
  });

  it('uses a plain-text error body as the message', async () => {
    fetchMock.mockResolvedValue(new Response('upstream broke', { status: 502, headers: { 'content-type': 'text/plain' } }));
    await expect(authApi.generateAiExamStream('n', null, 'T', 'notes', null, null, null)).rejects.toMatchObject({
      message: 'upstream broke',
      status: 502,
      body: { message: 'upstream broke' },
    });
  });
});

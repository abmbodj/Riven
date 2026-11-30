// Streaming (SSE) edge-function calls for AI generation (RIV-025: moved from authApi.js).
// Same auth as edgeFunctionFetch; the response is read as server-sent events.
import { asRecord } from './json';
import {
  AUTH_SESSION_EXPIRED_CODE,
  canAttemptSupabaseSessionBridge,
  EDGE_FUNCTION_AUTH_HEADER,
  forceReauth,
  getSupabaseAnonKey,
  getSupabaseUrl,
  hydrateSupabaseSessionFromBridge,
  resolveEdgeFunctionToken,
  shouldForceReauthFromEdgeError,
  shouldPreserveSessionOnBridgeFailure,
  type ApiError,
} from './session';

export type StreamEvent = { type: string; data: unknown };
export type EdgeStream = { chunks: () => AsyncGenerator<StreamEvent>; abort: () => void };

// If no SSE bytes arrive within this window, cancel the reader and surface a retriable error.
// Per-card keep-alive newlines arrive every ~10s on a healthy run, so this only fires when the
// server is genuinely stuck or the edge function was killed.
const STREAM_IDLE_TIMEOUT_MS = 60_000;

const readErrorBody = async (response: Response): Promise<Record<string, unknown>> => {
  const contentType = response.headers.get('content-type') || '';
  const text = await response.text().catch(() => '');
  if (!text) return {};
  return contentType.includes('application/json') ? asRecord(JSON.parse(text)) : { message: text };
};

export const edgeFunctionStreamFetch = async (
  functionName: string,
  { body, allowBridgeRetry = true }: { body?: Record<string, unknown>; allowBridgeRetry?: boolean } = {},
): Promise<EdgeStream> => {
  const supabaseUrl = getSupabaseUrl();
  const anonKey = getSupabaseAnonKey();
  const accessToken = await resolveEdgeFunctionToken(supabaseUrl);
  const response = await fetch(`${supabaseUrl}/functions/v1/${functionName}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      apikey: anonKey,
      ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
      ...(accessToken ? { [EDGE_FUNCTION_AUTH_HEADER]: accessToken } : {}),
    },
    body: JSON.stringify({ ...(body || {}), stream: true }),
  });

  if (!response.ok) {
    const errorBody = await readErrorBody(response);
    const rawMessage = errorBody.error || errorBody.message || 'Edge function request failed';
    const message = typeof rawMessage === 'string' ? rawMessage : String(rawMessage);
    const err: ApiError = new Error(message);
    err.status = response.status;
    err.code = errorBody.code;
    err.body = errorBody;

    if (allowBridgeRetry && shouldForceReauthFromEdgeError(response.status, message)) {
      let bridgeAttemptFailed = false;
      const bridgedSession = await hydrateSupabaseSessionFromBridge().catch((bridgeError: unknown) => {
        if (shouldPreserveSessionOnBridgeFailure(bridgeError)) {
          console.warn('[authApi] Supabase auth bridge unavailable during stream request; preserving current session state.', bridgeError);
          return null;
        }
        bridgeAttemptFailed = true;
        return null;
      });
      if (bridgedSession?.access_token) {
        return edgeFunctionStreamFetch(functionName, { body, allowBridgeRetry: false });
      }

      if (canAttemptSupabaseSessionBridge() && !bridgeAttemptFailed) {
        throw err;
      }
    }

    if (shouldForceReauthFromEdgeError(response.status, message)) {
      await forceReauth();
      err.code = AUTH_SESSION_EXPIRED_CODE;
      err.message = 'Session expired. Please sign in again.';
    }

    throw err;
  }

  if (!response.body) {
    throw new Error('Edge function returned no stream');
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();

  const makeIdleRace = () => {
    let timerId: ReturnType<typeof setTimeout> | undefined;
    const promise = new Promise<never>((_, reject) => {
      timerId = setTimeout(() => {
        reader.cancel();
        const err: ApiError = new Error('Generation timed out. Please try again.');
        err.status = 504;
        reject(err);
      }, STREAM_IDLE_TIMEOUT_MS);
    });
    return { promise, cancel: () => clearTimeout(timerId) };
  };

  return {
    async *chunks() {
      let buffer = '';
      while (true) {
        const idle = makeIdleRace();
        let result: ReadableStreamReadResult<Uint8Array>;
        try {
          result = await Promise.race([reader.read(), idle.promise]);
        } finally {
          idle.cancel();
        }
        if (result.done) break;
        buffer += decoder.decode(result.value, { stream: true });

        const events = buffer.split('\n\n');
        buffer = events.pop() ?? ''; // an incomplete event stays in the buffer

        for (const eventBlock of events) {
          if (!eventBlock.trim()) continue;
          let eventType = 'chunk';
          let data = '';
          for (const line of eventBlock.split('\n')) {
            if (line.startsWith('event: ')) eventType = line.slice(7);
            if (line.startsWith('data: ')) data = line.slice(6);
          }
          if (data) {
            try {
              yield { type: eventType, data: JSON.parse(data) };
            } catch {
              // Skip malformed events
            }
          }
        }
      }
    },
    abort: () => {
      reader.cancel();
    },
  };
};

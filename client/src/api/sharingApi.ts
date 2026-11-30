// Accepting a deck/guide/note someone shared in a message (RIV-025: split out of authApi.js,
// re-exported from it). The edge function is primary; a 404 (older deployment) falls back to
// the Express route.
import { asRecord } from './core/json';
import { authFetch, edgeFunctionFetch, getApiBase, getToken, type ApiError } from './core/session';

const acceptSharedResourceViaLegacyRoute = async (messageId: string | number): Promise<unknown> => {
  const token = getToken();

  if (!token || token === 'logged_in') {
    return authFetch(`/messages/${messageId}/accept-share`, { method: 'POST' });
  }

  const response = await fetch(`${getApiBase()}/messages/${messageId}/accept-share`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    credentials: 'include',
    signal: AbortSignal.timeout(10000),
  });

  const contentType = response.headers.get('content-type');
  let data: Record<string, unknown> = {};
  if (contentType && contentType.includes('application/json')) {
    const text = await response.text();
    data = text ? asRecord(JSON.parse(text)) : {};
  }

  if (!response.ok) {
    const message = data.error || data.message || `Request failed (${response.status})`;
    const error: ApiError = new Error(typeof message === 'string' ? message : String(message));
    error.status = response.status;
    error.code = data.code;
    error.body = data;
    throw error;
  }

  return data;
};

const statusOf = (error: unknown): unknown => asRecord(error).status;

export const acceptSharedResource = async (messageId: string | number): Promise<unknown> => {
  try {
    return await edgeFunctionFetch('accept-shared-resource', { method: 'POST', body: { messageId } });
  } catch (error) {
    if (statusOf(error) === 404) {
      return acceptSharedResourceViaLegacyRoute(messageId);
    }
    throw error;
  }
};

export const acceptSharedDeck = (messageId: string | number) => acceptSharedResource(messageId);

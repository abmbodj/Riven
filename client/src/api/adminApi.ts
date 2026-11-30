// Admin console endpoints (RIV-025: split out of authApi.js, re-exported from it).
// Calls the admin-actions edge function; a legacy Express JWT (or a 404 from an older
// deployment) falls back to the Express /admin routes.
import { isSupabaseAccessToken } from './authApiHelpers.js';
import { asRecord, isRecord, type JsonRecord } from './core/json';
import { safeFetchArray, safeFetchObject } from './core/safeFetch';
import { authFetch, edgeFunctionFetch, getToken, type ApiError } from './core/session';

type AdminRequest = {
  method?: string;
  action: string;
  query?: Record<string, unknown>;
  body?: JsonRecord;
};

const LEGACY_ROUTES = (body: JsonRecord): Record<string, [string, string]> => ({
  users: ['/admin/users', 'GET'],
  'user-update': [`/admin/users/${body.userId}`, 'PUT'],
  'user-delete': [`/admin/users/${body.userId}`, 'DELETE'],
  stats: ['/admin/stats', 'GET'],
  'user-role': [`/admin/users/${body.userId}/role`, 'PUT'],
  reports: ['/admin/reports', 'GET'],
  'report-resolve': [`/admin/reports/${body.reportId}/resolve`, 'POST'],
  'report-close': [`/admin/reports/${body.reportId}/close`, 'POST'],
  'user-ban': [`/admin/users/${body.userId}/ban`, 'POST'],
  messages: ['/admin/messages', 'GET'],
  'message-create': ['/admin/messages', 'POST'],
  'message-update': [`/admin/messages/${body.messageId}`, 'PUT'],
  'message-delete': [`/admin/messages/${body.messageId}`, 'DELETE'],
});

const callLegacyAdminEndpoint = ({ action, body = {} }: AdminRequest): Promise<unknown> => {
  const route = LEGACY_ROUTES(body)[action];
  if (!route) {
    const error: ApiError = new Error(`No legacy admin route for ${action}`);
    error.status = 404;
    throw error;
  }
  const [path, legacyMethod] = route;

  const { userId: _userId, reportId: _reportId, messageId: _messageId, ...requestBody } = body;

  return authFetch(path, {
    method: legacyMethod,
    ...(legacyMethod !== 'GET' && legacyMethod !== 'DELETE' && Object.keys(requestBody).length > 0
      ? { body: JSON.stringify(requestBody) }
      : {}),
  });
};

const statusOf = (error: unknown): unknown => (isRecord(error) ? error.status : undefined);

const callAdminEndpoint = async ({ method = 'GET', action, query, body }: AdminRequest): Promise<unknown> => {
  const request: AdminRequest = { method, action, query, body };
  const token = getToken();
  if (token && !isSupabaseAccessToken(token)) {
    return callLegacyAdminEndpoint(request);
  }

  try {
    return await edgeFunctionFetch('admin-actions', {
      method,
      query: method === 'GET' ? { action, ...query } : undefined,
      body: method === 'GET' ? undefined : { action, ...body },
    });
  } catch (error) {
    if (statusOf(error) !== 404) throw error;
    return callLegacyAdminEndpoint(request);
  }
};

export type AdminReport = JsonRecord & {
  reporter_name: unknown;
  reported_name: unknown;
  resolver_name: unknown;
  reporter_username: unknown;
  reported_username: unknown;
  resolver_username: unknown;
};

const normalizeAdminReport = (value: unknown): AdminReport => {
  const report = asRecord(value);
  const reporterUsername = report.reporter_username || report.reporter_name || 'Unknown';
  const reportedUsername = report.reported_username || report.reported_name || 'Unknown';
  const resolverUsername = report.resolver_username || report.resolver_name || null;

  return {
    ...report,
    reporter_name: report.reporter_name || reporterUsername,
    reported_name: report.reported_name || reportedUsername,
    resolver_name: report.resolver_name || resolverUsername,
    reporter_username: reporterUsername,
    reported_username: reportedUsername,
    resolver_username: resolverUsername,
  };
};

type Id = number | string;

export const adminGetAllUsers = () => safeFetchArray<JsonRecord>(callAdminEndpoint({ method: 'GET', action: 'users' }));
export const adminUpdateUser = (userId: Id, updates: JsonRecord) => callAdminEndpoint({
  method: 'PUT',
  action: 'user-update',
  body: { userId, ...updates },
});
export const adminDeleteUser = (userId: Id) => callAdminEndpoint({ method: 'DELETE', action: 'user-delete', body: { userId } });
export const adminGetStats = () => safeFetchObject(callAdminEndpoint({ method: 'GET', action: 'stats' }));
export const adminUpdateUserRole = (userId: Id, role: string) => callAdminEndpoint({
  method: 'PUT',
  action: 'user-role',
  body: { userId, role },
});

// Moderation
export const adminGetReports = async () => safeFetchArray<AdminReport>((async () => {
  const reports = await callAdminEndpoint({ method: 'GET', action: 'reports' });
  return Array.isArray(reports) ? reports.map(normalizeAdminReport) : [];
})());
export const adminResolveReport = (reportId: Id) => callAdminEndpoint({ method: 'POST', action: 'report-resolve', body: { reportId } });
export const adminCloseReport = (reportId: Id) => callAdminEndpoint({ method: 'POST', action: 'report-close', body: { reportId } });
export const adminBanUser = (userId: Id) => callAdminEndpoint({ method: 'POST', action: 'user-ban', body: { userId } });

// Announcements
export const adminGetMessages = () => safeFetchArray<JsonRecord>(callAdminEndpoint({ method: 'GET', action: 'messages' }));
export const adminCreateMessage = (title: string, content: string, type: string, expiresAt: string | null) => callAdminEndpoint({
  method: 'POST',
  action: 'message-create',
  body: { title, content, type, expiresAt },
});
export const adminUpdateMessage = (id: Id, updates: JsonRecord) => callAdminEndpoint({
  method: 'PUT',
  action: 'message-update',
  body: { messageId: id, ...updates },
});
export const adminDeleteMessage = (id: Id) => callAdminEndpoint({ method: 'DELETE', action: 'message-delete', body: { messageId: id } });

// Feedback
export const adminGetFeedback = async (): Promise<unknown[]> => {
  const data = await callAdminEndpoint({ method: 'GET', action: 'feedback' });
  if (!Array.isArray(data)) {
    throw new Error('Unexpected admin feedback payload');
  }
  return data;
};
export const adminToggleFeedbackFavorite = (feedbackId: Id, isFavorited: boolean) => callAdminEndpoint({
  method: 'PUT',
  action: 'feedback-favorite',
  body: { feedbackId, isFavorited },
});
export const adminDeleteFeedback = (feedbackId: Id) => callAdminEndpoint({ method: 'DELETE', action: 'feedback-delete', body: { feedbackId } });
export const adminThankFeedback = (feedbackId: Id) => callAdminEndpoint({ method: 'POST', action: 'feedback-thank', body: { feedbackId } });

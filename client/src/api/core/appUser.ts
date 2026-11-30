// The signed-in user's app id (public.users.id), needed for PostgREST writes. RIV-025: moved
// from authApi.js so domain modules can use it without importing authApi (which re-exports
// them). Resolving an uncached id needs the full profile fetch (getMe), which lives in the
// auth domain; authApi.js registers it here when it loads, so behavior is unchanged and
// there is no import cycle.
import { getToken, readCachedAppUserId, rememberAppUserId } from './session';

type CurrentUserLoader = () => Promise<{ id?: number | null } | null | undefined>;

let loadCurrentUser: CurrentUserLoader | null = null;

export const registerCurrentUserLoader = (loader: CurrentUserLoader): void => {
  loadCurrentUser = loader;
};

export const getAppUserId = async (): Promise<number> => {
  const token = getToken();
  if (!token) {
    throw new Error('Must be logged in to write data');
  }

  const cachedAppUserId = readCachedAppUserId(token);
  if (cachedAppUserId) {
    return cachedAppUserId;
  }

  if (!loadCurrentUser) {
    throw new Error('Current user loader is not registered (import authApi first)');
  }
  const user = await loadCurrentUser();
  if (!user?.id) {
    throw new Error('Failed to resolve the current user for Supabase writes');
  }

  rememberAppUserId(token, user.id);
  return user.id;
};

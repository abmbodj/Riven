// The client API, as one import (RIV-025). This file used to hold every API function
// (5,747 lines); it is now a barrel over the typed domain modules below, so existing
// `import * as authApi from './api/authApi'` sites and `vi.mock(..., importOriginal)` spreads
// keep working unchanged. New API code goes in the matching domain module (or a new one),
// never here. Transport and shared helpers live in ./core/.
export {
    AUTH_SESSION_EXPIRED_CODE,
    AUTH_SESSION_EXPIRED_EVENT,
    getToken,
    primeEdgeFunctionAuth,
    setToken,
} from './core/session';

// Accounts
export * from './signInApi';
export * from './twoFactorApi';
export * from './passwordResetApi';
export * from './profileApi';
export * from './guestMigrationApi';
export * from './billingApi';
export * from './heartsApi';

// Study content
export * from './decksApi';
export * from './organizeApi';
export * from './classesApi';
export * from './notesApi';
export * from './audioNotesApi';
export * from './studyApi';
export * from './examsApi';
export * from './examInsightsApi';
export * from './aiApi';
export * from './themeRemoteApi';

// Social
export * from './messagesApi';
export * from './sharingApi';
export * from './groupsApi';
export * from './groupChatApi';
export * from './moderationApi';
export * from './notificationsApi';

// Admin
export * from './adminApi';

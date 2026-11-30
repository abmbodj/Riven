// Web billing, referrals and the owner's simulate-free toggle (RIV-025: split out of
// authApi.js, re-exported from it). Entitlements are decided server-side; these only call the
// edge functions (create-checkout, create-portal, referrals, simulate-free).
import { edgeFunctionFetch } from './core/session';

// Owner: Simulate Free Tier toggle
export const toggleSimulateFree = async () => edgeFunctionFetch('simulate-free', { method: 'POST' });

// ---------- referrals ----------
export const getReferralInfo = () => edgeFunctionFetch('referrals', { method: 'GET', query: { action: 'me' } });
export const applyReferralCode = (code: string) => edgeFunctionFetch('referrals', { method: 'POST', body: { action: 'apply', code } });
export const checkReferralQualification = () => edgeFunctionFetch('referrals', { method: 'POST', body: { action: 'check-qualification' } });

// ---------- Stripe ----------
export const createStripeCheckoutSession = ({ priceId, isSubscription }: { priceId: string; isSubscription: boolean }) =>
  edgeFunctionFetch('create-checkout', { method: 'POST', body: { priceId, isSubscription } });
export const createStripePortalSession = () => edgeFunctionFetch('create-portal', { method: 'POST' });

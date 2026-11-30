// Study hearts (free-tier lives) (RIV-025: split out of authApi.js, re-exported from it).
import { edgeFunctionFetch } from './core/session';

export const getHeartsStatus = () => edgeFunctionFetch('hearts', { method: 'POST', body: { action: 'status' } });
export const getSessionHearts = (deckId: number | string) => edgeFunctionFetch('hearts', { method: 'POST', body: { action: 'session', deckId } });
export const decrementHeart = () => edgeFunctionFetch('hearts', { method: 'POST', body: { action: 'decrement' } });
export const refillHearts = (amount?: number) => edgeFunctionFetch('hearts', { method: 'POST', body: { action: 'refill', amount } });
export const practiceRefill = () => edgeFunctionFetch('hearts', { method: 'POST', body: { action: 'practice-refill' } });

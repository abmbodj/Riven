import { serve } from 'https://deno.land/std@0.224.0/http/server.ts';

import { getCorsHeaders, jsonResponse, normalizeRequestError } from '../_shared/http.ts';
import { reportEdgeException } from '../_shared/sentry.ts';
import { checkRateLimit } from '../_shared/rateLimit.ts';
import { getSupabaseAdmin } from '../_shared/supabaseAdmin.ts';
import { getStripeClient } from '../_shared/stripe.ts';
import { processStripeWebhookEvent } from '../_shared/stripeWebhookCore.mjs';
import { claimStripeEvent } from '../_shared/stripeEventClaimCore.mjs';

type CheckoutUpdatePayload = {
  userId: number;
  tier: string;
  stripeCustomerId: string | null;
  stripeSubscriptionId: string | null;
  expiresAt: string | null;
  /** Supporter checkouts must not replace a lifetime tier. */
  preserveLifetime?: boolean;
};

const USER_BILLING_STATE_SELECT = 'id, email, role, simulate_free_tier, subscription_tier, subscription_expires_at';

const statusError = (status: number, message: string) => {
  const error = new Error(message) as Error & { status?: number };
  error.status = status;
  return error;
};

const ensureWebhookEnvironment = () => {
  if (Deno.env.get('NODE_ENV') === 'production') {
    const stripeSecretKey = Deno.env.get('STRIPE_SECRET_KEY');
    const stripeWebhookSecret = Deno.env.get('STRIPE_WEBHOOK_SECRET');

    if (!stripeSecretKey?.startsWith('sk_live_')) {
      throw statusError(500, 'STRIPE_SECRET_KEY must be a live key in production');
    }

    if (!stripeWebhookSecret?.startsWith('whsec_')) {
      throw statusError(500, 'STRIPE_WEBHOOK_SECRET is required in production');
    }
  }
};

// RIV-027 + two-phase claim (stripeEventClaimCore.mjs): an event is 'processing' until it
// has been applied, then 'done'. A killed attempt leaves a stale 'processing' row that the
// next Stripe retry takes over, instead of being acknowledged as a duplicate forever.
const claimStore = {
  async insertProcessing(eventId: string, claimedAt: string) {
    const { data, error } = await getSupabaseAdmin()
      .from('stripe_processed_events')
      .upsert([{ event_id: eventId, status: 'processing', claimed_at: claimedAt }], { onConflict: 'event_id', ignoreDuplicates: true })
      .select('event_id');
    if (error) throw error;
    return Array.isArray(data) && data.length > 0;
  },
  async read(eventId: string) {
    const { data, error } = await getSupabaseAdmin()
      .from('stripe_processed_events')
      .select('status, claimed_at')
      .eq('event_id', eventId)
      .maybeSingle();
    if (error) throw error;
    return data;
  },
  async takeOver(eventId: string, previousClaimedAt: string, claimedAt: string) {
    const { data, error } = await getSupabaseAdmin()
      .from('stripe_processed_events')
      .update({ claimed_at: claimedAt })
      .eq('event_id', eventId)
      .eq('status', 'processing')
      .eq('claimed_at', previousClaimedAt)
      .select('event_id');
    if (error) throw error;
    return Array.isArray(data) && data.length > 0;
  },
  async markDone(eventId: string) {
    const { error } = await getSupabaseAdmin()
      .from('stripe_processed_events')
      .update({ status: 'done', processed_at: new Date().toISOString() })
      .eq('event_id', eventId);
    if (error) throw error;
  },
  // Only our own claim: a slower attempt must not delete a claim another one took over.
  async release(eventId: string, claimedAt: string) {
    const { error } = await getSupabaseAdmin()
      .from('stripe_processed_events')
      .delete()
      .eq('event_id', eventId)
      .eq('status', 'processing')
      .eq('claimed_at', claimedAt);
    if (error) throw error;
  },
};

const cleanupOldEvents = async () => {
  const admin = getSupabaseAdmin();
  const cutoffIso = new Date(Date.now() - (7 * 24 * 60 * 60 * 1000)).toISOString();
  const { error: cleanupError } = await admin
    .from('stripe_processed_events')
    .delete()
    .eq('status', 'done')
    .lt('processed_at', cutoffIso);

  if (cleanupError) throw cleanupError;
};

const persistence = {
  async updateUserFromCheckout({
    userId,
    tier,
    stripeCustomerId,
    stripeSubscriptionId,
    expiresAt,
    preserveLifetime = false,
  }: CheckoutUpdatePayload): Promise<boolean | 'kept-lifetime'> {
    const admin = getSupabaseAdmin();
    let update = admin
      .from('users')
      .update({
        subscription_tier: tier,
        stripe_customer_id: stripeCustomerId,
        stripe_subscription_id: stripeSubscriptionId,
        subscription_expires_at: expiresAt ?? null,
      })
      .eq('id', userId);
    // Atomic guard: the row is only updated when it is not lifetime. The column is nullable,
    // and `tier <> 'lifetime'` is NULL (not true) for a NULL tier, so NULL must be allowed
    // explicitly or a paying user with no tier would never be upgraded.
    if (preserveLifetime) update = update.or('subscription_tier.is.null,subscription_tier.neq.lifetime');
    const { data, error } = await update.select('id').maybeSingle();

    if (error) throw error;
    if (data?.id) return true;
    if (!preserveLifetime) return false;

    const { data: existing, error: readError } = await admin
      .from('users')
      .select('subscription_tier')
      .eq('id', userId)
      .maybeSingle();
    if (readError) throw readError;
    return existing?.subscription_tier === 'lifetime' ? 'kept-lifetime' : false;
  },

  async getSubscriptionTierByCustomerId(stripeCustomerId: string) {
    const admin = getSupabaseAdmin();
    const { data, error } = await admin
      .from('users')
      .select('subscription_tier')
      .eq('stripe_customer_id', stripeCustomerId)
      .maybeSingle();

    if (error) throw error;
    return data?.subscription_tier || null;
  },

  async getUserBillingStateByCustomerId(stripeCustomerId: string) {
    const admin = getSupabaseAdmin();
    const { data, error } = await admin
      .from('users')
      .select(USER_BILLING_STATE_SELECT)
      .eq('stripe_customer_id', stripeCustomerId)
      .maybeSingle();

    if (error) throw error;
    return data || null;
  },

  async getUserBillingStateByEmail(email: string) {
    const admin = getSupabaseAdmin();
    const normalizedEmail = email.toLowerCase();
    const { data, error } = await admin
      .from('users')
      .select(USER_BILLING_STATE_SELECT)
      .eq('email', normalizedEmail)
      .maybeSingle();

    if (error) throw error;
    return data || null;
  },

  async downgradeUserByCustomerId(stripeCustomerId: string, expiresAt: string | null = null) {
    const admin = getSupabaseAdmin();
    const { data, error } = await admin
      .from('users')
      .update({ subscription_tier: 'free', subscription_expires_at: expiresAt })
      .eq('stripe_customer_id', stripeCustomerId)
      .select(USER_BILLING_STATE_SELECT)
      .maybeSingle();

    if (error) throw error;
    return data || null;
  },

  async downgradeUserByEmail(email: string, expiresAt: string | null = null) {
    const admin = getSupabaseAdmin();
    const normalizedEmail = email.toLowerCase();
    const { data, error } = await admin
      .from('users')
      .update({ subscription_tier: 'free', subscription_expires_at: expiresAt })
      .eq('email', normalizedEmail)
      .select(USER_BILLING_STATE_SELECT)
      .maybeSingle();

    if (error) throw error;
    return data || null;
  },

  async refreshSubscriptionExpiry({
    stripeCustomerId,
    stripeSubscriptionId,
    expiresAt,
  }: { stripeCustomerId: string; stripeSubscriptionId: string; expiresAt: string }) {
    const admin = getSupabaseAdmin();
    const { error } = await admin
      .from('users')
      .update({
        subscription_expires_at: expiresAt,
        stripe_subscription_id: stripeSubscriptionId,
      })
      .eq('stripe_customer_id', stripeCustomerId)
      .eq('subscription_tier', 'supporter');

    if (error) throw error;
  },

  async createUserNotification({
    userId,
    kind,
    title,
    content,
    metadata,
  }: {
    userId: number;
    kind: string;
    title: string;
    content: string;
    metadata?: Record<string, unknown> | null;
  }) {
    const admin = getSupabaseAdmin();
    const { error } = await admin
      .from('user_notifications')
      .insert([{
        user_id: userId,
        kind,
        title,
        content,
        metadata: metadata ?? {},
      }]);

    if (error) throw error;
  },
};

serve(async (request) => {
  if (request.method === 'OPTIONS') {
    return new Response('ok', { headers: getCorsHeaders(request) });
  }
  const rl = await checkRateLimit(request, 'webhook');
  if (rl) return rl;

  if (request.method !== 'POST') {
    return jsonResponse({ error: 'Method not allowed' }, { status: 405 }, request);
  }

  try {
    ensureWebhookEnvironment();

    const stripeWebhookSecret = Deno.env.get('STRIPE_WEBHOOK_SECRET');
    if (!stripeWebhookSecret) {
      throw statusError(503, 'Stripe webhook secret is not configured');
    }

    const signature = request.headers.get('stripe-signature');
    if (!signature) {
      return new Response('Webhook Error: Missing stripe-signature header', {
        status: 400,
        headers: getCorsHeaders(request),
      });
    }

    const rawBody = await request.text();
    const stripe = getStripeClient();

    let event;
    try {
      // Deno's Stripe build verifies with SubtleCrypto, which is async-only: the sync
      // constructEvent always throws "SubtleCryptoProvider cannot be used in a
      // synchronous context", which rejected every delivery with 400.
      event = await stripe.webhooks.constructEventAsync(rawBody, signature, stripeWebhookSecret);
    } catch (error: unknown) {
      const requestError = normalizeRequestError(error);

      console.error('[stripe-webhook edge function] signature verification failed', requestError);
      return new Response(`Webhook Error: ${requestError.message || 'Invalid signature'}`, {
        status: 400,
        headers: getCorsHeaders(request),
      });
    }

    const claim = await claimStripeEvent({ eventId: event.id, store: claimStore });
    if (claim.outcome === 'duplicate') {
      console.info(`[Stripe Webhook] Skipping duplicate event: ${event.id}`);
      return jsonResponse({ received: true, duplicate: true }, {}, request);
    }
    if (claim.outcome === 'busy') {
      // Another attempt is processing it right now. Not a 2xx, so Stripe retries later.
      console.info(`[Stripe Webhook] Event ${event.id} is being processed by another attempt`);
      return jsonResponse({ error: 'Event is being processed; retry later', retry: true }, { status: 409 }, request);
    }

    try {
      await processStripeWebhookEvent({
        event,
        stripe,
        persistence,
        logger: console,
      });
    } catch (processingError) {
      // Release the claim so Stripe's automatic retry can reprocess this event.
      await claimStore.release(event.id, claim.claimedAt).catch(() => {});
      throw processingError;
    }
    // If this fails the row stays 'processing'; Stripe's retry takes it over once stale.
    await claimStore.markDone(event.id);

    // Best-effort cleanup of old idempotency rows after a successful process.
    await cleanupOldEvents().catch(() => {});

    return jsonResponse({ received: true }, {}, request);
  } catch (error: unknown) {
    const requestError = normalizeRequestError(error);

    console.error('[stripe-webhook edge function] error', requestError);
    await reportEdgeException(requestError, { request, functionName: 'stripe-webhook' });
    const status = typeof requestError.status === 'number'
      ? requestError.status
      : typeof requestError.statusCode === 'number'
        ? requestError.statusCode
        : 500;

    return jsonResponse(
      { error: requestError.message || 'Failed to process Stripe webhook' },
      { status },
      request,
    );
  }
});

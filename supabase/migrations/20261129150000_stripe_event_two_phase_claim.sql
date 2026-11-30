-- Two-phase claim for Stripe webhook events (docs/state-machines/findings.md, Stripe S1/S2/S3).
--
-- Before: the handler inserted the event id, then processed it. If the function was killed
-- after the insert (timeout, isolate crash), the row stayed and every Stripe retry was
-- acknowledged as a duplicate, so the event was never applied.
--
-- Now a claim is 'processing' until the handler finishes, then 'done'. A retry that finds a
-- 'processing' row older than the stale window takes it over (compare-and-set on
-- claimed_at); a fresh one gets 409 so Stripe retries later.
--
-- Existing rows were fully processed under the old code, so they default to 'done'. The
-- default also keeps the previous handler correct if it runs against this schema.
ALTER TABLE public.stripe_processed_events
  ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'done',
  ADD COLUMN IF NOT EXISTS claimed_at TIMESTAMPTZ NOT NULL DEFAULT now();

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'stripe_processed_events_status_check'
      AND conrelid = 'public.stripe_processed_events'::regclass
  ) THEN
    ALTER TABLE public.stripe_processed_events
      ADD CONSTRAINT stripe_processed_events_status_check CHECK (status IN ('processing', 'done'));
  END IF;
END $$;

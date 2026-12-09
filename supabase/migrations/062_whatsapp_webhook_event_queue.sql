-- Durable inbox for Meta WhatsApp webhook deliveries.
-- A webhook is acknowledged only after its raw payload has been persisted.
CREATE TABLE IF NOT EXISTS public.whatsapp_webhook_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event_hash text NOT NULL UNIQUE,
  payload jsonb NOT NULL,
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'processing', 'completed', 'dead')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  available_at timestamptz NOT NULL DEFAULT now(),
  locked_at timestamptz,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  processed_at timestamptz
);

CREATE INDEX IF NOT EXISTS whatsapp_webhook_events_ready_idx
  ON public.whatsapp_webhook_events (available_at, created_at)
  WHERE status IN ('pending', 'processing');

ALTER TABLE public.whatsapp_webhook_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.whatsapp_webhook_events FROM anon, authenticated;
GRANT ALL ON public.whatsapp_webhook_events TO service_role;

CREATE OR REPLACE FUNCTION public.claim_whatsapp_webhook_events(
  p_limit integer DEFAULT 10,
  p_event_id uuid DEFAULT NULL,
  p_lease_seconds integer DEFAULT 120
)
RETURNS SETOF public.whatsapp_webhook_events
LANGUAGE sql
SECURITY DEFINER
SET search_path = ''
AS $$
  WITH candidates AS (
    SELECT e.id
    FROM public.whatsapp_webhook_events AS e
    WHERE e.attempts < 12
      AND (p_event_id IS NULL OR e.id = p_event_id)
      AND (
        (e.status = 'pending' AND e.available_at <= now())
        OR
        (e.status = 'processing'
          AND e.locked_at < now() - make_interval(secs => greatest(30, least(p_lease_seconds, 900))))
      )
    ORDER BY e.created_at
    LIMIT greatest(1, least(p_limit, 50))
    FOR UPDATE SKIP LOCKED
  )
  UPDATE public.whatsapp_webhook_events AS e
  SET status = 'processing',
      attempts = e.attempts + 1,
      locked_at = now(),
      last_error = NULL
  FROM candidates
  WHERE e.id = candidates.id
  RETURNING e.*;
$$;

CREATE OR REPLACE FUNCTION public.finish_whatsapp_webhook_event(p_event_id uuid)
RETURNS void
LANGUAGE sql
SECURITY DEFINER
SET search_path = ''
AS $$
  UPDATE public.whatsapp_webhook_events
  SET status = 'completed',
      processed_at = now(),
      locked_at = NULL,
      last_error = NULL
  WHERE id = p_event_id AND status = 'processing';
$$;

CREATE OR REPLACE FUNCTION public.retry_whatsapp_webhook_event(
  p_event_id uuid,
  p_error text
)
RETURNS void
LANGUAGE sql
SECURITY DEFINER
SET search_path = ''
AS $$
  UPDATE public.whatsapp_webhook_events
  SET status = CASE WHEN attempts >= 12 THEN 'dead' ELSE 'pending' END,
      available_at = now() + make_interval(secs => least(3600, 15 * power(2, least(attempts, 8))::integer)),
      locked_at = NULL,
      last_error = left(coalesce(p_error, 'Unknown processing error'), 2000)
  WHERE id = p_event_id AND status = 'processing';
$$;

REVOKE ALL ON FUNCTION public.claim_whatsapp_webhook_events(integer, uuid, integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.finish_whatsapp_webhook_event(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.retry_whatsapp_webhook_event(uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_whatsapp_webhook_events(integer, uuid, integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.finish_whatsapp_webhook_event(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.retry_whatsapp_webhook_event(uuid, text) TO service_role;

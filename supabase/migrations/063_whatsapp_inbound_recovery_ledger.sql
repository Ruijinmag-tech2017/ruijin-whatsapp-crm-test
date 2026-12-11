-- 063_whatsapp_inbound_recovery_ledger.sql
--
-- Durable per-message processing ledger and independently resumable work
-- items. This migration deliberately does not alter current dispatchers.
-- External side-effect outboxes are defined now for later phases; no worker
-- is enabled by this migration.

-- Stable composite references make tenant ownership explicit.
CREATE UNIQUE INDEX IF NOT EXISTS webhook_endpoints_id_account_id_key
  ON public.webhook_endpoints (id, account_id);

CREATE TABLE IF NOT EXISTS public.whatsapp_inbound_processing (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  meta_message_id text NOT NULL CHECK (length(btrim(meta_message_id)) > 0),
  source_event_id uuid REFERENCES public.whatsapp_webhook_events(id) ON DELETE SET NULL,
  contact_id uuid REFERENCES public.contacts(id) ON DELETE SET NULL,
  conversation_id uuid REFERENCES public.conversations(id) ON DELETE SET NULL,
  message_id uuid REFERENCES public.messages(id) ON DELETE SET NULL,
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'processing', 'completed', 'failed')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  available_at timestamptz NOT NULL DEFAULT now(),
  locked_at timestamptz,
  lease_owner uuid,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  CONSTRAINT whatsapp_inbound_processing_account_message_key
    UNIQUE (account_id, meta_message_id),
  CONSTRAINT whatsapp_inbound_processing_id_account_key
    UNIQUE (id, account_id)
);

CREATE INDEX IF NOT EXISTS whatsapp_inbound_processing_ready_idx
  ON public.whatsapp_inbound_processing (available_at, created_at)
  WHERE status IN ('pending', 'processing', 'failed');

CREATE TABLE IF NOT EXISTS public.whatsapp_inbound_work_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  inbound_processing_id uuid NOT NULL,
  account_id uuid NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  meta_message_id text NOT NULL,
  stage text NOT NULL CHECK (stage IN (
    'persist_message', 'flow', 'automation', 'ai_reply', 'public_webhook'
  )),
  target_key text NOT NULL CHECK (length(btrim(target_key)) > 0),
  idempotency_key text NOT NULL CHECK (length(btrim(idempotency_key)) > 0),
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'processing', 'completed', 'skipped', 'failed', 'uncertain')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  available_at timestamptz NOT NULL DEFAULT now(),
  locked_at timestamptz,
  lease_owner uuid,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  started_at timestamptz,
  completed_at timestamptz,
  CONSTRAINT whatsapp_inbound_work_items_parent_fk
    FOREIGN KEY (inbound_processing_id, account_id)
    REFERENCES public.whatsapp_inbound_processing(id, account_id) ON DELETE CASCADE,
  CONSTRAINT whatsapp_inbound_work_items_message_stage_target_key
    UNIQUE (account_id, meta_message_id, stage, target_key),
  CONSTRAINT whatsapp_inbound_work_items_account_idempotency_key
    UNIQUE (account_id, idempotency_key),
  CONSTRAINT whatsapp_inbound_work_items_id_account_key
    UNIQUE (id, account_id)
);

CREATE INDEX IF NOT EXISTS whatsapp_inbound_work_items_ready_idx
  ON public.whatsapp_inbound_work_items (available_at, created_at)
  WHERE status IN ('pending', 'processing', 'failed');

CREATE TABLE IF NOT EXISTS public.whatsapp_outbound_outbox (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  inbound_work_item_id uuid,
  idempotency_key text NOT NULL CHECK (length(btrim(idempotency_key)) > 0),
  operation_key text NOT NULL CHECK (length(btrim(operation_key)) > 0),
  payload jsonb NOT NULL,
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'sending', 'sent', 'failed', 'uncertain')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  available_at timestamptz NOT NULL DEFAULT now(),
  locked_at timestamptz,
  lease_owner uuid,
  meta_wamid text,
  response_payload jsonb,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  sent_at timestamptz,
  CONSTRAINT whatsapp_outbound_outbox_work_item_fk
    FOREIGN KEY (inbound_work_item_id, account_id)
    REFERENCES public.whatsapp_inbound_work_items(id, account_id) ON DELETE SET NULL,
  CONSTRAINT whatsapp_outbound_outbox_account_idempotency_key
    UNIQUE (account_id, idempotency_key),
  CONSTRAINT whatsapp_outbound_outbox_work_operation_key
    UNIQUE (inbound_work_item_id, operation_key)
);

CREATE INDEX IF NOT EXISTS whatsapp_outbound_outbox_ready_idx
  ON public.whatsapp_outbound_outbox (available_at, created_at)
  WHERE status IN ('pending', 'sending', 'failed');

CREATE TABLE IF NOT EXISTS public.public_webhook_deliveries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  inbound_work_item_id uuid NOT NULL,
  endpoint_id uuid NOT NULL,
  event_name text NOT NULL CHECK (length(btrim(event_name)) > 0),
  payload jsonb NOT NULL,
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'sending', 'delivered', 'failed', 'uncertain')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  available_at timestamptz NOT NULL DEFAULT now(),
  locked_at timestamptz,
  lease_owner uuid,
  response_status integer,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  delivered_at timestamptz,
  CONSTRAINT public_webhook_deliveries_work_item_fk
    FOREIGN KEY (inbound_work_item_id, account_id)
    REFERENCES public.whatsapp_inbound_work_items(id, account_id) ON DELETE CASCADE,
  CONSTRAINT public_webhook_deliveries_endpoint_fk
    FOREIGN KEY (endpoint_id, account_id)
    REFERENCES public.webhook_endpoints(id, account_id) ON DELETE CASCADE,
  CONSTRAINT public_webhook_deliveries_logical_event_key
    UNIQUE (account_id, inbound_work_item_id, endpoint_id, event_name)
);

CREATE INDEX IF NOT EXISTS public_webhook_deliveries_ready_idx
  ON public.public_webhook_deliveries (available_at, created_at)
  WHERE status IN ('pending', 'sending', 'failed');

-- No browser/client role can read or mutate recovery payloads. All writes are
-- performed by trusted server-side workers using the service-role client.
ALTER TABLE public.whatsapp_inbound_processing ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.whatsapp_inbound_work_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.whatsapp_outbound_outbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.public_webhook_deliveries ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.whatsapp_inbound_processing FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.whatsapp_inbound_work_items FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.whatsapp_outbound_outbox FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.public_webhook_deliveries FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.whatsapp_inbound_processing TO service_role;
GRANT ALL ON public.whatsapp_inbound_work_items TO service_role;
GRANT ALL ON public.whatsapp_outbound_outbox TO service_role;
GRANT ALL ON public.public_webhook_deliveries TO service_role;

-- Claim only independently retryable work. An expired lease can reclaim a
-- database work item, but does not imply that an external send is safe to
-- repeat; outbound outbox rows are intentionally not claimed here.
CREATE OR REPLACE FUNCTION public.claim_whatsapp_inbound_work_items(
  p_limit integer DEFAULT 10,
  p_lease_seconds integer DEFAULT 120,
  p_stage text DEFAULT NULL,
  p_worker_id uuid DEFAULT gen_random_uuid()
)
RETURNS SETOF public.whatsapp_inbound_work_items
LANGUAGE sql
SECURITY DEFINER
SET search_path = ''
AS $$
  WITH candidates AS (
    SELECT w.id
    FROM public.whatsapp_inbound_work_items AS w
    WHERE w.attempts < 12
      AND (p_stage IS NULL OR w.stage = p_stage)
      AND (
        (w.status IN ('pending', 'failed') AND w.available_at <= now())
        OR
        (w.status = 'processing'
          AND w.locked_at < now() - make_interval(secs => greatest(30, least(p_lease_seconds, 900))))
      )
    ORDER BY w.available_at, w.created_at
    LIMIT greatest(1, least(p_limit, 50))
    FOR UPDATE SKIP LOCKED
  )
  UPDATE public.whatsapp_inbound_work_items AS w
  SET status = 'processing',
      attempts = w.attempts + 1,
      locked_at = now(),
      lease_owner = p_worker_id,
      started_at = COALESCE(w.started_at, now()),
      updated_at = now(),
      last_error = NULL
  FROM candidates
  WHERE w.id = candidates.id
  RETURNING w.*;
$$;

CREATE OR REPLACE FUNCTION public.finish_whatsapp_inbound_work_item(
  p_work_item_id uuid,
  p_status text,
  p_error text DEFAULT NULL,
  p_retry_delay_seconds integer DEFAULT 60,
  p_worker_id uuid DEFAULT NULL
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF p_status NOT IN ('completed', 'skipped', 'failed', 'uncertain') THEN
    RAISE EXCEPTION 'Invalid work item result status' USING ERRCODE = '22023';
  END IF;

  UPDATE public.whatsapp_inbound_work_items
  SET status = p_status,
      available_at = CASE
        WHEN p_status = 'failed'
          THEN now() + make_interval(secs => greatest(1, least(p_retry_delay_seconds, 3600)))
        ELSE available_at
      END,
      locked_at = NULL,
      lease_owner = NULL,
      last_error = CASE WHEN p_status IN ('failed', 'uncertain')
        THEN left(coalesce(p_error, 'Processing failed'), 2000)
        ELSE NULL END,
      completed_at = CASE WHEN p_status IN ('completed', 'skipped', 'uncertain')
        THEN now() ELSE NULL END,
      updated_at = now()
  WHERE id = p_work_item_id
    AND status = 'processing'
    AND (p_worker_id IS NULL OR lease_owner = p_worker_id);

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Work item is not leased by this worker' USING ERRCODE = '40001';
  END IF;
END;
$$;

ALTER FUNCTION public.claim_whatsapp_inbound_work_items(integer, integer, text, uuid) OWNER TO postgres;
ALTER FUNCTION public.finish_whatsapp_inbound_work_item(uuid, text, text, integer, uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.claim_whatsapp_inbound_work_items(integer, integer, text, uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.finish_whatsapp_inbound_work_item(uuid, text, text, integer, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_whatsapp_inbound_work_items(integer, integer, text, uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.finish_whatsapp_inbound_work_item(uuid, text, text, integer, uuid) TO service_role;

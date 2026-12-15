-- 067_whatsapp_inbound_work_item_enqueue.sql
--
-- Idempotently materialize one downstream stage target for a persisted
-- inbound message. Existing work-item state and payload are never reset on
-- replay, so completed/processing targets cannot be accidentally reopened.

CREATE OR REPLACE FUNCTION public.enqueue_whatsapp_inbound_work_item(
  p_account_id uuid,
  p_meta_message_id text,
  p_stage text,
  p_target_key text,
  p_idempotency_key text,
  p_payload jsonb DEFAULT '{}'::jsonb
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_processing_id uuid;
  v_work_item_id uuid;
BEGIN
  IF p_meta_message_id IS NULL OR length(btrim(p_meta_message_id)) = 0
     OR p_target_key IS NULL OR length(btrim(p_target_key)) = 0
     OR p_idempotency_key IS NULL OR length(btrim(p_idempotency_key)) = 0 THEN
    RAISE EXCEPTION 'Message id, target key and idempotency key are required'
      USING ERRCODE = '22023';
  END IF;

  IF p_stage NOT IN ('flow', 'automation', 'ai_reply', 'public_webhook') THEN
    RAISE EXCEPTION 'Invalid downstream recovery stage' USING ERRCODE = '22023';
  END IF;

  SELECT id INTO v_processing_id
  FROM public.whatsapp_inbound_processing
  WHERE account_id = p_account_id
    AND meta_message_id = p_meta_message_id
  FOR UPDATE;

  IF v_processing_id IS NULL THEN
    RAISE EXCEPTION 'Inbound processing ledger row does not exist'
      USING ERRCODE = '23503';
  END IF;

  INSERT INTO public.whatsapp_inbound_work_items (
    inbound_processing_id, account_id, meta_message_id,
    stage, target_key, idempotency_key, payload, status
  )
  VALUES (
    v_processing_id, p_account_id, p_meta_message_id,
    p_stage, p_target_key, p_idempotency_key, coalesce(p_payload, '{}'::jsonb), 'pending'
  )
  ON CONFLICT (account_id, meta_message_id, stage, target_key) DO NOTHING;

  SELECT id INTO v_work_item_id
  FROM public.whatsapp_inbound_work_items
  WHERE account_id = p_account_id
    AND meta_message_id = p_meta_message_id
    AND stage = p_stage
    AND target_key = p_target_key;

  IF v_work_item_id IS NULL THEN
    RAISE EXCEPTION 'Unable to materialize inbound work item; idempotency key may conflict'
      USING ERRCODE = '23505';
  END IF;

  RETURN v_work_item_id;
END;
$$;

ALTER FUNCTION public.enqueue_whatsapp_inbound_work_item(uuid,text,text,text,text,jsonb)
  OWNER TO postgres;
REVOKE ALL ON FUNCTION public.enqueue_whatsapp_inbound_work_item(uuid,text,text,text,text,jsonb)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.enqueue_whatsapp_inbound_work_item(uuid,text,text,text,text,jsonb)
  TO service_role;

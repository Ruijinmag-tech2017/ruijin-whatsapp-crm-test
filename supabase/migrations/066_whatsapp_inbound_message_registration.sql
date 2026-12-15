-- 066_whatsapp_inbound_message_registration.sql
--
-- Atomically register an already-persisted inbound message in the recovery
-- ledger. The webhook can safely call this on both first delivery and replay.

CREATE OR REPLACE FUNCTION public.register_whatsapp_inbound_message(
  p_account_id uuid,
  p_meta_message_id text,
  p_contact_id uuid,
  p_conversation_id uuid,
  p_message_id uuid,
  p_idempotency_key text,
  p_source_event_id uuid DEFAULT NULL
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_processing_id uuid;
BEGIN
  IF p_meta_message_id IS NULL OR length(btrim(p_meta_message_id)) = 0 THEN
    RAISE EXCEPTION 'Meta message id is required' USING ERRCODE = '22023';
  END IF;
  IF p_idempotency_key IS NULL OR length(btrim(p_idempotency_key)) = 0 THEN
    RAISE EXCEPTION 'Idempotency key is required' USING ERRCODE = '22023';
  END IF;

  -- Validate every referenced business row belongs to the same tenant.
  IF NOT EXISTS (
    SELECT 1 FROM public.contacts
    WHERE id = p_contact_id AND account_id = p_account_id
  ) THEN
    RAISE EXCEPTION 'Contact does not belong to account' USING ERRCODE = '23503';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.conversations
    WHERE id = p_conversation_id
      AND account_id = p_account_id
      AND contact_id = p_contact_id
  ) THEN
    RAISE EXCEPTION 'Conversation does not belong to account/contact' USING ERRCODE = '23503';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.messages
    WHERE id = p_message_id AND conversation_id = p_conversation_id
  ) THEN
    RAISE EXCEPTION 'Message does not belong to conversation' USING ERRCODE = '23503';
  END IF;

  INSERT INTO public.whatsapp_inbound_processing (
    account_id, meta_message_id, source_event_id,
    contact_id, conversation_id, message_id, status
  )
  VALUES (
    p_account_id, p_meta_message_id, p_source_event_id,
    p_contact_id, p_conversation_id, p_message_id, 'pending'
  )
  ON CONFLICT (account_id, meta_message_id) DO UPDATE
  SET source_event_id = COALESCE(
        public.whatsapp_inbound_processing.source_event_id,
        EXCLUDED.source_event_id
      ),
      contact_id = EXCLUDED.contact_id,
      conversation_id = EXCLUDED.conversation_id,
      message_id = EXCLUDED.message_id,
      updated_at = now()
  RETURNING id INTO v_processing_id;

  -- The durable message insert has already succeeded. Record that stage as
  -- complete; later phases add independently resumable downstream stages.
  INSERT INTO public.whatsapp_inbound_work_items (
    inbound_processing_id, account_id, meta_message_id,
    stage, target_key, idempotency_key, payload,
    status, attempts, started_at, completed_at
  )
  VALUES (
    v_processing_id, p_account_id, p_meta_message_id,
    'persist_message', 'message', p_idempotency_key,
    jsonb_build_object(
      'contact_id', p_contact_id,
      'conversation_id', p_conversation_id,
      'message_id', p_message_id
    ),
    'completed', 1, now(), now()
  )
  ON CONFLICT (account_id, meta_message_id, stage, target_key) DO NOTHING;

  RETURN v_processing_id;
END;
$$;

ALTER FUNCTION public.register_whatsapp_inbound_message(
  uuid, text, uuid, uuid, uuid, text, uuid
) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.register_whatsapp_inbound_message(
  uuid, text, uuid, uuid, uuid, text, uuid
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.register_whatsapp_inbound_message(
  uuid, text, uuid, uuid, uuid, text, uuid
) TO service_role;

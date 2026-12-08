-- ============================================================
-- 061_message_played_status
--
-- Meta added the `played` message-status webhook for voice messages.
-- Preserve that receipt instead of dropping it at the webhook boundary:
-- it is a forward-only status after `read`, and the inbox renders it
-- with the same blue double-check used for a read receipt.
--
-- Idempotent — safe to re-run.
-- ============================================================

ALTER TABLE messages
  DROP CONSTRAINT IF EXISTS messages_status_check;

ALTER TABLE messages
  ADD CONSTRAINT messages_status_check
  CHECK (status IN ('sending', 'sent', 'delivered', 'read', 'played', 'failed'));

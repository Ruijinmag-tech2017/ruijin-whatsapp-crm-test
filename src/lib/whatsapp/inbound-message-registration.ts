import type { SupabaseClient } from '@supabase/supabase-js'
import { buildRecoveryIdempotencyKey } from './inbound-recovery-core'

export interface RegisterInboundMessageInput {
  accountId: string
  metaMessageId: string
  contactId: string
  conversationId: string
  messageId: string
  sourceEventId?: string | null
}

/**
 * Register an inbound message after its CRM message row exists.
 * Safe to call for both the first webhook delivery and duplicate replays.
 */
export async function registerInboundMessage(
  db: SupabaseClient,
  input: RegisterInboundMessageInput,
): Promise<string> {
  const idempotencyKey = buildRecoveryIdempotencyKey({
    accountId: input.accountId,
    metaMessageId: input.metaMessageId,
    stage: 'persist_message',
    targetKey: 'message',
    operationKey: 'persist',
  })

  const { data, error } = await db.rpc('register_whatsapp_inbound_message', {
    p_account_id: input.accountId,
    p_meta_message_id: input.metaMessageId,
    p_contact_id: input.contactId,
    p_conversation_id: input.conversationId,
    p_message_id: input.messageId,
    p_idempotency_key: idempotencyKey,
    p_source_event_id: input.sourceEventId ?? null,
  })

  if (error) {
    throw new Error(`Unable to register inbound message recovery ledger: ${error.message}`)
  }
  if (typeof data !== 'string') {
    throw new Error('Inbound message recovery registration returned no ledger id')
  }
  return data
}

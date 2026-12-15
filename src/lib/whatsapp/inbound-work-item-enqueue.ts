import type { SupabaseClient } from '@supabase/supabase-js'
import {
  buildRecoveryIdempotencyKey,
  type InboundRecoveryStage,
} from './inbound-recovery-core'

export interface EnqueueInboundWorkItemInput {
  accountId: string
  metaMessageId: string
  stage: Exclude<InboundRecoveryStage, 'persist_message'>
  targetKey: string
  operationKey: string
  payload?: Record<string, unknown>
}

/**
 * Materialize one tenant-scoped downstream target without resetting an
 * existing item's status or immutable payload on duplicate webhook replay.
 */
export async function enqueueInboundWorkItem(
  db: SupabaseClient,
  input: EnqueueInboundWorkItemInput,
): Promise<string> {
  const idempotencyKey = buildRecoveryIdempotencyKey({
    accountId: input.accountId,
    metaMessageId: input.metaMessageId,
    stage: input.stage,
    targetKey: input.targetKey,
    operationKey: input.operationKey,
  })

  const { data, error } = await db.rpc('enqueue_whatsapp_inbound_work_item', {
    p_account_id: input.accountId,
    p_meta_message_id: input.metaMessageId,
    p_stage: input.stage,
    p_target_key: input.targetKey,
    p_idempotency_key: idempotencyKey,
    p_payload: input.payload ?? {},
  })

  if (error) {
    throw new Error(`Unable to enqueue inbound ${input.stage} work item: ${error.message}`)
  }
  if (typeof data !== 'string') {
    throw new Error('Inbound work-item enqueue returned no id')
  }
  return data
}

import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { enqueueInboundWorkItem } from './inbound-work-item-enqueue'

describe('enqueueInboundWorkItem', () => {
  const rpc = vi.fn()
  const db = { rpc } as unknown as SupabaseClient
  const input = {
    accountId: 'account-1',
    metaMessageId: 'wamid.123',
    stage: 'automation' as const,
    targetKey: 'automation-42:new_message_received',
    operationKey: 'dispatch',
    payload: { contactId: 'contact-1', conversationId: 'conversation-1' },
  }

  beforeEach(() => rpc.mockReset())

  it('calls the idempotent RPC with a deterministic tenant-scoped key', async () => {
    rpc.mockResolvedValue({ data: 'work-item-1', error: null })
    await expect(enqueueInboundWorkItem(db, input)).resolves.toBe('work-item-1')
    expect(rpc).toHaveBeenCalledWith('enqueue_whatsapp_inbound_work_item', {
      p_account_id: input.accountId,
      p_meta_message_id: input.metaMessageId,
      p_stage: input.stage,
      p_target_key: input.targetKey,
      p_idempotency_key: expect.stringMatching(/^wacr1_[a-f0-9]{64}$/),
      p_payload: input.payload,
    })
  })

  it('defaults the immutable payload snapshot to an empty object', async () => {
    rpc.mockResolvedValue({ data: 'work-item-1', error: null })
    await enqueueInboundWorkItem(db, { ...input, payload: undefined })
    expect(rpc.mock.calls[0][1].p_payload).toEqual({})
  })

  it('surfaces database errors for durable retry handling', async () => {
    rpc.mockResolvedValue({ data: null, error: { message: 'ledger missing' } })
    await expect(enqueueInboundWorkItem(db, input)).rejects.toThrow(
      'Unable to enqueue inbound automation work item: ledger missing',
    )
  })

  it('rejects an empty result', async () => {
    rpc.mockResolvedValue({ data: null, error: null })
    await expect(enqueueInboundWorkItem(db, input)).rejects.toThrow(
      'Inbound work-item enqueue returned no id',
    )
  })
})

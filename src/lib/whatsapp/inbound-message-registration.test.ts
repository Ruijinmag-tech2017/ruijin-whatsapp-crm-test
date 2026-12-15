import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { registerInboundMessage } from './inbound-message-registration'

describe('registerInboundMessage', () => {
  const rpc = vi.fn()
  const db = { rpc } as unknown as SupabaseClient
  const input = {
    accountId: 'account-1',
    metaMessageId: 'wamid.123',
    contactId: 'contact-1',
    conversationId: 'conversation-1',
    messageId: 'message-1',
    sourceEventId: 'event-1',
  }

  beforeEach(() => {
    rpc.mockReset()
  })

  it('calls the atomic registration RPC with a stable tenant-scoped key', async () => {
    rpc.mockResolvedValue({ data: 'ledger-1', error: null })

    await expect(registerInboundMessage(db, input)).resolves.toBe('ledger-1')
    expect(rpc).toHaveBeenCalledWith('register_whatsapp_inbound_message', {
      p_account_id: input.accountId,
      p_meta_message_id: input.metaMessageId,
      p_contact_id: input.contactId,
      p_conversation_id: input.conversationId,
      p_message_id: input.messageId,
      p_idempotency_key: expect.stringMatching(/^wacr1_[a-f0-9]{64}$/),
      p_source_event_id: input.sourceEventId,
    })
  })

  it('uses null when no source webhook event is supplied', async () => {
    rpc.mockResolvedValue({ data: 'ledger-1', error: null })
    await registerInboundMessage(db, { ...input, sourceEventId: undefined })
    expect(rpc.mock.calls[0][1].p_source_event_id).toBeNull()
  })

  it('surfaces database errors for the webhook queue to retry', async () => {
    rpc.mockResolvedValue({ data: null, error: { message: 'database unavailable' } })

    await expect(registerInboundMessage(db, input)).rejects.toThrow(
      'Unable to register inbound message recovery ledger: database unavailable',
    )
  })

  it('rejects an empty RPC result instead of claiming registration succeeded', async () => {
    rpc.mockResolvedValue({ data: null, error: null })
    await expect(registerInboundMessage(db, input)).rejects.toThrow(
      'Inbound message recovery registration returned no ledger id',
    )
  })
})

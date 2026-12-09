import { createHash } from 'node:crypto'
import type { SupabaseClient } from '@supabase/supabase-js'

export const WEBHOOK_EVENT_MAX_ATTEMPTS = 12

export interface QueuedWebhookEvent {
  id: string
  payload: { entry?: unknown[] }
  attempts: number
}

export function hashWebhookPayload(rawBody: string): string {
  return createHash('sha256').update(rawBody).digest('hex')
}

/**
 * Persist the verified Meta payload before acknowledging the delivery.
 * The hash makes Meta retries of the same byte-for-byte payload idempotent.
 */
export async function enqueueWebhookEvent(
  db: SupabaseClient,
  rawBody: string,
  payload: { entry?: unknown[] },
): Promise<{ id: string; status: string } | null> {
  const eventHash = hashWebhookPayload(rawBody)
  const { error: insertError } = await db
    .from('whatsapp_webhook_events')
    .upsert(
      { event_hash: eventHash, payload, status: 'pending' },
      { onConflict: 'event_hash', ignoreDuplicates: true },
    )

  if (insertError) {
    console.error('[webhook-queue] enqueue failed:', insertError.message)
    return null
  }

  const { data, error } = await db
    .from('whatsapp_webhook_events')
    .select('id, status')
    .eq('event_hash', eventHash)
    .maybeSingle()

  if (error || !data) {
    console.error('[webhook-queue] lookup after enqueue failed:', error?.message)
    return null
  }

  return data as { id: string; status: string }
}

export async function claimWebhookEvents(
  db: SupabaseClient,
  options: { limit?: number; eventId?: string; leaseSeconds?: number } = {},
): Promise<QueuedWebhookEvent[]> {
  const { data, error } = await db.rpc('claim_whatsapp_webhook_events', {
    p_limit: options.limit ?? 10,
    p_event_id: options.eventId ?? null,
    p_lease_seconds: options.leaseSeconds ?? 120,
  })
  if (error) {
    throw new Error(`Unable to claim webhook events: ${error.message}`)
  }
  return (data ?? []) as QueuedWebhookEvent[]
}

export async function completeWebhookEvent(
  db: SupabaseClient,
  eventId: string,
): Promise<void> {
  const { error } = await db.rpc('finish_whatsapp_webhook_event', {
    p_event_id: eventId,
  })
  if (error) throw new Error(`Unable to complete webhook event: ${error.message}`)
}

export async function retryWebhookEvent(
  db: SupabaseClient,
  eventId: string,
  errorMessage: string,
): Promise<void> {
  const { error } = await db.rpc('retry_whatsapp_webhook_event', {
    p_event_id: eventId,
    p_error: errorMessage.slice(0, 2000),
  })
  if (error) throw new Error(`Unable to schedule webhook retry: ${error.message}`)
}

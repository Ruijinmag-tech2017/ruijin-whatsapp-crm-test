import { timingSafeEqual } from 'node:crypto'
import { NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/automations/admin-client'
import {
  claimWebhookEvents,
  completeWebhookEvent,
  retryWebhookEvent,
} from '@/lib/whatsapp/webhook-event-queue'
import { processWebhook } from '../route'

export const maxDuration = 60

function authorized(request: Request): boolean {
  const configured = process.env.WEBHOOK_QUEUE_SECRET
  const presented = request.headers.get('authorization')?.replace(/^Bearer\s+/i, '')
  if (!configured || !presented) return false

  const expectedBytes = Buffer.from(configured)
  const presentedBytes = Buffer.from(presented)
  return expectedBytes.length === presentedBytes.length &&
    timingSafeEqual(expectedBytes, presentedBytes)
}

/**
 * Protected worker endpoint. Invoke from a scheduler once per minute.
 * The database claim function uses SKIP LOCKED and expiring leases, so
 * concurrent workers cannot process the same event at the same time.
 */
export async function POST(request: Request) {
  if (!authorized(request)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const db = supabaseAdmin()
  let events
  try {
    events = await claimWebhookEvents(db, { limit: 10, leaseSeconds: 120 })
  } catch (error) {
    console.error('[webhook-worker] claim failed:', error)
    return NextResponse.json({ error: 'Unable to claim events' }, { status: 503 })
  }

  let completed = 0
  let retried = 0
  for (const event of events) {
    try {
      await processWebhook(event.payload as Parameters<typeof processWebhook>[0])
      await completeWebhookEvent(db, event.id)
      completed++
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      console.error('[webhook-worker] event failed:', event.id, message)
      try {
        await retryWebhookEvent(db, event.id, message)
        retried++
      } catch (retryError) {
        console.error('[webhook-worker] could not schedule retry:', event.id, retryError)
      }
    }
  }

  return NextResponse.json({ claimed: events.length, completed, retried })
}

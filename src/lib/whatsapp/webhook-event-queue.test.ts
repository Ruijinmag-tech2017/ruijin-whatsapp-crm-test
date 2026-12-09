import { describe, expect, it } from 'vitest'
import { hashWebhookPayload } from './webhook-event-queue'

describe('hashWebhookPayload', () => {
  it('is deterministic for the exact raw payload', () => {
    const body = '{"entry":[{"id":"waba-1"}]}'
    expect(hashWebhookPayload(body)).toBe(hashWebhookPayload(body))
  })

  it('changes when the raw payload bytes change', () => {
    expect(hashWebhookPayload('{"entry":[]}')).not.toBe(
      hashWebhookPayload('{ "entry": [] }'),
    )
  })

  it('returns a SHA-256 hex digest', () => {
    expect(hashWebhookPayload('{}')).toMatch(/^[a-f0-9]{64}$/)
  })
})

import { describe, expect, it } from 'vitest'

import {
  INBOUND_RECOVERY_MAX_ATTEMPTS,
  buildRecoveryIdempotencyKey,
  canRetryRecovery,
  canTransitionWorkItem,
  classifyRecoveryFailure,
  getRecoveryRetryDelayMs,
  isRecoveryLeaseExpired,
} from './inbound-recovery-core'

const scope = {
  accountId: 'account-1',
  metaMessageId: 'wamid.123',
  stage: 'automation' as const,
  targetKey: 'automation-7:message_received',
  operationKey: 'dispatch',
}

describe('buildRecoveryIdempotencyKey', () => {
  it('is deterministic for the same logical operation', () => {
    expect(buildRecoveryIdempotencyKey(scope)).toBe(
      buildRecoveryIdempotencyKey({ ...scope }),
    )
  })

  it('isolates keys by tenant', () => {
    expect(buildRecoveryIdempotencyKey(scope)).not.toBe(
      buildRecoveryIdempotencyKey({ ...scope, accountId: 'account-2' }),
    )
  })

  it('isolates stage, target, and operation scopes', () => {
    const key = buildRecoveryIdempotencyKey(scope)
    expect(buildRecoveryIdempotencyKey({ ...scope, stage: 'flow' })).not.toBe(key)
    expect(buildRecoveryIdempotencyKey({ ...scope, targetKey: 'automation-8' })).not.toBe(key)
    expect(buildRecoveryIdempotencyKey({ ...scope, operationKey: 'send-reply' })).not.toBe(key)
  })

  it('rejects empty identity fields', () => {
    expect(() => buildRecoveryIdempotencyKey({ ...scope, accountId: ' ' })).toThrow(
      'accountId must not be empty',
    )
  })

  it('returns a compact versioned SHA-256 key', () => {
    expect(buildRecoveryIdempotencyKey(scope)).toMatch(/^wacr1_[a-f0-9]{64}$/)
  })
})

describe('canTransitionWorkItem', () => {
  it.each([
    ['pending', 'processing', true],
    ['pending', 'skipped', true],
    ['processing', 'completed', true],
    ['processing', 'failed', true],
    ['processing', 'uncertain', true],
    ['failed', 'processing', true],
    ['completed', 'processing', false],
    ['skipped', 'processing', false],
    ['uncertain', 'processing', false],
    ['failed', 'completed', false],
  ] as const)('%s -> %s is %s', (from, to, expected) => {
    expect(canTransitionWorkItem(from, to)).toBe(expected)
  })

  it('allows idempotent same-state observations', () => {
    expect(canTransitionWorkItem('completed', 'completed')).toBe(true)
  })
})

describe('classifyRecoveryFailure', () => {
  it('classifies transient failures as retryable', () => {
    expect(classifyRecoveryFailure('transient_failure')).toBe('retryable')
  })

  it('classifies definitive failures and success as terminal', () => {
    expect(classifyRecoveryFailure('permanent_failure')).toBe('terminal')
    expect(classifyRecoveryFailure('success')).toBe('terminal')
  })

  it('keeps ambiguous external outcomes uncertain', () => {
    expect(classifyRecoveryFailure('ambiguous_external_result')).toBe('uncertain')
  })
})

describe('canRetryRecovery', () => {
  it('allows retryable work below the attempt cap', () => {
    expect(canRetryRecovery('retryable', INBOUND_RECOVERY_MAX_ATTEMPTS - 1)).toBe(true)
  })

  it('stops retrying at the attempt cap', () => {
    expect(canRetryRecovery('retryable', INBOUND_RECOVERY_MAX_ATTEMPTS)).toBe(false)
  })

  it('never automatically retries terminal or uncertain work', () => {
    expect(canRetryRecovery('terminal', 1)).toBe(false)
    expect(canRetryRecovery('uncertain', 1)).toBe(false)
  })

  it('rejects invalid attempt counts', () => {
    expect(() => canRetryRecovery('retryable', -1)).toThrow(RangeError)
  })
})

describe('isRecoveryLeaseExpired', () => {
  it('does not expire before the lease boundary', () => {
    expect(isRecoveryLeaseExpired(1_000, 10_999, 10_000)).toBe(false)
  })

  it('expires at the exact lease boundary', () => {
    expect(isRecoveryLeaseExpired(1_000, 11_000, 10_000)).toBe(true)
  })

  it('does not treat a future lock timestamp as expired', () => {
    expect(isRecoveryLeaseExpired(20_000, 10_000, 5_000)).toBe(false)
  })

  it('rejects invalid lease durations', () => {
    expect(() => isRecoveryLeaseExpired(1_000, 2_000, -1)).toThrow(RangeError)
  })
})

describe('getRecoveryRetryDelayMs', () => {
  it('uses bounded exponential backoff', () => {
    expect([1, 2, 3, 4].map((attempt) => getRecoveryRetryDelayMs(attempt))).toEqual([
      1_000,
      2_000,
      4_000,
      8_000,
    ])
  })

  it('caps the delay at one hour', () => {
    expect(getRecoveryRetryDelayMs(20)).toBe(60 * 60 * 1_000)
  })

  it('supports a caller-provided cap', () => {
    expect(getRecoveryRetryDelayMs(5, 500, 2_000)).toBe(2_000)
  })

  it('rejects invalid attempt numbers', () => {
    expect(() => getRecoveryRetryDelayMs(0)).toThrow(RangeError)
  })
})

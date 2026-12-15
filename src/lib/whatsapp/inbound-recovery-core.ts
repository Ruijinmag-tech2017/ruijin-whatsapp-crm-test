import { createHash } from 'node:crypto'

export const INBOUND_RECOVERY_MAX_ATTEMPTS = 12
export const INBOUND_RECOVERY_BASE_BACKOFF_MS = 1_000
export const INBOUND_RECOVERY_MAX_BACKOFF_MS = 60 * 60 * 1_000

export type InboundRecoveryStage =
  | 'persist_message'
  | 'flow'
  | 'automation'
  | 'ai_reply'
  | 'public_webhook'

export type WorkItemStatus =
  | 'pending'
  | 'processing'
  | 'completed'
  | 'skipped'
  | 'failed'
  | 'uncertain'

export interface RecoveryIdempotencyScope {
  accountId: string
  metaMessageId: string
  stage: InboundRecoveryStage
  targetKey: string
  operationKey: string
}

export type RecoveryFailureKind =
  | 'transient_failure'
  | 'permanent_failure'
  | 'ambiguous_external_result'
  | 'success'

export type RecoveryDisposition = 'retryable' | 'terminal' | 'uncertain'

const ALLOWED_TRANSITIONS: Record<WorkItemStatus, readonly WorkItemStatus[]> = {
  pending: ['processing', 'skipped'],
  processing: ['processing', 'completed', 'skipped', 'failed', 'uncertain'],
  completed: [],
  skipped: [],
  failed: ['processing'],
  uncertain: [],
}

function assertNonEmpty(value: string, field: string): void {
  if (!value.trim()) {
    throw new Error(`${field} must not be empty`)
  }
}

/**
 * Build a stable, tenant-scoped key for one logical recovery operation.
 * JSON tuple encoding avoids delimiter collisions; hashing keeps DB keys compact.
 */
export function buildRecoveryIdempotencyKey(
  scope: RecoveryIdempotencyScope,
): string {
  assertNonEmpty(scope.accountId, 'accountId')
  assertNonEmpty(scope.metaMessageId, 'metaMessageId')
  assertNonEmpty(scope.targetKey, 'targetKey')
  assertNonEmpty(scope.operationKey, 'operationKey')

  const canonicalScope = JSON.stringify([
    scope.accountId,
    scope.metaMessageId,
    scope.stage,
    scope.targetKey,
    scope.operationKey,
  ])
  const digest = createHash('sha256').update(canonicalScope).digest('hex')
  return `wacr1_${digest}`
}

export function canTransitionWorkItem(
  from: WorkItemStatus,
  to: WorkItemStatus,
): boolean {
  return from === to || ALLOWED_TRANSITIONS[from].includes(to)
}

export function classifyRecoveryFailure(
  kind: RecoveryFailureKind,
): RecoveryDisposition {
  switch (kind) {
    case 'transient_failure':
      return 'retryable'
    case 'permanent_failure':
    case 'success':
      return 'terminal'
    case 'ambiguous_external_result':
      return 'uncertain'
  }
}

/**
 * Attempts is the number already claimed/started. The database claim RPC
 * permits a new claim only while attempts < maxAttempts.
 */
export function canRetryRecovery(
  disposition: RecoveryDisposition,
  attempts: number,
  maxAttempts = INBOUND_RECOVERY_MAX_ATTEMPTS,
): boolean {
  if (!Number.isInteger(attempts) || attempts < 0) {
    throw new RangeError('attempts must be a non-negative integer')
  }
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
    throw new RangeError('maxAttempts must be a positive integer')
  }
  return disposition === 'retryable' && attempts < maxAttempts
}

/**
 * A lease is expired at the exact expiry boundary. Callers should use the
 * database clock for persisted leases; this helper is for deterministic logic
 * and tests, not for overriding server-side lease decisions.
 */
export function isRecoveryLeaseExpired(
  lockedAtMs: number,
  nowMs: number,
  leaseDurationMs: number,
): boolean {
  if (
    !Number.isFinite(lockedAtMs) ||
    !Number.isFinite(nowMs) ||
    !Number.isFinite(leaseDurationMs) ||
    leaseDurationMs < 0
  ) {
    throw new RangeError('lease timestamps and duration must be finite; duration cannot be negative')
  }
  return nowMs >= lockedAtMs + leaseDurationMs
}

/** Deterministic exponential backoff, capped at one hour by default. */
export function getRecoveryRetryDelayMs(
  attempt: number,
  baseDelayMs = INBOUND_RECOVERY_BASE_BACKOFF_MS,
  maxDelayMs = INBOUND_RECOVERY_MAX_BACKOFF_MS,
): number {
  if (!Number.isInteger(attempt) || attempt < 1) {
    throw new RangeError('attempt must be a positive integer')
  }
  if (
    !Number.isFinite(baseDelayMs) ||
    !Number.isFinite(maxDelayMs) ||
    baseDelayMs < 0 ||
    maxDelayMs < 0
  ) {
    throw new RangeError('backoff delays must be finite and non-negative')
  }
  if (baseDelayMs === 0 || maxDelayMs === 0) return 0

  const exponent = Math.min(attempt - 1, 52)
  return Math.min(baseDelayMs * 2 ** exponent, maxDelayMs)
}

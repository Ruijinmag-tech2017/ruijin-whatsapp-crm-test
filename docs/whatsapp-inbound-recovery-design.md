# WhatsApp inbound recovery: implementation design

Status: design baseline for the isolated `ruijin/phase1-cn-crm` test branch.
Scope: make inbound WhatsApp message handling recoverable without replaying
already-completed customer-facing side effects. This is an implementation
specification, not a claim that the guarantees below are already implemented.

## Product objective

A customer message must be accepted once, persisted once, and drive each
eligible CRM workflow independently. If one downstream action fails, retry
only that action. A retry must not duplicate a message, unread increment,
Flow transition, automation, AI reply, WhatsApp send, or public webhook
delivery.

The existing `whatsapp_webhook_events` queue remains the transport-level
inbox. It is not the unit of business idempotency: Meta may redeliver the same
message in a different webhook envelope, and one webhook envelope may contain
multiple messages or status updates.

## Current verified constraints

- `messages` are already deduplicated by Meta's message ID in the inbound
  route. Keep the duplicate-message early return until stage recovery replaces
  its responsibility.
- Flow execution already uses `meta_message_id` to prevent advancing the
  same run twice. Preserve that guard and add a durable dispatch work item
  around it; do not bypass it.
- Automation dispatch currently catches errors and records automation logs.
  A trigger needs its own durable identity before it can be retried safely.
- AI auto-reply claims a conversation reply slot before sending. A failed send
  after that claim must be resumable without consuming another slot or
  generating a second unrelated reply.
- Public webhook delivery is currently best-effort and uses a random delivery
  ID. Recovery must persist the exact payload and stable delivery ID per
  endpoint.
- Meta outbound HTTP timeouts can be ambiguous: Meta may have accepted a send
  even if the response was lost. Such sends must become `uncertain`, never
  automatically resend merely because a lease expired.

## Data model

### 1. Inbound processing ledger

Create `whatsapp_inbound_processing`, unique on
`(account_id, meta_message_id)`.

Required fields:

- `id`, `account_id`, `meta_message_id` (unique business key)
- `source_event_id` (nullable FK/reference to the transport queue event)
- `contact_id`, `conversation_id`, `message_id` (nullable until resolved)
- `status`: `pending | processing | completed | failed`
- `locked_at`, `lease_owner`, `attempts`, `available_at`
- `last_error`, `created_at`, `updated_at`, `completed_at`

The ledger is created/upserted before business processing. A database RPC
claims due rows using `FOR UPDATE SKIP LOCKED`; lease expiry reclaims only
database-safe work. Every claim/finish/retry RPC is service-role only and
validates state transitions.

### 2. Stage work items

Create `whatsapp_inbound_work_items`, unique on
`(account_id, meta_message_id, stage, target_key)`.

Required fields:

- parent inbound ledger ID and the same account/message business key
- `stage`: `persist_message | flow | automation | ai_reply | public_webhook`
- `target_key`: stable target identity (for example flow-run ID,
  automation ID + trigger type, conversation ID, or endpoint ID)
- `status`: `pending | processing | completed | skipped | failed | uncertain`
- immutable input `payload` snapshot sufficient to resume the stage
- `idempotency_key` unique across the account's side-effect namespace
- `locked_at`, `attempts`, `available_at`, `last_error`,
  `started_at`, `completed_at`

A completed target is never re-enqueued by a parent retry. A failed target can
be retried independently. `uncertain` is a terminal/manual-reconciliation
state for ambiguous external side effects, not a synonym for ordinary failure.

### 3. Outbound side-effect outbox

Create `whatsapp_outbound_outbox` for messages initiated by inbound
automation/Flow/AI work. Use a stable unique `idempotency_key` derived from
the parent message, stage target, and logical send operation (not a random
per-attempt UUID).

States:

- `pending`: ready to dispatch
- `sending`: request currently in flight under a lease
- `sent`: Meta returned a successful WAMID; persist it and link the local
  message row
- `failed`: Meta definitively rejected the request and retry policy says
  the same request is safe to retry or requires correction
- `uncertain`: timeout/connection loss after request may have reached Meta;
  do not auto-resend

Persist the exact normalized send payload before the network call. The send
worker must claim one row, write `sending`, call Meta, then persist the
result. A successful response stores Meta's WAMID before marking `sent`.
A timeout after request transmission moves to `uncertain`; reconciliation
uses message-status webhooks and operator review. Do not promise provider-side
exactly-once because the Meta send endpoint does not provide a general
idempotency-key contract for this application.

### 4. Public webhook delivery ledger

Create `public_webhook_deliveries`, unique on
`(account_id, inbound_work_item_id, endpoint_id)`.

Persist before attempting delivery:

- stable delivery UUID exposed as `payload.id`
- exact serialized payload bytes, event name, endpoint ID
- signature timestamp and enough metadata to reproduce/verify the signed
  delivery; never persist plaintext endpoint secrets
- `pending | sending | delivered | failed | uncertain`, attempts, response
  status, last error, timestamps and lease

Retries target only failed deliveries. A delivered endpoint is never sent a
new payload ID for the same logical event. A timeout after POST is uncertain
and follows the same reconciliation policy as outbound WhatsApp sends.

## Processing sequence

1. Verify Meta signature and persist the transport event as today.
2. Split the webhook envelope into individual business items. Status updates,
   template updates, and broadcast updates keep their existing dedicated
   handlers; inbound customer messages get one ledger row per Meta message ID.
3. Resolve/create the contact and conversation using existing tenancy rules.
4. Persist the inbound message and update conversation preview/unread state
   in one database transaction/RPC. The transaction returns the canonical
   message/conversation IDs. Duplicate key means reuse the existing result,
   not repeat the unread increment.
5. Materialize eligible stage work items with deterministic keys:
   - Flow: one item per matched flow run/dispatch target. Flow node-level
     sends additionally use a stable key containing flow run, transition
     sequence, node key, and send operation.
   - Automation: one item per automation ID and trigger identity. Each
     automation can finish/fail independently; a sibling failure cannot
     replay a completed automation.
   - AI reply: one item per conversation + inbound message. Persist the
     selected reply text and slot-claim outcome before dispatching the send.
   - Public webhook: one item per endpoint + logical event, then one durable
     delivery row per endpoint.
6. Workers claim individual items, record completion, and retry only safe
   stages. The inbound ledger completes when all required work items are in
   terminal accepted states; unresolved `uncertain` items remain visible for
   reconciliation and must not be silently treated as delivered.

## Implementation sequence (keep changes reviewable)

### Phase A — schema and pure queue primitives

- Add migration for inbound ledger, work items, outbox, delivery ledger,
  constraints, indexes, RLS, and service-role-only claim/transition RPCs.
- Extend schema verification to assert tables, unique indexes, required
  constraints, and RPC grants.
- Add pure helpers/tests for stable key generation, state transition rules,
  lease expiry, and retry classification.
- Do not change current dispatch behavior in this phase.

### Phase B — atomic inbound persistence

- Extract contact/conversation/message persistence behind a transaction-safe
  RPC or equivalent DB function.
- Make message insert + conversation preview + unread bump atomic.
- Return canonical IDs for duplicate deliveries without incrementing unread
  again.
- Add concurrent duplicate and failure-injection tests.

### Phase C — independent downstream work

- Materialize work items after persistence.
- Adapt Flow, Automation, AI, and public webhook dispatchers to accept stable
  work-item/idempotency context and persist outcomes.
- Keep existing local idempotency guards; do not replace them with the ledger.
- A dispatcher may report `completed`, `skipped`, `retryable_failure`, or
  `uncertain`; it must not swallow an outcome that the work-item worker needs.

### Phase D — outbound outbox

- Route automated Flow/Automation/AI sends through the outbox.
- Persist local message intent before calling Meta.
- Persist WAMID and final state after Meta response.
- Treat ambiguous network outcomes as `uncertain`; build status-webhook
  reconciliation and a visible operator recovery path before enabling
  automatic retries for these sends.

### Phase E — end-to-end verification

Failure-injection tests must cover at least:

1. Crash before and after inbound ledger creation.
2. Crash during contact/conversation resolution.
3. Crash after message insert but before unread update (must be impossible
   after Phase B).
4. Duplicate Meta delivery concurrently.
5. Crash after Flow transition and before node send.
6. One automation fails while another succeeds.
7. AI reply slot claimed but outbound send fails.
8. Meta accepts outbound send but the client times out.
9. Public endpoint accepts delivery but the client times out.
10. Worker lease expires while another worker is processing.

Acceptance criteria:

- One Meta message creates one customer message row and one unread bump.
- Every Flow/Automation/AI/public-webhook target is independently resumable.
- A completed stage is not executed again when a sibling stage fails.
- No automatic resend occurs for an `uncertain` external side effect.
- Repeated webhook envelopes do not create duplicate customer-visible sends.
- CI migration replay, schema verification, lint, typecheck, tests, and build all
  pass on the test branch.

## Rollout and safety

- Implement only on `ruijin/phase1-cn-crm`; do not merge or deploy production.
- Keep the current event queue and duplicate-message guard until the new
  pipeline is fully tested.
- Do not claim exactly-once external delivery. The honest guarantee is
  idempotent local acceptance plus durable per-stage recovery, with explicit
  manual reconciliation for ambiguous provider outcomes.
- No real Meta credentials or live customer messages are required for schema
  and unit-test phases. Request user action only when real-account integration
  becomes necessary.

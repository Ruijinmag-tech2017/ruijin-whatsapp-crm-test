# Durable WhatsApp webhook queue

Meta webhook POSTs are signature-verified and persisted in
`whatsapp_webhook_events` before the route returns HTTP 200. If the
database insert fails, the route returns HTTP 503 so Meta can retry.
The immediate Next.js `after()` callback processes the event as a fast
path; the database row is the durable source of truth.

## Retry worker

Set `WEBHOOK_QUEUE_SECRET` to a long random value on the server. Then
configure your deployment scheduler (or an external scheduler) to send
a POST request to:

```text
https://YOUR-CRM-HOST/api/whatsapp/webhook/worker
Authorization: Bearer YOUR_WEBHOOK_QUEUE_SECRET
```

Run it once per minute. The endpoint claims up to **5** ready events per
call. Database row locks prevent concurrent workers from claiming the
same event, and a two-minute lease allows another worker to recover an
event if the original invocation is interrupted.

Failed events are retried with exponential backoff, capped at one hour.
After 12 processing attempts they are marked `dead`; inspect
`last_error` and the event payload before manually re-queuing them.
Completed rows are retained for audit and duplicate-delivery
suppression; establish a retention policy before enabling large-scale
traffic.

## Delivery guarantees and current limitations

This queue makes **webhook event acceptance durable**: the route does not
acknowledge Meta until the event row has been persisted. It also retries
when `processWebhook` throws before the event is marked complete.

It does **not yet guarantee that every downstream action is resumed**.
Inbound message rows are deduplicated by the WhatsApp message ID. If a
processing attempt inserts the message and then is interrupted, a later
event retry can encounter that existing message and return early. That
prevents duplicate unread increments and duplicate fan-out, but it can
also leave later work incomplete. In addition, some Flow, automation,
AI-reply, and public-webhook dispatchers intentionally catch and log
their own errors; those failures do not necessarily reach the event
queue's retry handler.

Therefore, the current implementation is **not an exactly-once
processing system**, and a successful queue event does not prove that
every downstream side effect completed. Do not treat this queue alone
as production-grade recovery for customer-facing automation or outbound
messages.

Before production use at meaningful volume, add per-message/per-stage
processing checkpoints or a transactional inbox/outbox design. Each
stage must have a stable idempotency key and a persisted completion
state; outbound sends need a recoverable dispatch record so retries
cannot send the same customer-facing message twice. Add failure-injection
tests for interruption after message persistence and between each
downstream stage.

## Downstream failure audit (2026-12-11)

The current event queue is an **event-level retry mechanism**, not a
workflow recovery engine. A review of the inbound dispatch path found
these existing contracts:

- **Flows**: `dispatchInboundToFlows` catches dispatch exceptions and
  converts them into a result (`run_error` for an owned run, otherwise
  `no_match`). Several node handlers record an error and close the run
  as failed rather than throwing. The flow runner also deduplicates by
  `meta_message_id`. Replaying the whole webhook is therefore not a
  safe way to resume a partially advanced flow.
- **Automations**: `runAutomationsForTrigger` catches fetch and
  execution failures and returns normally. Individual step failures
  are written to `automation_logs`; the dispatcher continues to other
  automations. A queue retry would start another automation log/run
  unless the trigger itself gains a durable idempotency key.
- **AI auto-reply**: `dispatchInboundToAiReply` catches errors and
  returns normally by design. It claims a reply slot before sending,
  which avoids exceeding the reply cap but can consume a slot when a
  later send fails. Retrying the entire inbound event could also invoke
  the model again and generate a different reply.
- **Public webhooks**: `dispatchWebhookEvent` uses
  `Promise.allSettled`, records endpoint failure counts, and never
  throws. Each delivery currently has a single attempt and a fresh
  random delivery ID. It is intentionally best-effort and cannot be
  recovered by retrying the Meta event without risking duplicate
  deliveries to endpoints that already succeeded.

The inbound message insert is idempotent on the Meta message ID. The
current duplicate-message early return prevents duplicate unread bumps
and fan-out, but it also means an event retry cannot simply continue
from the point after the insert. This is the central gap between
durable event acceptance and durable downstream completion.

## Required recovery design before production

Do not change the above modules to throw indiscriminately and do not
remove the duplicate-message early return as a shortcut. Both changes
can cause repeated customer-facing sends or repeat non-idempotent
updates.

The next implementation should introduce a durable **inbound processing
ledger** keyed by the account and Meta message ID, with independently
claimable stages and persisted outcomes. At minimum, the design must
cover:

1. Message persistence and conversation/unread update as one atomic
   database operation, or a recoverable stage whose completion can be
   proven from persisted state.
2. Flow dispatch, each automation trigger, and AI auto-reply as
   separately keyed work items. A completed trigger must not run again
   when another trigger fails.
3. Outbound WhatsApp sends through an outbox with a stable idempotency
   key and explicit states for pending, sending, sent, and uncertain.
   A network timeout after Meta may have accepted a send must be treated
   as **uncertain**, not blindly resent.
4. Public webhook deliveries keyed by inbound event, event type, and
   endpoint. Persist the exact signed payload and delivery ID so retry
   targets only failed/uncertain endpoints and successful endpoints are
   not sent a new delivery.
5. Lease expiry and recovery rules that distinguish safe-to-retry DB
   work from external side effects whose outcome is uncertain.
6. Failure-injection tests at every boundary: after inbound insert,
   after unread bump, after Flow transition, between automation triggers,
   after AI reply-slot claim, after Meta accepts an outbound send, and
   after an external endpoint accepts a webhook.

Until these stages and outbox semantics exist, retain the current
conservative behavior and the explicit production warning above. The
queue can durably accept and retry webhook events, but downstream
exactly-once completion is not guaranteed.

## Operational notes

- Apply migration `062_whatsapp_webhook_event_queue.sql` before enabling
  the updated webhook route.
- The worker endpoint is protected by a bearer secret and must not be
  exposed without it. Keep the secret server-side; never put it in
  browser code or commit it to the repository.
- The worker endpoint is intentionally not tied to a vendor-specific
  cron implementation. Configure the scheduler supported by your
  deployment platform.
- Monitor the count of `pending` and `dead` rows, oldest pending age,
  and `attempts`. Alert if the queue age grows or dead events appear.

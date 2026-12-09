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

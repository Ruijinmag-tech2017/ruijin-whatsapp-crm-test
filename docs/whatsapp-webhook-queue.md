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

Run it once per minute. The endpoint claims up to 10 ready events per
call. Database row locks prevent concurrent workers from claiming the
same event, and a two-minute lease allows another worker to recover an
event if the original invocation is interrupted.

Failed events are retried with exponential backoff, capped at one hour.
After 12 processing attempts they are marked `dead`; inspect
`last_error` and the event payload before manually re-queuing them.
Completed rows are retained for audit and duplicate-delivery
suppression; establish a retention policy before enabling large-scale
traffic.

## Operational notes

- Apply migration `062_whatsapp_webhook_event_queue.sql` before enabling
  the updated webhook route.
- The queue worker is protected by a bearer secret and must not be
  exposed without it.
- The worker endpoint is intentionally not tied to a vendor-specific
  cron implementation. Configure the scheduler supported by your
  deployment platform.
- This queue makes event acceptance durable, but downstream handlers
  must still be idempotent. Inbound message inserts already use the
  WhatsApp message ID and conversation conflict key; review every new
  side effect before adding it to webhook processing.
- Monitor the count of `pending` and `dead` rows, oldest pending age,
  and `attempts`. Alert if the queue age grows or dead events appear.

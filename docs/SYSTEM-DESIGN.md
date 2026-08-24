# System design write-up

Covering double-booking prevention, doctor leave conflicts, the slot hold
mechanism, and notification failure handling. (~790 words.)

## Double-booking prevention

Checking availability and then inserting is a race with a window between the two
statements. Under any real concurrency — two patients on the same slot, or one
patient double-tapping — that window produces duplicate bookings.

So the guarantee lives in the storage engine, not in application code:

```sql
CREATE UNIQUE INDEX uniq_live_slot ON appointments(doctor_id, starts_at)
  WHERE status IN ('held','booked','completed','no_show');
```

A partial unique index. Cancelled and expired rows are excluded, so a slot
becomes reusable the moment it is released, while any second live row on the
same doctor and instant is rejected by the database. Every booking runs inside
`BEGIN IMMEDIATE`, which takes SQLite's write lock up front rather than
upgrading mid-transaction and failing with `SQLITE_BUSY_SNAPSHOT`. The insert is
wrapped: a constraint violation is translated into `409 Someone just took that
slot`, and the client refetches the grid. A second index on
`(patient_id, starts_at)` stops one patient holding two doctors for the same
minute.

Slots themselves are never materialised. Availability is derived on each request
from working hours, slot length, buffer, leave and live appointments. A stored
slot table would leave orphaned rows whenever a doctor's hours changed.

Above that, `Idempotency-Key` covers the client-side duplicate: a replayed POST
with the same key and body returns the stored original response, and the same
key with a different body is rejected outright.

## Slot hold mechanism

Booking is two-phase. `POST /api/holds` inserts the appointment with status
`held` and `hold_expires_at = now + 300s`; the patient then fills in the symptom
form; `POST /api/holds/:ref/confirm` flips it to `booked`. The alternative — one
form that reserves nothing until submit — means typing a symptom history for
ninety seconds and then being told the slot is gone. That is the single most
common complaint about clinic booking software, and it is a design choice, not a
technical constraint.

The hold is the same row as the eventual appointment, so it is protected by the
same unique index; there is no separate reservation table to reconcile.

Expiry is handled three ways, because relying on any one of them fails somewhere.
A reaper marks expired holds `expired` every 20 seconds. Availability
independently treats a hold whose clock has run out as free, so the UI never
shows a phantom lock in the gap between expiry and sweep. And confirm re-checks
expiry inside its transaction, so a request in flight when the timer runs out is
rejected rather than resurrecting a dead hold. The countdown is visible to the
patient throughout, and releasing early is one tap. Per-patient caps (three open
holds, eight upcoming appointments) stop hold-squatting.

Confirm also re-checks leave, because an admin can mark the doctor unavailable
during someone's five-minute window.

## Doctor leave conflict handling

Leave that silently deletes bookings is how patients end up at a closed clinic.
The flow is therefore two-step and deliberately obstructive.

`POST .../leave/preview` reports exactly which appointments fall inside the
proposed leave, with patient names and times, and computes the nearest
alternative slots — without mutating anything. `POST .../leave` refuses with
`409` if any booking is affected unless the caller passes
`confirmAffected: true`. The admin has to look at the damage before causing it.

Once confirmed, one transaction inserts the leave row, cancels each affected
appointment with the reason recorded, and enqueues per-patient notifications.
Alternatives are computed *after* the leave row exists, so the email never
suggests a slot on the day just closed. Pending reminders for those appointments
are withdrawn and calendar events queued for deletion. Half-day leave only
touches overlapping slots; leave cannot be recorded in the past; removing leave
does not resurrect cancellations, since those patients have already been told and
may have rebooked. Deactivating a doctor and changing their slot grid follow the
same acknowledge-first pattern.

## Notification failure handling

Email and calendar writes never happen inside a business transaction. Doing so
couples a booking's durability to a third party's uptime, and produces the worst
outcome: an email sent for a booking that then rolled back.

Instead, a transactional outbox. State changes and their notification jobs commit
together; a worker drains the queue every 10 seconds. Each job carries a unique
dedupe key, so a retry after a send that actually succeeded cannot double-send.
Failures back off exponentially with jitter — 20 s, 40 s, 80 s — for six attempts
before dead-lettering. Errors are classified: a Google `invalid_grant` is
permanent, marks the connection revoked and stops retrying; a 429 or 5xx is
transient. Google event ids are deterministic, so a create retried after a
timeout patches rather than duplicates.

Delivery is observable rather than assumed: `/api/admin/reliability` shows every
job, its attempts, its last error, and a retry button for anything dead-lettered.
Users without Google still get a working `.ics` file, so the calendar
requirement degrades rather than fails.

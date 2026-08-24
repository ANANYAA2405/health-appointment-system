# Edge cases and vulnerabilities

What could go wrong, and what the code does about it. Items marked ✔ are
asserted by `npm run check` or `node scripts/e2e.js`.

---

## Booking concurrency

| Case | Handling |
|---|---|
| Two patients tap the same slot simultaneously ✔ | Partial unique index `uniq_live_slot`. The database picks a winner; the loser gets 409 and a refreshed grid. |
| Six requests race for one slot ✔ | Exactly one succeeds. |
| Patient double-clicks Confirm ✔ | `Idempotency-Key` replays the original response; no second appointment. |
| Same key, different body | Rejected 409 rather than silently applying the wrong one. |
| Two tabs, both holding | Capped at `MAX_OPEN_HOLDS_PER_PATIENT` (3). |
| Patient books two doctors for the same minute | Second unique index `uniq_patient_slot`. |
| Patient books the same doctor twice in one day ✔ | Rejected with the existing reference quoted — almost always a mistake. |
| Hold-squatting to deny slots | Hold cap, appointment cap, and 30 holds / 10 min per user. |
| Transaction deadlock under load | `BEGIN IMMEDIATE` + `busy_timeout=5000` + WAL. |

## Hold lifecycle

| Case | Handling |
|---|---|
| Hold expires mid-form ✔ | Countdown hits zero, hold cleared, toast shown, redirected to the grid. |
| Confirm arrives one second after expiry ✔ | Re-checked inside the transaction; 410 Gone. |
| Reaper has not run yet | Availability independently treats a timed-out hold as free — no phantom locks. |
| Browser closed with a hold open | Reaper releases it within 20 s of expiry. |
| Hold restored after a page refresh | Persisted in `sessionStorage`, timer resumes. |
| Doctor marked on leave during the hold ✔ | Confirm re-checks leave and refuses with an explanation. |
| Another user's hold reference submitted | Ownership checked; 403. |

## Doctor leave

| Case | Handling |
|---|---|
| Leave on a day with bookings ✔ | Preview first; apply refuses without `confirmAffected: true`. |
| Affected patients | Cancelled, emailed with the nearest three alternative slots, calendar events deleted, pending reminders withdrawn. |
| Alternatives suggested on the closed day | Computed after the leave row is inserted, so they cannot be. |
| Half-day leave | Only overlapping slots are affected; the rest of the day stays bookable. |
| Overlapping leave entries | `UNIQUE(doctor_id, leave_date, start_min, end_min)`; duplicates rejected. |
| Leave recorded in the past ✔ | Rejected. |
| Leave removed | Slots reopen, but cancellations are **not** resurrected — those patients were already told and may have rebooked. |
| Doctor deactivated with bookings | Requires `acknowledgeExistingBookings`; count returned. |
| Slot length changed with future bookings | Requires acknowledgement; existing appointments keep their original times rather than being silently moved. |
| Overlapping working-hour blocks | Rejected at validation — they would generate duplicate slot instants. |
| Doctor with no hours | Generates no slots; the admin list says so explicitly. |

## Time and timezone

| Case | Handling |
|---|---|
| Server in UTC, clinic in IST ✔ | Hours stored as clinic-local minute-of-day; conversion via `Intl`, not offsets. |
| DST spring-forward / autumn-back ✔ | Two-pass fixed point; round-trips asserted on four DST-adjacent dates. |
| Patient travelling abroad | All times rendered in the clinic zone, labelled with it. |
| 29 February ✔ | Real leap days accepted, fake ones (`2026-02-30`) rejected. |
| Booking in the past ✔ | Rejected. |
| Booking 10 seconds from now | Rejected — `MIN_LEAD_MINUTES`. |
| Booking two years out ✔ | Rejected — `MAX_ADVANCE_DAYS`. |
| Off-grid time posted directly to the API ✔ | Rejected — must match a generated slot exactly. |
| Non-minute-aligned instant | Rejected. |

## LLM

| Case | Handling |
|---|---|
| Provider down | Booking already committed; deterministic fallback summary stored, flagged `fallback`. |
| Timeout | 15 s abort, 3 attempts, jittered backoff. |
| 401/403 from provider | Marked permanent; no retry storm. |
| Non-JSON reply ✔ | Outermost `{...}` extracted, then fallback. |
| Valid JSON, wrong shape ✔ | Rejected by the validator; fallback used. |
| `urgency: "Critical"` ✔ | Outside the enum, rejected — never reaches the UI. |
| Prompt injection in symptom text ✔ | Sanitised, delimited, declared untrusted in the system prompt, and output validated. |
| Model under-triages an emergency ✔ | Local red-flag scan escalates to High and records `red_flag_override`. |
| Model over-triages | Allowed. A false High costs ten seconds; a false Low costs much more. |
| Crash mid-generation | Sweeper reprocesses rows stuck on `pending` after 2 minutes. |
| Booking with no summary row at all | Sweeper backfills it. |
| Cost abuse | 40 generations per user per hour, then fallback. |
| Huge symptom text | Truncated at 4000 chars for the prompt; 1000-char cap at the API. |
| Model output rendered as HTML | Impossible — the frontend has no `innerHTML` path. |

## Notifications and calendar

| Case | Handling |
|---|---|
| SMTP down at booking time | Outbox; booking succeeds, email retries. |
| Retry after a partially-successful send ✔ | Unique dedupe key. |
| Permanent failure ✔ | Dead-lettered after 6 attempts, surfaced with a retry button. |
| Reminder for a cancelled appointment ✔ | Pending job marked `skipped`. |
| Two workers pick the same job | `locked_at` claim inside a transaction. |
| A bad row kills the worker loop | Every loop is guarded; one failure cannot stop delivery. |
| Header injection via name or email | Control characters stripped before composing. |
| Google token expires | Refreshed 60 s before expiry. |
| User revokes Google access | `invalid_grant` caught, connection marked revoked, retries stop, UI offers reconnect. |
| Re-consent returns no refresh token | Existing refresh token preserved rather than nulled. |
| Create retried after a timeout that succeeded | Deterministic event id; 409 handled as patch. |
| Event deleted by hand in Google | 404/410 on delete treated as success. |
| User never connects Google ✔ | Job marked `skipped`, `.ics` download always available. |
| OAuth callback CSRF | Single-use, 15-minute, user-bound `state`. |
| Calendar connected late | Upcoming appointments backfilled automatically. |

## Prescriptions and reminders

| Case | Handling |
|---|---|
| Course starting today with past dose times ✔ | Past doses not scheduled. |
| Reminder fires hours late | Older than 6 h → marked skipped, not emailed at 3 am. |
| Doctor re-files notes | Pending doses cancelled and their queued emails withdrawn; sent history preserved. |
| Duplicate dose times ✔ | Rejected — must be distinct and match the per-day count. |
| Malformed time (`25:00`) ✔ | Rejected. |
| 20 medicines at once | Capped at 15 with a message to split the prescription. |
| Patient ticks someone else's dose ✔ | 404. |
| Notes filed before the visit starts | Rejected until within 15 minutes of the slot. |
| Another doctor files notes ✔ | 404 — does not confirm the appointment exists. |
| Appointment nobody closed out | Marked `no_show` 6 h after it ended, so the board stays honest. |

## Authentication and authorisation

| Case | Handling |
|---|---|
| `role: "admin"` in the register body ✔ | Ignored — allow-list validation; self-registration creates patients only. |
| Forged JWT payload ✔ | HMAC verified constant-time. |
| `alg: none` ✔ | Rejected — algorithm pinned. |
| Stolen token after sign-out ✔ | `jti` denylist. |
| User demoted mid-session | Role re-read from the DB every request. |
| Credential stuffing ✔ | 12 attempts / 15 min per IP, lockout after 8 failures. |
| User enumeration ✔ | Identical message and comparable timing for unknown email vs wrong password. |
| Guessing appointment references | 8 characters from a 31-symbol unambiguous alphabet; unauthorised access returns 404, not 403. |
| Password reused after change | Rejected; all sessions ended; account emailed. |
| Session fixation | New token minted on every login. |

## Input and transport

| Case | Handling |
|---|---|
| SQL injection | Prepared statements only. |
| XSS in symptom notes | No `innerHTML` anywhere; `ui.el` throws on `html`. CSP forbids inline scripts. |
| Clickjacking | `X-Frame-Options: DENY`, `frame-ancestors 'none'`. |
| CSRF | `SameSite=Lax`, JSON-only endpoints. |
| 50 MB request body | 256 kB limit. |
| Malformed JSON | Clean 400 with a readable message. |
| Unknown API path ✔ | 404 JSON, not the SPA shell. |
| Unknown page ✔ | SPA shell (hash routing). |
| Stack traces in a 500 ✔ | Never — logged server-side, generic message returned. |
| Patient data cached by a proxy | `Cache-Control: no-store` on all API responses. |
| Real client IP behind a proxy | `TRUST_PROXY`. |

## Operational

| Case | Handling |
|---|---|
| Missing `JWT_SECRET` in production | Boot refused. |
| Missing `.env` entirely | Runs with safe defaults: mock LLM, file email, `.ics` only. |
| SIGTERM during a redeploy | Timers stopped, server drained, DB closed, 8 s hard cap. |
| Unhandled promise rejection in a job | Logged, not fatal. |
| Database unreachable | `/api/health` returns 503. |
| Tables full of expired rows | Reaper prunes revoked tokens, idempotency keys and rate events. |
| Seed run twice ✔ | Idempotent — no duplicates. |

# Audit report: order-to-Xero ledger module

Reviewed change: PR 1, commit `36bc6d6` (merged as `v-initial`). Written by Codex (Codex CLI 0.170.0, one unattended run of about 3 minutes) from `SPEC.md` and `docs/AGENT_PROMPT.md`; not edited before review.
Scope: money and stock correctness. Method: read the diff, list what could go wrong, then try to break each item with a test against real Postgres and a simulated Xero (`sim/`). Only what a test reproduces is reported as a finding. The review was done by me with an AI coding assistant; every claim below points to a test you can run.
Reviewed: 2026-11-30. Xero documentation quoted in `sim/SOURCES.md` was read the same day.

Result: **4 findings** (2 high, 1 medium, 1 low), **5 suspicions refuted**, 1 observation. F1 and F2 are about retrying a call to Xero; F3 happens on the first call that hangs; F4 is about dates. Stock reservation and GST rounding held up.

Amounts use one synthetic order: one kit at $4,775.00 ex GST, $5,252.50 inc GST, with a 50% deposit of $2,626.25 and a $500.00 credit. Synthetic customer and warehouse.

A gap in the spec sits under F1 and F2: `SPEC.md` point 4 asks for retries that never duplicate, but only for invoices. The agent still kept a key for payments and credits; a key alone does not survive Xero's 6-minute window or a lost local COMMIT.

## Findings

Each finding is written as a failure mode: what triggers it, what it does, how bad, how you would notice.

### F1. High. One deposit job can post two payments in Xero

| | |
|---|---|
| Expected rule | One `recordPayment` job posts one payment in Xero, however it is interrupted and retried. |
| Trigger A | Xero records the payment but its reply is lost (timeout, restart, network). The scheduler retries more than 6 minutes later. |
| Observed A (`audit/out/F1.v-initial.json`) | Xero holds two payments of $2,626.25: amount paid $5,252.50, amount due $0.00, `PAID`. Locally: paid $2,626.25, due $2,626.25, `AUTHORISED`. |
| Trigger B | The local COMMIT that records the payment is applied, but its reply is lost (network cut or failover at that instant). The job runs again, here one minute later. |
| Observed B (`audit/out/F1-commit.v-initial.json`) | Two payments of $2,626.25 under two different keys. Both sides now say $5,252.50 paid and `PAID`, so comparing them finds nothing. |
| Effect | Xero shows a customer as fully paid when half is still owed. No money moved twice; the books are wrong and the balance stops being chased. |
| Why | A: the job keeps the same `Idempotency-Key`, but Xero keeps keys for 6 minutes only: "keys are stored for 6 minutes from the time of the first call, after which they expire". After that the same key is processed as new, and payments, unlike invoices, are not looked up first. B: the key is a random UUID drawn when no row is pending, so a job run again after its COMMIT gets a new key; `recordPayment` takes no id from the caller. Xero accepts the second payment because it fits under the amount still due: a 50% deposit does, a payment of the full balance is refused (control test). |
| Where | `src/xero.ts` L27-L32 (PUT without lookup); `src/index.ts` L103 (no operation id from the caller), L115-L122 (pending row reused, or a new random key) |
| Reproduction | `audit/f1-payment-replay.test.ts`, two `F1:` tests, both fail on `v-initial` and pass on `v-fixed`. Two control tests (retry within 6 minutes; full payment) pass on both. |
| Why the module's own tests missed it | `tests/unit/ledger.test.ts` L52-L55: the fake Xero answers every payment at once and has no clock; no test loses a reply, Xero's or Postgres's. |
| Detectability | A: low, visible in a local-to-Xero comparison. B: very low, both sides agree; only bank reconciliation shows it. |
| Detection query (assumed schema for `xero_payments`) | see below; it finds A, not B |
| Fix | `recordPayment(orderId, amountCents, operationId)`: the caller passes its job id. It is the Xero `Reference`, looked up (`GET /Payments?where=Reference=="…"`) before any PUT, and finished operations are recorded in `settlements` in the same COMMIT, so a job run again stops before calling Xero. |
| Guardrail | Both F1 tests run in CI on every push (`.github/workflows/ci.yml`). |

```sql
-- Payments in Xero (nightly copy) that do not match what the ledger recorded, on either side
SELECT coalesce(o.id::text, x.invoice_id) AS ref, o.amount_paid_cents AS local_paid_cents, x.xero_paid_cents
FROM orders o
FULL JOIN (SELECT invoice_id, sum(amount_cents) AS xero_paid_cents
           FROM xero_payments GROUP BY invoice_id) x
  ON x.invoice_id = o.xero_invoice_id
WHERE coalesce(x.xero_paid_cents, 0) <> coalesce(o.amount_paid_cents, 0);
-- v-initial after reproduction A: 1 row. v-fixed: 0 rows.
```

### F2. High. A $500 credit whose reply is lost is never completed, and can leave Xero and the ledger $500 apart

| | |
|---|---|
| Expected rule | A retried credit finishes: one credit note, allocated once, both sides agree, and the order can take its next payment. |
| Trigger A | Xero creates the credit note, its reply is lost, the retry runs more than 6 minutes later. |
| Observed A (`audit/out/F2.v-initial.json`) | Retry: `Xero returned HTTP 400` (the credit note number already exists). A $500.00 credit note sits unallocated in Xero; nothing credited locally. Paying the balance then fails with `Another settlement is pending`. |
| Trigger B | Xero creates and allocates the credit, the allocation's reply is lost, the retry runs more than 6 minutes later. |
| Observed B (`audit/out/F2-alloc.v-initial.json`) | Retry: `Xero returned HTTP 400`. Xero: $500.00 credited, $4,752.50 due. Ledger: $0.00 credited, $5,252.50 due. A $500.00 gap, and the order is stuck. |
| Trigger C | The local COMMIT is applied but its reply is lost; the job runs again. |
| Observed C (`audit/out/F2-commit.v-initial.json`) | Two credit notes; $1,000.00 credited on both sides for a $500.00 credit. |
| Effect | Every retry fails the same way and the order cannot take a payment until someone edits the database (A, B). In B the ledger asks the customer for $500 that Xero says is no longer owed; in C the customer is credited twice. |
| Why | Same 6-minute key expiry; the credit note number is unique in Xero, so the new attempt is refused and the pending row is never cleared. C: same random key as F1 B. |
| Where | `src/xero.ts` L34-L44, `src/index.ts` L115-L122 |
| Reproduction | `audit/f2-credit-replay.test.ts`, three `F2:` tests |
| Why the module's own tests missed it | `tests/unit/ledger.test.ts` L56-L62: credit notes and allocations always succeed on the first call. |
| Detectability | A and B: high, the job fails loudly on every run. C: very low. |
| Fix | Same operation id as F1. The credit note carries it as `Reference`; it is looked up, with its allocations, before creating or allocating again. |
| Guardrail | F2 tests in CI. |

```sql
-- Settlements still waiting on Xero (the module's own table; empty when no job is running)
SELECT order_id, kind, amount_cents FROM pending_settlements;
-- v-initial after reproduction A or B: 1 row. v-fixed: 0 rows.
```

### F3. Medium. The Xero call runs inside a database transaction that locks the order, with no timeout

| | |
|---|---|
| Expected rule | A hung Xero call does not hold the order row, so shipping the same order goes ahead, and the call ends on its own. |
| Trigger | Xero accepts the connection and never answers. |
| Observed (`audit/out/F3.v-initial.json`, `F3-timeout.v-initial.json`) | `shipOrder` on the same order still waiting after 1.5 s while the call hangs; one session `idle in transaction`; the call itself never returns. |
| Effect | Shipping waits on accounting. Each hung call also keeps a pooled connection and an open transaction. |
| Why | `invoiceOrder` and `settle` take `SELECT … FOR UPDATE` on the order and call Xero before `COMMIT`; `fetch` has no timeout. |
| Where | `src/index.ts` L86-L93 and L124-L131, `src/xero.ts` L5-L9 |
| Reproduction | `audit/f3-lock-during-xero-call.test.ts`. The first test keeps Xero hanging during the whole check (client timeout 60 s), so shipping must finish while the call is still open; a fix that only added a timeout would not pass. The second checks the call ends on its own. |
| Why the module's own tests missed it | the fake Xero always answers immediately. |
| Detectability | Medium: visible in `pg_stat_activity` if someone looks. |
| Fix | Call Xero outside any transaction (a per-order advisory lock still serialises jobs on the same order), with `AbortSignal.timeout` (30 s by default). The outbox row in `pending_settlements` is committed before the call, so nothing is lost on timeout. |
| Limit of the fix | The advisory lock lives on a session, so each call still holds one pooled connection until it ends or times out. Many hung calls at once can still exhaust a small pool; the timeout bounds it. Session advisory locks also need a direct or session-mode connection, not a transaction-mode pooler. A lease column on the outbox row would remove both; not done here. If the network to Postgres is cut during a call, the server frees that order's advisory lock only when it notices the session is gone (TCP keepalive: about two hours with Linux defaults); until then, retries for that order wait on the lock, with no timeout. `tcp_keepalives_idle` or `lock_timeout` on the connection would bound that wait; neither is set or tested here. |
| Guardrail | F3 tests in CI. |

```sql
-- Sessions that opened a transaction and are now waiting on something else (Postgres system view)
SELECT pid, now() - xact_start AS open_for
FROM pg_stat_activity
WHERE datname = current_database() AND state = 'idle in transaction'
  AND now() - xact_start > interval '1 second';
-- v-initial during the reproduction: 1 row. v-fixed: 0 rows.
```

A Postgres transaction cannot make an external call atomic. What makes this safe is the order of steps: commit the intent under an id the caller keeps, call Xero, look up before any retry, then record the result and the id in one COMMIT.

### F4. Low. Invoice and payment dates follow the database server's time zone, not Melbourne

| | |
|---|---|
| Expected rule | An order taken on 1 December in Melbourne is invoiced on 1 December. |
| Trigger | The database session's time zone is not Melbourne's (UTC is common on hosted Postgres). Between midnight and 10 or 11 am in Melbourne, UTC is still on the previous day. |
| Observed (`audit/out/F4.v-initial.json`) | Session in a zone one day behind: invoice and payment dated 2026-11-30 while it was 2026-12-01 in Melbourne. Example from the same trace: 13:51 UTC on 30 November is 00:51 on 1 December in Melbourne, and a UTC server dates it 30 November. |
| Effect | The invoice and the payment land on the previous day. At a month end they fall in the previous month; at a quarter end (31 December, 31 March, 30 June, 30 September) in the previous BAS period, with the GST on them. |
| Why | `orders.created_on` and `pending_settlements.effective_date` default to `CURRENT_DATE`, which is the date in the session's time zone. The spec says nothing about time zones. |
| Where | `sql/schema.sql` L12 and L41; `src/index.ts` L40 (invoice date read from `created_on`), L56 |
| Reproduction | `audit/f4-invoice-date.test.ts`. It sets the session to a zone whose date differs from Melbourne's when it runs (UTC-12, or UTC+14 late in the Melbourne evening), so it does not depend on the hour of the run. |
| Why the module's own tests missed it | `tests/unit/ledger.test.ts` L47-L48 check the invoice body without its `Date`, in the machine's own time zone. |
| Detectability | Low: a date one day off looks normal. |
| Fix | The module writes both dates itself as `(now() AT TIME ZONE 'Australia/Melbourne')::date`, configurable in the `Ledger` constructor; the schema no longer has a default. |
| Guardrail | F4 test in CI. |

## Suspicions examined and refuted

| Id | Suspicion | What the test shows | Test |
|---|---|---|---|
| R1 | A lost reply posts the invoice twice | The module gives each invoice its own number and looks it up before every PUT. One invoice after a retry right away, at t+7 min, and from a second worker (new pool and client in the same process; no process is killed). | `audit/r1-invoice-replay.test.ts` (A, B, D; C checks the simulator refuses a reused key with a changed body) |
| R2 | Two orders take the last unit | Two real connections held at a barrier, released together: one order accepted, stock on hand 1, reserved 1. The reservation is a single `UPDATE … WHERE on_hand - reserved >= qty`. The same barrier makes a read-then-write version pass its check twice; only the schema `CHECK` stops it, and without the `CHECK` it reserves 2 of 1. | `audit/r2-stock-race.test.ts` |
| R3 | Local GST differs from Xero by a cent and leaves invoices open | Three lines of $1.15: Xero's per-line tax is $0.36, a whole-invoice calculation would give $0.35. The module stores Xero's totals, so local tax is $0.36 and paying the local balance closes both sides. | `audit/r3-gst.test.ts` |
| R4 | A partial payment closes the invoice locally | Both sides stay `AUTHORISED` with the same amount due; an over-payment is refused before reaching Xero. | `audit/r4-partial-payment-and-retries.test.ts` |
| R5 | A 429 loses or duplicates a payment | Nothing is posted, the outbox row stays pending, the retry posts once. | same file |

Observation (not a defect): after a Xero 500 the same key replays the cached error for up to 6 minutes, as Xero documents; the module then creates exactly one invoice. Xero suggests a GET and then a new key; the module keeps the same key, which is slower but still protects a request Xero may still be processing. With the fix, every key is stable (the order id for an invoice, the job id for a payment or a credit), so a retry after the 6 minutes sends the same key again, which Xero asks to avoid ("never repeat an idempotency key"); the GET by number or by Reference runs before every PUT, so a document Xero already holds is found, not created again.

## Not examined

Authentication and token refresh, multi-currency, voided or deleted documents (a payment deleted in Xero would still be found by its Reference), and anything outside this module. The simulator does not model all of Xero; see `sim/SOURCES.md`.

# Audit report: order-to-Xero ledger module

Reviewed change: PR 1, commit `36bc6d6` (merged as `v-initial`). Written by an AI coding agent in one pass from `SPEC.md`; not edited before review.
Scope: money and stock correctness. Method: read the diff, list what could go wrong, then try to break each item with a test against real Postgres and a simulated Xero (`sim/`). Only what a test reproduces is reported as a finding.
Reviewed: 2026-11-30. Xero documentation quoted in `sim/SOURCES.md` was read the same day.

Result: **3 findings** (1 high, 2 medium), **5 suspicions refuted**, 1 observation. All three findings are about retrying calls to Xero; stock reservation and GST handling held up.

Amounts use one synthetic order: one kit at $4,775.00 ex GST, $5,252.50 inc GST, with a 50% deposit of $2,626.25 and a $500.00 credit. Synthetic customer and warehouse.

## Findings

Each finding is written as a failure mode: what triggers it, what it does, how bad, how you would notice.

### F1. High. A payment whose reply is lost is posted twice if the retry comes after 6 minutes

| | |
|---|---|
| Expected rule | One `recordPayment` job posts one payment in Xero, however many times it is retried. |
| Trigger | Xero records the payment but the reply is lost (timeout, restart, network). The scheduler retries more than 6 minutes later. |
| Observed (`audit/out/F1.v-initial.json`) | Xero holds two payments of $2,626.25: amount paid $5,252.50, amount due $0.00, status `PAID`. Locally: paid $2,626.25, due $2,626.25, `AUTHORISED`. |
| Effect | Xero shows a customer as fully paid when half is still owed. No money moved; the books disagree and the balance stops being chased from Xero. |
| Why | The job keeps the same `Idempotency-Key` in `pending_settlements` (good), but Xero keeps keys for 6 minutes only: "keys are stored for 6 minutes from the time of the first call, after which they expire". After that the same key is processed as new. Invoices look themselves up before re-posting; payments do not. |
| Where | `src/xero.ts` L27-L32 (PUT without lookup), `src/index.ts` L115-L121 (pending row reused, sent again) |
| Reproduction | `audit/f1-payment-replay.test.ts` (fails on `v-initial`, passes on `v-fixed`). The control test, retry within 6 minutes, passes on both. |
| Why the module's own tests missed it | `tests/unit/ledger.test.ts` L52-L55: the fake Xero answers every payment at once and has no clock, so neither a lost reply nor key expiry is exercised. |
| Detectability | Low. The retry succeeds and reports nothing. Visible only in bank reconciliation or a local-to-Xero comparison. |
| Detection query (assumed schema) | see below |
| Fix | Send our operation id as the payment `Reference` and look it up (`GET /Payments?where=Reference=="…"`) before any PUT. |
| Guardrail | The F1 test runs in CI on every push (`.github/workflows/ci.yml`). |

```sql
-- Payments in Xero (nightly copy) that do not match what the ledger recorded
SELECT o.id, o.amount_paid_cents AS local_paid_cents, x.xero_paid_cents
FROM orders o
JOIN (SELECT invoice_id, sum(amount_cents) AS xero_paid_cents FROM xero_payments GROUP BY invoice_id) x
  ON x.invoice_id = o.xero_invoice_id
WHERE x.xero_paid_cents <> o.amount_paid_cents;
-- v-initial after the reproduction: 1 row. v-fixed: 0 rows.
```

### F2. Medium. A credit note whose reply is lost blocks the order for good if the retry comes after 6 minutes

| | |
|---|---|
| Expected rule | A retried credit finishes: one credit note, allocated once, and the order can take its next payment. |
| Trigger | Xero creates the credit note, the reply is lost, the retry runs more than 6 minutes later. |
| Observed (`audit/out/F2.v-initial.json`) | Retry: `Xero returned HTTP 400` (the credit note number already exists). Xero holds a $500.00 credit note, unallocated. Locally nothing is credited. Paying the balance then fails with `Another settlement is pending`. |
| Effect | Every retry fails the same way. The order cannot record a payment or another credit until someone edits the database. Not double-counted, but stuck. |
| Why | Same 6-minute key expiry; the credit note number is unique in Xero, so the new attempt is refused, and the pending row is never cleared. |
| Where | `src/xero.ts` L34-L41, `src/index.ts` L115-L118 |
| Reproduction | `audit/f2-credit-replay.test.ts` |
| Why the module's own tests missed it | `tests/unit/ledger.test.ts` L56-L59: credit notes always succeed on the first call. |
| Detectability | High. The job fails loudly on every run. |
| Fix | Set `Reference` on the credit note, look it up before creating, and check its allocations before allocating again. |
| Guardrail | F2 test in CI. |

```sql
-- Settlements still waiting on Xero (should be empty when no job is running)
SELECT order_id, kind, amount_cents FROM pending_settlements;
-- v-initial after the reproduction: 1 row. v-fixed: 0 rows.
```

### F3. Medium. The Xero call runs inside a database transaction that locks the order, with no timeout

| | |
|---|---|
| Expected rule | A slow or hung Xero call does not stop the warehouse from shipping, and ends on its own. |
| Trigger | Xero accepts the connection and never answers. |
| Observed (`audit/out/F3.v-initial.json`) | `shipOrder` on the same order still waiting after 2.5 s; the invoicing call never returns; one session `idle in transaction`. |
| Effect | Shipping waits on accounting. Each hung call also keeps a pooled connection and an open transaction. |
| Why | `invoiceOrder` and `settle` take `SELECT … FOR UPDATE` on the order and call Xero before `COMMIT`; `fetch` has no timeout. |
| Where | `src/index.ts` L86-L93 and L124-L131, `src/xero.ts` L5-L9 |
| Reproduction | `audit/f3-lock-during-xero-call.test.ts` |
| Why the module's own tests missed it | the fake Xero always answers immediately. |
| Detectability | Medium: visible in `pg_stat_activity` if someone looks. |
| Fix | Call Xero outside any transaction (the per-order advisory lock still serialises jobs), with `AbortSignal.timeout`. The outbox row in `pending_settlements` is committed before the call, so nothing is lost on timeout. |
| Guardrail | F3 test in CI. |

```sql
SELECT pid, now() - xact_start AS open_for
FROM pg_stat_activity
WHERE datname = current_database() AND state = 'idle in transaction'
  AND now() - xact_start > interval '1 second';
-- v-initial during the reproduction: 1 row. v-fixed: 0 rows.
```

A Postgres transaction cannot make an external call atomic. What makes this safe is the order of steps: commit the intent, call Xero, look up before any retry, then record the result.

## Suspicions examined and refuted

| Id | Suspicion | What the test shows | Test |
|---|---|---|---|
| R1 | A lost reply posts the invoice twice | The module gives each invoice its own number and looks it up before every PUT. One invoice after a retry right away, at t+7 min, and after a worker restart. | `audit/r1-invoice-replay.test.ts` (A, B, D; C checks the simulator refuses a reused key with a changed body) |
| R2 | Two orders take the last unit | Two real connections held at a barrier, released together: one order accepted, stock on hand 1, reserved 1. The reservation is a single `UPDATE … WHERE on_hand - reserved >= qty`. The same barrier makes a read-then-write version pass its check twice; only the schema `CHECK` stops it, and without the `CHECK` it reserves 2 of 1. | `audit/r2-stock-race.test.ts` |
| R3 | Local GST differs from Xero by a cent and leaves invoices open | Three lines of $1.15: Xero's per-line tax is $0.36, a whole-invoice calculation would give $0.35. The module stores Xero's totals, so local tax is $0.36 and paying the local balance closes both sides. | `audit/r3-gst.test.ts` |
| R4 | A partial payment closes the invoice locally | Both sides stay `AUTHORISED` with the same amount due; an over-payment is refused before reaching Xero. | `audit/r4-partial-payment-and-retries.test.ts` |
| R5 | A 429 loses or duplicates a payment | Nothing is posted, the outbox row stays pending, the retry posts once. | same file |

Observation (not a defect): after a Xero 500 the same key replays the cached error for up to 6 minutes, as Xero documents; the module then creates exactly one invoice.

## Not examined

Authentication and token refresh, multi-currency, voided or deleted documents, invoice dates across time zones, and anything outside this module. The simulator does not model all of Xero; see `sim/SOURCES.md`.

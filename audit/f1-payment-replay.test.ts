// F1. One deposit job must give one payment in Xero, however it is interrupted and retried.
// Two ways to break it on v-initial: the reply from Xero is lost and the retry comes after Xero's 6-minute
// key window, or the reply to the local COMMIT is lost and the job runs again.
// Each job carries a stable id (the scheduler's job id); the tests pass one. v-initial ignores it.
import { afterEach, expect, it } from 'vitest';
import { MIN, cents, fresh, loseCommitReply, trace } from './harness.js';

let env: Awaited<ReturnType<typeof fresh>>;
afterEach(async () => env?.done());

const DEPOSIT = 262625; // synthetic 50% deposit on a $5,252.50 invoice
const JOB = 'job-deposit-0001';

it('control: retry within 6 minutes reuses the key, one payment in Xero', async () => {
  env = await fresh();
  const id = await env.order();
  await env.ledger.invoiceOrder(id);
  env.sim.inject({ kind: 'lose-response', method: 'PUT', path: /\/Payments$/ });
  await expect(env.ledger.recordPayment(id, DEPOSIT, JOB)).rejects.toThrow();
  env.sim.advance(2 * MIN);
  await env.ledger.recordPayment(id, DEPOSIT, JOB);
  expect(env.sim.payments).toHaveLength(1);
});

it('control: a full payment whose reply is lost, retried at t+7 min, cannot be posted twice (Xero caps a payment at the amount due)', async () => {
  env = await fresh();
  const id = await env.order();
  await env.ledger.invoiceOrder(id);
  env.sim.inject({ kind: 'lose-response', method: 'PUT', path: /\/Payments$/ });
  await expect(env.ledger.recordPayment(id, 525250, JOB)).rejects.toThrow();
  env.sim.advance(7 * MIN);
  await env.ledger.recordPayment(id, 525250, JOB).catch(() => {});
  expect(env.sim.payments).toHaveLength(1);
});

it('F1: retry 7 minutes after a lost reply posts one payment, not two', async () => {
  env = await fresh();
  const id = await env.order();
  await env.ledger.invoiceOrder(id);
  env.sim.inject({ kind: 'lose-response', method: 'PUT', path: /\/Payments$/ });
  await expect(env.ledger.recordPayment(id, DEPOSIT, JOB)).rejects.toThrow();
  env.sim.advance(7 * MIN); // scheduler picks the job up again after the key has expired
  await env.ledger.recordPayment(id, DEPOSIT, JOB).catch(() => {});

  const inv = env.sim.invoices[0]!;
  const local = await env.local(id);
  // Day-one detection query (assumed schema): Xero payments loaded nightly into xero_payments.
  await env.pool.query('CREATE TABLE xero_payments (invoice_id text, amount_cents bigint)');
  for (const p of env.sim.payments) await env.pool.query('INSERT INTO xero_payments VALUES ($1, $2)', [p.Invoice.InvoiceID, cents(p.Amount)]);
  const detect = await env.pool.query(`
    SELECT coalesce(o.id::text, x.invoice_id) AS ref, o.amount_paid_cents AS local_paid_cents, x.xero_paid_cents
    FROM orders o
    FULL JOIN (SELECT invoice_id, sum(amount_cents) AS xero_paid_cents FROM xero_payments GROUP BY invoice_id) x
      ON x.invoice_id = o.xero_invoice_id
    WHERE coalesce(x.xero_paid_cents, 0) <> coalesce(o.amount_paid_cents, 0)`);
  await trace('F1', {
    invoiceTotal: inv.Total,
    deposit: DEPOSIT / 100,
    xero: { payments: env.sim.payments.map((p) => p.Amount), amountPaid: inv.AmountPaid, amountDue: inv.AmountDue, status: inv.Status },
    local: { amountPaid: Number(local.amount_paid_cents) / 100, amountDue: Number(local.amount_due_cents) / 100, status: local.status },
    requests: env.sim.log.filter((l) => l.path.endsWith('/Payments')),
    detectionRows: detect.rowCount,
  });

  expect(env.sim.payments).toHaveLength(1);
  expect(inv.AmountPaid).toBe(Number(local.amount_paid_cents) / 100);
  expect(detect.rowCount).toBe(0);
});

it('F1: the local COMMIT is applied but its reply is lost; the same job, run again, posts one payment', async () => {
  env = await fresh();
  const id = await env.order();
  await env.ledger.invoiceOrder(id);
  loseCommitReply(env.pool, /DELETE FROM pending_settlements/);
  const first = await env.ledger.recordPayment(id, DEPOSIT, JOB).then(() => 'ok', (e: Error) => e.message);
  env.sim.advance(1 * MIN); // well inside Xero's key window: this is not about the 6 minutes
  const retry = await env.ledger.recordPayment(id, DEPOSIT, JOB).then(() => 'ok', (e: Error) => e.message);

  const inv = env.sim.invoices[0]!;
  const local = await env.local(id);
  await trace('F1-commit', {
    first,
    retry,
    xero: { payments: env.sim.payments.map((p) => p.Amount), amountPaid: inv.AmountPaid, amountDue: inv.AmountDue, status: inv.Status },
    local: { amountPaid: Number(local.amount_paid_cents) / 100, amountDue: Number(local.amount_due_cents) / 100, status: local.status },
    keys: env.sim.log.filter((l) => l.method === 'PUT' && l.path.endsWith('/Payments')).map((l) => l.key),
  });

  expect(env.sim.payments).toHaveLength(1);
  expect(Number(local.amount_paid_cents)).toBe(DEPOSIT);
  expect(inv.AmountPaid).toBe(DEPOSIT / 100);
});

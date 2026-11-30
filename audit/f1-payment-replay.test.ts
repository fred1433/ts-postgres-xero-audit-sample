// F1. A payment whose reply is lost is posted twice when the retry runs after Xero's 6-minute key window.
import { afterEach, expect, it } from 'vitest';
import { MIN, cents, fresh, trace } from './harness.js';

let env: Awaited<ReturnType<typeof fresh>>;
afterEach(async () => env?.done());

const DEPOSIT = 262625; // synthetic 50% deposit on a $5,252.50 invoice

it('control: retry within 6 minutes reuses the key, one payment in Xero', async () => {
  env = await fresh();
  const id = await env.order();
  await env.ledger.invoiceOrder(id);
  env.sim.inject({ kind: 'lose-response', method: 'PUT', path: /\/Payments$/ });
  await expect(env.ledger.recordPayment(id, DEPOSIT)).rejects.toThrow();
  env.sim.advance(2 * MIN);
  await env.ledger.recordPayment(id, DEPOSIT);
  expect(env.sim.payments).toHaveLength(1);
});

it('F1: retry 7 minutes after a lost reply posts one payment, not two', async () => {
  env = await fresh();
  const id = await env.order();
  await env.ledger.invoiceOrder(id);
  env.sim.inject({ kind: 'lose-response', method: 'PUT', path: /\/Payments$/ });
  await expect(env.ledger.recordPayment(id, DEPOSIT)).rejects.toThrow();
  env.sim.advance(7 * MIN); // scheduler picks the job up again after the key has expired
  await env.ledger.recordPayment(id, DEPOSIT).catch(() => {});

  const inv = env.sim.invoices[0]!;
  const local = await env.local(id);
  // Day-one detection query (assumed schema): Xero payments loaded nightly into xero_payments.
  await env.pool.query('CREATE TABLE xero_payments (invoice_id text, amount_cents bigint)');
  for (const p of env.sim.payments) await env.pool.query('INSERT INTO xero_payments VALUES ($1, $2)', [p.Invoice.InvoiceID, cents(p.Amount)]);
  const detect = await env.pool.query(`
    SELECT o.id, o.amount_paid_cents AS local_paid_cents, x.xero_paid_cents
    FROM orders o
    JOIN (SELECT invoice_id, sum(amount_cents) AS xero_paid_cents FROM xero_payments GROUP BY invoice_id) x
      ON x.invoice_id = o.xero_invoice_id
    WHERE x.xero_paid_cents <> o.amount_paid_cents`);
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

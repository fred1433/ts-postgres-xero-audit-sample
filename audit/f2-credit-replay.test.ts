// F2. A credit note whose reply is lost cannot be retried after 6 minutes: the order is stuck.
import { afterEach, expect, it } from 'vitest';
import { MIN, fresh, trace } from './harness.js';

let env: Awaited<ReturnType<typeof fresh>>;
afterEach(async () => env?.done());

const CREDIT = 50000; // synthetic $500.00 goodwill credit

it('control: retry within 6 minutes, one credit note, allocated once', async () => {
  env = await fresh();
  const id = await env.order();
  await env.ledger.invoiceOrder(id);
  env.sim.inject({ kind: 'lose-response', method: 'PUT', path: /\/CreditNotes$/ });
  await expect(env.ledger.applyCreditNote(id, CREDIT)).rejects.toThrow();
  env.sim.advance(2 * MIN);
  await env.ledger.applyCreditNote(id, CREDIT);
  expect(env.sim.creditNotes).toHaveLength(1);
  expect(env.sim.invoices[0]!.AmountCredited).toBe(500);
});

it('F2: retry 7 minutes after a lost credit-note reply completes the credit and frees the order', async () => {
  env = await fresh();
  const id = await env.order();
  await env.ledger.invoiceOrder(id);
  env.sim.inject({ kind: 'lose-response', method: 'PUT', path: /\/CreditNotes$/ });
  await expect(env.ledger.applyCreditNote(id, CREDIT)).rejects.toThrow();
  env.sim.advance(7 * MIN);
  const retry = await env.ledger.applyCreditNote(id, CREDIT).then(() => 'ok', (e: Error) => e.message);
  const balance = Math.round(env.sim.invoices[0]!.AmountDue * 100);
  const pay = await env.ledger.recordPayment(id, balance).then(() => 'ok', (e: Error) => e.message);

  const pending = await env.pool.query('SELECT order_id, kind, amount_cents FROM pending_settlements');
  const inv = env.sim.invoices[0]!;
  const local = await env.local(id);
  await trace('F2', {
    retry,
    paymentOfBalance: pay,
    xero: {
      creditNotes: env.sim.creditNotes.map((c) => ({ total: c.Total, remaining: c.RemainingCredit, allocations: c.Allocations.length })),
      amountCredited: inv.AmountCredited, amountDue: inv.AmountDue, status: inv.Status,
    },
    local: { credited: Number(local.credited_cents) / 100, amountDue: Number(local.amount_due_cents) / 100, status: local.status },
    detectionRows: pending.rowCount,
  });

  expect(retry).toBe('ok');
  expect(pay).toBe('ok');
  expect(env.sim.creditNotes).toHaveLength(1);
  expect(pending.rowCount).toBe(0);
});

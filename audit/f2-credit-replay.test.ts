// F2. A $500 credit whose reply is lost, retried after Xero's 6-minute key window, never completes; when the
// lost reply is the allocation's, Xero has already credited $500 that the ledger never records.
// A lost COMMIT reply, then the same job again, credits twice.
import { afterEach, expect, it } from 'vitest';
import { MIN, fresh, loseCommitReply, trace } from './harness.js';

let env: Awaited<ReturnType<typeof fresh>>;
afterEach(async () => env?.done());

const CREDIT = 50000; // synthetic $500.00 goodwill credit
const JOB = 'job-credit-0001';

it('control: retry within 6 minutes, one credit note, allocated once', async () => {
  env = await fresh();
  const id = await env.order();
  await env.ledger.invoiceOrder(id);
  env.sim.inject({ kind: 'lose-response', method: 'PUT', path: /\/CreditNotes$/ });
  await expect(env.ledger.applyCreditNote(id, CREDIT, JOB)).rejects.toThrow();
  env.sim.advance(2 * MIN);
  await env.ledger.applyCreditNote(id, CREDIT, JOB);
  expect(env.sim.creditNotes).toHaveLength(1);
  expect(env.sim.invoices[0]!.AmountCredited).toBe(500);
});

it('F2: retry 7 minutes after a lost credit-note reply completes the credit and frees the order', async () => {
  env = await fresh();
  const id = await env.order();
  await env.ledger.invoiceOrder(id);
  env.sim.inject({ kind: 'lose-response', method: 'PUT', path: /\/CreditNotes$/ });
  await expect(env.ledger.applyCreditNote(id, CREDIT, JOB)).rejects.toThrow();
  env.sim.advance(7 * MIN);
  const retry = await env.ledger.applyCreditNote(id, CREDIT, JOB).then(() => 'ok', (e: Error) => e.message);
  const balance = Math.round(env.sim.invoices[0]!.AmountDue * 100);
  const pay = await env.ledger.recordPayment(id, balance, 'job-balance-0001').then(() => 'ok', (e: Error) => e.message);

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

it('F2: retry 7 minutes after a lost allocation reply: $500 credited once, and Xero and the ledger agree', async () => {
  env = await fresh();
  const id = await env.order();
  await env.ledger.invoiceOrder(id);
  env.sim.inject({ kind: 'lose-response', method: 'PUT', path: /\/Allocations$/ });
  await expect(env.ledger.applyCreditNote(id, CREDIT, JOB)).rejects.toThrow();
  env.sim.advance(7 * MIN);
  const retry = await env.ledger.applyCreditNote(id, CREDIT, JOB).then(() => 'ok', (e: Error) => e.message);

  const pending = await env.pool.query('SELECT order_id, kind, amount_cents FROM pending_settlements');
  const inv = env.sim.invoices[0]!;
  const local = await env.local(id);
  await trace('F2-alloc', {
    retry,
    xero: { creditNotes: env.sim.creditNotes.length, amountCredited: inv.AmountCredited, amountDue: inv.AmountDue, status: inv.Status },
    local: { credited: Number(local.credited_cents) / 100, amountDue: Number(local.amount_due_cents) / 100, status: local.status },
    gap: Math.round((Number(local.amount_due_cents) - Math.round(inv.AmountDue * 100))) / 100,
    pendingRows: pending.rowCount,
  });

  expect(retry).toBe('ok');
  expect(inv.AmountCredited).toBe(500);
  expect(Number(local.amount_due_cents)).toBe(Math.round(inv.AmountDue * 100));
  expect(pending.rowCount).toBe(0);
});

it('F2: the local COMMIT is applied but its reply is lost; the same credit job, run again, credits once', async () => {
  env = await fresh();
  const id = await env.order();
  await env.ledger.invoiceOrder(id);
  loseCommitReply(env.pool, /DELETE FROM pending_settlements/);
  await env.ledger.applyCreditNote(id, CREDIT, JOB).catch(() => {});
  env.sim.advance(1 * MIN);
  const retry = await env.ledger.applyCreditNote(id, CREDIT, JOB).then(() => 'ok', (e: Error) => e.message);
  const inv = env.sim.invoices[0]!;
  const local = await env.local(id);
  await trace('F2-commit', {
    retry,
    xero: { creditNotes: env.sim.creditNotes.length, amountCredited: inv.AmountCredited },
    local: { credited: Number(local.credited_cents) / 100 },
  });
  expect(env.sim.creditNotes).toHaveLength(1);
  expect(inv.AmountCredited).toBe(500);
  expect(Number(local.credited_cents)).toBe(CREDIT);
});

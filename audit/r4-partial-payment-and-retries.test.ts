// R4 (suspicions examined, refuted). Partial payment, over-payment, 429 and Xero internal errors.
import { afterEach, expect, it } from 'vitest';
import { MIN, fresh, trace } from './harness.js';

let env: Awaited<ReturnType<typeof fresh>>;
afterEach(async () => env?.done());

it('a partial payment leaves both sides AUTHORISED with the same amount due', async () => {
  env = await fresh();
  const id = await env.order();
  await env.ledger.invoiceOrder(id);
  await env.ledger.recordPayment(id, 100000, 'job-r4-0001');
  const local = await env.local(id);
  const inv = env.sim.invoices[0]!;
  expect([inv.Status, local.status]).toEqual(['AUTHORISED', 'AUTHORISED']);
  expect(Number(local.amount_due_cents)).toBe(Math.round(inv.AmountDue * 100));
  await expect(env.ledger.recordPayment(id, Number(local.amount_due_cents) + 1, 'job-r4-0002')).rejects.toThrow();
});

it('429 from Xero: nothing posted, the outbox row stays pending, the retry posts once', async () => {
  env = await fresh();
  const id = await env.order();
  await env.ledger.invoiceOrder(id);
  env.sim.inject({ kind: 'rate-limit', method: 'PUT', path: /\/Payments$/ });
  await expect(env.ledger.recordPayment(id, 100000, 'job-r5-0001')).rejects.toThrow('429');
  const pending = await env.pool.query('SELECT kind FROM pending_settlements');
  expect(pending.rows).toEqual([{ kind: 'payment' }]);
  await env.ledger.recordPayment(id, 100000, 'job-r5-0001');
  expect(env.sim.payments).toHaveLength(1);
});

it('observation: after a Xero 500 the same key replays the error until it expires, then one invoice is created', async () => {
  env = await fresh();
  const id = await env.order();
  env.sim.inject({ kind: 'internal-error', method: 'PUT', path: /\/Invoices$/ });
  await expect(env.ledger.invoiceOrder(id)).rejects.toThrow('500');
  env.sim.advance(1 * MIN);
  const early = await env.ledger.invoiceOrder(id).then(() => 'ok', (e: Error) => e.message);
  env.sim.advance(6 * MIN);
  await env.ledger.invoiceOrder(id);
  await trace('O1', { retryAt1Min: early, invoicesInXero: env.sim.invoices.length });
  expect(env.sim.invoices).toHaveLength(1);
});

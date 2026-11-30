// R1 (suspicion examined, refuted). "A lost Xero reply posts the invoice twice."
// The module looks the invoice up by its own InvoiceNumber before every PUT, so the 6-minute key window does not matter.
import { afterEach, expect, it } from 'vitest';
import { MIN, fresh, trace } from './harness.js';

let env: Awaited<ReturnType<typeof fresh>>;
afterEach(async () => env?.done());

async function lostReplyThenRetry(waitMs: number, secondWorker: boolean) {
  env = await fresh();
  const id = await env.order();
  env.sim.inject({ kind: 'lose-response', method: 'PUT', path: /\/Invoices$/ });
  await expect(env.ledger.invoiceOrder(id)).rejects.toThrow();
  env.sim.advance(waitMs);
  const worker = secondWorker ? env.worker() : env.ledger;
  const invoiceId = await worker.invoiceOrder(id);
  return { id, invoiceId };
}

it('A: retry right away, one invoice', async () => {
  const { invoiceId } = await lostReplyThenRetry(0, false);
  expect(env.sim.invoices).toHaveLength(1);
  expect(invoiceId).toBe(env.sim.invoices[0]!.InvoiceID);
});

it('B: retry at t+7 min, after the key expired, still one invoice', async () => {
  const { id } = await lostReplyThenRetry(7 * MIN, false);
  const local = await env.local(id);
  await trace('R1', {
    invoicesInXero: env.sim.invoices.length,
    requests: env.sim.log.map((l) => `${l.method} ${l.path.replace('/api.xro/2.0', '')}${l.lost ? ' (reply lost)' : ''}`),
    localTotal: Number(local.total_cents) / 100,
  });
  expect(env.sim.invoices).toHaveLength(1);
});

it('C: simulator check, same key with a changed body is refused with 400', async () => {
  env = await fresh();
  const put = (body: unknown) =>
    env.sim.fetch('https://api.xero.com/api.xro/2.0/Invoices', { method: 'PUT', headers: { 'Idempotency-Key': 'k-1' }, body: JSON.stringify(body) });
  const line = { Quantity: 1, UnitAmount: 10, TaxType: 'OUTPUT' };
  expect((await put({ Type: 'ACCREC', Status: 'AUTHORISED', LineItems: [line] })).status).toBe(200);
  expect((await put({ Type: 'ACCREC', Status: 'AUTHORISED', LineItems: [{ ...line, UnitAmount: 11 }] })).status).toBe(400);
});

it('D: a second worker (new pool and client, same process) picks the job up before 6 min and reuses the same key', async () => {
  await lostReplyThenRetry(3 * MIN, true);
  const keys = env.sim.log.filter((l) => l.method === 'PUT').map((l) => l.key);
  expect(new Set(keys).size).toBeLessThanOrEqual(1);
  expect(env.sim.invoices).toHaveLength(1);
});

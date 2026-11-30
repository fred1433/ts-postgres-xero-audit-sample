// F3. The Xero call runs inside a database transaction that holds the order row, with no timeout.
import { afterEach, expect, it } from 'vitest';
import { fresh, trace, within } from './harness.js';

let env: Awaited<ReturnType<typeof fresh>>;
afterEach(async () => env?.done());

it('F3: a hung Xero call neither blocks shipping nor holds a connection forever', async () => {
  env = await fresh({ max: 3, timeoutMs: 1000 });
  const id = await env.order();
  env.sim.inject({ kind: 'hang', method: 'PUT', path: /\/Invoices$/ });
  const invoicing = env.ledger.invoiceOrder(id).then(() => 'ok', (e: Error) => 'error: ' + e.message);
  await new Promise((r) => setTimeout(r, 300));

  const shipping = await within(env.ledger.shipOrder(id).then(() => 'shipped'), 2500);
  // Day-one detection query: sessions that opened a transaction and are now waiting on something else.
  const detect = await env.pool.query(`
    SELECT pid, now() - xact_start AS open_for
    FROM pg_stat_activity
    WHERE datname = current_database() AND state = 'idle in transaction'
      AND now() - xact_start > interval '1 second'`);
  const invoiceOutcome = await within(invoicing, 2000); // client timeout is 1 s
  await trace('F3', { shipping, invoiceOutcome, idleInTransaction: detect.rowCount });

  expect(shipping).toBe('shipped');
  expect(invoiceOutcome).not.toBe('timeout');
  expect(detect.rowCount).toBe(0);
});

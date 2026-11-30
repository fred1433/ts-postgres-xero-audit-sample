// F3. The Xero call runs inside a database transaction that holds the order row, with no timeout.
// The first test keeps Xero hanging for the whole check: shipping must finish while the call is still open,
// so a fix that only adds a timeout (and lets shipping wait for it) does not pass.
import { afterEach, expect, it } from 'vitest';
import { fresh, trace, within } from './harness.js';

let env: Awaited<ReturnType<typeof fresh>>;
afterEach(async () => env?.done());

it('F3: while the Xero call is still hanging, the same order ships and no transaction is left open', async () => {
  env = await fresh({ max: 3, timeoutMs: 60_000 }); // client timeout far beyond the test: the call stays open
  const id = await env.order();
  env.sim.inject({ kind: 'hang', method: 'PUT', path: /\/Invoices$/ });
  const invoicing = env.ledger.invoiceOrder(id).then(() => 'ok', (e: Error) => 'error: ' + e.message);
  await new Promise((r) => setTimeout(r, 300));

  const shipping = await within(env.ledger.shipOrder(id).then(() => 'shipped'), 1500);
  // Day-one detection query: sessions that opened a transaction and are now waiting on something else.
  const detect = await env.pool.query(`
    SELECT pid, now() - xact_start AS open_for
    FROM pg_stat_activity
    WHERE datname = current_database() AND state = 'idle in transaction'
      AND now() - xact_start > interval '1 second'`);
  const callStillOpen = (await within(invoicing, 0)) === 'timeout';
  await trace('F3', { shipping, callStillOpen, idleInTransaction: detect.rowCount });

  expect(callStillOpen).toBe(true); // shipping did not wait for the call to end
  expect(shipping).toBe('shipped');
  expect(detect.rowCount).toBe(0);
});

it('F3: a hung Xero call ends on its own (client timeout of 1 s in this test)', async () => {
  env = await fresh({ timeoutMs: 1000 });
  const id = await env.order();
  env.sim.inject({ kind: 'hang', method: 'PUT', path: /\/Invoices$/ });
  const outcome = await within(env.ledger.invoiceOrder(id).then(() => 'ok', (e: Error) => 'error: ' + e.message), 2500);
  await trace('F3-timeout', { invoiceOutcome: outcome });
  expect(outcome).not.toBe('timeout');
});

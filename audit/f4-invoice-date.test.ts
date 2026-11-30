// F4. Invoice and payment dates come from CURRENT_DATE, the date of the database session's time zone,
// not the business's date in Melbourne. On a server in UTC, an order taken at 00:51 in Melbourne
// on 1 December is invoiced on 30 November.
// The test picks a session time zone whose date differs from Melbourne's at the moment it runs, so it
// does not depend on the hour of the run.
import { afterEach, expect, it } from 'vitest';
import { fresh, melbourneHour, trace } from './harness.js';

let env: Awaited<ReturnType<typeof fresh>>;
afterEach(async () => env?.done());

it('F4: the invoice and the payment carry the Melbourne date, whatever the database session time zone', async () => {
  const zone = melbourneHour() < 22 ? 'Etc/GMT+12' : 'Etc/GMT-14'; // UTC-12 is a day behind, UTC+14 a day ahead
  env = await fresh({ timeZone: zone });
  const id = await env.order();
  await env.ledger.invoiceOrder(id);
  await env.ledger.recordPayment(id, 100000, 'job-f4-0001');
  const { rows: [d] } = await env.pool.query(`SELECT current_setting('TimeZone') AS zone, current_date::text AS session_date,
    (now() AT TIME ZONE 'Australia/Melbourne')::date::text AS melbourne_date`);
  const { rows: [example] } = await env.pool.query(`SELECT
    (timestamptz '2026-11-30 13:51:00+00' AT TIME ZONE 'UTC')::date::text AS utc_server_date,
    (timestamptz '2026-11-30 13:51:00+00' AT TIME ZONE 'Australia/Melbourne')::text AS melbourne_time`);
  const inv = env.sim.invoices[0]!;
  const pay = env.sim.payments[0]!;
  await trace('F4', { sessionTimeZone: d.zone, sessionDate: d.session_date, melbourneDate: d.melbourne_date,
    invoiceDate: inv.Date, paymentDate: pay.Date, example });

  expect(inv.Date).toBe(d.melbourne_date);
  expect(pay.Date).toBe(d.melbourne_date);
});

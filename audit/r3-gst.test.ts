// R3 (suspicion examined, refuted). "Local GST and Xero GST disagree by a cent, so a paid invoice stays open."
// Xero rounds GST per line; a total-then-round calculation can differ. The module stores Xero's own totals.
import { afterEach, expect, it } from 'vitest';
import { fresh, trace } from './harness.js';

let env: Awaited<ReturnType<typeof fresh>>;
afterEach(async () => env?.done());

it('three lines where per-line and whole-invoice rounding differ: local equals Xero, paying the local balance closes both', async () => {
  env = await fresh();
  await env.pool.query("INSERT INTO stock VALUES ('LUG-A','WH-1',10,0), ('LUG-B','WH-1',10,0), ('LUG-C','WH-1',10,0)");
  const lines = ['LUG-A', 'LUG-B', 'LUG-C'].map((sku) => ({ sku, warehouse: 'WH-1', qty: 1, unitPriceExGstCents: 115 }));
  const id = await env.ledger.placeOrder('CUST-0001', lines);
  await env.ledger.invoiceOrder(id);
  const inv = env.sim.invoices[0]!;
  const local = await env.local(id);

  const perLineIntegerCents = lines.reduce((s, l) => s + Math.round((l.unitPriceExGstCents * 10) / 100), 0); // 12 + 12 + 12
  const wholeInvoice = Math.round((lines.reduce((s, l) => s + l.unitPriceExGstCents, 0) * 10) / 100); // 34.5 -> 35
  const perLineJsNumber = lines.reduce((s, l) => s + Math.round((l.unitPriceExGstCents / 100) * 0.1 * 100), 0); // 1.15*0.1*100 = 11.4999...

  await env.ledger.recordPayment(id, Number(local.amount_due_cents));
  const after = await env.local(id);
  await trace('R3', {
    xeroTotalTax: inv.TotalTax, localTaxCents: Number(local.tax_cents),
    perLineIntegerCents, wholeInvoiceCents: wholeInvoice, perLineJsNumberCents: perLineJsNumber,
    afterPayment: { xero: inv.Status, local: after.status },
  });
  expect(Number(local.tax_cents)).toBe(Math.round(inv.TotalTax * 100));
  expect(inv.Status).toBe('PAID');
  expect(after.status).toBe('PAID');
});

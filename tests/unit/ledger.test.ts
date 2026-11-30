import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { Ledger, XeroClient } from '../../src/index.js';

const schema = 'ledger_' + randomUUID().replaceAll('-', '');
const pool = new Pool({connectionString: process.env.DATABASE_URL, options: '-c search_path=' + schema});
const line = {sku: 'kit', warehouse: 'north', qty: 1, unitPriceExGstCents: 1000};
function ledger(fetch: typeof globalThis.fetch = async () => { throw new Error('Unexpected request'); }) {
  return new Ledger(pool, new XeroClient({baseUrl: 'https://xero.test', fetch}));
}
beforeAll(async () => {
  await pool.query('CREATE SCHEMA ' + schema);
  await pool.query(await readFile(new URL('../../sql/schema.sql', import.meta.url), 'utf8'));
});
beforeEach(async () => {
  await pool.query('TRUNCATE stock, orders CASCADE');
  await pool.query("INSERT INTO stock VALUES ('kit','north',2,0), ('kit','south',4,0)");
});
afterAll(async () => {
  try { await pool.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE'); } finally { await pool.end(); }
});

it('rolls back partial reservations and serializes competing reservations and shipments', async () => {
  const api = ledger();
  await expect(api.placeOrder('buyer',[line,{...line,qty: 2}])).rejects.toThrow('Insufficient stock');
  const attempts = await Promise.allSettled([1,2].map(() => api.placeOrder('buyer',[{...line,qty: 2}])));
  const successes = attempts.filter(result => result.status === 'fulfilled');
  expect(successes).toHaveLength(1);
  const id = successes[0]!.value;
  await Promise.all([api.shipOrder(id),api.shipOrder(id)]);
  expect((await pool.query('SELECT on_hand,reserved FROM stock ORDER BY warehouse')).rows)
    .toEqual([{on_hand: 0,reserved: 0},{on_hand: 4,reserved: 0}]);
});

it('recovers a remotely committed invoice and applies a payment and allocated credit', async () => {
  const invoices: Record<string,unknown>[] = [];
  const keys: string[] = [];
  const api = ledger(async (url,init) => {
    const path = new URL(String(url)).pathname;
    if (init?.method === 'GET') return Response.json({Invoices: invoices});
    expect(init?.method).toBe('PUT');
    keys.push(new Headers(init?.headers).get('Idempotency-Key')!);
    const body = JSON.parse(String(init?.body));
    if (path.endsWith('/Invoices')) {
      expect(body.Invoices[0]).toMatchObject({Type:'ACCREC',Status:'AUTHORISED',LineAmountTypes:'Exclusive',
        LineItems:[{TaxType:'OUTPUT',UnitAmount:10}]});
      invoices.push({...body.Invoices[0],InvoiceID:'inv',SubTotal:10,TotalTax:1,Total:11,AmountDue:11});
      return new Response(null,{status:503});
    }
    if (path.endsWith('/Payments')) {
      expect(body.Payments[0]).toMatchObject({Invoice:{InvoiceID:'inv'},Amount:6});
      return Response.json({Payments:[{PaymentID:'p'}]});
    }
    if (path.endsWith('/CreditNotes')) {
      expect(body.CreditNotes[0]).toMatchObject({Type:'ACCRECCREDIT',Status:'AUTHORISED',LineItems:[{UnitAmount:5}]});
      return Response.json({CreditNotes:[{CreditNoteID:'cr'}]});
    }
    expect(path).toBe('/api.xro/2.0/CreditNotes/cr/Allocations');
    expect(body.Allocations[0]).toMatchObject({Invoice:{InvoiceID:'inv'},Amount:5});
    return Response.json({Allocations:[{AllocationID:'a'}]});
  });
  const id = await api.placeOrder('buyer',[line]);
  await expect(api.invoiceOrder(id)).rejects.toThrow('503');
  expect(await Promise.all([api.invoiceOrder(id),api.invoiceOrder(id)])).toEqual(['inv','inv']);
  await api.recordPayment(id,600,'job-1');
  await api.applyCreditNote(id,500,'job-2');
  await expect(api.recordPayment(id,1,'job-3')).rejects.toThrow('balance');
  await api.recordPayment(id,600,'job-1'); // the same job again: already recorded, nothing sent
  await expect(api.recordPayment(id,700,'job-1')).rejects.toThrow('already used');
  await expect(api.recordPayment(id,1,'')).rejects.toThrow('operation id');
  expect(invoices).toHaveLength(1);
  expect(keys.every(Boolean)).toBe(true);
  expect((await pool.query('SELECT * FROM orders WHERE id=$1',[id])).rows[0]).toMatchObject({
    status:'PAID',total_cents:'1100',amount_paid_cents:'600',credited_cents:'500',amount_due_cents:'0',
  });
});

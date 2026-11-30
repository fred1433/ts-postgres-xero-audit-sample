// One assertion per documented Xero rule the simulator claims to follow (sources: sim/SOURCES.md).
import { expect, it } from 'vitest';
import { XeroSim } from '../sim/xero-sim.js';

const BASE = 'https://api.xero.com/api.xro/2.0';
const line = (amount: number) => ({ Quantity: 1, UnitAmount: amount, TaxType: 'OUTPUT', AccountCode: '200' });
const invoice = (extra: object = {}) => ({ Type: 'ACCREC', Status: 'AUTHORISED', Contact: { ContactID: 'c' }, LineItems: [line(100)], ...extra });
const put = (sim: XeroSim, path: string, body: unknown, key?: string, query = '') =>
  sim.fetch(`${BASE}/${path}${query}`, { method: 'PUT', headers: key ? { 'Idempotency-Key': key } : {}, body: JSON.stringify(body) });
const get = async (sim: XeroSim, path: string, where?: string) =>
  (await sim.fetch(`${BASE}/${path}${where ? '?where=' + encodeURIComponent(where) : ''}`, { method: 'GET' })).json();
const credit = (extra: object = {}) => ({ Type: 'ACCRECCREDIT', Status: 'AUTHORISED', Contact: { ContactID: 'c' }, LineItems: [line(10)], ...extra });

it('key replay within 6 minutes returns the cached response, no second invoice', async () => {
  const sim = new XeroSim();
  await put(sim, 'Invoices', invoice(), 'k');
  sim.advance(5 * 60 * 1000);
  await put(sim, 'Invoices', invoice(), 'k');
  expect(sim.invoices).toHaveLength(1);
});

it('key replay after 6 minutes is processed as a new key', async () => {
  const sim = new XeroSim();
  await put(sim, 'Invoices', invoice(), 'k');
  sim.advance(6 * 60 * 1000 + 1);
  await put(sim, 'Invoices', invoice(), 'k');
  expect(sim.invoices).toHaveLength(2);
});

it('key reused with a different request: 400', async () => {
  const sim = new XeroSim();
  await put(sim, 'Invoices', invoice(), 'k');
  const r = await put(sim, 'Invoices', invoice({ Reference: 'other' }), 'k');
  expect(r.status).toBe(400);
  expect(await r.text()).toContain('is used with a different request');
});

it('key over 128 characters: 400', async () => {
  const r = await put(new XeroSim(), 'Invoices', invoice(), 'x'.repeat(129));
  expect(r.status).toBe(400);
});

it('an internal error is cached and replayed for the same key', async () => {
  const sim = new XeroSim();
  sim.inject({ kind: 'internal-error', method: 'PUT', path: /Invoices$/ });
  expect((await put(sim, 'Invoices', invoice(), 'k')).status).toBe(500);
  expect((await put(sim, 'Invoices', invoice(), 'k')).status).toBe(500);
  expect(sim.invoices).toHaveLength(0);
});

it('429 carries X-Rate-Limit-Problem and Retry-After, and nothing is created', async () => {
  const sim = new XeroSim();
  sim.inject({ kind: 'rate-limit', method: 'PUT', path: /Invoices$/ });
  const r = await put(sim, 'Invoices', invoice(), 'k');
  expect([r.status, r.headers.get('X-Rate-Limit-Problem'), r.headers.get('Retry-After')]).toEqual([429, 'minute', '60']);
  expect(sim.invoices).toHaveLength(0);
});

it('ACCREC InvoiceNumber is unique; a missing number is generated', async () => {
  const sim = new XeroSim();
  expect((await put(sim, 'Invoices', invoice({ InvoiceNumber: 'A-1' }))).status).toBe(200);
  expect((await put(sim, 'Invoices', invoice({ InvoiceNumber: 'A-1' }))).status).toBe(400);
  await put(sim, 'Invoices', invoice());
  expect(sim.invoices[1]!.InvoiceNumber).toMatch(/^INV-/);
});

it('tax is computed per line and summed', async () => {
  const sim = new XeroSim();
  await put(sim, 'Invoices', invoice({ LineItems: [line(1.15), line(1.15), line(1.15)] }));
  expect(sim.invoices[0]!.TotalTax).toBe(0.36);
});

it('AUTHORISED with all totals: TotalTax must match the lines, RoundingAmount within 0.10', async () => {
  const sim = new XeroSim();
  const lines = [line(1.15), line(1.15), line(1.15)];
  expect((await put(sim, 'Invoices', invoice({ LineItems: lines, SubTotal: 3.45, TotalTax: 0.35, Total: 3.8 }))).status).toBe(400);
  expect((await put(sim, 'Invoices', invoice({ LineItems: lines, SubTotal: 3.45, TotalTax: 0.36, Total: 3.61, RoundingAmount: -0.2 }))).status).toBe(400);
  expect((await put(sim, 'Invoices', invoice({ LineItems: lines, SubTotal: 3.45, TotalTax: 0.36, Total: 3.8, RoundingAmount: -0.01 }))).status).toBe(200);
});

it('summarizeErrors=false: HTTP 200 with a per-item ERROR', async () => {
  const sim = new XeroSim();
  const r = await put(sim, 'Invoices', { Invoices: [invoice({ InvoiceNumber: 'B' }), invoice({ InvoiceNumber: 'B' })] }, undefined, '?summarizeErrors=false');
  expect(r.status).toBe(200);
  const body = await r.json();
  expect(body.Invoices.map((i: any) => i.StatusAttributeString)).toEqual(['OK', 'ERROR']);
});

it('payment above the amount due: refused; paying the rest moves the invoice to PAID', async () => {
  const sim = new XeroSim();
  await put(sim, 'Invoices', invoice());
  const id = sim.invoices[0]!.InvoiceID;
  expect((await put(sim, 'Payments', { Invoice: { InvoiceID: id }, Amount: 110.01 })).status).toBe(400);
  await put(sim, 'Payments', { Invoice: { InvoiceID: id }, Amount: 60 });
  expect(sim.invoices[0]!.Status).toBe('AUTHORISED');
  await put(sim, 'Payments', { Invoice: { InvoiceID: id }, Amount: 50 });
  expect(sim.invoices[0]!.Status).toBe('PAID');
});

it('credit note must be AUTHORISED to be allocated; ACCRECCREDIT number unique', async () => {
  const sim = new XeroSim();
  await put(sim, 'Invoices', invoice());
  await put(sim, 'CreditNotes', { Type: 'ACCRECCREDIT', CreditNoteNumber: 'CN-1', Status: 'DRAFT', LineItems: [line(10)] });
  const draft = sim.creditNotes[0]!;
  const r = await put(sim, `CreditNotes/${draft.CreditNoteID}/Allocations`, { Amount: 5, Invoice: { InvoiceID: sim.invoices[0]!.InvoiceID } });
  expect(r.status).toBe(400);
  expect((await put(sim, 'CreditNotes', { Type: 'ACCRECCREDIT', CreditNoteNumber: 'CN-1', Status: 'AUTHORISED', LineItems: [line(10)] })).status).toBe(400);
});

it('Payments: where=Reference="..." returns only the payments with that Reference', async () => {
  const sim = new XeroSim();
  await put(sim, 'Invoices', invoice());
  const id = sim.invoices[0]!.InvoiceID;
  await put(sim, 'Payments', { Invoice: { InvoiceID: id }, Amount: 10, Reference: 'INV-0001' });
  await put(sim, 'Payments', { Invoice: { InvoiceID: id }, Amount: 20, Reference: 'other' });
  const found = (body: any) => body.Payments.map((p: any) => [p.Reference, p.Amount]);
  // the documented form, then the == form the module sends
  expect(found(await get(sim, 'Payments', 'Reference="INV-0001"'))).toEqual([['INV-0001', 10]]);
  expect(found(await get(sim, 'Payments', 'Reference=="INV-0001"'))).toEqual([['INV-0001', 10]]);
  expect(found(await get(sim, 'Payments', 'Reference="none"'))).toEqual([]);
});

it('CreditNotes: an ACCRECCREDIT keeps its Reference, and where=Reference="..." finds it', async () => {
  const sim = new XeroSim();
  await put(sim, 'CreditNotes', credit({ CreditNoteNumber: 'CN-0001', Reference: 'other' }));
  await put(sim, 'CreditNotes', credit({ CreditNoteNumber: 'CN-0002', Reference: 'CN-0002' }));
  const body = await get(sim, 'CreditNotes', 'Reference="CN-0002"');
  expect(body.CreditNotes.map((c: any) => [c.CreditNoteNumber, c.Reference])).toEqual([['CN-0002', 'CN-0002']]);
});

it('GET CreditNotes (list) returns each credit note with its Allocations', async () => {
  const sim = new XeroSim();
  await put(sim, 'Invoices', invoice({ InvoiceNumber: 'INV-0001' }));
  await put(sim, 'CreditNotes', credit({ CreditNoteNumber: 'CN-0002' }));
  const cn = sim.creditNotes[0]!;
  await put(sim, `CreditNotes/${cn.CreditNoteID}/Allocations`, { Amount: 10, Date: '2026-12-01', Invoice: { InvoiceID: sim.invoices[0]!.InvoiceID } });
  const [listed] = (await get(sim, 'CreditNotes')).CreditNotes;
  expect(listed.Allocations).toHaveLength(1);
  expect(listed.Allocations[0]).toMatchObject({ Amount: 10, Date: '2026-12-01', Invoice: { InvoiceID: sim.invoices[0]!.InvoiceID, InvoiceNumber: 'INV-0001' } });
  expect(listed.Allocations[0].AllocationID).toEqual(expect.any(String));
});

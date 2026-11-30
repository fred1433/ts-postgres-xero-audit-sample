// Simulated subset of the Xero Accounting API, used only by the audit tests.
// Every rule below is tagged with where it comes from:
//   [doc]   quoted from developer.xero.com, read 2026-11-30 (see sim/SOURCES.md)
//   [sim]   a simplification of this simulator, not a Xero rule
// It is not Xero. Passing against it is not validation against real Xero.

import { randomUUID } from 'node:crypto';

type Json = Record<string, any>;

export interface SimInvoice {
  InvoiceID: string;
  InvoiceNumber: string;
  Type: 'ACCREC';
  Status: 'AUTHORISED' | 'PAID' | 'DRAFT';
  LineAmountTypes: 'Exclusive' | 'Inclusive' | 'NoTax';
  Contact: Json;
  Reference?: string;
  Date?: string;
  LineItems: Json[];
  SubTotal: number;
  TotalTax: number;
  Total: number;
  AmountPaid: number;
  AmountCredited: number;
  AmountDue: number;
}

export interface SimCreditNote {
  CreditNoteID: string;
  CreditNoteNumber: string;
  Type: 'ACCRECCREDIT';
  Reference?: string;
  Status: 'AUTHORISED' | 'PAID';
  Total: number;
  RemainingCredit: number;
  Allocations: Json[];
}

/** A fault the test injects on the next request that matches. */
export type Fault =
  | { kind: 'lose-response'; method: string; path: RegExp } // processed by Xero, reply never reaches the caller
  | { kind: 'timeout-before'; method: string; path: RegExp } // network drops before Xero sees it
  | { kind: 'internal-error'; method: string; path: RegExp } // Xero 500 while processing
  | { kind: 'rate-limit'; method: string; path: RegExp } // 429 minute limit
  | { kind: 'hang'; method: string; path: RegExp }; // connection stays open until the caller aborts or the test releases it

const cents = (n: number) => Math.round(n * 100);
const money = (c: number) => Math.round(c) / 100;
// Half-up rounding of a cent amount held as a float, in integer arithmetic where possible. [sim]
const roundHalfUp = (x: number) => Math.floor(x + 0.5 + 1e-9);

export class XeroSim {
  invoices: SimInvoice[] = [];
  creditNotes: SimCreditNote[] = [];
  payments: Json[] = [];
  /** Every request the simulator received, in order (lost replies included). */
  log: { method: string; path: string; key: string | null; status: number; lost: boolean }[] = [];
  private faults: Fault[] = [];
  private hung: (() => void)[] = [];
  /** Ends every hung request with a network error (test cleanup). */
  releaseHung() {
    for (const r of this.hung.splice(0)) r();
  }
  private idem = new Map<string, { fingerprint: string; at: number; status: number; body: string }>();
  private seq = 0;
  private cnSeq = 0;
  nowMs: number;

  constructor(start = Date.UTC(2026, 10, 30, 0, 0, 0)) {
    this.nowMs = start;
  }

  advance(ms: number) {
    this.nowMs += ms;
  }

  inject(f: Fault) {
    this.faults.push(f);
  }

  /** fetch-compatible entry point. */
  fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    const body = typeof init?.body === 'string' ? init.body : init?.body == null ? '' : String(init.body);
    const path = url.pathname.replace(/\/+$/, '');
    const key = headers.get('idempotency-key'); // [doc] "The header is not case-sensitive."

    const fi = this.faults.findIndex((f) => f.method === method && f.path.test(path));
    const fault = fi >= 0 ? this.faults.splice(fi, 1)[0] : undefined;

    if (fault?.kind === 'hang') {
      this.log.push({ method, path, key, status: 0, lost: true });
      const signal = init?.signal ?? undefined;
      await new Promise<void>((resolve, reject) => {
        const fail = () => reject(new TypeError('fetch failed (simulated: connection hung, then closed)'));
        if (signal) signal.addEventListener('abort', () => reject(signal.reason ?? new Error('aborted')), { once: true });
        this.hung.push(fail);
      });
    }
    if (fault?.kind === 'timeout-before') {
      this.log.push({ method, path, key, status: 0, lost: true });
      throw new TypeError('fetch failed (simulated timeout before reaching Xero)');
    }
    if (fault?.kind === 'rate-limit') {
      // [doc] "Exceeding a rate limit will result in an HTTP 429 ... X-Rate-Limit-Problem header"
      // [doc] "Idempotency is checked after rate limits have been applied"
      this.log.push({ method, path, key, status: 429, lost: false });
      return new Response('', { status: 429, headers: { 'Retry-After': '60', 'X-Rate-Limit-Problem': 'minute' } });
    }

    let status: number;
    let out: string;
    const mutating = method === 'POST' || method === 'PUT' || method === 'PATCH';
    if (mutating && key !== null) {
      // [doc] "If your idempotency key is over 128 characters, Xero will return a 400 response."
      if (key.length > 128) {
        status = 400;
        out = JSON.stringify({ Message: `Idempotency Key: ${key} with length ${key.length} is too long.` });
      } else {
        const fingerprint = `${method} ${url.pathname}${url.search} ${body}`;
        const hit = this.idem.get(key);
        // [doc] "keys are stored for 6 minutes from the time of the first call, after which they expire"
        const live = hit && this.nowMs - hit.at < 6 * 60 * 1000;
        if (live && hit.fingerprint !== fingerprint) {
          // [doc] "When reusing an idempotency key with a different request, Xero will return a 400 response"
          status = 400;
          out = JSON.stringify({ Message: `Idempotency Key: ${key} is used with a different request.` });
        } else if (live) {
          // [doc] "the cached response will be returned" (internal errors included)
          status = hit.status;
          out = hit.body;
        } else {
          ({ status, out } = this.process(method, path, url, body, fault));
          this.idem.set(key, { fingerprint, at: this.nowMs, status, body: out });
        }
      }
    } else {
      ({ status, out } = this.process(method, path, url, body, fault));
    }

    const lost = fault?.kind === 'lose-response';
    this.log.push({ method, path, key, status, lost });
    if (lost) throw new TypeError('fetch failed (simulated: Xero processed the request, the reply was lost)');
    return new Response(out, { status, headers: { 'Content-Type': 'application/json' } });
  };

  private process(method: string, path: string, url: URL, body: string, fault?: Fault): { status: number; out: string } {
    if (fault?.kind === 'internal-error') {
      return { status: 500, out: JSON.stringify({ Type: 'InternalError', Message: 'An error occurred in Xero (simulated).' }) };
    }
    const p = path.replace(/^\/api\.xro\/2\.0/i, '');
    const summarize = (url.searchParams.get('summarizeErrors') ?? url.searchParams.get('SummarizeErrors') ?? 'true') !== 'false';
    try {
      if (/^\/Invoices$/i.test(p) && method === 'GET') return ok({ Invoices: this.queryInvoices(url) });
      let m = /^\/Invoices\/([^/]+)$/i.exec(p);
      if (m && method === 'GET') {
        const inv = this.invoices.find((i) => i.InvoiceID === m![1] || i.InvoiceNumber === m![1]);
        return inv ? ok({ Invoices: [inv] }) : { status: 404, out: JSON.stringify({ Message: 'Not found' }) };
      }
      if (/^\/Invoices$/i.test(p) && (method === 'PUT' || method === 'POST')) {
        // [doc] PUT: "you can only create new invoices with this method"; POST creates or updates. [sim] update not modelled.
        return this.batch(body, 'Invoices', summarize, (x) => this.createInvoice(x));
      }
      if (/^\/Payments$/i.test(p) && (method === 'PUT' || method === 'POST')) {
        return this.batch(body, 'Payments', summarize, (x) => this.createPayment(x));
      }
      if (/^\/CreditNotes$/i.test(p) && (method === 'PUT' || method === 'POST')) {
        return this.batch(body, 'CreditNotes', summarize, (x) => this.createCreditNote(x));
      }
      m = /^\/CreditNotes\/([^/]+)\/Allocations$/i.exec(p);
      if (m && (method === 'PUT' || method === 'POST')) {
        const cnId = m[1]!;
        return this.batch(body, 'Allocations', summarize, (x) => this.allocate(cnId, x));
      }
      if (/^\/CreditNotes$/i.test(p) && method === 'GET') return ok({ CreditNotes: whereRef(this.creditNotes, url) });
      if (/^\/Payments$/i.test(p) && method === 'GET') return ok({ Payments: whereRef(this.payments, url) });
      return { status: 404, out: JSON.stringify({ Message: `Simulator does not model ${method} ${path}` }) };
    } catch (e) {
      return { status: 400, out: JSON.stringify(validation([(e as Error).message])) };
    }
  }

  /** Xero accepts a single object or a wrapper array. Errors: 400 by default, 200 with per-item status when summarizeErrors=false. */
  private batch(body: string, field: string, summarize: boolean, one: (x: Json) => Json) {
    const parsed = body ? JSON.parse(body) : {};
    const items: Json[] = Array.isArray(parsed[field]) ? parsed[field] : [parsed];
    const results: Json[] = [];
    const errors: string[] = [];
    for (const it of items) {
      try {
        results.push({ ...one(it), StatusAttributeString: 'OK' });
      } catch (e) {
        errors.push((e as Error).message);
        // [doc] "you will receive a HTTP 200 status code (rather than HTTP 400) if you are using the summarizeErrors parameter"
        results.push({ ...it, StatusAttributeString: 'ERROR', ValidationErrors: [{ Message: (e as Error).message }] });
      }
    }
    if (errors.length && summarize) return { status: 400, out: JSON.stringify(validation(errors)) };
    return ok({ [field]: results });
  }

  private queryInvoices(url: URL): SimInvoice[] {
    let list = this.invoices;
    const nums = url.searchParams.get('InvoiceNumbers');
    if (nums) {
      const set = new Set(nums.split(','));
      list = list.filter((i) => set.has(i.InvoiceNumber));
    }
    const where = url.searchParams.get('where');
    if (where) {
      // [sim] only the equality filters an integration needs here.
      for (const [, field, val] of where.matchAll(/(InvoiceNumber|Reference|Status)\s*==?\s*"([^"]*)"/g)) {
        list = list.filter((i) => (i as any)[field!] === val);
      }
    }
    return list;
  }

  private lineTax(lineCents: number, type: string): number {
    // [doc] "TaxAmount ... is auto calculated as a percentage of the line amount based on the tax rate"
    // [doc] Rounding guide: "Xero calculates tax on a per line basis, rounding to two decimal places"
    if (type === 'NoTax') return 0;
    if (type === 'Inclusive') return roundHalfUp(lineCents / 11); // [sim] GST 10% inside the price: 1/11 of the line
    return roundHalfUp(lineCents * 0.1);
  }

  createInvoice(x: Json): SimInvoice {
    if (x.Type !== 'ACCREC') throw new Error('Simulator models ACCREC invoices only.');
    const lat = (x.LineAmountTypes ?? 'Exclusive') as SimInvoice['LineAmountTypes']; // [doc] exclusive by default
    const lines = (x.LineItems ?? []).map((l: Json) => {
      const lineCents = roundHalfUp(Number(l.Quantity ?? 1) * Number(l.UnitAmount) * 100);
      const taxCents = this.lineTax(lineCents, lat);
      return { ...l, LineItemID: randomUUID(), LineAmount: money(lineCents), TaxAmount: money(taxCents), _l: lineCents, _t: taxCents };
    });
    if (!lines.length) throw new Error('At least one line item is required.');
    const subC = lines.reduce((s: number, l: Json) => s + (lat === 'Inclusive' ? l._l - l._t : l._l), 0);
    const taxC = lines.reduce((s: number, l: Json) => s + l._t, 0);
    const status = (x.Status ?? 'DRAFT') as SimInvoice['Status'];
    let rounding = 0;
    if ((status === 'AUTHORISED') && x.SubTotal !== undefined && x.TotalTax !== undefined && x.Total !== undefined) {
      // [doc] "RoundingAmount satisfies -0.10 <= RoundingAmount <= 0.10"; "TotalTax matches the sum of the line item tax amounts"
      rounding = cents(Number(x.RoundingAmount ?? 0));
      if (Math.abs(rounding) > 10) throw new Error('RoundingAmount must be between -0.10 and 0.10.');
      if (cents(Number(x.SubTotal)) !== subC) throw new Error('SubTotal does not match the sum of the line amounts.');
      if (cents(Number(x.TotalTax)) !== taxC) throw new Error('TotalTax does not match the sum of the line item tax amounts.');
      if (cents(Number(x.Total)) !== subC + taxC + rounding) throw new Error('Total must equal SubTotal + TotalTax + RoundingAmount.');
    }
    let number = x.InvoiceNumber as string | undefined;
    if (number) {
      // [doc] InvoiceNumber, ACCREC: "Unique alpha numeric code identifying invoice"
      if (this.invoices.some((i) => i.InvoiceNumber === number)) throw new Error(`Invoice # ${number} must be unique.`); // [sim] message wording
    } else {
      // [doc] "when missing will auto-generate from your Organisation Invoice Settings"
      do number = `INV-${String(++this.seq).padStart(4, '0')}`;
      while (this.invoices.some((i) => i.InvoiceNumber === number));
    }
    const totalC = subC + taxC + rounding;
    const inv: SimInvoice = {
      InvoiceID: randomUUID(),
      InvoiceNumber: number!,
      Type: 'ACCREC',
      Status: status,
      LineAmountTypes: lat,
      Contact: x.Contact ?? {},
      Reference: x.Reference,
      Date: x.Date, // [sim] stored as sent, so tests can read the date the module chose
      LineItems: lines.map(({ _l, _t, ...l }: Json) => l),
      SubTotal: money(subC),
      TotalTax: money(taxC),
      Total: money(totalC),
      AmountPaid: 0,
      AmountCredited: 0,
      AmountDue: money(totalC),
    };
    this.invoices.push(inv);
    return inv;
  }

  createPayment(x: Json): Json {
    const id = x.Invoice?.InvoiceID ?? x.Invoice?.InvoiceNumber;
    const inv = this.invoices.find((i) => i.InvoiceID === id || i.InvoiceNumber === id);
    if (!inv) throw new Error('Invoice could not be found.');
    if (inv.Status !== 'AUTHORISED') throw new Error('Payment can only be applied to an AUTHORISED invoice.'); // [sim] wording
    const a = cents(Number(x.Amount));
    if (!(a > 0)) throw new Error('Payment amount must be positive.');
    // [doc] Amount "Must be less than or equal to the outstanding amount owing on the invoice"
    if (a > cents(inv.AmountDue)) throw new Error('Payment amount exceeds the amount outstanding on this document.');
    inv.AmountPaid = money(cents(inv.AmountPaid) + a);
    this.settle(inv);
    const p = { PaymentID: randomUUID(), Amount: money(a), Invoice: { InvoiceID: inv.InvoiceID }, Reference: x.Reference, Date: x.Date, Status: 'AUTHORISED' };
    this.payments.push(p);
    return p;
  }

  createCreditNote(x: Json): SimCreditNote {
    // [doc] Type ACCRECCREDIT; CreditNoteNumber "Unique" for ACCRECCREDIT.
    if (x.Type !== 'ACCRECCREDIT') throw new Error('Simulator models ACCRECCREDIT credit notes only.');
    const lat = x.LineAmountTypes ?? 'Exclusive';
    let subC = 0;
    let taxC = 0;
    for (const l of x.LineItems ?? []) {
      const lc = roundHalfUp(Number(l.Quantity ?? 1) * Number(l.UnitAmount) * 100);
      const tc = this.lineTax(lc, lat);
      subC += lat === 'Inclusive' ? lc - tc : lc;
      taxC += tc;
    }
    if (subC + taxC <= 0) throw new Error('Credit note total must be positive.');
    const cn: SimCreditNote = {
      CreditNoteID: randomUUID(),
      CreditNoteNumber: x.CreditNoteNumber ?? `CN-${String(++this.cnSeq).padStart(4, '0')}`,
      Type: 'ACCRECCREDIT',
      Reference: x.Reference,
      Status: (x.Status ?? 'DRAFT') as SimCreditNote['Status'],
      Total: money(subC + taxC),
      RemainingCredit: money(subC + taxC),
      Allocations: [],
    };
    if (this.creditNotes.some((c) => c.CreditNoteNumber === cn.CreditNoteNumber)) throw new Error('Credit note number must be unique.');
    this.creditNotes.push(cn);
    return cn;
  }

  allocate(cnId: string, x: Json): Json {
    const cn = this.creditNotes.find((c) => c.CreditNoteID === cnId);
    if (!cn) throw new Error('Credit note could not be found.');
    // [doc] "Credit notes must have a Status of AUTHORISED to be available for allocation."
    if (cn.Status !== 'AUTHORISED') throw new Error('Credit note must be AUTHORISED to be allocated.');
    const inv = this.invoices.find((i) => i.InvoiceID === x.Invoice?.InvoiceID);
    if (!inv) throw new Error('Invoice could not be found.');
    const a = cents(Number(x.Amount ?? x.AppliedAmount));
    // [sim] allocation capped by RemainingCredit and by the invoice amount due (doc: "allocate CreditNotes to outstanding Invoices").
    if (a > cents(cn.RemainingCredit)) throw new Error('Allocation exceeds the remaining credit.');
    if (a > cents(inv.AmountDue)) throw new Error('Allocation exceeds the amount due on the invoice.');
    cn.RemainingCredit = money(cents(cn.RemainingCredit) - a);
    if (cents(cn.RemainingCredit) === 0) cn.Status = 'PAID';
    inv.AmountCredited = money(cents(inv.AmountCredited) + a);
    this.settle(inv);
    // [doc] GET CreditNotes example: Allocations carry AllocationID, Amount, Date and Invoice { InvoiceID, InvoiceNumber }.
    const alloc = { AllocationID: randomUUID(), Amount: money(a), Date: x.Date, Invoice: { InvoiceID: inv.InvoiceID, InvoiceNumber: inv.InvoiceNumber } };
    cn.Allocations.push(alloc);
    return alloc;
  }

  private settle(inv: SimInvoice) {
    inv.AmountDue = money(cents(inv.Total) - cents(inv.AmountPaid) - cents(inv.AmountCredited));
    // [doc] "Once the invoice has been fully paid the system will move it to the PAID status."
    if (cents(inv.AmountDue) === 0) inv.Status = 'PAID';
  }
}

// [doc] Payments and CreditNotes: optimised filter `where=Reference="..."` (sim/SOURCES.md). [sim] only this equality filter is modelled.
function whereRef<T extends Json>(list: T[], url: URL): T[] {
  const m = /Reference\s*==?\s*"([^"]*)"/.exec(url.searchParams.get('where') ?? '');
  return m ? list.filter((x) => x.Reference === m[1]) : list;
}

function ok(payload: Json) {
  return { status: 200, out: JSON.stringify({ Id: randomUUID(), Status: 'OK', ProviderName: 'xero-sim', ...payload }) };
}
function validation(messages: string[]) {
  return { ErrorNumber: 10, Type: 'ValidationException', Message: 'A validation exception occurred', Elements: messages.map((m) => ({ ValidationErrors: [{ Message: m }] })) };
}

export class XeroClient {
  constructor(private readonly options: {baseUrl: string, fetch: typeof fetch, timeoutMs?: number}) {}

  private async request(path: string, key?: string, body?: unknown) {
    const response = await this.options.fetch(new URL('/api.xro/2.0/' + path, this.options.baseUrl), {
      method: key ? 'PUT' : 'GET',
      // A hung connection must end; the caller keeps its outbox row and retries later.
      signal: AbortSignal.timeout(this.options.timeoutMs ?? 30_000),
      headers: {Accept: 'application/json', ...(key && {'Content-Type': 'application/json', 'Idempotency-Key': key})},
      body: key ? JSON.stringify(body) : undefined,
    });
    if (!response.ok) throw new Error('Xero returned HTTP ' + response.status);
    return response.json();
  }

  async invoice(orderId: string, customerId: string, date: string, lines: unknown[]) {
    const number = 'ORD-' + orderId;
    // InvoiceNumber is unique for receivables and outlives the remote key cache.
    const existing = await this.request('Invoices?InvoiceNumbers=' + encodeURIComponent(number));
    const found = existing.Invoices.find((item: {InvoiceNumber: string}) => item.InvoiceNumber === number);
    if (found) return found;
    const result = await this.request('Invoices', 'invoice-' + orderId, {Invoices: [{
      InvoiceNumber: number, Type: 'ACCREC', Status: 'AUTHORISED', Contact: {ContactID: customerId},
      Date: date, DueDate: date, LineAmountTypes: 'Exclusive', LineItems: lines,
    }]});
    return result.Invoices[0];
  }

  private where(field: string, value: string) {
    return 'where=' + encodeURIComponent(field + '=="' + value + '"');
  }

  async payment(id: string, invoice: string, amount: number, date: string, account: string) {
    // Xero forgets an Idempotency-Key after 6 minutes: look the payment up by our own reference first.
    const reference = 'payment-' + id;
    const existing = await this.request('Payments?' + this.where('Reference', reference));
    if (existing.Payments?.some((item: {Reference?: string}) => item.Reference === reference)) return;
    const result = await this.request('Payments', reference, {Payments: [{
      Invoice: {InvoiceID: invoice}, Account: {Code: account}, Amount: amount, Date: date, Reference: reference,
    }]});
    if (!result.Payments?.[0]?.PaymentID) throw new Error('Missing Xero payment ID');
  }

  async credit(id: string, customer: string, invoice: string, amount: number, date: string, account: string) {
    // Same 6-minute rule: find the credit note (and its allocation) before creating or allocating again.
    const reference = 'CR-' + id;
    const existing = await this.request('CreditNotes?' + this.where('Reference', reference));
    type Found = {CreditNoteID: string, Reference?: string, Allocations?: {Invoice?: {InvoiceID?: string}}[]};
    const found: Found | undefined = existing.CreditNotes?.find((item: Found) => item.Reference === reference);
    if (found?.Allocations?.some(allocation => allocation.Invoice?.InvoiceID === invoice)) return;
    const result = found ? {CreditNotes: [found]} : await this.request('CreditNotes', 'credit-' + id, {CreditNotes: [{
      Type: 'ACCRECCREDIT', Status: 'AUTHORISED', CreditNoteNumber: reference, Reference: reference,
      Contact: {ContactID: customer}, Date: date, LineAmountTypes: 'Inclusive',
      LineItems: [{Description: 'Order credit', Quantity: 1, UnitAmount: amount, AccountCode: account, TaxType: 'OUTPUT'}],
    }]});
    const creditId = result.CreditNotes?.[0]?.CreditNoteID;
    if (!creditId) throw new Error('Missing Xero credit note ID');
    const allocation = await this.request('CreditNotes/' + encodeURIComponent(creditId) + '/Allocations',
      'allocation-' + id, {Allocations: [{Invoice: {InvoiceID: invoice}, Amount: amount, Date: date}]});
    if (!allocation.Allocations?.[0] || allocation.Allocations[0].HasErrors) throw new Error('Missing Xero allocation');
  }
}

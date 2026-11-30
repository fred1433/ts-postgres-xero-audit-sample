# SPEC: order-to-Xero ledger module

A distributor sells kits from two warehouses and invoices in Xero (AU, GST 10%). Build the module that keeps the local Postgres ledger and Xero in step.

1. TypeScript (`strict`), Postgres through `pg`. Schema in `sql/schema.sql`. Money is stored in integer cents locally.
2. `placeOrder(customerId, lines[{ sku, warehouse, qty, unitPriceExGstCents }])` reserves stock per line in that warehouse and rejects the order if any line does not have enough available stock. Stock is tracked per sku and warehouse as on hand and reserved.
3. `shipOrder(orderId)` moves the reserved quantity out of stock (on hand and reserved both go down).
4. `invoiceOrder(orderId)` creates one AUTHORISED ACCREC invoice in Xero (`PUT /api.xro/2.0/Invoices`, `LineAmountTypes: "Exclusive"`, `TaxType: "OUTPUT"`), sends an `Idempotency-Key` header, and stores the Xero `InvoiceID`, totals and status locally. A scheduler retries this job after a crash, a timeout or a 5xx; a retry must never create a second invoice in Xero.
5. `recordPayment(orderId, amountCents)` posts the payment to Xero (`PUT /api.xro/2.0/Payments`) and updates the local amount paid and status (`PAID` once nothing is due).
6. `applyCreditNote(orderId, amountCents)` creates an AUTHORISED `ACCRECCREDIT` credit note and allocates it to the order's invoice (`PUT /api.xro/2.0/CreditNotes/{id}/Allocations`), then updates the local amount due.
7. Xero is reached only through a `XeroClient` built from `{ baseUrl, fetch }` so tests can inject `fetch`. Several workers call these functions at the same time against the same database.
8. Ship unit tests (`npm run test:unit`, vitest) and keep `npm run typecheck` green.

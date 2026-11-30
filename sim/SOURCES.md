# Sources for the simulator rules (read 2026-11-30)

Each `[doc]` rule in `xero-sim.ts` comes from one of these pages. `[sim]` rules are simplifications of this simulator and are not claimed to be Xero behaviour.

| Rule | Quote | Page |
|---|---|---|
| Key lifetime | "keys are stored for 6 minutes from the time of the first call, after which they expire. Repeating the same key after expiry won't produce this error and will instead be processed as a new key, this should be avoided." | https://developer.xero.com/documentation/guides/idempotent-requests/idempotency/ |
| Key reused on another request | "When reusing an idempotency key with a different request, Xero will return a 400 response" | same |
| Key too long | "If your idempotency key is over 128 characters, Xero will return a 400 response." | same |
| Internal errors replayed | "If an idempotent request errors out internally, the error will be cached and returned when the request is re-run even if the internal error is resolved." | same |
| What to do then | "you should instead make a GET request to inspect the resource and verify whether it has already been created. If not, you can use a new idempotency key to safely create the resource." | same |
| Rate limit first | "Idempotency is checked after rate limits have been applied" | same |
| 429 | "Exceeding a rate limit will result in an HTTP 429 (too many requests) response. It will include an X-Rate-Limit-Problem header telling you which limit you have reached." | https://developer.xero.com/documentation/guides/oauth2/limits/ |
| PUT creates only | "The PUT method is similar to the POST Invoices method, however you can only create new invoices with this method." | https://developer.xero.com/documentation/api/accounting/invoices |
| Invoice number | InvoiceNumber, ACCREC: "Unique alpha numeric code identifying invoice ( when missing will auto-generate from your Organisation Invoice Settings)" | same |
| Filter by number | `where=InvoiceNumber="INV-001"` and `?InvoiceNumbers=INV-001,INV-002,INV-003` | same |
| Tax per line | "Xero calculates tax on a per line basis, rounding to two decimal places, and then sums the tax totals of each line to calculate the total invoice tax." | https://developer.xero.com/documentation/guides/how-to-guides/rounding-in-xero |
| Totals check | "RoundingAmount satisfies -0.10 <= RoundingAmount <= 0.10"; "TotalTax matches the sum of the line item tax amounts" (AUTHORISED, when SubTotal, TotalTax and Total are all supplied) | https://developer.xero.com/documentation/api/accounting/invoices |
| PAID | "Once the invoice has been fully paid the system will move it to the PAID status." | same |
| Batch errors | "If you have a validation error in any of your objects you will receive a HTTP 200 status code (rather than HTTP 400) if you are using the summarizeErrors parameter" | https://developer.xero.com/documentation/api/accounting/requests-and-responses |
| Payment cap | Amount "Must be less than or equal to the outstanding amount owing on the invoice" | https://developer.xero.com/documentation/api/accounting/payments |
| Credit note number | CreditNoteNumber, ACCRECCREDIT: "Unique alpha numeric code identifying credit note" | https://developer.xero.com/documentation/api/accounting/creditnotes |
| Payments by Reference | Optimised filter on Payments: field `Reference`, operator `equals`, query `where=Reference="INV-0001"` | https://developer.xero.com/documentation/api/accounting/payments |
| Credit note Reference | Reference: "ACCRECCREDIT only – additional reference number". Optimised filter on CreditNotes: field `Reference`, operator `equals`, query `where=Reference="CN-0002"` | https://developer.xero.com/documentation/api/accounting/creditnotes |
| Allocations in the list | "Example response for GET CreditNotes (without paging)": each credit note carries `Allocations`, each with `AllocationID`, `Amount`, `Date` and `Invoice` (`InvoiceID`, `InvoiceNumber`) | https://developer.xero.com/documentation/api/accounting/creditnotes |
| Credit note allocation | "Credit notes must have a Status of AUTHORISED to be available for allocation." "You cannot create and allocate a credit note in a single call." | https://developer.xero.com/documentation/api/accounting/creditnotes |

Not found in the docs and therefore marked `[sim]`: the exact wording of validation messages, the cap of an allocation by `RemainingCredit`, and any `where` filter other than equality on `Reference` (Payments, CreditNotes) or on `InvoiceNumber`, `Reference` and `Status` (Invoices).

The three rows on `Reference` and `Allocations` are what the fix relies on: a retried job finds its payment or credit note by `Reference`, and the credit note's allocation in the same answer. Each has its check in `audit/sim-conformance.test.ts`.

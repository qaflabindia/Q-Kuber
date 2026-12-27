# Kuber integrations plan (out of scope, kept for future expansion)

Decided on 1 November 2026: Kuber is a multi-tenant finance application, not an ERP. Subscriptions, leases, job work and payroll are operational systems. Kuber does not build them. (Changed 3 November 2026: sales invoicing with GST is built in Kuber, in `modules/sales`; an external billing, POS or e-commerce system can still post into it as below.) When a client asks for one, it is added as an integration that posts its accounting effect into Kuber. None of this is built now.

Finance stays inside Kuber: the ledger, cost accounting (cost centres), profitability accounting (profit centres), stock and trade accounting, bill of materials costing, fund accounting and the reports. These are the finance modules in organisation settings (`packages/contracts/src/organisation.ts`).

## How every integration works

1. **Connection.** The existing connector credentials (`identity.connector_credentials`, Settings → Admin) hold the endpoint and secret, scoped to books, with the model-processing location approved. Nothing is sent or fetched without that.
2. **Intake.** The outside system pushes signed webhooks, or Kuber pulls on a schedule. Each document arrives as a `channels` signal with its original kept sealed, the same way bank statements and scanned bills arrive today.
3. **Mapping.** Each integration has a versioned mapping from its document types to Kuber vouchers: accounts, party, tax codes, cost and profit centre, and bill reference. A controller approves the mapping, as statement mappings are approved today.
4. **Posting.** Documents become drafts or policy-cleared postings through the existing policy engine (POL-502 auto-posting rules) and maker-checker. There is no back door into the ledger.
5. **Reconciliation.** A daily control total compares the source system's totals with what was posted for each document type, and lists every difference. Missing or duplicate documents are held, never silently dropped.
6. **Licensing.** An integration's service principal is an agent and takes no seat. Integrations can later be sold as add-ons per tenant.

## Integration by integration

| Integration | What it sends | Kuber posting | Controls specific to it | Register rows to open |
| --- | --- | --- | --- | --- |
| Sales and billing (invoicing, POS, e-commerce) | Invoices, credit notes, receipts, settlements from payment gateways | Sales voucher with output tax, customer bill reference; receipts against bills; gateway fees and TCS | Invoice number continuity, IRN or e-invoice status, gateway settlement matched to the bank | FIN-REV-01..06 (revenue side only) |
| Subscriptions | Subscription invoices, renewals, upgrades, refunds | Deferred revenue on invoice, monthly release to revenue (FIN-REV-02 acceptance: ₹120,000 for 12 months releases ₹10,000 a month) | Release schedule ties to the contract; a cancellation reverses unearned revenue once | FIN-REV-02 |
| Leases | Lease contracts, payment schedules, modifications | Right-of-use asset and lease liability at commencement; interest and depreciation each period; Ind AS 116 / IFRS 16 / ASC 842 / FRS 102 by framework | Short-term and low-value exemptions per framework; remeasurement on modification | FIN-LSE (new) |
| Job work | Material sent to and returned from job workers, job work charges | Stock transfer to a job-worker location (needs the Stock module); job charges to WIP or expense; ITC-04 data | Material not returned within the GST time limit is flagged; quantities reconcile | FIN-INV (job-worker locations) |
| Payroll | Monthly salary register, statutory challans | Salary journal by cost centre; PF, ESI, PT and TDS liabilities; salary payments from the bank | Gross to net ties to the register; liabilities clear when challans are paid (POL-103, POL-105) | FIN-PAY |

## Build order when a client asks

Build them in this order: payroll (most common, journal-only), then sales and billing, then subscriptions, then leases, then job work. Each takes about 2 to 4 engineer-weeks once the shared intake and mapping layer exists. That layer is about 3 weeks. These are rough guesses, not a team estimate.

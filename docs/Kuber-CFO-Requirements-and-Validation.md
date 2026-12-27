# Kuber — CFO validation and detailed implementation requirements

24 September 2026 · Proposed finance requirements baseline · Requires business-owner sign-off

## 1. CFO assessment

**Verdict: the design is a useful architecture and product vision, but is not yet a finance-approved implementation specification.** It already covers many relevant controls and workflows. The weakness is uneven depth: a module name, a few happy-path steps and a reconciliation equation do not settle accounting decisions, responsibility, exception handling or the evidence required to go live.

This review covers [the implementation design](Kuber-Implementation-Design.md), especially sections 3–6, 8–14 and 16–18, and the existing architecture assessment (not published). Findings about code are attributed to that assessment's `aa95ccf` baseline; they have not been independently retested in this documentation review. (Update, 25 September: the assessment's reproductions no longer reproduce on the current code; see the design's section 17.2 and the register.) No implementation status is certified here. This companion expands the design rather than replacing its architecture.

**Planning assumption:** use a single Indian SME legal entity as the reference finance process, with explicit extensions for individuals, branches and groups. This does not change the approved product roadmap or settle its starting-segment decision. Accounting frameworks, tax applicability, amounts requiring approval and named owners remain tenant-specific decisions. Examples exclude tax and foreign exchange unless stated; they illustrate controls, not prescribed accounting advice.

### 1.1 Findings and required disposition

| ID | Design reference | Finding and business consequence | Required disposition |
| --- | --- | --- | --- |
| V01 | 13.11, 17 | Broad packages cannot be assigned, estimated or signed off consistently. | Use individually identified requirements, owners, dependencies and UAT below. |
| V02 | 17.2, 17.8 | “Built” claims and missing-feature claims are stale relative to the architecture assessment. Finance could approve an unsafe release on the wrong evidence. | Keep historical claims dated; qualify them with requirement-level verification against the release candidate. |
| V03 | 13.10 capture | Person-entered text is treated as approval; amount/date matching can confirm unrelated transactions. | Separate source evidence, accounting approval and settlement proof. Require authorized entry and unambiguous matching. |
| V04 | 13.10 procure to pay | Service acceptance has no posting and there is no explicit unbilled-service accrual path. Period expenses and liabilities can be understated. | Add a receipt-to-accrual policy and reversal/matching lifecycle, FIN-PRC-03. |
| V05 | 13.10 order to cash | Invoice issuance and revenue recognition are coupled too tightly. | Separate billing, performance evidence and revenue recognition, FIN-REV-01/02. |
| V06 | 13.10 receipts | Amount-only matching, oldest-first allocation and presumed TDS can clear the wrong receivable. | Require customer/remittance identity and supported deduction classification; unresolved amounts remain cases. |
| V07 | 9.3, 13.10 | PR, PO, receipt and invoice commitment movements are not fully defined. | Specify reservation replacement and consumption so exposure is neither counted twice nor released early. |
| V08 | 13.10, 14.8 | “Never reopen; adjust in open period” does not explain comparative restatement for material prior-period errors. | Preserve immutable journals while supporting framework-specific restatement and superseded reports, FIN-CLS-04. |
| V09 | 10.3, 13.10, 15 | Simplified tax clocks, place-of-supply and input-credit descriptions are not a complete applicability specification. | Treat them as examples pending a dated rule pack; define exceptions, effective dates, evidence and review. No legal conclusion is made by this review. |
| V10 | 8, 13.11, 17 | Cash-flow reporting appears in several phases, while liquidity decisions are needed earlier. | Separate operational cash forecasting from statutory cash-flow reporting and give each an explicit release gate. |
| V11 | 14, 16.8 | Balanced journals and passing tests do not prove completeness, authorization or recoverability. | Require business reconciliation, negative tests, source lineage and witnessed recovery. |
| V12 | 17.3, 17.6, D24 | No costed delivery baseline, approved funding envelope or measurable benefit case. | Add programme spend controls, cost-to-serve and benefits ownership, FIN-PGM. |

The reference principles behind V05 and V08 are supported by the IFRS Foundation's [IFRS 15 overview](https://www.ifrs.org/issued-standards/list-of-standards/ifrs-15-revenue-from-contracts-with-customers/) and [IAS 8 overview](https://www.ifrs.org/issued-standards/list-of-standards/ias-8/): revenue follows satisfaction of performance obligations, and material prior-period errors can require retrospective correction. These references do not establish which framework applies to a Kuber tenant. The accounting owner must approve the applicable Indian or other framework and its effective version.

### 1.2 What is sufficient for approval

A requirement is approved only when its financial outcome, data, posting effect, authority, exception path, reconciliation, evidence and acceptance result are explicit. A proposed requirement below is not evidence of delivered software. Job titles are proposed accountable roles, not assigned people.

## 2. Common specification and control contract

Every FIN requirement below inherits this contract. Its domain-specific row supplies the additional behavior and test. Missing required fields block approval of that requirement.

| Field | Required implementation detail |
| --- | --- |
| Scope | Legal entity, book, framework, currency, process, intended release and excluded variants. |
| Ownership | Named accountable finance owner, delivery owner, operator, independent reviewer and substitute. |
| Trigger and data | Source ID/version, original evidence, document and accounting dates, party, currency, lines, dimensions, tax attributes, due date and links to prior documents. Validate required fields before posting. |
| Lifecycle | Allowed states and transitions; who can initiate each; preconditions; expiry; cancellation and reversal. State becomes posted only after the ledger confirms the journal ID. |
| Accounting | Recognition point; debit/credit template; measurement and rounding; subledger effects; non-posting events; adjustment/reversal rules. |
| Authority | Entity/book/action permissions, amount band and currency conversion basis, maker-checker, delegation validity, conflict rules and current authority at execution. |
| Exceptions | Hold versus reject versus permitted override; named queue owner, due time, escalation, resolution evidence and effect on close/payment. |
| Reconciliation | Source-to-document, document-to-subledger and subledger-to-GL counts and values, cut-off/watermark, preparer and certifier. |
| Audit evidence | Source, mapping/rule versions, plan and approval, journal IDs, external references, exception disposition and reviewer. Retrieval must work without the original operator. |
| Acceptance | Normal, partial, duplicate, cancellation/reversal, unauthorized, outage/unknown outcome, concurrent and period-boundary scenarios, with expected amounts and states. |
| Completion | Code and test references, result artifact, tested commit/configuration, operating runbook, finance sign-off and residual risk decision. |

**Common exception record:** case ID; entity/book; requirement and source IDs; amount/currency; affected period; cause; detected time; owner; proposed resolution; approver; due time; escalation; posting/payment/close hold; resolution evidence; closed time. The controls owner must approve queue response targets before pilot. An aged case never disappears through netting or automatic write-off.

**Materiality:** the controller proposes absolute and relative thresholds per entity and process; the CFO approves them. Tolerance can route a supported business difference for approval. It cannot permit an unbalanced journal, unauthorized action, missing transaction, duplicate payment or unexplained control-account discrepancy. Exact reconciliations must equal zero; supported timing items remain separately visible.

**Common evidence test UAT-COM:** rerun and concurrently submit the same business action; kill processing between approval and posting; revoke the approver before execution; switch book; change the payee; cross period end; rebuild projections. Each produces the approved effect exactly once or a visible unresolved state, preserves source lineage and prohibits unauthorized effects. Apply this test to every write workflow.

## 3. Detailed finance work breakdown

### 3.1 Entity setup, master data and authority

Accountable: Financial Controller. Dependencies: authenticated identity, tenant isolation and approved business scope. Deliverables: signed setup workbook, chart/taxonomy mapping, master-data procedures, delegation matrix and access review.

| ID | Item and required behavior | Acceptance evidence |
| --- | --- | --- |
| FIN-MDM-01 | Establish legal entities separately from branches, tax registrations and management dimensions. Set book purpose, accounting basis, functional currency, fiscal year and supported framework. Personal and business funds require explicit classification. | Two entities cannot share a posting accidentally; a branch report rolls into its entity; statutory actuals exclude budget and personal books. |
| FIN-MDM-02 | Approve the chart of accounts, control accounts, statement mappings and mandatory dimensions. Unmapped accounts appear as exceptions; account closure prohibits new ordinary entries. | Trial balance fully maps to statements; duplicate/invalid dimensions fail; reclassification preserves historical journals. |
| FIN-MDM-03 | Maintain effective-dated vendor/customer identities, payment terms, bank details and tax status. Shared identifiers suggest review, not automatic merging. Separate beneficiary creation, verification and release rights. | Unverified bank change holds both new and previously approved unpaid proposals; independent verification and fresh approval release the hold. |
| FIN-MDM-04 | Define authority by action, entity, book, amount, currency and delegation period. Include related-party/conflict checks. Self-approval follows ORG-10: a preparer approves their own controlled entry only when nobody else may approve it, every such approval is recorded (SelfApprovalRecorded), and an Admin can turn it off for the workspace. Changes invalidate affected pending approvals. | Maker cannot approve own controlled action; auditor cannot post; expired delegate and wrong-book access fail. |
| FIN-MDM-05 | Produce periodic user/master change reviews with removed staff, dormant parties, duplicate identifiers and unreviewed bank changes. | Reviewer can trace every change to evidence and disposition every flagged item; revoked users cannot execute saved plans. |

### 3.2 Record to report and general ledger

Accountable: Financial Controller. Dependencies: FIN-MDM and posting authorization. Deliverables: journal templates, accounting-policy register, accrual/prepayment schedules, suspense register and reconciled trial balance.

| ID | Item and required behavior | Acceptance evidence |
| --- | --- | --- |
| FIN-GL-01 | Validate journal dates, book, accounts, dimensions, exact amounts, currency and balanced lines. Separate draft, submitted, approved, posting, posted and failed states. Reject direct manual control-account entries unless a controlled adjustment updates the associated subledger. | Unbalanced, invalid-date, locked-period and incomplete-dimension attempts have no effect; rejected posting leaves a recoverable draft, never “posted.” |
| FIN-GL-02 | Create recurring journals with schedule, start/end, policy version, approval and business occurrence ID. Define auto-reversal date and treatment when that period is locked. | A ₹12,000 monthly accrual posts once and reverses once; a locked reversal produces a case rather than changing dates silently. |
| FIN-GL-03 | Maintain prepaid/accrued schedules with recognition basis, coverage dates, remaining balance and termination adjustments. Reconcile schedules to GL by period. | ₹120,000 covering 12 equal months recognizes ₹10,000 per month under the fixture policy; cancellation recalculates remaining benefit with approval. |
| FIN-GL-04 | Maintain currency exponent, rate source/type/date, translation precision, rounding account and approval. Revalue eligible open monetary balances; separate realized and unrealized differences. | An approved foreign-currency fixture ties open items and GL; missing rate holds processing; rerun posts no second adjustment. |
| FIN-GL-05 | Treat suspense as item-level cases with source, owner, age and resolution. Corrections link original, reversal and replacement. Never clear suspense through an unexplained balancing journal. | Opening suspense plus additions less resolved items equals closing; historic reports retain the original position and later correction trail. |

### 3.3 Procurement, receipts and commitments

Accountable: Procurement Head, with Controller approval of accounting. Dependencies: masters, budget and approved PO/receipt policies. Deliverables: PR/PO/receipt registers, commitment roll-forward and GRNI reconciliation.

| ID | Item and required behavior | Acceptance evidence |
| --- | --- | --- |
| FIN-PRC-01 | Capture need, requester, cost object, budget, supplier selection and conflict declaration. PR approval reserves budget; PO approval replaces the linked reservation, never adds it twice. Changes above approved scope require reapproval. | ₹100,000 approved PR converted to equal PO still reserves ₹100,000; cancellation releases only the unused reservation. |
| FIN-PRC-02 | Track ordered, received, accepted, rejected, returned, billed and cancelled quantity independently per line. Record delivery evidence and receiver. Separate stock in transit and goods owned by others. | Order 100 units at ₹100, accept 60, bill 50: inventory ₹6,000 before issues, GRNI credit ₹1,000, AP ₹5,000, 40 units not received. |
| FIN-PRC-03 | Record service acceptance by service period/milestone and authorized recipient. At cut-off recognize received-but-unbilled services under the approved accrual policy; later invoices consume/reverse the accrual. | ₹20,000 accepted service without bill produces the approved expense/accrual; later bill transfers the liability to AP without a second expense. |
| FIN-PRC-04 | Define line-level quantity, price, currency, freight and tax checks; specify whether a tolerance applies per unit or extended line. Segregate held portions. Over-receipt and non-PO purchases follow explicit approvals. | Partial bill cannot consume the same receipt twice; a variance outside tolerance is held; approved price difference posts to its designated account. |
| FIN-PRC-05 | Link returns and cancellations to receipt, invoice and supplier credit. Do not reverse already-consumed stock or release invoiced obligations blindly. | Return after partial billing creates linked stock/AP/credit-note actions with no negative quantity or unexplained GRNI. |

### 3.4 Accounts payable and payment control

Accountable: AP Manager; Treasury owns payment execution. Dependencies: FIN-PRC, beneficiary verification and delegated authority. Deliverables: supplier open items, ageing, supplier reconciliations, payment proposal and payment exception register.

| ID | Item and required behavior | Acceptance evidence |
| --- | --- | --- |
| FIN-AP-01 | Capture original invoice, supplier/legal registration, normalized number, invoice financial period, lines, terms and receipt links. Preserve original numbering; duplicates include source reimports and suspicious aliases. | Same bill through email and upload creates one liability; similar legitimate recurring bills can be reviewed and distinguished. |
| FIN-AP-02 | Post approved liability with recoverable, held and nonrecoverable taxes distinguished by approved policy. Handle advances, retention, credit notes and withholding as separate open items. Recognition is not postponed merely because payment is held. | Supplier liability ties to invoice and tax schedules; bank-change hold stops payment without hiding the liability. |
| FIN-AP-03 | Age by contractual due date at a reproducible as-of date; show disputed, blocked, advance and overdue amounts separately. Reconcile supplier statements by invoice/credit/payment, not just total. | Part-paid invoice ages only its residual; missing supplier credit creates a case; historic ageing excludes later settlement. |
| FIN-AP-04 | Build payment proposals from approved outstanding items, cash availability, contractual/statutory priorities and verified beneficiary versions. Separate proposal approval from bank release. Revalidate unpaid balance and authority at execution. | Two proposals cannot both reserve/pay the same residual; changing amount or beneficiary voids prior approval. |
| FIN-AP-05 | Track approved, submitted, acknowledged, settled, rejected, unknown and returned payments. Acknowledgement alone is not settlement. Unknown outcomes require inquiry using the original bank reference before retry. | Timeout cannot release a duplicate payment; settlement clears AP once; returned payment reinstates the appropriate obligation with linked evidence. |
| FIN-AP-06 | Before bank API execution is supported, produce an approved payment file/list with export hash, releaser and external bank reference, followed by statement reconciliation. | Re-export is visible and cannot be mistaken for a new approved batch; statement proves payment and any differences remain cases. |

### 3.5 Sales, revenue, receivables and collection

Accountable: Revenue Controller / AR Manager. Dependencies: customer master, contract treatment, approved tax pack. Deliverables: contract/delivery register, invoice and credit-note register, revenue schedule, AR ageing and collection cases.

| ID | Item and required behavior | Acceptance evidence |
| --- | --- | --- |
| FIN-REV-01 | Record contract terms, promised goods/services, prices/discounts, credit limit, delivery/acceptance and billing milestones. Accounting owner decides recognition basis and evidence of performance. | An approved order or CRM opportunity alone produces no revenue; unsupported performance assumption goes to review. |
| FIN-REV-02 | Separate invoice issuance from earning revenue. Support billed-in-advance liabilities, eligible unbilled receivables/contract assets, point-in-time and supported over-time recognition. | ₹120,000 invoiced before a 12-month equal-service period remains deferred until earned; after one month revenue ₹10,000 and deferred balance ₹110,000, excluding tax. |
| FIN-REV-03 | Control document numbering, invoice validation, acknowledgements where required, cancellation and linked credit/debit notes. Preserve numbers and reasons for cancelled documents. | Duplicate number fails; required external acknowledgement outage leaves explicit pending status; credit note adjusts invoice and relevant tax/revenue effects once. |
| FIN-REV-04 | Allocate receipts using identified customer, currency, remittance and invoice evidence. Amount-only coincidences are suggestions. Separate bank fees, withholding, discount, FX, disputes and unidentified cash. | ₹9,800 against ₹10,000 clears the residual only with support for the ₹200 difference; otherwise retain a residual or unapplied receipt for investigation. |
| FIN-REV-05 | Track partial payments, disputes, promises to pay and collection actions. Freeze inappropriate reminders without removing the balance from ageing or cash-risk views. | One receipt can settle three invoices with exact residuals; disputed balance remains visible; no reminder is sent without configured authorization. |
| FIN-REV-06 | Apply framework-specific impairment policy and approved write-offs; separate accounting write-off, commercial waiver and later recovery. | Gross AR, allowance and net AR reconcile; maker cannot approve write-off; later recovery does not erase its original trail. |

### 3.6 Cash, banks and treasury

Accountable: Treasurer. Dependencies: bank account inventory, GL, AP/AR and freshness controls. Deliverables: daily cash position, bank reconciliations, 13-week forecast, debt/interest schedule and covenant register.

| ID | Item and required behavior | Acceptance evidence |
| --- | --- | --- |
| FIN-CASH-01 | Retain source statements and row lineage; prove account identity, coverage, opening plus signed movements equals closing, and overlapping-file deduplication. Distinguish uploaded from authenticated bank data. | Missing row, ambiguous debit/credit or inconsistent closing balance blocks import certification; valid overlapping statements retain all unique movements. |
| FIN-CASH-02 | Match using bank reference, account, direction, currency, amount and counterparty; handle one-to-many settlements, charges, transfers and returns. Ambiguity requires review. | Two equal same-day payments to different parties cannot auto-match; ₹10,000 gross settlement less ₹200 fee reconciles to ₹9,800 bank with separate fee evidence. |
| FIN-CASH-03 | Certify adjusted bank and book balances using individually identified timing items. Distinguish “reconciliation difference zero” from “no outstanding cheques.” Independent reviewer signs coverage and age. | Outstanding cheque remains listed when adjusted difference is zero; unexplained ₹1 blocks certification; self-certification fails where separation is required. |
| FIN-CASH-04 | Show ledger cash, latest bank balance/time, restricted cash, uncleared items, approved outflows, available facilities and usable liquidity separately. | Restricted deposit is excluded from usable cash; stale bank balance visibly limits payment decisions; interbank transfer does not inflate cash. |
| FIN-CASH-05 | Forecast weekly opening cash plus expected receipts less disbursements equals closing cash. Identify source open item/assumption, probability, timing, owner and confidence; replace forecasts with actuals without duplication. | Moving customer receipt two weeks later identifies minimum cash and shortfall week; a settled invoice cannot remain a forecast receipt. |
| FIN-CASH-06 | Maintain lender contract, drawdowns, principal, fees, rate resets, interest, repayment, security and covenant definitions. Covenant calculation uses contractual definitions, review dates and headroom. | Opening principal plus drawdowns less principal repayments equals closing; interest is separate; a controlled breach creates an owned action. |

### 3.7 Inventory, fixed assets, leases and investments

Accountable: Controller with stores/asset/treasury custodians. Dependencies: receipt and issue evidence, approved valuation policies and GL. Deliverables: item/asset/lease/holding registers with reconciled movement schedules.

| ID | Item and required behavior | Acceptance evidence |
| --- | --- | --- |
| FIN-INV-01 | Maintain item/UOM conversions, locations, batches, ownership and cost components. Define receipt, issue, transfer and return valuation. Block negative owned stock unless a separately approved supported workflow exists. | Quantity and value roll forward independently; a transfer changes location but not total entity inventory or profit. |
| FIN-INV-02 | Implement approved cost formula with deterministic recalculation for supported backdated movements. Retain valuation versions and period-lock behavior. | Receive 10 at ₹100 and 10 at ₹120, issue 5: FIFO issue ₹500/closing ₹1,700; weighted-average issue ₹550/closing ₹1,650. |
| FIN-INV-03 | Control counts, adjustments, obsolescence and NRV with independent approval and write-down schedules. Manufacturing/WIP needs its own BOM, routing, overhead and completion specification before enablement. | Count variance posts once with evidence; inventory equals GL; unsupported manufacturing cannot be sold as delivered inventory capability. |
| FIN-FA-01 | Link capex authorization, purchase/CWIP costs, asset component, custodian, location and available-for-use evidence. Define eligible cost, useful life, residual value and book-specific method. | ₹120,000 asset, zero residual and 60 full months under the fixture policy depreciates ₹2,000 per month; CWIP does not depreciate before approved availability. |
| FIN-FA-02 | Record transfers, impairment, changes in estimate and partial/full disposal. Reconcile gross cost, accumulated depreciation and net carrying amount. | Asset with ₹30,000 carrying amount sold for ₹35,000 generates ₹5,000 gain before costs/tax; retirement removes related cost and accumulated depreciation. |
| FIN-LSE-01 | Before lease capability releases, approve contract classification, commencement, discount rate, payments, options, modifications and exemptions for the applicable framework. Maintain liability and right-of-use schedules separately. | Opening liability plus interest/remeasurement less payments equals closing; modifications version the schedule; lease cash flows tie to bank. |
| FIN-INS-01 | Maintain holdings by instrument/lot, ownership, classification, acquisition/disposal, income and valuation source/time. Reconcile quantity and value to custodian statements. | Sale consumes supported lots once; stale price is flagged; gains, income and valuation changes remain distinguishable. |

### 3.8 Tax and payroll interfaces

Accountable: Tax Lead and Payroll Controller respectively. Dependencies: approved dated rule packs and provider/source evidence. Deliverables: applicability matrix, tax reconciliations/return workpapers, payroll clearing and restricted evidence archive.

| ID | Item and required behavior | Acceptance evidence |
| --- | --- | --- |
| FIN-TAX-01 | Maintain jurisdiction/registration, transaction type, applicability, rate, recognition trigger, due-date calculation, exceptions and effective dates. Each rule has an authoritative source and named reviewer. Seed policy filenames are not legal evidence. | Boundary-date fixture uses the applicable version; missing applicability blocks automated tax treatment and creates a review case. |
| FIN-TAX-02 | Reconcile book tax to invoice-level input/output schedules and external return data. Separate eligibility, availability, claim, reversal and re-availment; presence in external data alone cannot settle every eligibility condition. | Missing, duplicate, ineligible and timing-difference invoices have explicit statuses; reconciled totals equal GL and proposed return bridges. |
| FIN-TAX-03 | Specify withholding/collection at the applicable trigger, party category, thresholds and certificates, plus deposit/return reconciliation. Do not infer every deduction at payment time. | Credit-before-payment and payment-before-credit cases use the approved rule; gross/net/tax reconcile; rejected filing remains unfiled. |
| FIN-TAX-04 | Separate preparation, review, approval, submission and acknowledgement; track amendments and superseded returns. Current/deferred tax capabilities require separate calculation and review specifications. | A generated return is not marked filed; accepted acknowledgement is retrievable; amended amounts reconcile to prior submission and books. |
| FIN-PAY-01 | Import provider/run/version, employee control counts and approved gross-to-net totals. Protect individual data and validate joins/leavers against provider-approved facts rather than dropping legitimate final settlements. | Gross pay less employee deductions equals net pay; employer costs add separately; duplicate/corrected run cannot post twice. |
| FIN-PAY-02 | Reconcile net-pay and statutory liabilities to disbursements and remittances. Failed salary transfers remain payable; advances/recoveries and off-cycle runs have distinct references. | Part-failed batch leaves exactly the failed amount payable; authorized final settlement posts; aggregate reports do not expose salaries. |

### 3.9 Budgeting, forecast, costing and profitability

Accountable: FP&A Head. Dependencies: approved chart/dimensions, commitments and actuals. Deliverables: signed budget, versioned forecasts, allocation schedules, variance bridges and action register.

| ID | Item and required behavior | Acceptance evidence |
| --- | --- | --- |
| FIN-PLAN-01 | Separate approved budget, latest forecast and scenarios. Capture account/dimension/period, driver, owner, submission and approval; revisions preserve original baseline. | Revised forecast cannot overwrite budget or actuals; unapproved version cannot authorize spending. |
| FIN-PLAN-02 | Define commitment states and budget-consumption basis. Received/accrued and invoiced amounts replace the related outstanding commitment on the selected basis; cash budgets are separately labelled. | Budget ₹100,000; PO ₹60,000; ₹20,000 recognized as actual leaves ₹40,000 commitment and ₹40,000 available, not ₹20,000. |
| FIN-PLAN-03 | Record transfers, overrides, reasons, authority and emergency ratification deadlines. Concurrent requests reserve atomically. Payment constraints must not suppress recognition of an existing economic liability. | Two ₹60,000 requests against ₹100,000 cannot both pass a hard spending limit; overdue ratification escalates visibly. |
| FIN-PLAN-04 | Forecast drivers and management overlays separately; freeze input snapshot, scenario assumptions and as-of date. Measure error by horizon with exclusions disclosed. | Rebuilding the same forecast reproduces results; later actuals cannot leak into historic forecast evaluation. |
| FIN-COST-01 | Define cost pools, direct assignments, drivers, allocation sequence, rounding residual and unassigned costs. Label contribution and fully allocated margin. | ₹100,000 pool at 60:40 produces ₹60,000/₹40,000; zero driver holds run; segment totals equal management P&L. |
| FIN-COST-02 | Bridge price, volume, mix, rate, efficiency and other variance using approved formulas. Project accounting additionally needs contract budget, WIP, progress evidence and cost-to-complete approval. | Components equal total variance without double counting; unmapped costs stay visible; narrative distinguishes supported causes from hypotheses. |

### 3.10 Close, statements and management information

Accountable: Financial Controller; CFO certifies release. Dependencies: all active subledgers and contiguous reporting checkpoints. Deliverables: close calendar, account substantiation, signed close pack and board/management pack.

| ID | Item and required behavior | Acceptance evidence |
| --- | --- | --- |
| FIN-CLS-01 | Create an entity/period checklist with named owners, dependencies, deadlines and evidence. Cover bank, AP/AR, GRNI, inventory, assets, payroll, tax, accruals, FX and intercompany where active. | A task cannot complete without its required evidence; unsupported modules cannot be represented as reconciled. |
| FIN-CLS-02 | Require account substantiation: GL balance, schedule/subledger balance, reconciling items, age, owner and independent approval. Test completeness of expected sources and pending financial effects. | Zero-balanced but incomplete data fails close; pending rejected postings remain blockers; explained timing items remain visible. |
| FIN-CLS-03 | Run close under consistent book/report versions; prevent racing backdated posts. Persist trial balance, journal population, rule/mapping versions and certifications. | Concurrent close/post yields one valid ordered outcome; all exported reports use the same certified snapshot. |
| FIN-CLS-04 | Reopening a soft close withdraws affected certification. Hard-closed journals stay immutable; framework-required restatement uses controlled adjustment/reporting versions with comparative bridges and approval. | Original issued pack remains retrievable; replacement pack identifies superseded version and every changed comparative amount. |
| FIN-RPT-01 | Produce mapped balance sheet, P&L, cash-flow statement, equity movements and required notes for the approved framework. Distinguish preliminary, certified and unavailable results. | Opening cash plus net cash movement and applicable FX effect equals closing cash; noncash movements do not appear as bank flows. |
| FIN-RPT-02 | Publish KPI definitions, grain, sign, filters, period, source, owner and freshness. Define credit-sales basis for DSO and purchase basis for DPO; document any proxy. | Report and export agree; detail drills to original evidence; unavailable data never appears as zero; joins cannot duplicate sales. |
| FIN-RPT-03 | Management pack includes actual/budget/prior-period results, cash headroom, overdue AP/AR, working capital, debt/covenants, capex, forecast risks and corrective actions with owners/dates. | CFO can trace every material figure and distinguish committed, forecast and hypothetical amounts. |
| FIN-RPT-04 | **Context and run manifest.** Identify context and freeze source, mapping, hierarchy, perimeter, requirement, model, judgment and engine versions; retain effective and recorded times. | Replay an issued run exactly after later source and configuration changes; mixed-context inputs are rejected. |
| FIN-RPT-05 | **Recurring reporting inputs.** Accept external TBs, movements, schedules and evidence without ledger cut-over; retain source identity, units and versions. | Duplicate batches have no duplicate effect; incomplete/unbalanced loads and missing opening continuity are quarantined; source-to-load totals reconcile. |
| FIN-RPT-06 | **Applicability and content releases.** Resolve reviewed obligations and permitted elections by context; retain sources, dates, content rights and signed versions. | Unknown applicability and incompatible requirements block affected release; date-boundary and superseded-version cases select the expected content. |
| FIN-RPT-07 | **Disclosure preparation.** Maintain required disclosures, linked facts, narrative claims, evidence and independent review; distinguish zero, missing and not applicable. | A missing required schedule blocks release despite a balanced TB; statement/note/comparative ties pass and narrative claims resolve to evidence. |
| FIN-RPT-08 | **Reporting gaps and release gate.** Assign gaps with affected outputs, severity, owner, deadline and closure evidence; check the exact package version before release. | Unresolved blocking gaps and stale approvals prevent release; closing a task without required evidence is rejected; readiness counts reconcile to the obligation inventory. |
| FIN-RPT-09 | **Contribution lineage.** Retain versioned contribution edges for calculations, allocations and judgments; support upstream drill, downstream impact and permission-scoped traversal. | Every expected material output in an independent dependency fixture resolves to evidence; denied tenant/entity edges leak no facts through UI, export or AI. |
| FIN-RPT-10 | **Correction and reissue.** Invalidate dependent approvals after source, mapping, requirement, assumption or judgment changes; retain issued artifacts and build an explained replacement. | Late inventory correction finds all expected cells, notes, metrics and narratives; reissue requires renewed review, reconciles every delta and leaves unrelated branches unchanged. |
| FIN-RPT-11 | **OU/BU reporting.** Preserve source codes and dated hierarchies; distinguish attribution, approved allocations, unassigned amounts and management funding. | 60/30/10 direct/unassigned inventory reconciles to 100; an approved 70/30 allocation of 10 gives 67/33 with driver lineage; combining OU and BU totals is refused. |
| FIN-RPT-12 | **Basis bridges.** Keep statutory, group and management contexts separate with explicit adjustments, currency treatment and approved judgments. | Independently calculated dual-basis fixtures reconcile through the bridge; adjustments are applied once, source books remain unchanged and missing conversion inputs block release. |
| FIN-RPT-13 | **Reporting pilot qualification.** Define pilot perimeter, reviewed obligations, representative source packs, independent expected values and release owners before enabling the reporting slice. | Demonstrate FIN-RPT-04..11 together through correction and reissue; record replay, dependency coverage, reconciliation and evidence-retrieval results plus controller acceptance. |
| FIN-RPT-14 | **Filing and assurance records.** Pin output taxonomy, entry point, validation rules, package digest and authorized submission; retain receipts and amendments. Store signed assurance conclusions separately from management certification. | Invalid tagging or stale approval prevents submission; retries preserve submission identity and receipts; opinion changes require assurance authority. |
| FIN-RPT-15 | **Valuation and portfolio inputs.** Consume purpose-specific approved model results under Design §10.2; preserve rights, assumptions, timestamps, uncertainty, reviews and the bridge to carrying amounts. | Independent cases cover stale NAV, changed DCF assumptions, look-through double counting, restricted liquidity and client assets; each changed result identifies affected reporting approvals. |
| FIN-RPT-16 | **Jurisdiction and sector coverage.** Maintain reviewed coverage dossiers and compatible content releases for selected entity classes, licenses and unit regimes under Design §14.6. | Unsupported obligations remain visible; country or sector labels cannot activate unreviewed content; adoption, date, license and residency cases resolve to the expected coverage. |
| FIN-RPT-17 | **Reporting review view.** Monitor assigned gaps, freshness and reconciliations; analyse periods, contexts and scenarios; drill through contributions with filters and permissions preserved. | Dashboard and export use the same frozen run; missing data is explicit; OU/BU and context filters survive drill; access-restricted edges reveal no unauthorized details. |

FIN-RPT-04..17 extend Design sections 8.5–8.8. They do not replace FIN-RPT-01..03, FIN-CLS or FIN-GRP. Their current status, ownership and evidence are maintained in the requirements register (not published). FIN-RPT-04..11, 13 and 17 form the G1 reporting slice; FIN-RPT-15 is G3; FIN-RPT-12, 14 and 16 are G4. Valuation, treasury, private-finance and prudential calculations remain with their domain owners and enter reporting through versioned input contracts.

Cash-flow classification and treatment must follow the selected framework and effective reporting period. The IFRS Foundation's [IAS 7 overview](https://www.ifrs.org/issued-standards/list-of-standards/ias-7-statement-of-cash-flows/) describes operating, investing and financing categories. The operational 13-week forecast in FIN-CASH-05 is a separate deliverable.

### 3.11 Branches, intercompany and consolidation

Accountable: Group Controller. Dependencies: legal structure, ownership/control judgments, local close packs and group accounting policies. Deliverables: reciprocal balances, translation/elimination schedules, ownership register and consolidated pack.

| ID | Item and required behavior | Acceptance evidence |
| --- | --- | --- |
| FIN-GRP-01 | Distinguish transfers within one legal entity from transactions between entities. Track sending/receiving confirmations, in-transit amounts and reciprocal identifiers. | ₹10,000 sent versus ₹9,800 received leaves ₹200 explained/open; no plug entry hides the mismatch. |
| FIN-GRP-02 | Reconcile intercompany by counterparty, document, currency and period; changes in one entity do not authorize entries in another. Disputes have bilateral resolution and approvals. | Mismatched period/FX/tax is classified; both sides' local balances remain independently controlled. |
| FIN-GRP-03 | Define consolidation perimeter, ownership changes, control, NCI/associate treatment, mapping and rate types. Eliminate balances/transactions and unrealized profits in the consolidation layer. | Controlled multi-entity fixture reproduces group balances and NCI; local books are unchanged by eliminations. |
| FIN-GRP-04 | Tie group statements to local certified packs plus adjustments, translation and eliminations. Version every group close and subsequent correction. | Rerun on identical packs/rules reproduces the same group result; missing subsidiary pack prevents group certification. |

### 3.12 Migration, recovery and controlled operation

Accountable: Controller for balances; Engineering/Operations for execution. Dependencies: approved scope and G0 controls below. Deliverables: mapping inventory, rehearsed cutover, signed opening balances, restore evidence and financial incident runbook.

| ID | Item and required behavior | Acceptance evidence |
| --- | --- | --- |
| FIN-MIG-01 | Inventory source masters, balances, open items, tax, stock, assets, commitments and history. Map provenance and distinguish posted opening GL from subledger loading that must not repost it. | Source and target debit/credit totals, open items, quantities and asset schedules tie; suspense cannot be used to conceal mapping gaps. |
| FIN-MIG-02 | Rehearse cut-off, delta import, document numbering, bank coverage, authority switch and fallback. Run approved parallel period and compare process-level results. | Reimport makes no duplicates; all differences explained; named controller/CA signs the reconciliation and cutover decision. |
| FIN-MIG-03 | Separate pre-cutover rollback from post-cutover recovery; account for documents/payments already issued externally. Define who operates each system in fallback. | Rehearsal cannot issue duplicate invoices/payments; post-cutover transactions survive recovery and reconcile. |
| FIN-OPS-01 | Restore books, source evidence, keys, policies and workflow states together into an isolated environment; rebuild projections without repeating external actions. | Timed drill meets approved recovery targets and reproduces balances, open items, evidence and pending tasks, not merely a readable backup. |
| FIN-OPS-02 | Financial incidents identify affected entities, books, periods and possible loss/duplication. Containment, customer correction and reconciliation have named owners. | Incident closes only when the affected population is reconciled and financial corrections are approved. |
| FIN-OPS-03 | Enable each autonomous action only with approved scope, value limits, error measurements, reversal procedure and kill switch. Track exceptions and losses as well as classification accuracy. | Revocation blocks queued actions; erroneous matching/approval is visible even when journals remain balanced; human operating fallback is exercised. |

## 4. Worked accounting and control journeys

The following fixtures are minimum end-to-end UAT seeds. Production treatments require the selected policy and framework. Add tax, currency and period-boundary variants before releasing those features.

### UAT-01 — Partial procurement through payment

1. Approve PO: 100 units × ₹100 = ₹10,000. Reserve ₹10,000; no GL journal solely for the PO.
2. Accept 60 units: Dr Inventory ₹6,000 / Cr GRNI ₹6,000. On an accrual-cost budget basis, move ₹6,000 from outstanding commitment to received cost exposure; retain ₹4,000 unreceived commitment.
3. Approve invoice for 50 received units: Dr GRNI ₹5,000 / Cr AP ₹5,000. Do not consume the same budget exposure a second time. GRNI remains ₹1,000.
4. Pay ₹3,000 with confirmed settlement: Dr AP ₹3,000 / Cr Bank ₹3,000. Supplier open item remains ₹2,000; remaining GRNI is unaffected.
5. Submit duplicate invoice and payment callbacks: no additional liability or cash movement. Replay yields the same balances and source links.
6. Assert: inventory ₹6,000 before issues; GRNI ₹1,000 credit; AP ₹2,000 credit; bank reduced ₹3,000; unreceived PO ₹4,000. Liability and inventory figures reconcile despite partial receipt, billing and payment.

### UAT-02 — Advance billing and earned revenue

1. Under a fixture with an enforceable receivable, issue a ₹120,000 invoice for 12 equal future service months: Dr AR ₹120,000 / Cr Deferred revenue ₹120,000.
2. Receive full payment: Dr Bank ₹120,000 / Cr AR ₹120,000. Receipt alone earns no revenue.
3. Evidence one month of service: Dr Deferred revenue ₹10,000 / Cr Revenue ₹10,000.
4. Assert AR zero, bank increased ₹120,000, deferred revenue ₹110,000 and revenue ₹10,000. A replay must leave all four figures unchanged.

### UAT-03 — Bank timing item and close

1. Bank statement closing balance ₹100,000; book bank balance ₹90,000; approved issued-but-uncleared cheque ₹10,000.
2. Adjust statement balance by the outstanding cheque: ₹100,000 − ₹10,000 = ₹90,000. Reconciliation difference is zero; the outstanding item remains open and aged.
3. Add an unexplained ₹500 statement debit: reconciliation cannot certify until investigated and appropriately recorded or otherwise supported.
4. Reviewer signs source coverage, adjustments and report version. Later cheque clearance resolves the timing item without posting a second payment.

### UAT-04 — Failed payment and unknown outcome

1. Approve ₹25,000 for an open supplier item; export/submit one uniquely identified instruction.
2. Lose acknowledgement. Keep status unknown and prevent a new instruction for the same obligation pending inquiry.
3. Confirm settlement using the original reference: clear AP/cash once. Alternatively, confirm rejection: release reservation without falsely recording settlement.
4. Simulate a later return after settlement: create linked reversal/return entries under the approved policy, restore the payable and require a new authorized payment decision.

## 5. Delivery sequence and finance sign-off

These gates refine section 17; they are dependency gates, not a new promised calendar. Existing Phase 0–4 labels remain unless a scope decision explicitly changes them. A later-phase module may stay disabled; shared controls cannot be deferred while its transactions are enabled.

| Gate | Deliverables | Accountable approval | Exit evidence |
| --- | --- | --- | --- |
| G0 — Trustworthy posting | FIN-MDM, core FIN-GL, FIN-OPS; architecture findings F01–F08 and affected evidence/privilege gaps assessed | Controller + Security/Engineering owners | Authenticated/scoped access; no unauthorized, lost or duplicate effects; retained source; reconciled restore; current release-candidate tests. |
| G1 — Controlled pilot books | FIN-CASH-01/02/03, FIN-CLS/RPT foundations, FIN-RPT-04..11, 13 and 17, FIN-MIG as needed | Controller + pilot owner | Complete source import, exact reconciliation, repeatable reports and a supported end-to-end close for the pilot's restricted scope. |
| G2 — SME operating cycles | FIN-PRC/AP/REV/TAX/PAY, relevant INV/FA, PLAN/COST | Domain owners + Controller | UAT normal/exception cases; open-item and control-account ties; approved tax/accounting scope; one clean parallel close where migrating. |
| G3 — Planning and financial depth | Cash forecasts, debt, investments, FIN-RPT-15 and certified expanded reporting | Treasury + FP&A + Controller | Reproducible schedules, forecast lineage, usable cash controls and approved capability-specific outputs. |
| G4 — Group and external execution | FIN-GRP/LSE, FIN-RPT-12/14/16 and enabled bank execution, advanced framework packs | Group CFO + operational owners | Group golden books, settlement failure/recovery tests and current regulatory/partner readiness. |

**No sign-off by module name.** Each enabled FIN requirement must have a named person, delivery estimate, dependency, test result and evidence artifact. Finance approves the accounting and operation; engineering certifies implementation evidence; security/operations approve their respective controls. An outstanding gate-blocking failure keeps the affected capability disabled.

### 5.1 Requirement evidence register

Use one row per requirement in a version-controlled register. Populate actual assignments and references during planning; do not infer completion from this document.

**Implementation note (25 September 2026).** The register is kept in the private repository (not published) and enforced there by `pnpm register` in CI. It covers the G0 FIN requirements, UAT-COM and architecture findings F01–F18. Engineering evidence only: 23 rows verified by named passing tests on a recorded commit, 7 implemented, 2 proposed; every business owner is unassigned and every finance sign-off pending. The CI check rejects any finance approval or sign-off while the owner is unassigned.

| Requirement ID | Source section | Business owner | Delivery owner | Gate | Status | Code/config ref | UAT/test ID | Evidence artifact and tested commit | Finance sign-off | Deferral/expiry |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| FIN-AP-05 | Design 13.7, 13.10; this document 3.4 | Unassigned — AP/Treasury | Unassigned | G4 API execution; G2 manual control | Proposed | Not assessed | UAT-04 + UAT-COM | Not supplied | Pending | None |
| FIN-CLS-03 | Design 13.10, 16.8; this document 3.10 | Unassigned — Controller | Unassigned | G1 | Proposed | Not assessed | Concurrent close/post and report snapshot | Not supplied | Pending | None |

States: proposed → finance-approved → implemented → verified → operationally proven. Failed evidence changes status to blocked or failed; it cannot remain verified. “Operationally proven” requires observed operation/recovery evidence as appropriate, beyond test code existing. The sample rows are examples, not a populated delivery inventory.

## 6. Programme funding and benefits

Accountable: CFO and programme sponsor. The design's staffing assumptions and cost-per-entity KPI are insufficient to authorize investment. These requirements govern Kuber's delivery economics separately from customer accounting features.

| ID | Required detail | Approval / acceptance |
| --- | --- | --- |
| FIN-PGM-01 | Cost each gate: roles × person-days × loaded rate, cloud, environments, AI/OCR, data partners, assurance, migration, training, support and approved contingency. Separate one-off and recurring spend. | Sponsor/CFO approve assumptions and funding ceiling before gate starts; no invented amounts substitute for estimates. |
| FIN-PGM-02 | Monthly approved budget, actual spend, committed supplier costs, forecast to complete and cash timing. Forecast final cost = actual cost + remaining cost to complete, with commitments included once. | Variance above approved threshold triggers change decision with scope/time/cost impact and owner. |
| FIN-PGM-03 | Cost to serve by tenant/cohort: infrastructure, model/OCR usage, partner fees, support and onboarding. Track active-entity denominator, invoice revenue and collection separately. | Contribution margin uses attributable service costs; pilot/free users and one-off migration costs are disclosed separately. |
| FIN-PGM-04 | Benefits baseline: hours to close, review effort, exception volume, duplicate-payment losses, overdue collection and audit preparation time. Record measurement owner, baseline period, target and realization date. | Measured improvement uses comparable volumes/cohorts; claimed time savings do not become cash savings without a supported reduction/redeployment assumption. |
| FIN-PGM-05 | Stage funding based on control completion, adoption and service economics; document stop/rework/continue decision and remaining cash runway. | Product usage or model accuracy cannot waive a failed accounting control. |

## 7. Decisions required before this becomes an approved baseline

| Decision | Owner role | Required by | Concrete output |
| --- | --- | --- | --- |
| Initial segment, actual pilot processes and exclusions | Sponsor + CFO/Product | Planning baseline | One supported-scope sheet including prohibited/unavailable capabilities. |
| Legal entities, framework, currencies, registrations and fiscal calendar | Controller/CA | G0 setup | Signed entity/book configuration and applicability matrix. |
| Individual accountable owners and delivery team | Sponsor | Planning baseline | Named RACI and capacity allocation for each enabled FIN ID. |
| Delegation bands, single-owner exception and conflict rules | CFO/Controls owner | Before any approval workflow | Approved authority matrix with boundary tests. |
| Accounting treatments, tolerances, materiality and exception response times | Controller + domain owners | Before domain implementation approval | Versioned policies with worked fixtures and escalation clocks. |
| Tax/retention/regulatory rules and partner responsibilities | Tax/Legal owner | Before affected capability | Dated primary-source rule pack and approved service perimeter. |
| Close calendar, report set and recovery expectations | CFO + Operations | G1 | Agreed deadlines, snapshots and witnessed recovery criteria. |
| Delivery budget, pricing hypothesis and benefits targets | Sponsor + CFO | Gate funding | Costed baseline and benefit measures under FIN-PGM. |

## 8. Review boundaries and maintenance

This is a document validation and requirements expansion, not a new code audit, legal certification or production-readiness approval. The architecture assessment's findings remain open for this review unless linked remediation evidence says otherwise. Current tax rates, statutory deadlines and licensing claims in the original design have not been certified here; their verification is an explicit prerequisite for the affected rule pack.

Maintain architecture in the original design, finance process detail here, operational authority in the policy registry and completion evidence in the requirements register. If they conflict, record a decision and amend the affected documents before enabling the feature. This proposed companion must not silently replace an already approved tenant policy. The workspace README identifies the design as an export from Claude Docs; these local revisions must be reconciled with that external living copy by its owner before publication.

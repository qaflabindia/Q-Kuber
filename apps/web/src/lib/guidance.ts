/**
 * In-product guidance: the first-visit tour of each page, the screen tips, and the help centre,
 * all from one source (plain TypeScript, no SvelteKit imports, so the root test suite checks it:
 * tests/web-guidance.test.ts, and scripts/build-help.ts renders the same content to a standalone
 * HTML file).
 *
 * Targets are resolved in the browser against what is actually on the page: a CSS selector, or a tag
 * plus the visible text of the element. A target that is not there (a control the member's role does
 * not show, a page that is empty) makes the step a centred card, never an error, so guidance cannot
 * break a page and never points at something that is not on screen.
 *
 * Wording rule: say what the screen does and what the person can do next. Nothing here grants
 * authority; the core refuses what a role may not do whatever a tip says.
 */

/** A CSS selector, or `{ tag, text }`: elements of that tag whose visible text contains `text` (case-insensitive). */
export type Target = string | { tag: string; text: string };

export interface TourStep {
  title: string;
  body: string;
  /** Absent: a centred card. */
  target?: Target;
}
export interface TipRule { target: Target; tip: string }
export interface Task { q: string; a: string }

export interface PageGuide {
  id: string;
  title: string;
  /** Where the page lives (the help centre links here). */
  href: string;
  /** The help centre group. */
  group: string;
  /** Path prefixes that belong to this page; the longest wins. */
  match: string[];
  /** Who can use it, in words ("Everyone who can read the books", "Controller or Superuser"). */
  who: string;
  /** One sentence: what the page is for. */
  summary: string;
  steps: TourStep[];
  tips: TipRule[];
  tasks: Task[];
}

export const GROUPS = ["Getting started", "Workspace", "Books", "Cash & close", "Planning", "Reports", "Administration", "Outside the books"] as const;

const MAIN_H1 = "main h1";
const h2 = (text: string): Target => ({ tag: "h2", text });
const btn = (text: string): Target => ({ tag: "button", text });

/** Steps about the shell, shown on the first page a person ever opens. */
export const SHELL_STEPS: TourStep[] = [
  { title: "Welcome to Q-Kuber", body: "Q-Kuber keeps your books and does the routine work: it reads statements, proposes entries and posts the ones your policy allows. Anything bigger waits for a person. This short tour shows where things are; you can replay it from the Help centre." },
  { title: "The menu", target: "#nav", body: "Everything lives here, grouped by what you are doing. The menu shows only what your role can use. A number beside a page is work waiting for you there." },
  { title: "Ask or jump", target: ".capture-btn", body: "Press ⌘K (Ctrl+K on Windows) to jump to any page, or type a question or an instruction in plain words. Q-Kuber answers from your books and shows what it would change; it never posts on its own from chat." },
  { title: "Ledger check", target: ".integrity", body: "Every posted entry is chained to the one before it with a SHA-256 hash, and this is recomputed on each visit. 'Ledger verified' means nothing has been altered. If it cannot run, it says so and does not claim either way." },
  { title: "You", target: ".who", body: "Your name, role, book and workspace. Your role decides what you can approve. Sign out is just below." },
  { title: "Help is always here", target: "#help-link", body: "The Help centre explains every page, answers common questions and lets you replay any tour. Hover over a control for a screen tip." },
];

export const GUIDES: PageGuide[] = [
  {
    id: "valuations", title: "Valuation & Risk", href: "/valuations", group: "Workspace", match: ["/valuations"], who: "Finance preparers and reviewers",
    summary: "Value a company, its equity or a security by discounted cash flow, trading comparables or simulation, with verified evidence, an independent review and a recorded approval.",
    steps: [
      { title: "Premium", target: "main h1", body: "A premium licence enables new valuation work. Your role and book access still determine what you can read, prepare, run, review or approve." },
      { title: "Scope and evidence", body: "Record the company, valuation date, information cutoff and the precise interest being valued, then register each source with its SHA-256 fingerprint. Someone else verifies it." },
      { title: "Run", body: "Freeze the assumptions for a method, one per line, and execute. The same inputs always give the same result, with a sensitivity range and, for fair value, the hierarchy level and disclosures your framework requires." },
      { title: "Review and approve", body: "A reviewer who neither prepared nor ran the result accepts or challenges it; an approver releases it against the report fingerprint they saw. A later approved run supersedes the earlier one." },
    ],
    tips: [{ target: { tag: "button", text: "Approve and release" }, tip: "Releases the reviewed result as shown in its report. Nothing posts to the ledger; the report supports a normal journal." }],
    tasks: [
      { q: "Why can't I approve my own run?", a: "Whoever prepared or executed a run cannot review or approve it. Ask a colleague with review or approval rights." },
      { q: "Why is my fair value blocked?", a: "Reported fair values need every source verified and no illustrative (S1) or disputed (X1) evidence. The run lists the blockers." },
      { q: "What happens when Premium expires?", a: "New work stops after the renewal window. Authorized members can still read engagements, results and approved reports." },
    ],
  },
  {
    id: "signin", title: "Sign in", href: "/signin", group: "Getting started", match: ["/signin"], who: "Everyone",
    summary: "Sign in with a passkey: your device's fingerprint, face or screen lock, with no password to type or leak.",
    steps: [
      { title: "Sign in with a passkey", target: "form", body: "Q-Kuber uses passkeys (WebAuthn). Your device proves it is you; the private key never leaves it. Choose 'Sign in with a passkey' and approve with your fingerprint, face or screen lock." },
      { title: "New here?", target: { tag: "button", text: "New here" }, body: "Create an account with your Gmail or business email: you get a workspace of your own and become its Superuser. Where Q-Kuber can send mail, it first emails you a link, which tells you if you already have a workspace. To join a workspace that already exists, open the invitation link someone in it sends you." },
      { title: "Lost your device?", body: "Ask a workspace owner or admin for a recovery code. Add a second passkey from Members & access once you are in, so one lost device never locks you out." },
    ],
    tips: [
      { target: { tag: "button", text: "Sign in with a passkey" }, tip: "Your device asks for your fingerprint, face or screen lock." },
      { target: { tag: "button", text: "Continue without a passkey" }, tip: "Development only. Not available in a real workspace." },
    ],
    tasks: [
      { q: "I have no passkey yet.", a: "Choose 'New here? Create an account', enter your email and name, then approve on your device (if asked to check your email, open the link there first). No invitation is needed. To join someone else's workspace, open the invitation link they sent you." },
      { q: "Why no password?", a: "A passkey cannot be phished or reused on another site, and it is checked by the server on every sign-in. High-risk approvals are signed with the same passkey." },
    ],
  },
  {
    id: "setup", title: "Open your books", href: "/setup", group: "Getting started", match: ["/setup"], who: "A new workspace's owner",
    summary: "The one-time step that opens your first set of books and gives you a chart of accounts to start from.",
    steps: [
      { title: "Let's open your books", target: "h1", body: "Tell Q-Kuber what kind of books these are (a person, a freelancer, a company). Each kind starts with a sensible chart of accounts you can add to later." },
      { title: "Then bring in data", body: "After this, import a bank statement, scan a bill or record a transaction. Q-Kuber classifies what it can and asks about the rest." },
    ],
    tips: [],
    tasks: [{ q: "Can I change the type later?", a: "You can add accounts at any time. The chart you start with is a starting point, not a limit." }],
  },
  {
    id: "home", title: "Canvas", href: "/", group: "Workspace", match: [], who: "Everyone who can read the books",
    summary: "Your starting page: ask Q-Kuber anything about the books, and approve the plans waiting for you.",
    steps: [
      { title: "Ask in plain words", target: "main h1", body: "Type a question ('what did I spend on rent this quarter?') or an instruction ('pay Acme ₹40,000'). Q-Kuber shows its answer, and for anything that would change the books, a plan card." },
      { title: "Plans: simulate, then approve", target: h2("Waiting for your approval"), body: "Every change is a plan: the exact entries, the balances before and after, the checks, and the policy that governs it. What you approve is exactly what is posted. Larger amounts need a second person and a passkey signature." },
      { title: "Suggestions to start", target: "main button", body: "Not sure what to ask? These are common questions. Q-Kuber answers from your own books and tells you when it cannot." },
    ],
    tips: [
      { target: "main h1", tip: "Your Canvas. Ask Q-Kuber, or approve what is waiting." },
      { target: { tag: "button", text: "Approve" }, tip: "Posts exactly the entries shown on this card, and nothing else." },
      { target: { tag: "button", text: "Discard" }, tip: "Withdraws this plan. Nothing is posted." },
    ],
    tasks: [
      { q: "Can Q-Kuber post something just because I asked in chat?", a: "No. Chat can only prepare a plan. A person approves each plan on its card, and the copilot has no commit tool." },
      { q: "What does 'waiting for your approval' mean?", a: "A plan someone prepared that you are allowed to approve. If you prepared it yourself and it is above the approval limit, a different person has to approve it." },
    ],
  },
  {
    id: "record", title: "Record", href: "/record", group: "Workspace", match: ["/record"], who: "Staff, Controller, Superuser (anyone who can prepare plans)",
    summary: "Enter a voucher: a payment, receipt, journal, sale or purchase, checked before anything is posted.",
    steps: [
      { title: "Pick the kind of voucher", target: "main h1", body: "Payment, receipt, contra, journal, sales, purchase and their returns. The kind sets up sensible lines for you." },
      { title: "Enter the lines", target: "main form", body: "Each line is an account and an amount; debits and credits must balance to the paisa. 'Balance' fills the last line for you." },
      { title: "Check, then post", target: btn("Check voucher"), body: "'Check voucher' simulates it: you see the exact entries and balances. Then you post it, or send it for approval if it is above your limit." },
    ],
    tips: [
      { target: { tag: "button", text: "Check voucher" }, tip: "Dry run: shows exactly what would post. Nothing changes yet." },
      { target: { tag: "button", text: "Balance" }, tip: "Puts the amount that makes debits equal credits on this line." },
    ],
    tasks: [
      { q: "I made a mistake after posting.", a: "Posted entries stay immutable. If an administrator enables controlled posted edits, a Controller or Superuser can submit a reason and Q-Kuber records a reversal plus replacement; otherwise use the normal correction path." },
      { q: "How do I record a sales return?", a: "Choose the return voucher kind and select the original voucher it reverses." },
    ],
  },
  {
    id: "cfo", title: "CFO briefing", href: "/cfo", group: "Workspace", match: ["/cfo"], who: "Everyone who can read the books",
    summary: "A guided read of where the business stands and what needs a decision today: cash, unexplained amounts, scenarios, board readiness.",
    steps: [
      { title: "Where to focus today", target: "main h1", body: "Work down the four steps: understand cash, put an owner on unexplained amounts, test the next decision, and check the story before the board meeting." },
      { title: "Integrity first", target: btn("Check book integrity"), body: "Verifies the ledger chain and the balances before you rely on any number." },
      { title: "Test a decision", target: btn("Test scenario"), body: "What-if runs on a copy: it shows the effect on cash and ratios and never posts." },
    ],
    tips: [
      { target: { tag: "button", text: "Test scenario" }, tip: "A what-if. It never changes your books." },
      { target: { tag: "button", text: "Save owner" }, tip: "Records who is responsible for explaining this amount." },
    ],
    tasks: [{ q: "Where do the numbers come from?", a: "From the posted ledger, at the position shown. If a figure is pending or unavailable it says so; a blank is never a zero." }],
  },
  {
    id: "inbox", title: "Inbox", href: "/inbox", group: "Books", match: ["/inbox"], who: "Every person in the book",
    summary: "Everything that waits for you: plans you may approve, work Q-Kuber handed to your role, what waits for someone else, and what Q-Kuber remembers for you.",
    steps: [
      { title: "Approve what is yours to approve", target: "#for-you", body: "Only plans you may approve appear here. A plan Q-Kuber prepared for you is approved by someone else (second-person rule), so it waits under 'Waiting for someone else'." },
      { title: "Act on hand-offs", target: "#handoffs", body: "When work needs your role, Q-Kuber hands it to you with what it prepared. Mark it done or decline it with a note." },
      { title: "Check what Q-Kuber remembers", target: "#memory", body: "Your memory is private. Book memory applies to everyone once an approver confirms it. Forget anything that is wrong." },
    ],
    tips: [],
    tasks: [{ q: "Why can't I approve a plan Q-Kuber prepared for me?", a: "Work the agent prepares for a person is checked by another person, whatever the amount. In a one-person workspace you approve it yourself." }],
  },
  {
    id: "review", title: "Review", href: "/review", group: "Books", match: ["/review"], who: "Anyone who can decide drafts (Staff reviews; Controller, Superuser approve)",
    summary: "Entries Q-Kuber drafted but is not allowed to post on its own: check each one, correct it if needed, approve or reject.",
    steps: [
      { title: "Entries that need you", target: "main h1", body: "Q-Kuber drafts an entry for every statement line it can read. Those below its confidence, above its limit, or from a new counterparty land here for a person." },
      { title: "Check the account", target: "main", body: "Look at the proposed account and the evidence beside it. Changing the account and approving teaches Q-Kuber a rule, so the next one from the same counterparty is automatic." },
      { title: "Approve or reject", target: btn("Reject"), body: "Approve posts it. Reject ('not a transaction') discards it. Drafts above the approval limit need a signed approval." },
    ],
    tips: [
      { target: { tag: "button", text: "Reject" }, tip: "Discards this draft. Use it for lines that are not real transactions." },
      { target: { tag: "button", text: "Approve" }, tip: "Posts this entry. Approving a corrected account also teaches Q-Kuber a rule." },
    ],
    tasks: [
      { q: "Why is this one here and not auto-posted?", a: "Policy keeps it with a person: low confidence, an amount above the limit, a counterparty Q-Kuber has not seen, or the autonomy kill switch is on. The reason is shown on the entry." },
      { q: "What is Suspense?", a: "A holding account for lines Q-Kuber could not place. Clearing it is part of the period close." },
    ],
  },
  {
    id: "confirm", title: "Confirm", href: "/confirm", group: "Books", match: ["/confirm"], who: "Anyone who can ratify (Controller, Superuser)",
    summary: "Entries Q-Kuber posted automatically under policy, waiting for a person to ratify or correct them.",
    steps: [
      { title: "Posted, then ratified", target: "main h1", body: "For routine items, policy lets Q-Kuber post first and ask afterwards. They are already in the books; confirming them closes the loop." },
      { title: "Correct what is wrong", target: btn("Correct"), body: "A correction posts a reversing entry and a right one, linked to the original. It also lowers Q-Kuber's autonomy for that kind of item until it earns trust back." },
    ],
    tips: [{ target: { tag: "button", text: "Correct" }, tip: "Reverses the entry and posts a corrected one. The original stays in the history." }],
    tasks: [{ q: "Do I have to confirm every one?", a: "They are posted either way; confirming is how the policy keeps a person in the loop. Unconfirmed postings are shown as a count in the menu." }],
  },
  {
    id: "journals", title: "Day book", href: "/journals", group: "Books", match: ["/journals"], who: "Everyone who can read the books",
    summary: "Every posted entry by Day, Month, fiscal Quarter or Year, narrowed by any combination of filters, with saved views and a shareable link.",
    steps: [
      { title: "Every entry, newest first", target: "main h1", body: "The day book is the book of original entry. Open a row to see its lines, dimensions, original currency and who posted it." },
      { title: "Choose the period", target: "main .seg", body: "Day, Month, Quarter or Year (quarters and years follow your financial year), a custom range, or the period selected for reports. The arrows step to the previous or next one." },
      { title: "Search and filter", target: "main input", body: "Search narration, reference, memo, account, party or amount across the whole period. Filters add voucher type (cash, bank, journal…), status, account, party, amount range, currency, cost or profit centre and who recorded it." },
      { title: "Save and share", target: { tag: "button", text: "Views" }, body: "Save the current filters as a view for yourself or the team, or copy the link: it reproduces exactly this view. Export CSV downloads every matching line." },
    ],
    tips: [{ target: { tag: "button", text: "Clear all" }, tip: "Remove every filter and show the whole period." }],
    tasks: [{ q: "Can I edit an entry?", a: "Only when an administrator enables controlled posted edits. A Controller or Superuser must provide a reason; Q-Kuber keeps the original, reversal, replacement and audit fact." }],
  },
  {
    id: "ledger-account", title: "Account ledger", href: "/ledger", group: "Books", match: ["/ledger/"], who: "Everyone who can read the books",
    summary: "One account's movements with a running balance; open any line to see its journal.",
    steps: [
      { title: "One account in detail", target: "main h1", body: "Each line is a posted entry touching this account, with the running balance after it." },
    ],
    tips: [],
    tasks: [{ q: "A balance looks wrong.", a: "Open the lines that make it up. Each links to its journal, its source and its evidence record." }],
  },
  {
    id: "accounts", title: "Chart of accounts", href: "/accounts", group: "Books", match: ["/accounts"], who: "Everyone who can read the books; authorised account administrators can create accounts",
    summary: "Create posting accounts and arrange reporting groups in the chart of accounts.",
    steps: [{ title: "Choose an account type", target: "main h1", body: "Use a posting account for journal entries or a group to organise accounts for reporting." }],
    tips: [{ target: "main form", tip: "Check the account nature, parent group and required dimensions before submitting." }],
    tasks: [{ q: "Can I post to a group?", a: "No. Groups collect balances for reporting; journal lines must use a posting account." }],
  },
  {
    id: "ledger", title: "Ledger", href: "/ledger", group: "Books", match: ["/ledger"], who: "Everyone who can read the books",
    summary: "Your chart of accounts with balances, grouped by what they are: assets, liabilities, equity, income, expenses.",
    steps: [
      { title: "Your accounts", target: "main h1", body: "Accounts are grouped by nature. Select one to see every movement and its running balance." },
      { title: "Show empty", target: "main label", body: "Accounts with no balance are hidden by default; tick 'Show empty' to see the full chart." },
    ],
    tips: [],
    tasks: [{ q: "How do I add an account?", a: "Ask Q-Kuber ('add an account called Software subscriptions under expenses') and approve the plan, or use Record to add it while entering a voucher." }],
  },
  {
    id: "schedules", title: "Recurring entries", href: "/schedules", group: "Books", match: ["/schedules"], who: "Staff and above set up; a different person approves",
    summary: "Monthly journals that repeat and prepaid or accrued costs spread straight-line, each approved once and then posted by Q-Kuber every month.",
    steps: [
      { title: "Schedules", target: h2("Schedules in"), body: "Each schedule shows what it posts, how many months have posted and when the next one is due. Prepare its approval or cancellation as a plan." },
      { title: "Set up a schedule", target: h2("Set up a schedule"), body: "A recurring journal posts the same debit and credit each month, optionally reversed the next day. A prepaid or accrued cost is spread evenly over the months it covers." },
    ],
    tips: [{ target: { tag: "button", text: "Set up schedule" }, tip: "Nothing posts until someone other than you approves the schedule." }],
    tasks: [{ q: "Why did a month's entry not post?", a: "The period was locked, the account changed, or posting was halted. The entry stays on its date under Could not post until you fix the cause and run schedules again, or dismiss it." }],
  },
  {
    id: "parties", title: "Parties", href: "/parties", group: "Books", match: ["/parties"], who: "Everyone who can read; Staff and above can add",
    summary: "Customers, vendors and other counterparties: the people and companies you transact with.",
    steps: [
      { title: "Your counterparties", target: "main h1", body: "Q-Kuber matches statement lines to these, so a known party posts the right account without asking." },
      { title: "Add a party", target: h2("Add a party"), body: "Name, kind, and (for vendors) bank details. Changing a party's bank details is a maker-checker step: someone requests, a different person verifies out of band, and only then is payment released." },
      { title: "Bank-detail changes", target: h2("Bank-detail changes"), body: "Held changes appear here. Call the supplier on a number already on file, record how you confirmed it, then someone with release authority releases it with a passkey. Rejecting keeps the old account." },
    ],
    tips: [{ target: { tag: "button", text: "Add party" }, tip: "Creates the party. Bank detail changes need a second person to verify." }],
    tasks: [{ q: "Why can't I pay a vendor whose bank details just changed?", a: "A bank-detail change holds payments until a different person verifies it with the vendor out of band and releases it. This blocks the common invoice-fraud pattern." }],
  },
  {
    id: "import", title: "Import", href: "/import", group: "Books", match: ["/import"], who: "Anyone who can capture (Staff and above)",
    summary: "Bring in a bank statement. Q-Kuber reads the lines, proves the totals, skips duplicates and drafts entries.",
    steps: [
      { title: "Upload a statement", target: "main h1", body: "Choose a CSV from your bank. Q-Kuber keeps the original, reads each line once, and checks that opening plus movements equals closing." },
      { title: "Duplicates are safe", target: "main form", body: "The same file or overlapping periods never double-count: lines are identified by their content." },
      { title: "Then review", body: "Lines Q-Kuber can place become entries; the rest go to Review. Nothing is posted that policy does not allow." },
    ],
    tips: [{ target: { tag: "button", text: "Import" }, tip: "Reads the statement. Duplicates are skipped and totals are checked." }],
    tasks: [{ q: "I uploaded the wrong file.", a: "Entries it created are drafts or provisional until confirmed. Reject the drafts, or reverse anything already posted; the original file stays on record." }],
  },
  {
    id: "scan", title: "Scan", href: "/scan", group: "Books", match: ["/scan"], who: "Anyone who can capture; needs AI settings enabled by an admin",
    summary: "Photograph or upload a bill or invoice; Q-Kuber reads it into a draft purchase entry.",
    steps: [
      { title: "Scan a bill", target: "main h1", body: "Upload a photo or PDF. Q-Kuber reads the vendor, number, date, GST and lines, and drafts the entry for you to check." },
      { title: "A person decides", body: "A scan is only ever a draft in Review. If scanning is off, an admin must enable it and approve model processing in Admin settings." },
    ],
    tips: [{ target: { tag: "button", text: "Scan" }, tip: "Sends the document to the configured model. Needs admin approval." }],
    tasks: [{ q: "Is my document sent anywhere?", a: "Only if an admin has added a model key and recorded a processing approval. Until then nothing leaves Q-Kuber." }],
  },
  {
    id: "payables", title: "Payables", href: "/payables", group: "Cash & close", match: ["/payables"], who: "Everyone who can read; Staff and Treasurer prepare; a second person approves payments",
    summary: "Supplier bills from the ledger, aged by due date, with disputes, holds and statements; payments in approved batches.",
    steps: [
      { title: "Ageing", target: "main h1", body: "Every bill with what is still open after part-payments, by due date. Disputed and held amounts stay in the buckets and are shown again on their own." },
      { title: "Pay suppliers", target: btn("Prepare payment batch"), body: "Q-Kuber proposes bills due by the date, MSME suppliers first. A person other than the preparer approves; the amounts are then reserved so no second batch can pay them." },
      { title: "Track each payment", target: "main h3", body: "Export the bank file, record that you submitted it, then the bank's answer: accepted, rejected, or no answer at all. A bill is settled only when the bank statement shows the payment, and a returned payment reopens what is owed." },
    ],
    tips: [{ target: { tag: "button", text: "Prepare payment batch" }, tip: "Proposes payments within the free bank balance. Nothing is paid until the bank statement shows it." }],
    tasks: [{ q: "A supplier changed their bank account after I approved.", a: "The batch can no longer be exported or accepted. Void it (if it was never sent) and propose again once the new details are verified and released." },
      { q: "The bank portal timed out after I uploaded the file. Can I upload it again?", a: "No. Mark the outcome unknown, then ask the bank what happened to the original upload reference. Only if the bank has no record can the file be exported again (marked as a re-export) and sent." },
      { q: "The bank accepted the batch. Why are the bills still open?", a: "Acceptance is not payment. The bills are settled once the bank statement shows the money leaving; import the statement, then settle the batch." }],
  },
  {
    id: "receivables", title: "Receivables", href: "/receivables", group: "Cash & close", match: ["/receivables"], who: "Everyone who can read; Treasurer sends reminders; Controller approves write-offs",
    summary: "Customer invoices from the ledger, aged by due date; receipts allocated invoice by invoice; collections, write-offs and the credit-loss allowance.",
    steps: [
      { title: "Ageing", target: "main h1", body: "Every invoice with what is open, by due date, with disputes and unapplied cash shown separately." },
      { title: "Receipts", target: btn("Prepare receipt"), body: "Allocate a receipt to named invoices. A short payment clears an invoice only with a supported difference such as TDS; otherwise the residual stays open." },
    ],
    tips: [{ target: { tag: "button", text: "Prepare receipt" }, tip: "What is not allocated is held as unapplied cash until someone finds what it pays." }],
    tasks: [{ q: "The customer paid ₹9,800 against ₹10,000.", a: "Allocate ₹9,800. If they deducted TDS, enter ₹200 as a TDS difference with the certificate; otherwise ₹200 stays open on the invoice." }],
  },
  {
    id: "assets", title: "Fixed assets", href: "/assets", group: "Books", match: ["/assets"], who: "Everyone who can read; Staff register and prepare; a second person approves capitalisation, impairment, estimates and disposals",
    summary: "The fixed asset register with each asset's capex authorisation, custodian and location; depreciation, impairment, changes in estimate and disposals; agreed to the ledger.",
    steps: [
      { title: "Register", target: btn("Register"), body: "Register the asset (or a component of one) with its useful life, residual value and method. Post its purchase with the dimension asset = its id, to CWIP while it is being built." },
      { title: "Depreciation", target: btn("Run depreciation"), body: "Depreciates every asset in use month by month up to the month you choose. Work in progress waits until a second person approves it as available for use." },
    ],
    tips: [{ target: { tag: "button", text: "Run depreciation" }, tip: "A month already depreciated is never charged again." }],
    tasks: [
      { q: "We sold an asset.", a: "Run depreciation to the month before, then Dispose with the proceeds. The cost, depreciation and impairment come off and the gain or loss is posted." },
      { q: "The register and the ledger differ.", a: "The tie shows costs on asset accounts posted without an asset id. Re-post them with the asset dimension." },
    ],
  },
  {
    id: "stock", title: "Stock", href: "/stock", group: "Books", match: ["/stock"], who: "Everyone who can read; Staff keep items and locations, transfer and count, and prepare movements; a second person approves count differences and write-downs",
    summary: "Stock by item, location and batch, valued at FIFO or weighted-average cost, tied to the inventory accounts; counts, net realisable value and recosting after backdated movements.",
    steps: [
      { title: "Receive", target: btn("Prepare receipt"), body: "Goods come in at their cost, credited to goods received not invoiced until the bill arrives (or to the supplier). Goods held for someone else are counted, not valued." },
      { title: "Count", target: btn("Record count"), body: "Record what was counted with its evidence. The difference is posted once, at cost, approved by someone other than the preparer." },
      { title: "Make finished goods", target: btn("Prepare production"), body: "Set a bill of materials for the finished good (components, by-products and conversion cost for a batch). Production consumes the components at cost, absorbs conversion and puts the finished goods into stock at the total; a second person approves it." },
    ],
    tips: [{ target: { tag: "button", text: "Transfer" }, tip: "A transfer moves quantity between locations; it never changes inventory value or profit." }],
    tasks: [
      { q: "A receipt was entered late, before issues already costed.", a: "Record it with its real date. The stock page shows the movements now posted at the wrong cost; Recost posts the differences in the open period." },
      { q: "Selling prices have fallen below cost.", a: "Write the item down to net realisable value with the basis. If prices recover, the write-down is released (except under US GAAP)." },
    ],
  },
  {
    id: "funds", title: "Funds", href: "/funds", group: "Books", match: ["/funds"], who: "Everyone who can read; Staff set up funds and issue donation receipts, and prepare transfers and grant recognition; a second person approves them",
    summary: "Each fund's balance from the ledger, restricted and endowment money kept to its terms, grants recognised as their conditions are met, and donation receipts numbered without gaps.",
    steps: [
      { title: "Set up a fund", target: btn("Save fund"), body: "Name the fund, its kind, donor, purpose and period, and the only bank accounts it may use if the money is foreign or ring-fenced. Tag journal lines with fund=code; lines with no fund belong to the general fund." },
      { title: "Release or move money", target: btn("Prepare transfer"), body: "Money leaves a restricted fund with the donor's release or proof the purpose was met; an endowment keeps its corpus. Someone other than the preparer approves." },
      { title: "Receipt donations", target: btn("Issue receipt"), body: "Each receipt is tied to the journal that recorded the money and numbered in sequence for the year. Cash over ₹2,000 and gifts in kind get no 80G deduction." },
    ],
    tips: [{ target: { tag: "button", text: "Prepare recognition" }, tip: "A grant with conditions stays a liability until they are met; recognise it then, with the evidence." }],
    tasks: [
      { q: "A restricted fund shows as overspent.", a: "Either recharge the spending to the right fund, or transfer from the general fund with the board's approval as the reason." },
      { q: "A receipt went out with a mistake.", a: "Cancel it with the reason and issue a new one. The cancelled number stays in the series, so there is never a gap." },
    ],
  },
  {
    id: "tax", title: "Tax", href: "/tax", group: "Cash & close", match: ["/tax"], who: "Everyone who can read; Staff prepare; Controller reviews rules and returns; Treasurer deposits TDS",
    summary: "GST and TDS from the books: reviewed rules with effective dates, input credit reconciled to GSTR-2B, TDS deducted and deposited with challans, and returns tracked to acknowledgement.",
    steps: [
      { title: "Rules", target: btn("Propose the starter rules"), body: "Every rate and threshold is a rule with a source and an effective period. A person other than the one who entered it approves it; until then nothing is computed." },
      { title: "GSTR-2B", target: btn("Import"), body: "Paste the month's GSTR-2B. Each purchase invoice gets a status (matched, amount differs, not in 2B, other period, duplicate, ineligible) and only agreed, eligible credit is claimable." },
      { title: "Returns", target: btn("Prepare from the books"), body: "A return is prepared from the ledger, reviewed by someone else, submitted, and filed only when the acknowledgement is recorded." },
    ],
    tips: [{ target: { tag: "button", text: "Prepare deduction" }, tip: "TDS is taken at bill or advance, whichever is first, and never twice." }],
    tasks: [
      { q: "The portal rejected our return.", a: "Record the rejection with the portal's reason. The return stays unfiled, a case opens, and you prepare a new version once it is fixed." },
      { q: "The supplier is still unpaid after 180 days.", a: "Reverse the input credit on that bill (r.37). When you pay them, re-avail it for what was paid." },
    ],
  },
  {
    id: "quantum", title: "Quantum payment run", href: "/quantum", group: "Cash & close", match: ["/quantum"], who: "Premium. Everyone who can read sees the comparison; preparing a payment batch needs the same permission as on Payables",
    summary: "Compares the usual pay order with the best set of bills for the cash free in a bank account: MSME bills first, then bills whose input credit is at risk, then the rest. The search is exact and runs on ordinary computers; no quantum hardware is used.",
    steps: [
      { title: "Cash and date", target: "main h1", body: "Choose the bank account and the payment date. The cash shown is what a payment proposal may spend: after approved batches, restricted cash and uncleared payments." },
      { title: "Compare", target: "main h1", body: "Read both columns. The best set can pay a newer bill and leave an older one, because it fits the cash better. Each bill shows which side pays it." },
      { title: "Prepare", target: "main h1", body: "Prepare the best set as a payment batch. Another person approves it, as on Payables. Nothing is paid or posted from this screen." },
    ],
    tips: [],
    tasks: [
      { q: "Cash is short and not every bill can be paid this week.", a: "Choose the bank account and date. Read what the best set pays and what waits, then prepare it for a second person to approve." },
    ],
  },
  {
    id: "cash", title: "Cash & forecast", href: "/cash", group: "Cash & close", match: ["/cash"], who: "Everyone who can read; Treasurer and Superuser record restrictions, facilities, policy and forecast assumptions",
    summary: "Today's cash by account (ledger, bank, uncleared items, restricted and already committed cash) and a 13-week forecast built from open receivables, payables and TDS due, with your assumptions named and owned.",
    steps: [
      { title: "Position", target: btn("Restrict"), body: "Usable cash is the bank balance less uncleared payments, restricted cash and approved payment batches. A stale statement is flagged and limits what a payment proposal may spend." },
      { title: "Forecast", target: btn("Add assumption"), body: "Each week opens with the last week's close. Receipts and payments come from open invoices and bills by expected date and probability; add payroll, rent or tax as assumptions with an owner." },
    ],
    tips: [{ target: { tag: "button", text: "Add assumption" }, tip: "A one-off assumption leaves the forecast when you mark it realised against its journal." },
      { target: { tag: "button", text: "Add to forecast" }, tip: "Suggested from payment messages the bank has confirmed. Adding one projects it; nothing is posted." }],
    tasks: [
      { q: "Rent goes out on the 5th every month and I share the PhonePe message each time.", a: "Once three of those messages have been confirmed by bank statements (same payee, same amount, a steady day), Recurring payments seen in your messages offers it. Add to forecast makes it a monthly assumption from the next date; Dismiss with a reason and it is not suggested again. The same list is on the iPhone's Capture tab." },
      { q: "A big customer will pay three weeks late.", a: "Set the expected date on that receivable. The forecast moves the receipt and shows the first week that falls below your minimum cash, with the gap." },
      { q: "Part of the balance is a fixed deposit under lien.", a: "Restrict that amount on the account with the reason. It stays in the ledger but leaves usable cash and payment limits." },
    ],
  },
  {
    id: "budgets", title: "Budgets", href: "/budgets", group: "Planning", match: ["/budgets"], who: "Everyone who can read; Staff prepare versions and request spending; a Controller or Superuser approves, overrides and ratifies",
    summary: "The approved budget against the ledger: actual, committed, requested and available by line. Forecasts and scenarios sit beside it; revisions keep the original.",
    steps: [
      { title: "Prepare", target: btn("Submit for approval"), body: "Paste the lines (account, segment, month, amount, owner, driver). A person other than you approves; until then nothing can be spent against it." },
      { title: "Request", target: btn("Request"), body: "A request reserves its amount at once, so two requests can never both use the same budget. Once approved it is a commitment until the bill is posted with the dimension commitment = its id." },
    ],
    tips: [{ target: { tag: "button", text: "Request" }, tip: "Over a hard limit you either use your override authority with a reason, or raise an emergency to be ratified by a date." }],
    tasks: [
      { q: "A purchase order of ₹60,000 has been billed ₹20,000 so far.", a: "Post the bill with commitment = the request id. ₹40,000 stays committed and the rest of the budget is available." },
      { q: "We need to change the budget mid-year.", a: "Prepare a revision of the approved budget. Once approved it is in force; the original stays as the baseline." },
    ],
  },
  {
    id: "allocations", title: "Cost allocation", href: "/allocations", group: "Planning", match: ["/allocations"], who: "Everyone who can read; Staff set rules and prepare runs; a Controller or Superuser approves a run",
    summary: "Share cost pools out to segments by drivers in sequence, and see contribution and fully allocated margin by segment, both agreeing to the ledger's profit.",
    steps: [
      { title: "Rules", target: btn("Save rule"), body: "A pool is the period's costs carrying a source segment (or none). Drivers say how it is shared; a later rule can share what an earlier one allocated into its source." },
      { title: "Run", target: btn("Approve"), body: "A run is frozen on the ledger it was prepared from. A driver that adds up to zero holds the run, and a run is approved by someone else." },
    ],
    tips: [{ target: { tag: "button", text: "Save rule" }, tip: "Costs with no segment stay visible as Unassigned until a rule shares them." }],
    tasks: [{ q: "Head office costs ₹1,00,000 split 60:40 between two units.", a: "Add a rule with the head office as the pool and drivers UNIT1:60, UNIT2:40, prepare the month's run and have it approved." }],
  },
  {
    id: "fx-rates", title: "Exchange rates", href: "/fx-rates", group: "Cash & close", match: ["/fx-rates"], who: "Everyone who can read; Staff and the Treasurer record and import rates; the Treasurer, Controller or Superuser approve them, never their own",
    summary: "The exchange rates table every foreign-currency transaction takes its rate from: spot, month-end closing and monthly average rates by date, with source and approval, the gaps still to fill, and each book's functional and reporting currency.",
    steps: [
      { title: "Bring rates in", target: btn("Record rate"), body: "Type a rate with its source, import a CSV or ECB file, or fetch the ECB reference rates. Rates from a trusted feed are approved as they arrive; the rest wait for a second person." },
      { title: "Approve", target: btn("Approve ticked rates"), body: "A rate is used only once approved, and never by the person who recorded it. A corrected rate replaces the old one for new entries; posted entries keep the rate they carry." },
      { title: "Fill the gaps", target: "main h1", body: "Days with no spot rate, month ends with no closing rate and months with no average are listed for every pair the books use. A posting that needs a missing rate is refused until it is added." },
    ],
    tips: [{ target: { tag: "button", text: "Change reporting currency" }, tip: "From a date after the last closed period, every new line also carries its amount in the new reporting currency at the table's rate." }],
    tasks: [
      { q: "A posting was refused for a missing rate.", a: "Record the rate for that date (or have the pending one approved) and post again. A spot rate up to the policy's age is used over weekends and holidays." },
      { q: "We have no rate between two currencies.", a: "Q-Kuber crosses through the policy's pivot currencies (USD, EUR) when both legs are in the table, and keeps both rates' ids on the line." },
    ],
  },
  {
    id: "loans", title: "Borrowings", href: "/loans", group: "Cash & close", match: ["/loans"], who: "Everyone who can read; the Treasurer sets up loans, rate resets and covenants and prepares drawdowns, repayments, accruals and covenant tests; a second person approves them",
    summary: "Each loan from its lender contract: opening principal plus drawdowns less repayments equals closing, interest accrued separately at the rate in force, the part due within twelve months, and every covenant tested on its contractual definition with an owned action for a breach.",
    steps: [
      { title: "Set up the loan", target: btn("Save loan"), body: "Enter the sanction: lender, limit, dates, rate and day count, repayment pattern, security and covenants. Every posting carries the dimension loan=its code." },
      { title: "Draw, accrue, repay", target: btn("Prepare drawdown"), body: "Drawdowns are checked against the limit, interest is accrued on each day's balance at the rate in force, and a repayment splits principal from interest. Someone other than the preparer approves each one." },
      { title: "Test covenants", target: btn("Prepare covenant tests"), body: "Each test date's value, threshold and headroom are recorded. A breach, or a test that cannot be computed, opens an action for the covenant's owner, due at the end of the cure period." },
    ],
    tips: [{ target: { tag: "button", text: "Prepare reclassification" }, tip: "At each balance sheet date, move the principal due within twelve months to current maturities so the balance sheet splits it correctly." }],
    tasks: [
      { q: "The bank reset the floating rate.", a: "Accrue interest up to the day before the reset, then record the reset with the lender's letter as the reason. Later accruals use the new rate." },
      { q: "DSCR fell below the covenant.", a: "Test covenants opens an action for its owner. Close it as cured with the evidence, or as waived with the lender's waiver letter." },
    ],
  },
  {
    id: "sales", title: "Sales", href: "/sales", group: "Cash & close", match: ["/sales"], who: "Everyone who can read; Staff and the Treasurer keep the GST settings, prepare invoices, credit notes and cancellations and record IRNs; a second person approves each invoice, note and cancellation",
    summary: "GST tax invoices numbered without gaps in each financial year: CGST and SGST within the state, IGST between states, exports and SEZ supplies with or under a letter of undertaking. Stock items leave stock at cost on the same journal; credit notes and cancellations bring them back. The GST summary of the period ties to the output tax accounts; margin by item is net of returns.",
    steps: [
      { title: "GST settings", target: btn("Save settings"), body: "The business's GSTIN and state, the invoice and credit note prefixes (numbers look like INV/26-27/0001), whether e-invoicing applies, and the HSN digits your turnover requires." },
      { title: "Invoice", target: btn("Prepare invoice"), body: "Pick the customer; their GSTIN gives the place of supply unless goods are delivered elsewhere. Each line has HSN or SAC, quantity, price, discount and GST rate; stock lines name the location they leave from." },
      { title: "Credit note or cancel", target: btn("Prepare credit note"), body: "Returns bring goods back at the cost they left at and reverse tax at the invoice's split. A whole invoice with nothing received against it can be cancelled; its number stays, marked cancelled." },
    ],
    tips: [{ target: { tag: "button", text: "Record IRN" }, tip: "When e-invoicing applies, a B2B document stays IRN pending until the IRN and acknowledgement from the IRP are recorded." }],
    tasks: [
      { q: "Two people prepared invoices at the same time.", a: "Only one can take the next number. The other is refused at approval and prepared again with the following number, so no number is skipped or repeated." },
      { q: "The customer paid before the credit note.", a: "The credit note settles what is open on the invoice; the rest stays as credit on the customer's account, to refund or adjust against the next invoice." },
    ],
  },
  {
    id: "purchasing", title: "Purchasing", href: "/purchasing", group: "Cash & close", match: ["/purchasing"], who: "Everyone who can read; Staff and the Treasurer raise orders and prepare receipts, invoice matches and returns; the Controller approves orders; a second person approves each receipt, match, release and return",
    summary: "Purchase orders with quantities kept per line (ordered, received, accepted, rejected, returned, billed, cancelled), goods receipts into GRNI, supplier invoices matched three ways with held portions kept apart, and returns linked to the receipt, the invoice and the supplier's credit note.",
    steps: [
      { title: "Raise and approve the order", target: btn("Save order"), body: "Lines are stock items at a location, or non-stock purchases to an account, with price, GST rate and the tolerance for price and over-receipt. Someone other than the preparer approves it." },
      { title: "Receive and match", target: btn("Prepare receipt"), body: "Record what arrived, what was accepted and what was rejected. Match the supplier's invoice per line: anything outside tolerance is held, unposted, until released or approved with a reason." },
      { title: "Return", target: btn("Prepare return"), body: "Returns take the oldest receipts first and never consumed stock. What was not billed clears GRNI; what was billed becomes a debit note, and the supplier's credit note is recorded against it." },
    ],
    tips: [{ target: { tag: "button", text: "Prepare match" }, tip: "Give a reason on a line outside tolerance only once it is agreed; the difference then posts to the line's variance account." }],
    tasks: [
      { q: "Part of a supplier invoice was held.", a: "Its price, tax or freight was outside the order's tolerance. Release it with the reason once agreed; meanwhile the held quantity cannot be billed on another invoice." },
    ],
  },
  {
    id: "investments", title: "Investments", href: "/investments", group: "Cash & close", match: ["/investments"], who: "Everyone who can read; the Treasurer sets up instruments, records prices and reconciles custodian statements, and prepares purchases, sales, income and revaluations; a second person approves them",
    summary: "Holdings by instrument and lot with classification, holder and custodian; sales that consume lots once; prices with source and time, flagged when stale; realised gains, income and fair value changes kept apart; custodian statements reconciled.",
    steps: [
      { title: "Add the instrument", target: btn("Save instrument"), body: "Name, ISIN, kind and how it is measured (fair value through profit or loss or OCI, amortised cost, or AS 13 cost models), whether it is current, who holds it and where." },
      { title: "Buy and sell", target: btn("Prepare purchase"), body: "Each purchase is a lot. A sale takes the oldest lots first unless you tick the lots to sell; a lot is never consumed twice. Someone other than the preparer approves." },
      { title: "Price and revalue", target: btn("Prepare revaluation"), body: "Record each price with its source. A revaluation uses the latest price on or before the date; a missing price blocks it and a stale one is flagged." },
    ],
    tips: [{ target: { tag: "button", text: "Reconcile" }, tip: "Paste the custodian's holding statement each month: every difference in units or value is listed, including holdings the books do not know." }],
    tasks: [
      { q: "The demat statement shows units we do not have.", a: "Reconcile it: the line shows the difference. Record the missing purchase or corporate action, then reconcile again." },
      { q: "A mutual fund NAV is a week old at month end.", a: "The revaluation flags it as stale. Record the month-end NAV with its source and prepare the revaluation again." },
    ],
  },
  {
    id: "analysis", title: "Forecasts and variance", href: "/analysis", group: "Planning", match: ["/analysis"], who: "Everyone who can read; Staff and the FP&A team build forecasts, bridge models and runs; a Controller approves models and forecasts",
    summary: "Forecasts built from drivers with overlays kept apart and the ledger snapshot frozen; their accuracy by horizon with exclusions disclosed; and variance bridges from budget to actual by volume, mix, price, rate, efficiency and other.",
    steps: [
      { title: "Build a forecast", target: btn("Build forecast"), body: "Choose a driver for each account (run rate, growth, last year's month, or a fixed amount) and add overlays with their reasons. The ledger to the as-of date is frozen with it." },
      { title: "Check accuracy", target: btn("Evaluate"), body: "Pick a date: each forecast's months that have ended are compared with the actuals dated by then, by how many months ahead they were forecast. Exclusions and missing actuals are listed." },
      { title: "Bridge the variance", target: btn("Run bridge"), body: "Run an approved model with the budget and actual quantities. Components add up to the total, and accounts the model does not map stay visible." },
    ],
    tips: [{ target: { tag: "button", text: "Add explanation" }, tip: "A cause with evidence is shown as supported; without evidence it stays a hypothesis." }],
    tasks: [
      { q: "Was the overlay worth it?", a: "Compare the weighted error with and without overlays (Drivers alone) for the same horizon." },
      { q: "Revenue is down but volume is up.", a: "Run the bridge: the price and mix components show whether lower prices or a shift to cheaper products did it." },
    ],
  },
  {
    id: "bank", title: "Bank", href: "/bank", group: "Cash & close", match: ["/bank"], who: "Everyone who can read; Treasurer, Controller, Superuser certify",
    summary: "Reconcile the bank statement with the books, with timing items identified, and certify the result.",
    steps: [
      { title: "Bank reconciliation", target: "main h1", body: "Statement against books at a date, with each timing item (a cheque not yet cleared) listed by name and age." },
      { title: "Certify", target: btn("Prepare certification"), body: "A reviewer other than the preparer certifies. The certificate ties the statement, the books and the timing items together." },
    ],
    tips: [{ target: { tag: "button", text: "Prepare certification" }, tip: "Prepares the reconciliation for a reviewer to certify." }],
    tasks: [{ q: "The difference is zero but I have unpresented cheques.", a: "Zero difference and no outstanding items are different statements. Q-Kuber lists the timing items individually so the difference is explained, not hidden." }],
  },
  {
    id: "close", title: "Period close", href: "/close", group: "Cash & close", match: ["/close"], who: "Controller prepares; Superuser certifies",
    summary: "Close a month: work the checklist, substantiate accounts, check completeness, then certify and lock.",
    steps: [
      { title: "The month's checklist", target: h2("Checklist"), body: "Each task has an owner and a deadline. Overdue tasks show as a number in the menu." },
      { title: "Substantiate accounts", target: h2("Account substantiation"), body: "Each balance sheet account is tied to evidence: a reconciliation, a schedule, a roll-forward." },
      { title: "Certify, then it is locked", target: h2("Certified closes"), body: "Certifying records exactly what was true at close and locks the period. Reopening is a separate, signed, reasoned step, and a restatement keeps the original on record." },
    ],
    tips: [
      { target: { tag: "button", text: "Prepare for approval" }, tip: "Prepares the close for a Superuser to certify with a passkey signature." },
      { target: { tag: "button", text: "Prepare reopen" }, tip: "Reopening a certified period is exceptional, reasoned and signed." },
    ],
    tasks: [{ q: "Why can't I certify my own close?", a: "Maker-checker: the person who prepares a close cannot be the one who certifies it." }],
  },
  {
    id: "statements", title: "Statements", href: "/statements", group: "Reports", match: ["/statements"], who: "Everyone who can read the books",
    summary: "The financial statements and key metrics for a period, as certified snapshots where they exist.",
    steps: [
      { title: "Financial statements", target: "main h1", body: "Profit and loss, balance sheet and the rest, for the period you choose. Press 'Update' after changing the dates." },
      { title: "Key metrics", target: h2("Key metrics"), body: "Margins, current and quick ratio, cash runway, DSO and DPO, each with a definition. Select a metric to see what it is made of." },
    ],
    tips: [{ target: { tag: "button", text: "Update" }, tip: "Recalculates for the dates above." }],
    tasks: [
      { q: "What does 'certified' mean on a statement?", a: "It was frozen at a point in the ledger and signed off; Q-Kuber can recompute it from the ledger and compare." },
      { q: "Can I download these?", a: "Yes. Use the export on the page to take them as a file." },
    ],
  },
  {
    id: "group", title: "Group consolidation", href: "/reports/group", group: "Reports", match: ["/reports/group"], who: "Group controllers and approvers",
    summary: "Check intercompany matching, run the consolidation and certify the group close for a period end.",
    steps: [
      { title: "Choose the group and period", target: "main h1", body: "Pick the group and the period end, then press 'Show'." },
      { title: "Run for the period", target: h2("Run for"), body: "Check intercompany matching first. Then prepare the consolidation run and, once every entity's pack is certified, the certified close. A person approves each plan." },
      { title: "Disputes", target: h2("Intercompany disputes"), body: "When two entities disagree on an intercompany amount, each side's approver records the amount they agree. Differences are never plugged." },
    ],
    tips: [{ target: { tag: "button", text: "Reproduce" }, tip: "Recomputes a certified close from the same packs, register and rules and compares the result." }],
    tasks: [
      { q: "Does consolidation change the subsidiaries' books?", a: "No. Eliminations post only to the group's consolidation book." },
      { q: "Why can't I certify the close?", a: "Every entity in the perimeter needs a certified pack, and the active run must have been computed from exactly those packs." },
    ],
  },
  {
    id: "report-runs", title: "Report runs", href: "/reports/runs", group: "Reports", match: ["/reports/runs"], who: "Preparers, reviewers and issuers of reports",
    summary: "Freeze the financial statements for a purpose, have someone else review and issue them, and reissue with a reason when later entries change them.",
    steps: [
      { title: "Prepare a run", target: h2("Prepare a run"), body: "Choose the period and purpose. Q-Kuber freezes the statements at the current ledger position and records the mapping and engine it used." },
      { title: "Review and issue", target: "main h1", body: "Someone other than the preparer reviews the checks and gaps; someone other than the preparer issues it. Issuing replays the run first." },
      { title: "Stale runs", target: "main h1", body: "When entries are posted into an issued run's period, it shows as stale. 'Show what changed' lists each changed figure and the entries behind it." },
    ],
    tips: [
      { target: { tag: "button", text: "Replay" }, tip: "Recomputes the run from its pinned ledger position and mapping and compares the result." },
      { target: { tag: "button", text: "Prepare reissue" }, tip: "A new version with the reason and a bridge from the original; the original is kept." },
    ],
    tasks: [
      { q: "Why can't I review my own run?", a: "Maker-checker: the preparer cannot review or issue the run they prepared." },
      { q: "What happens to the original when I reissue?", a: "It stays issued until the reissue is reviewed and issued; then it is marked superseded and kept, unchanged." },
      { q: "Why was my run refused for review?", a: "A balance or reconciliation check failed, or entries were posted into the period after it was prepared. Correct the books and prepare it again." },
    ],
  },
  {
    id: "report", title: "Report", href: "/reports/profit-and-loss", group: "Reports", match: ["/reports"], who: "Everyone who can read the books",
    summary: "One report (profit and loss account, balance sheet, or trial balance) for a date or range.",
    steps: [
      { title: "Choose the dates", target: "main h1", body: "Reports are computed from the posted ledger. Change the period and press 'Update'." },
      { title: "Drill down", target: "main table", body: "Select a figure to open the accounts and entries behind it. Every total can be traced to its journals." },
    ],
    tips: [{ target: { tag: "button", text: "Update" }, tip: "Recalculates the report for the chosen dates." }],
    tasks: [
      { q: "Is the report current?", a: "Each report shows the book position it was computed at. If the projection is behind the ledger, the page says so rather than showing a stale figure as current." },
      { q: "Trial balance does not agree.", a: "Run the integrity check on the CFO briefing. A trial balance of a valid ledger always balances; it will tell you if something is wrong." },
    ],
  },
  {
    id: "access-review", title: "Access review", href: "/settings/access-review", group: "Administration", match: ["/settings/access-review"], who: "Reviewers with access review permission; members.read to see it",
    summary: "The periodic review of removed members, dormant people, role changes and other identity changes, with a decision on each.",
    steps: [
      { title: "Choose the window", target: "main h1", body: "Changes since a date, and how many days without a sign-in count as dormant." },
      { title: "Decide each item", target: "main h1", body: "Record appropriate, revoke, investigate or accepted risk, with a note. Items about you, or changes you made, are reviewed by someone else." },
    ],
    tips: [{ target: { tag: "button", text: "Record decision" }, tip: "Keeps the decision and note with the item for audit." }],
    tasks: [{ q: "Does 'Revoke access' remove the person?", a: "No. It records the decision; remove or change the member in Members & access." }],
  },
  {
    id: "incidents", title: "Financial incidents", href: "/incidents", group: "Cash & close", match: ["/incidents"], who: "Everyone who can read the books; incident managers record and close",
    summary: "The register of anything that may have cost money or duplicated postings, from opening to a reconciled close.",
    steps: [
      { title: "Record it", target: h2("Record an incident"), body: "Name the books and periods affected, the possible loss and whether postings may be duplicated." },
      { title: "Contain and correct", target: "main h1", body: "Add what was done to stop it and the journals that correct it." },
      { title: "Close it", target: "main h1", body: "Give the reconciliation that shows the books are right again. Someone other than the owner closes it." },
    ],
    tips: [{ target: { tag: "button", text: "Close incident" }, tip: "Needs a reconciliation reference; the owner cannot close their own incident." }],
    tasks: [{ q: "Why can't I close my incident?", a: "Closure is checked by someone other than the owner." }],
  },
  {
    id: "authority", title: "Approval limits", href: "/settings/authority", group: "Administration", match: ["/settings/authority"], who: "Superuser changes limits; anyone who approves can delegate; Controller records conflicts",
    summary: "Amount limits by role and book, temporary delegations of approval authority, and related-party conflicts that stop a person approving for a party.",
    steps: [
      { title: "Approval limits", target: h2("Approval limits"), body: "Each approval is measured against the approver's limit for that book, once limits are switched on (the pill says On or Off). Changing a limit or switching limits on or off asks for your passkey." },
      { title: "Delegations", target: h2("Delegations"), body: "Lend your authority for a period, never above your own limit. It ends on its own; you can revoke it earlier with a reason." },
      { title: "Conflicts", target: h2("Related-party conflicts"), body: "A person related to a customer or supplier cannot approve anything for that party while the conflict stands." },
    ],
    tips: [{ target: { tag: "button", text: "Save limit with passkey" }, tip: "Approvals already given above the new limit are checked again before they run." }],
    tasks: [{ q: "Why was my approval refused as above my authority?", a: "Your role's limit for that book is below the plan's amount. A superuser can raise the limit here, or someone with authority can delegate it to you for a period." }],
  },
  {
    id: "members", title: "Members & access", href: "/settings/members", group: "Administration", match: ["/settings/members"], who: "Admin, Controller, Superuser",
    summary: "Who can do what: invite people, set roles and book access, pair devices, and set separation-of-duties rules.",
    steps: [
      { title: "People and roles", target: h2("Invite someone"), body: "Invite by role and, optionally, limit them to certain books. They receive a one-time code to join with their own passkey." },
      { title: "Members", target: "main h1", body: "Change a role or book access, or revoke a person. Revoking takes effect immediately, including on plans they had approved but not committed." },
      { title: "Separation of duties", target: h2("Separation of duties"), body: "Settings such as requiring two authenticators for owners and controllers. Changes here are authority changes and are recorded." },
      { title: "Pair a device", target: h2("Pair a device"), body: "Generates a short code to link the Q-Kuber iPhone app to your account. Codes are single-use and expire." },
    ],
    tips: [
      { target: { tag: "button", text: "Revoke" }, tip: "Removes this person's access at once." },
      { target: { tag: "button", text: "Save access" }, tip: "Applies the role and book changes. Recorded as an authority change." },
    ],
    tasks: [
      { q: "Which role should I give?", a: "Staff capture and prepare; Treasurer handles cash and treasury plans; Controller runs the books and closes; Superuser has the final authority; Auditor reads only; System owner governs the AI and connectors." },
      { q: "A person cannot approve a plan.", a: "Either their role lacks it, or they prepared it themselves above the approval limit. A different approver is needed." },
    ],
  },
  {id:"centres",title:"Cost & profit centres",href:"/centres",group:"Reports",match:["/centres","/settings/centres"],who:"Finance readers; authorised centre administrators",summary:"Configure dated responsibility centres and reconcile their reports to the ledger.",steps:[{title:"Select responsibility",target:"main select",body:"Choose cost or profit centres and a date range. Unassigned movements remain visible in the reconciled total."}],tips:[{target:"main table",tip:"Drill into source entries to review the journal behind each movement."}],tasks:[{q:"Does creating a centre post a journal?",a:"No. It creates versioned reference data. Posting still uses the existing journal approval and period controls."}]},
  {id:"instance",title:"Instance control",href:"/settings/instance",group:"Administration",match:["/settings/instance"],who:"Explicitly bound instance operator",summary:"Inspect the Docker stack and review exact service operations before confirming them with a passkey.",steps:[{title:"Inspect the instance",body:"Review actual service images, health and resources. The coding model receives no Docker socket or administration secret."},{title:"Approve an exact operation",body:"Select a service, inspect its command and reason, then confirm with your passkey. A proposal is not an executed change."}],tips:[{target:"main select",tip:"The service must belong to the approved Q-Kuber Compose project."}],tasks:[{q:"Does an administrator automatically control this instance?",a:"No. The deployment must explicitly bind the account, and the account must still hold instance authority when approving work."}]},
  {
    id:"orchestrator",title:"Orchestrator",href:"/orchestrator",group:"Administration",match:["/orchestrator"],who:"Admin and Superuser",
    summary:"Queue work for Q-Kuber and watch each task live: the current step, tool calls, prepared entries, errors and why it needs attention.",
    steps:[{title:"Add a task",target:"#goal",body:"Describe the outcome and how to verify it. Tasks in the same project run one after another; different projects can run at the same time."},{title:"Follow it live",target:".board",body:"An in-progress card shows what the agent is doing now, the step out of its limit, time left, counts and a recent activity log."}],
    tips:[{target:".board",tip:"A card in Needs attention says why: plans awaiting approval, no completion confirmation, a limit reached, or an error."}],
    tasks:[{q:"Does a task post entries by itself?",a:"No. Entries the agent prepares are plans. Nothing is posted until you approve them in Q-Kuber."},{q:"Why did a task move to Needs attention?",a:"Open the card. The last line of its activity explains the reason, and Retry after review starts a fresh attempt."}],
  },
  {
    id:"development",title:"Q-Kuber development",href:"/settings/development",group:"Administration",match:["/settings/development"],who:"Admin and Superuser",
    summary:"Review missing components and decide their development scope without granting financial authority.",
    steps:[{title:"Ask about a component",target:"#request",body:"Q-Kuber shows existing features and missing components. Choose a component proposal to review its specification."},{title:"Review a request",target:"main details",body:"Check the proposed scope and acceptance requirements before approving or denying development. An approved scope is not a released feature."}],
    tips:[{target:"#book",tip:"Requests belong to this book and remain subject to its access restrictions."}],
    tasks:[{q:"Why is an approved request still blocked?",a:"The local coding executor is not connected. Q-Kuber records the approval but cannot build, release or configure the component yet."}],
  },
  {
    id:"skills",title:"Agent skills",href:"/settings/skills",group:"Administration",match:["/settings/skills"],who:"Admin and Superuser",
    summary:"Control access to local skill instructions with Deny, Approve or Auto.",
    steps:[{title:"Choose a mode",body:"Deny blocks access. Approve requires a one-use grant for a specific task. Auto permits instruction access within existing authority."}],
    tips:[{target:"main select",tip:"Changing the mode invalidates earlier unused grants."}],
    tasks:[{q:"Does Auto authorize financial transactions?",a:"No. Skill access does not grant posting, payment or other financial authority."}],
  },
  {
    id:"triggers",title:"Policy triggers",href:"/settings/triggers",group:"Administration",match:["/settings/triggers"],who:"Admin and Superuser",
    summary:"Turn on the agent work the policies say must start by itself, name its owner, and forward notifications to a webhook.",
    steps:[{title:"Turn a trigger on",target:"main table",body:"GST, TDS, PF and ESI, advance tax, each period end and a new bank statement start a task for the owner you choose, ahead of the due date. The owner must hold one of the trigger's roles."},
      {title:"Notifications",target:h2("Notifications"),body:"People see their notifications in the Inbox. A webhook receives only the kind of work and a link, signed with the key shown."}],
    tips:[{target:"main select",tip:"Only members with a role the trigger allows, and access to this book, are listed."}],
    tasks:[{q:"What happens if the owner leaves?",a:"The trigger pauses with the reason. Choose a new owner and turn it on again; it starts from the next due date."}],
  },
  {
    id: "organisation", title: "Organisation settings", href: "/settings/organisation", group: "Administration", match: ["/settings/organisation"],
    who: "Superuser and Controller (type, framework, modules); Admin (details)",
    summary: "Who the organisation is, where it reports, which finance modules it runs, and its seat licence.",
    steps: [
      { title: "Organisation type", target: h2("Identity"), body: "Trading, manufacturing, service, not-for-profit and the others each propose the finance modules they usually need. A not-for-profit's statements are titled Statement of Affairs and Income and Expenditure Account." },
      { title: "Territory and framework", target: h2("Reporting"), body: "The territory decides which frameworks are offered: AS (ICAI) or Ind AS in India, UK GAAP in the UK and Ireland, US GAAP in the US, IFRS everywhere. Saving sets the framework on the open book unless a period there is locked or closed." },
      { title: "Finance modules", target: h2("Finance modules"), body: "Switch on what the organisation needs. A module's dependencies are switched on with it. Turning one off hides its screens; posted entries stay." },
    ],
    tips: [{ target: { tag: "button", text: "Save organisation settings" }, tip: "Saves every section. Someone else's newer save is never overwritten: reload and apply your change again." }],
    tasks: [
      { q: "How many people can I add?", a: "As many as the licence's seats. Open invitations hold a seat until they are used or expire. Customers, suppliers, investors, guests and agents take no seat." },
      { q: "Where are payroll or subscriptions?", a: "They are operational systems outside Q-Kuber and will connect as integrations when needed. Sales invoicing with GST is built in (Sales), as are stock, finished goods, purchasing, cost and profitability accounting, and the reports." },
    ],
  },
  {
    id: "modules", title: "Finance modules", href: "/settings/organisation", group: "Administration", match: ["/modules"], who: "Everyone who reads the books",
    summary: "A finance module the organisation has switched on that is still being built: what it will do and which requirements track it.",
    steps: [{ title: "What this module does", target: "main h1", body: "Its screens appear here when they are released. Organisation settings decide which modules are on." }],
    tips: [], tasks: [],
  },
  {
    id: "admin", title: "Admin settings", href: "/settings/admin", group: "Administration", match: ["/settings/admin"], who: "Admin, Superuser (settings.manage)",
    summary: "The workspace's AI settings, agent limits (daily model token allowance, rounds without progress), controlled posted-edit toggle and every paired device.",
    steps: [
      { title: "AI & document understanding", target: h2("AI & document understanding"), body: "Scanning bills and classifying odd statement lines use a model. Nothing is sent until a key is saved and processing is approved: the toggles alone do nothing without both." },
      { title: "Processing approval", target: { tag: "legend", text: "Processing approval" }, body: "A person approves, with a data location, that book data may be sent to a model. This is recorded and can be withdrawn at any time." },
      { title: "Your key stays secret", target: "main input", body: "The key is stored sealed and is never shown again, only whether one is configured." },
      { title: "Paired devices", target: h2("paired device"), body: "Every phone linked to a member. Revoke a lost one here." },
      { title: "Agent limits", target: h2("Agent limits"), body: "Two brakes on the agent: how many model tokens this workspace may use each day, and how many rounds without progress it may work before it stops and asks you." },
    ],
    tips: [
      { target: { tag: "button", text: "Save AI settings" }, tip: "Saves the model settings. Sending data still needs a recorded processing approval." },
      { target: { tag: "button", text: "Revoke" }, tip: "Unlinks this device immediately." },
      { target: { tag: "button", text: "Save agent limits" }, tip: "Applies from the agent's next model call. Leave a field empty to use the deployment default." },
    ],
    tasks: [
      { q: "Why does scanning still not work after I turned it on?", a: "It needs all three: a saved key, the feature toggled on, and a recorded processing approval." },
      { q: "Who can approve model processing?", a: "A person with settings authority. It is a deliberate human decision and is never made by an agent." },
    ],
  },
  {
    id: "administration", title: "Administration overview", href: "/settings", group: "Administration", match: [], who: "Admin, System Owner, Superuser",
    summary: "Every administration area on one page, each with its current state: people and access, licence, AI and models, agent tools, skills and devices.",
    steps: [
      { title: "One place to start", target: "main h1", body: "Each card shows where that area stands now and opens it. You see only the areas your role covers." },
      { title: "Licence notices", target: { tag: "a", text: "Licence and seats" }, body: "When the licence is ending, in its renewal window or nearly full, the notice at the top says what to do." },
    ],
    tips: [],
    tasks: [
      { q: "Where do I decide who approves what?", a: "Under Members & access. Financial authority is kept apart from these workspace settings on purpose." },
    ],
  },
  {
    id: "licence", title: "Licence and seats", href: "/settings/licence", group: "Administration", match: ["/settings/licence"], who: "Admin, Superuser (members.read to see, settings.manage to apply a key)",
    summary: "How many people the workspace is licensed for, when the licence ends, every change to it, and applying a new licence key from your Q-Kuber provider.",
    steps: [
      { title: "Licence in force", target: h2("Licence in force"), body: "Seats, seats in use, seats held by open invitations, the plan and the end date. Customers, suppliers, investors, guests and agents take no seat." },
      { title: "Apply a licence key", target: h2("Apply a licence key"), body: "Paste the key your Q-Kuber provider sent and check it first. Q-Kuber verifies the provider's signature, that it is for this workspace and that it is newer than the licence in force." },
      { title: "History", target: h2("History"), body: "Every licence change, who made it and where it came from, from the workspace's audit stream." },
    ],
    tips: [
      { target: { tag: "button", text: "Check key" }, tip: "Shows what the key contains. Nothing changes until you apply it." },
    ],
    tasks: [
      { q: "What happens when the licence ends?", a: "New seats stay open for the renewal window. After it nobody new can be added, but everyone already here keeps working and every record stays readable." },
      { q: "Can we add seats ourselves?", a: "No. Only a key signed by your Q-Kuber provider can raise them; editing a key breaks its signature." },
    ],
  },
  {
    id: "blog", title: "Q-Kuber Blog", href: "/blog", group: "Workspace", match: ["/blog"], who: "Anyone can read; members with author access write",
    summary: "Public articles about accounting and using Q-Kuber, with reader comments. Nothing is public until it has been reviewed.",
    steps: [
      { title: "Articles", target: "main h1", body: "Published articles are open to anyone on the web. Open one to read it and its comments." },
      { title: "Write and comment", body: "With author access, Write a post sends an article for review; My submissions shows your own. Signed in with a personal account, you can comment. Your name appears publicly, so leave out client and workspace information." },
    ],
    tips: [],
    tasks: [
      { q: "Who can write articles?", a: "People a workspace administrator has allowed under Authors. Taking the access away withdraws their pending articles." },
      { q: "Why is my post or comment not showing?", a: "It waits for review by a Q-Kuber system book moderator before it becomes public." },
    ],
  },
  {
    id: "account", title: "Your account", href: "/settings/account", group: "Workspace", match: ["/settings/account"], who: "Everyone signed in",
    summary: "Your own recovery email: where Q-Kuber sends a one-time link to create a new passkey if you lose the device that holds yours.",
    steps: [
      { title: "Recovery email", target: h2("Recovery email"), body: "Set or change it after confirming with your passkey. Q-Kuber emails a link to the new address; it counts once you open that link." },
    ],
    tips: [],
    tasks: [
      { q: "I lost my phone. How do I get back in?", a: "On the sign-in page choose Lost your passkey? Reset by email, enter your workspace and recovery email, and open the link on the device you want to use. Your other passkeys and paired devices stop working when you do." },
      { q: "I never set a recovery email.", a: "Ask your workspace administrator: an operator can issue a one-time recovery code for you." },
    ],
  },
  {
    id: "tools", title: "Agent tools", href: "/settings/tools", group: "Administration", match: ["/settings/tools"], who: "System Owner, Superuser (agent.system)",
    summary: "The tools Q-Kuber's agent may call, from the approved tool register, and switching one off for this workspace.",
    steps: [
      { title: "The register", target: "main h1", body: "Each tool shows what it does (read, prepare a plan, or sandbox work), the permission a person needs and the data it touches." },
      { title: "Switch a tool off", target: { tag: "button", text: "Switch off" }, body: "Give a reason and the agent stops offering and using that tool here. The reason is recorded. Switch it back on at any time." },
    ],
    tips: [],
    tasks: [
      { q: "Can I switch on a tool the register keeps off?", a: "No. A switch only narrows what the register allows. The agent's own planning tools are always on; halt the copilot to stop it entirely." },
    ],
  },
  {
    id: "platform", title: "Platform console", href: "/settings/platform", group: "Administration", match: ["/settings/platform"], who: "Platform operators of the deployment",
    summary: "Every workspace on this Q-Kuber deployment, its licence and seat use, and setting another workspace's licence.",
    steps: [
      { title: "Workspaces", target: h2("Workspaces"), body: "Each workspace's licence state, seats in use and end date. No financial data is shown here." },
      { title: "Change a licence", target: { tag: "button", text: "Change licence" }, body: "Set seats, plan, end date and renewal window with a reason. Your passkey confirms it, and it is recorded in that workspace's audit stream." },
    ],
    tips: [],
    tasks: [
      { q: "Why can't I change my own workspace's licence?", a: "The person who uses the seats is not the one who grants them. Your own licence is set by the provider." },
    ],
  },
  {
    id: "migration", title: "Migration", href: "/migration", group: "Administration", match: ["/migration"], who: "Controller, Superuser",
    summary: "Move your books from Tally, Zoho Books or a spreadsheet, rehearsed first, compared to the source, and switched over only when you say.",
    steps: [
      { title: "Move your books", target: "main h1", body: "Import the source files, map accounts and parties, rehearse the load, compare results with the source, then load and go live. Each step is recorded." },
      { title: "Rehearse first", target: btn("Rehearse"), body: "A rehearsal loads into a scratch book and reports differences. Nothing touches your real books." },
      { title: "Compare with the source", target: btn("Compare with the source"), body: "Every difference must be explained before go-live. Going live is a signed command." },
    ],
    tips: [
      { target: { tag: "button", text: "Rehearse" }, tip: "A trial load that does not touch your books." },
      { target: { tag: "button", text: "Roll back" }, tip: "Withdraws the load and restores the earlier state." },
    ],
    tasks: [{ q: "Can I undo a migration?", a: "Before go-live, yes: roll back the load. After go-live, use the recovery steps; the history stays on record." }],
  },
  {
    id: "portal", title: "Your account", href: "/portal", group: "Outside the books", match: ["/portal"], who: "Customers and suppliers",
    summary: "Your statement with this business: open invoices, payments, questions, and (for suppliers) your bank details.",
    steps: [
      { title: "Your statement", target: "main h1", body: "What you owe or are owed, from the business's books." },
      { title: "Ask a question", target: h2("Ask a question"), body: "Dispute an invoice or ask about a payment. It goes to the business and is recorded." },
      { title: "Change your bank details", target: h2("Change your bank details"), body: "A request only. The business verifies it with you separately before any payment goes to a new account." },
    ],
    tips: [{ target: { tag: "button", text: "Request change" }, tip: "Sends a request. It does not change anything until the business verifies it." }],
    tasks: [{ q: "Why is my bank change not effective?", a: "A person at the business must verify it out of band first. That protects you from payment redirection fraud." }],
  },
  {
    id: "investor", title: "Certified reports", href: "/investor", group: "Outside the books", match: ["/investor"], who: "Investors and guests",
    summary: "Reports the business has chosen to share with you, frozen as certified snapshots.",
    steps: [{ title: "What was shared with you", target: "main h1", body: "These are certified, frozen statements. You can read them but not change anything, and shares can expire." }],
    tips: [],
    tasks: [{ q: "A report disappeared.", a: "Shares can carry an expiry. Ask the business to share it again." }],
  },
  {
    id: "help", title: "Help centre", href: "/help", group: "Getting started", match: ["/help"], who: "Everyone",
    summary: "This guide: every page explained, how-tos, concepts, and your tour and tip settings.",
    steps: [
      { title: "Search", target: "#help-search", body: "Type a word ('approve', 'reconcile', 'passkey') to find the answer across every page and concept." },
      { title: "Replay a tour", target: "#pages h2", body: "Each page has a button that takes you to it and starts its tour." },
    ],
    tips: [],
    tasks: [],
  },
];

/** The guide whose prefix matches `path` best, or null. */
export function guideFor(path: string): PageGuide | null {
  // A section link (#…) belongs to its page's guide.
  const bare = path.split("#")[0] || "/";
  const p = bare.length > 1 ? bare.replace(/\/+$/, "") : bare;
  if (p === "/") return GUIDES.find((g) => g.id === "home") ?? null;
  if (p === "/settings") return GUIDES.find((g) => g.id === "administration") ?? null;
  let best: { g: PageGuide; len: number } | null = null;
  for (const g of GUIDES) for (const m of g.match) {
    // The Help search tour targets controls only present on the Help landing page.
    if (g.id === "help" && p !== "/help") continue;
    const hit = m.endsWith("/") ? p.startsWith(m) : p === m || p.startsWith(m + "/");
    if (hit && (!best || m.length > best.len)) best = { g, len: m.length };
  }
  return best?.g ?? null;
}

/** The steps a first visit shows: the shell steps join the Canvas, the first page anyone sees. */
export const tourSteps = (g: PageGuide): TourStep[] => (g.id === "home" ? [...SHELL_STEPS, ...g.steps] : g.steps);

/** Menu descriptions (the screen tip on each menu item), by href. */
export const NAV_TIPS: Record<string, string> = {
  "/": "Ask Q-Kuber and approve the plans waiting for you.",
  "/record": "Enter a payment, receipt, journal, sale or purchase.",
  "/cfo": "Where to focus today: cash, exceptions, scenarios.",
  "/inbox": "Plans to approve, hand-offs to your role and what Q-Kuber remembers.",
  "/review": "Entries Q-Kuber drafted for you to approve or reject.",
  "/confirm": "Postings Q-Kuber made automatically, to ratify or correct.",
  "/journals": "Every posted entry by day, month, quarter or year, with filters.",
  "/schedules": "Monthly recurring journals and prepaid or accrued costs.",
  "/ledger": "Your accounts and their balances.",
  "/accounts": "Create posting accounts and organise reporting groups.",
  "/reports/account-groups": "Balances and movements rolled up through account groups.",
  "/reports/consolidation": "Logical group views combine certified entity snapshots without changing source books.",
  "/parties": "Customers, vendors and other counterparties.",
  "/import": "Bring in a bank statement.",
  "/scan": "Read a bill or invoice into a draft, or paste a payment message.",
  "/payables": "Supplier bills, ageing and payment batches.",
  "/tax": "GST and TDS: rules, GSTR-2B, deposits and returns.",
  "/assets": "Asset register, depreciation and disposals.",
  "/stock": "Stock by item and location, tied to the ledger.",
  "/funds": "Fund balances, restrictions, grants and donation receipts.",
  "/loans": "Loans, interest, repayments and covenants.",
  "/purchasing": "Orders, receipts, three-way match, held invoices and returns.",
  "/investments": "Holdings by lot, prices, income, fair value and custodian.",
  "/analysis": "Driver forecasts, their accuracy and variance bridges.",
  "/cash": "Usable cash today and the 13-week forecast.",
  "/quantum": "Premium: the best set of supplier bills to pay with the cash you have.",
  "/fx-rates": "Exchange rates by date, approvals, feeds and gaps.",
  "/budgets": "Budget against actuals, commitments and requests.",
  "/allocations": "Cost pools, drivers and segment margins.",
  "/reports/management-pack": "The monthly pack, every figure traced.",
  "/reports/runs": "Frozen, reviewed and issued statement packs.",
  "/reports/writer": "Build a register or statutory report and export it as a document.",
  "/reports/group": "Intercompany matching, consolidation runs and group closes.",
  "/incidents": "Losses and duplicate postings, from record to reconciled close.",
  "/settings/access-review": "Periodic review of who can do what.",
  "/receivables": "Customer invoices, receipts and collections.",
  "/bank": "Reconcile the bank statement with the books.",
  "/close": "Close the month: checklist, evidence, certify.",
  "/statements": "Financial statements and key metrics.",
  "/reports/cash-flow": "Where cash came from and went: operating, investing and financing, as your framework's standard requires.",
  "/reports/fund-flow": "Sources and applications of funds, and the change in working capital.",
  "/reports/profit-and-loss": "What came in and went out over a period.",
  "/reports/balance-sheet": "What you own and what you owe at a date.",
  "/reports/trial-balance": "Every account's debits and credits, which must agree.",
  "/settings/members": "People, roles, book access and devices.",
  "/settings/authority": "Approval limits, delegations and related-party conflicts.",
  "/settings/skills": "Manage local skill access and task approvals.",
  "/settings/triggers": "Start agent work on statutory due dates and forward notifications.",
  "/centres": "Dated cost and profit-centre reporting with ledger drill.",
  "/settings/centres": "Configure versioned responsibility centres.",
  "/settings/instance": "Inspect the Docker stack and approve scoped administrative operations.",
  "/orchestrator": "Queue work and follow each task live, step by step.",
  "/settings/development": "Review component specifications, development decisions and blockers.",
  "/settings/admin": "AI settings and paired devices.",
  "/settings/admin#agent": "Daily model token allowance and how long the agent may go without progress.",
  "/settings": "Every administration area and where it stands.",
  "/settings/licence": "Seats, end date, licence keys and their history.",
  "/settings/account": "Your recovery email, for resetting a lost passkey.",
  "/blog": "Read articles, comment and write posts.",
  "/settings/tools": "Switch the agent's registered tools on or off here.",
  "/settings/platform": "Every workspace's licence on this deployment.",
  "/settings/organisation": "Organisation profile, territory, framework, finance modules and licence.",
  "/sales": "GST invoices, credit notes, e-invoice status and margin by item.",
  "/migration": "Move your books from Tally, Zoho or a spreadsheet.",
  "/help": "Guides, answers and tour replays.",
};

/** The help centre: concepts that cut across pages. */
export interface Concept { id: string; title: string; body: string; points?: string[] }
export const CONCEPTS: Concept[] = [
  { id: "plans", title: "Plans: simulate, then approve",
    body: "Q-Kuber never edits your books directly. Every change is a plan: the exact journals it would post, the balances before and after, the checks that ran, and the policy that governs it, all sealed with a hash.",
    points: ["What a person approves is exactly what is posted. If the books moved since the plan was made, it must be re-simulated.", "A person can approve what they have seen. An agent can commit only what policy clearly allows.", "Period operations (close, carry forward, allocate, rebalance) always wait for a person."] },
  { id: "autonomy", title: "How much Q-Kuber does on its own",
    body: "Policy sets Q-Kuber's autonomy per kind of event, from L0 to L4. The strictest applicable policy wins, and runtime limits can only lower autonomy, never raise it.",
    points: ["L0 inform: tells you. L1 draft: prepares an entry for review. L2 await approval: waits for a named approver.", "L3 post then ratify: posts, and a person confirms afterwards. L4 post: posts with no confirmation.", "Amounts above the policy limit, low confidence, a new counterparty, or a recent correction each pull the level down.", "An owner or controller can halt all autonomous posting at once with the kill switch."] },
  { id: "approval", title: "Who can approve what",
    body: "Maker-checker: the person who prepares something cannot be the one who approves it once it passes the approval limit. Period operations and closes always need an authorised approver.",
    points: ["High-risk commands are signed on your device with your passkey, after Q-Kuber shows you a summary of exactly what you are signing.", "A signature for one plan cannot be reused for another.", "Roles: Superuser, Controller, Treasurer, Staff, Auditor, Admin, System owner; customers, suppliers, investors and guests see only their own pages."] },
  { id: "integrity", title: "How the ledger stays trustworthy",
    body: "History is append-only. Each posted journal carries the hash of the one before it, so any change breaks the chain and is detected. Periodic checkpoints of the chain are signed through the key service.",
    points: ["Corrections are new entries that reference the old one; nothing is overwritten.", "The 'Ledger verified' mark in the menu is recomputed on each visit.", "Every committed action has an evidence record: the source, the decision, who approved it, and the result."] },
  { id: "provisional", title: "Provisional and confirmed entries",
    body: "A line you typed in chat ('paid 450 to the plumber in cash') is posted at once. A bank-related note is provisional until the real statement line arrives and confirms it, so nothing is counted twice." },
  { id: "suspense", title: "Suspense",
    body: "When Q-Kuber cannot place a line it parks it in the Suspense account rather than guess. The suspense balance should be cleared before a period is closed." },
  { id: "privacy", title: "Your data and the AI model",
    body: "By default no book data is sent to any model. If an admin adds a key and records a processing approval, only the narration, counterparty text and account names are sent, with long digit runs masked and amounts withheld. Model answers must be one of your own accounts and are always drafts for review.",
    points: ["External connectors (bank feeds, mail) are off for every workspace until a System owner approves one, for one endpoint, books and tools, with an expiry.", "Each workspace's data is isolated from every other's."] },
];

export const GLOSSARY: { term: string; def: string }[] = [
  { term: "Book", def: "One set of accounts and journals, with its own history and hash chain. A workspace can hold several." },
  { term: "Journal", def: "A balanced posting: debits equal credits to the paisa." },
  { term: "Voucher", def: "The business document behind a journal: payment, receipt, contra, sales, purchase, or a journal voucher." },
  { term: "Draft", def: "An entry Q-Kuber proposed but has not posted. It waits in Review." },
  { term: "Ratify", def: "A person's confirmation of an entry Q-Kuber posted automatically." },
  { term: "Plan", def: "A simulated change with the exact entries, checks and a hash. Approving it commits exactly that." },
  { term: "Provisional", def: "Posted from a note or message, waiting for the bank statement line to confirm it." },
  { term: "Suspense", def: "A holding account for lines that could not be placed." },
  { term: "Reconciliation", def: "Proving that the bank statement and the books agree once timing items are listed." },
  { term: "Timing item", def: "A genuine difference that will clear by itself, such as a cheque issued but not yet presented." },
  { term: "Substantiation", def: "Tying a balance sheet account to evidence at period end." },
  { term: "Certified snapshot", def: "A report frozen at a ledger position, hashed, and reproducible from the ledger." },
  { term: "Maker-checker", def: "Two different people: one prepares, one approves." },
  { term: "Passkey", def: "A cryptographic credential on your device, unlocked by fingerprint, face or screen lock. It replaces a password." },
  { term: "Kill switch", def: "Halts autonomous posting for the workspace or a book; everything becomes a draft for a person." },
  { term: "Paisa", def: "One hundredth of a rupee. Q-Kuber counts money in whole paise, so there is no rounding drift." },
  { term: "DSO / DPO", def: "Days sales outstanding and days payables outstanding: how long customers take to pay you, and you take to pay suppliers." },
];

export const SHORTCUTS: { keys: string; does: string }[] = [
  { keys: "⌘K / Ctrl+K", does: "Jump to a page, or ask Q-Kuber" },
  { keys: "⌘\\ / Ctrl+\\", does: "Collapse or expand the menu" },
  { keys: "Esc", does: "Close a dialog, the palette or a tour" },
  { keys: "→  ←", does: "Next and previous step in a tour" },
  { keys: "Tab", does: "Move between controls; screen tips appear on focus too" },
];

export const FAQ: Task[] = [
  { q: "Why does Q-Kuber ask me about something it could have guessed?", a: "Because policy only lets it act alone when it is confident, the amount is within its limit and the counterparty is known. Each answer you give teaches it a rule, so it asks less over time." },
  { q: "Did the AI change my books?", a: "No. The copilot can answer questions and prepare plans. It has no commit tool; a person approves every plan." },
  { q: "What happens if I approve something by mistake?", a: "Posted entries remain on record. Use the correction path, or an administrator-enabled controlled edit; either way the original and the reversal/replacement stay auditable." },
  { q: "Where is the audit trail?", a: "Every committed action has an evidence record linking the source, the decision, the approval and the result. Open an entry in the Day book to see it." },
  { q: "Why can't I see a page my colleague can?", a: "The menu shows only what your role can use. Ask a Superuser or admin to change your role if you need it." },
  { q: "The page says counts are unavailable.", a: "Q-Kuber could not load what is waiting for you. That is not an empty queue: reload, or check that the service is running." },
];

export interface Hit { kind: "page" | "concept" | "glossary" | "faq" | "task"; title: string; text: string; href?: string; anchor: string; score: number }

const norm = (s: string) => s.toLowerCase();
/** Every word of the query must appear; title matches rank above body matches. */
export function searchHelp(query: string): Hit[] {
  const words = norm(query).split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  const hits: Hit[] = [];
  const consider = (kind: Hit["kind"], title: string, text: string, anchor: string, href?: string, extra = "") => {
    const t = norm(title), hay = `${t} ${norm(text)} ${norm(extra)}`;
    if (!words.every((w) => hay.includes(w))) return;
    hits.push({ kind, title, text, ...(href ? { href } : {}), anchor, score: words.reduce((n, w) => n + (t.startsWith(w) ? 4 : t.includes(w) ? 3 : 1), 0) });
  };
  for (const g of GUIDES) {
    consider("page", g.title, g.summary, `page-${g.id}`, g.href, `${g.group} ${g.who} ${g.steps.map((s) => `${s.title} ${s.body}`).join(" ")}`);
    g.tasks.forEach((t, i) => consider("task", t.q, t.a, `page-${g.id}`, g.href, g.title + " " + i));
  }
  for (const c of CONCEPTS) consider("concept", c.title, c.body, `concept-${c.id}`, undefined, (c.points ?? []).join(" "));
  for (const t of GLOSSARY) consider("glossary", t.term, t.def, "glossary");
  FAQ.forEach((f, i) => consider("faq", f.q, f.a, `faq-${i}`));
  return hits.sort((a, b) => b.score - a.score);
}

/** localStorage keys. A tour is remembered per person (tenant + principal) and page, per browser. */
export const STORE = {
  seen: (who: string, id: string) => `kuber.tour.${who}.${id}`,
  auto: "kuber.tour.auto",
  tips: "kuber.tips",
  prefix: (who: string) => `kuber.tour.${who}.`,
} as const;

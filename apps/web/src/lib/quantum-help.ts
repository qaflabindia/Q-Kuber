/**
 * The content of the Quantum help page (/help/quantum). A feature is marked "available" only when its screen or tool
 * ships; the page must not claim an advantage that the comparison register does not show.
 */
export type FeatureStatus = "available" | "planned" | "needs_data";
export const STATUS_LABEL: Record<FeatureStatus, string> = { available: "Available", planned: "Planned", needs_data: "Needs more data" };

export const FEATURES: readonly { id: string; name: string; status: FeatureStatus; what: string; limit: string }[] = [
  { id: "F1", name: "Payment run", status: "available", what: "Finds the set of due bills that uses your free cash best: MSME first, then input credit at risk, then the rest.", limit: "It pays whole bills only, from cash in the bank today. It does not yet look at expected receipts." },
  { id: "F2", name: "Audit and review sample", status: "planned", what: "Picks risky entries that do not repeat each other.", limit: "A sample does not prove the other entries are correct." },
  { id: "F3", name: "Collections plan", status: "planned", what: "Suggests which customers to follow up this week.", limit: "It cannot know why a customer has not paid." },
  { id: "F4", name: "Borrowing plan", status: "planned", what: "Suggests when to draw, repay or prepay loans.", limit: "Check prepayment charges and covenants with your lender." },
  { id: "F5", name: "Cash scenarios", status: "planned", what: "Shows the weeks in which cash may fall below your minimum.", limit: "Scenarios are estimates, not a forecast you can rely on as fact." },
  { id: "F6", name: "Anomaly and duplicate flags", status: "needs_data", what: "Flags entries that look unusual.", limit: "A flag is a reason to look, never proof of a mistake or fraud." },
  { id: "F7", name: "Late-payment risk", status: "needs_data", what: "Estimates which customers may pay late.", limit: "It never blocks credit by itself." },
  { id: "F8", name: "Receivable discounting", status: "needs_data", what: "Suggests which invoices to discount for cash.", limit: "Needs current quotes from financiers." },
  { id: "F9", name: "Budget allocation", status: "needs_data", what: "Suggests spend levels across budget heads.", limit: "Depends on your own estimate of what each level returns." },
  { id: "F10", name: "Purchase and reorder plan", status: "needs_data", what: "Suggests what to order within cash and space.", limit: "Needs lead times and expected demand." },
];

export const ALGORITHMS: readonly { name: string; use: string; hardware: string }[] = [
  { name: "Quantum annealing (QUBO)", use: "Choice problems such as the payment run", hardware: "Runs today on a classical computer or an annealer" },
  { name: "QAOA", use: "The same choice problems on gate machines", hardware: "Simulator, or today's noisy machines at small size" },
  { name: "Quantum kernel", use: "Experiments on anomaly and late-payment flags", hardware: "Simulator, or today's noisy machines at small size" },
  { name: "Amplitude estimation", use: "Experiments on cash-shortfall probability", hardware: "Small demonstrations only; useful scale needs fault tolerance" },
  { name: "Grover search", use: "Checking rules for contradictions", hardware: "Small demonstrations only" },
  { name: "Quantum Monte Carlo, HHL, QSVT", use: "Not used yet", hardware: "Needs fault-tolerant machines that do not exist at this scale" },
  { name: "Shor", use: "The reason to move to post-quantum security", hardware: "Needs fault-tolerant machines" },
];

export const GLOSSARY: readonly { term: string; def: string }[] = [
  { term: "Classical", def: "An ordinary computer." },
  { term: "Simulator", def: "A classical program that imitates a small quantum computer." },
  { term: "Qubit", def: "The unit a quantum computer works with. One yes or no decision usually needs one qubit." },
  { term: "Angle embedding", def: "Writing a number into a qubit as a rotation angle." },
  { term: "Superposition", def: "A qubit state that mixes yes and no. Measuring it gives one of the two, not both." },
  { term: "Estimate", def: "A calculated suggestion. It is not a book entry and posts nothing." },
];

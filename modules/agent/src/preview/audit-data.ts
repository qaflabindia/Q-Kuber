/** Read-only analysis of a pasted, labelled audit or data worksheet.
 * A pipe separates rows, commas separate fields, and - denotes unavailable data.
 * A header supplies the operation and schema. The handler receives only data. */
import { formatINR, parseAmount, isIsoDate } from "@kuber/contracts";

function requireValue(ok: unknown): asserts ok {
  if (!ok) throw new RangeError("Invalid worksheet field");
}
function amount(value: string): bigint {
  requireValue(/^(?:-?\d{1,16}(?:\.\d{1,2})?|\(\d{1,16}(?:\.\d{1,2})?\))$/.test(value));
  return parseAmount(value);
}
function positive(value: string) {
  requireValue(/^[1-9]\d{0,5}$/.test(value));
  return Number(value);
}
const show = (n: bigint) => formatINR(n).replaceAll(",", "").replace(/\.00$/, "");
const abs = (n: bigint) => n < 0n ? -n : n;
const totals = (groups: Map<string, bigint>) => [...groups].map(([key, n]) => key + " " + show(n)).join(", ");
function add(groups: Map<string, bigint>, key: string, n: bigint) {
  groups.set(key, (groups.get(key) ?? 0n) + n);
}

// Every row has been width-checked before its handler destructures it.
type Row = [string, string, string, string, string, string, string];
type Operation = (parameters: Row, rows: Row[]) => string;
const operations = new Map<string, Operation>();
function register(header: string, op: Operation) {
  operations.set(header.toLowerCase(), op);
}

register("Build an audit evidence index by journal. Require an active invoice, approval and receipt. Journal, amount | Journal, type, ID, status", ([journal, total], rows) => {
  const required = new Set(["invoice", "approval", "receipt"]);
  const linked = [], excluded = [];
  for (const [id, type, ref, state] of rows) {
    if (id !== journal) continue;
    if (state !== "active" || ref === "-") { excluded.push(ref + " " + state); continue; }
    linked.push(type + " " + ref);
    required.delete(type);
  }
  const decision = required.size ? "Hold. Request missing " + [...required].join(", ") : "Required references present";
  return [journal + " " + show(amount(total)), ...linked, ...excluded, decision].join(". ");
});

register("Sample posted entries by descending absolute amount then ascending ID. Give IDs and total magnitude. Sample size | ID, amount, state", ([size], rows) => {
  const count = positive(size);
  const sample = rows.filter(r => r[2] === "posted").map(([id, value]) => ({ id, n: abs(amount(value)) }))
    .sort((a, b) => a.n === b.n ? a.id.localeCompare(b.id) : a.n > b.n ? -1 : 1).slice(0, count);
  return "Selected " + sample.map(s => s.id).join(", ") + ". Absolute total " + show(sample.reduce((n, s) => n + s.n, 0n))
    + (sample.length < count ? ". Shortfall " + (count - sample.length) + ". Request more posted entries." : "");
});

register("Identify the active attachment and version by journal and invoice. Journal, invoice | Journal, invoice, attachment, version, status", ([journal, invoice], rows) => {
  const matches = rows.filter(([j, i]) => j === journal && i === invoice);
  if (matches.some(r => r[4] === "denied")) return "Access denied. Request authorised review.";
  const active = matches.filter(r => r[4] === "active");
  if (active.length !== 1) return "Review required. No unique active attachment.";
  const [, , id, version] = active[0]!;
  requireValue(id !== "-" && version !== "-");
  return [journal, invoice, id, "version", version].join(" ");
});

register("Check for independent approval of the posted version and amount before posting on the same day. Request, maker | Approver, approved version, amount, time, posted version, amount, time", ([request, maker], rows) => {
  requireValue(rows.length === 1);
  const [approver, version, approved, time, postedVersion, posted, postedTime] = rows[0]!;
  const clock = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
  requireValue(clock.test(time) && clock.test(postedTime) && ![maker, approver, version, postedVersion].includes("-"));
  const ok = maker !== approver && version === postedVersion && time < postedTime && amount(approved) === amount(posted);
  return [request, "version", postedVersion, show(amount(posted)), "reviewer", approver,
    ok ? "Pass" : "Fail. Escalate the posting for review. Require fresh independent approval for any correction."].join(" ");
});

register("Check mandatory completion and blockers. Waivers need a named approver. Control, requirement, result, waiver approver", (_, rows) => {
  requireValue(rows.every(r => ["required", "optional"].includes(r[1])));
  const required = rows.filter(r => r[1] === "required");
  requireValue(required.length);
  const blockers = required.filter(r => r[2] !== "passed" && !(r[2] === "waived" && r[3] !== "-"));
  return (required.length - blockers.length) + "/" + required.length + " mandatory complete. " +
    (blockers.length ? "Hold for " + blockers.map(r => r[0] + (r[2] === "waived" ? " missing waiver approver" : " " + r[2])).join(", ") : "No mandatory blockers.");
});

register("Report only absolute gaps strictly above tolerance. Show observed minus expected. Tolerance | ID, expected, observed", ([limit], rows) => {
  const tolerance = amount(limit);
  requireValue(tolerance >= 0n);
  return rows.flatMap(([id, expected, actual]) => {
    if (actual === "-") return [id + " missing observed amount. Request actuals."];
    const diff = amount(actual) - amount(expected);
    return abs(diff) > tolerance ? [id + " signed " + show(diff) + " absolute " + show(abs(diff))] : [];
  }).join(". ") || "No exceptions.";
});

register("Check maker and approver separation by person ID across aliases. Voucher, maker login, person ID, approver login, person ID", (_, rows) => rows.map(([voucher, maker, a, checker, b]) => {
  if ([maker, a, checker, b].includes("-") || (maker === checker && a !== b)) return voucher + " unverified identity. Request directory review.";
  return voucher + (a === b ? " separation violation " + a : " distinct people");
}).join(". "));

register("Track open audit findings by owner and calendar days late. Separate items due today. Review date | Finding, status, due date, owner", ([date], rows) => {
  requireValue(isIsoDate(date));
  return rows.map(([id, status, due, owner]) => {
    if (status === "closed") return id + " closed";
    requireValue(status === "open");
    if (!isIsoDate(due) || owner === "-") return id + " incomplete. Verify owner and due date.";
    const days = (Date.parse(date) - Date.parse(due)) / 86400000;
    return id + " " + owner + " " + (days > 0 ? days + " days overdue" : days === 0 ? "due today" : "upcoming");
  }).join(". ");
});

register("Consolidate Excel detail lines by sheet. Amount and Value are equivalent. Exclude subtotals and require unique detail IDs. Sheet, header, ID, row type, value", (_, rows) => {
  const seen = new Set<string>(), sheets = new Map<string, bigint>();
  let sum = 0n;
  for (const [sheet, header, id, kind, value] of rows) {
    requireValue(header === "Amount" || header === "Value");
    if (kind === "subtotal") continue;
    requireValue(kind === "detail" && id !== "-");
    if (seen.has(id)) return "Hold duplicate detail ID " + id + " for source review.";
    seen.add(id);
    const n = amount(value);
    sum += n;
    add(sheets, sheet, n);
  }
  return totals(sheets) + ". Detail count " + seen.size + ". Total " + show(sum);
});

register("Extract posted ERP purchases by company and month. Give IDs, count and total. Flag missing pages. Company, month, pages received, pages expected | Document, company, date, state, amount", ([company, month, received, expected], rows) => {
  const count = positive(received), pages = positive(expected);
  requireValue(count <= pages && isIsoDate(month + "-01"));
  const selected = rows.filter(([, entity, date, state]) => {
    requireValue(isIsoDate(date));
    return entity === company && date.startsWith(month + "-") && state === "posted";
  });
  return "Documents " + selected.map(r => r[0]).join(", ") + ". Count " + selected.length +
    (count < pages ? ". Missing pages " + (pages - count) + ". Provisional subtotal " : ". Total ") +
    show(selected.reduce((sum, r) => sum + amount(r[4]), 0n));
});

register("Map source accounts to approved targets. Group balances by target and isolate missing or ambiguous mappings. Source, balance, approved targets separated by +", (_, rows) => {
  const mapped = new Map<string, bigint>(), gaps: string[] = [];
  for (const [id, value, target] of rows) {
    const n = amount(value);
    if (target === "-" || target.includes("+")) gaps.push("Hold " + id + " " + show(n) + (target === "-" ? " unmapped" : " ambiguous targets"));
    else add(mapped, target, n);
  }
  return [totals(mapped), ...gaps].filter(Boolean).join(". ");
});

register("Validate supplier names and allowed terms in days. List all failed fields. Allowed terms separated by + | Supplier, name, terms", ([allowed], rows) => {
  const terms = allowed.split("+").map(positive);
  return rows.map(([id, name, days]) => {
    const errors = [];
    if (name === "-") errors.push("missing name");
    if (days === "-" || !terms.includes(Number(days))) errors.push("invalid terms " + days);
    return id + " " + (errors.join(", ") || "valid");
  }).join(". ");
});

register("Identify duplicate registrations after uppercasing and removing spaces and hyphens. Never match missing keys. Customer, name, registration", (_, rows) => {
  const groups = new Map<string, string[]>(), missing = [];
  for (const [id, , key] of rows) {
    const code = key.toUpperCase().replace(/[ -]/g, "");
    if (!code) { missing.push(id + " missing registration"); continue; }
    groups.set(code, [...(groups.get(code) ?? []), id]);
  }
  return [...groups].filter(([, ids]) => ids.length > 1).map(([key, ids]) => key + " duplicates " + ids.join(", "))
    .concat(missing).join(". ") || "No duplicates.";
});

register("Clean DD/MM/YYYY dates to ISO and accounting amounts to two decimals. Preserve IDs and give the net. ID, date, amount", (_, rows) => {
  let net = 0n;
  const clean = rows.map(([id, date, value]) => {
    const iso = date.split("/").reverse().join("-");
    if (!isIsoDate(iso)) return id + " invalid date. Excluded pending correction.";
    const n = amount(value);
    net += n;
    return id + " " + iso + " " + formatINR(n).replaceAll(",", "");
  });
  return clean.join(". ") + ". Accepted net " + formatINR(net).replaceAll(",", "");
});

register("Reconcile ERP and ledger one-to-one by document. Report mismatches, missing IDs, totals and ERP less ledger. System, document, amount", (_, rows) => {
  const erp = new Map<string, bigint>(), ledger = new Map<string, bigint>();
  for (const [source, id, value] of rows) {
    requireValue(source === "ERP" || source === "ledger");
    const map = source === "ERP" ? erp : ledger;
    if (map.has(id)) return "Hold duplicate " + source + " document " + id + " for review.";
    map.set(id, amount(value));
  }
  const issues: string[] = [];
  for (const id of new Set([...erp.keys(), ...ledger.keys()])) {
    const left = erp.get(id), right = ledger.get(id);
    if (left === undefined) issues.push(id + " ledger only " + show(right!));
    else if (right === undefined) issues.push(id + " ERP only " + show(left));
    else if (left !== right) issues.push(id + " ERP less ledger " + show(left - right));
  }
  const sum = (map: Map<string, bigint>) => [...map.values()].reduce((n, v) => n + v, 0n);
  return [...issues, "ERP " + show(sum(erp)), "ledger " + show(sum(ledger)), "net " + show(sum(erp) - sum(ledger))].join(". ");
});

register("Draft a report distribution list. Require an approved version and an authorised recipient. Do not deliver. Report, version, status | Name, requested, authorised", ([report, version, state], rows) => {
  if (state !== "approved" || version === "-") return "Hold " + report + " pending version approval.";
  requireValue(rows.every(([, requested, allowed]) => [requested, allowed].every(x => x === "yes" || x === "no")));
  return report + " version " + version + ". " + (rows.filter(r => r[1] === "yes")
    .map(([person, , allowed]) => person + (allowed === "yes" ? " eligible" : " hold, outside approved list")).join(". ") || "No recipients requested.");
});

export function preview(text: string): string | null {
  const [header, data, extra] = text.trim().split(/\.\s+Data:\s*/i);
  const operation = operations.get(header!.toLowerCase());
  if (!operation) return null;
  try {
    requireValue(data && !extra && data.length <= 3500);
    const schema = header!.split(". ").at(-1)!.split(" | ");
    const rows = data.split("|").map((line, i) => {
      const cells = line.split(",").map(x => x.trim());
      requireValue(cells.length === schema[Math.min(i, schema.length - 1)]!.split(",").length &&
        cells.every(x => /^[A-Za-z0-9.+():/ -]{1,80}$/.test(x)) && cells[0] !== "-");
      return cells as Row;
    });
    const parameters = schema.length === 2 ? rows.shift()! : rows[0]!;
    requireValue(rows.length);
    return operation(parameters, rows);
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    return "Review required. Check the worksheet columns, dates, amounts and missing values.";
  }
}

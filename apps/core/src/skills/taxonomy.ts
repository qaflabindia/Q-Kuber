/**
 * Catalogue presentation for imported skills: a readable title, a subject group, the source collection
 * and the edition, all derived from the catalogue's own metadata (name, description, source path).
 * Nothing here changes which pinned version a control applies to; editions of one name stay separate records.
 */
import type { ImportedSkill } from "./catalogue.ts";

export interface SkillGroup { id: string; label: string; blurb: string }

/** Subject groups, in the order a finance workspace is most likely to need them. */
export const SKILL_GROUPS: readonly SkillGroup[] = [
  { id: "finance", label: "Finance and accounting", blurb: "Close, reconciliations, journals, payables, payroll, tax, audit and reporting" },
  { id: "legal", label: "Legal, risk and compliance", blurb: "Contracts, policies, compliance checks and risk reviews" },
  { id: "operations", label: "Operations and productivity", blurb: "Processes, vendors, planning, status reports and daily routines" },
  { id: "product", label: "Product management", blurb: "Specs, roadmaps, sprint planning, competitive briefs and stakeholder updates" },
  { id: "people", label: "People and HR", blurb: "Hiring, onboarding, performance and organisation planning" },
  { id: "sales", label: "Sales and customers", blurb: "Pipeline, accounts, outreach, support and customer health" },
  { id: "marketing", label: "Marketing and content", blurb: "Campaigns, SEO, ads, copy, social posts and brand voice" },
  { id: "data", label: "Data and analytics", blurb: "Queries, dashboards, charts and statistical analysis" },
  { id: "documents", label: "Documents and presentations", blurb: "Word, PDF, spreadsheets, slides and written communication" },
  { id: "design", label: "Design and interfaces", blurb: "User interface design, design systems, animation and brand assets" },
  { id: "media", label: "Video, images and media", blurb: "Video production, captions, images and generative art" },
  { id: "engineering", label: "Software engineering", blurb: "Code review, testing, debugging, release and browser QA" },
  { id: "agent", label: "Agent and AI methods", blurb: "Planning, memory, prompting, skill writing and model evaluation" },
  { id: "integrations", label: "Connected apps", blurb: "Zoom, Slack, Google Workspace, Shopify and desktop tools" },
  { id: "research", label: "Science and research", blurb: "Literature, clinical and laboratory research methods" },
  { id: "other", label: "Other", blurb: "Skills that fit no other group" },
] as const;
export const groupById = new Map(SKILL_GROUPS.map((g) => [g.id, g]));
const ORDER = new Map(SKILL_GROUPS.map((g, i) => [g.id, i]));
export const groupOrder = (id: string) => ORDER.get(id) ?? SKILL_GROUPS.length;

/** Plugins whose every skill belongs to one subject. */
const PLUGIN_GROUP: Record<string, string> = {
  finance: "finance", "claude-for-financial-advisors": "finance",
  legal: "legal", operations: "operations", productivity: "operations", "enterprise-search": "operations",
  "product-management": "product", "human-resources": "people", sales: "sales", "customer-support": "sales",
  marketing: "marketing", "brand-voice": "marketing", postiz: "marketing",
  data: "data", "pdf-viewer": "documents", design: "design", engineering: "engineering",
  "zoom-plugin": "integrations", "slack-by-salesforce": "integrations", "desktop-commander": "integrations",
  "bio-research": "research", "cowork-plugin-management": "agent", council: "agent",
};

/** Keyword rules for everything else. A match in the name counts three times a match in the description. */
const RULES: Record<string, RegExp> = {
  finance: /\b(account(ing|ant)?s?|ledger|journal[- ]entr|reconcil\w*|invoic\w*|payables?|receivables?|payroll|tax(es)?|bookkeep\w*|cash[- ]?flow|month[- ]end|close[- ]month|financ\w*|budget\w*|expenses?|financial audit|audit support|sox|variance|revenue recognition|bills?|portfolio|invest(ment|ments|ing|or|ors)?|estate|wealth|ap[- ]processor|ledgers?|quickbooks|xero)\b/i,
  legal: /\b(legal|contracts?|nda|complian\w*|regulat\w*|governance|policy|policies|privacy|gdpr|risk|lawyer|terms)\b/i,
  operations: /\b(operations?|process(es)?|runbooks?|vendors?|capacity|procurement|logistics|inventory|restock|status report|task management|standup|calendar|schedul\w*|morning|briefing|meeting|inbox|productivity|adhd|focus)\b/i,
  people: /\b(hr|human resources|hiring|recruit\w*|candidates?|interview\w*|onboard\w*|talent|job post|performance review|org(anisation|anization)? plan\w*|compensation|employees?|offer letter)\b/i,
  sales: /\b(sales|pipeline|deals?|prospect\w*|leads?|crm|outreach|cold[- ]email|accounts? (plan|research|tiering)|customers?|churn|renewal|forecast|quota|revops|referrals?|support tickets?|objection|win[- ]loss)\b/i,
  marketing: /\b(marketing|seo|ads?|advertis\w*|campaigns?|copy(writing)?|copy[- ]edit\w*|social|linkedin|tiktok|instagram|newsletter|brand(ing|kit)?|content strateg\w*|influencer|launch|cro|aso|landing page|posts?|hooks?|pricing|paywalls?|popups?|signup|lead magnets?|public relations|community|positioning|offers?|email sequences?|drip|lifecycle email|directory submissions|blog\w*|content (ideas|matrix|pillars)|profile|voice profile|site architecture)\b/i,
  data: /\b(data|analytics?|dashboards?|sql|quer(y|ies)|statistic\w*|visuali[sz]\w*|charts?|metrics|kpis?|spreadsheet analysis|a\/b test\w*|ab[- ]testing|attribution|experiments?)\b/i,
  documents: /\b(docx|word documents?|pdfs?|pptx|powerpoint|slides?|slideshows?|presentations?|xlsx|spreadsheets?|excel|documents?|docs|memos?|writing|reports? builder|internal comms|communications?|diagrams?|co-?author\w*|humani[sz]\w*|proposals?|grant)\b/i,
  design: /\b(design\w*|ui|ux|user interface|front[- ]?end|figma|css|tailwind|themes?|typography|animations?|gsap|motion|visual|brutalist|minimalist|taste|apple|layout|components?|banners?)\b/i,
  media: /\b(videos?|remotion|hyperframes|captions?|reels|youtube|thumbnails?|images?|imagegen|gifs?|music|audio|podcast|talking[- ]head|explainer|infographic|carousel|art|canvas|p5|generative|photo)\b/i,
  engineering: /\b(code|coding|software|engineering|git|branch|pull request|prs?|review(ing)? code|tests?|testing|tdd|debug\w*|deploy\w*|releases?|ci|api|sdk|mcp|ios|swift|xcode|node\.?js|python|typescript|react|webapp|browser|qa|benchmark\w*|security|cso|refactor\w*|devex|dx|build|repo(sitory)?|worktrees?|hosting|canary|chaincode)\b/i,
  agent: /\b(sycophan\w*|conversation|agents?|agentic|skills?|subagents?|prompt\w*|llms?|models?|claude|codex|gpt|gemini|memory|memories|context|reasoning|council|plans?|planning|brainstorm\w*|evaluation|ragas|superpowers|token\w*|caveman|conscience|ethic\w*)\b/i,
  integrations: /\b(zoom|slack|google workspace|gmail|google drive|shopify|desktop commander|obsidian|connectors?|integrations?|chrome|computer use)\b/i,
  research: /\b(scientific|science|scientists?|biolog\w*|clinical|laborator\w*|lab|genom\w*|single[- ]cell|rna|preprints?|literature|academic|deep research|multiple sources)\b/i,
};
const RULE_ORDER = Object.keys(RULES);

const WORDS: Record<string, string> = {
  ab: "A/B", ai: "AI", api: "API", aso: "ASO", cli: "CLI", cro: "CRO", crm: "CRM", cso: "CSO", css: "CSS", csv: "CSV", devex: "DevEx",
  docx: "DOCX", dx: "DX", gif: "GIF", gpt: "GPT", gsap: "GSAP", hr: "HR", html: "HTML", ios: "iOS", kb: "KB", llm: "LLM", llms: "LLMs",
  mcp: "MCP", nda: "NDA", oauth: "OAuth", pdf: "PDF", pptx: "PPTX", pr: "PR", qa: "QA", rfp: "RFP", rtms: "RTMS", sdk: "SDK", seo: "SEO",
  sms: "SMS", smb: "SMB", sox: "SOX", sql: "SQL", ui: "UI", ux: "UX", xlsx: "XLSX", adhd: "ADHD", rc: "RC", nodejs: "Node.js",
  godaddy: "GoDaddy", github: "GitHub", gstack: "gstack", linkedin: "LinkedIn", youtube: "YouTube", tiktok: "TikTok", openclaw: "OpenClaw",
  opencode: "OpenCode", gbrain: "gbrain", ragas: "RAGAS", p5: "p5", "3d": "3D", aecc: "AECC", aitcc: "AITCC", algcc: "ALGCC",
};

/** "instrument-data-to-allotrope" → "Instrument data to allotrope"; known acronyms and brands keep their spelling. */
export function skillTitle(name: string): string {
  const parts = name.replace(/[_\s]+/g, "-").split("-").filter(Boolean);
  if (!parts.length) return name;
  const out = parts.map((p, i) => {
    const known = WORDS[p.toLowerCase()];
    if (known) return known;
    if (/\d/.test(p) && p.length <= 4) return p; // version-like tokens: "v1", "5"
    return i === 0 ? p.charAt(0).toUpperCase() + p.slice(1) : p.toLowerCase();
  });
  return out.join(" ").replace(/\bGPT (\d) (\d)\b/, "GPT-$1.$2");
}

const humanise = (s: string) => skillTitle(s.replace(/^\./, ""));

/** Where a skill came from: a plugin, a skill pack or a standalone definition, plus the edition within a pack. */
export function skillOrigin(source: string): { collection: string; edition: string | null } {
  const plugin = /plugins\/([^/]+)\//.exec(source);
  if (plugin) return { collection: humanise(plugin[1]!), edition: null };
  const gstack = /^skills\/gstack\/(\.[^/]+)\//.exec(source);
  if (gstack) return { collection: "gstack", edition: `${humanise(gstack[1]!)} edition` };
  if (source.startsWith("skills/gstack/")) return { collection: "gstack", edition: "Standard edition" };
  if (source.startsWith("desktop-app/")) return { collection: "Desktop app", edition: null };
  return { collection: "Standalone", edition: null };
}

/** Name prefixes of skill packs whose members belong together. */
const PACK_GROUP: [RegExp, string][] = [[/^(understand|ponytail)(-|$)/, "engineering"], [/^(gsap|remotion|hyperframes)(-|$)/, "media"], [/^zoom-|zoom$/, "integrations"]];
/** Rules that count only when the name matches: descriptions mention apps and brands in passing. */
const NAME_ONLY = new Set(["integrations"]);

/** A record copied into several places takes its origin from the most specific one: a plugin or pack beats a standalone copy. */
const originOf = (skill: ImportedSkill) => {
  const origins = skill.sources.map(skillOrigin);
  return origins.find((o) => o.collection !== "Standalone" && o.collection !== "Desktop app") ?? origins[0] ?? { collection: "Standalone", edition: null };
};

/** The subject group for a skill: its plugin's subject when the plugin has one, otherwise the strongest keyword match. */
export function skillGroup(skill: Pick<ImportedSkill, "name" | "description" | "sources">): string {
  for (const source of skill.sources) {
    const plugin = /plugins\/([^/]+)\//.exec(source)?.[1];
    if (plugin && PLUGIN_GROUP[plugin]) return PLUGIN_GROUP[plugin]!;
  }
  for (const [re, group] of PACK_GROUP) if (re.test(skill.name)) return group;
  const name = skill.name.replace(/[-_]+/g, " "), text = skill.description.slice(0, 600);
  let best = "other", score = 0;
  for (const id of RULE_ORDER) {
    const re = RULES[id]!, g = new RegExp(re.source, "gi");
    const s = (name.match(g)?.length ?? 0) * 3 + (NAME_ONLY.has(id) ? 0 : Math.min(3, text.match(g)?.length ?? 0));
    if (s > score) { best = id; score = s; }
  }
  if (best === "other" && skill.sources.some((x) => x.includes("gstack")) ) return "engineering";
  return best;
}

/** Skills that share a name are one entry only when they come from the same family (pack, plugin or standalone). */
const family = (s: ImportedSkill) => {
  if (s.sources.some((x) => x.includes("/gstack/") || x.startsWith("skills/gstack")) || /\(gstack\)\s*$/.test(s.description)) return "gstack";
  return /plugins\/([^/]+)\//.exec(s.sources[0] ?? "")?.[1] ?? "standalone";
};

/** Folded YAML descriptions ("description: >") were imported as the title; read the real text from the pinned body. */
export function frontmatterDescription(body: string): string | null {
  const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(body)?.[1];
  if (!fm) return null;
  const m = /^description:[ \t]*(.*)$/m.exec(fm);
  if (!m) return null;
  const head = m[1]!.trim();
  if (head && !/^[>|][+-]?$/.test(head)) return head.replace(/^["']|["']$/g, "");
  const lines: string[] = [];
  for (const line of fm.slice(m.index + m[0].length).split(/\r?\n/).slice(1)) { if (/^\S/.test(line)) break; lines.push(line.trim()); }
  return lines.join(" ").replace(/\s+/g, " ").trim() || null;
}

export interface CatalogueEntry {
  /** One row per skill name; editions are the distinct pinned versions that share it. */
  key: string; name: string; title: string; description: string; group: string; groupLabel: string;
  collections: string[]; editions: { skill: ImportedSkill; collection: string; edition: string | null }[];
  search: string;
}

/** Collapse the catalogue into one entry per name, each with its editions, group and readable title. */
export function catalogueEntries(skills: readonly ImportedSkill[], body: (s: ImportedSkill) => string | null = () => null): CatalogueEntry[] {
  const byKey = new Map<string, ImportedSkill[]>();
  for (const s of skills) { const k = `${s.name}|${family(s)}`; byKey.set(k, [...(byKey.get(k) ?? []), s]); }
  const readable = (s: ImportedSkill) => {
    if (s.description.length >= 40 && !/^Conductor host:/.test(s.description)) return s.description;
    const text = body(s), better = text ? frontmatterDescription(text) : null;
    return better && better.length > s.description.length ? better : s.description;
  };
  return [...byKey.entries()].map(([key, list]) => {
    const name = list[0]!.name;
    const editions = list.map((skill) => ({ skill, ...originOf(skill) }))
      .sort((a, b) => (a.edition === "Standard edition" ? -1 : 0) - (b.edition === "Standard edition" ? -1 : 0)
        || (a.edition ?? "").localeCompare(b.edition ?? "") || a.collection.localeCompare(b.collection));
    // The fullest description reads best; editions of a pack often carry a one-line stub.
    const description = list.map(readable).sort((a, b) => b.length - a.length)[0]!;
    const votes = new Map<string, number>();
    for (const s of list) { const g = skillGroup({ ...s, description }); votes.set(g, (votes.get(g) ?? 0) + 1); }
    const group = [...votes.entries()].sort((a, b) => b[1] - a[1] || groupOrder(a[0]) - groupOrder(b[0]))[0]![0];
    const title = skillTitle(name), collections = [...new Set(editions.map((e) => e.collection))];
    return { key, name, title, description, group, groupLabel: groupById.get(group)!.label, collections, editions,
      search: `${name} ${title} ${description} ${groupById.get(group)!.label} ${collections.join(" ")} ${list.flatMap((s) => s.sources).join(" ")}`.toLowerCase() };
  });
}

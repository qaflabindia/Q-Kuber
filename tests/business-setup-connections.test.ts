/**
 * ORG-12: setting up a new business takes the workspace's own model provider, message service and OTP
 * service as an optional second step (laksh, 15 November 2026), using the very same panels, endpoints,
 * sealing, step-up and audit as Settings → Admin; and a founding owner can set up mail alone and make
 * the tested address their recovery email.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ROOT } from "./helpers.ts";

const web = (p: string) => readFileSync(join(ROOT, "apps", "web", "src", p), "utf8");

describe("ORG-12 new-business setup: connections step", () => {
  it("sends whoever can manage settings from opening the books to the connections step; others go to their books", () => {
    const action = web("routes/setup/+page.server.ts");
    expect(action).toMatch(/\["superuser", "owner", "admin"\]\.includes\(s\.role\) \? "\/setup\/connections" : "\/"/);
    const load = web("routes/setup/connections/+page.server.ts");
    expect(load).toContain('me.permissions.includes("settings.manage")');
    expect(load).toContain('throw redirect(303, "/setup")');   // books first
    // The step keeps the bare setup layout once the books are open.
    expect(web("routes/+layout.server.ts")).toContain('if (url.pathname.startsWith("/setup")) return { session: s, shell: null };');
  });

  it("uses the Admin screen's own panels (one way to store a key), each optional, with a way to skip", () => {
    const page = web("routes/setup/connections/+page.svelte");
    // The model panel moved to a shared component; Admin and setup import the same file.
    expect(page).toContain('import LlmProvider from "$lib/components/LlmProvider.svelte";');
    expect(web("routes/settings/admin/+page.svelte")).toContain('import LlmProvider from "$lib/components/LlmProvider.svelte";');
    for (const panel of ["MailService", "OtpService"]) expect(page).toContain(`import ${panel} from "../../settings/admin/${panel}.svelte";`);
    expect(page.match(/<span class="opt">\{t\("Optional"\)\}<\/span>/g)?.length).toBe(3);
    expect(page).toMatch(/Skip for now/);
    expect(web("routes/settings/admin/+page.svelte")).toContain("<OtpService ");
    expect(web("routes/settings/admin/integrations/+server.ts")).toContain('b.kind !== "otp"');
  });

  it("checks a model key right after saving it and offers the processing approval in the same panel", () => {
    const llm = web("lib/components/LlmProvider.svelte");
    expect(llm).toContain('await test("Saved. ");');
    expect(llm).toContain('readiness.code === "needs_approval"');
    expect(llm).toContain('fetch("/settings/admin/processing"');
  });

  it("lets a founding owner with no recovery email test mail to any address and make it their recovery email", () => {
    const mail = web("routes/settings/admin/MailService.svelte");
    expect(mail).toContain("Use as my recovery email");
    expect(mail).toContain('fetch("/settings/account/recovery-email"');
    expect(mail).toContain("(!rec?.verifiedAt && !testTo.trim())");
  });
});

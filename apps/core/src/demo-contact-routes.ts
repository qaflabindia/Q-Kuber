/**
 * The demo organisations' front door. With platform mail set up, the shared guest sign-in first asks who is there
 * (modules/identity/src/demo-contacts.ts); no one is signed in during these calls.
 *
 *   POST /v1/tenants/_/identity/demo-contact/mode     { required }
 *   POST /v1/tenants/:t/identity/demo-contact/code    { name, email, phone, organisation } → { contact, email, whatsapp }; the code is sent
 *   POST /v1/tenants/:t/identity/guest-signin         { contact, code } (nothing needed when not required)
 *
 * The code goes by email and, when WhatsApp is set up (apps/core/src/whatsapp.ts), to the mobile number too: either shows a person is there.
 * The team hears of each confirmed visitor at KUBER_CONTACT_EMAIL. KUBER_DEMO_CONTACT=off switches the form off.
 */
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { DEMO_CODE_TTL_MS, IdentityError, normalizeEmail, normalizePhone } from "@kuber/identity";
import type { Cell } from "./cell.ts";
import { composeMail, type Mailer } from "./mailer.ts";
import type { WhatsAppSender } from "./whatsapp.ts";

export interface DemoContactRouteDeps {
  ceremony: (req: FastifyRequest) => string;
  startingSession: (req: FastifyRequest) => string | null;
  /** The platform's mail service; null: no form, the guest sign-in is direct. */
  mailer: Mailer | null;
  /** WhatsApp for the same code, when set up; the code always goes by email too. */
  whatsapp?: WhatsAppSender | null;
  /** Where confirmed visitors are reported. */
  contact: string;
}

/** One line of what a stranger typed, without anything a mail template could read as markup. */
const line = (max: number) => z.string().transform((s) => s.replace(/[<>\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim()).pipe(z.string().max(max));

export function registerDemoContactRoutes(app: FastifyInstance, cell: Cell, d: DemoContactRouteDeps) {
  if (d.mailer) {
    // Requests whose code is never entered are deleted every ten minutes, not only when someone next asks for a code.
    const sweep = setInterval(() => { cell.identity.demoContacts.purgeExpired().catch(() => console.error(JSON.stringify({ msg: "demo contact sweep failed" }))); }, 10 * 60_000);
    sweep.unref();
    app.addHook("onClose", async () => clearInterval(sweep));
  }
  const demoOnly = (tenant: string) => {
    if (!cell.identity.guestWorkspaces.includes(tenant)) throw new IdentityError("forbidden", `workspace ${tenant} is not open to guests`, 403);
  };

  app.post<{ Params: { tenant: string } }>("/v1/tenants/:tenant/identity/demo-contact/mode", async (req) => {
    d.ceremony(req);
    return { required: !!d.mailer };
  });

  app.post<{ Params: { tenant: string } }>("/v1/tenants/:tenant/identity/demo-contact/code", async (req, reply) => {
    const tenant = d.ceremony(req);
    demoOnly(tenant);
    if (!d.mailer) throw new IdentityError("demo_direct", "the demo is open without a code here", 409);
    const b = z.object({ name: line(80), email: z.string().max(320), phone: z.string().max(32), organisation: line(120).default("") }).strict().parse(req.body);
    if (b.name.length < 2) throw new IdentityError("bad_name", "enter your name");
    const email = normalizeEmail(b.email.replace(/[<>]/g, ""));
    if (!email) throw new IdentityError("bad_email", "enter one email address, like name@example.com");
    const phone = normalizePhone(b.phone);
    if (!phone) throw new IdentityError("bad_phone", "enter your mobile number, 8 to 15 digits, with the country code");
    const r = await cell.identity.demoContacts.request({ name: b.name, email, phone, organisation: b.organisation, workspace: tenant });
    // The same code goes by email and, if set up, WhatsApp. One working channel is enough; both failing is an error.
    const [byEmail, byWhatsapp] = await Promise.allSettled([
      d.mailer.send(composeMail(email, "Your Q-Kuber demo code", [
        `Your code is ${r.code}`,
        `Enter it on the sign-in page to open the demo organisation. It works once, for ${DEMO_CODE_TTL_MS / 60_000} minutes.`,
      ], undefined, "If you did not ask for this, ignore this email.")),
      d.whatsapp ? d.whatsapp.sendCode(phone, r.code) : Promise.reject(new Error("off")),
    ]);
    // Provider errors often name the recipient: nothing of them goes to the log or the page.
    if (byEmail.status === "rejected") console.error(JSON.stringify({ msg: "demo code email failed", tenant }));
    if (byWhatsapp.status === "rejected" && d.whatsapp) console.error(JSON.stringify({ msg: "demo code whatsapp failed", tenant }));
    if (byEmail.status === "rejected" && byWhatsapp.status === "rejected") throw new IdentityError("mail_failed", "we could not send the code just now: try again in a moment", 502);
    return reply.code(202).send({ contact: r.token, email: byEmail.status === "fulfilled", whatsapp: byWhatsapp.status === "fulfilled" });
  });

  // The shared guest Superuser of a workspace listed in KUBER_GUEST_WORKSPACES (refused for any other).
  app.post<{ Params: { tenant: string } }>("/v1/tenants/:tenant/identity/guest-signin", async (req) => {
    const tenant = d.ceremony(req);
    demoOnly(tenant);
    const b = z.object({ contact: z.string().max(128).optional(), code: z.string().max(12).optional() }).parse(req.body ?? {});
    if (!d.mailer) return cell.identity.guestSignIn(tenant, d.startingSession(req));
    if (!b.contact || !b.code) throw new IdentityError("demo_contact_required", "enter your details and the emailed code to open a demo organisation", 403);
    const c = await cell.identity.demoContacts.confirm(b.contact, b.code, tenant);
    const member = await cell.identity.guestSignIn(tenant, d.startingSession(req));
    void d.mailer.send(composeMail(d.contact, "Q-Kuber demo visitor", [
      `Name: ${c.name}`, `Email: ${c.email}`, `Mobile: ${c.phone}`, `Organisation: ${c.organisation || "not given"}`, `Demo opened: ${c.workspace}`,
      "The code went to the email address and, where WhatsApp could be reached, to the mobile number. Entering it shows access to one of them; the mobile number is not checked separately.",
    ])).catch(() => console.error(JSON.stringify({ msg: "demo visitor notice failed", tenant })));
    return member;
  });
}

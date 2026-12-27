<script lang="ts">
  import { page } from "$app/state";
  import BrandImg from "$lib/components/BrandImg.svelte";

  // A legal notice: it is published in English, and every statement in it describes what the product does.
  // When a provider, a storage place or a retention period changes, change it here and move the date.
  const UPDATED = "15 December 2026";
  const CONTACT = "crew@qkuber.com";
  const SECTIONS = [
    ["who", "Who we are"],
    ["scope", "Whose data, and who decides"],
    ["collect", "What we collect"],
    ["use", "Why we use it"],
    ["ai", "AI, voice and document reading"],
    ["share", "Who else handles it"],
    ["where", "Where it is kept"],
    ["security", "How it is protected"],
    ["keep", "How long we keep it, and erasure"],
    ["cookies", "Cookies and browser storage"],
    ["rights", "Your rights"],
    ["children", "Children"],
    ["changes", "Changes, law and contact"],
  ] as const;
</script>

<svelte:head><title>Product privacy · Q-Kuber</title></svelte:head>

<div class="privacy">
  <!-- Signed in, the app's own menu surrounds the page: no second header or footer. -->
  {#if !page.data.shell}<header class="bar">
    <a class="brand" href="/"><BrandImg size={38} /><span>Q-Kuber</span></a>
    <nav aria-label="Site"><a href="/help">Help</a><a class="btn" href="/">Back to Q-Kuber</a></nav>
  </header>{/if}

  <main>
    <div class="intro">
      <div class="eyebrow">Product privacy</div>
      <h1>Your books are yours.</h1>
      <p class="lede">This notice explains what Q-Kuber, the quantum accountant, does with personal and business data: what it holds, where, who else touches it, and how you get it back or have it erased.</p>
      <p class="faint">Effective and last updated: {UPDATED}</p>
    </div>

    <div class="layout">
      <nav class="toc panel" aria-label="On this page">
        <ol>{#each SECTIONS as [id, title]}<li><a href="#{id}">{title}</a></li>{/each}</ol>
      </nav>

      <article class="panel">
        <section id="who">
          <h2>1. Who we are</h2>
          <p>Q-Kuber is accounting software from QAF Lab India, a project of <strong>Gigkri Technology Private Limited</strong> (CIN U72900TZ2022PTC039478), Block H2, Phase 1, Adam Villas, Vatsa Road, Chennai, Tamil Nadu 600056, India. In this notice “we” and “us” mean that company, and “you” means anyone who uses Q-Kuber or whose data is in it.</p>
          <p>For every privacy question, request or complaint, write to <a href="mailto:{CONTACT}">{CONTACT}</a>.</p>
        </section>

        <section id="scope">
          <h2>2. Whose data, and who decides</h2>
          <p><strong>Your account</strong> (your name, email address, passkeys and how you use the service): we decide how this is handled, as described here.</p>
          <p><strong>Your workspace's books</strong> (entries, documents, customers, suppliers, employees and everything else your organisation puts in): your organisation decides what goes in and why. We process it on its behalf and on its instructions. If your details are in another organisation's books, ask that organisation first; we will help it answer you.</p>
        </section>

        <section id="collect">
          <h2>3. What we collect</h2>
          <ul>
            <li><strong>Account details:</strong> name, email address, your role in a workspace, and the public part of your passkey.</li>
            <li><strong>Business details:</strong> legal name, addresses, country and tax registrations such as GSTIN or PAN that you enter.</li>
            <li><strong>Accounting records:</strong> journals, ledgers, parties, invoices, bills, assets, stock, loans, payroll schedules and tax working papers, including any personal details inside them.</li>
            <li><strong>Documents and messages you bring in:</strong> scans, photos, statements, attachments, and the questions and instructions you type or speak to the assistant.</li>
            <li><strong>Connections you approve:</strong> for example a mailbox for bank alerts, from which only the senders you name are read, or a bank or tool integration.</li>
            <li><strong>Payments for Q-Kuber:</strong> the plan, amount and payment reference. Card, bank and UPI details are entered with our payment processor and are not stored by us.</li>
            <li><strong>Technical records:</strong> a record of who changed what in your workspace. Q-Kuber uses your IP address briefly, in memory, to slow down repeated failed sign-ins and sign-up requests; we do not save it in your records or in a request log. Our cloud host may keep network logs of its own.</li>
          </ul>
          <p><strong>Demo visitors:</strong> before a demo organisation opens, we ask for your name, email address and mobile number (and, if you wish, your organisation), and send you a code, by email and WhatsApp, to show you are a person. The WhatsApp message is sent through MSG91 and Meta. We use these to give you access, to stop misuse and to contact you about Q-Kuber. If the code is not entered, the details are deleted within about twenty minutes of the code expiring. When it is entered, we keep the details, and our team is told by email who you are, until you ask us to delete them, by writing to <a href="mailto:{CONTACT}">{CONTACT}</a>.</p>
          <p>Anything you type inside the shared Guest demonstration can be seen by other visitors. Do not put real information in it.</p>
        </section>

        <section id="use">
          <h2>4. Why we use it</h2>
          <ul>
            <li>To provide the service: keep your books, prepare reports and statutory working papers, and carry out what you ask.</li>
            <li>To sign you in, protect accounts and stop abuse.</li>
            <li>To keep a tamper-evident audit trail, which accounting requires.</li>
            <li>To send service messages such as sign-up, recovery and notification email.</li>
            <li>To take payment, answer support requests and meet our legal duties.</li>
          </ul>
          <p>We rely on your consent, on the agreement to provide the service to you or your organisation, and on obligations the law places on us. You can withdraw a consent at any time; what was already done lawfully stays done. We do not use your books to train AI models of our own.</p>
        </section>

        <section id="ai">
          <h2>5. AI, voice and document reading</h2>
          <p>Q-Kuber works with built-in rules until your workspace chooses an AI provider in its settings and approves where the processing may happen. After that, the parts of your data needed for a task (for example a question, the figures it needs, or a document being read) are sent to the provider your workspace chose, which may be outside India. That provider's own terms also apply.</p>
          <p>Providers a workspace can choose include Anthropic, OpenAI, Google, Mistral, Groq, Together AI, OpenRouter, or a server of your own. Voice uses OpenAI or Sarvam AI, and only within the location your workspace approved. Switching a provider off stops further processing by it.</p>
          <p>AI output can be wrong. Entries drafted by the assistant follow your workspace's review and approval controls, and the responsibility for the books and returns stays with your organisation.</p>
          <p>The iPhone app asks your permission before using the camera, microphone or speech recognition.</p>
        </section>

        <section id="share">
          <h2>6. Who else handles it</h2>
          <div class="scroll">
            <table class="table">
              <thead><tr><th>Provider</th><th>What for</th><th>When</th></tr></thead>
              <tbody>
                <tr><td>Google Cloud</td><td>Servers, storage and backups</td><td>Always</td></tr>
                <tr><td>MSG91, with Meta (WhatsApp)</td><td>Delivering service email and demo codes by WhatsApp</td><td>When we email or message you</td></tr>
                <tr><td>Razorpay</td><td>Taking payment</td><td>When you buy a plan</td></tr>
                <tr><td>Your chosen AI or voice provider</td><td>Assistant, voice and document reading</td><td>Only after your workspace approves it</td></tr>
                <tr><td>Services you connect</td><td>Whatever the connection is for</td><td>Only when you connect them</td></tr>
              </tbody>
            </table>
          </div>
          <p>Inside your workspace, people see what their role allows, including any accountant, auditor, investor, customer or supplier your administrators invite. We disclose data outside this list only when a law, court or authority lawfully requires it, to protect people or the service, or as part of a merger or transfer of the business, in which case this notice continues to protect it.</p>
        </section>

        <section id="where">
          <h2>7. Where it is kept</h2>
          <p>The service runs on Google Cloud in <strong>Singapore</strong>. Encrypted backups are kept on Google Cloud in <strong>Mumbai, India</strong>. AI, voice, email and payment providers process data where they operate. By using Q-Kuber you understand that your data is processed outside your own country where this is needed to provide the service.</p>
        </section>

        <section id="security">
          <h2>8. How it is protected</h2>
          <ul>
            <li>Encrypted connections between you and the service.</li>
            <li>Passkey sign-in, with a fresh passkey confirmation for sensitive actions.</li>
            <li>Each workspace's records and stored secrets are encrypted with keys of its own.</li>
            <li>Role-based access, so people see only what their job needs.</li>
            <li>Ledger entries are chained to each other, so a change to a past entry can be detected.</li>
            <li>Encrypted nightly backups, which we test by restoring one every week.</li>
          </ul>
          <p>No system is perfectly secure. If a breach affects your data, we will tell you and the authorities as the law requires. If you find a weakness, please write to <a href="mailto:{CONTACT}">{CONTACT}</a>.</p>
        </section>

        <section id="keep">
          <h2>9. How long we keep it, and erasure</h2>
          <p>We keep your data while your workspace is open. Accounting and tax law may require your organisation to keep books for several years, so download what you need before asking for erasure: reports and ledgers can be exported at any time, and an administrator can download a copy of the workspace.</p>
          <p>To close a workspace and erase it, write to <a href="mailto:{CONTACT}">{CONTACT}</a> from an administrator's address. We delete the workspace's encryption keys, which makes its stored records unreadable, and delete its readable copies. This cannot be undone. Encrypted backups expire after 35 days, so erasure is complete in backups within 42 days at most. What remains is a record that the erasure happened and one-way fingerprints of the old ledger entries, from which no names, amounts or descriptions can be recovered.</p>
          <p>Error and security logs are kept only as long as needed for security and fault-finding. Payment and tax records about your purchase are kept as long as the law requires.</p>
        </section>

        <section id="cookies">
          <h2>10. Cookies and browser storage</h2>
          <p>We use only what the service needs to work. No advertising or analytics cookies are set.</p>
          <ul>
            <li><strong>Sign-in cookie:</strong> keeps you signed in, for up to 12 hours. It is encrypted.</li>
            <li><strong>Passkey cookie:</strong> holds a sign-in in progress for five minutes.</li>
            <li><strong>Language cookie:</strong> remembers your language.</li>
            <li><strong>Browser storage:</strong> remembers choices on your device, such as theme, menu, guided tours and saved report layouts. Clearing your browser removes them.</li>
          </ul>
          <p>The payment page loads our payment processor's checkout, which may set its own cookies.</p>
        </section>

        <section id="rights">
          <h2>11. Your rights</h2>
          <p>Under India's Digital Personal Data Protection Act, 2023 and other laws that may apply to you, you can ask to:</p>
          <ul>
            <li>see the personal data we hold about you and how it is used;</li>
            <li>correct or complete it;</li>
            <li>erase it, where no law requires it to be kept;</li>
            <li>withdraw a consent;</li>
            <li>nominate someone to act for you if you die or cannot act;</li>
            <li>raise a grievance about how your data has been handled.</li>
          </ul>
          <p>Write to <a href="mailto:{CONTACT}">{CONTACT}</a>. We may ask you to show that you are who you say you are, and we aim to reply within 30 days. Posted accounting entries are corrected by a new entry, not by rewriting history. If our answer does not satisfy you, you may complain to the Data Protection Board of India or your local data protection authority.</p>
        </section>

        <section id="children">
          <h2>12. Children</h2>
          <p>Q-Kuber is for businesses and adults. It is not meant for anyone under 18 to hold an account. If you believe a child has one, tell us and we will remove it.</p>
        </section>

        <section id="changes">
          <h2>13. Changes, law and contact</h2>
          <p>We may update this notice as the product or the law changes. The date at the top shows the latest version, and we will tell account holders about major changes before they take effect.</p>
          <p>This notice is governed by the laws of India, and the courts at Chennai, Tamil Nadu have jurisdiction, without taking away any right your own law gives you.</p>
          <p>Contact for all matters, including grievances: <a href="mailto:{CONTACT}">{CONTACT}</a></p>
        </section>
      </article>
    </div>
  </main>

  {#if !page.data.shell}<footer><span>Q-Kuber by QAF Lab India</span><nav aria-label="Footer"><a href="/">Home</a><a href="/help">Help</a><a href="/signin">Sign in</a></nav></footer>{/if}
</div>

<style>
  .privacy { min-height: 100vh; display: grid; grid-template-rows: auto 1fr auto; }
  .bar, main, footer { width: 100%; max-width: 78rem; margin-inline: auto; padding-inline: clamp(16px, 4vw, 40px); }
  .bar { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px; padding-block: 18px; padding-right: clamp(64px, 6vw, 72px); }
  .brand { display: flex; align-items: center; gap: 10px; font-family: var(--serif); font-size: 24px; }
  .bar nav, footer nav { display: flex; align-items: center; gap: 18px; font-size: 14px; }
  main { padding-block: clamp(18px, 4vw, 48px) 56px; display: grid; gap: clamp(20px, 3vw, 36px); }
  .intro { display: grid; gap: 10px; }
  h1 { font-size: clamp(34px, 1.4rem + 3.4vw, 60px); }
  .lede { max-width: 62ch; margin: 0; font-size: clamp(16px, 0.9rem + 0.5vw, 19px); color: var(--text-2); }
  .intro .faint { margin: 0; font-size: 13px; }
  .layout { display: grid; grid-template-columns: 16rem minmax(0, 1fr); gap: var(--gap); align-items: start; }
  .toc { position: sticky; top: 14px; padding: 14px 10px; margin: 0; }
  .toc ol { list-style: none; margin: 0; padding: 0; display: grid; gap: 1px; counter-reset: s; }
  .toc a { display: block; padding: 7px 12px; border-radius: var(--r-md); font-size: 13.5px; color: var(--text-2); }
  .toc a:hover { background: var(--brass-wash); color: var(--text); }
  article { padding: clamp(18px, 3.4vw, 46px); margin: 0; min-width: 0; }
  section { scroll-margin-top: 16px; margin: 0; }
  section + section { margin-top: 30px; padding-top: 28px; border-top: 1px solid var(--line-soft); }
  article h2 { margin-bottom: 12px; }
  article p, article ul { max-width: 72ch; margin: 0 0 12px; }
  article ul { padding-left: 20px; display: grid; gap: 7px; }
  article li::marker { color: var(--brass); }
  article a { color: var(--brass-2); text-decoration: underline; text-underline-offset: 3px; }
  .scroll { overflow-x: auto; margin-bottom: 12px; }
  footer { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 12px; padding-block: 24px; border-top: 1px solid var(--line-soft); color: var(--text-2); font-size: 14px; }
  @media (max-width: 860px) {
    .layout { grid-template-columns: minmax(0, 1fr); }
    .toc { position: static; }
    th, td { font-size: 12.5px; }
  }
</style>

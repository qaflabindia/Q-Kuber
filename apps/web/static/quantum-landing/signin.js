/*
 * The sign-in and create-workspace forms on the home page. They call the same endpoints as /signin
 * (routes/signin/+page.svelte); a browser without the built-in passkey JSON helpers is sent there instead.
 */
(() => {
  const form = document.getElementById("auth");
  if (!form) return;                                     // signed in: there is no form
  const $ = (id) => document.getElementById(id);
  const REMEMBER = "kuber-workspace";                    // the same key /signin uses
  const emailFirst = form.dataset.emailFirst === "1";
  let mode = "signin", invited = false, askWorkspace = false, busy = false;

  const TITLES = { signin: ["Sign in", "Welcome back"], register: ["Create your workspace", "Welcome"],
    join: ["Join your team", "You're invited"], recover: ["Lost your passkey?", "Reset by email"] };
  const shown = () => ({
    email: mode === "register" || mode === "recover",
    workspace: mode === "recover" || (mode === "join" && !invited) || (mode === "signin" && askWorkspace),
    name: mode === "register" || mode === "join",
    code: mode === "join" && !invited,
  });
  const say = (text, kind) => { const m = $("au-message"); m.textContent = text; m.className = kind || "error"; m.hidden = !text; };
  const label = () => busy ? "Working…" : mode === "signin" ? "Sign in with a passkey" : mode === "join" ? "Join"
    : mode === "recover" ? "Email me a reset link" : emailFirst ? "Email me a link" : "Create account";

  function draw() {
    const show = shown();
    for (const [key, visible] of Object.entries(show)) {
      const input = $(`au-${key}`);
      input.closest(".field").hidden = !visible;
      input.disabled = !visible;                         // a hidden field must not block the form
    }
    $("au-workspace").required = mode === "join" || mode === "recover";
    $("au-kicker").textContent = TITLES[mode][0];
    $("au-title").textContent = TITLES[mode][1];
    $("au-submit").textContent = label();
    $("au-submit").disabled = busy;
    $("au-switch").textContent = mode === "signin" ? "New here? Create your workspace" : "Already have an account? Sign in";
    $("au-join").hidden = mode !== "register";
    $("au-named").hidden = mode !== "signin" || askWorkspace;
    $("au-lost").hidden = mode !== "signin";
  }
  const to = (next) => { mode = next; say(""); draw(); };

  const post = async (url, body) => {
    const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    return { ok: r.ok, status: r.status, data: await r.json().catch(() => null) };
  };

  async function ask(url, body, done, failed) {
    const r = await post(url, body);
    say(r.data?.message ?? (r.ok ? done : failed), r.ok ? "notice" : "error");
  }

  async function passkey() {
    const Key = window.PublicKeyCredential;
    if (!Key?.parseCreationOptionsFromJSON || !Key.parseRequestOptionsFromJSON) {
      location.assign(mode === "register" ? "/signin?new" : "/signin");
      return;
    }
    const creating = mode === "register" || mode === "join";
    const workspace = $("au-workspace").disabled ? "" : $("au-workspace").value.trim();
    const name = $("au-name").value, email = $("au-email").value, code = $("au-code").value;
    const start = await post("/signin/passkey/options",
      mode === "register" ? { mode, name, email } : mode === "join" ? { mode: "register", workspace, name, code } : { mode, workspace });
    if (!start.ok) return say(start.data?.message ?? "Could not start sign-in.");
    const options = start.data.options;
    const credential = creating
      ? await navigator.credentials.create({ publicKey: Key.parseCreationOptionsFromJSON(options) })
      : await navigator.credentials.get({ publicKey: Key.parseRequestOptionsFromJSON(options) });
    const check = await post("/signin/passkey/verify", { response: credential.toJSON() });
    if (check.status === 409 && mode === "signin") askWorkspace = true;
    if (!check.ok) return say(check.data?.message ?? "That passkey was not accepted.");
    try {
      if (mode === "signin" && workspace) localStorage.setItem(REMEMBER, workspace);
      else localStorage.removeItem(REMEMBER);
    } catch { /* storage is off */ }
    location.assign(check.data.redirect);
  }

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    say(""); busy = true; draw();
    try {
      const email = $("au-email").value;
      if (mode === "recover") await ask("/signin/recover/request", { workspace: $("au-workspace").value, email },
        "If that address is your recovery email, a reset link is on its way.", "Could not ask for a reset link.");
      else if (mode === "register" && emailFirst) await ask("/signin/signup/request", { name: $("au-name").value, email },
        "Check your email.", "Could not send the link.");
      else await passkey();
    } catch (err) {
      say(err?.name === "NotAllowedError" ? "Passkey request was cancelled." : "Q-Kuber isn't reachable right now.");
    } finally { busy = false; draw(); }
  });

  $("au-switch").addEventListener("click", () => to(mode === "signin" ? "register" : "signin"));
  $("au-join").addEventListener("click", () => to("join"));
  $("au-named").addEventListener("click", () => { askWorkspace = true; draw(); });
  $("au-lost").addEventListener("click", () => to("recover"));
  /* The menu's and the page's own buttons open the form on the right tab. */
  document.querySelectorAll("[data-auth]").forEach((a) => a.addEventListener("click", () => to(a.dataset.auth)));

  const invite = new URLSearchParams(location.hash.slice(1));
  if (invite.get("workspace") && invite.get("code")) {
    $("au-workspace").value = invite.get("workspace"); $("au-code").value = invite.get("code");
    invited = true; mode = "join";
    history.replaceState(history.state, "", location.pathname + location.search);   // keep the code out of the address bar
  } else {
    if (new URLSearchParams(location.search).has("new")) mode = "register";
    try { const w = localStorage.getItem(REMEMBER); if (w) { $("au-workspace").value = w; askWorkspace = true; } } catch { /* storage is off */ }
  }
  draw();
})();

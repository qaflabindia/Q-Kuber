import html from "./page.html?raw";
import { banner, dateLabel, excerpt, link, type Post } from "$lib/blog";
import { identity, publicBlog } from "$lib/server/api";
import { guestWorkspaces } from "$lib/server/session";
import { ANY_WORKSPACE } from "@kuber/auth/workspace-id";
import type { RequestHandler } from "./$types";

/**
 * The 3D Quantum page: the public home page (routes/welcome), and /features/quantum for people signed in.
 * It is a document of its own, not a Svelte page: its full-screen styles and scripts (static/quantum-landing)
 * would clash with the app's.
 */
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** The articles a moderator has featured on the home page. */
const stories = (posts: Post[]) => posts.length ? `<section class="plain" id="blog">
      <p class="eyebrow">From the Q-Kuber Blog</p>
      <ul class="stories">${posts.map((p) => `<li><a href="${esc(link(p))}"><img loading="lazy" width="1200" height="630" src="${esc(banner(p))}" alt=""><b>${esc(p.title)}</b><span>${esc(p.byline)} · ${esc(dateLabel(p.date))}</span><span>${esc(p.summary || excerpt(p.body))}</span></a></li>`).join("")}</ul>
    <p class="actions"><a class="ghost" href="/blog">Explore all articles</a></p>
  </section>` : "";

/** Sign in and create a workspace, on the page itself (static/quantum-landing/signin.js). */
const authForm = (emailFirst: boolean, demo: boolean) => `<div class="panel auth" id="start">
      <p class="eyebrow" id="au-kicker">Sign in</p>
      <h3 id="au-title">Welcome back</h3>
      <form id="auth" data-email-first="${emailFirst ? "1" : "0"}">
        <div class="field" hidden><label for="au-email">Email</label><input id="au-email" type="email" required maxlength="254" autocomplete="email" placeholder="you@company.com" disabled></div>
        <div class="field" hidden><label for="au-workspace">Workspace</label><input id="au-workspace" autocomplete="organization" disabled></div>
        <div class="field" hidden><label for="au-name">Your name</label><input id="au-name" required minlength="2" maxlength="80" autocomplete="name" disabled></div>
        <div class="field" hidden><label for="au-code">Invitation code</label><input id="au-code" required minlength="16" autocomplete="off" disabled></div>
        <p id="au-message" role="status" hidden></p>
        <button class="btn" id="au-submit" type="submit">Sign in with a passkey</button>
      </form>
      <button type="button" id="au-switch">New here? Create your workspace</button>
      <button type="button" id="au-join" hidden>Joining a team? Use an invitation</button>
      <button type="button" id="au-named">Sign in to a workspace by name</button>
      <button type="button" id="au-lost">Lost your passkey? Reset by email</button>
      ${demo ? `<a href="/signin#demo">Explore a demo organisation</a>` : ""}
      <noscript><a href="/signin">Sign in or create your workspace</a></noscript>
      <p class="fine">No password: your device asks for your fingerprint, face or screen lock. <a href="/privacy">Privacy</a></p>
    </div>`;
const signedIn = `<div class="panel auth" id="start"><h3>You are signed in</h3><p class="actions"><a class="btn" href="/">Go to your books</a></p></div>`;

export const GET: RequestHandler = async ({ locals }) => {
  const posts = await publicBlog.read(1, undefined, true).then((r) => r.posts).catch(() => []);
  const signup = locals.session ? null : await identity(ANY_WORKSPACE).signupMode().catch(() => ({ emailFirst: false }));
  const auth = signup ? authForm(signup.emailFirst, guestWorkspaces().length > 0) : signedIn;
  return new Response(html.replace("<!--featured-->", () => stories(posts)).replace("<!--auth-->", () => auth), {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-cache",
      "Content-Security-Policy": "default-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
    },
  });
};

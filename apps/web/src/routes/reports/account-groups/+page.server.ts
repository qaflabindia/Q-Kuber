import { error } from "@sveltejs/kit";
import { api } from "$lib/server/api";
import type { PageServerLoad } from "./$types";

const iso = (s: string | null) => {
  if (!s || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00.000Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
};

export const load: PageServerLoad = async ({ locals, url }) => {
  const { from: defaultFrom, to: defaultTo } = locals.accounting!;
  const from = url.searchParams.get("from") ?? defaultFrom;
  const to = url.searchParams.get("to") ?? defaultTo;
  const basis = url.searchParams.get("basis") === "balance" ? "balance" : "movement";
  if (!iso(from) || !iso(to) || from > to) error(400, "Choose a valid reporting period.");
  const s = locals.session!;
  const accounts = await api(s).accounts(s.book!, basis === "balance" ? { asOf: to } : { from, to });
  return { accounts, book: s.book!, from, to, basis };
};

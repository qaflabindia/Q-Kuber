import { randomUUID } from "node:crypto";
import { error, fail, redirect } from "@sveltejs/kit";
import { ApiError, valuationsApi } from "$lib/server/api";
import { parseAssumptions } from "$lib/valuation";
import type { Actions, PageServerLoad } from "./$types";

const str = (f: FormData, k: string) => String(f.get(k) ?? "").trim();
export const load: PageServerLoad = async ({ locals, url }) => {
  const s = locals.session!;
  if (!s.book) redirect(303, "/setup");
  const a = valuationsApi(s, s.book), id = url.searchParams.get("engagement");
  try {
    const [access, engagements] = await Promise.all([a.access(), a.list()]);
    const detail = id ? await a.detail(id) : null;
    // Reviewers and approvers act on the report hash they were shown.
    const reports = detail ? Object.fromEntries(await Promise.all(detail.runs.filter((r) => r.execution)
      .map(async (r) => [r.runId, (await a.report(detail.engagement.engagementId, r.runId)).reportHash] as const))) : {};
    return { access, engagements, detail, reports,
      engagementId: randomUUID(), sourceId: randomUUID(), runId: randomUUID(), reviewId: randomUUID(), today: new Date().toISOString().slice(0, 10) };
  } catch (e) {
    error(e instanceof ApiError ? e.status : 503, e instanceof ApiError ? e.message : "Valuation & Risk could not be loaded.");
  }
};
const problem = (e: unknown) => fail(e instanceof ApiError ? e.status : 400, {
  message: e instanceof Error ? e.message : "The valuation request could not be saved.",
});

export const actions: Actions = {
  create: async ({ locals, request }) => {
    const s = locals.session!, f = await request.formData();
    let id: string;
    try {
      const e = await valuationsApi(s, s.book!).create({ engagementId: str(f, "engagementId"), mandate: {
        subjectCompany: str(f, "subjectCompany"), subjectEntityRef: str(f, "subjectEntityRef"),
        purpose: str(f, "purpose"), basis: str(f, "basis"), accountingBasis: str(f, "accountingBasis"),
        unitOfAccount: str(f, "unitOfAccount"), securityRef: str(f, "securityRef") || null,
        valuationDate: str(f, "valuationDate"), informationCutoff: str(f, "informationCutoff"),
        currency: str(f, "currency").toUpperCase(), intendedUse: str(f, "intendedUse"),
      } });
      id = e.engagementId;
    } catch (e) { return problem(e); }
    redirect(303, `/valuations?engagement=${encodeURIComponent(id)}`);
  },
  source: async ({ locals, request }) => {
    const s = locals.session!, f = await request.formData();
    try {
      await valuationsApi(s, s.book!).source(str(f, "engagementId"), {
        sourceId: str(f, "sourceId"), title: str(f, "title"), documentRef: str(f, "documentRef"), sourceSpan: str(f, "sourceSpan"),
        declaredSha256: str(f, "declaredSha256").toLowerCase(), evidenceClass: str(f, "evidenceClass"),
        effectiveDate: str(f, "effectiveDate"), publishedAt: str(f, "publishedAt"), availableAsOf: str(f, "availableAsOf"),
      });
      return { done: "Source reference saved. Someone else must verify it against the document before a fair value can be approved." };
    } catch (e) { return problem(e); }
  },
  verify: async ({ locals, request }) => {
    const s = locals.session!, f = await request.formData();
    try {
      const v = await valuationsApi(s, s.book!).verify(str(f, "engagementId"), str(f, "sourceId"), { observedSha256: str(f, "observedSha256").toLowerCase(), note: str(f, "note") });
      return { done: v.outcome === "VERIFIED" ? "Source verified: the document matches its declared fingerprint." : "Source rejected: the document does not match its declared fingerprint." };
    } catch (e) { return problem(e); }
  },
  prepare: async ({ locals, request }) => {
    const s = locals.session!, f = await request.formData();
    const sourceIds = f.getAll("sourceIds").map(String), all = f.getAll("allSourceIds").map(String);
    const { assumptions, problems } = parseAssumptions(str(f, "assumptions"), str(f, "currency"), all);
    if (problems.length) return fail(400, { message: problems.join(" ") });
    const seed = str(f, "seed");
    try {
      await valuationsApi(s, s.book!).prepare(str(f, "engagementId"), {
        runId: str(f, "runId"), method: str(f, "method"), scenarioVersion: str(f, "scenarioVersion"),
        seed: seed ? Number(seed) : null, sourceIds, assumptions,
      });
      return { done: "Inputs frozen and checked against the model. The run is ready to execute." };
    } catch (e) { return problem(e); }
  },
  execute: async ({ locals, request }) => {
    const s = locals.session!, f = await request.formData();
    try {
      await valuationsApi(s, s.book!).execute(str(f, "engagementId"), str(f, "runId"));
      return { done: "Run executed. An independent reviewer can now accept or challenge the result." };
    } catch (e) { return problem(e); }
  },
  review: async ({ locals, request }) => {
    const s = locals.session!, f = await request.formData();
    try {
      await valuationsApi(s, s.book!).review(str(f, "engagementId"), str(f, "runId"), {
        reviewId: str(f, "reviewId"), resultHash: str(f, "resultHash"), outcome: str(f, "outcome"), comments: str(f, "comments") });
      return { done: str(f, "outcome") === "accepted" ? "Result accepted. An approver can now release it." : "Challenge recorded for the preparer." };
    } catch (e) { return problem(e); }
  },
  approve: async ({ locals, request }) => {
    const s = locals.session!, f = await request.formData();
    try {
      await valuationsApi(s, s.book!).approve(str(f, "engagementId"), str(f, "runId"), {
        resultHash: str(f, "resultHash"), reportHash: str(f, "reportHash"), statement: str(f, "statement") });
      return { done: "Valuation approved. The report is now the engagement's released value." };
    } catch (e) { return problem(e); }
  },
};

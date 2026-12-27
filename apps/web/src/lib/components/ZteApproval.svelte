<script lang="ts">
  /**
   * Zero Trust Execution asks in place: an action the agent proposed needs the approval of the person who gave it the task
   * (the one signed in to this chat). Approving needs a fresh passkey confirmation; the answer is bound to that exact action
   * and recorded on the trust ledger. Flag-only (the default): the action has already run, and the answer is the person's review.
   * When enforcing, the agent then proposes the same action again; asking it to go on is enough.
   */
  import { enhance } from "$app/forms";
  import type { SubmitFunction } from "@sveltejs/kit";
  import { confirmWithPasskey } from "$lib/stepup";
  import Icon from "$lib/components/Icon.svelte";

  type Approval = { requestId: string; turnId: string; tool: string; risk: string; detail: string; flagOnly?: boolean };
  let { approval, onanswered }: { approval: Approval; onanswered?: (approved: boolean) => void } = $props();
  type Phase = "asking" | "busy" | "approved" | "declined";
  let phase: Phase = $state("asking");
  let message = $state("");
  let confirmed = false;
  let form: HTMLFormElement | undefined = $state();
  const label = (tool: string) => tool.replace(/^kuber_/, "").replaceAll("_", " ");

  const submit: SubmitFunction = async ({ cancel, formData }) => {
    const approve = formData.get("approve") === "yes";
    if (approve && !confirmed) {
      cancel();
      phase = "busy"; message = "";
      const refused = await confirmWithPasskey();
      if (refused) { phase = "asking"; message = refused; return; }
      confirmed = true;
      const yes = form?.querySelector("button[value=yes]") as HTMLButtonElement | null | undefined;
      form?.requestSubmit(yes ?? undefined);
      return;
    }
    confirmed = false; phase = "busy";
    return async ({ result }) => {
      const d = (result.type === "failure" ? result.data : undefined) as { message?: string } | undefined;
      if (result.type === "success") { phase = approve ? "approved" : "declined"; onanswered?.(approve); }
      else { phase = "asking"; message = d?.message ?? "Q-Kuber could not record your answer."; }
    };
  };
</script>

<article class="zte panel" aria-live="polite">
  <header><Icon name="shield" size={16} /><span>{approval.flagOnly ? "Please review" : "Your approval is needed"} · {approval.risk}</span></header>
  {#if approval.flagOnly}<p>Q-Kuber did <strong>{label(approval.tool)}</strong>{approval.detail ? `: ${approval.detail}` : ""}. Zero Trust Execution flagged it as high impact and did not stop it. Please confirm you approve it.</p>
  {:else}<p>Q-Kuber wants to <strong>{label(approval.tool)}</strong>{approval.detail ? `: ${approval.detail}` : ""}. Zero Trust Execution holds it until you approve this exact action.</p>{/if}
  {#if phase === "approved"}<p role="status">{approval.flagOnly ? "Your approval is recorded." : "Approved for one hour. Ask Q-Kuber to go on and it will carry it out."}</p>
  {:else if phase === "declined"}<p role="status">{approval.flagOnly ? "Your objection is recorded. The action had already run, so reverse it if it is wrong." : "Declined. Nothing was done."}</p>
  {:else}
    <form method="POST" action="?/zte" use:enhance={submit} bind:this={form}>
      <input type="hidden" name="turn" value={approval.turnId} />
      <input type="hidden" name="request" value={approval.requestId} />
      <button class="btn primary" name="approve" value="yes" disabled={phase === "busy"}>Approve with passkey</button>
      <button class="btn" name="approve" value="no" disabled={phase === "busy"}>Decline</button>
      <small>Evidence {approval.requestId}</small>
    </form>
    {#if message}<p role="alert">{message}</p>{/if}
  {/if}
</article>

<style>
  .zte { border-left: 3px solid var(--warn, #b7791f); padding: 0.75rem 1rem; display: grid; gap: 0.5rem; }
  .zte header { display: flex; gap: 0.4rem; align-items: center; font-weight: 600; }
  .zte form { display: flex; gap: 0.5rem; align-items: center; flex-wrap: wrap; }
  .zte small { color: var(--muted, #666); }
</style>

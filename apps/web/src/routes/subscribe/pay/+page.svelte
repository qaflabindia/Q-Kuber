<script lang="ts">
  import { deserialize } from "$app/forms";

  let { data } = $props();
  const rupees = (paise: number) => new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR", maximumFractionDigits: 2 }).format(paise / 100);
  let busy = $state(false);
  let message = $state("");
  let paid = $state<{ validUntil: string | null } | null>(null);
  let unverified = $state<Record<string, string> | null>(null);

  type Checkout = { open(): void };
  type CheckoutWindow = Window & { Razorpay?: new (options: Record<string, unknown>) => Checkout };
  const script = () => new Promise<void>((done, failed) => {
    if ((window as CheckoutWindow).Razorpay) return done();
    const el = document.createElement("script");
    el.src = "https://checkout.razorpay.com/v1/checkout.js";
    el.onload = () => done();
    el.onerror = () => { el.remove(); failed(new Error("The payment window could not load. Check your connection and try again.")); };
    document.head.appendChild(el);
  });

  async function send<T>(action: string, fields: Record<string, string>): Promise<T> {
    const body = new FormData();
    for (const [k, v] of Object.entries(fields)) body.set(k, v);
    const res = deserialize(await (await fetch(`?/${action}`, { method: "POST", body, headers: { "x-sveltekit-action": "true" } })).text());
    if (res.type === "success") return res.data as T;
    throw new Error(res.type === "failure" ? String(res.data?.message) : "Something went wrong. Try again.");
  }

  // A charged payment that could not be confirmed is kept, so it can be confirmed again without paying again.
  async function confirm(fields: Record<string, string>) {
    busy = true; message = "";
    try { paid = (await send<{ paid: { validUntil: string | null } }>("verify", fields)).paid; unverified = null; }
    catch (e) { unverified = fields; message = e instanceof Error ? e.message : "The payment could not be confirmed."; }
    busy = false;
  }

  async function pay() {
    busy = true; message = "";
    try {
      await script();
      const { order } = await send<{ order: { orderId: string; amount: number; currency: string; keyId: string } }>("order", { users: String(data.users), period: data.period });
      new (window as CheckoutWindow).Razorpay!({
        key: order.keyId, amount: order.amount, currency: order.currency, order_id: order.orderId,
        name: "Q-Kuber", description: `Premium · ${data.users} people · ${data.period === "ANNUAL" ? "one year" : "one month"}`,
        handler: (p: { razorpay_order_id: string; razorpay_payment_id: string; razorpay_signature: string }) =>
          void confirm({ razorpayOrderId: p.razorpay_order_id, razorpayPaymentId: p.razorpay_payment_id, razorpaySignature: p.razorpay_signature }),
        modal: { ondismiss: () => (busy = false) },
      }).open();
    } catch (e) { message = e instanceof Error ? e.message : "Payment could not start."; busy = false; }
  }
</script>

<svelte:head><title>Payment · Q-Kuber</title></svelte:head>

<header class="top">
  <p class="eyebrow">Q-Kuber Premium</p>
  <h1>{paid ? "Premium is on" : "Payment"}</h1>
</header>

<section class="panel block">
  <div class="panel-body">
    {#if paid}
      <p role="status">Thank you. This workspace has Premium{paid.validUntil ? ` until ${paid.validUntil}` : ""}.</p>
      <p><a class="btn primary" href="/" data-sveltekit-reload>Go to Q-Kuber</a> <a class="btn" href="/subscribe?feature=The%20whole%20Premium%20product" data-sveltekit-reload>Contact us about the whole product</a></p>
    {:else}
      <p><strong>{rupees(data.price.totalPaise)}</strong> for {data.users} {data.users === 1 ? "person" : "people"}, {data.period === "ANNUAL" ? "one year" : "one month"}.</p>
      {#if message}<p class="banner small clay" role="alert">{message}</p>{/if}
      {#if unverified}
        <button class="btn primary" disabled={busy} onclick={() => confirm(unverified!)}>Confirm my payment again</button>
      {:else}
        <button class="btn primary" disabled={busy} onclick={pay}>Pay with Razorpay</button>
      {/if}
      <a class="btn quiet" href="/subscribe" data-sveltekit-reload>Back</a>
    {/if}
  </div>
</section>

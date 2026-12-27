<script lang="ts">
  import { BLOG_BANNER_COLOURS as colour } from "$lib/theme";
  let {title, busy = $bindable(false)}: {title: string; busy: boolean} = $props();
  let canvas: HTMLCanvasElement;
  let encoded = $state(""), problem = $state(""), custom = $state<ImageBitmap | null>(null);
  async function choose(file: File | undefined) {
    custom?.close();
    custom = null;
    problem = "";
    if (!file) return;
    if (!["image/jpeg","image/png","image/webp"].includes(file.type) || file.size > 10000000) {
      problem = "Choose a JPEG, PNG or WebP no larger than 10 MB.";
      return;
    }
    busy = true;
    try { custom = await createImageBitmap(file); }
    catch { problem = "Unable to read this image. Choose a different file."; }
    finally { busy = false; }
  }
  $effect(() => {
    const photo = custom, heading = title, ctx = canvas.getContext("2d");
    if (!ctx) return;
    if (photo) {
      ctx.fillStyle = colour.night; ctx.fillRect(0,0,1200,630);
      const scale = Math.max(1200/photo.width,630/photo.height);
      const w = photo.width * scale, h = photo.height * scale;
      ctx.drawImage(photo, (1200-w)/2, (630-h)/2, w, h);
    } else {
      const wash = ctx.createLinearGradient(0,0,1200,630);
      wash.addColorStop(0,colour.washFrom); wash.addColorStop(1,colour.washTo);
      ctx.fillStyle = wash; ctx.fillRect(0,0,1200,630);
      ctx.strokeStyle = colour.rings; ctx.lineWidth = 2;
      for (let r=100; r<600; r+=24) {ctx.beginPath();ctx.arc(1220,80,r,0,2*Math.PI);ctx.stroke();}
      ctx.fillStyle = colour.amber; ctx.fillRect(72,78,58,5);
      ctx.font = "600 27px sans-serif"; ctx.fillText("Q-KUBER   /   BLOG",72,135);
      ctx.fillStyle = colour.title;
      let lines: string[] = [], font = 80;
      do {
        ctx.font = font + "px Georgia, serif"; lines = [""];
        for (const word of (heading.trim() || "Your article title").split(/\s+/)) {
          const last = lines.length - 1, next = (lines[last] + " " + word).trim();
          if (lines[last] && ctx.measureText(next).width > 990) lines.push(word);
          else lines[last] = next;
        }
        if (lines.length * font * 1.15 <= 360) break;
        font -= 4;
      } while (font >= 32);
      lines.forEach((line,i) => ctx.fillText(line,72,384 + (i-(lines.length-1)/2)*font*1.15,1030));
    }
    for (const quality of [.88,.76,.6,.4]) {
      const jpeg = canvas.toDataURL("image/jpeg",quality).split(",")[1] ?? "";
      if (jpeg.length <= 600000) { encoded = jpeg; return; }
    }
    encoded = ""; problem = "Try a less detailed image.";
  });
</script>
<label>Banner image
  <input type="file" accept="image/jpeg,image/png,image/webp" disabled={busy} onchange={e=>choose(e.currentTarget.files?.[0])} />
</label>
<p class="muted">Use the title banner or upload an image you have permission to publish. The centre crop below appears on the blog and in social previews.</p>
{#if problem}<p class="attention" role="alert">{problem} The title banner will be used instead.</p>{/if}
<canvas bind:this={canvas} width="1200" height="630" aria-label="Banner preview"></canvas>
{#if custom}
  <label>Image description<input name="alt" maxlength="200" placeholder="Describe what the image shows for screen readers" /></label>
{/if}
<input type="hidden" name="banner" value={encoded} />
<style>
  canvas { width:100%; max-width:480px; display:block; border-radius:10px; }
  input { margin-top:6px; }
  p { margin:8px 0 12px; font-size:14px; }
</style>

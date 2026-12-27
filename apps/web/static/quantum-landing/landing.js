/* One WebGL field of 4,096 points that takes five shapes as the page scrolls. No libraries, no network. */
(function () {
  "use strict";
  const { BILLS, N, ALL, RUNS, MAX_PAID, MAX_COST, solve } = window.QK;
  const $ = (id) => document.getElementById(id);
  const inr = (n) => "₹" + Math.round(n).toLocaleString("en-IN");
  const still = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

  const C = { gold: [0.95, 0.78, 0.47], cyan: [0.37, 0.89, 0.86], violet: [0.56, 0.49, 1.0], rose: [1.0, 0.37, 0.48], white: [1, 1, 1], blue: [0.3, 0.45, 0.95] };
  let seed = 7; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const gauss = () => Math.sqrt(-2 * Math.log(rnd() || 1e-9)) * Math.cos(2 * Math.PI * rnd());
  const blank = () => ({ pos: new Float32Array(ALL * 3), col: new Float32Array(ALL * 4) });
  const put = (s, i, x, y, z, c, size, k = 1) => { s.pos.set([x, y, z], i * 3); s.col.set([c[0] * k, c[1] * k, c[2] * k, size], i * 4); };

  /* 0: a ledger galaxy, three arms of entries around a bright core. */
  function galaxy() {
    const s = blank();
    for (let i = 0; i < ALL; i++) {
      const arm = i % 3, r = Math.pow(rnd(), 0.62) * 2.3, a = arm * 2.094 + r * 2.1 + gauss() * 0.22 / (0.35 + r);
      const y = gauss() * 0.12 * Math.exp(-r) + gauss() * 0.02;
      const c = r < 0.45 ? C.gold : rnd() < 0.12 ? C.gold : arm === 0 ? C.cyan : arm === 1 ? C.violet : C.blue;
      put(s, i, Math.cos(a) * r, y, Math.sin(a) * r, c, 0.7 + rnd() * (r < 0.45 ? 2.2 : 1.2), 0.55 + rnd() * 0.5);
    }
    return s;
  }
  /* 1: the Bloch sphere; points near the current state glow. */
  const thetaOf = (days) => Math.PI * clamp((days + 30) / 210, 0, 1);
  function sphere(theta) {
    const s = blank(), R = 1.45, ux = Math.sin(theta), uy = Math.cos(theta);
    for (let i = 0; i < ALL; i++) {
      if (i < 500) { const t = (i / 500), j = 0.016; const g = (((i * 37) % 11) - 5) * j / 5, h = (((i * 53) % 13) - 6) * j / 6;
        put(s, i, ux * R * t + g, uy * R * t + h, g - h, C.gold, i > 470 ? 5 : 2.1); continue; }
      const k = i - 500, n = ALL - 500, y = 1 - 2 * (k + 0.5) / n, r = Math.sqrt(1 - y * y), a = k * 2.399963;
      const x = Math.cos(a) * r, z = Math.sin(a) * r, near = Math.max(0, x * ux + y * uy);
      const hot = Math.pow(near, 14);
      const base = y > 0 ? C.cyan : C.violet;
      put(s, i, x * R, y * R, z * R, [base[0] + (C.gold[0] - base[0]) * hot, base[1] + (C.gold[1] - base[1]) * hot, base[2] + (C.gold[2] - base[2]) * hot], 1.4 + hot * 3, 0.6 + hot * 0.4);
    }
    return s;
  }
  /* 2: every payment run. Right is more cash used, up is less cost left, depth is number of bills. */
  const runX = (paid) => (paid / MAX_PAID - 0.5) * 3.6;
  const MSME = Float32Array.from({ length: ALL }, (_, m) => RUNS[m].paid ? BILLS.reduce((v, b, i) => v + (b.msme && (m & (1 << i)) ? b.amount : 0), 0) / RUNS[m].paid : 0);
  const runPos = (m) => {
    const r = RUNS[m], j = (k) => (((m * k) % 97) / 97 - 0.5);
    return [runX(r.paid) + j(31) * 0.07, (0.5 - r.cost / MAX_COST) * 2.9 + j(57) * 0.1, (MSME[m] - 0.4) * 2.6 + j(73) * 0.14];
  };
  function field(result) {
    const s = blank();
    for (let m = 0; m < ALL; m++) {
      const [x, y, z] = runPos(m), st = result.state[m];
      if (m === result.best) put(s, m, x, y, z, C.gold, 20);
      else if (m === result.rule) put(s, m, x, y, z, C.white, 12);
      else if (st === 0) put(s, m, x, y, z, C.cyan, 2.5, 1);
      else if (st === 1) put(s, m, x, y, z, C.rose, 1.7, 0.6);
      else put(s, m, x, y, z, C.violet, 1.8, 0.75);
    }
    return s;
  }
  /* The eight-qubit circuit: eight spheres in a ring, neighbours linked. */
  const FACTS = [["Amount", "amount"], ["Days overdue", "late"], ["Tax credit age", "itc"], ["Paid late before", "p"], ["MSME supplier", "flag"], ["Disputed", "flag"], ["Already part-paid", "p"], ["Share of purchases", "p"]];
  const SAMPLES = [
    ["Steel, ₹3,10,000", [310000, 6, 41, 0.35, 0, 0, 0, 0.62]],
    ["Packaging, ₹1,45,000", [145000, 0, 12, 0.08, 1, 0, 0.4, 0.21]],
    ["Electricals, ₹1,18,000", [118000, 20, 150, 0.7, 0, 1, 0, 0.09]],
  ];
  const unit = (v, kind) => clamp(kind === "amount" ? (Math.log10(v * 100) - 4) / 7 : kind === "late" ? (v + 30) / 210 : kind === "itc" ? v / 180 : v, 0, 1);
  const shown = (v, kind) => kind === "amount" ? inr(v) : kind === "flag" ? (v ? "Yes" : "No") : kind === "p" ? `${Math.round(v * 100)}%` : `${v} days`;
  const anglesOf = (k) => SAMPLES[k][1].map((v, i) => Math.PI * unit(v, FACTS[i][1]));
  const QR = 1.55, qubit = (i) => { const a = Math.PI / 2 - i / 8 * 6.2832; return [Math.cos(a) * QR, Math.sin(a) * QR, 0]; };
  const arc = (i, u) => { const a = qubit(i), b = qubit((i + 1) % 8), v = 1 - u; return [0, 1, 2].map((d) => v * v * a[d] + 2 * v * u * 0.6 * (a[d] + b[d]) / 2 + u * u * b[d] + (d === 2 ? Math.sin(u * Math.PI) * 0.3 : 0)); };
  function weave(theta) {
    const s = blank(), each = 440;
    for (let i = 0; i < ALL; i++) {
      if (i < each * 8) {
        const q = Math.floor(i / each), k = i % each, [cx, cy] = qubit(q);
        if (k >= 340) {
          const t = (k - 340) / 99, wob = ((k * 37) % 7 - 3) * 0.003, th = theta[q];
          put(s, i, cx + Math.sin(th) * 0.34 * t + wob, cy + Math.cos(th) * 0.34 * t + wob, wob, C.gold, k === each - 1 ? 7 : 1.7);
        } else {
          const y = 1 - 2 * (k + 0.5) / 340, r = Math.sqrt(1 - y * y), a = k * 2.399963;
          put(s, i, cx + Math.cos(a) * r * 0.34, cy + y * 0.34, Math.sin(a) * r * 0.34, y > 0 ? C.cyan : C.violet, 1.5, 1);
        }
      } else {
        const k = i - each * 8, q = k % 8, u = 0.14 + 0.72 * (Math.floor(k / 8) / 71), [x, y, z] = arc(q, u);
        put(s, i, x + gauss() * 0.006, y + gauss() * 0.006, z + gauss() * 0.006, C.blue, 1.2, 1);
      }
    }
    return s;
  }

  /* 3: four interlocked rings, one for each guardrail. */
  function rings() {
    const s = blank(), cols = [C.gold, C.cyan, C.violet, C.blue];
    for (let i = 0; i < ALL; i++) {
      const k = i % 4, a = rnd() * 6.2832, R = 0.62 + k * 0.29, b = rnd() * 6.2832, t = 0.028 * Math.sqrt(rnd());
      let x = (R + t * Math.cos(b)) * Math.cos(a), y = (R + t * Math.cos(b)) * Math.sin(a), z = t * Math.sin(b);
      const tx = k * 0.72, ty = k * 0.5;
      const y1 = y * Math.cos(tx) - z * Math.sin(tx), z1 = y * Math.sin(tx) + z * Math.cos(tx);
      const x2 = x * Math.cos(ty) + z1 * Math.sin(ty), z2 = -x * Math.sin(ty) + z1 * Math.cos(ty);
      put(s, i, x2, y1, z2, cols[k], 0.8 + rnd() * 1.4, 0.75);
    }
    return s;
  }
  /* 4: a calm field, the road ahead. */
  function horizon() {
    const s = blank();
    for (let i = 0; i < ALL; i++) {
      const u = (i % 64) / 63 - 0.5, v = Math.floor(i / 64) / 63 - 0.5, x = u * 6, z = v * 5;
      const y = -0.85 + 0.22 * Math.sin(x * 1.7 + z * 0.6) + 0.16 * Math.cos(z * 2.3 - x * 0.4);
      const c = y > -0.62 ? C.gold : y > -0.9 ? C.cyan : C.violet;
      put(s, i, x, y, z, c, 2.1, 0.7 + (0.5 - v) * 0.4);
    }
    return s;
  }

  /* ---------- the live example ---------- */
  const held = new Set();
  let result = solve(Number($("cash").value), held);
  const list = $("bills");
  BILLS.forEach((b, i) => {
    const li = document.createElement("li"), btn = document.createElement("button");
    btn.type = "button"; btn.setAttribute("aria-pressed", "false");
    const when = b.due < 0 ? `${-b.due}d late` : b.due === 0 ? "due today" : `in ${b.due}d`;
    btn.title = `${b.supplier}: ${inr(b.amount)}, ${when}${b.msme ? ", MSME" : ""}. Tap to hold it back.`;
    for (const [tag, text] of [["b", inr(b.amount)], ["small", `${b.msme ? "MSME · " : ""}${when}`], ["small", b.supplier]]) {
      const el = document.createElement(tag); el.textContent = text; btn.appendChild(el);
    }
    btn.addEventListener("click", () => {
      held.has(i) ? held.delete(i) : held.add(i);
      btn.setAttribute("aria-pressed", String(held.has(i))); update();
    });
    li.appendChild(btn); list.appendChild(li);
  });
  function update() {
    const cash = Number($("cash").value);
    result = solve(cash, held);
    const best = RUNS[result.best], rule = RUNS[result.rule];
    $("cashOut").textContent = inr(cash);
    $("bestCost").textContent = inr(best.cost); $("bestPaid").textContent = `left unpaid cost · pays ${inr(best.paid)}`;
    $("ruleCost").textContent = inr(rule.cost); $("rulePaid").textContent = `left unpaid cost · pays ${inr(rule.paid)}`;
    const gain = rule.cost - best.cost;
    $("say").textContent = result.missed
      ? "This cash cannot cover every MSME bill that is due. That is the first thing to fix."
      : gain > 0 ? `${inr(gain)} less cost than the usual rule, found among ${result.allowed.toLocaleString("en-IN")} allowed runs.`
      : "Here the usual rule already finds the best run. Q-Kuber would say so.";
    [...list.querySelectorAll("button")].forEach((el, i) => el.classList.toggle("paid", !!(result.best & (1 << i))));
    if (shapes) { shapes[3] = field(result); dirty = true; pulseAt = performance.now(); scan = null; hover = -1; $("count").textContent = `All 4,096 weighed. ${result.allowed.toLocaleString("en-IN")} allowed.`; }
  }
  let shapes = null, dirty = true, pulseAt = -10000;
  let scan = null, scanned = false, hover = -1, lastCam = null, current = 2;
  const SCAN_MS = 7000;
  /* The order the search really goes in: run 0 to run 4,095, keeping the best allowed run seen so far. */
  function hops() {
    const out = []; let best = -1;
    for (let m = 0; m < ALL; m++) if (result.state[m] === 0 && (best < 0 || RUNS[m].cost < RUNS[best].cost || (RUNS[m].cost === RUNS[best].cost && RUNS[m].paid < RUNS[best].paid))) { best = m; out.push(m); }
    return out;
  }
  function startScan() {
    scanned = true;
    if (still || result.missed) { scan = null; $("count").textContent = `All 4,096 weighed. ${result.allowed.toLocaleString("en-IN")} allowed.`; return; }
    scan = { start: performance.now(), hops: hops() };
  }

  const showDays = () => {
    const d = Number($("days").value), t = thetaOf(d);
    $("daysOut").textContent = d < 0 ? `${-d} days early` : String(d);
    $("theta").textContent = `${t.toFixed(2)} rad`;
    $("prob").textContent = `${Math.round(Math.sin(t / 2) ** 2 * 100)}%`;
    if (shapes) { seed = 11; shapes[1] = sphere(t); dirty = true; }
  };
  $("cash").addEventListener("input", update);
  $("days").addEventListener("input", showDays);
  update(); showDays();

  /* ---------- WebGL ---------- */
  const canvas = $("sky");
  const gl = canvas.getContext("webgl", { antialias: true, alpha: false, powerPreference: "high-performance" });
  if (!gl) { document.documentElement.classList.add("no-webgl"); return; }

  const program = (vs, fs) => {
    const p = gl.createProgram();
    for (const [type, src] of [[gl.VERTEX_SHADER, vs], [gl.FRAGMENT_SHADER, fs]]) {
      const sh = gl.createShader(type); gl.shaderSource(sh, src); gl.compileShader(sh);
      if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(sh));
      gl.attachShader(p, sh);
    }
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
    return p;
  };
  const view = `
    uniform float uYaw, uPitch, uDist, uAspect; uniform vec2 uShift;
    vec4 project(vec3 p) {
      float cy = cos(uYaw), sy = sin(uYaw), cx = cos(uPitch), sx = sin(uPitch);
      p = vec3(cy * p.x + sy * p.z, p.y, -sy * p.x + cy * p.z);
      p = vec3(p.x, cx * p.y - sx * p.z, sx * p.y + cx * p.z);
      float w = uDist - p.z, f = 2.6;
      return vec4(p.x * f / uAspect + uShift.x * w, p.y * f + uShift.y * w, 0.0, w);
    }`;
  const points = program(`
    attribute vec3 aFrom, aTo; attribute vec4 cFrom, cTo; attribute float aSeed, aIndex;
    uniform float uScan, uScanAmp;
    uniform float uMix, uTime, uScale, uDrift, uIntro, uPulse, uPulseAmp, uWave; uniform vec3 uOrigin; varying vec4 vColor;
    ${view}
    void main() {
      float m = clamp((uMix - aSeed * 0.35) / 0.65, 0.0, 1.0); m = m * m * (3.0 - 2.0 * m);
      vec3 p = mix(aFrom, aTo, m);
      float swirl = sin(m * 3.14159);
      p += swirl * 0.6 * vec3(sin(aSeed * 40.0), cos(aSeed * 71.0), sin(aSeed * 23.0));
      p += uDrift * 0.012 * vec3(sin(uTime + aSeed * 50.0), cos(uTime * 0.8 + aSeed * 90.0), sin(uTime * 0.6 + aSeed * 30.0));
      p.y += uWave * 0.09 * sin(p.x * 1.7 + p.z * 1.3 - uTime * 1.1);
      float born = clamp((uIntro - aSeed * 0.3) / 0.7, 0.0, 1.0); born = 1.0 - pow(1.0 - born, 3.0);
      p = mix(vec3(sin(aSeed * 917.0), cos(aSeed * 413.0), sin(aSeed * 271.0)) * 4.5, p, born);
      float ring = uPulseAmp * exp(-pow((distance(p, uOrigin) - uPulse * 2.8) * 5.0, 2.0)) * max(0.0, 1.0 - uPulse / 1.5);
      vec4 q = project(p); gl_Position = q;
      vec4 c = mix(cFrom, cTo, m);
      float since = uScan - aIndex;
      float flash = step(0.0, since) * exp(-since * 38.0) * uScanAmp;
      float unseen = step(since, 0.0) * uScanAmp;
      gl_PointSize = c.a * uScale * (1.0 + ring + flash * 1.4) * (1.0 - unseen * 0.35) * (4.6 / q.w);
      vColor = vec4((c.rgb * (1.0 + ring * 2.5) + vec3(flash * 1.3)) * born * (1.0 - unseen * 0.9), step(8.0, c.a) * (1.0 - unseen));
    }`, `
    precision mediump float; varying vec4 vColor;
    void main() {
      float d = length(gl_PointCoord - 0.5) * 2.0; if (d > 1.0) discard;
      float core = smoothstep(0.6, 0.0, d), halo = pow(1.0 - d, 2.0);
      float ring = vColor.a * smoothstep(0.1, 0.0, abs(d - 0.82));
      gl_FragColor = vec4(vColor.rgb * (core * 1.1 + halo * 0.6 + ring) + core * core * vColor.a * 0.6, 1.0);
    }`);
  /* A dense cloud around the ledger galaxy; it flies outwards as you leave the first scene. */
  const dust = program(`
    attribute vec3 aPos; attribute vec4 aCol; uniform float uTime, uScale, uSpread, uAlpha, uIntro; varying vec3 vColor;
    ${view}
    void main() {
      float born = 1.0 - pow(1.0 - uIntro, 3.0);
      vec4 q = project(aPos * uSpread * mix(3.0, 1.0, born)); gl_Position = q;
      gl_PointSize = aCol.a * uScale * (4.6 / q.w);
      vColor = aCol.rgb * uAlpha * (0.75 + 0.25 * sin(uTime * 1.7 + aPos.x * 37.0 + aPos.z * 19.0));
    }`, `
    precision mediump float; varying vec3 vColor;
    void main() {
      float d = length(gl_PointCoord - 0.5) * 2.0; if (d > 1.0) discard;
      gl_FragColor = vec4(vColor * pow(1.0 - d, 1.5), 1.0);
    }`);

  /* Full-screen passes: nebula, blur and the final composite. */
  const quadVs = `attribute vec2 aXY; varying vec2 vUv; void main() { vUv = aXY * 0.5 + 0.5; gl_Position = vec4(aXY, 0.0, 1.0); }`;
  const nebula = program(quadVs, `
    precision mediump float; varying vec2 vUv; uniform float uTime, uScroll, uAspect; uniform vec3 uTintA, uTintB;
    float hash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
    float noise(vec2 p) { vec2 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f);
      return mix(mix(hash(i), hash(i + vec2(1, 0)), f.x), mix(hash(i + vec2(0, 1)), hash(i + vec2(1, 1)), f.x), f.y); }
    float fbm(vec2 p) { float v = 0.0, a = 0.5; for (int i = 0; i < 5; i++) { v += a * noise(p); p = p * 2.03 + 11.7; a *= 0.5; } return v; }
    void main() {
      vec2 p = (vUv - 0.5) * vec2(uAspect, 1.0) * 2.4 + vec2(0.0, -uScroll * 0.7);
      float a = fbm(p + uTime * 0.012), b = fbm(p * 1.7 - uTime * 0.017 + a * 1.6);
      vec3 c = uTintA * pow(a, 3.0) * 0.55 + uTintB * pow(b, 3.5) * 0.6;
      c *= smoothstep(1.25, 0.15, length((vUv - vec2(0.7, 0.55)) * vec2(1.3, 1.0)));
      gl_FragColor = vec4(vec3(0.014, 0.017, 0.04) + c * 0.55, 1.0);
    }`);
  const blur = program(quadVs, `
    precision mediump float; varying vec2 vUv; uniform sampler2D uTex; uniform vec2 uStep;
    void main() {
      vec3 c = texture2D(uTex, vUv).rgb * 0.227;
      c += (texture2D(uTex, vUv + uStep * 1.385).rgb + texture2D(uTex, vUv - uStep * 1.385).rgb) * 0.316;
      c += (texture2D(uTex, vUv + uStep * 3.231).rgb + texture2D(uTex, vUv - uStep * 3.231).rgb) * 0.070;
      gl_FragColor = vec4(c, 1.0);
    }`);
  const composite = program(quadVs, `
    precision mediump float; varying vec2 vUv; uniform sampler2D uScene, uSky, uNear, uFar;
    void main() {
      vec3 c = texture2D(uScene, vUv).rgb + texture2D(uNear, vUv).rgb * 0.75 + texture2D(uFar, vUv).rgb * 1.1;
      c = texture2D(uSky, vUv).rgb + (1.0 - exp(-c * 1.5)) * 1.08;
      c *= 1.0 - 0.34 * pow(length(vUv - 0.5) * 1.25, 3.0);
      c += (fract(sin(dot(gl_FragCoord.xy, vec2(12.9898, 78.233))) * 43758.5453) - 0.5) / 255.0;
      gl_FragColor = vec4(c, 1.0);
    }`);
  const lines = program(`attribute vec3 aPos; ${view} void main() { gl_Position = project(aPos); }`,
    `precision mediump float; uniform vec4 uColor; void main() { gl_FragColor = vec4(uColor.rgb * uColor.a, 1.0); }`);

  const loc = (p, n) => gl.getAttribLocation(p, n), uni = (p, n) => gl.getUniformLocation(p, n);
  const buffers = { aFrom: gl.createBuffer(), aTo: gl.createBuffer(), cFrom: gl.createBuffer(), cTo: gl.createBuffer(), aSeed: gl.createBuffer(), line: gl.createBuffer() };
  const upload = (b, data) => { gl.bindBuffer(gl.ARRAY_BUFFER, b); gl.bufferData(gl.ARRAY_BUFFER, data, gl.DYNAMIC_DRAW); };
  upload(buffers.aSeed, Float32Array.from({ length: ALL }, rnd));
  const order = gl.createBuffer(); upload(order, Float32Array.from({ length: ALL }, (_, i) => i / ALL));
  const live = { pos: gl.createBuffer(), col: gl.createBuffer() };
  const bind = (p, name, b, size) => { const l = loc(p, name); gl.bindBuffer(gl.ARRAY_BUFFER, b); gl.enableVertexAttribArray(l); gl.vertexAttribPointer(l, size, gl.FLOAT, false, 0, 0); return l; };

  /* A still field of far stars behind everything, for depth. */
  const STARS = 2400, star = { pos: gl.createBuffer(), col: gl.createBuffer(), seed: gl.createBuffer() };
  {
    const pos = new Float32Array(STARS * 3), col = new Float32Array(STARS * 4); seed = 101;
    for (let i = 0; i < STARS; i++) {
      const y = 2 * rnd() - 1, r = Math.sqrt(1 - y * y), a = rnd() * 6.2832, R = 2.6 + rnd() * 1.9;
      pos.set([Math.cos(a) * r * R * 1.6, y * R, Math.sin(a) * r * R], i * 3);
      const tint = rnd() < 0.15 ? C.gold : rnd() < 0.4 ? C.violet : C.white, k = 0.14 + Math.pow(rnd(), 3) * 0.6;
      col.set([tint[0] * k, tint[1] * k, tint[2] * k, 0.5 + rnd() * 1.1], i * 4);
    }
    upload(star.pos, pos); upload(star.col, col); upload(star.seed, Float32Array.from({ length: STARS }, rnd));
  }

  const DUST = window.innerWidth > 860 ? 45000 : 16000, cloud = { pos: gl.createBuffer(), col: gl.createBuffer() };
  {
    const pos = new Float32Array(DUST * 3), col = new Float32Array(DUST * 4); seed = 303;
    for (let i = 0; i < DUST; i++) {
      const core = i < DUST * 0.16, arm = i % 3;
      const r = core ? Math.pow(rnd(), 1.8) * 0.55 : Math.pow(rnd(), 0.6) * 2.7;
      const a = arm * 2.094 + r * 2.1 + gauss() * (core ? 1.6 : 0.34 / (0.4 + r));
      const y = gauss() * (core ? 0.1 : 0.05 + 0.08 * Math.exp(-r));
      pos.set([Math.cos(a) * r, y, Math.sin(a) * r], i * 3);
      const tone = core || rnd() < 0.08 ? C.gold : rnd() < 0.07 ? C.rose : arm === 0 ? C.cyan : arm === 1 ? C.violet : C.blue;
      const big = rnd() < 0.004, k = big ? 0.5 : 0.1 + Math.pow(rnd(), 2) * 0.34;
      col.set([tone[0] * k, tone[1] * k, tone[2] * k, big ? 3.5 + rnd() * 3 : 0.35 + rnd() * 0.7], i * 4);
    }
    upload(cloud.pos, pos); upload(cloud.col, col);
  }
  const quad = gl.createBuffer(); upload(quad, new Float32Array([-1, -1, 3, -1, -1, 3]));

  /* Off-screen targets: the scene, the nebula, and two sizes of glow. */
  let targets = null;
  function target(w, h) {
    const tex = gl.createTexture(), fbo = gl.createFramebuffer();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    for (const [k, v] of [[gl.TEXTURE_MIN_FILTER, gl.LINEAR], [gl.TEXTURE_MAG_FILTER, gl.LINEAR], [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]]) gl.texParameteri(gl.TEXTURE_2D, k, v);
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    return { tex, fbo, w, h };
  }
  function makeTargets(w, h) {
    if (targets) for (const t of Object.values(targets)) { gl.deleteTexture(t.tex); gl.deleteFramebuffer(t.fbo); }
    const q = (d) => [Math.max(2, Math.round(w / d)), Math.max(2, Math.round(h / d))];
    targets = { scene: target(w, h), sky: target(...q(4)), a: target(...q(4)), b: target(...q(4)), c: target(...q(10)), d: target(...q(10)) };
  }
  const into = (t) => { gl.bindFramebuffer(gl.FRAMEBUFFER, t ? t.fbo : null); gl.viewport(0, 0, t ? t.w : canvas.width, t ? t.h : canvas.height); };
  const sample = (p, name, unit, t) => { gl.activeTexture(gl.TEXTURE0 + unit); gl.bindTexture(gl.TEXTURE_2D, t.tex); gl.uniform1i(uni(p, name), unit); };
  const fullscreen = (p) => { const l = bind(p, "aXY", quad, 2); gl.drawArrays(gl.TRIANGLES, 0, 3); gl.disableVertexAttribArray(l); };
  function soften(src, via, out) {
    gl.useProgram(blur);
    into(via); sample(blur, "uTex", 0, src); gl.uniform2f(uni(blur, "uStep"), 1 / via.w, 0); fullscreen(blur);
    into(out); sample(blur, "uTex", 0, via); gl.uniform2f(uni(blur, "uStep"), 0, 1 / out.h); fullscreen(blur);
  }

  seed = 7; const g = galaxy(); seed = 11; const sp = sphere(thetaOf(Number($("days").value))); seed = 19;
  seed = 23; shapes = [g, sp, weave(anglesOf(0)), field(result), rings(), horizon()];
  $("weigh").addEventListener("click", startScan);

  const qtags = FACTS.map(([name], i) => {
    const el = document.createElement("div"); el.className = "qtag";
    const b = document.createElement("b"), span = document.createElement("span"); b.textContent = `q${i + 1}`; span.textContent = name; el.append(b, span); $("qtags").appendChild(el); return el;
  });
  function pick(k) {
    seed = 23; shapes[2] = weave(anglesOf(k)); dirty = true;
    [...$("picks").children].forEach((el, i) => el.setAttribute("aria-pressed", String(i === k)));
    $("facts").replaceChildren(...FACTS.map(([name, kind], i) => {
      const li = document.createElement("li"), label = document.createElement("span"), tag = document.createElement("i"), value = document.createElement("b");
      tag.textContent = `q${i + 1}`; label.append(tag, name); value.textContent = `${shown(SAMPLES[k][1][i], kind)} · ${anglesOf(k)[i].toFixed(2)}`; li.append(label, value); return li;
    }));
  }
  SAMPLES.forEach(([name], k) => { const b = document.createElement("button"); b.type = "button"; b.textContent = name; b.addEventListener("click", () => pick(k)); $("picks").appendChild(b); });
  pick(0);

  /* Point at a dot (or tap it) to see the run it stands for. */
  function inspect(e) {
    let found = -1;
    if (current === 3 && lastCam && !e.target.closest("a,button,input,.panel,.bar")) {
      let near = 14 * 14;
      for (let m = 0; m < ALL; m++) {
        const [x, y] = toScreen(runPos(m), lastCam), d = (x - e.clientX) ** 2 + (y - e.clientY) ** 2;
        if (d < near || (m === result.best && d < 18 * 18)) { near = m === result.best ? 0 : d; found = m; }
      }
    }
    if (found === hover) return;
    hover = found;
    [...list.querySelectorAll("button")].forEach((el, i) => el.classList.toggle("peek", hover >= 0 && !!(hover & (1 << i))));
    if (hover < 0) return;
    const r = RUNS[hover], why = ["Allowed", "Over your cash", "Breaks a rule"][result.state[hover]];
    $("tagHover").textContent = `Run ${(hover + 1).toLocaleString("en-IN")}: pays ${r.count} bill${r.count === 1 ? "" : "s"}, ${inr(r.paid)}\nCost left ${inr(r.cost)}\n${hover === result.best ? "The best run" : why}`;
  }
  window.addEventListener("pointermove", inspect, { passive: true });
  window.addEventListener("pointerdown", inspect);

  function segments(list) { return Float32Array.from(list.flat(2)); }
  const links = segments(Array.from({ length: 8 }, (_, q) => Array.from({ length: 24 }, (_, k) => [arc(q, 0.14 + 0.72 * k / 24), arc(q, 0.14 + 0.72 * (k + 1) / 24)])));
  const circle = (R, plane) => Array.from({ length: 96 }, (_, i) => [0, 1].map((k) => {
    const a = (i + k) / 96 * 6.2832, c = Math.cos(a) * R, s = Math.sin(a) * R;
    return plane === 0 ? [c, 0, s] : plane === 1 ? [c, s, 0] : [0, c, s];
  }));
  const sphereLines = segments([...circle(1.45, 0), ...circle(1.45, 1), ...circle(1.45, 2), [[0, -1.75, 0], [0, 1.75, 0]], [[-1.75, 0, 0], [1.75, 0, 0]], [[0, 0, -1.75], [0, 0, 1.75]]]);
  function wall() {
    const x = runX(Number($("cash").value)), y = 1.38, z = 1.45, out = [];
    for (let i = 0; i <= 6; i++) { const t = -1 + i / 3; out.push([[x, t * y, -z], [x, t * y, z]], [[x, -y, t * z], [x, y, t * z]]); }
    return segments(out);
  }

  function beacon(best) {
    const [x, y, z] = runPos(best);
    return segments([[[x, -1.6, z], [x, y, z]], [[x, y, z], [x, 1.75, z]], ...circle(0.16, 0).map((seg) => seg.map((p) => [p[0] + x, p[1] + y, p[2] + z]))]);
  }

  let width = 0, height = 0, dpr = 1, wide = true, limit = window.innerWidth > 860 ? 1.5 : 1.4;
  function resize() {
    dpr = Math.min(window.devicePixelRatio || 1, limit);
    width = canvas.clientWidth; height = canvas.clientHeight; wide = width > 860;
    canvas.width = Math.round(width * dpr); canvas.height = Math.round(height * dpr);
    makeTargets(canvas.width, canvas.height);
  }
  window.addEventListener("resize", resize); resize();

  const sections = [...document.querySelectorAll(".scene")], dots = [...document.querySelectorAll(".dots a")];
  document.documentElement.classList.add("live");
  const seen = new IntersectionObserver((es) => es.forEach((e) => e.isIntersecting && e.target.classList.add("in")), { threshold: 0.18 });
  sections.forEach((s) => seen.observe(s));

  /* The same camera as the shaders, for labels pinned to points in space. */
  function toScreen(p, cam) {
    const cy = Math.cos(cam.yaw), sy = Math.sin(cam.yaw), cx = Math.cos(cam.pitch), sx = Math.sin(cam.pitch);
    const x = cy * p[0] + sy * p[2], z0 = -sy * p[0] + cy * p[2], y = cx * p[1] - sx * z0, z = sx * p[1] + cx * z0, w = cam.dist - z;
    return [((x * 2.6) / (width / height) / w + cam.shift[0] + 1) / 2 * width, (1 - ((y * 2.6) / w + cam.shift[1])) / 2 * height];
  }
  const tags = { best: $("tagBest"), x: $("tagX"), y: $("tagY"), wall: $("tagWall") };
  function placeTags(cam, show, best, qShow) {
    qtags.forEach((el, i) => {
      el.style.opacity = qShow;
      if (qShow < 0.02) return;
      const [x, y] = qubit(i), [sx, sy] = toScreen([x * 1.32, y * 1.32, 0], cam);
      el.style.transform = `translate(${Math.round(clamp(sx - el.offsetWidth / 2, 4, width - el.offsetWidth - 4))}px, ${Math.round(sy - 7)}px)`;
    });
    const peek = $("tagHover");
    peek.style.opacity = show > 0.5 && hover >= 0 ? 1 : 0;
    if (show > 0.5 && hover >= 0) { const [hx, hy] = toScreen(runPos(hover), cam); peek.style.transform = `translate(${Math.round(clamp(hx, 8, width - peek.offsetWidth - 24))}px, ${Math.round(clamp(hy, 60, height - 90))}px)`; }
    const b = runPos(best), at = { best: b, x: [1.35, -1.55, 0], y: [-1.75, 1.25, 0], wall: [runX(Number($("cash").value)), -1.55, 1.45] };
    $("tagCost").textContent = `${inr(RUNS[best].cost)} left unpaid cost`;
    for (const [k, el] of Object.entries(tags)) {
      el.style.opacity = show;
      if (show < 0.02) continue;
      const [sx, sy] = toScreen(at[k], cam);
      el.style.transform = `translate(${Math.round(clamp(sx, 8, width - el.offsetWidth - 8))}px, ${Math.round(clamp(sy, 60, height - 30))}px)`;
    }
  }

  /* Which shape, and how far to the next: hold each shape while its section fills the screen. */
  function where() {
    const mid = window.innerHeight * 0.5;
    const tops = sections.map((s) => s.getBoundingClientRect());
    let i = 0;
    while (i < sections.length - 1 && tops[i + 1].top < window.innerHeight * 0.85) i++;
    const enter = clamp((window.innerHeight * 0.85 - tops[i].top) / (window.innerHeight * 0.7), 0, 1);
    const from = Math.max(0, i - 1), f = i === 0 ? 0 : enter;
    let on = 0; tops.forEach((r, k) => { if (r.top <= mid) on = k; });
    return { from: i === 0 ? 0 : from, to: i, f, on };
  }

  let px = 0, py = 0, drag = 0, dragging = null, loaded = "";
  window.addEventListener("pointermove", (e) => {
    px = e.clientX / window.innerWidth - 0.5; py = e.clientY / window.innerHeight - 0.5;
    if (dragging !== null) { drag += (e.clientX - dragging) * 0.006; dragging = e.clientX; }
  }, { passive: true });
  window.addEventListener("pointerdown", (e) => { if (e.clientX > window.innerWidth * 0.5 && !e.target.closest("a,button,input,.panel")) dragging = e.clientX; });
  window.addEventListener("pointerup", () => { dragging = null; });

  gl.disable(gl.DEPTH_TEST);

  function camera(p, yaw, pitch, dist, shift) {
    gl.uniform1f(uni(p, "uYaw"), yaw); gl.uniform1f(uni(p, "uPitch"), pitch); gl.uniform1f(uni(p, "uDist"), dist);
    gl.uniform1f(uni(p, "uAspect"), width / height); gl.uniform2f(uni(p, "uShift"), shift[0], shift[1]);
  }
  // per scene: yaw, spin speed, pitch, distance
  const poses = [[0, 0.05, 0.52, 5.5], [-0.35, 0.05, 0.18, 6.0], [0, 0, 0.12, 7.5], [-0.62, 0, 0.24, 6.6], [0, 0.11, 0.25, 6.0], [0, 0, 0.34, 5.6]];
  const started = performance.now();
  let last = started, slow = 0, count = 0;
  const TINTS = [[C.violet, C.cyan], [C.cyan, C.violet], [C.blue, C.gold], [C.violet, C.rose], [C.gold, C.violet], [C.blue, C.cyan]];

  function frame(now) {
    const t = still ? 0 : (now - started) / 1000;
    const intro = still ? 1 : clamp((now - started) / 2800, 0, 1);
    /* Slow machines get a lighter picture instead of a stutter. */
    slow += Math.min(now - last, 100); last = now;
    if (++count === 90) { if (slow / 90 > 24 && limit > 1) { limit = 1; resize(); } slow = 0; count = 0; }

    const { from, to, f, on } = where();
    dots.forEach((d, i) => i === on ? d.setAttribute("aria-current", "true") : d.removeAttribute("aria-current"));
    const key = `${from}>${to}`;
    if (key !== loaded || dirty) {
      upload(buffers.aFrom, shapes[from].pos); upload(buffers.cFrom, shapes[from].col);
      upload(buffers.aTo, shapes[to].pos); upload(buffers.cTo, shapes[to].col);
      loaded = key; dirty = false;
    }
    const m = still ? (f > 0.5 ? 1 : 0) : f;
    const A = poses[from], B = poses[to], mix = (k) => A[k] + (B[k] - A[k]) * m;
    const weight = (s) => (from === s ? 1 - m : 0) + (to === s ? m : 0);
    const sway = (s) => s === 3 ? Math.sin(t * 0.18) * 0.22 : s === 2 ? Math.sin(t * 0.3) * 0.32 : t * poses[s][1];
    const yaw = A[0] + sway(from) + (B[0] + sway(to) - A[0] - sway(from)) * m + drag + (still ? 0 : px * 0.3) - (1 - intro) * (1 - intro) * 1.6;
    const pitch = mix(2) + (still ? 0 : py * 0.18);
    const narrow = Math.max(1, 1.05 / (width / height));
    const dive = from === to ? 0 : Math.sin(m * Math.PI) * 1.4;
    /* The search: a slow start so the first improvements can be seen. */
    let front = 2, best = result.best, progress = 1;
    if (!scanned && on === 3 && weight(3) > 0.98) startScan();
    if (scan) {
      progress = clamp((now - scan.start) / SCAN_MS, 0, 1);
      front = progress < 1 ? Math.pow(progress, 2.2) : 1 + (now - scan.start - SCAN_MS) / 4000;
      for (const h of scan.hops) if (h / ALL <= front) best = h; if (progress < 1 && front < scan.hops[0] / ALL) best = scan.hops[0];
      const seenRuns = Math.min(ALL, Math.floor(front * ALL));
      $("count").textContent = progress < 1 ? `Weighed ${seenRuns.toLocaleString("en-IN")} of 4,096 · best so far ${inr(RUNS[best].cost)}` : `All 4,096 weighed. ${result.allowed.toLocaleString("en-IN")} allowed. Best ${inr(RUNS[result.best].cost)}.`;
      if (progress >= 1) { best = result.best; if (!scan.done) { scan.done = true; pulseAt = now; } if (front > 1.4) scan = null; }
    }
    current = on;
    const dist = (mix(3) - dive + weight(3) * 0.8 * (1 - progress)) * (wide ? 1 : narrow * (0.98 - 0.16 * weight(3)));
    const shift = wide ? [weight(0) * 0.44 + weight(1) * 0.46 + weight(2) * 0.44 + weight(3) * 0.42 + weight(4) * 0.46 + weight(5) * 0.4, 0]
      : [0, 0.42 * (weight(0) + weight(1) + weight(4)) + 0.52 * weight(2) + 0.55 * weight(3) + 0.3 * weight(5)];
    const scale = dpr * clamp(height / 340, 1.6, 3.2);

    /* 1. Nebula, at quarter size. */
    gl.disable(gl.BLEND);
    into(targets.sky); gl.useProgram(nebula);
    const ta = TINTS[from], tb = TINTS[to], blend = (k) => ta[k].map((v, i) => v + (tb[k][i] - v) * m);
    gl.uniform1f(uni(nebula, "uTime"), t); gl.uniform1f(uni(nebula, "uAspect"), width / height);
    gl.uniform1f(uni(nebula, "uScroll"), window.scrollY / Math.max(1, window.innerHeight) * 0.35);
    gl.uniform3fv(uni(nebula, "uTintA"), blend(0)); gl.uniform3fv(uni(nebula, "uTintB"), blend(1));
    fullscreen(nebula);

    /* 2. Stars, dust, guide lines and the 4,096 points. */
    into(targets.scene); gl.clearColor(0, 0, 0, 1); gl.clear(gl.COLOR_BUFFER_BIT);
    gl.enable(gl.BLEND); gl.blendFunc(gl.ONE, gl.ONE);

    gl.useProgram(dust);
    const cloudPass = (pos, col, count_, spread, alpha) => {
      gl.uniform1f(uni(dust, "uSpread"), spread); gl.uniform1f(uni(dust, "uAlpha"), alpha);
      const used = [bind(dust, "aPos", pos, 3), bind(dust, "aCol", col, 4)];
      gl.drawArrays(gl.POINTS, 0, count_); used.forEach((l) => gl.disableVertexAttribArray(l));
    };
    gl.uniform1f(uni(dust, "uTime"), t); gl.uniform1f(uni(dust, "uScale"), scale); gl.uniform1f(uni(dust, "uIntro"), intro);
    camera(dust, t * 0.008 + drag * 0.2 + px * 0.08, pitch * 0.4, 6.0 - window.scrollY / Math.max(1, window.innerHeight) * 0.22, [0, 0]);
    cloudPass(star.pos, star.col, STARS, 1, 1);
    camera(dust, yaw, pitch, dist, shift);
    cloudPass(cloud.pos, cloud.col, DUST, 1 + (1 - weight(0)) * 1.7, 0.09 + 0.91 * weight(0));

    gl.useProgram(lines);
    camera(lines, yaw, pitch, dist, shift);
    const drawLines = (data, rgb, alpha) => {
      if (alpha < 0.01) return;
      upload(buffers.line, data);
      const l = bind(lines, "aPos", buffers.line, 3);
      gl.uniform4f(uni(lines, "uColor"), rgb[0], rgb[1], rgb[2], alpha);
      gl.drawArrays(gl.LINES, 0, data.length / 3); gl.disableVertexAttribArray(l);
    };
    drawLines(sphereLines, C.violet, 0.34 * weight(1));
    drawLines(wall(), C.rose, 0.3 * weight(3));
    drawLines(beacon(best), C.gold, 0.7 * weight(3));
    drawLines(links, C.blue, 0.6 * weight(2));

    /* Moving sprites: pulses along the qubit links, and the marker for the best run so far. */
    const sprites = [], tones = [];
    if (weight(2) > 0.01) for (let q = 0; q < 8; q++) for (let k = 0; k < 7; k++) {
      sprites.push(...arc(q, 0.14 + 0.72 * ((t * 0.45 + q * 0.125 - k * 0.022 + 2) % 1)));
      const f_ = (1 - k / 7) * weight(2); tones.push(C.gold[0] * f_, C.gold[1] * f_, C.gold[2] * f_, 4.5 - k * 0.45);
    }
    if (scan && weight(3) > 0.01) { sprites.push(...runPos(best)); tones.push(C.gold[0] * weight(3), C.gold[1] * weight(3), C.gold[2] * weight(3), 16); }
    if (sprites.length) {
      upload(live.pos, new Float32Array(sprites)); upload(live.col, new Float32Array(tones));
      gl.useProgram(dust); camera(dust, yaw, pitch, dist, shift);
      cloudPass(live.pos, live.col, sprites.length / 3, 1, 1);
    }

    gl.useProgram(points);
    camera(points, yaw, pitch, dist, shift);
    gl.uniform1f(uni(points, "uScan"), front); gl.uniform1f(uni(points, "uScanAmp"), scan ? weight(3) : 0);
    gl.uniform1f(uni(points, "uMix"), m); gl.uniform1f(uni(points, "uTime"), t);
    gl.uniform1f(uni(points, "uScale"), scale * (wide ? 1.15 : 1.75)); gl.uniform1f(uni(points, "uIntro"), intro);
    gl.uniform1f(uni(points, "uDrift"), still ? 0 : 1 - weight(3) * 0.8 - weight(2) * 0.6);
    gl.uniform1f(uni(points, "uWave"), still ? 0 : weight(5));
    gl.uniform3fv(uni(points, "uOrigin"), runPos(best));
    gl.uniform1f(uni(points, "uPulse"), (now - pulseAt) / 1000); gl.uniform1f(uni(points, "uPulseAmp"), still ? 0 : weight(3));
    const used = [bind(points, "aFrom", buffers.aFrom, 3), bind(points, "aTo", buffers.aTo, 3), bind(points, "cFrom", buffers.cFrom, 4), bind(points, "cTo", buffers.cTo, 4), bind(points, "aSeed", buffers.aSeed, 1), bind(points, "aIndex", order, 1)];
    gl.drawArrays(gl.POINTS, 0, ALL);
    used.forEach((l) => gl.disableVertexAttribArray(l));

    /* 3. Glow at two sizes, then put it all together. */
    gl.disable(gl.BLEND);
    soften(targets.scene, targets.a, targets.b);
    soften(targets.b, targets.c, targets.d);
    into(null); gl.useProgram(composite);
    sample(composite, "uScene", 0, targets.scene); sample(composite, "uSky", 1, targets.sky);
    sample(composite, "uNear", 2, targets.b); sample(composite, "uFar", 3, targets.d);
    fullscreen(composite);
    gl.activeTexture(gl.TEXTURE0);

    lastCam = { yaw, pitch, dist, shift };
    placeTags(lastCam, clamp((weight(3) - 0.7) / 0.3, 0, 1), best, clamp((weight(2) - 0.8) / 0.2, 0, 1));
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);
})();

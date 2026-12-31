// The blood in the hero: it pours over the headline, and drops leave it for the values that a click changes.
// Two canvases look at one scene. The first lies over the headline, the second under the demo.
import { draw_mask, letters, lie } from "./headline.js";
import { liquid } from "./liquid.js";

const FALL = 460, POOL = 1000, REVEAL = 1500, ROOM = 256;

const FIELD = `#version 300 es
precision highp float; precision highp sampler2D;
in vec2 p; out vec4 color;
// Places with a radius. The last number is 1 in front of the letters, 2 more where a run starts, and 4 more if it joins the sheet widely.
uniform sampler2D places; uniform int count; uniform float join;
// Distance, and the radius there.
vec2 piece(vec3 a, vec3 b) {
  // A puddle: it stands on a line, with half its width and its height.
  if (a.z == 0.) { vec2 v = p - a.xy; float l = length(v / b.xy); return vec2(max(l * (l - 1.) / max(length(v / (b.xy * b.xy)), 1e-4), v.y), 0.); }
  // The sides touch both circles, so the nearest point moves toward the larger one.
  vec2 ba = b.xy - a.xy, w = p - a.xy; float len = max(length(ba), 1e-3), s = clamp((b.z - a.z) / len, -.96, .96); vec2 u = ba / len;
  float h = clamp((dot(w, u) + abs(w.x * u.y - w.y * u.x) * s / sqrt(1. - s * s)) / len, 0., 1.), r = mix(a.z, b.z, h);
  return vec2(length(w - ba * h) - r, r);
}
float flow(float a, float b, float k) { float m = max(k - abs(a - b), 0.) / k; return min(a, b) - m * m * k * .25; }
void main() {
  // Red is all of it, green the part in front of the letters.
  float all = 1e3, front = 1e3, ahead = 1e3; vec2 run = vec2(1e3, 0.);
  vec4 a = texelFetch(places, ivec2(0), 0);
  bool wide = a.w > 3.5;
  for (int i = 1; i <= count; i++) {
    vec4 b = i < count ? texelFetch(places, ivec2(i, 0), 0) : vec4(2.);
    if (b.w < 1.5) { vec2 c = piece(a.xyz, b.xyz); if (c.x < run.x) run = c; if (min(mod(a.w, 2.), b.w) > .5) ahead = min(ahead, c.x); }
    else {
      // Runs flow into each other.
      float k = wide ? join * 2.4 : min(join, run.y * 1.4) + 1.;
      all = flow(run.x, all, k);
      front = flow(ahead, front, min(join, run.y) + 1.);
      run = vec2(1e3, 0.); ahead = 1e3; wide = b.w > 3.5;
    }
    a = b;
  }
  color = vec4(-all, -front, 0., 1.);
}`;

let pours = [], wake = null;

/// Lets a drop fall to each of the elements `to` names, and calls `land` when they arrive.
export function pour(to, land) {
  if (!wake) return land();
  pours.push({ to: to.split(" "), at: performance.now(), land });
  wake();
}

export function start() {
  const find = (s) => document.querySelector(s), title = find("h1"), hero = find(".hero");
  const [strand, under] = [find("#strand"), find("#pour")];
  const over = liquid(strand, { fragment: FIELD, level: [0, 1] }), below = over && liquid(under, { fragment: FIELD, level: [0, 1] });
  if (!below) return;
  for (const { gl } of [over, below]) {
    gl.activeTexture(gl.TEXTURE3); gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
    for (const side of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER]) gl.texParameteri(gl.TEXTURE_2D, side, gl.NEAREST);
  }
  const still = matchMedia("(prefers-reduced-motion: reduce)");
  let body = [], stop = null, falls = {}, bead = null, size = 0, sharp = 2, unsettled = true;
  let x = 0, y = 0, tx = 0, ty = 0, frame = 0, seen = true, last = 0, slow = 0, born = 0;

  const fit = () => {
    const home = hero.getBoundingClientRect(), glyphs = letters(title, home), { em, lines } = glyphs;
    const rect = (el) => { const r = el.getBoundingClientRect(); return { x: r.left - home.left, y: r.top - home.top, w: r.width, h: r.height }; };
    const name = rect(title), top = -Math.round(home.top + scrollY), wide = Math.round(home.width), narrow = wide < 1200, stacked = wide < 960;
    const d = lines[0][9], base = lines[1][0].y, dot = lines[1].at(-1), r = 0.088 * em;
    size = em;
        body = lie(glyphs, top, rect(find("header nav")).x);
    const [bx, by, br] = body.at(-1).line.at(-1);
    bead = { x: bx, y: by, r: br };
    stop = [[dot.x + dot.wide * 0.5 + em * 0.02, dot.y - r, r, 1], [dot.x + dot.wide * 0.5 + em * 0.02, dot.y - r * 0.96, r, 1]];
    // A drop leaves the blood that hangs above its value, or else comes from behind the letter that is there.
    // Where the demo stands under the text, it gathers in the free space above its value.
    const foot = Math.round(base + 0.03 * em), hangs = [{ x: bead.x, y: bead.y + bead.r * 0.4 }, { x: stop[0][0], y: stop[0][1] }];
    falls = {};
    for (const el of document.querySelectorAll("[data-fall]")) {
      const box = rect(el), to = { x: box.x + box.w / 2, y: box.y + box.h - 1.5, w: box.w };
      const from = stacked ? { x: to.x, y: box.y - 0.3 * em } : hangs.find((h) => Math.abs(h.x - to.x) < 0.3 * em) ?? { x: to.x, y: to.x < dot.x ? foot : d.y - 0.1 * em, behind: true };
      falls[el.dataset.fall] = { from, to };
    }
    const left = Math.round(name.x + name.w * (narrow ? 0.53 : 0.5)), scale = Math.min(devicePixelRatio, sharp);
    const look = { scale, texel: Math.max(em / 140, 0.75), deep: 0.13 * em, lift: Math.min(0.035 * em, 8), folds: 0.5 };
    const put = (canvas, on, box, mask) => {
      Object.assign(canvas.style, { left: box.x + "px", top: box.y + "px", width: box.w + "px", height: box.h + "px" });
      on.place({ ...look, box, mask });
    };
    const box = { x: left, y: top, w: wide - left, h: foot - top }, mask = document.createElement("canvas");
    draw_mask(mask, box, scale, glyphs);
    put(strand, over, box, mask);
    const from = narrow ? 0 : left, low = Math.max(...Object.values(falls).map((f) => f.to.y));
    put(under, below, { x: from, y: foot, w: wide - from, h: Math.round(low + 12) - foot });
    title.classList.add("wet");
    unsettled = true;
    wake();
  };

  /// The drops in the air and the puddles they leave.
  const falling = (now) => {
    const out = [], r = Math.max(0.042 * size, 7);
    for (const p of pours) for (const name of p.to) {
      const { from, to } = falls[name], landed = (q) => q.to.includes(name) && now - q.at >= FALL;
      if (landed(p) && pours.findLast(landed) !== p) continue;
      const t = (now - p.at) / FALL;
      if (t < 1 && !still.matches) {
        // It swells, lets go, and falls faster and faster.
        const at = (t) => { const s = Math.max(t - 0.22, 0) / 0.78; return [from.x + (to.x - from.x) * s, from.y + (to.y - r - from.y) * s * s]; };
        const full = r * Math.min(t / 0.22, 1) ** 0.5 + 0.1;
        const [dx, dy] = at(t), [ex, ey] = at(Math.max(t - 0.05, 0)), far = Math.min(1, (1.5 * r) / (Math.hypot(dx - ex, dy - ey) || 1));
        const front = from.behind ? 0 : 1;
        out.push([[dx, dy, full, front], [dx + (ex - dx) * far, dy + (ey - dy) * far, full * 0.45, front]]);
      } else {
        const s = still.matches ? 0.25 : Math.min((now - p.at - FALL) / POOL, 1), open = Math.min(s / 0.14, 1) ** 0.6 * (1 - Math.max(s - 0.35, 0) / 0.65) ** 1.5;
        if (open > 0.03) out.push([[to.x, to.y, 0, 1], [to.w * 0.42 * open, 9 * open, 0, 1]]);
      }
    }
    return out;
  };
  const draw = (now) => {
    born ||= now;
    for (const p of pours) if (p.land && (still.matches || now - p.at >= FALL)) { p.land(); p.land = null; }
    pours = still.matches ? pours.slice(-1) : pours.filter((p) => now - p.at < FALL + POOL);
    x += (tx - x) * 0.06; y += (ty - y) * 0.06;
    const s = still.matches ? 0 : now / 1000, age = still.matches ? 1 : Math.min((now - born) / REVEAL, 1);
    const given = still.matches ? 0 : Math.min(pours.reduce((sum, p) => { const t = (now - p.at) / 1000; return sum + 0.2 * Math.min(t * 10, 1) * Math.exp(-t * 3); }, 0), 0.35);
    const places = [];
    const put = (line, wide) => line.forEach(([px, py, r, front], i) => places.push(px, py, r, front + (i ? 0 : wide ? 6 : 2)));
    put(stop);
    for (const { from, to, line } of body) {
      const grown = Math.min(Math.max((age - from) / (to - from), 0), 1) * (line.length - 1), whole = Math.floor(grown);
      if (!grown) continue;
      const here = line.slice(0, whole + 1);
      if (whole < grown) here.push(line[whole].map((v, k) => (k === 3 ? v : v + (line[whole + 1][k] - v) * (grown - whole))));
      // The bead hangs from a thread: it sinks and rises a little, and gives some of itself to each drop.
      if (line.at(-1)[1] === bead.y) here.forEach(([px, py, r, front], i) => { const late = Math.max(i / (line.length - 1) - 0.6, 0) / 0.4; here[i] = [px, py + size * 0.012 * Math.sin(s * 1.1) * late, r * (1 - given * 0.6 * late), front]; });
      put(here, true);
    }
    for (const drop of falling(now)) if (places.length <= (ROOM - 2) * 4) put(drop);
    const count = places.length / 4, data = new Float32Array(ROOM * 4);
    data.set(places);
    const fill = (gl) => (at, cover) => {
      gl.activeTexture(gl.TEXTURE3);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, ROOM, 1, 0, gl.RGBA, gl.FLOAT, data);
      gl.uniform1i(at("places"), 3); gl.uniform1i(at("count"), count); gl.uniform1f(at("join"), 0.14 * size);
      cover();
    };
    const how = { steps: still.matches || unsettled ? 400 : 20, time: s, tilt: [x + 0.05 * Math.sin(s * 0.4), y + 0.04 * Math.sin(s * 0.31)] };
    unsettled = false;
    over.draw(fill(over.gl), how); below.draw(fill(below.gl), how);
  };
  const tick = (now) => {
    // Fewer pixels on a device that cannot keep up.
    slow = now - last > 26 && now - last < 200 ? slow + 1 : Math.max(slow - 1, 0);
    last = now;
    if (slow > 20 && sharp > 1) { sharp = Math.max(sharp * 0.75, 1); slow = 0; return void fit(); }
    draw(now);
    frame = requestAnimationFrame(tick);
  };
  const run = () => {
    cancelAnimationFrame(frame);
    if (seen && body.length) frame = requestAnimationFrame(still.matches ? draw : tick);
    // Out of sight there is nothing to wait for.
    else { for (const p of pours) p.land?.(); pours = []; }
  };
  document.fonts.load(`900 16px "Schibsted Grotesk"`).then(() => {
    wake = run;
    new ResizeObserver(fit).observe(hero);
  });
  addEventListener("pointermove", (e) => { tx = (e.clientX / innerWidth - 0.5) * 0.24; ty = (e.clientY / innerHeight - 0.5) * 0.18; }, { passive: true });
  still.addEventListener("change", run);
  addEventListener("theme", run);
  new IntersectionObserver(([e]) => { seen = e.isIntersecting; run(); }).observe(hero);
}

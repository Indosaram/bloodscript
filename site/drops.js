// Draws the drops as one liquid. BloodScript moves them with `step`.
import { liquid } from "./liquid.js";

const DROPS = `#version 300 es
in vec3 q; uniform vec4 box; uniform float texel;
void main() { gl_Position = vec4((q.xy - box.xy) / box.zw * 2. - 1., 0., 1.); gl_PointSize = 2. * q.z / texel; }`;
// Every drop adds a soft hill. Where the hills together are high enough there is blood, so near drops run together.
const HILL = `#version 300 es
precision highp float;
out vec4 color;
void main() { vec2 v = gl_PointCoord * 2. - 1.; float h = max(1. - dot(v, v), 0.); color = vec4(h * h, 1., 0., 1.); }`;

export function flow(id, step) {
  const canvas = document.getElementById(id), on = liquid(canvas, { vertex: DROPS, fragment: HILL, level: [0.42, 26] });
  if (!on) return void (canvas.hidden = true);
  const { gl } = on, points = gl.createBuffer(), still = matchMedia("(prefers-reduced-motion: reduce)");
  let drops, all, width = 0, height = 0, frame = 0, px = -999, py = -999, seen = false, steps = 200;

  const size = () => {
    width = canvas.clientWidth; height = canvas.clientHeight;
    const n = Math.round((width * height) / 3700);
    if (drops?.length !== n * 4) {
      drops = new Float64Array(n * 4); all = new Float32Array(n * 3);
      for (let i = 0; i < n; i++) { drops[i * 4] = Math.random() * width; drops[i * 4 + 1] = 14 + Math.random() * (height - 28); drops[i * 4 + 2] = 1; }
      for (let i = 0; i < 120; i++) step(drops, width, height, px, py);
    }
    on.place({ box: { x: 0, y: 0, w: width, h: height }, scale: Math.min(devicePixelRatio, 1.5), texel: 1.5, deep: 30, lift: 6 });
    steps = 200;
    draw(0);
  };
  const draw = (now) => {
    // Sizes differ, always in the same way.
    for (let i = 0; i < all.length / 3; i++) { all[i * 3] = drops[i * 4]; all[i * 3 + 1] = drops[i * 4 + 1]; all[i * 3 + 2] = 26 + 62 * ((i * 0.618034) % 1) ** 2.2; }
    on.draw(() => {
      gl.bindBuffer(gl.ARRAY_BUFFER, points);
      gl.bufferData(gl.ARRAY_BUFFER, all, gl.DYNAMIC_DRAW);
      gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 0, 0);
      gl.enable(gl.BLEND); gl.blendFunc(gl.ONE, gl.ONE);
      gl.drawArrays(gl.POINTS, 0, all.length / 3);
      gl.disable(gl.BLEND);
    }, { steps, time: now / 1000, tilt: [-0.14, -0.12] });
    steps = 16;
  };
  const tick = (now) => {
    for (let i = 0; i < 4; i++) step(drops, width, height, px, py);
    draw(now);
    frame = requestAnimationFrame(tick);
  };
  const run = () => {
    cancelAnimationFrame(frame);
    if (seen && !still.matches) frame = requestAnimationFrame(tick);
  };
  const move = (e) => { const r = canvas.getBoundingClientRect(); px = e.clientX - r.left; py = e.clientY - r.top; };
  const leave = () => { px = py = -999; };
  new ResizeObserver(size).observe(canvas);
  new IntersectionObserver(([e]) => { seen = e.isIntersecting; run(); }).observe(canvas);
  canvas.addEventListener("pointermove", move);
  canvas.addEventListener("pointerleave", leave);
  still.addEventListener("change", run);
  addEventListener("theme", () => draw(performance.now()));
}

/// Milliseconds that `work` takes: the median of 9 runs, after 3 that let the engine warm up.
export function time(work) {
  const all = [];
  for (let i = -3; i < 9; i++) {
    const from = performance.now();
    work();
    if (i >= 0) all.push(performance.now() - from);
  }
  return all.sort((a, b) => a - b)[4];
}

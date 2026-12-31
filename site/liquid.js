// The surface of a liquid that lies on the page, for the hero and for the pool.
// A caller draws where blood is. Its height is then solved the way surface tension and weight settle it:
// a thin thread is round, a wide puddle is flat with a round edge. One light is reflected in all of it.
const QUAD = `#version 300 es
in vec2 q; uniform vec4 box; uniform float up; out vec2 p;
void main() { p = box.xy + q * box.zw; gl_Position = vec4(q.x * 2. - 1., (q.y * 2. - 1.) * up, 0., 1.); }`;
const HEAD = `#version 300 es
precision highp float;
in vec2 p; out vec4 color;
uniform sampler2D field, height, mask;
uniform vec4 area; uniform vec2 level; uniform float texel;
// How far outside the blood a place is, in pixels.
float outside(vec2 at) { return (level.x - texture(field, (at - area.xy) / area.zw).x) * level.y; }
`;
const SETTLE = HEAD + `uniform float flat_;
void main() {
  ivec2 i = ivec2(gl_FragCoord.xy);
  float around = texelFetch(height, i + ivec2(1, 0), 0).x + texelFetch(height, i - ivec2(1, 0), 0).x + texelFetch(height, i + ivec2(0, 1), 0).x + texelFetch(height, i - ivec2(0, 1), 0).x;
  float a = texel * texel, d = (level.x - texelFetch(field, i, 0).x) * level.y;
  color = vec4(clamp(.5 - d / texel, 0., 1.) * (around + a) / (4. + a / (flat_ * flat_)));
}`;
const LIGHT = HEAD + `uniform vec4 box; uniform float scale, deep, lift, folds, masked, time, dark; uniform vec2 tilt;
float high(vec2 at) { return texture(height, (at - area.xy) / area.zw).x; }
float panel(vec2 n, vec2 at, vec2 half_, float turn, float soft) {
  vec2 v = n - at; v = vec2(v.x * cos(turn) + v.y * sin(turn), v.y * cos(turn) - v.x * sin(turn));
  vec2 e = smoothstep(half_ + soft, half_ - soft, abs(v));
  return e.x * e.y * (.72 + .28 * smoothstep(half_.y, -half_.y, v.y));
}
void main() {
  float d = outside(p), t = texel;
  vec2 g = vec2(outside(p + vec2(t, 0.)) - outside(p - vec2(t, 0.)), outside(p + vec2(0., t)) - outside(p - vec2(0., t))) / (2. * t);
  float cover = clamp(.5 - d / max(length(g), .25) * scale, 0., 1.);
  vec2 off = vec2(.35, 1.) * lift;
  float shade = .2 * smoothstep(lift * 1.4, -lift * 1.4, outside(p - off)) + .16 * smoothstep(lift * .5, -lift * .5, outside(p - off * .35));
  vec2 uv = (p - box.xy) / box.zw;
  float near = 0.;
  if (masked > .5) {
    float ink = smoothstep(.55, 1., textureLod(mask, uv, 0.).a);
    float front = texture(field, (p - area.xy) / area.zw).y;
    cover *= mix(1., clamp(.5 + front * scale, 0., 1.), ink);
    shade *= 1. - ink;
    near = smoothstep(2., -4., front) * textureLod(mask, uv - vec2(1., 4.) / box.zw, 3.4).a;
  }
  if (cover + shade < .002) { color = vec4(0.); return; }
  float u = max(high(p), 0.), thick = sqrt(4. * u);
  vec2 s = -2. * vec2(high(p + vec2(t, 0.)) - high(p - vec2(t, 0.)), high(p + vec2(0., t)) - high(p - vec2(0., t))) / (2. * t);
  // Blood on the move is never quite smooth.
  float body = smoothstep(.25, 1., thick / deep);
  // A heavy sheet falls in folds.
  float sheet = smoothstep(.85, 1.35, thick / deep);
  s.x += thick * sheet * folds * sin(p.x / deep * 1.25 + .5 * sin(p.y / deep * .5) + time * .15);
  s.y -= thick * sheet * folds * .6;
  s += thick * body * .1 * vec2(sin(p.y / deep * 1.7 + p.x / deep * .8 - time * .7), cos(p.x / deep * 1.9 - p.y / deep * .6 + time * .5));
  vec3 n = normalize(vec3(s, thick + .02 * deep));
  // Thin blood lets the light of the page through, thick blood keeps it.
  float k = thick / deep;
  vec3 c = mix(vec3(.9, .075, .1), vec3(.72, .02, .055), smoothstep(.05, .5, k));
  // On a dark page the thick parts are lighter, or they would sink into it, and the shadow has no colour.
  c = mix(c, mix(vec3(.43, .004, .03), vec3(.5, .006, .035), dark), smoothstep(.5, 1.6, k) * .75);
  c *= .9 + .3 * dot(n.xy, vec2(-.5, -.75));
  // Light that went in above on the left comes out below on the right.
  c += vec3(.42, .03, .035) * smoothstep(.45, .95, dot(n.xy, normalize(vec2(.5, .8)))) * smoothstep(.2, .8, k);
  c *= 1. - .45 * near;
  vec2 m = n.xy + tilt;
  float rough = mix(.13, .055, body);
  float key = panel(m, vec2(-.46, -.36), vec2(.12, .34), .42, rough);
  float strip = panel(m, vec2(.74, -.3), vec2(.045, .36), -.25, rough * .8);
  float floor_ = panel(m, vec2(.12, .84), vec2(.5, .05), .1, .1);
  c = mix(c, vec3(1., .3, .3), .32 * smoothstep(.05, .8, -m.y));
  c = mix(c, vec3(1., .965, .945), key * .92);
  c = mix(c, vec3(1., .74, .7), strip * .38);
  c = mix(c, vec3(.96, .5, .47), floor_ * .28);
  color = vec4(c * cover + vec3(.16, .01, .02) * (1. - dark) * shade * (1. - cover), cover + shade * (1. - cover));
}`;

function link(gl, vertex, fragment) {
  const program = gl.createProgram();
  for (const [type, text] of [[gl.VERTEX_SHADER, vertex], [gl.FRAGMENT_SHADER, fragment]]) {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, text); gl.compileShader(shader); gl.attachShader(program, shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS) && !gl.isContextLost()) throw new Error(gl.getShaderInfoLog(shader));
  }
  gl.bindAttribLocation(program, 0, "q");
  gl.linkProgram(program);
  const at = {};
  return { program, at: (name) => (at[name] ??= gl.getUniformLocation(program, name)) };
}

/// A liquid on `canvas`, or null where the browser cannot draw it. `vertex` and `fragment` draw where blood is:
/// more than `level[0]` in red is inside, and `level[1]` turns the difference into pixels. Green is the same for what is in front of the mask.
export function liquid(canvas, { vertex = QUAD, fragment, level }) {
  const gl = canvas.getContext("webgl2", { premultipliedAlpha: true, antialias: false });
  if (!gl || !(gl.getExtension("EXT_color_buffer_float") ?? gl.getExtension("EXT_color_buffer_half_float"))) return null;
  const source = link(gl, vertex, fragment), settle = link(gl, QUAD, SETTLE), light = link(gl, QUAD, LIGHT);
  const quad = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, quad);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, 0, 2, 0, 0, 2]), gl.STATIC_DRAW);
  gl.enableVertexAttribArray(0);
  const cover = () => { gl.bindBuffer(gl.ARRAY_BUFFER, quad); gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0); gl.drawArrays(gl.TRIANGLES, 0, 3); };
  const picture = (unit, filter) => {
    const texture = gl.createTexture();
    gl.activeTexture(gl.TEXTURE0 + unit); gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return texture;
  };
  const target = (unit) => ({ texture: picture(unit, gl.LINEAR), frame: gl.createFramebuffer() });
  const field = target(0), glyphs = picture(2, gl.LINEAR_MIPMAP_LINEAR);
  let now = target(1), next = target(1), wide = 0, tall = 0, set = null;
  const use = (part) => {
    gl.useProgram(part.program);
    gl.uniform1i(part.at("field"), 0); gl.uniform1i(part.at("height"), 1); gl.uniform1i(part.at("mask"), 2);
    gl.uniform4fv(part.at("area"), set.area); gl.uniform2fv(part.at("level"), level); gl.uniform1f(part.at("texel"), set.texel);
  };
  const into = (to) => { gl.bindFramebuffer(gl.FRAMEBUFFER, to?.frame ?? null); gl.viewport(0, 0, to ? wide : canvas.width, to ? tall : canvas.height); };
  return {
    gl,
    /// `box` is the canvas in the caller's pixels. The liquid is solved a little past it, so that two canvases can meet.
    /// `folds` is for a sheet that falls.
    place({ box, scale, texel, deep, lift, folds = 0, mask }) {
      const pad = Math.ceil((deep * 2) / texel) * texel;
      wide = Math.ceil((box.w + 2 * pad) / texel); tall = Math.ceil((box.h + 2 * pad) / texel);
      set = { box: [box.x, box.y, box.w, box.h], area: [box.x - pad, box.y - pad, wide * texel, tall * texel], scale, texel, deep, lift, folds, mask };
      canvas.width = Math.round(box.w * scale); canvas.height = Math.round(box.h * scale);
      for (const [unit, to] of [[0, field], [1, now], [1, next]]) {
        gl.activeTexture(gl.TEXTURE0 + unit); gl.bindTexture(gl.TEXTURE_2D, to.texture);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, wide, tall, 0, gl.RGBA, gl.HALF_FLOAT, null);
        gl.bindFramebuffer(gl.FRAMEBUFFER, to.frame);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, to.texture, 0);
      }
      gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, glyphs);
      if (mask) { gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, mask); gl.generateMipmap(gl.TEXTURE_2D); }
    },
    /// `fill` sets what the caller's shaders need and draws them. `steps` is how far the surface settles.
    draw(fill, { steps, time, tilt }) {
      into(field);
      gl.clear(gl.COLOR_BUFFER_BIT);
      use(source);
      gl.uniform4fv(source.at("box"), set.area); gl.uniform1f(source.at("up"), 1);
      fill(source.at, cover);
      use(settle);
      gl.uniform4fv(settle.at("box"), set.area); gl.uniform1f(settle.at("up"), 1); gl.uniform1f(settle.at("flat_"), set.deep * 0.8);
      gl.activeTexture(gl.TEXTURE1);
      for (let i = 0; i < steps; i++) { gl.bindTexture(gl.TEXTURE_2D, now.texture); into(next); cover(); [now, next] = [next, now]; }
      gl.bindTexture(gl.TEXTURE_2D, now.texture);
      into(null);
      use(light);
      gl.uniform4fv(light.at("box"), set.box); gl.uniform1f(light.at("up"), -1); gl.uniform1f(light.at("masked"), set.mask ? 1 : 0);
      for (const name of ["scale", "deep", "lift", "folds"]) gl.uniform1f(light.at(name), set[name]);
      gl.uniform1f(light.at("time"), time); gl.uniform1f(light.at("dark"), document.documentElement.dataset.theme === "dark" ? 1 : 0); gl.uniform2fv(light.at("tilt"), tilt);
      cover();
    },
  };
}

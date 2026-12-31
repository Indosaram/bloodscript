// Where the headline's letters are, how the blood lies on them, and a mask of their shapes.
// All positions are CSS pixels from the top left corner of the hero.

/// The letters of the headline: left edge, width and baseline of each, by line.
export function letters(title, hero) {
  const style = getComputedStyle(title), em = parseFloat(style.fontSize), font = `${style.fontWeight} ${em}px ${style.fontFamily}`;
  const g = document.createElement("canvas").getContext("2d");
  g.font = font;
  const m = g.measureText("o"), rise = m.fontBoundingBoxAscent / (m.fontBoundingBoxAscent + m.fontBoundingBoxDescent);
  const lines = [...title.querySelectorAll("span")].map((line) => {
    const out = [], walk = document.createTreeWalker(line, NodeFilter.SHOW_TEXT), range = document.createRange();
    for (let node; (node = walk.nextNode()); ) {
      for (let i = 0; i < node.data.length; i++) {
        range.setStart(node, i); range.setEnd(node, i + 1);
        const r = range.getBoundingClientRect();
        out.push({ text: node.data[i], x: r.left - hero.left, y: r.top - hero.top + r.height * rise, wide: r.width });
      }
    }
    return out;
  });
  return { em, font, lines };
}

/// Draws the letters into `mask`, which covers `box`. The last full stop is left out: it is blood.
export function draw_mask(mask, box, scale, { font, lines }) {
  mask.width = Math.round(box.w * scale); mask.height = Math.round(box.h * scale);
  const g = mask.getContext("2d");
  g.setTransform(scale, 0, 0, scale, -box.x * scale, -box.y * scale);
  g.font = font;
  for (const c of [...lines[0], ...lines[1].slice(0, -1)]) g.fillText(c.text, c.x, c.y);
}

/// The blood on the headline, as runs: { from, to, line }. `from` and `to` say when it starts to flow and when it is there.
/// A place in a line is [x, y, radius, front]. A sheet hangs from the top edge, and two falls leave it. Each falls straight:
/// behind the top of a letter, through its opening, over the lower edge, and into a drop. It changes sides in the opening, where no letter is.
/// Where the links at the top begin, at `edge`, the page has no more room for it: a fall that would touch them comes from behind the words.
export function lie({ em, lines }, top, edge) {
  const middle = (i) => lines[0][i].x + lines[0][i].wide * (i === 9 ? 0.515 : 0.54), base = lines[0][7].y, out = [];
  const fall = (from, to, x, ...stops) => out.push({ from, to, line: smooth(stops.map(([up, r]) => [x, base - up * em, r * em])).map((p) => [...p, p[1] > base - 0.27 * em ? 1 : 0]) });
  const sky = (base - top) / em;
  const first = middle(7), last = middle(9), clear = (x) => x + 0.1 * em < edge;
  const above = (x, wide, less) => (clear(x) ? [[sky, wide], [0.6, less]] : [[0.46, 0.05]]);
  // The lower edge of the sheet, from left to right: how far it hangs into the page.
  const sheet = (...at) => out.push({ from: 0, to: 0.2, line: smooth(at.map(([x, down]) => [x, top + (down - 0.3) * em, 0.3 * em])).map((p) => [...p, 0]) });
  if (!clear(last) && clear(first)) sheet([first - 0.62 * em, -0.2], [first - 0.3 * em, 0.02], [first - 0.08 * em, 0.12], [first + 0.1 * em, -0.12]);
  else if (clear(last)) sheet([first - 0.7 * em, -0.14], [first - 0.3 * em, 0.02], [first + 0.1 * em, 0.13], [last - 0.25 * em, 0.03], [last - 0.08 * em, -0.13]);
  fall(0.1, 0.6, first, ...(clear(last) ? above(first, 0.13, 0.09) : above(first, 0.09, 0.07)), [0.3, 0.06], [0.05, 0.041], [-0.03, 0.036], [-0.09, 0.046], [-0.17, 0.074]);
  fall(0.15, 1, last, ...above(last, 0.08, 0.068), [0.3, 0.052], [0, 0.032], [-0.2, 0.014], [-0.3, 0.019], [-0.42, 0.062], [-0.55, 0.135]);
  return out;
}

/// A curve through the places that never swings past them, in eight steps from one to the next.
function smooth(places) {
  const span = places.slice(1).map((b, i) => Math.hypot(b[0] - places[i][0], b[1] - places[i][1]));
  const rise = span.map((h, i) => places[i].map((v, k) => (places[i + 1][k] - v) / h));
  const slope = places.map((_, i) => places[0].map((_, k) => {
    const [a, b] = [rise[i - 1]?.[k], rise[i]?.[k]];
    if (a === undefined || b === undefined) return a ?? b;
    return a * b <= 0 ? 0 : (3 * (span[i - 1] + span[i])) / ((2 * span[i] + span[i - 1]) / a + (span[i] + 2 * span[i - 1]) / b);
  }));
  const line = [];
  for (let i = 0; i < span.length; i++) for (let n = 0; n < 8; n++) {
    const t = n / 8, u = 1 - t;
    line.push(places[i].map((v, k) => (1 + 2 * t) * u * u * v + t * u * u * span[i] * slope[i][k] + t * t * (3 - 2 * t) * places[i + 1][k] - t * t * u * span[i] * slope[i + 1][k]));
  }
  return [...line, places.at(-1)];
}

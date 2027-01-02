# BloodScript landing page: design

One idea carries the page: data is blood. It hangs from the top edge as one sheet, and two straight falls leave it: each goes behind a letter, through its opening, over the lower edge, and ends in a drop. It falls further only where the program sends it. Few forms, every contour one smooth curve, and a width that always changes: never a tube, never a lump. Blood is shown as liquid only, never as a body: no hearts, vessels, cells, or valves.

## Colour
Light and dark. The page follows the system, and the button in the header overrides it until it is pressed back; `public/theme.js` does both. Tokens are custom properties in `public/style.css`.

| Token | Light | Dark | Use |
| --- | --- | --- | --- |
| `--ground` | `#e8eae7` | `#0d0d0c` | page |
| `--sheet` | `#f4f5f2` | `#191a18` | code |
| `--line` | `#bfc3bd` | `#373a35` | rules in tables |
| `--edge` | `#7c807a` | `#7f837c` | drawn lines in the bug trail |
| `--ink` | `#11110f` | `#f0f1ec` | text, controls, main button |
| `--soft` | `#42453f` | `#abafa7` | secondary text |
| `--blood` | `#c90a1c` | `#d80d20` | what flows, and nothing else |
| `--deep` | `#6e0410` | `#ba2430` | bugs |
| `--spent` | `#a3a8a1` | `#6b6f69` | what flows in the systems compared with |

## Logo
A text cursor with a drop of blood hanging from it, and together a lowercase b. The cursor is `--ink`, the drop `--blood`: only what changed is red. It is drawn in `layout.blsx`, `public/icon.svg`, and `public/apple-touch-icon.png`. Never one red shape with a round hole, which is the mark of a headphone maker.

## Type
Schibsted Grotesk for everything, at 900 with -0.05em tracking for headings and values and 500 for text. Commit Mono at 500 for code only. Both are under the SIL Open Font License and served from `public/fonts`. The headline fills the content width.

## Layout
Up to 1520 px wide, 32 px at the sides, 16 px on a phone. No frame, no cards. Under the headline everything stands on three columns and on lines 32 px high: subhead, code and values share their baselines, and the buttons, the status line and the steppers share a row. The values read as the formula: apples ×2 + pears ×3 = total. The three facts stand below, smaller than the values. Order: hero, full-stack, bugs, speed, wasm, start.

## Sections
- Hero. `headline.js` finds the letters, how the blood lies on them and a mask of their shapes; `blood.js` pours it on two canvases, one over the headline and one under the demo; `liquid.js` settles its surface and lights it, here and in the pool. The cart is a real BloodScript view: a click sends drops only to the values that depend on what changed, and a value is written when its drop lands. The last full stop is a drop. On a page under 960 px the drops start below the buttons. Without WebGL 2 an SVG drop takes its place, and the demo works alone.
- Full-stack. Zero-JS section pairing a `.server.bls` loader (`needs { Db }`) and a `.blsx` view side by side, followed by a ruled summary of built-in full-stack features and the measured SQLite SSR comparison against Next.js 16.
- Bugs. Five programs from `examples/bugs/`, with what `tsc --strict` and `bls` really print. `bugs.json` there holds the output.
- Speed and Wasm. The race plays measured times 30 times slower, followed by the 10,000-row table. The pool is one liquid made of drops that a BloodScript function moves in WebAssembly. Below them, one function compiled both ways is timed in the visitor's browser, whatever the result.
- Start.
- Left out: testimonials, logos, feature grids, gore, gothic type.

## Motion
Each movement answers a click, the pointer, or a section coming into view; only the blood moves by itself, and barely. It stops when out of sight. With reduced motion everything shows its final state and the blood is a still picture.

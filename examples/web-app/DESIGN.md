# Running log: design

An example application for one runner. It is read after a run, often on a phone, and answers two questions: how the weeks are going, and what that means for the next race. The bars of the last weeks are its one large picture; everything else is quiet.

## Colour
Declared as custom properties in `style.css`. Both themes follow the system.

| Token | Light | Dark | Use |
| --- | --- | --- | --- |
| `--ground` | `#eef1ee` | `#101614` | page |
| `--sheet` | `#fbfcfa` | `#18201d` | fields, dialog, form |
| `--ink` | `#13211b` | `#e9efeb` | text |
| `--soft` | `#4e5d56` | `#a3b2ab` | secondary text |
| `--line` | `#d3dad5` | `#2c3833` | rules |
| `--edge` | `#7b8a83` | `#6f8079` | borders of fields |
| `--track` | `#b5371a` | `#f0815f` | the main button, the newest week |
| `--on-track` | `#ffffff` | `#1c0a04` | text on `--track` |
| `--bar` | `#5f8a77` | `#4c7568` | earlier weeks |
| `--bad` | `#a3182b` | `#ff9aa2` | mistakes and deleting |

## Type
System fonts, so nothing is loaded: `"Avenir Next", "Segoe UI Variable Text", system-ui`. Sizes: 2.5rem (title), 1.375rem (h2), 1.0625rem (body), 0.875rem (small, always in `--soft`). Numbers are tabular.

## Space and layout
Steps of 4 px: 4, 8, 12, 16, 24, 32, 48.

Layout: two columns from 900 px, content and a 20rem side column; one column below. Under 640 px the table leaves out the notes, under 520 px the chart shows five weeks. The document is the only scroller. Source order is the reading order on a phone: weeks, add, races, runs.

## Screen brief
- Primary action: Add run.
- Priorities: the weeks, the form, the next races.
- Required: week bars with kilometres and dates; day, distance, time, note; race name, day, distance, time, pace; each run with its delete button.
- Left out: totals in tiles, a subtitle under the title, icons beside headings, a card around every section.

## Parts and states
- Button: main, plain, danger, quiet (icon). Hover, pressed, focus. While saving, the main button keeps its size and is dimmed.
- Field: default, focus. What is wrong is said below the form.
- Weeks, races, runs: waiting, failed, empty, filled.
- Dialog: focus starts on "Keep it", Escape closes, the page behind cannot be used.

## Motion
The dialog fades in over 120 ms. Nothing moves when the system asks for less motion.

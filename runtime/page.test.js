import { test } from "node:test";
import assert from "node:assert/strict";
import { document } from "./dom.js";
import * as $ from "./testing_index.js";

const open = (html) => {
  const t = $.template(html, false);
  return $.Page_open((parent, before) => { const first = $.open(t); return $.close(first, first.parentNode.lastChild, parent, before); });
};
const code = (e) => e.code === "page";

test("selectors", () => {
  open('<ul id="a"><li class="x y">1</li><li data-k="v w">2</li><li>3</li></ul><p title="a&amp;b">4</p><p>5</p>');
  for (const [selector, want] of [
    ["li", "123"], ["#a > .x", "1"], [".x.y", "1"], ["li + li", "23"], [".x ~ li", "23"], ["li:nth-child(2)", "2"], ["li:nth-child(odd)", "13"],
    ["li:nth-child(-n+2)", "12"], ["li:not(.x)", "23"], ["[data-k~=w]", "2"], ["[title='a&b'], .x", "14"], ["p:last-child", "5"], ["ul li:first-child", "1"], ["p li", ""], ["ul > *", "123"],
  ]) assert.equal($.Page_texts({}, selector).join(""), want, selector);
  for (const bad of ["", "li[", "li:hover", "> li", "li,,p"]) assert.throws(() => $.Page_texts({}, bad), code, bad);
});

test("nodes move and leave", () => {
  open("<p id=\"a\">1</p><p id=\"b\">2</p>");
  const [a, b] = document.querySelectorAll("p"), parent = a.parentNode;
  parent.insertBefore(b, a);
  assert.equal(parent.textContent, "21");
  assert.throws(() => a.insertBefore(parent, null), /into itself/);
  b.remove();
  assert.deepEqual([parent.firstChild === a, a.previousSibling, b.isConnected, a.isConnected], [true, null, false, true]);
});

test("inputs act like those of a browser", () => {
  open('<form><input id="t" value="x"><textarea id="m">\na</textarea><input id="r1" type="radio" name="r" checked><input id="r2" type="radio" name="r">'
    + '<select id="s"><option>one</option><option value="2" selected>two</option><option value="3" disabled>three</option></select><input id="c" type="checkbox"><label for="c" id="l">c</label></form>');
  const seen = [], $id = (id) => document.getElementById(id);
  for (const type of ["input", "change", "click", "submit", "focus"]) document.addEventListener(type, (e) => seen.push(e.target.id + ":" + type));
  assert.deepEqual(["#t", "#m", "#s"].map((x) => $.Page_value({}, x)), ["x", "a", "2"]);
  $.Page_fill({}, "#t", "a\nb");
  assert.equal($id("t").value, "ab");
  assert.equal($id("t").getAttribute("value"), "x");
  $.Page_click({}, "#r2");
  assert.deepEqual([$id("r1").checked, $id("r2").checked], [false, true]);
  $.Page_click({}, "#l");
  assert.equal($.Page_is_checked({}, "#c"), true);
  $.Page_fill({}, "#s", "one");
  assert.equal($id("s").value, "one");
  for (const [target, text] of [["#s", "3"], ["#s", "9"], ["#c", "x"], ["form", "x"]]) assert.throws(() => $.Page_fill({}, target, text), code);
  assert.deepEqual(seen, ["t:input", "t:change", "r2:click", "r2:input", "r2:change", "l:click", "c:click", "c:input", "c:change", "s:input", "s:change"]);
  $id("s").value = "nothing";
  assert.equal($id("s").value, "");
});

test("a prevented click leaves the box alone", () => {
  open('<input id="c" type="checkbox">');
  document.getElementById("c").addEventListener("click", (e) => e.preventDefault());
  $.Page_click({}, "#c");
  assert.equal($.Page_is_checked({}, "#c"), false);
});

// Takes over the 10,000 server-rendered rows and counts what changed.
export default async function () {
  const app = document.getElementById("app"), seen = [], errors = [];
  const rows = [...app.querySelectorAll("tr")];
  console.error = (...a) => errors.push(a.join(" "));
  const watch = new MutationObserver((l) => seen.push(...l));
  watch.observe(app, { subtree: true, childList: true, characterData: true, attributes: true });
  await import("./app.js");
  seen.push(...watch.takeRecords());
  const same = rows.every((r, i) => r === app.querySelectorAll("tbody")[0].children[i]);
  const cell = rows[5000].lastChild;
  cell.click();
  const after = watch.takeRecords();
  return ["rows " + rows.length, "mutations " + seen.length, "same " + same, "errors " + errors.length, "click " + after.length + " " + cell.textContent];
}

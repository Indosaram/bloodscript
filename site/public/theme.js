// Runs before the first paint. The page follows the system until the button says otherwise,
// and follows it again when the button brings back what the system has.
(() => {
  const KEY = "bloodscript-theme", root = document.documentElement, system = matchMedia("(prefers-color-scheme: dark)");
  // A browser that blocks storage throws; the button then holds for this page only.
  const stored = (work) => { try { return work(localStorage); } catch { return null; } };
  let chosen = stored((s) => s.getItem(KEY));
  const button = () => document.getElementById("theme");
  const show = () => {
    const theme = chosen ?? (system.matches ? "dark" : "light");
    root.dataset.theme = theme;
    button()?.setAttribute("aria-pressed", theme === "dark");
    for (const meta of document.querySelectorAll('meta[name="theme-color"]')) meta.content = theme === "dark" ? "#0d0d0c" : "#e8eae7";
    dispatchEvent(new Event("theme"));
  };
  show();
  system.addEventListener("change", show);
  addEventListener("storage", (e) => { if (e.key === KEY) { chosen = e.newValue; show(); } });
  document.addEventListener("DOMContentLoaded", () => {
    show();
    button().addEventListener("click", () => {
      const next = root.dataset.theme === "dark" ? "light" : "dark";
      chosen = next === (system.matches ? "dark" : "light") ? null : next;
      stored((s) => (chosen ? s.setItem(KEY, chosen) : s.removeItem(KEY)));
      show();
    });
  });
})();

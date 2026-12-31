// Thin browser history wrapper (std/web Dom.navigate triggers a full page load).
let popCb = null;
let installed = false;

export function push_url(url) {
  if (typeof window !== "undefined" && window.history?.pushState) {
    if (window.location.pathname + window.location.search !== url) {
      window.history.pushState(null, "", url);
    }
  }
}

export function replace_url(url) {
  if (typeof window !== "undefined" && window.history?.replaceState) {
    if (window.location.pathname + window.location.search !== url) {
      window.history.replaceState(null, "", url);
    }
  }
}

export function listen_popstate(cb) {
  popCb = cb;
  if (!installed && typeof window !== "undefined" && window.addEventListener) {
    installed = true;
    window.addEventListener("popstate", () => {
      if (popCb) popCb(window.location.pathname + window.location.search);
    });
  }
}

globalThis.ran = (globalThis.ran ?? 0) + 1;
globalThis.alert = () => { globalThis.ran = "attacked"; };

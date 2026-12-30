import { memo, useMemo, useState } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { make } from "./data.js";

const Row = memo(function Row({ item }) {
  const [count, setCount] = useState(item.count);
  return <tr><td>{item.id}</td><td>{item.label}</td><td className="count" onClick={() => flushSync(() => setCount((c) => c + 1))}>{count}</td></tr>;
});

function App() {
  const [items, setItems] = useState(() => make(10000));
  const [query, setQuery] = useState("");
  const shown = useMemo(() => (query === "" ? items : items.filter((i) => i.label.includes(query))), [items, query]);
  return <main>
    <button id="create" onClick={() => flushSync(() => setItems(make(10000)))}>create</button>
    <button id="clear" onClick={() => flushSync(() => setItems([]))}>clear</button>
    <button id="replace" onClick={() => flushSync(() => setItems((l) => l.map((i) => (i.id === 5000 ? { ...i, label: i.label + "!" } : i))))}>replace</button>
    <input id="filter" value={query} onChange={(e) => flushSync(() => setQuery(e.target.value))} />
    <p>{shown.length} rows</p>
    <table><tbody>{shown.map((i) => <Row key={i.id} item={i} />)}</tbody></table>
  </main>;
}
flushSync(() => createRoot(document.getElementById("app")).render(<App />));

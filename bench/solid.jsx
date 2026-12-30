import { createMemo, createSignal, For } from "solid-js";
import { render } from "solid-js/web";
import { make } from "./data.js";

function Row(props) {
  const [count, setCount] = createSignal(props.item.count);
  return <tr><td>{props.item.id}</td><td>{props.item.label}</td><td class="count" onClick={() => setCount((c) => c + 1)}>{count()}</td></tr>;
}

function App() {
  const [items, setItems] = createSignal(make(10000));
  const [query, setQuery] = createSignal("");
  const shown = createMemo(() => (query() === "" ? items() : items().filter((i) => i.label.includes(query()))));
  return <main>
    <button id="create" onClick={() => setItems(make(10000))}>create</button>
    <button id="clear" onClick={() => setItems([])}>clear</button>
    <button id="replace" onClick={() => setItems((l) => l.map((i) => (i.id === 5000 ? { ...i, label: i.label + "!" } : i)))}>replace</button>
    <input id="filter" value={query()} onInput={(e) => setQuery(e.target.value)} />
    <p>{shown().length} rows</p>
    <table><tbody><For each={shown()}>{(i) => <Row item={i} />}</For></tbody></table>
  </main>;
}
render(() => <App />, document.getElementById("app"));

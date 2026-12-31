exec 2>&1
# examples/site from nothing: checks, tests, builds, and is used in a browser. Then what a site may not contain.
cp -R "$root"/examples/site/* .
cat > lab.blsx <<'E'
import { Clock, Dom } from "std/web"
extern module "./tools.js" { async fn load(name: str) -> str
 fn ready() }
export enum Kind { Small, Big(i32) }
@wasm
fn twice(n: i32) -> i32 { n * 2 }
view Inner(text: str) { <u>{text}</u> }
export view Lab(name: str, kind: Kind, sizes: Map<str, i64>) needs { Clock } client needs { Clock } {
    signal n = 1
    resource r = load(name)
    let at = Clock.now_ms()
    signal live = false
    effect { live = Clock.now_ms() >= at
        ready() }
    <div>
        <button on:click={fn() { n = twice(n) }}>{n}</button>
        <button class="again" on:click={fn() { r.refetch() }}>again</button>
        <Suspense fallback={<i>wait</i>}><i>{r.get() ?? "none"}</i></Suspense>
        <span>{match kind { Small => "small", Big(x) => "big ${x}" }} {sizes.get("a") ?? 0i64}</span>
        <Island><Inner text="nested"/></Island>
    </div>
}
E
cat > tools.js <<'E'
export const load = async (name) => {
  if (globalThis.document) globalThis.loads = (globalThis.loads ?? 0) + 1;
  return name + " from the " + (globalThis.document ? "browser" : "build");
};
export const ready = () => { const d = document.documentElement.dataset; d.ready = Number(d.ready ?? 0) + 1; };
E
cat > pages/lab.blsx <<'E'
import { Fs } from "std/server"
import { Clock } from "std/shared"
import { Kind, Lab } from "../lab.blsx"
async fn read() -> str needs { Fs } fails str { try { await Fs.read_text("note.txt")? } catch { _ => { fail "no note" } } }
export view App() needs { Clock, Fs } client needs { Clock } {
    resource note = read()
    let sizes: Map<str, i64> = Map.new()
    sizes.set("a", 9007199254740993i64)
    <main>
        <div id="a"><Island><Lab name="first" kind={Kind.Big(3)} sizes={sizes}/></Island></div>
        <div id="b"><Suspense fallback={<p/>}><p>{note.get() ?? ""}</p><Island on="idle"><Lab name={note.get() ?? ""} kind={Kind.Small} sizes={sizes}/></Island></Suspense></div>
        <table><tbody><tr><td><Island on="visible"><Lab name="cell" kind={Kind.Small} sizes={sizes}/></Island></td></tr></tbody></table>
        <p id="plain">{note.get() ?? "none"}</p>
    </main>
}
E
printf 'a note <b>' > note.txt
"$bls" check
"$bls" test
"$bls" build
(cd out && find . -type f | sed -E 's/-[a-z0-9]{8}[.]/-HASH./' | LC_ALL=C sort)
echo "build only: $(grep -rl 'readdir' out/site | wc -l | tr -d ' ')"
node "$root/fixtures/cli/site.mjs" 2>&1

echo "== a page that is gone"
rm pages/lab.blsx content/flatbread.json; echo mine > out/site/mine.txt
"$bls" build
(cd out/site && find . -type f -not -path './islands/*' | LC_ALL=C sort)

echo "== mistakes"
rm -r out
page() { cat > pages/bad.blsx; "$bls" build 2>&1 | grep -v '^ \{4,\}at ' ; }
page <<'E'
view Button(on_press: Fn() -> ()) { <button on:click={on_press}>x</button> }
export view App() { <p><Button on_press={fn() { }}/></p> }
E
page <<'E'
import { Db } from "std/server"
view Save(done: Fn() -> ()) { <b/> }
view Row() needs { Db } { <b/> }
export view App() needs { Db } { <p><Island on="hover"><Save done={fn() { }}/></Island><Island><Row/></Island><Island><b/></Island></p> }
E
# Data can be sent; it stops being data when a field becomes a function.
page <<'E'
struct Data { more: List<Data>, n: i32 }
view Save(data: Data, children: ViewNode) { <b>{data.n}{children}</b> }
export view App() { <p><Island><Save data={Data { more: [], n: 1 }}>text</Save></Island></p> }
E
sed 's/n: i32/n: i32, f: Option<Fn() -> ()> = None/' pages/bad.blsx > x; page < x
page <<'E'
async fn load() -> str fails str { fail "no data" }
export view App() { resource r = load()
 <p>{r.get() ?? ""}</p> }
E
page <<'E'
export view App(name: str) { <p>{name}</p> }
E
rm pages/bad.blsx
printf 'export view App() { <p/> }' > 'pages/[x].blsx'; "$bls" check
printf 'export fn paths() -> List<str> { ["../up"] }\nexport view App(x: str) { <p>{x}</p> }' > 'pages/[x].blsx'; "$bls" build 2>&1 | head -2
printf 'export fn paths() -> List<str> { ["recipes/focaccia"] }\nexport view App(x: str) { <p>{x}</p> }' > 'pages/[x].blsx'; "$bls" build 2>&1 | head -2
rm 'pages/[x].blsx'; echo x > public/index.html; "$bls" build
"$bls" build pages/index.blsx
[ -e out ] || echo "nothing was written"

# examples/web-app in Chromium and WebKit, served by Node and Bun. What each prints is what the first does.
cp "$root"/examples/web-app/* . 2>/dev/null
"$bs" build | grep -c wrote
use() { node "$root/fixtures/cli/web_app.mjs" "$1" 2>&1; }
BS_BROWSER=chromium use node | tee first
for browser in chromium webkit; do
  for server in node bun; do
    echo "== $browser, $server"; BS_BROWSER=$browser use $server | diff first - && echo same
    echo "== $browser, $server, no objects in WebAssembly"; BS_NO_GC=1 BS_BROWSER=$browser use $server | diff first -
  done
done
echo "== a service that nobody allowed"
cat > app.bsx <<'E'
import { Dom } from "std/web"
fn go() { Dom.focus("a") }
export view App() { <button on:click={fn() { go() }}>a</button> }
E
"$bs" build 2>&1; echo $?

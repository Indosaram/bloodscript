# examples/web-app from nothing: checks, tests, builds, runs on Node and Bun, and does not build when the page reaches the database.
cp "$root"/examples/web-app/* . 2>/dev/null
"$bs" check
"$bs" test | grep -v "ExperimentalWarning\|--trace-warnings"
"$bs" build | grep -c wrote
for tool in node bun; do echo "== $tool"; node "$root/fixtures/cli/web_app.mjs" $tool 2>&1; done
rm -r out
cat > leak.bsx <<'E'
import { answer } from "./main.bs"
export view App() { <p/> }
E
sed -i.x 's/^async fn answer/export async fn answer/' main.bs
"$bs" build leak.bsx --out leak 2>&1 | grep -v '^wrote'; [ -e leak ] || echo "nothing was written"

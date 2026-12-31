# examples/web-app from nothing: checks, tests, builds, runs on Node and Bun, and does not build when the page reaches the database.
cp "$root"/examples/web-app/* . 2>/dev/null
"$bls" check
"$bls" test | grep -v "ExperimentalWarning\|--trace-warnings"
"$bls" build | grep -c wrote
for tool in node bun; do echo "== $tool"; node "$root/fixtures/cli/web_app.mjs" $tool 2>&1; done
rm -r out
cat > leak.blsx <<'E'
import { answer } from "./main.bls"
export view App() { <p/> }
E
sed -i.x 's/^async fn answer/export async fn answer/' main.bls
"$bls" build leak.blsx --out leak 2>&1 | grep -v '^wrote'; [ -e leak ] || echo "nothing was written"

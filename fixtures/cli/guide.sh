$bls guide > guide.md
node -e '
const { mkdirSync, readFileSync, writeFileSync } = require("fs");
const blocks = [...readFileSync("guide.md", "utf8").matchAll(/```(blsx?)\n([^]*?)```/g)];
blocks.forEach(([, kind, code], i) => { mkdirSync("example" + i); writeFileSync("example" + i + (kind === "bls" ? "/main.bls" : "/app.blsx"), code); });
console.log(blocks.length + " examples");
'
for d in example*; do (cd $d && $bls check && $bls build >/dev/null && echo "$d builds"); done
node example0/out/main.js
(cd example2 && node out/main.js && $bls test)
(cd example3 && $bls test)
(cd example4 && $bls test)
(cd example5 && $bls test)
$bls guide std > std.txt
grep -c 'fn sort_by<' std.txt
$bls new made >/dev/null && grep -c 'bls guide' made/AGENTS.md
$bls guide nothing; echo $?

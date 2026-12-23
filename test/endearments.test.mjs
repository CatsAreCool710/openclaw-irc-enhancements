import { makeEndearments } from "../lib/endearments.js";
let bad = 0; const ok = (c, w) => { if (!c) bad++; console.log(c ? "ok  " : "BAD ", w); };
const E = makeEndearments({ only: ["Robin", "Rob"] });
ok(E.note(["robin"]) === "" && E.note([]) === "", "nothing extra for the people who may get a pet name");
ok(/answering sam\./.test(E.note(["sam"])) && /No pet names/.test(E.note(["sam"])), "everyone else gets snark and no pet names");
ok(/answering sam\./.test(E.note(["sam", "Robin"])) && /Robin still gets the soft side/.test(E.note(["sam", "Robin"])), "a reply to both keeps them apart");
console.log(bad ? `${bad} FAILED` : "all passed"); process.exit(bad ? 1 : 0);

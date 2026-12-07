// Run with: node test/manifest.test.mjs
// OpenClaw refuses a plugin's tools when one isn't declared in openclaw.plugin.json's contracts.tools,
// which takes every tool of the plugin away from the bot, so check they match.
import fs from "node:fs";

let fails = 0;
const ok = (c, l) => { console.log(`  ${c ? "OK " : "BAD"} ${l}`); if (!c) fails++; };
const manifest = JSON.parse(fs.readFileSync(new URL("../openclaw.plugin.json", import.meta.url), "utf8"));
const src = fs.readFileSync(new URL("../index.js", import.meta.url), "utf8");
const registered = [...src.matchAll(/\bname: "([a-z_]+)", description:/g)].map((m) => m[1]);
const declared = manifest.contracts?.tools ?? [];
const listed = (/names: \[([^\]]+)\]/.exec(src)?.[1] ?? "").match(/[a-z_]+/g) ?? [];

console.log("tool contracts");
ok(registered.length >= 15, `found the registered tools (${registered.length})`);
for (const n of registered) ok(declared.includes(n), `${n} is declared in contracts.tools`);
for (const n of registered) ok(listed.includes(n), `${n} is in registerTool's names`);
ok(declared.every((n) => registered.includes(n)), "nothing declared that isn't registered");

console.log(fails ? `\n${fails} FAILED` : "\nall manifest tests passed");
process.exit(fails ? 1 : 0);

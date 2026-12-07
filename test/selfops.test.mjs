// The bot's own channel status from its own connection's lines.
import { SelfOps } from "../lib/selfops.js";

let fails = 0;
const ok = (c, l) => { console.log(`  ${c ? "OK " : "BAD"} ${l}`); if (!c) fails++; };
// the same parser shape OpenClaw's IRC client hands over
function parse(raw) {
  let cur = raw, prefix;
  if (cur.startsWith(":")) { const i = cur.indexOf(" "); prefix = cur.slice(1, i); cur = cur.slice(i + 1); }
  const sp = cur.indexOf(" ");
  const command = sp < 0 ? cur : cur.slice(0, sp);
  cur = sp < 0 ? "" : cur.slice(sp + 1);
  const params = []; let trailing;
  while (cur) { cur = cur.trimStart(); if (cur.startsWith(":")) { trailing = cur.slice(1); break; } const i = cur.indexOf(" "); if (i < 0) { params.push(cur); break; } params.push(cur.slice(0, i)); cur = cur.slice(i + 1); }
  return { prefix, command, params, trailing };
}
const changes = [];
const S = new SelfOps({ onChange: (c, op) => changes.push(`${c} ${op}`) });
const feed = (raw, me = "Delaney") => S.line(parse(raw), me);

feed(":irc.example 005 Delaney PREFIX=(qaohv)~&@%+ CHANMODES=beI,k,l,imnpst :are supported");
feed(":Delaney!d@h JOIN #a11y-offtopic");
ok(S.known("#a11y-offtopic") && !S.isOp("#a11y-offtopic"), "joined, not an op yet");
feed(":irc.example 353 Delaney = #a11y-offtopic :@Jeremiah +Caitybug Delaney danestange");
ok(!S.isOp("#a11y-offtopic"), "the names list: no prefix on me");
feed(":ChanServ!s@services MODE #a11y-offtopic +o Delaney");
ok(S.isOp("#A11Y-offtopic"), "opped (and channel names aren't case sensitive)");
feed(":Jeremiah!j@h MODE #a11y-offtopic +b-o *!*@spam Delaney");
ok(!S.isOp("#a11y-offtopic"), "a ban with an argument before it, then deopped");
feed(":Jeremiah!j@h MODE #a11y-offtopic +lo 20 :Delaney");
ok(S.isOp("#a11y-offtopic"), "+l takes an argument when set; the nick as a trailing part");
feed(":Jeremiah!j@h MODE #a11y-offtopic -lv Delaney");
ok(S.isOp("#a11y-offtopic"), "-l takes no argument; -v leaves op alone");
feed(":Jeremiah!j@h MODE #a11y-offtopic -o Caitybug");
ok(S.isOp("#a11y-offtopic"), "someone else's mode");
feed(":irc.example 482 Delaney #a11y-offtopic :You're not a channel operator");
ok(!S.isOp("#a11y-offtopic"), "the server says no: believe it");
feed(":irc.example 353 Delaney = #a11y-offtopic :~@Delaney!d@h Jeremiah");
ok(S.isOp("#a11y-offtopic"), "multi-prefix and userhost-in-names");
feed(":Jeremiah!j@h KICK #a11y-offtopic Delaney :out");
ok(!S.known("#a11y-offtopic") && !S.isOp("#a11y-offtopic"), "kicked: unknown again");
feed(":Delaney!d@h JOIN :#other");
feed(":irc.example 353 Delaney @ #other :%Delaney");
ok(S.isOp("#other"), "half-op counts");
feed(":Delaney!d@h PART #other");
ok(!S.known("#other"), "parted");
feed(":X!x@h MODE #never +o Delaney");
ok(!S.known("#never"), "a channel I'm not in stays unknown");
feed(":irc.example 005 Delaney PREFIX=(ov)@+ :are supported");
feed(":Delaney!d@h JOIN #p");
feed(":irc.example 353 Delaney = #p :~Delaney");
ok(!S.isOp("#p"), "a server without ~ doesn't make ~ an op prefix");
ok(changes.includes("#a11y-offtopic true") && changes.includes("#a11y-offtopic false"), changes.join(", "));
// everyone's rank, for kicks the server would refuse
const R = new SelfOps();
const rf = (raw) => R.line(parse(raw), "Delaney");
rf(":irc.example 005 Delaney PREFIX=(qaohv)~&@%+ CHANMODES=beI,k,l,imnpst :are supported");
rf(":Delaney!d@h JOIN #k");
rf(":irc.example 353 Delaney = #k :@Delaney ~Owner &Admin @Op %Half +Voice plain");
ok(R.canKick("#k", "plain").ok && R.canKick("#k", "Voice").ok && R.canKick("#k", "Half").ok && R.canKick("#k", "Op").ok, "an op can kick plain members, voiced, half-ops and other ops");
ok(R.canKick("#k", "Owner").outranked && !R.canKick("#k", "Admin").ok, "but not admins or owners");
const H = new SelfOps(); const hf = (raw) => H.line(parse(raw), "Delaney");
hf(":Delaney!d@h JOIN #h"); hf(":irc.example 353 Delaney = #h :%Delaney @Op %Half plain");
ok(!H.canKick("#h", "Op").ok && H.canKick("#h", "Half").ok && H.canKick("#h", "plain").ok, "a half-op can't kick ops, but can kick half-ops and plain members");
ok(!R.canKick("#k", "nobody").ok, "nor someone who isn't there");
rf(":Owner!o@h MODE #k -q Owner");
ok(R.canKick("#k", "Owner").ok, "an owner who drops their rank can be kicked");
rf(":plain!p@h NICK :renamed");
ok(R.canKick("#k", "renamed").ok && !R.canKick("#k", "plain").ok, "nick changes are followed");
rf(":renamed!p@h QUIT :bye"); rf(":Voice!v@h PART #k"); rf(":Joiner!j@h JOIN #k");
ok(!R.canKick("#k", "renamed").ok && !R.canKick("#k", "Voice").ok && R.canKick("#k", "Joiner").ok, "quits, parts and joins are followed");
rf(":Owner!o@h MODE #k -o Delaney");
ok(R.canKick("#k", "Joiner").why === "I'm not an operator there", "deopped: no kicks");
ok(R.canKick("#elsewhere", "x") === null, "a channel it doesn't follow: no answer");
S.line(null); S.line({}); S.line({ command: "MODE", params: [] });
ok(true, "junk is ignored");

console.log(fails ? `${fails} FAILED` : "all selfops tests passed");
process.exit(fails ? 1 : 0);

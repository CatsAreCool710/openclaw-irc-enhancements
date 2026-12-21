// Presence from the bot's own live connection (scripts/irc-line-hook.mjs hands over every line it
// receives): joins, parts, quits, kicks, nick changes, member lists and the topic go into the same
// Presence the helper connection used to fill, so it works without a second nick in the channel.
// Lines come as OpenClaw parses them: { prefix, command, params, trailing }, the trailing part apart.
// Returns what happened ({ kind, chan, nick, ... }) for the caller (the greeter), or null.
const low = (s) => String(s ?? "").toLowerCase();
const DEFAULT_PREFIXES = { "~": "q", "&": "a", "@": "o", "%": "h", "+": "v" };

// "irc.example.net other.example.net": the reason a netsplit gives every quit
export const isSplitQuit = (reason) => /^[\w-]+(?:\.[\w-]+)+ [\w-]+(?:\.[\w-]+)+$/.test(String(reason ?? "").trim());

export function feedPresence(presence, l, me, { prefixes = DEFAULT_PREFIXES, modesOf } = {}) {
  if (!presence || !l?.command) return null;
  const cmd = String(l.command).toUpperCase();
  const p = l.params ?? [];
  const tr = l.trailing ?? undefined;
  const [from = "", uh = ""] = String(l.prefix ?? "").split("!");
  const [user = "", host = ""] = uh.split("@");
  const isMe = (n) => Boolean(me) && low(n) === low(me);
  switch (cmd) {
    case "001": presence.reset(); return null;
    case "JOIN": {
      const chan = p[0] ?? tr;
      if (!chan || !from) return null;
      presence.join({ chan, nick: from, user, host, self: isMe(from) });
      return { kind: "join", chan, nick: from, self: isMe(from), userhost: user && host ? `${user}@${host}` : "" };
    }
    case "PART": {
      const chan = p[0] ?? tr;
      if (!chan || !from) return null;
      const reason = p[0] ? tr ?? "" : "";
      presence.part({ chan, nick: from, reason, self: isMe(from) });
      return { kind: "part", chan, nick: from, self: isMe(from), reason };
    }
    case "QUIT": {
      const reason = tr ?? p[0] ?? "";
      presence.quit({ nick: from, reason });
      return { kind: "quit", nick: from, reason, split: isSplitQuit(reason) };
    }
    case "KICK": {
      const [chan, who] = p;
      if (!chan || !who) return null;
      presence.kick({ chan, nick: who, by: from, reason: tr ?? p[2] ?? "", self: isMe(who) });
      return { kind: "kick", chan, nick: who, by: from };
    }
    case "NICK": {
      const to = p[0] ?? tr;
      if (!to || !from) return null;
      presence.nick({ old: from, new: to, user, host });
      return { kind: "nick", old: from, nick: to };
    }
    case "TOPIC": presence.topic({ chan: p[0], topic: tr ?? p[1] ?? "", by: from }); return null;
    case "332": presence.topic({ chan: p[1], topic: tr ?? p[2] ?? "", by: "" }); return null;
    case "353": { // RPL_NAMREPLY: me, symbol, #chan :names
      const chan = p[2];
      if (!chan) return null;
      const list = String(tr ?? p[3] ?? "").split(/\s+/).filter(Boolean).map((entry) => {
        let i = 0;
        while (i < entry.length && prefixes[entry[i]]) i++;
        return { nick: entry.slice(i).split("!")[0], modes: [...entry.slice(0, i)].map((ch) => prefixes[ch]) };
      }).filter((m) => m.nick);
      presence.names(chan, list);
      return null;
    }
    case "MODE": {
      // ranks are worked out by SelfOps (it knows which modes take an argument): copy them over
      const chan = p[0];
      if (!/^[#&!+]/.test(String(chan ?? "")) || typeof modesOf !== "function") return null;
      const words = [...p.slice(1), ...(tr != null ? String(tr).split(" ").filter(Boolean) : [])].slice(1);
      for (const n of words) { const m = modesOf(chan, n); if (m) presence.setModes(chan, n, m); }
      return null;
    }
    default: return null;
  }
}

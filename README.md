# openclaw-irc-enhancements

An [OpenClaw](https://openclaw.ai) plugin that makes an IRC bot good company in a channel instead of a command line. Built first for channels where many people use screen readers.

Out of the box, OpenClaw's IRC channel either answers only when the bot is mentioned, or answers every line, and plugins can't see who joins, leaves or changes nick. This plugin fills those gaps. Every part can be switched off.

**Talking like a person**
- The bot answers when its nick **starts or ends** a line (`Echo: hi`, `thanks echo!`), not when it's mentioned mid-sentence.
- After someone talks to it, their next few lines reach it **without the nick** (follow-ups). Lines aimed at someone else (`carol: lol`, `thanks dave`) are left alone.
- It sees the **channel lines it missed**, as background, when it's named.
- **Ignore list** with wildcards (`relay*`) and regular expressions. The bot's own fallback nicks (`Echo_`, `Echo_3`) are always ignored.
- **Long answers in parts**: the first part goes out, and anyone can say `more` for the next, in the channel. Easier on screen readers than a wall of lines.
- Replies **cleaned up for IRC and screen readers**; **no duplicate replies**; tool-using answers **aren't replaced** by OpenClaw's "continue unfinished work" check.
- **Chatty replies in short lines**: a reply of a few sentences goes out as two or three lines with typing pauses, like a person (`splitReplies`; never `more` answers). A game result is never split into chatty lines, but one too long for a single IRC line goes out as two, broken at a sentence end (`splitReplies.gameLineChars`, default 350). A story game's reply (a plugin marks it with `{ text, lines: true }`) goes out as several lines of about 200 characters with typing pauses, instead of `more`.
- **Real `/me` actions** and `` `slap nick ``: the bot picks what to slap them with, and slapping the bot gets the asker slapped back. Both need the [actions patch](#optional-patches-for-openclaws-irc-plugin).

**Channel memory** (channel log)
- A nick-aware log kept for 30 days: **seen**, **search** ("what did dave say about X"), **"what did I miss"**, **tell** (deliver a message when someone next speaks), a **quote book** of real lines, **karma** (`nick++`), **channel stats**, and **link history** ("what was that link dave posted", with titles when [chat-links](https://github.com/CatsAreCool710/openclaw-chat-plugins/tree/main/packages/chat-links) looked them up).

**Time zones**
- People tell the bot where they are once; it can say what time it is for anyone, knows each speaker's local time, and sets their reminders and birthdays in their own time. A reminder asked for in a private message comes privately, and a list of reminders in a channel never reads a private one's text out (it says to ask in private).

**A helper nick** (its own IRC connection)
- **Private messages:** anyone who's in one of the bot's channels can message it privately, with no pairing code or sign-up; people outside the channels can't. They get the same tools as in the channel. `dmGuests: false` turns it off.
- **Reminders** in plain language, in any time zone, in the channel or by private message or notice, one-off or repeating. The bot can write them in its own voice.
- **Birthday greetings**, and **owner reports**: IRC disconnects, kicks, and a daily OpenRouter spending summary.
- **Presence and greetings** from the bot's own connection (needs `scripts/irc-line-hook.mjs`): who's here, joins, parts, quits (with their messages), kicks and nick changes (`irc_joins`, `irc_who`, `irc_seen`), and a hello in the bot's own voice when someone who asked for it (`irc_greet` on) comes back after a few hours. Nobody is greeted until they ask; owners and ops can switch a channel off. It stays quiet for quick reconnects, netsplits, bursts of joins and anyone greeted in the last 12 hours, and people can say how they like to be greeted. Config `greet` (minAwayHours, perPersonHours, delaySeconds) and a channel's `greet: false`.
- When it stays connected, **presence**: who's here and who's an op, the topic, joins, parts, quits, nick changes (a person keeps their follow-up window and is recognized across nicks), kicks, an alert or reconnect when the bot is missing, and optional welcomes.

**Keeping things sane**
- **Flood and loop protection**: per-person and per-channel limits, and bot-to-bot loops are spotted and the other bot is ignored for a while.
- **Quiet modes**: owners or channel operators can hush the bot for a while, or make it owners-only; scheduled quiet hours per channel.
- **Privacy**: anyone can ask what's kept, opt out of being logged and remembered, or say "forget me" (in the channel, or privately to the helper), and other plugins are asked to forget them too.
- **Per-channel instructions**: a note the bot sees only in one channel, so each channel can have its own purpose.

It only acts on IRC; Telegram, Matrix, Discord and other OpenClaw channels keep their normal behaviour. Companion plugins for games, utilities, links and memory are listed under [Works with](#works-with), and the [persona guide](docs/persona.md) has tested `SOUL.md` wording.

## Requirements

- OpenClaw 2026.11 or newer, with the official IRC plugin (`openclaw plugins install @openclaw/irc`) set up and connected.
- Node 24 or newer (the one that runs OpenClaw).

## Install

1. As the user that runs the gateway:

   ```sh
   git clone https://github.com/CatsAreCool710/openclaw-irc-enhancements.git ~/plugins/openclaw-irc-enhancements
   openclaw plugins install --link ~/plugins/openclaw-irc-enhancements --force --accept-capabilities
   openclaw plugins enable irc-enhancements
   openclaw config set plugins.entries.irc-enhancements.hooks.allowConversationAccess true --strict-json
   ```

   `--force` is because it comes from a local folder rather than ClawHub; `--accept-capabilities` approves its hooks and tools; conversation access lets it add notes to the prompt and judge replies. OpenClaw refuses plugins in world-writable folders; a normal `git clone` is fine.

2. Check it loaded: `openclaw plugins inspect irc-enhancements --runtime --json` should show `"status": "loaded"` and hooks including `before_dispatch` and `before_prompt_build`.

3. **Hand the gate over.** OpenClaw drops unmentioned lines before plugins see them, so turn its mention requirement off in each channel the plugin should manage, last:

   ```sh
   openclaw config set 'channels.irc.groups["#yourchannel"].requireMention' false --strict-json
   ```

4. Allow the plugin's tools in that channel (`channels.irc.groups["#yourchannel"].tools.allow`), for example `irc_seen`, `irc_search`, `irc_about`, `irc_catchup`, `irc_tell`, `irc_quote_add`, `irc_quote`, `irc_karma`, `channel_stats`, `remind`, `reminders`, `long_replies`, `birthday_set`, `birthdays`, `irc_who`, `irc_quiet`, `irc_privacy`, `irc_links`, `person_time`.

5. Add the wording you want from the [persona guide](docs/persona.md) to your agent's `SOUL.md` and `AGENTS.md`, then start a fresh session (`/new`).

## Configure

Settings live under `plugins.entries.irc-enhancements.config`. A full example is in [`examples/config.json5`](examples/config.json5). Changes apply without restarting the gateway.

### Gate

- `nick`: the bot's nick (defaults to `channels.irc.nick`). Matching is exact.
- `ignoredNicks`: dropped entirely, even if they name the bot. Plain nicks, wildcards (`*` any run, `?` one character), or `/regex/`; case-insensitive.
- `ownerMasks`: full `nick!user@host` masks of the owners: they can run bare `/commands`, are never rate-limited or quieted, and can use owner-only tools. Owners also need OpenClaw's own command permission (`commands.ownerAllowFrom`).
- `followupSeconds` (120, `0` = off) and `followupMax` (4): how long and how many un-named lines in a row reach the bot after someone talks to it.
- `aliases`: other names people go by, `{ "nick": ["alias"] }`.
- `bufferLines` (15): missed lines shown as background. `interruptSeconds` (0 = off).
- `sanitize` (true), `garbledReply`, `finalizeReplies` (true), `dropDuplicates` (true): see [How it decides](#how-it-decides).

### Channel log

- `log.enabled` (true), `log.days` (30), `timeZone` (UTC, for times in results and anyone without a saved time zone), `dataDir` (default `~/.openclaw/plugin-data/irc-enhancements`).

### Time zones and long answers

- `timeZones` (true): the `person_time` tool and its per-person zones.
- `longReplies.enabled` (true), `longReplies.maxChars` (650: with the hint, two IRC lines), `longReplies.keepMinutes` (15: how long the rest waits). A reply only a little over the limit is sent whole. `more`, `more please`, `go on`, `continue` or `keep going` (alone, or with the bot's nick) gets the next part without asking the model. By default, though, long answers go out as several short lines, like a story reply, with no "say more": `longReplies.style` "more" makes parts the default, `longReplies.linesFor` (nicks) keeps lines for some people anyway, and each person can choose for themselves (the `long_replies` tool: "send me long answers in parts" or "as lines").

### Helper nick

- `helper.nick`: the helper's nick (add nothing else: it's ignored by the gate automatically).
- `helper.mode`:
  - `off`: no helper (no reminders, birthdays, reports or presence).
  - `visit` (default once a nick is set): connects only to say something, then quits.
  - `linger`: stays connected while busy, leaves after `helper.lingerMinutes` (10) of quiet.
  - `always`: stays connected and in the channels, which presence needs (who's here, ops, topic, nick changes, kicks, welcomes). It's a visible second nick.
- `helper.channels` (default `channels.irc.channels`), `helper.defaultChannel`, `helper.nickservPasswordFile` (a file with the helper's NickServ password, so nobody can take its nick), `helper.host`/`port`/`tls` (default: OpenClaw's IRC server).
- `helper.maxRemindersPerPerson` (3), `helper.maxReminderDays` (7), `helper.birthdayHour` (9).
- `reportTo`: nicks to send owner reports to by private message. Use registered, protected nicks: reports go to whoever holds the nick. `reports.disconnects` (true), `reports.disconnectAlertMinutes` (5), `reports.spend` (true; needs `OPENROUTER_API_KEY` in the gateway's environment), `reports.hour` (9).
- `kickRecovery.absentMinutes` (3): with `helper.mode: always`, report when the bot has been missing from a channel this long. `kickRecovery.rejoin` (false): also make OpenClaw reconnect it (OpenClaw has no rejoin, so this touches `channels.irc.name`, which restarts its IRC connection).

### Guard, quiet, privacy, Honcho

- `guard.enabled` (true), `guard.perPersonPerMinute` (6), `guard.perChannelPerMinute` (15), `guard.loopTurns` (4) and `guard.loopFastSeconds` (5): another nick answering the bot within 5 seconds, 4 times running, is treated as a bot loop and ignored for `guard.loopBlockMinutes` (30). Owners are never limited.
- `privacy.enabled` (true).
- `honcho.enabled` (false), `honcho.peersFile`: for the [Honcho memory plugin](https://github.com/plastic-labs/openclaw-honcho), keep its sender map pointing every hostmask at one profile per nick (owners only from their own masks), and on "forget me" delete what Honcho learned about the person.
- `honcho.forgetFacts` (true), `honcho.url`, `honcho.workspace`, `honcho.apiKeyFile`: the address, workspace and key default to the openclaw-honcho plugin's own `baseUrl`, `workspaceId` and `apiKey`.
- `honcho.channelLines` (true), `honcho.agentPeer` ("agent-main"): openclaw-honcho only sees the lines that reach the bot, so Honcho would learn about people only from what they say to it. With this on, the other channel lines go to Honcho too, in one session per channel (`irc-channel-<name>`), a minute or 50 lines at a time, with the bot's peer observing. Chatter with nothing to learn from ("lol", single letters, "wyw wyw wyw") is left out; the same patterns, exported as `NOISE_PATTERNS` from `lib/honchofeed.js`, work well in openclaw-honcho's own `noisePatterns`. Opted-out people are never sent, and their waiting lines are dropped when they're forgotten.

### Per channel

`channels["#name"]`:

- `instructions`: shown to the model only in that channel, e.g. `"This is a support channel for MyApp: be patient, link the docs, ask for the version."`
- `welcome`: `true` or a message with `{nick}`, sent by the helper when someone joins (once a day per person; needs `helper.mode: always`).
- `quietHours`: `{ "start": "23:00", "end": "07:00", "timeZone": "Europe/London", "mode": "silent" }`.
- `log`, `karma`, `tells`, `birthdays`, `longReplies`: `false` to switch that off in this channel.

## How it decides

For every line in a managed channel:

1. Lines from ignored nicks (and the bot's own fallback nicks) are dropped.
2. Everyone else's line is logged (unless they opted out), karma is counted, and waiting messages are picked up.
3. A `/command` passes only if it's bare and from an owner mask, and it closes that person's follow-up window.
4. If the bot's nick starts or ends the line, it passes and opens the person's follow-up window.
5. Otherwise it passes as a follow-up only while the window is open, under the cap, and not aimed at someone else: opening with another nick (`dave: ...`; with a colon any word counts except openers like `Note:`, with a comma only nicks seen in the channel, so `Wow, not bad` still reaches the bot), or naming someone after a greeting or thanks.
6. Other plugins may let a line through (game answers, poll votes), and lines from someone with waiting messages always get through.
7. Then quiet modes and the guard: a quieted channel only lets owners (and in `silent` mode, ops) through; rate limits and bot loops hold lines back.

Follow-up lines reach the model with a `[follow-up]` note asking it to answer `NO_REPLY` if the line isn't for it; OpenClaw suppresses that and the slot is given back. Replies are cleaned for IRC and screen readers, an identical reply to the same place within 30 seconds is dropped (OpenClaw can deliver a reply queued mid-turn twice), and `finalizeReplies` answers OpenClaw's `before_agent_finalize` hook so a chat answer that used a tool isn't replaced by its reply to a hidden "continue unfinished work" prompt.

## Privacy

People can ask the bot (`irc_privacy`), or message the helper privately:

- `privacy`: what's kept and for how long.
- `don't log me`: stop logging and remembering them, and clear what's kept.
- `log me again`: opt back in.
- `forget me`: clear what's kept (log lines and links, karma, quotes, waiting messages, reminders, birthday, time zone, and with Honcho every fact it learned about them and its identity mapping), and ask other plugins to forget them too.

An owner's nick can only be forgotten by that owner, from their own mask, so someone borrowing the nick can't wipe it.

Honcho keeps the raw conversation in one session per channel and can only delete a whole session, so a forgotten person's old lines stay there, but nothing more is learned from them once they've opted out and the facts drawn from them are gone. If Honcho can't be reached, owners get a report.

### honcho-forget

To look at or remove Honcho facts by hand (a wrong fact, or someone who asked an owner), run as the gateway's user:

```sh
node scripts/honcho-forget.mjs --peers                  # everyone, with fact counts
node scripts/honcho-forget.mjs dave                     # dave's facts; nothing is deleted
node scripts/honcho-forget.mjs dave --match "moving"    # only facts containing "moving"
node scripts/honcho-forget.mjs dave --match "moving" --yes   # delete those
```

It reads Honcho's address from the openclaw-honcho settings; `--url`, `--workspace` and `HONCHO_API_KEY` override them.

## Logs

The gateway log has every decision with the prefix `irc-enhancements:`: `dispatch`, `skip` (with the reason), `hold` (quiet or guard), `let through by`, `dropped duplicate send`, and the helper's activity. `journalctl --user -u openclaw-gateway -f | grep irc-enhancements`

## For plugin authors

Four shared hooks, no imports needed:

```js
// Let specific lines through the gate (return false, true, or a note for the model):
(globalThis[Symbol.for("openclaw.irc-enhancements.passThrough")] ??= new Map())
  .set("my-plugin", ({ chan, nick, senderId, text }) => myGameIsOpen(chan) && /^[a-d]$/i.test(text) && "[my game] Check the answer.");

// Speak through the helper nick (rejects if the helper is off):
await globalThis[Symbol.for("openclaw.irc-enhancements.send")]?.([{ to: "#chan", text: "Poll closed: pizza wins." }]);

// Forget a person when they ask ("forget me"); return a short description of what was removed:
(globalThis[Symbol.for("openclaw.irc-enhancements.forget")] ??= new Map()).set("my-plugin", (nick) => removeEverythingAbout(nick));

// Tell link history what a shared link is:
globalThis[Symbol.for("openclaw.irc-enhancements.linkTitle")]?.("https://example.org/", "Example Domain");
```

To see every line yourself, register `before_dispatch` with a `priority` above 0 and don't return `handled`.

## Testing

`sh scripts/test-all.sh` runs the tests with plain Node (no OpenClaw needed), including a fake IRC server for the helper connection.

## Limits

- One bot nick and one set of rules per gateway; channels with the same name on two networks share state.
- Follow-up windows live in memory: they survive a plugin reload (a config change or an update) but not a gateway restart.
- Presence needs `helper.mode: always` (a second nick in the channel); without it, "seen" only knows what people said.
- OpenClaw has no rejoin after a kick; `kickRecovery.rejoin` works around that by restarting its IRC connection.

## Optional patches for OpenClaw's IRC plugin

Two small scripts patch the installed IRC plugin. Each is safe to run repeatedly and changes nothing if OpenClaw's code has moved on (it logs why to `~/.openclaw/local-patches/apply.log`). OpenClaw updates overwrite them, so run them before every gateway start, for example with a systemd drop-in:

```ini
# ~/.config/systemd/user/openclaw-gateway.service.d/local-patches.conf
[Service]
ExecStartPre=-/usr/bin/node /path/to/openclaw-irc-enhancements/scripts/irc-live-send.mjs
ExecStartPre=-/usr/bin/node /path/to/openclaw-irc-enhancements/scripts/irc-actions.mjs
ExecStartPre=-/usr/bin/node /path/to/openclaw-irc-enhancements/scripts/irc-line-hook.mjs
```

### Real /me actions

OpenClaw strips IRC control characters from everything it sends, so a reply written as `/me waves` reaches the channel as literal text. [`scripts/irc-actions.mjs`](scripts/irc-actions.mjs) makes a reply that starts with `/me ` (or `ACTION `) go out as a real action (`* Bot waves`), split like normal lines when it's long. `` `slap `` turns itself on only when this patch is in; `slap.enabled` overrides that. Tell the bot it can do actions in its persona (see the [persona guide](docs/persona.md)).

### The bot's own channel status

[`scripts/irc-line-hook.mjs`](scripts/irc-line-hook.mjs) lets this plugin listen, read only, to the lines the bot's own connection receives. From them it follows the bot's own status in each of its channels (the member list on join, mode changes, kicks), so it knows whether the bot is an operator there, without the helper nick in the channel. It logs each change ("I'm an operator in #chan"). chat-games' hardcore bomb kicks need it: without it, or when the bot isn't an operator, nobody is kicked. The patch only adds code, with its own marker, so it never disturbs the other local patches on the same file; run it after them.

### Proactive messages on the bot's own connection

OpenClaw's IRC plugin sends anything that isn't a reply (scheduled checks, cron jobs, the message tool) over a fresh, one-off connection. While the bot is online that connection can't use its nick, so those messages arrive from `Bot_`. [`scripts/irc-live-send.mjs`](scripts/irc-live-send.mjs) patches the installed IRC plugin to use the bot's live connection instead, when it's up and the target is a DM or one of its channels. It also lets this plugin send reminders, game tiles and split replies as the bot itself.

Without the patch: chat-utils' `check_later` has the helper nick post a short line for the bot to answer, so replies still come from the bot's own nick; extra messages come from the helper nick; and replies aren't split into short lines.

Both the bot (with the patch) and the helper mark themselves as bots when they connect, with user mode `+B`, which UnrealIRCd, InspIRCd and others advertise as `BOT=B`: WHOIS then says it's a bot, and IRCv3 clients can tag its messages. Set `botMode` to other modes for your server, or to `""` to turn it off.

## Upgrading from irc-followup 1.x

The plugin id is now `irc-enhancements`. Install it as above, move your settings from `plugins.entries.irc-followup.config` to `plugins.entries.irc-enhancements.config` (every 1.x setting means the same thing), then `openclaw plugins disable irc-followup`. The old GitHub URL redirects here.

## Works with

Optional companions in [openclaw-chat-plugins](https://github.com/CatsAreCool710/openclaw-chat-plugins), each working on any OpenClaw channel:

- [chat-games](https://github.com/CatsAreCool710/openclaw-chat-plugins/tree/main/packages/chat-games): dice, magic 8-ball, trivia with lasting scores, hangman, wordle, unscramble, Mad Libs, polls, snowball fights, a duck hunt and fishing. On IRC, plain answers and votes reach the bot while a game is open.
- [chat-utils](https://github.com/CatsAreCool710/openclaw-chat-plugins/tree/main/packages/chat-utils): calculator, units, time zones, countdowns, moon phase, host status, offline docs through kiwix-serve, braille, Arch packages, project release news, Godville and "check back later".
- [chat-links](https://github.com/CatsAreCool710/openclaw-chat-plugins/tree/main/packages/chat-links): page and YouTube titles for shared links (also kept in link history), and YouTube transcripts.
- [chat-notes](https://github.com/CatsAreCool710/openclaw-chat-plugins/tree/main/packages/chat-notes): remember and forget facts about people; honours "forget me".
- [Skills](https://github.com/CatsAreCool710/openclaw-chat-plugins/tree/main/skills): weather, aurora and earthquakes, sun and tides, space, news, Wikipedia, dictionaries, wordplay, accessibility news, Android, Linux and tech lookups, music, TV and books, food, holidays, stocks, sports and more.

Also useful: OpenClaw's key-free [DuckDuckGo search plugin](https://www.npmjs.com/package/@openclaw/duckduckgo-plugin) (the skills and the persona's "catch the references" rule rely on web search) and the [Honcho memory plugin](https://github.com/plastic-labs/openclaw-honcho).

## License

MIT. See [LICENSE](LICENSE).

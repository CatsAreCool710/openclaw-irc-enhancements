# openclaw-irc-followup

An [OpenClaw](https://openclaw.ai) plugin that makes an IRC bot behave like a person in the channel instead of a command line.

Out of the box, OpenClaw's IRC channel either answers only when the bot is mentioned, or answers every line. This plugin sits in between:

- The bot answers when its nick **starts or ends** a line (`Echo: hi`, `hi Echo`, `thanks echo!`), not when it's mentioned in the middle of a sentence (`I like Echo's jokes`).
- After someone talks to the bot, their next few lines reach it **without the nick** (follow-up mode), so a conversation doesn't need the bot's name on every line.
- Lines aimed at someone else (`carol: lol`, `thanks dave`, `hey carol, want tea?`) are left alone, even inside a follow-up window.
- When the bot is named, it also sees the **channel lines it missed**, as background, so it knows what everyone was just talking about.
- Listed nicks (other bots, pests) are **ignored** completely.
- Replies are **cleaned up for IRC and screen readers**: no emoji, markdown, bullet lists, echoed timestamps or leaked tool-call text.

It only acts on IRC. Telegram, Matrix, Discord and other OpenClaw channels keep their normal behaviour.

## Requirements

- OpenClaw 2026.11 or newer, with the official IRC plugin (`openclaw plugins install @openclaw/irc`) set up and connected.
- Node 24 or newer (the same Node that runs OpenClaw).

## Install

1. Get the code onto the machine that runs your OpenClaw gateway, as the user that runs it:

   ```sh
   git clone https://github.com/CatsAreCool710/openclaw-irc-followup.git ~/plugins/openclaw-irc-followup
   ```

2. Install it as a linked local plugin and enable it. `--force` acknowledges that it comes from a local folder rather than ClawHub, and `--accept-capabilities` approves the hooks it registers:

   ```sh
   openclaw plugins install --link ~/plugins/openclaw-irc-followup --force --accept-capabilities
   openclaw plugins enable irc-followup
   ```

   OpenClaw refuses to load plugins from world-writable folders. A normal `git clone` is fine; if you copied the files from Windows or a shared drive, run `chmod -R go-w ~/plugins/openclaw-irc-followup`.

3. Let it see conversations. It needs this to add the follow-up note and missed lines to the prompt, and to notice when the bot chose not to reply:

   ```sh
   openclaw config set plugins.entries.irc-followup.hooks.allowConversationAccess true --strict-json
   ```

4. Check that it loaded. Look for `"status": "loaded"` and four typed hooks (`before_dispatch`, `before_prompt_build`, `llm_output`, `message_sending`). If only two show up and the diagnostics mention `allowConversationAccess`, step 3 didn't take:

   ```sh
   openclaw plugins inspect irc-followup --runtime --json
   ```

5. **Hand the gate over to the plugin.** OpenClaw drops unmentioned channel lines before plugins can see them, so turn its own mention requirement off for each channel the plugin should manage:

   ```sh
   openclaw config set 'channels.irc.groups["#yourchannel"].requireMention' false --strict-json
   ```

   Do this last. If the plugin isn't loaded when mention gating is off, the bot will answer every line.

6. Add the persona text from [Persona instructions](#persona-instructions) to your agent's `SOUL.md`, then start a fresh session (`/new`, or `openclaw sessions archive <key>`).

## Configure

Settings live under `plugins.entries.irc-followup.config` in `~/.openclaw/openclaw.json`. Changes apply without restarting the gateway (the plugin reloads, which also clears open follow-up windows).

A full example is in [`examples/config.json5`](examples/config.json5). Set everything at once with:

```sh
openclaw config set plugins.entries.irc-followup.config '{
  "nick": "Echo",
  "ignoredNicks": ["spambot"],
  "ownerMasks": ["alice!alice@example.org"],
  "followupSeconds": 120,
  "followupMax": 4,
  "aliases": { "alice": ["Ally"] }
}' --strict-json
```

Options:

- `nick` (string): the bot's IRC nick. Defaults to `channels.irc.nick`. Matching is exact, so a bot called `Echo` does not answer to `Echo2`.
- `ignoredNicks` (list): nicks whose lines are dropped entirely, even if they name the bot. Case-insensitive.
- `ownerMasks` (list): full `nick!user@host` masks allowed to run chat commands such as `/new` in the channel. Everyone else's `/commands` are dropped. Use masks rather than bare nicks, because anyone can take a nick. These people also need OpenClaw's own command permission (`commands.allowFrom` and `commands.ownerAllowFrom`).
- `followupSeconds` (number, default 120): how long after someone talks to the bot their un-named lines still reach it. `0` turns follow-up mode off.
- `followupMax` (number, default 4): how many un-named lines in a row before the person has to use the nick again. A follow-up the bot decides isn't for it (it replies `NO_REPLY`) doesn't count.
- `aliases` (object): other names people go by, as `{ "nick": ["alias", ...] }`. Used to tell when a line is aimed at someone else, and to restart someone's window when the bot mentions them by any name. Aliases shorter than 3 characters are ignored.
- `bufferLines` (number, default 15): how many missed channel lines to keep and show the bot as background. `0` turns this off.
- `interruptSeconds` (number, default 0 = off): if someone else said something the bot didn't see within this many seconds, hold the next follow-up back. Laughs and reactions don't count. Usually best left off: with missed-line context the bot can judge for itself.
- `sanitize` (boolean, default true): clean replies for IRC and screen readers.
- `garbledReply` (string): what to send instead when a reply is nothing but leaked tool-call markup.

## How it decides

For every line in a managed IRC channel:

1. Lines from ignored nicks are dropped.
2. A `/command` passes only if it's bare (`/new`, not `Echo: /new`) and comes from an owner mask. Commands aren't conversation, so they close that person's follow-up window rather than opening one.
3. If the bot's nick starts or ends the line, it passes, and that person's follow-up window opens with a count of 0.
4. Otherwise it passes as a follow-up only if the person's window is open, they're under the cap, and the line isn't aimed at someone else. "Aimed at someone else" means it opens with another nick (`dave: ...`), opens or ends with `, name`, or names someone right after a greeting or thanks (`thanks dave`, `hey carol`). A plain mention (`you seem to love carol`) still reaches the bot.
5. Anything else is held back and kept in the missed-lines buffer.

When the bot replies, the windows of everyone it named (by nick or alias) restart. If it named nobody, the last person who spoke to it gets the restart.

Follow-up lines reach the model with a short note saying the person didn't use the bot's name and that it should answer `NO_REPLY` if the line isn't for it. OpenClaw suppresses `NO_REPLY` replies, and the plugin gives that follow-up slot back.

## Persona instructions

The plugin decides which lines the bot sees. The bot still has to judge follow-ups, so add something like this to `SOUL.md`. It was tuned on Claude Haiku and scored 18 out of 18 on a follow-up judgement test.

```text
Sometimes you'll get a note marked [follow-up]: that person was just talking with you and didn't use your name this time. Before you answer one, ask yourself a single question: is this line talking TO me, or ABOUT me or to someone else?
- Talking to you: a question for you, an answer to something you asked, a reaction to what you just said, teasing you, continuing your topic. Reply. If your last message asked them something, the follow-up is their answer, so always reply.
- Talking about you: they refer to you by name or as "the bot" instead of "you". They're explaining you to someone else, so stay out of it and reply with exactly NO_REPLY.
- Talking to someone else or to the whole room: answering another person, greeting someone, general chatter. Reply with exactly NO_REPLY.
When it's genuinely unclear, reply briefly. A message that uses your name is always for you.

You may also be shown recent channel lines you weren't tagged in; use them as background so you know what's going on, but answer the message that's actually for you.
```

## Logs

Every decision is logged by the gateway with the prefix `irc-followup:`:

- `irc-followup: dispatch alice direct: "Echo: hi"`
- `irc-followup: dispatch alice follow-up 2/4: "and then what?"`
- `irc-followup: skip alice: addressed to dave: "thanks dave"`
- `irc-followup: follow-up slot returned for alice (NO_REPLY)`

Skips are only logged for people who have talked to the bot, so ordinary channel chatter stays out of the log. To watch live:

```sh
journalctl --user -u openclaw-gateway -f | grep irc-followup
```

## Testing

The decision logic in `gate.js` has no OpenClaw dependencies:

```sh
node test/gate.test.mjs
```

## Limits

- One bot nick and one set of rules for every IRC network the bot is on. Channels with the same name on two networks share follow-up state.
- Follow-up windows live in memory, so they reset when the gateway restarts or the plugin reloads.
- It can't see raw IRC events (joins, kicks, nick changes). It learns who's in a channel from who speaks.
- If the bot's nick gets changed by a nick collision, it won't hear the new nick until the config matches. Registering the nick with NickServ avoids this.

## License

MIT. See [LICENSE](LICENSE).

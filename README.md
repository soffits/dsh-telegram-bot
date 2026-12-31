# dsh-telegram-bot

> This is a maintained fork of [Boobaw/dsh-telegram-bot](https://github.com/Boobaw/dsh-telegram-bot) with `/new`, user-created topics with a workspace picker, two-way sync, sending into topics by thread id, and reply, quote and forward context. See [MAINTAINING.md](MAINTAINING.md) for what differs and how upstream changes are merged in.

Telegram client for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness). It connects a DSH profile to a Telegram bot and keeps the same DSH sessions available in both interfaces.

## Demo

First setup: https://youtu.be/QEeVucfBsWk

Installation, bot token, the allowlist, `/start`, `/sessions` and a test prompt.

### Enable Threaded mode

<p align="center">
  <a href="docs/bot-setting.gif">
    <img src="docs/bot-setting.gif" alt="BotFather: Bot Settings → Threaded mode → Enable" width="320">
  </a>
</p>

BotFather: **Bot Settings → Threaded mode → Enable**. Leave **Disallow users to create new threads** off: you create a topic for each conversation yourself.

## Features

- One Telegram topic per DSH session; Web and Telegram use the same session.
- You create the topics. A new topic asks which workspace to use, then whether to start a new session or continue an existing one from that workspace. The message that opened the topic runs once the session is chosen.
- Topic names are yours: the bot never renames a topic after the session title. `/rename` renames it on request.
- A Telegram session is titled `Telegram-<person>-<topic>-<name>` in DSH, for example `Telegram-Ana-Trips-Plan a weekend trip`, so the sidebar shows where each session comes from, whose chat it is and what it is about. `<person>` is the name set for the chat's user in `userNames` or `userNamesFile`, else the user's Telegram first name; in a group it is the group's title. `Telegram-<person>-<topic>` is there from the start. At the first model request DSH's title provider names the conversation once (by default on the chat's own model), and that short name goes behind it; renaming the topic changes only the topic part. Without a title provider the topic title stays as it is. In a chat without topics the title is `Telegram-<person>-<name>`, or the first words of the first message until there is a name. A title someone types for the session is left alone.
- Renaming a topic also records a short note in its session, such as `Telegram topic renamed: "Old" -> "New" (thread 123)`, so searching earlier sessions finds it under either name.
- A session the bot creates for a topic is never handed out as a blank session. DSH's **New conversation** reuses a session that has not started a turn yet; the bot therefore starts one empty turn as soon as it creates a session, and stops it before any model request. Without this, a topic session waiting for its first message could be picked up by the Web UI, and that Web chat would be mirrored into the topic.
- Deleted topics clean themselves up: when Telegram answers any call for a topic with "message thread not found", `TOPIC_ID_INVALID` or `TOPIC_DELETED`, the bot drops that topic's session binding and name and logs it. The session stays in DSH. A closed topic keeps its binding, since it can be reopened.
- `/workspace` moves the topic to another workspace: pick the workspace, then a new or existing session there. A session's working directory is fixed when it is created, so the previous session is not continued in this topic; it stays in DSH and can be bound again later as an existing session.
- Two-way sync: turns started anywhere else (Web UI, scheduled tasks, other plugins) also appear in the session's topic. A message typed in the Web UI is shown with a **From Web** label (a round of a goal created outside Telegram: `🎯 Goal · N`), followed by the streamed answer. Prompts of scheduled tasks and other agent sessions are written for a model, so only the answer is shown (see `mirrorAgentPrompts`). Messages sent from Telegram are not echoed back, and context that plugins add on their own (time, runtime notes) is not shown. A Telegram message sent while such a turn runs waits for it. Approvals and questions from those turns are answered where the turn started. Turn this off with **Show turns from other clients**.
- `/sessions` lists workspaces and existing sessions, and can create a new session in a selected workspace.
- Assistant answers stream into the topic with Telegram Markdown formatting. A message sent while the agent is working (text, photos, files, voice, forwards, replies) goes into the running turn, the way a message typed into the DSH Web UI during a turn does: the agent sees it at its next step, and the message gets a 👀 reaction (a short note where reactions are unavailable). If the turn ends just as the message arrives, DSH starts a new turn for it, and that turn's answer appears in the topic. `/clear` removes Telegram messages the agent has not picked up yet without stopping the current answer. `/stop` stops the current answer the way the Web UI's stop button does and keeps those messages: the agent answers them in a new turn. Set `busyMessages: queue` to hold such messages until the turn ends instead.
- Files the agent shows in the Web UI also reach the topic: files it hands over with `present`, and local images in its final answer (`![alt](/path/to/image.png)`), are uploaded as photos (JPEG, PNG, WebP up to 10 MB) or documents (up to 50 MB) and logged like `telegram_send` messages. A file already sent to the topic earlier in the same turn (by `telegram_send` from that session, by `present`, or in the answer) is not uploaded again. Uploads don't hold up the answer or the next prompt, so a large file can arrive after later text. This follows **Show turns from other clients** for turns started elsewhere.
- Automatic goal rounds of a goal started or driven from the topic (`/goal` and its panel) are shown in the topic like a Telegram turn, with thinking, tool calls and the final answer, also when **Show turns from other clients** is off. Their approvals and questions are answered in the topic.
- While a turn runs in a topic's session (started from Telegram or shown from another client), that topic shows "typing…". Each topic shows its own; it stops when the turn ends, fails or is stopped.
- Reasoning and tool calls are shown as temporary messages and removed after the answer. Each tool-call entry is capped at two lines.
- Subagents show in the topic. When a turn the topic shows starts subagents, one quiet status card lists them, one line per subagent however many times it runs: the name it was created with (its task label when it has no name), its state (⏳ running, ✓ done, ✗ failed with the reason) and the time of its current or last run. The model is named once in the header when they all share one, otherwise on each line. Subagents started later, in the same turn or another, join the same card while it still has running ones, and subagents started by subagents are listed under their parent. With more than six, the finished ones fold into one `✓ N done` line, running ones come before failed ones, at most six lines show and `+N more` says how many are left out; when everything is done and nothing failed the card is its header alone. While anything runs, the card stays the last message in the topic: when a message lands below it, the card is sent again without a notification and the old copy is deleted. Changes that land within about 1.5 seconds share one edit, and running times are refreshed at most once a minute, which keeps well inside Telegram's edit limits. Once all of them are done the card stays where it is, and the next subagent opens a new one. A turn the topic shows also puts the subagents already running on the card, so ones started or resumed while it showed nothing are not missing. A running subagent that keeps a todo list also shows how far it is: done/total and the step in progress (`⏳ friend-qr · 24m · 3/5 · compiling on the Mac`). The card survives a restart: the bot takes its old message over, marks the lines that were cut off ⚠️ interrupted, and turns them back to running as they resume. For example:

  ```
  🤖 9 subagents · 3 running · claude-opus-5-5
  ⏳ nx2a-mac · 14m
  ⏳ burrow · 6m
  ↳ ⏳ prices · 2m
  ✗ check-stock · 20s · max tokens
  ✓ 5 done
  ```
- `/agents` lists the session's running and most recent subagents (up to eight, nested ones included), with their state, model, time, when they started and the beginning of their last report (the last message they sent their parent, or their final answer). It reads DSH's saved sessions, so it also covers subagents from before a restart; one cut off by a restart shows as interrupted.
- Inline controls for model, reasoning effort, permission mode and context usage. The model picker offers every provider and model of the Web UI's model picker (provider first, then its models, with paging) and switches only that session: the default for new sessions stays as it is (the Web UI's picker would save the pick as the default). The panel always shows the model the session runs now; `/new` starts the next session on the model picked in the topic, or on the default when none was picked. A chat can have its own default ([`chatDefaultModels`](#configure)).
- Tool approvals with **Deny** / **Allow** buttons.
- `ask_user_question` support: options, multi-select, custom answers and plan review.
- Documents and photos sent in a session topic are saved as DSH attachments and passed to the agent.
- Voice messages, audio files and round video messages are saved as files and transcribed; the agent gets the transcript and the file's path, so it can check a doubtful transcript against the recording. See [Voice messages](#voice-messages).
- Every prompt from Telegram records who sent it, where and when as data on the prompt's source, and its text stays exactly what the person sent (for a forward, the forwarded text). The sender goes in `principal`, the field DSH uses for the caller behind a user message: `{ kind: 'telegram-user', channel: 'telegram', id: '123', name: 'Ana Silva', username: 'ana', chat: { id, thread, name } }`, where `chat` is the chat, its topic thread and the topic's name. When it was sent and what it replies to or forwards go in `envelope`: `{ sentAt, replyTo?, forwardedFrom? }`, with `sentAt` in Unix milliseconds (Telegram's own time; for an edited message, the edit), in the shape [dsh-message-context](https://github.com/soffits/dsh-message-context) reads. Install that plugin to have the model see it as one short line before each message, such as `[Telegram message from Ana Silva (@ana, user id 123) in "Groceries", sent Mon 2026-03-02 09:41 UTC+01:00]`; scripts that read session logs can use the fields directly. Prompts typed in the Web UI are not touched.
- Replies, quotes and forwards keep their context in `envelope`: the text of the replied-to message (or only the quoted part), who wrote it and when, and for a forward its origin (person, hidden account, group or channel with a message link) and original date. A reply to a message the bot posted for a job, a script or another session carries that sender and the whole posted text from the sent-message log. A replied-to photo or document is attached too. Several messages forwarded together become one prompt: the first one's origin is in `envelope`, each later one keeps a `[Forwarded message from …]` line next to its own text. Forwarded text never runs as a command.
- Replies to messages sent into a topic by a script, job, plugin or another session (see [Send to a topic](#send-to-a-topic)) also carry the full original text, when it was sent, and the sending session and job, even if the topic has moved to a new session since.
- `/new`, `/workspace`, `/last`, `/agents`, `/goal`, `/rename`, `/topic`, `/fork`, `/clear`, `/stop`, `/restart`, `/status` and `/menu`.
- `/goal` shows the current DSH goal and the command hints. `/goal <objective>` creates or replaces the goal and starts working immediately; `/goal edit <objective>` updates the objective and resumes a paused, blocked or disarmed goal; `/goal pause`, `/goal resume` and `/goal clear` manage the current goal. `/goal <objective>` and `/goal edit <objective>` replace the current panel with one fresh message; later goal changes edit that message in place. The panel is never pinned.
- `/new` in a session topic starts a fresh DSH session in the same workspace and binds it to the same topic; the previous session stays in DSH, and when work it left running wakes it within a week, its answer is still posted in the topic. In All it opens a new session topic.
- One session is bound to at most one topic: binding it to a new topic releases the old one.
- `/fork [name]` creates a DSH session fork in a new Telegram topic; without a name it uses the previous title plus the branch number.
- The session picker also has **🔀 Continue in Telegram fork**; automatic fork topics end with `(N)`.
- **▶️ Continue in Telegram** from All opens a fresh topic for the session. From inside a topic it continues in that topic. The previous topic stays in Telegram and can be deleted manually; reusing it from All is unsafe because Telegram can keep accepting messages for a topic deleted in the client.
- English, Russian and Chinese bot messages.
- Bot token stays in the DSH credential store.

## Requirements

- DSH 0.3.x or 0.4.x, Node.js 22+.
- A Telegram bot token from [@BotFather](https://t.me/BotFather).
- **Threaded mode** enabled in BotFather, **Topics** enabled in the bot chat, and **Disallow users to create new threads** left off.

## Install

From npm:

```bash
npx @deepseek-ai/dsh plugin --profile web add @soffits/dsh-telegram-bot@latest
```

From a clone of this repository:

```bash
npx @deepseek-ai/dsh plugin --profile web add .
```

The unscoped `dsh-telegram-bot` package on npm is the upstream release without this fork's features.

Restart `dsh web` after installing or updating the plugin. Then open **Settings → Telegram**.

## Configure

| Field | Meaning |
| --- | --- |
| Bot token | Token from @BotFather; stored in the credential store |
| `tokenRef` | Credential/env name for the token; default `TELEGRAM_BOT_TOKEN` |
| `cwd` | Working directory for Telegram-created sessions |
| `agentPreset` | Preset mounted for Telegram sessions; default `standard` |
| `chatDefaultModels` | A default model per chat, by chat id (a private chat's id is its user's id); see [Default model per chat](#default-model-per-chat) |
| `chatShortcuts` | Words a chat can send with one tap, by chat id: a button under its message box and a command in its own menu; see [One-tap words](#one-tap-words) |
| `timeZone` | IANA zone of the people writing to the bot, such as `Europe/Berlin`; message times are shown in it and DSH gets it as each prompt's client zone, so the [time-context](https://www.npmjs.com/package/@deepseek-ai/dsh-time-context) clock reads in that zone instead of asking for one. Empty (default) means the DSH process's zone |
| Allowed users | Telegram user ids or `@usernames` |
| Allowed chats | Telegram chat ids or `@channelnames` |
| `controlChat` | Chat id or `@channelname` for lifecycle notices ("Telegram bot enabled", Threaded mode warnings); empty means the private chat of the first allowed user |
| Show model thinking | Show reasoning in a temporary message |
| Show tool calls | Show tool calls in a temporary message |
| Show turns from other clients (`mirrorTurns`) | Mirror turns started outside Telegram into the bound topic; default on |
| `mirrorAgentPrompts` | With `mirrorTurns`: also show the prompts written for a model, those of scheduled tasks and of other agent sessions; default off. Messages typed in the Web UI are always shown, and so are the replies |
| `busyMessages` | `steer` (default): messages sent during a turn go into it; `queue`: they wait until the turn ends |
| `transcriber` | `dsh` (default), `command` or `off`; see [Voice messages](#voice-messages) |
| `transcribeLanguage` | Language hint for DSH speech-to-text, such as `zh` or `en`; empty uses its own setting |
| `transcribeCommand` | Program and arguments for `transcriber: command` |
| `ffmpegPath` | ffmpeg used to decode recordings for DSH speech-to-text; default `ffmpeg` |
| `userNames` | Names for Telegram user ids (or group chat ids) in session titles, such as `{ "123456789": "Alex" }` |
| `userNamesFile` | JSON file with more such names, re-read when it changes; `userNames` wins |
| `userNamesKey` | Key of the id → name object inside `userNamesFile`; empty means the whole file is the map |
| Bot language | `en` (default), `ru` or `zh` |
| Enable bot | Start or pause Telegram polling |

The voice fields, the name fields, `timeZone`, `controlChat`, `busyMessages`, `chatDefaultModels` and `chatShortcuts` have no controls on the settings page yet; set them in the profile's `cordis.patch.yml` under the `telegram-bot` row's `config`.

The token field only reports whether a token is configured. A token supplied through the environment cannot be overwritten from the page.

### One-tap words

`chatShortcuts` gives one chat a word it can send with a tap. The session gets the word as if the person had typed it, and other chats see neither the button nor the command.

```yaml
  chatShortcuts:
    "123456789":
      - text: skip
        command: skip
        description: Leave the last question to the agent
```

- `text` is the button's label and what is sent. `button: false` leaves the button out.
- `command` (optional) puts `/skip` at the top of that chat's command menu. Pick a name the bot doesn't use.
- Telegram can't edit a message that carries such a button, so live drafts never do: answers stream as usual, and once per topic a finished answer is sent anew in place of its draft, without a sound, to bring the button. From then on it stays: the person can fold it away, and the keyboard icon in the message box opens it again.
- Pressed in All, the word goes to the topic whose answer came last.

What the word means is up to the agent; [dsh-message-context](https://github.com/soffits/dsh-message-context) can put a fixed line next to it (`phrases`).

### Default model per chat

New sessions start on DSH's default model. `chatDefaultModels` gives a chat its own: its new topics, `/new` and new `/workspace` sessions start on it, while other chats keep the DSH default.

```yaml
config:
  chatDefaultModels:
    "123456789":
      provider: anthropic
      model: claude-sonnet-5
      reasoningEffort: high
```

`provider` and `model` are the ids in the model picker and both are required; without `reasoningEffort` the model's own default effort applies. Sessions that already exist keep their model, and a model picked in a topic still wins there, `/new` included. If the model is not offered (or refuses the effort), the session starts on the DSH default and the log says why.

With [dsh-fallback-models](https://github.com/soffits/dsh-fallback-models) 0.7.0 or later, a chat running on its own default falls back to the next model like one on the DSH default. A model picked in the topic keeps the chat on that model.

### Language

- **Bot language** (Settings → Telegram, `language` in the config) picks the language of every Telegram message, button and the command menu: `en`, `ru` or `zh`. It belongs to the profile, so it applies to the whole bot.
- **The settings page** follows the DSH interface language (Settings → General → Language). With the interface in 中文 the page uses its own Chinese dictionary. `zh` is a built-in DSH client locale, so the plugin registers a dictionary instead of adding a language pack.
- Telegram picks the command menu by the client's own language: when the bot language is `zh` (or `ru`), that menu is published next to the default one, and the other language's menu is removed.
- A string without a Chinese or Russian translation falls back to English, so a profile keeps working across upstream updates.

## First run

1. Create a bot with @BotFather and save its token in **Settings → Telegram**.
2. In @BotFather open **Bot Settings → Threaded mode** and enable it. Leave **Disallow users to create new threads** off.
3. Open the bot chat, tap the bot name and enable **Topics**.
4. Send `/start` in **All**. With an empty allowlist the bot replies with your user and chat ids.
5. Add your user id to **Allowed users** and press **Save**. List your own id first: lifecycle notices go to the first allowed user's private chat unless `controlChat` names another chat. If the first entry is a `@username`, set `controlChat`, since a username has no chat id the bot can send to.
6. Create a topic and send a message in it. Choose a workspace, then **New session** or one of the listed sessions. Your message runs in that session.

A message sent in **All** makes Telegram create a topic for it; the bot treats it like any new topic and asks for the workspace (if Telegram delivers it to All instead, the bot opens a new topic in the default workspace). Chat-wide commands are the exception: when `/start`, `/help`, `/sessions`, `/status`, `/menu`, `/id`, `/ping` or `/restart` is sent in **All** and Telegram makes a topic for it, the bot answers in **All** and deletes that topic. If the topic cannot be deleted, it leaves a short note there. `/sessions` in **All** still opens existing sessions in new topics, and commands such as `/fork` and `/last` work as before.

Topics bound by an earlier version keep their sessions after an upgrade.

## Delete topics

- `/topic delete <name or thread id>` deletes one known topic and its Telegram messages. Numeric targets must be real topic thread ids; ids larger than 2^31 (for example a user id) are rejected. Send `/id` inside the topic to read its id.
- `/topic wipe` asks for confirmation first; send `/topic wipe confirm` to delete every topic known to the bot in this chat. DSH sessions themselves are not deleted.

Topics are known after the bot creates them, after `/rename`, or after Telegram reports a topic creation/rename. Unknown topics cannot be listed through the Bot API.

## Troubleshooting topics

The bot checks `has_topics_enabled` and `allows_users_to_create_topics` on startup, writes them to `~/.dsh/telegram/status.json`, and posts a warning in the control chat when Threaded mode is off or users cannot create topics.

A correct configuration contains:

```json
"threadedMode": true,
"usersCanCreateTopics": true
```

Topic creation is single-shot: a network timeout is never retried, because retrying a `createForumTopic` that Telegram already committed creates a duplicate topic. Concurrent open requests for the same session are coalesced.

Private-chat topics send with `message_thread_id`. If Telegram answers `message thread not found`, the bot retries once with `direct_messages_topic_id` (the Bot API 10 direct-message-topic field). A send that Telegram accepts without returning any topic field is treated as undelivered, so a deleted topic is recreated instead of silently receiving messages in All.

## Send to a topic

Scripts, scheduled jobs, other plugins and agents can post into a topic by its numeric thread id (`/id` in the topic shows it). The message (text, files, a sticker) appears in the topic and is also recorded in the session bound to that topic, without starting a turn. The record's text is only what was sent; who sent it and where are metadata on its source (kind `telegram-post`): the sender as `principal`, `{ kind: 'cron-job', channel: 'cron', id, name, sessionId? }` for a scheduled job, `{ kind: 'dsh-session', channel: 'dsh', id }` for a DSH session, or `{ kind: 'external', channel: 'external', id: <label> }` for a caller that gave only a label or none, with the topic it went to as `principal.chat` (`{ channel: 'telegram', id, thread, name? }`). [dsh-message-context](https://github.com/soffits/dsh-message-context) 0.3 or later renders that for the model as one line (`[Message from scheduled job "Check-in", posted to Telegram "Notify"]`). This holds for the bound session's own sends too, so a Web UI reader of that session sees the same pictures, files and stickers: pictures and stickers (as their still image) are recorded as images, other files as file attachments. In the Web UI, dsh-message-context draws a record with a sender as that sender's message (job, session, outside caller), on the assistant's side; without it, or for a record with no sender, DSH shows its own notice row. Records written before 0.9, which carry no sender, are shown as that notice row too; records before 0.12 also start with a `[Sent to the Telegram topic …]` line in their text. An idle session gets the record at once; a busy one gets it at its next step. Thread ids belong to one chat, so the message goes to the chat the bot saw that thread in (its binding or known name), not the chat that last wrote to the bot. A thread id the bot does not know in any chat is an error; nothing is created. In the rare case two chats have a topic with the same thread id, the send fails until the caller names the chat (`chat`, `--chat`). Topic names are only labels, never addresses. A known topic with no session gets a new one first, made the way `/new` makes it (the configured working directory and preset, titled after the topic), so the message is recorded; only a topic whose user is still choosing its session just shows the message, and the result says so (`note`). If no session can take the record, the message is still sent and the result carries `recordError`.

The bot also remembers each such send (`$DSH_HOME/telegram/sent-messages.json`: the last 1,000 sends from the past 180 days, text up to 20,000 characters). When someone replies to or quotes one of those messages, the agent gets the whole original text, however many Telegram messages it was split into, with its send time, job name and sending session, and a hint to open that session for more context. This works after `/new` too, when the current session never saw the message.

That file holds a receipt for each send, written before anything leaves and closed after it: `confirmed`, `failed` (nothing reached the chat), `partial` (some of it did) or `uncertain` (the request left and Telegram never answered). Presented files and reply images get one each, `queued` while they wait to upload. A send that may have reached Telegram is never sent again, neither by retrying on another route nor after a restart: its caller gets an error saying so, and after a restart the topic is told what may not have arrived. Files still `queued` when the bot stopped are uploaded on the next start.

The bot learns a topic's name when it creates the topic, when Telegram reports a topic being created or renamed, and on `/rename`, and uses it in the labels of recorded messages and in session titles.

From a shell (no bot token needed):

```bash
dsh-telegram-send --thread 12345 "Backup finished"
some-report | dsh-telegram-send --thread 12345 --job nightly-report
dsh-telegram-send --thread 12345 --file /tmp/report.pdf "Monthly report"
```

Who sent it: `--job <name>` names the job or script, and `--from-session <id>` the DSH session. Inside a DSH session `--from-session` defaults to `$DSH_SESSION_ID`; pass `--from-session ''` to leave it out. `--from <label>` is a free-form label for senders that are neither. When the sending session is the one bound to the topic, it gets no second copy.

Long text is split into several Telegram messages. Every `--file` is sent after the text, one message per file, shown by its type: pictures inline, GIFs as animations, audio and video in Telegram's players, anything else as a document; `--voice` sends Opus/Ogg files as voice messages. The text is Markdown, converted for Telegram; `--format html` sends Telegram HTML as written and `--format plain` sends it untouched. `--silent` delivers without a notification sound.

The command writes the request into `$DSH_HOME/telegram/outbox/` and waits up to `--timeout` seconds (default 30) for the plugin's answer. Exit codes: `0` sent, `1` failed (the error is printed, for example an unknown thread id), `2` bad arguments, `3` still queued (the bot sends it once it runs). `--no-wait` returns right after queueing. The spool keeps requests while DSH is stopped, which is why it is a directory and not a socket. A request a restart interrupted is finished from its receipt: one that reached nothing is sent, one already confirmed only reports its result, and one that may have arrived fails without being sent again. The command is installed as the package's `bin`; link it onto your `PATH` if needed (`node_modules/.bin/dsh-telegram-send` in the profile).

From another Host plugin:

```js
const result = await ctx.get('telegramTopics').send({
  to: '12345',                  // the topic's thread id
  text: 'Backup **finished**',
  files: ['/tmp/report.pdf'],   // absolute paths, optional
  from: { job: 'backup', sessionId: 'session-…' }, // optional; `label` for other senders
  format: 'markdown',           // optional: 'markdown' (default), 'html' or 'plain'
  silent: false,                // optional: no notification sound
  asVoice: false,               // optional: Opus/Ogg files as voice messages
  actions: undefined,           // optional: buttons whose press becomes a scheduler event (below)
  operationId: undefined,       // optional: names this send, so a repeat of it is not sent again
})
// { chatId, threadId, topic, sessionId, recorded, messageIds, actions? }, plus note or recordError when it was not recorded
ctx.get('telegramTopics').topics() // [{ chatId, threadId, name, sessionId }]: known topics in every chat, name may be null
```

`send` rejects when the message was not sent. Errors that a retry cannot fix (an unknown thread id, a topic that was deleted, a missing or oversized file, nothing to send, a failure after part of a long message already went out, or a send Telegram never confirmed) carry `retryable: false`; others, such as the bot not running yet, are worth trying again. A repeat of an `operationId` returns the first result when it was confirmed, sends when nothing had reached Telegram, and is refused otherwise. This is the shape [dsh-cron-jobs](https://github.com/soffits/dsh-cron-jobs) expects from a delivery channel, so `deliver: { via: telegramTopics, to: 12345 }` sends scheduled job results into the topic, with the job and its session named as the sender.

### Action buttons

A send can carry buttons under its text whose press is handed to [dsh-cron-jobs](https://github.com/soffits/dsh-cron-jobs) as an event, so a command job can act on a yes or no with no model in between (approving a device from a phone, say):

```bash
dsh-telegram-send --thread 12345 --action yes=Approve --action no=Reject \
  --action-event files.pairing --action-data '{"device": "d1"}' \
  --action-user 1000001 --action-expires 2026-01-02T08:45:00Z "A new device wants in. Code 4821."
```

With the service, `actions: { buttons: [{ id, label }], event, data, users, expires }`. Up to 8 buttons; ids are short words, labels up to 40 characters. The bot keeps what each button stands for in `$DSH_HOME/telegram/actions.json` (the message carries only a token), so a press works hours later and across restarts. A press counts only on the message it came with, only by an allowed user and, when `users` is given, only by one of those Telegram user ids. The first accepted press emits `event` through the `cronJobs` service with `{ ...data, action: <button id>, label, by: <principal>, message: { chatId, threadId, messageId }, at }`, where `by` is the presser as a `telegram-user` principal (`{ kind, channel: 'telegram', id, name?, username?, chat }`, the shape dsh-message-context uses for senders), and the buttons become one that shows the outcome (`✓ Approve · Ana`). A press after `expires` only marks it expired; a press while the scheduler isn't running decides nothing and can be repeated. Whoever acts on the event should still check who pressed: the bot only stops presses by other people where `users` names someone.

From an agent: the `telegram_send` tool takes `thread` (the thread id), `text`, `files` (absolute paths) and, only when two chats share the thread id, `chat`. The calling session is named as the sender and does not get a copy of its own message.

Text is Markdown, converted for Telegram like assistant answers. JPEG, PNG and WebP files up to 10 MB are sent as photos, other files as documents (up to 50 MB).

## Extensions

Another Host plugin can change what passes between Telegram and the sessions: read each incoming message first, rewrite or refuse each Bot API call into a chat, keep live drafts out of a chat, take the presses on its own buttons, and add slash commands. It adds itself with `extend`, inside an effect so it goes away with that plugin:

```js
export const inject = ['telegramTopics']

export function apply(ctx) {
  ctx.effect(() => ctx.get('telegramTopics').extend({
    name: 'example',
    async inbound(message, context) { /* … */ },
    async outbound(request, context) { /* … */ },
    liveDrafts(chatId) { return true },
    async pressed(press, context) { /* … */ },
    commands: [{ command: 'example', description: { en: 'An example', ru: 'Пример' }, run: async (args, context) => {} }],
  }))
}
```

Every member but `name` is optional. Extensions run in the order they were added, each seeing what the one before it made.

- `inbound(message, context)` gets every message from an allowed user and chat before the bot does anything with it, the Bot API message as it came (`context.type` is the update kind, `message` or `edited_message`). It returns `undefined` to leave the message as it is, `null` when it has dealt with the message itself (nothing more happens with it), or `{ message, marker, files }`: the message the bot should handle instead, a line put in front of its text in the prompt (how it arrived, say), and `{ [fileId]: Buffer }` for file ids the extension made up, which the bot then downloads from there (kept 15 minutes). An inbound extension that throws drops the message; the error is logged.
- `outbound(request, context)` gets every Bot API call that names a chat, as `{ method, payload }`, or for a file upload `{ method, payload, file }` with the form fields in `payload` and `file` as `{ field, name, data, contentType }`. It returns `undefined` to send it as it is, or another request of the same shape, which is sent as it is, past the other extensions. Throwing refuses it: nothing is sent, and the caller sees the error, so a refused message never goes out in another form.
- `liveDrafts(chatId)` returning `false` keeps a chat to finished messages: no growing draft of the answer, no "Generating" or "Thinking" placeholders, no tool or subagent cards, just "typing…" and the answer, sent whole as one message instead of being split at Telegram's length limit (the outbound extension decides how a long one goes out). One that throws counts as `false`.
- `pressed(press, context)` gets the presses on inline buttons the extension sent with `callback_data` of the form `ext:<name>:<data>` (Telegram allows 64 bytes in all), from allowed users only. `press` is `{ data, query }`: what follows the name, and the Bot API callback query. A returned string is shown to the person as a short notice; throwing shows the error as an alert. Answer quickly: Telegram shows the button as busy until then.
- `commands` adds slash commands to the menu and the `/help` line; `run(args, context)` gets the words after the command and the context with `chat` and `message`. Names the bot uses itself are refused.

`context` carries `chatId`, `threadId`, `botId`, `language` (`en` or `ru`), `signal`, `person` (the name session titles use), `target` (the topic fields for a request into this topic) and five functions: `send(request)` sends a request as it is, past the outbound extensions; `reply(text)` sends plain text into the topic the usual way, outbound extensions included; `answer(text, extra)` sends Markdown the way answers go, split into as many messages as it needs, with `extra` (a `reply_markup`, say) on the last one, and returns the message ids; `note(text, summary)` records a note in the topic's session; `download(fileId)` returns a file's bytes.

To test an extension against the real bridge, `@soffits/dsh-telegram-bot/testing` exports `start(config)`, which runs the plugin against a fake Host and a fake Bot API (`run.host.provided.telegramTopics`, `run.telegram.push(message)`, `run.telegram.calls`). It points `DSH_HOME` at a temporary directory, so import it first.

## Stickers

A sticker sent to the bot (also when replied to) reaches the agent as an image with a note naming its emoji, set and id, plus the meaning saved for it, if any. Static stickers are passed as they are; animated (`.tgs`) and video (`.webm`) stickers use Telegram's thumbnail, or for a video sticker without one, its first frame (ffmpeg, `ffmpegPath`). An animated sticker without a thumbnail comes as the note only.

Every received sticker is kept in a sticker library (`$DSH_HOME/telegram/stickers.json`, previews in `sticker-previews/`), keyed by Telegram's `file_unique_id`, with the `file_id` needed to send it again. The agent's `telegram_sticker` tool works with it:

| Action | Does |
|---|---|
| `find` | Search by words in the saved meaning, emoji, set name or title (`query`, `emoji`, `set`, `limit`) |
| `view` | Show one sticker (`id`) as an image |
| `note` | Save what a sticker means and when to use it (`id`, `meaning`) |
| `add_set` | Add every sticker of a set (`set`: its name or `t.me/addstickers/` link) |
| `send` | Send a sticker (`id`) into a topic (`thread`); recorded in the bound session and the send log like `telegram_send` |

A Telegram turn that already sent its own topic a sticker, file or message and ends with no text posts nothing more, so a sticker can be the whole reply. A turn that sent nothing and has no text still ends with **✅ Done.**

Models often can't end a turn with no text at all (DSH counts an empty answer as a failed `EMPTY_RESPONSE` call and retries or falls back), so a final answer of exactly `[SILENT]` also posts nothing: after a sticker, or alone when the agent chooses to stay quiet. Text that may still turn into `[SILENT]` is held back while it streams, so the marker never shows up in the topic.

## Voice messages

Voice messages, audio files and round video messages (also when replied to or forwarded) are downloaded, stored as a DSH file attachment and transcribed. The agent receives a note with the transcript, who transcribed it and the stored file's path, followed by the file itself. When transcription fails or is off, the file is still passed on and the note says why. A recording sent without text gets no "analyze the file" prompt: its transcript is the message.

- `transcriber: dsh` (default) uses DSH's own speech-to-text service, the one behind voice input in the Web UI (the `@deepseek-ai/dsh-experimental-voice-input-bundle` bundle with a provider such as the local SenseVoice model). Its default provider and language apply; `transcribeLanguage` overrides the language for Telegram. Recordings are decoded to 16 kHz mono WAV with ffmpeg, which must be installed (`ffmpegPath`).
- `transcriber: command` runs a program of your choice without a shell, for example a Whisper script or a client for a cloud service. `{file}` in `transcribeCommand` is replaced by the recording's path (it is appended when missing), and the transcript is read from standard output. Keys for a cloud service belong in that program's environment or the DSH credential store, not in the plugin config.
- `transcriber: off` passes only the file.

```yaml
- id: telegram-bot
  config:
    transcriber: command
    transcribeCommand: ["/usr/local/bin/transcribe", "--language", "auto", "{file}"]
```

## Plugins page

The plugin page is informational. It points to **Settings → Telegram** and lists the manual configuration files. Use the bundle switch there to enable or disable the plugin; **Enable bot** is a soft pause that keeps the plugin loaded but stops polling.

## Headless profile

The bot can run without the Web UI:

```bash
mkdir -p ~/.dsh/profiles/tg
cd ~/.dsh/profiles/tg
```

`package.json`:

```json
{
  "name": "dsh-profile-tg",
  "private": true,
  "dependencies": { "@soffits/dsh-telegram-bot": "latest" },
  "dsh": {
    "profile": {
      "bundles": ["@deepseek-ai/dsh-base", "@soffits/dsh-telegram-bot"]
    }
  }
}
```

`cordis.patch.yml`:

```yaml
- id: telegram-bot
  name: '@soffits/dsh-telegram-bot'
  config:
    enabled: true
    allowedUsers: ["<user-id>"]
    allowedChats: ["<chat-id>"]
```

Install and run:

```bash
npm install
printf 'TELEGRAM_BOT_TOKEN=%s\n' '<token>' >> ~/.dsh/.env
chmod 600 ~/.dsh/.env
npx @deepseek-ai/dsh --profile tg
```

Do not put the token in `cordis.patch.yml`.

## Security

- The bot token lives in the credential store, not in the profile patch.
- Empty **Allowed users** answers only in private chats with the setup hint.
- Group and channel chats require an entry in **Allowed chats**.
- Do not run two pollers with the same token; Telegram returns `409 Conflict`.
- A DSH plugin runs in-process with the Host. Install only source you trust.

## Development

No build step is needed.

```bash
npm install
node --check index.js
node --check client.js
npm test
```

`src/app.js` is the Host runtime: Telegram polling, topic routing and the session bridge. `src/update-ledger.js` keeps each incoming update until it is handled, one lane per topic, `src/admission.js` uses the native DSH session queue. `src/formatting.js`, `src/state.js`, `src/status.js`, `src/utils.js`, `src/errors.js`, `src/config.js` and `src/constants.js` hold the supporting layers. `src/index.js` is the public entry point; root `index.js` is the loader-compatible wrapper. Root `client.js` is the loader-compatible client bundle. `src/client.js` contains the client source. `src/message-context.js` turns replies, quotes and forwards into the labelled context the agent reads. `src/topics.js` resolves send targets to thread ids, picks the topic field for private-chat topics, checks delivery and recognises deleted topics, `src/voice.js` finds the speech a message carries (decoding and transcription come from `@soffits/dsh-plugin-sdk/channel`), `src/outbox.js` is the file spool behind `bin/dsh-telegram-send.js`, `src/sent-log.js` keeps the receipt of every send and finds it again for later replies, `src/actions.js` keeps action buttons and turns a press into an event, and `src/steer.js` sends messages into a running turn, and `src/stickers.js` is the sticker library, and `src/models.js` holds the model picker's callback keys and pages (reading a session's live model and the Web catalog comes from `@soffits/dsh-plugin-sdk/channel`). The plugin adds two model-facing tools, `telegram_send` and `telegram_sticker`, and no system-prompt text.

## License

MIT

## Credits

Markdown to Telegram formatting uses [telegramify-markdown](https://github.com/skoropadas/telegramify-markdown) (MIT).

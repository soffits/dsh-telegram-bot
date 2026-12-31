# Changelog

## 0.28.1

- The `chatShortcuts` button no longer keeps a row under the message box for good. It can be folded away, the keyboard icon in the message box opens it again, and later answers leave it folded. Topics that have the old button get the new one with their next answer.

## 0.28.0

- `chatShortcuts`: a word a chat can send with one tap, from a button under its message box or a command in its own menu. Other chats see neither, and answers stream as before.

## 0.27.1

- A live preview that is deleted while its last edit is on the way is no longer logged as a failed edit, and Telegram's short "not Found" answer counts as a deleted message everywhere.

## 0.27.0

- Runs on DSH 0.4 as well as 0.3. The workspace lists read each workspace's folder the way DSH 0.4 stores it.

## 0.26.2

- After `/new`, the earlier session's late answers (a subagent or job it had started finishes) arrive in the topic, marked as from the earlier conversation, for a week. They used to go nowhere.

## 0.26.1

- Links with encoded characters (`%3A`, `%2F`, `%3D`...), such as sign-in links, arrive unchanged instead of being encoded a second time.

## 0.26.0

- The subagent card survives a restart: the bot takes the old message over, and resumed subagents come back on it.
- A turn the topic shows lists the subagents already running, not only the ones it starts.
- A subagent that keeps a todo list shows done/total and the step in progress.

## 0.25.3

- Chats with their own default model (`chatDefaultModels`) can fall back to another model with dsh-fallback-models 0.7.0 or later, unless a model was picked in the topic.

## 0.25.2

- A large or slow incoming file no longer holds up other chats and topics: each topic handles its messages in order, on its own.
- A message still downloading or transcribing when the bot stops is handled on the next start instead of being dropped.

## 0.25.1

- The prompt of a scheduled task is no longer posted into the topic: it is a brief written for the model, so people see only the reply. Turn on `mirrorAgentPrompts` to show it again.

## 0.25.0

- Every send into a topic (`telegram_send`, `dsh-telegram-send`, `telegramTopics.send`, presented files and reply images) now has a receipt written before it leaves and closed after it: confirmed, failed, partial or uncertain.
- A send that may have reached Telegram is no longer repeated. A timed-out send used to be retried on other routes and could arrive twice; now it fails as unconfirmed, and so does a `dsh-telegram-send` request a restart interrupted, which used to be sent again. A request that never connected is still retried.
- After a restart the topic is told what may not have arrived, and files that were still waiting to upload are sent.
- `telegramTopics.send` takes an `operationId`: repeating it returns the first result instead of sending again.

## 0.24.2

- Much less traffic to Telegram, after a chat was held by flood control for over an hour: each chat gets about one call a second after a short burst, live edits come every 1–1.5 s and don't queue up, and "typing…" is skipped when the chat is busy.
- A message from `dsh-telegram-send` (jobs, notifications) that hits a long flood control now stays queued and goes out when it ends, instead of failing. Needs `@soffits/dsh-plugin-sdk` 0.4.1.
- A refusal by flood control is logged with what had been called in that chat in the last ten minutes.

## 0.24.1

- A large file no longer holds up its topic: presented files and the images of a final answer upload on their own queue, so the answer and the next queued prompt go out while an upload is still running. A file can now arrive after text that was sent later. Contributed by @huanyun945.

## 0.24.0

- Extensions can have buttons: `pressed(press, context)` gets the presses on inline buttons an extension sent with `callback_data` `ext:<name>:<data>`, and `context.answer(text, extra)` sends Markdown the way answers go, with buttons under it when wanted. Nothing changes for chats without such an extension.

## 0.23.0

- A topic's session title now carries the conversation's name behind the topic: `Telegram-<person>-<topic>-<name>`. DSH's title provider names it once, at the first model request after a typed message (by default on the chat's own model); sessions that still show only `Telegram-<person>-<topic>` get their name at their next model request. Renaming a topic changes only the topic part. Without a title provider nothing changes.
- Needs `@soffits/dsh-plugin-sdk` 0.4.0.

## 0.22.0

- A chat can have its own default model: `chatDefaultModels` maps a chat id (a private chat's id is its user's id) to `provider`, `model` and an optional `reasoningEffort`. That chat's new sessions start on it, and a topic whose model was removed moves to it; a model picked in a topic still wins, and other chats follow DSH's default as before. A model that is not offered falls back to the DSH default with a warning in the log.

## 0.21.0

- Needs DeepSeek Harness 0.3. DSH 0.3 puts input a cut turn had already taken back into the inbox itself, so the bot no longer hands such messages over a second time, and the tool icon for the removed `working_directory` tool is gone. On DSH 0.2 stay on 0.20.3.
- Needs `@soffits/dsh-plugin-sdk` 0.3.1: it reads the model list for `/model` from DSH 0.3's model controller. With 0.3.0 the list was empty on DSH 0.3.

## 0.20.3

- Runs on DeepSeek Harness 0.3 as well as 0.2: the supported range now ends below 0.4.0 instead of 0.3.0. Nothing else changed.

## 0.20.2

- The Context button on the control panel shows the model's real context window. It asked the host's `llm` service for the window through a method that service does not have, so the lookup always failed and every model showed 1M. Contributed by @leonoxo.

## 0.20.1

- Settings → Telegram: the Discard, Restart and Save buttons stay on one line each in translated languages. With the Chinese labels they wrapped onto two or three lines when the panel was narrow; now the status message and the button group wrap onto separate rows instead, and the buttons keep their width. Contributed by @leonoxo.

## 0.20.0

- The subagent status card in a topic is one line per subagent instead of one per run, so it stays short however many times a subagent runs: a subagent that runs again updates its line. Each line shows the name the subagent was created with (instead of `subagent <id>`), its state, and the time of its current or last run; the model is named once in the header when they all share it. With more than six subagents the finished ones fold into one `✓ N done` line, at most six lines show and `+N more` says how many are left out. The card and `/agents` have Chinese texts. Names and `/agents` were empty before because DSH no longer has the lookup the SDK used; this release moves to `@soffits/dsh-plugin-sdk` 0.3.0, which reads the parent's catalog instead.

## 0.19.0

- Chinese (`zh`) bot language: every message, button and the command menu has a Chinese text, the settings page has a Chinese dictionary, and `language` accepts `zh` next to `en` and `ru`. A string without a Chinese text falls back to English. Contributed by @guanguanzi.

## 0.18.1

- The `telegram_send` description and the `dsh-telegram-send` help text the model reads no longer name the harness, so they read the same on any harness.

## 0.18.0

- Extensions: another plugin can read each incoming message before the bot does, rewrite or refuse each Bot API call into a chat, keep a chat to finished messages without live drafts, and add slash commands, through `telegramTopics.extend()` (README, "Extensions"). The fake Host and Bot API the tests use are exported as `@soffits/dsh-telegram-bot/testing` for extensions' own tests.
- Lumigram encrypted chats moved out into their own plugin, [dsh-lumigram-pgp](https://github.com/soffits/dsh-lumigram-pgp), built on these extensions: `lumigram-cli/`, `/pgp` and the `lumigramProgram`, `lumigramKeyFile` and `lumigramPassphraseFile` settings are gone from this one. Move those three settings to the new plugin's row; its README says how.

## 0.17.0

- Encrypted private chats with Lumigram users: their key message is answered with the bot's, their encrypted texts and files are decrypted before they reach the session (marked, with whether the signature checked out), and everything the bot sends there leaves as Lumigram's OpenPGP messages and media, or not at all. `/pgp` shows the state, the safety code and marks a key verified. Built on Lumigram's own OpenPGP library through `lumigram-pgp` (`lumigram-cli/`); off until `lumigramProgram` and `lumigramKeyFile` are set.

## 0.16.0

- `/stop` keeps the messages the agent has not seen yet, as the Web UI's stop button does, and they get a turn of their own; it used to drop them, including one sent a moment before the stop. `/clear` still drops them. The bot's own queue (`busyMessages: queue`) is kept the same way.
- A Telegram message that DSH took out of the inbox for a step and then dropped, because the turn was stopped or failed before that step opened, is handed to the agent again with its text, sender and zone. DSH 0.2.3 returns such messages itself; there they are still pending and nothing is done. One lost twice is not retried: the topic is told it did not reach the agent.

## 0.15.1

- The shared helpers now come from `@soffits/dsh-plugin-sdk` (its `/channel` part), which replaced `@soffits/dsh-channel-core`; nothing else changed.

## 0.15.0

- A goal started outside Telegram now gets the same goal panel as one started in the topic, posted when its first round is mirrored and edited in place as the goal changes. The round's driver prompt is no longer posted. From upstream 0.4.1, ported onto the fork's mirror.

## 0.14.2

- Session handling (resolving, creating and claiming a topic's session, unarchiving, steering prompts, recording notes, reading answers, titles and workspaces), the outbox spool, the subagent status card and `/agents` now come from `@soffits/dsh-channel-core`, shared with the Matrix bot, instead of a copy.
- A steered message the session already holds is never handed to DSH again, also when it is plain text.
- The outbox no longer keeps polling when the bot stops while it is starting.

## 0.14.1

- The answer, silent marker, model, voice and sender logic now comes from `@soffits/dsh-channel-core`, the package shared with the Matrix bot, instead of a copy in each bot.

## 0.14.0

- Merged upstream 0.4.0. A round of a goal created outside Telegram is shown in the topic as `🎯 Goal · N` when `mirrorTurns` is on, with its answer; rounds of goals started from the topic keep their own panel. From upstream, ported onto the fork's mirror.

## 0.13.0

- Action buttons: a topic send (`dsh-telegram-send --action <id>=<label> --action-event <channel>`, or `actions` on the `telegramTopics` service) puts inline buttons under its text, and the first press by an allowed person (only the `--action-user` ids when given, before `--action-expires`) is emitted for dsh-cron-jobs as that event with the sender's data, the button and who pressed as a `telegram-user` principal; the buttons then show the outcome. Buttons are kept in `$DSH_HOME/telegram/actions.json`, so a press works after a restart. Built beside the tool-approval buttons, which stay in memory because they belong to one running turn.

## 0.12.6

- A live answer is no longer held up by reasoning and tool-call edits: while an answer edit is queued or in flight those edits are skipped, and a burst of tool calls becomes one edit. After a Telegram 429 the topic's send rate recovers on its own after a few good calls, instead of staying at the slow spacing. The status file records the last rate limit. From upstream.

## 0.12.5

- Picking a model or effort in a topic switches only that topic's session. It used to go through the Web UI's model picker, which also saves every pick as the default for new sessions, so a switch in one chat changed the model every other new session started on. The model is still checked with the host before the switch, and `/new` in the topic still starts on the topic's pick.

## 0.12.4

- A session's title in a topic message, a forked session or a session list is read from the session each time, not from the copy the bot stored when it bound the topic, so a renamed session shows its new name.

## 0.12.3

- Prompts that another agent session sends a bound session (`open_session`, `prompt_session`) are no longer mirrored into its topic: they are briefs written for a model, and they landed in people's chats as "From agent session …". Prompts a person typed in the Web UI and scheduled-task prompts are still shown. Set `mirrorAgentPrompts` to bring the agent prompts back.

## 0.12.2

- Telegram's flood control no longer drops files and messages. When Telegram answers 429, the bot waits as long as it asks (up to 15 minutes for a new message or file, 3 for edits) instead of giving up when `retry_after` is over 60 s or after three tries, and every other call to that chat waits for the flood control to end instead of hitting it again; "typing…" is skipped meanwhile. Before, a presented file could vanish without a trace, since the "Could not send" note went through the same limited path.
- The live tool-call line is cut by the characters it shows, not its HTML, so its `<code>` tags stay whole and Telegram no longer rejects it with "can't find end tag".

## 0.12.1

- The one-time title migrations are gone: the bot no longer rewrites every bound session's title when it connects, no longer retitles sessions named after the sender line or context blocks of versions before 0.6.2, and no longer reads the `TG · <topic>` and `<topic> · <task>` title forms of earlier versions. Every bound session had already been moved to `Telegram-<person>-<task>`; a changed person label now reaches a title the next time its session is used.

## 0.12.0

- A send's copy in the bound session no longer starts with a `[Sent to the Telegram topic … by …]` line: its text is what was sent, and the sender and topic are metadata (`principal`, with the topic as `principal.chat`; a send that names no sender gets an `external` principal). The model reads them through dsh-message-context 0.3 or later.
- `dsh-telegram-send` and the `telegramTopics` service send audio, voice messages (`--voice` / `asVoice`), video and GIFs with Telegram's own players instead of as documents, take `--format html|plain` (`format`) besides the default Markdown, and send silently with `--silent` (`silent`).

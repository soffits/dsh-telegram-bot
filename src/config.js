/** Editable plugin configuration schema. */
import z from '@deepseek-ai/schemastery'
import { DEFAULT_TOKEN_REF } from './constants.js'

export const Config = z.object({
  /**
   * Credential reference that holds the bot token. The token itself lives in
   * the credential store (or the matching environment variable for headless
   * deployments); this config only names the reference.
   */
  tokenRef: z.string().default(DEFAULT_TOKEN_REF).volatile(),
  /** Whether the Telegram runtime should poll while this profile runs. */
  enabled: z.boolean().default(true).volatile(),
  /** Language of the bot's Telegram messages. */
  language: z.string().default('en').volatile(),
  /**
   * Telegram user ids or @usernames allowed to talk to the bot.
   * Empty means nobody, except the one-time setup hint described below.
   */
  allowedUsers: z.array(z.string()).default([]).volatile(),
  /**
   * Telegram chat ids or @channelnames the bot may answer in.
   * Empty means private chats only.
   */
  allowedChats: z.array(z.string()).default([]).volatile(),
  /**
   * Chat id (or @channelname) that gets lifecycle notices such as "Telegram
   * bot enabled". Empty means the private chat of the first allowed user.
   */
  controlChat: z.string().default('').volatile(),
  /**
   * Monotonic value the Restart button writes. Any settings update restarts the
   * runtime, but this field lets the button request a restart even when every
   * other field is unchanged.
   */
  restartRequest: z.number().default(0).volatile(),
  /**
   * Names for Telegram user ids, shown in session titles
   * ("Telegram-<name>-<task>"). A private chat's id is its user's id; group
   * chat ids may be listed too. Unlisted chats use the name Telegram gives
   * them (a user's first name, a group's title). Wins over `userNamesFile`.
   */
  userNames: z.dict(z.string()).default({}).volatile(),
  /**
   * JSON file with more such names, re-read when it changes, so a list kept
   * elsewhere stays the one source. Empty means none.
   */
  userNamesFile: z.string().default('').volatile(),
  /** Key of the id → name object inside `userNamesFile`; empty means the whole file. */
  userNamesKey: z.string().default('').volatile(),
  /** Working directory for Telegram-created DSH sessions. */
  cwd: z.string().default(process.cwd()).volatile(),
  /** Agent preset mounted for Telegram-created sessions when presets exist. */
  agentPreset: z.string().default('standard').volatile(),
  /**
   * Model that new sessions of a chat start on instead of the deployment
   * default, by chat id (a private chat's id is its user's id). Without
   * `reasoningEffort` the model's own default effort applies.
   */
  chatDefaultModels: z.dict(z.object({
    provider: z.string().required(),
    model: z.string().required(),
    reasoningEffort: z.string(),
  })).default({}).volatile(),
  /**
   * Words a chat can send with one tap, by chat id: a button under its message
   * box and a command in its own menu. Other chats see neither.
   */
  chatShortcuts: z.dict(z.array(z.object({
    text: z.string().required(),
    button: z.boolean().default(true),
    command: z.string().pattern(/^[a-z0-9_]{0,32}$/u).default(''),
    description: z.string().default(''),
  }))).default({}).volatile(),
  /**
   * Time zone of the people writing to the bot (IANA name such as
   * `Europe/Berlin`). Each prompt's notice says when the message was sent in
   * this zone, and DSH gets it as the prompt's client zone. Empty means the
   * zone of the DSH process.
   */
  timeZone: z.string().default('').volatile(),
  /** Mirror model reasoning deltas into the session topic. */
  showThinking: z.boolean().default(true).volatile(),
  /** Mirror tool calls into the session topic. */
  showToolCalls: z.boolean().default(true).volatile(),
  /**
   * Also show turns started outside Telegram (Web UI, scheduled tasks, other
   * plugins) in the topic bound to their session.
   */
  mirrorTurns: z.boolean().default(true).volatile(),
  /**
   * Also show the prompts written for a model: those of scheduled tasks and
   * those other agent sessions send this session (`open_session`,
   * `prompt_session`). Off by default; the replies are shown either way. Needs
   * `mirrorTurns`.
   */
  mirrorAgentPrompts: z.boolean().default(false).volatile(),
  /**
   * Telegram messages sent while the session's turn runs: `steer` sends them
   * into that turn (the agent sees them at its next step, like a message typed
   * in the Web UI during a turn); `queue` holds them until the turn ends.
   */
  busyMessages: z.union(['steer', 'queue']).default('steer').volatile(),
  /**
   * How voice messages, audio files and round video messages are turned into
   * text: `dsh` uses the DSH speech-to-text service (decoded with ffmpeg),
   * `command` runs `transcribeCommand`, `off` passes only the file.
   */
  transcriber: z.union(['dsh', 'command', 'off']).default('dsh').volatile(),
  /** Language hint for the DSH speech-to-text service; empty uses its setting. */
  transcribeLanguage: z.string().default('').volatile(),
  /**
   * Program and arguments for `transcriber: command`, run without a shell.
   * `{file}` is replaced by the recording's path (appended when absent); the
   * transcript is read from stdout.
   */
  transcribeCommand: z.array(z.string()).default([]).volatile(),
  /** ffmpeg program used to decode recordings for the DSH service. */
  ffmpegPath: z.string().default('ffmpeg').volatile(),
})


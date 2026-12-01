/** Host runtime: Telegram polling, topic routing and the DSH session bridge. */
import { randomUUID } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import https from 'node:https'
import { tmpdir } from 'node:os'
import { basename, extname, isAbsolute, join, resolve } from 'node:path'
import {
  BOT_COMMANDS,
  BOT_COMMANDS_RU,
  FORWARD_BATCH_MS,
  MAX_TELEGRAM_TEXT,
  OUTBOX_DIR,
  POLL_TIMEOUT_SECONDS,
  POST_SOURCE_KIND,
  RESTART_DEBOUNCE_MS,
  RETRY_DELAY_MS,
  STATUS_DIR,
  name,
} from './constants.js'
import {
  answerSegments,
  appendAccessMode,
  attachToWorkspace,
  claimSession,
  controllerOf,
  createAgentBoards,
  createModelCatalog,
  createPrincipalTagger,
  createSession,
  createSpool,
  cutSilent,
  defaultModelOf,
  effortChoices,
  effortName,
  findModel,
  hasPendingInput,
  isGoneModel,
  isInterjection,
  listWorkspaces,
  messageAnswer,
  modelName,
  pickedSelection,
  readLive,
  recentAssistantTexts,
  recordMessage,
  resolveAgent,
  runProgram,
  sameSelection,
  selectSessionModel,
  senderSession,
  sessionModelOf,
  sessionsInWorkspace,
  storedTitle,
  subagentLabel,
  subagentsText,
  transcribe,
  transcriptNote,
  turnAnswer,
  unarchive,
} from '@soffits/dsh-plugin-sdk/channel'
import { classifyError } from './errors.js'
import {
  clipHtml,
  clipPreview,
  compactToolValue,
  fitAnswerText,
  htmlToPlain,
  isAllThread,
  isTelegramParseError,
  localImagePaths,
  normalizeCommand,
  parseToolArguments,
  routeMessage,
  wrapThinkingLines,
  splitAnswerText,
  telegramToPlain,
  toTelegramMarkdown,
  toolArg,
} from './formatting.js'
import { admitText, promptRequestId } from './admission.js'
import { STEER_REACTION, busyMode, clearTelegramInbox, steerPrompt } from './steer.js'
import { forgetWithdrawn, noteHandedOver, restoreLost } from './handover.js'
import { postPrincipal, telegramUserPrincipal } from './sender.js'
import { clientTimeZone, formatTelegramDate, resolveTimeZone } from './clock.js'
import { loadState, STATE_PATH } from './state.js'
import { createUpdateAdmission } from './update-ledger.js'
import { publishStatus } from './status.js'
import { deliveredToTopic, isAutoCommandTopic, isPlaceholderTitle, isTopicGone, plannedTitle, resolveSendTarget, sessionTitleOf, topicNameOf, topicTargetFor, uploadMethod } from './topics.js'
import { spokenMediaOf } from './voice.js'
import { createStickerLibrary, describeSticker, STICKER_PREVIEW_DIR } from './stickers.js'
import { composePrompt, describeForward, DOWNLOAD_LIMIT_BYTES, downloadableFile, isForwarded, messageBody, repliedMessage, replyReference } from './message-context.js'
import { createSentLog } from './sent-log.js'
import { MEDIA_FILE_NAME, MEDIA_MIME_TYPE, createLumigram, createLumigramStore, createPgpCli, groupedFingerprint, imageSize, mediaDetails, sasCancelText } from './lumigram.js'
import { ACTION_PREFIX, actionKeyboard, checkActions, createActionStore, outcomeKeyboard, parseActionData, pressEvent } from './actions.js'
import { catalogKey, modelByKey, pageOf, providerByKey } from './models.js'
import {
  allowedChatsOf,
  allowedUsersOf,
  controlChatOf,
  chatAllowed,
  isEnabled,
  messageOf,
  sleep,
  tokenRefOf,
  userAllowed,
} from './utils.js'

/**
 * Mount the settings namespace and the small Telegram runtime.
 * @param ctx - Host plugin context.
 * @param config - live plugin configuration.
 */
export function apply(ctx, config) {
  /** Active runtime lifetime, if polling is running. */
  let lifetime
  /** Bot identity from getMe, when connected. */
  let me
  /** When the current runtime started, in milliseconds. */
  let startedAt = 0
  /** Pending debounced restart. */
  let restartTimer
  /** Whether a restart is currently stopping or starting. */
  let restarting = false
  /** A restart requested while another was in flight. */
  let restartQueued = false
  /** Retry timer for a missing or not-yet-ready credential. */
  let startRetryTimer
  /** Coalesces concurrent start requests into one poller. */
  let startInFlight
  /** Invalidates a start that was overtaken by stop/restart. */
  let startEpoch = 0
  /** Durable chat → session mapping. */
  let state = { version: 2, sessions: {}, threads: {}, updateLedger: {}, updateOffset: 0, topicNames: {}, directChats: {}, directTopics: {}, goalPanels: {}, pickedModels: {} }
  /** Serializes state-file writes. */
  let stateWrite = Promise.resolve()
  /** Diagnostic counter for topic creation attempts. */
  let createTopicSeq = 0
  /** Per-chat live bridge state. */
  const chats = new Map()
  /** Per-chat token buckets for outbound Bot API traffic. */
  const outboundStates = new Map()
  /** Agent API calls use this lifetime; the bot polling lifetime is separate. */
  const bridgeAbort = new AbortController()
  /** True once state.json has been read; Host event listeners need a synchronous lookup. */
  let stateLoaded = false
  /** Resolves after the mapping file has been read. */
  const stateReady = loadState().then((loaded) => { state = loaded })
    .catch((error) => warn(`state load failed: ${messageOf(error)}`))
    .finally(() => {
      stateLoaded = true
      state.directChats ??= {}
      state.directTopics ??= {}
      // Private-chat topics are addressed by their thread id. Drop direct-topic
      // ids cached by older versions, which could point at a service message.
      let cleaned = false
      for (const key of Object.keys(state.directTopics)) {
        const chatId = key.slice(0, key.lastIndexOf(':'))
        if (state.directChats[chatId] !== true) continue
        delete state.directTopics[key]
        cleaned = true
      }
      if (cleaned) void persistState()
      // Earlier versions renamed topics after their session title, so a stored
      // title is the best known name of an existing topic.
      state.topicNames ??= {}
      for (const record of Object.values(state.sessions)) {
        if (typeof record?.chatId !== 'number' || typeof record.threadId !== 'number') continue
        const key = `${record.chatId}:${record.threadId}`
        if (state.topicNames[key] === undefined && typeof record.title === 'string' && record.title.trim().length > 0) {
          state.topicNames[key] = record.title.trim()
        }
      }
    })
  /** Ids of legacy follow-up messages the bridge submitted from Telegram. */
  const telegramMessageIds = new Set()
  // Telegram senders and prompt context by `<chatId>:<messageId>`, kept from routing until the
  // prompt is handed to DSH (a topic binding or the queue may come between).
  const promptSenders = new Map()
  const principals = createPrincipalTagger()
  let reportedTimeZoneError
  /** Lumigram's encrypted chats: per-chat keys and modes (src/lumigram.js). */
  const lumigramStore = createLumigramStore({ onError: (error) => reportError('lumigram', error) })
  const lumigramReady = lumigramStore.load()
  /** The engine for the configured program and key files, made again when they change. */
  let lumigramEngine
  /** Decrypted messages, with the line that tells the agent how they arrived. */
  const lumigramMarks = new WeakMap()

  /**
   * The encrypted-chat engine, or undefined while `lumigramProgram` or
   * `lumigramKeyFile` is not set.
   */
  function lumigramOf() {
    const program = String(readLive(config.lumigramProgram, '') ?? '').trim()
    const secretKeyFile = String(readLive(config.lumigramKeyFile, '') ?? '').trim()
    const passphraseFile = String(readLive(config.lumigramPassphraseFile, '') ?? '').trim()
    if (program.length === 0 || secretKeyFile.length === 0) return undefined
    const id = [program, secretKeyFile, passphraseFile].join('\n')
    if (lumigramEngine?.id !== id) {
      lumigramEngine = {
        id,
        engine: createLumigram({ cli: createPgpCli({ program, secretKeyFile, passphraseFile }), store: lumigramStore, botId: () => me?.id }),
      }
    }
    return lumigramEngine.engine
  }

  /** Whether what the bot sends to this chat must leave encrypted. */
  function encryptsChat(chatId) {
    return lumigramOf()?.encrypts(chatId) === true
  }

  /**
   * Persist the chat → session mapping atomically.
   * @returns the queued write.
   */
  function persistState() {
    stateWrite = stateWrite.then(async () => {
      await mkdir(STATUS_DIR, { recursive: true })
      const temporary = `${STATE_PATH}.${process.pid}.tmp`
      await writeFile(temporary, JSON.stringify(state, null, 2) + '\n', { mode: 0o600 })
      await rename(temporary, STATE_PATH)
    }).catch((error) => warn(`state write failed: ${messageOf(error)}`))
    return stateWrite
  }

  /**
   * Resolve one chat's transient bridge state.
   * @param chatId - Telegram chat id.
   * @returns the chat state.
   */
  async function chatFor(chatId, threadId) {
    await stateReady
    return chatForLoaded(chatId, threadId)
  }

  /**
   * Find the topic currently bound to a session, without waiting.
   * @param sessionId - DSH session id.
   * @returns the topic's chat state, or undefined when no topic shows it.
   */
  function chatForSession(sessionId) {
    if (!stateLoaded || typeof sessionId !== 'string') return undefined
    const record = state.sessions[sessionId]
    if (record === undefined || typeof record.chatId !== 'number' || typeof record.threadId !== 'number') return undefined
    if (state.threads[`${record.chatId}:${record.threadId}`] !== sessionId) return undefined
    return chatForLoaded(record.chatId, record.threadId)
  }

  /**
   * Resolve one topic's transient bridge state after state.json is loaded.
   * @param chatId - Telegram chat id.
   * @param threadId - topic thread.
   * @returns the chat state.
   */
  function chatForLoaded(chatId, threadId) {
    const key = `${chatId}:${threadId ?? 0}`
    let chat = chats.get(key)
    if (chat === undefined) {
      const boundSession = state.threads[key]
      chat = {
        key,
        chatId,
        threadId,
        sessionId: boundSession,
        cwd: boundSession === undefined ? undefined : state.sessions[boundSession]?.cwd,
        permission: boundSession === undefined ? undefined : state.sessions[boundSession]?.permission,
        busy: false,
        done: true,
        turnSource: undefined,
        awaitingTurn: false,
        pendingPrompts: [],
        turnEpoch: 0,
        activeTurn: undefined,
        pendingTurn: undefined,
        queuedGoalTurn: undefined,
        finalizing: false,
        adopting: false,
        goalPanelEdit: Promise.resolve(),
        goalPanelPinCleared: false,
        text: '',
        textSeparator: false,
        lastText: '',
        answerFlushing: false,
        lastTextDeltaAt: 0,
        messageId: null,
        editTimer: null,
        thinkingText: '',
        thinkingShown: 0,
        thinkingMessageId: null,
        thinkingTimer: null,
        thinkingLastText: '',
        tools: [],
        toolMessageId: null,
        toolEpoch: 0,
        toolEdit: Promise.resolve(),
        thinkingEdit: Promise.resolve(),
        toolTimer: null,
        toolLastText: '',
        typingTimer: null,
        typingInFlight: false,
        boundAgent: undefined,
        questionAgent: undefined,
      }
      chats.set(key, chat)
    }
    return chat
  }

  /**
   * Bind one session to a Telegram topic.
   * @param chat - chat bridge state.
   * @param sessionId - DSH session id.
   * @param title - display title.
   */
  async function bindSession(chat, sessionId, title, cwd) {
    chat.sessionId = sessionId
    if (typeof cwd === 'string' && cwd.length > 0) chat.cwd = cwd
    state.threads[chat.key] = sessionId
    state.sessions[sessionId] = {
      sessionId,
      chatId: chat.chatId,
      threadId: chat.threadId,
      title: title ?? state.sessions[sessionId]?.title ?? '',
      ...(state.sessions[sessionId]?.titleLocked === true ? { titleLocked: true } : {}),
      ...(typeof state.sessions[sessionId]?.titlePerson === 'string' ? { titlePerson: state.sessions[sessionId].titlePerson } : {}),
      ...(chat.cwd === undefined ? {} : { cwd: chat.cwd }),
      ...(chat.permission === undefined ? {} : { permission: chat.permission }),
      updatedAt: Date.now(),
    }
    await persistState()
  }

  /** @returns the configured session working directory. */
  function cwdOf() {
    const configured = readLive(config.cwd, process.cwd())
    return typeof configured === 'string' && configured.length > 0 ? resolve(configured) : process.cwd()
  }

  /** @returns the default Workspace path, or the configured fallback cwd. */
  function defaultWorkspaceCwd() {
    try {
      const workspaces = ctx.get('workspaceRegistry')?.list() ?? []
      const preferred = workspaces.find((entry) => basename(entry.path) === 'default-workspace') ?? workspaces[0]
      if (typeof preferred?.path === 'string' && preferred.path.length > 0) return preferred.path
    } catch {
      // Fall through to the agent default.
    }
    return cwdOf()
  }

  /** @returns the configured preset name, or undefined. */
  function presetOf() {
    const preset = readLive(config.agentPreset, '')
    return typeof preset === 'string' && preset.trim().length > 0 ? preset.trim() : undefined
  }

  /** The Web model picker's catalog, read through the session controller. */
  const modelCatalog = createModelCatalog(ctx)

  /**
   * Read the model a topic's session runs now. The live agent owns it
   * (fallback switches, Web UI picks and restores all land there), so the
   * bot never keeps its own copy.
   * @param chat - chat bridge state.
   * @returns the session's selection, or the deployment default.
   */
  async function currentModel(chat) {
    return await sessionModelOf(ctx, chat.sessionId) ?? defaultModelOf(ctx)
  }

  /** @returns the label for the provider's own default effort. */
  function defaultEffortLabel() {
    return tr('Default', 'По умолчанию')
  }

  /**
   * Pick a distinct emoji for the tool currently being called.
   * @param name - tool name.
   * @returns a short visual marker.
   */
  function toolEmoji(name) {
    const tool = String(name ?? '').toLowerCase()
    if (tool.includes('bash') || tool.includes('shell') || tool.includes('pwsh')) return '💻'
    if (tool.includes('read') && !tool.includes('read_image')) return '📖'
    if (tool.includes('write') || tool.includes('edit')) return '✍️'
    if (tool.includes('read_image')) return '🖼️'
    if (tool.includes('web_fetch') || tool.includes('web_search')) return '🌐'
    if (tool.includes('grep') || tool.includes('glob') || tool.includes('search')) return '🔎'
    if (tool.includes('subagent') || tool.includes('agent')) return '🤖'
    if (tool.includes('workflow')) return '🔄'
    if (tool.includes('ask_user') || tool.includes('question')) return '💬'
    if (tool.includes('todo')) return '📋'
    if (tool.includes('goal')) return '🎯'
    if (tool.includes('schedule')) return '⏰'
    if (tool.includes('job')) return '🧵'
    if (tool.includes('present')) return '🎁'
    if (tool.includes('skill')) return '🧩'
    if (tool.includes('send_message')) return '✉️'
    if (tool.includes('working_directory')) return '📁'
    return '🔧'
  }

  /**
   * Format one tool call as a compact Telegram HTML line.
   * @param tool - tool name and streamed JSON arguments.
   * @returns HTML for the rolling tool message.
   */
  function formatToolCall(tool) {
    const name = String(tool.name || 'tool')
    const args = parseToolArguments(tool.args)
    let detail
    if (args !== undefined) {
      switch (name) {
        case 'bash':
        case 'shell':
          detail = toolArg(args, 'command', 'cmd', 'input')
          break
        case 'read':
        case 'read_image':
          detail = toolArg(args, 'path', 'file_path', 'filename')
          break
        case 'write': {
          const path = toolArg(args, 'path', 'file_path')
          const content = toolArg(args, 'content', 'text')
          detail = `${path ?? ''}${typeof content === 'string' ? ` · ${content.length} chars` : ''}`
          break
        }
        case 'edit': {
          const path = toolArg(args, 'path', 'file_path')
          detail = path === undefined ? undefined : `${path}`
          break
        }
        case 'glob': {
          const pattern = toolArg(args, 'pattern')
          const path = toolArg(args, 'path')
          detail = pattern === undefined ? path : `${pattern}${path === undefined ? '' : ` in ${path}`}`
          break
        }
        case 'grep': {
          const pattern = toolArg(args, 'pattern')
          const path = toolArg(args, 'path', 'include')
          detail = pattern === undefined ? path : `${pattern}${path === undefined ? '' : ` in ${path}`}`
          break
        }
        case 'web_search':
        case 'free_search':
          detail = toolArg(args, 'query')
          break
        case 'web_fetch':
          detail = toolArg(args, 'url')
          break
        case 'ask_user_question': {
          const questions = toolArg(args, 'questions')
          detail = Array.isArray(questions) && questions[0] !== undefined ? questions[0].question : undefined
          break
        }
        case 'subagent':
          detail = toolArg(args, 'description', 'prompt', 'label')
          break
        case 'workflow':
          detail = toolArg(args, 'name', 'description')
          break
        case 'todo_write': {
          const todos = toolArg(args, 'todos')
          detail = Array.isArray(todos) ? `${todos.length} item${todos.length === 1 ? '' : 's'}` : undefined
          break
        }
        case 'create_goal':
        case 'update_goal':
          detail = toolArg(args, 'objective')
          break
        case 'schedule_create':
        case 'schedule_update':
          detail = toolArg(args, 'title', 'prompt')
          break
        case 'present': {
          const files = toolArg(args, 'files')
          detail = Array.isArray(files) ? `${files.length} file${files.length === 1 ? '' : 's'}` : undefined
          break
        }
        case 'send_message':
          detail = toolArg(args, 'message', 'text')
          break
        case 'working_directory':
          detail = toolArg(args, 'path')
          break
        default:
          detail = Object.entries(args).slice(0, 3).map(([key, value]) => `${key}=${compactToolValue(value)}`).join(' · ')
      }
    }
    if (detail === undefined || detail === null || String(detail).trim().length === 0) {
      const raw = String(tool.args ?? '').replace(/[{}\[\]"]/gu, '').replace(/\s+/gu, ' ').trim()
      detail = raw
    }
    if (detail === undefined || String(detail).trim().length === 0) return `${toolEmoji(name)} <b>${escapeHtml(name)}</b>`
    const compact = String(detail)
      .replace(/\s+/gu, ' ')
      .replace(/^cd\s+(?:"[^"]+"|'[^']+'|\S+)\s*(?=&&|;|\|\||$)/u, '[workspace] ')
      .trim()
    // Three mobile lines: command text starts on the header line, then two
    // continuation lines. Extra detail is cut to keep the phone layout compact.
    const first = compact.slice(0, 25)
    const second = compact.slice(25, 58)
    const third = compact.slice(58, 91)
    return `${toolEmoji(name)} <b>${escapeHtml(name)}:</b> <code>${escapeHtml(first)}</code>${second.length === 0 ? '' : `\n<code>${escapeHtml(second)}</code>`}${third.length === 0 ? '' : `\n<code>${escapeHtml(third)}</code>`}`
  }

  /**
   * Persist the permission preset on the session record. The model is not
   * stored: the session itself records it.
   * @param chat - chat bridge state.
   */
  async function persistPermission(chat) {
    if (typeof chat.sessionId !== 'string') return
    const record = state.sessions[chat.sessionId]
    if (record === undefined) return
    if (chat.permission !== undefined) record.permission = chat.permission
    await persistState()
  }

  /** @returns the current permission preset for one chat. */
  function currentPermission(chat) {
    const service = ctx.get('permissionPresets')
    if (service !== undefined && typeof chat.sessionId === 'string') {
      const agent = ctx.get('agents')?.get(chat.sessionId)
      if (agent !== undefined) {
        try {
          return service.current(agent.session)
        } catch {
          // Fall through to the stored value.
        }
      }
    }
    return chat.permission ?? service?.defaultPreset ?? 'workspace-write'
  }

  /**
   * Append permission knob events when the preset service is remote-only.
   * @param chat - chat bridge state.
   * @param agent - live agent.
   * @param name - preset name.
   * @returns whether the fallback applied.
   */
  function applyPermissionFallback(chat, agent, name) {
    try {
      if (!appendAccessMode(agent.session, name)) return false
      chat.permission = name
      return true
    } catch (error) {
      warn(`permission fallback failed: ${messageOf(error)}`)
      return false
    }
  }

  /**
   * Record the session's own permission preset for the topic menu.
   * The session owns its access mode: it is changed in the Web UI or with the
   * topic's mode picker, and a copy cached here must never be written back,
   * or every Telegram turn would undo a change made elsewhere.
   * @param chat - chat bridge state.
   * @param agent - live agent.
   */
  async function syncPermission(chat, agent) {
    const service = ctx.get('permissionPresets')
    if (service === undefined) return
    try {
      const current = typeof service.current === 'function'
        ? service.current(agent.session)
        : chat.permission ?? service.defaultPreset
      if (current === undefined || current === chat.permission) return
      chat.permission = current
      await persistPermission(chat)
    } catch (error) {
      warn(`permission read failed: ${messageOf(error)}`)
    }
  }

  /** @returns a compact token count, e.g. 1M or 12.3k. */
  function formatTokens(value) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return '?'
    if (value >= 1_000_000) return `${Math.round(value / 100_000) / 10}M`
    if (value >= 1000) return `${Math.round(value / 100) / 10}k`
    return String(value)
  }

  /**
   * Read context capacity and last request usage for one chat.
   * @param chat - chat bridge state.
   * @returns display summary.
   */
  async function contextSummary(chat) {
    const current = await currentModel(chat)
    let windowSize
    try {
      const info = current === undefined ? undefined : await ctx.get('llm')?.resolveModel(current.provider, current.model)
      windowSize = info?.context?.contextWindow
    } catch {
      // Capacity is optional.
    }
    if (windowSize === undefined) windowSize = 1_000_000
    let used
    let inputTokens
    let cacheRead
    if (typeof chat.sessionId === 'string') {
      try {
        const surface = await ctx.get('sessionQuery')?.readSurface(chat.sessionId)
        const events = surface?.events ?? []
        for (let index = events.length - 1; index >= 0; index -= 1) {
          const event = events[index]
          if (event?.type !== 'assistant/message') continue
          const usage = event.data?.usage ?? event.data?.message?.usage
          if (usage !== undefined) {
            inputTokens = usage.inputTokens
            cacheRead = usage.cacheReadTokens
            used = (usage.inputTokens ?? 0) + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0)
            break
          }
        }
      } catch {
        // Usage is optional.
      }
    }
    return { windowSize, used, inputTokens, cacheRead }
  }

  const logger = ctx.logger
  const info = (message) => logger?.info?.(`[telegram] ${message}`)
  const warn = (message) => logger?.warn?.(`[telegram] ${message}`)

  /**
   * Record one background failure. Diagnostics must never take the runtime down.
   * @param scope - short operation label.
   * @param error - failure.
   */
  function reportError(scope, error) {
    const detail = messageOf(error)
    const kind = classifyError(error)
    warn(`${scope} [${kind}]: ${detail}`)
    void publishStatus({
      lastError: { scope, kind, detail, at: new Date().toISOString() },
      lastErrorKind: kind,
      lastErrorScope: scope,
    })
  }

  /**
   * Run a fire-and-forget task with a rejection boundary.
   * @param scope - short operation label.
   * @param task - task factory.
   */
  function fireAndForget(scope, task) {
    Promise.resolve().then(task).catch((error) => reportError(scope, error))
  }

  /** @returns the configured bot language, defaulting to English. */
  function botLanguage() {
    return readLive(config.language, 'en') === 'ru' ? 'ru' : 'en'
  }

  /**
   * Pick a string for the configured bot language.
   * @param en - English text.
   * @param ru - Russian text.
   * @returns the selected text.
   */
  function tr(en, ru) {
    return botLanguage() === 'ru' ? ru : en
  }

  /**
   * Resolve the token from the credential seam, then the process environment.
   * @returns the current token, or undefined when none is configured.
   */
  async function resolveToken() {
    const ref = tokenRefOf(config)
    const credentials = ctx.get('credentials')
    if (credentials !== undefined) {
      const resolved = await credentials.resolve(ref)
      if (resolved !== undefined && resolved.value.length > 0) return resolved.value
    }
    const ambient = process.env[ref]
    return ambient !== undefined && ambient.length > 0 ? ambient : undefined
  }

  /**
   * Per-chat adaptive token bucket. Four quick writes are allowed as a burst;
   * sustained traffic is paced, and a 429 tightens the bucket further.
   * @param chatId - target chat.
   * @param signal - request lifetime.
   */
  async function paceOutbound(chatId, signal) {
    const key = String(chatId)
    let state = outboundStates.get(key)
    if (state === undefined) {
      state = { tokens: 10, capacity: 10, intervalMs: 50, minDelayMs: 20, updatedAt: Date.now(), tail: Promise.resolve(), successes: 0 }
      outboundStates.set(key, state)
    }
    const previous = state.tail
    let release
    state.tail = new Promise((resolve) => { release = resolve })
    await previous
    try {
      const now = Date.now()
      state.tokens = Math.min(state.capacity, state.tokens + (now - state.updatedAt) / state.intervalMs)
      state.updatedAt = now
      let wait = state.minDelayMs
      if (state.tokens < 1) {
        wait = Math.max(state.minDelayMs, Math.ceil((1 - state.tokens) * state.intervalMs))
        state.tokens = 0
      } else {
        state.tokens -= 1
      }
      await sleep(wait, signal)
      state.updatedAt = Date.now()
    } finally {
      release()
    }
  }

  /**
   * Tighten one chat's bucket after Telegram asks us to slow down.
   * @param chatId - target chat.
   * @param retryAfter - Telegram retry_after seconds, when present.
   */
  function noteRateLimit(chatId, retryAfter) {
    const key = String(chatId)
    if (Number.isFinite(retryAfter)) {
      floodUntil.set(key, Math.max(floodUntil.get(key) ?? 0, Date.now() + Math.max(1, retryAfter) * FLOOD_SECOND_MS))
    }
    const state = outboundStates.get(key)
    if (state === undefined) return
    state.tokens = 0
    state.updatedAt = Date.now()
    state.intervalMs = Math.min(5000, Math.max(20, Math.ceil((retryAfter ?? 1) * 1000)))
    state.capacity = Math.min(state.capacity, 2)
    state.successes = 0
    void publishStatus({ lastRateLimit: { chatId, retryAfter: retryAfter ?? 1, at: Date.now() } })
  }

  /**
   * Recover a chat's bucket after successful calls. A single 429 must slow the
   * topic down temporarily, not leave every later edit at retry_after spacing.
   * @param chatId - chat that answered successfully.
   */
  function noteOutboundSuccess(chatId) {
    const state = outboundStates.get(String(chatId))
    if (state === undefined) return
    if (state.intervalMs <= 50 && state.capacity >= 10) return
    state.successes = (state.successes ?? 0) + 1
    if (state.successes < 2) return
    state.successes = 0
    state.intervalMs = Math.max(50, Math.floor(state.intervalMs / 2))
    state.capacity = Math.min(10, state.capacity + 2)
  }

  /** One second of a Telegram retry_after; tests shrink it. */
  const FLOOD_SECOND_MS = process.env.NODE_ENV === 'test' ? 10 : 1000
  /** Per chat: when Telegram's flood control for it ends (epoch ms). */
  const floodUntil = new Map()

  /**
   * How long one call may keep waiting out Telegram's flood control. A new
   * message or file is something the reader would otherwise never get, so it
   * waits for as long as Telegram asks within a generous bound; edits and the
   * rest only update what is already there; "typing…" is not worth a wait.
   * @param method - Bot API method.
   * @returns the total wait allowed, in ms.
   */
  function floodPatienceMs(method) {
    if (method === 'sendChatAction') return 0
    if (/^(send|copy|forward)/u.test(method)) return 15 * 60 * FLOOD_SECOND_MS
    return 3 * 60 * FLOOD_SECOND_MS
  }

  /**
   * Wait until the chat's flood control is over before calling Telegram
   * again, since calls made during it fail and extend it.
   * @param chatId - target chat.
   * @param method - Bot API method.
   * @param signal - request lifetime.
   */
  async function waitOutFlood(chatId, method, signal) {
    const remaining = (floodUntil.get(String(chatId)) ?? 0) - Date.now()
    if (remaining <= 0) return
    if (remaining > floodPatienceMs(method)) {
      const error = new Error(`Too Many Requests: the chat is under flood control for ${Math.ceil(remaining / FLOOD_SECOND_MS)} s more`)
      error.telegram = true
      throw error
    }
    await sleep(remaining, signal)
  }

  /**
   * Call one Bot API method. In a chat whose replies are encrypted
   * (Lumigram), content leaves only encrypted: see `callEncrypted`.
   * @param method - Bot API method.
   * @param payload - JSON body.
   * @param signal - runtime lifetime.
   * @param timeoutMs - socket inactivity bound.
   * @param encoded - a prepared upload body (`{ body, contentType, sealed }`).
   * @returns the method result.
   */
  async function call(method, payload, signal, timeoutMs = 30_000, encoded) {
    const chatId = payload !== null && typeof payload === 'object' && method !== 'getUpdates' ? payload.chat_id : undefined
    if (chatId !== undefined && lumigramOf() !== undefined) {
      await lumigramReady
      if (encryptsChat(chatId)) return callEncrypted(method, payload, signal, timeoutMs, encoded)
    }
    return callTelegram(method, payload, signal, timeoutMs, encoded)
  }

  /** Bot API methods that carry nothing a person wrote or the agent said. */
  const CONTENT_FREE_METHODS = new Set([
    'sendChatAction', 'deleteMessage', 'deleteMessages', 'setMessageReaction', 'answerCallbackQuery',
    'editMessageReplyMarkup', 'pinChatMessage', 'unpinChatMessage', 'unpinAllChatMessages', 'getChat',
    'getFile', 'deleteForumTopic', 'closeForumTopic', 'reopenForumTopic',
    // A topic's name is the one the person typed (/rename); topics the bot creates get a plain name below.
    'editForumTopic',
  ])

  /**
   * One Bot API call into a chat whose replies are encrypted, the way
   * Lumigram sends: text as one OpenPGP message, or as one encrypted file when
   * it doesn't fit; files and stickers as encrypted media; formatting dropped.
   * Anything else that carries content is refused rather than sent plain.
   * @returns the method result, as the plain call would return it.
   */
  async function callEncrypted(method, payload, signal, timeoutMs, encoded) {
    const lumigram = lumigramOf()
    const chatId = payload.chat_id
    if (encoded !== undefined) {
      if (encoded.sealed === true) return callTelegram(method, payload, signal, timeoutMs, encoded)
      throw new Error(`${method} was not sent: this chat is encrypted`)
    }
    if (CONTENT_FREE_METHODS.has(method)) return callTelegram(method, payload, signal, timeoutMs)
    if (method === 'createForumTopic') {
      return callTelegram(method, { ...payload, name: `🔒 ${tr('Session', 'Сессия')}` }, signal, timeoutMs)
    }
    const target = {
      ...(payload.message_thread_id === undefined ? {} : { message_thread_id: payload.message_thread_id }),
      ...(payload.direct_messages_topic_id === undefined ? {} : { direct_messages_topic_id: payload.direct_messages_topic_id }),
    }
    const extra = {
      ...(payload.disable_notification === undefined ? {} : { disable_notification: payload.disable_notification }),
      ...(payload.reply_parameters === undefined ? {} : { reply_parameters: payload.reply_parameters }),
      ...(payload.reply_markup === undefined ? {} : { reply_markup: payload.reply_markup }),
    }
    if (method === 'sendMessage' || method === 'editMessageText') {
      const sealed = await lumigram.sealText(chatId, telegramToPlain(payload.text, payload.parse_mode).trimEnd())
      if (sealed.armored === undefined) {
        // Lumigram never splits a text: one that doesn't fit one message is one encrypted file.
        if (method === 'editMessageText') throw new Error('Bad Request: MESSAGE_TOO_LONG (an encrypted edit must fit one message)')
        await sendPendingKey(chatId, target, signal)
        return postFile('sendDocument', chatId, target, 'document', { name: MEDIA_FILE_NAME, data: sealed.file }, signal, { extra, contentType: MEDIA_MIME_TYPE, sealed: true })
      }
      if (method === 'sendMessage') await sendPendingKey(chatId, target, signal)
      const { text: _text, parse_mode: _mode, entities: _entities, link_preview_options: _preview, ...rest } = payload
      return callTelegram(method, { ...rest, text: sealed.armored, link_preview_options: { is_disabled: true } }, signal, timeoutMs)
    }
    if (method === 'sendSticker') {
      // Lumigram shows an encrypted sticker from the file itself; Telegram stickers are 512 px on their long side.
      const info = await callTelegram('getFile', { file_id: payload.sticker }, signal)
      const data = await downloadTelegramFile(payload.sticker, signal)
      const extension = extname(String(info?.file_path ?? '')).toLowerCase() || '.webp'
      const details = {
        kind: 'sticker',
        mimeType: extension === '.tgs' ? 'application/x-tgsticker' : extension === '.webm' ? 'video/webm' : 'image/webp',
        ...(imageSize(data) ?? { width: 512, height: 512 }),
      }
      const file = await lumigram.sealFile(chatId, { name: `sticker${extension}`, data, details })
      await sendPendingKey(chatId, target, signal)
      return postFile('sendDocument', chatId, target, 'document', { name: MEDIA_FILE_NAME, data: file }, signal, { extra, contentType: MEDIA_MIME_TYPE, sealed: true })
    }
    throw new Error(`${method} was not sent: this chat is encrypted`)
  }

  /**
   * Our key message, sent before the first message encrypted with a key of
   * ours the chat has not had yet (it gained its post-quantum part).
   */
  async function sendPendingKey(chatId, target, signal) {
    const text = await lumigramOf().pendingKeyMessage(chatId, tr)
    if (text !== undefined) await callTelegram('sendMessage', { chat_id: chatId, ...target, text, link_preview_options: { is_disabled: true } }, signal)
  }

  /**
   * Call one Bot API method as it is. Errors carry Telegram's description,
   * never the token or the request URL.
   * @param method - Bot API method.
   * @param payload - JSON body.
   * @param signal - runtime lifetime.
   * @returns the method result.
   */
  async function callTelegram(method, payload, signal, timeoutMs = 30_000, encoded) {
    const token = await resolveToken()
    if (token === undefined) throw new Error('TELEGRAM_BOT_TOKEN is not configured')
    if (process.env.NODE_ENV !== 'test' && payload !== null && typeof payload === 'object' && payload.chat_id !== undefined && method !== 'getUpdates') {
      await paceOutbound(payload.chat_id, signal)
    }
    // `encoded` carries a prepared body (a file upload); `payload` then only
    // names the chat for pacing.
    let body = encoded?.body ?? JSON.stringify(payload)
    const contentType = encoded?.contentType ?? 'application/json'
    // Mirror Hermes' Telegram fallback: try the normal IPv4 path first, then
    // the Bot API seed IPv4 literals with Host/SNI kept on api.telegram.org.
    // Some networks blackhole one family or one anycast path for long polls
    // while short requests still succeed.
    const targets = [undefined, '149.154.166.110', '149.154.167.220']
    let lastError
    let floodWaitedMs = 0
    const chatId = payload !== null && typeof payload === 'object' && method !== 'getUpdates' ? payload.chat_id : undefined
    // Creating a topic is not idempotent: a timeout after Telegram committed
    // the topic must not be retried on another IP (that creates duplicates).
    const singleShot = method === 'createForumTopic'
    for (let attempt = 0; attempt < targets.length + 4; attempt += 1) {
      const target = targets[attempt % targets.length]
      if (chatId !== undefined) await waitOutFlood(chatId, method, signal)
      try {
        const result = await requestOnce(target, token, method, body, signal, timeoutMs, contentType)
        noteSent(method, payload, result)
        if (method !== 'getUpdates' && payload !== null && typeof payload === 'object' && payload.chat_id !== undefined) {
          noteOutboundSuccess(payload.chat_id)
        }
        return result
      } catch (error) {
        lastError = error
        if (signal.aborted) throw error
        if (error?.telegram === true) {
          // Edits are addressed by message id; a rejected thread id must not
          // hide the answer. Retry the same edit without the topic field.
          if (!encoded && /message thread not found/i.test(messageOf(error))
            && payload !== null && typeof payload === 'object'
            && typeof payload.message_thread_id === 'number'
            && ['editMessageText', 'editMessageCaption', 'editMessageReplyMarkup'].includes(method)) {
            const { message_thread_id: _thread, ...rest } = payload
            payload = rest
            body = JSON.stringify(payload)
            continue
          }
          // Bot API 10.0 moved private-chat topics from message_thread_id to
          // direct_messages_topic_id. Retry once with the direct-message field
          // when Telegram reports a missing thread.
          if (!encoded && /message thread not found/i.test(messageOf(error))
            && payload !== null && typeof payload === 'object'
            && typeof payload.message_thread_id === 'number'
            && typeof payload.direct_messages_topic_id !== 'number'
            && ['sendMessage', 'sendPhoto', 'sendDocument', 'sendSticker'].includes(method)) {
            payload = {
              ...payload,
              direct_messages_topic_id: payload.message_thread_id,
            }
            delete payload.message_thread_id
            body = JSON.stringify(payload)
            continue
          }
          if (payload !== null && typeof payload === 'object' && payload.chat_id !== undefined) {
            noteRateLimit(payload.chat_id, error.retryAfter)
            // Any call into a deleted topic means its binding is dead for good.
            // Not "typing…": Bot API 10 can reject its thread id for a live
            // private-chat topic, and the action is cosmetic.
            if (isTopicGone(error.message) && method !== 'sendChatAction') forgetGoneTopic(payload.chat_id, payload.message_thread_id ?? payload.direct_messages_topic_id, method)
          }
          // Flood control says when to send again: wait it out (waitOutFlood
          // at the top of the loop) instead of dropping the message. The wait
          // is not a failed route, so it does not use up an attempt.
          if (Number.isFinite(error.retryAfter)) {
            const waitMs = (Math.max(1, error.retryAfter) + 1) * FLOOD_SECOND_MS
            if (floodWaitedMs + waitMs <= floodPatienceMs(method)) {
              floodWaitedMs += waitMs
              attempt -= 1
              continue
            }
          }
          throw error
        }
        if (singleShot) throw error
      }
    }
    throw lastError ?? new Error(`Telegram ${method} failed`)
  }

  /**
   * Tell the subagent cards about a message the bot sent, so a card that is
   * no longer the newest message of its topic moves below it.
   * @param method - Bot API method.
   * @param payload - request fields (chat and topic).
   * @param result - Bot API result.
   */
  function noteSent(method, payload, result) {
    if (!/^(send|copy|forward)/u.test(method) || method === 'sendChatAction' || payload === null || typeof payload !== 'object') return
    const chatId = payload.chat_id
    if (typeof chatId !== 'number' && typeof chatId !== 'string') return
    const messages = (Array.isArray(result) ? result : [result]).filter((message) => Number.isSafeInteger(message?.message_id))
    if (messages.length === 0) return
    let threadId = Number.isSafeInteger(payload.message_thread_id) ? payload.message_thread_id : undefined
    if (threadId === undefined && Number.isSafeInteger(payload.direct_messages_topic_id)) {
      const prefix = `${chatId}:`
      const key = Object.keys(state.directTopics ?? {}).find((candidate) => candidate.startsWith(prefix) && state.directTopics[candidate] === payload.direct_messages_topic_id)
      if (key !== undefined) threadId = Number(key.slice(prefix.length))
    }
    const topicKey = `${chatId}:${threadId ?? 0}`
    // Never let the card bookkeeping fail the send that just succeeded.
    try {
      for (const message of messages) agentBoards.noteMessage(topicKey, message.message_id)
    } catch (error) {
      reportError('subagent status', error)
    }
  }

  /**
   * One HTTPS Bot API request, optionally pinned to an IPv4 literal.
   * @param target - IPv4 literal, or undefined for the normal hostname.
   * @param token - bot token.
   * @param method - Bot API method.
   * @param body - serialized JSON body.
   * @param signal - runtime lifetime.
   * @param timeoutMs - socket inactivity bound.
   * @returns the Bot API result.
   */
  function requestOnce(target, token, method, body, signal, timeoutMs, contentType = 'application/json') {
    return new Promise((resolve, reject) => {
      const options = {
        host: target ?? 'api.telegram.org',
        port: 443,
        path: `/bot${token}/${method}`,
        method: 'POST',
        family: 4,
        servername: 'api.telegram.org',
        headers: {
          host: 'api.telegram.org',
          'content-type': contentType,
          'content-length': Buffer.byteLength(body),
        },
        timeout: timeoutMs,
        agent: false,
      }
      const request = https.request(options, (response) => {
        let data = ''
        response.setEncoding('utf8')
        response.on('data', (chunk) => {
          data += chunk
          if (data.length > 2_000_000) request.destroy(new Error('Telegram response too large'))
        })
        response.on('end', () => {
          let parsed
          try {
            parsed = JSON.parse(data)
          } catch {
            reject(new Error(`Telegram ${method} returned non-JSON HTTP ${response.statusCode}`))
            return
          }
          if (parsed?.ok !== true) {
            const error = new Error(parsed?.description ?? `Telegram API HTTP ${response.statusCode}`)
            error.telegram = true
            if (typeof parsed?.parameters?.retry_after === 'number') {
              error.retryAfter = parsed.parameters.retry_after
            }
            reject(error)
            return
          }
          resolve(parsed.result)
        })
      })
      const abort = () => request.destroy(new Error('Telegram request aborted'))
      signal.addEventListener('abort', abort, { once: true })
      const finish = (fn) => (value) => {
        signal.removeEventListener('abort', abort)
        fn(value)
      }
      request.on('timeout', () => request.destroy(new Error(`Telegram ${method} timed out`)))
      request.on('error', finish(reject))
      request.on('close', () => signal.removeEventListener('abort', abort))
      request.end(body)
    })
  }

  /**
   * Publish the command menu so Telegram clients show hints while typing `/`.
   * @param signal - runtime lifetime.
   */
  async function publishCommands(signal) {
    const language = botLanguage()
    const commands = [
      ...(language === 'ru' ? BOT_COMMANDS_RU : BOT_COMMANDS),
      ...(lumigramOf() === undefined ? [] : [{ command: 'pgp', description: tr('Encrypted messages (Lumigram): status, safety code', 'Шифрование (Lumigram): статус, код безопасности') }]),
    ]
    try {
      await call('setMyCommands', { commands, scope: { type: 'default' } }, signal, 15_000)
      if (language === 'ru') {
        await call('setMyCommands', { commands, scope: { type: 'default' }, language_code: 'ru' }, signal, 15_000)
      } else {
        await call('deleteMyCommands', { scope: { type: 'default' }, language_code: 'ru' }, signal, 15_000).catch(() => {})
      }
      await publishStatus({ commands: 'published', commandsLanguage: language })
    } catch (error) {
      if (!signal.aborted) warn(`setMyCommands failed: ${messageOf(error)}`)
      await publishStatus({ commands: 'failed', detail: messageOf(error) })
    }
  }

  /** Remember that a private chat uses Bot API 10 direct-message topics. */
  function rememberDirectChat(chatId) {
    state.directChats ??= {}
    if (state.directChats[String(chatId)] === true) return
    state.directChats[String(chatId)] = true
    void persistState()
  }

  /**
   * Remember a direct-message topic id for a chat that is not a private bot
   * chat (for example a channel direct-messages chat). Private-chat topics are
   * always addressed by their thread id.
   */
  function rememberDirectTopic(chatId, threadId, directTopicId) {
    if (typeof threadId !== 'number' || typeof directTopicId !== 'number') return
    if (state.directChats?.[String(chatId)] === true) return
    state.directTopics ??= {}
    const key = `${String(chatId)}:${threadId}`
    if (state.directTopics[key] === directTopicId) return
    state.directTopics[key] = directTopicId
    void persistState()
  }

  /** Learn the canonical direct-message topic id from a sent message. */
  function rememberDeliveredTopic(chatId, threadId, delivered) {
    const directTopicId = delivered?.direct_messages_topic?.topic_id
    if (typeof directTopicId === 'number') rememberDirectTopic(chatId, threadId, directTopicId)
  }

  /** Infer a thread id when an update omits message_thread_id. */
  function inferredTopicId(message) {
    const direct = message?.direct_messages_topic?.topic_id
    if (typeof direct === 'number') return direct
    // The topic-creation service message carries the real thread id. Its plain
    // message_id is the service message id, not a topic id, and must not be
    // used: doing so used to route replies into All.
    const root = message?.reply_to_message
    if (root?.forum_topic_created !== undefined && Number.isSafeInteger(root.message_thread_id)) {
      return root.message_thread_id
    }
    return undefined
  }

  /** Outbound topic fields for send methods (DM topics vs forum topics). */
  function topicTarget(chatId, threadId) {
    return topicTargetFor(state.directChats, state.directTopics, chatId, threadId)
  }

  /**
   * Topic fields for sendChatAction. The Bot API accepts only
   * `message_thread_id` here, so direct-message topics fall back to a
   * chat-level action when Telegram rejects the thread.
   */
  function actionTarget(threadId) {
    return threadId === undefined || threadId === null || threadId === 0 || threadId === 1
      ? {}
      : { message_thread_id: threadId }
  }

  /**
   * Send a plain-text message.
   * @param chatId - target chat.
   * @param text - body.
   * @param signal - request lifetime.
   * @param threadId - topic thread.
   * @param extra - more sendMessage fields, such as `disable_notification`.
   * @returns the Bot API result, or undefined.
   */
  async function sendPlain(chatId, text, signal, threadId, extra = {}) {
    try {
      return await call('sendMessage', {
        chat_id: chatId,
        ...topicTarget(chatId, threadId),
        ...extra,
        text,
      }, signal)
    } catch (error) {
      if (!signal.aborted) warn(`sendMessage failed: ${messageOf(error)}`)
      return undefined
    }
  }

  /**
   * Send one HTML message without a keyboard.
   * @param chatId - target chat.
   * @param text - HTML body.
   * @param signal - request lifetime.
   * @param threadId - topic thread.
   * @returns the Bot API result, or undefined.
   */
  async function send(chatId, text, signal, threadId) {
    return sendKeyboard(chatId, threadId, text, [], signal)
  }

  /**
   * Edit one plain-text message.
   * @param chatId - target chat.
   * @param messageId - message to edit.
   * @param text - new body.
   * @param signal - request lifetime.
   * @param threadId - topic thread.
   * @returns true when the edit succeeded.
   */
  async function editPlain(chatId, messageId, text, signal, threadId) {
    try {
      await call('editMessageText', {
        chat_id: chatId,
        message_id: messageId,
        ...(threadId === undefined || threadId === 0 ? {} : { message_thread_id: threadId }),
        text,
      }, signal)
      return true
    } catch (error) {
      const message = messageOf(error)
      if (!signal.aborted && !/not modified/i.test(message)) warn(`editMessageText failed: ${message}`)
      return /not modified/i.test(message)
    }
  }

  /**
   * Download one Telegram file by id.
   * @param fileId - Telegram file id.
   * @param signal - request lifetime.
   * @returns exact bytes.
   */
  async function downloadTelegramFile(fileId, signal) {
    // A file that arrived encrypted is already here, decrypted (see `openEncrypted`).
    const decrypted = lumigramOf()?.takeFile(fileId)
    if (decrypted !== undefined) return decrypted
    const token = await resolveToken()
    if (token === undefined) throw new Error('TELEGRAM_BOT_TOKEN is not configured')
    const info = await call('getFile', { file_id: fileId }, signal)
    const filePath = info?.file_path
    if (typeof filePath !== 'string' || filePath.length === 0) throw new Error('Telegram returned no file path')
    if (typeof info.file_size === 'number' && info.file_size > 20 * 1024 * 1024) {
      throw new Error('Telegram file is larger than the 20 MB bot download limit')
    }
    return new Promise((resolve, reject) => {
      const request = https.request({
        host: 'api.telegram.org',
        port: 443,
        path: `/file/bot${token}/${filePath}`,
        method: 'GET',
        family: 4,
        timeout: 30_000,
      }, (response) => {
        if (response.statusCode !== 200) {
          response.resume()
          reject(new Error(`Telegram file download returned HTTP ${response.statusCode}`))
          return
        }
        const chunks = []
        let size = 0
        response.on('data', (chunk) => {
          size += chunk.length
          if (size > 20 * 1024 * 1024) {
            request.destroy(new Error('Telegram file is larger than the 20 MB bot download limit'))
            return
          }
          chunks.push(chunk)
        })
        response.on('end', () => resolve(Buffer.concat(chunks)))
        response.on('error', reject)
      })
      const abort = () => request.destroy(new Error('Telegram file download aborted'))
      signal.addEventListener('abort', abort, { once: true })
      request.on('timeout', () => request.destroy(new Error('Telegram file download timed out')))
      request.on('error', reject)
      request.on('close', () => signal.removeEventListener('abort', abort))
      request.end()
    })
  }

  /**
   * Save one spoken recording (voice, audio, round video) as a file and
   * transcribe it. A failed transcription still passes the file, with a note.
   * @param message - Telegram message carrying the recording.
   * @param media - result of spokenMediaOf.
   * @param signal - request lifetime.
   * @returns the file block, the transcript block and the display name.
   */
  async function saveSpokenMedia(message, media, signal) {
    const attachments = ctx.get('attachments')
    const bytes = await downloadTelegramFile(media.file.file_id, signal)
    const attachment = await attachments.saveFile({ data: bytes, name: media.name })
    let path
    try {
      path = attachments.fileHostPath?.(attachment)
    } catch {
      path = undefined
    }
    let scratch
    let outcome
    try {
      // Decoders and commands read a file; use a private copy when the store has no host path.
      if (typeof path !== 'string') {
        scratch = await mkdtemp(join(tmpdir(), 'dsh-telegram-voice-'))
        await writeFile(join(scratch, basename(media.name)), bytes)
      }
      const result = await transcribe({
        mode: readLive(config.transcriber, 'dsh'),
        path: path ?? join(scratch, basename(media.name)),
        language: readLive(config.transcribeLanguage, ''),
        command: readLive(config.transcribeCommand, []),
        ffmpeg: readLive(config.ffmpegPath, 'ffmpeg'),
        speech: ctx.get('speechToText'),
        signal,
      })
      outcome = { path, ...result }
    } catch (error) {
      if (signal.aborted) throw error
      warn(`${media.kind} ${media.name} not transcribed: ${messageOf(error)}`)
      outcome = { path, error: messageOf(error) }
    } finally {
      if (scratch !== undefined) await rm(scratch, { recursive: true, force: true })
    }
    return {
      block: { type: 'file', attachment },
      note: { type: 'text', text: transcriptNote(media, outcome, 'Telegram') },
      name: media.name,
    }
  }

  /** Stickers seen or loaded from sets, with the agent's meaning notes. */
  const stickerLibrary = createStickerLibrary({ onError: (error) => reportError('sticker-library', error) })

  /**
   * Image type from the first bytes of a file.
   * @param data - file bytes.
   * @returns `{ mediaType, ext }`, or undefined for other data.
   */
  function sniffImage(data) {
    if (data.length >= 12 && data.toString('latin1', 0, 4) === 'RIFF' && data.toString('latin1', 8, 12) === 'WEBP') return { mediaType: 'image/webp', ext: '.webp' }
    if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return { mediaType: 'image/jpeg', ext: '.jpg' }
    if (data.length >= 8 && data.toString('latin1', 1, 4) === 'PNG') return { mediaType: 'image/png', ext: '.png' }
    if (data.length >= 6 && data.toString('latin1', 0, 4) === 'GIF8') return { mediaType: 'image/gif', ext: '.gif' }
    return undefined
  }

  /**
   * A still image of a sticker: the sticker itself when static, otherwise
   * Telegram's thumbnail, or the first frame of a video sticker (ffmpeg).
   * Animated (.tgs) stickers without a thumbnail have none. Previews are
   * cached by sticker id.
   * @param entry - sticker library entry.
   * @param signal - request lifetime.
   * @returns `{ data, mediaType, path }`, or undefined.
   */
  async function stickerPreview(entry, signal) {
    const base = join(STICKER_PREVIEW_DIR, entry.id.replace(/[^\w-]/gu, '_'))
    for (const ext of ['.webp', '.jpg', '.png']) {
      try {
        const data = await readFile(base + ext)
        const type = sniffImage(data)
        if (type !== undefined) return { data, mediaType: type.mediaType, path: base + ext }
      } catch {
        // Not cached in this format.
      }
    }
    let data
    if (entry.kind === 'static') data = await downloadTelegramFile(entry.fileId, signal)
    else if (typeof entry.thumbnailId === 'string') data = await downloadTelegramFile(entry.thumbnailId, signal)
    else if (entry.kind === 'video') {
      const video = await downloadTelegramFile(entry.fileId, signal)
      const scratch = await mkdtemp(join(tmpdir(), 'dsh-telegram-sticker-'))
      try {
        await writeFile(join(scratch, 'sticker.webm'), video)
        data = await runProgram([readLive(config.ffmpegPath, 'ffmpeg'), '-nostdin', '-hide_banner', '-loglevel', 'error', '-i', join(scratch, 'sticker.webm'), '-frames:v', '1', '-f', 'image2pipe', '-vcodec', 'png', 'pipe:1'], signal, 30_000)
      } finally {
        await rm(scratch, { recursive: true, force: true })
      }
    }
    if (data === undefined) return undefined
    const type = sniffImage(data)
    if (type === undefined) return undefined
    const path = base + type.ext
    try {
      await mkdir(STICKER_PREVIEW_DIR, { recursive: true, mode: 0o700 })
      await writeFile(path, data, { mode: 0o600 })
    } catch (error) {
      warn(`sticker preview not cached: ${messageOf(error)}`)
    }
    return { data, mediaType: type.mediaType, path }
  }

  /**
   * Add a received sticker to the library and give the agent its picture
   * (when one can be made) and a line naming it, with its saved meaning.
   * @param sticker - Bot API Sticker.
   * @param signal - request lifetime.
   * @returns the image block (or undefined), the note block and a name.
   */
  async function saveSticker(sticker, signal) {
    const [entry] = await stickerLibrary.remember([sticker], { source: 'received' })
    if (entry === undefined) throw new Error('Telegram sticker has no id')
    let block
    let missing = ''
    try {
      const preview = await stickerPreview(entry, signal)
      if (preview !== undefined) {
        const attachment = await ctx.get('attachments').saveImage({ data: preview.data, mediaType: preview.mediaType, name: `sticker-${entry.id}${extname(preview.path)}` })
        block = { type: 'image', attachment }
      } else {
        missing = '; no still image is available for it'
      }
    } catch (error) {
      if (signal.aborted) throw error
      warn(`sticker ${entry.id} preview failed: ${messageOf(error)}`)
      missing = `; its image could not be loaded (${messageOf(error)})`
    }
    const meaning = entry.meaning.length > 0 ? `\nSaved meaning: ${entry.meaning}` : '\nNo meaning saved yet; telegram_sticker can save one.'
    return {
      block,
      note: { type: 'text', text: `[Sticker ${describeSticker(entry)}${missing}]${meaning}` },
      name: `sticker ${entry.id}`,
    }
  }

  /**
   * Save one Telegram attachment and return its DSH content blocks.
   * @param message - Telegram message carrying a photo, document or recording.
   * @param signal - request lifetime.
   * @returns prompt content block, a transcript note for recordings, and the display name.
   */
  async function saveTelegramAttachment(message, signal) {
    const attachments = ctx.get('attachments')
    if (attachments === undefined) throw new Error('DSH attachment store is unavailable')
    const spoken = spokenMediaOf(message)
    if (spoken !== undefined && message.document === undefined && !Array.isArray(message.photo)) return saveSpokenMedia(message, spoken, signal)
    if (message.sticker !== undefined && message.document === undefined && !Array.isArray(message.photo)) return saveSticker(message.sticker, signal)
    const photo = Array.isArray(message.photo) ? message.photo.at(-1) : undefined
    const document = message.document
    const fileId = photo?.file_id ?? document?.file_id
    if (typeof fileId !== 'string') throw new Error('Telegram message has no downloadable file')
    const name = photo !== undefined
      ? `telegram-photo-${message.message_id ?? Date.now()}.jpg`
      : String(document?.file_name ?? `telegram-file-${message.message_id ?? Date.now()}`)
    const mediaType = photo !== undefined ? 'image/jpeg' : String(document?.mime_type ?? '')
    const bytes = await downloadTelegramFile(fileId, signal)
    if (mediaType === 'image/jpeg' || mediaType === 'image/png' || mediaType === 'image/webp' || mediaType === 'image/gif') {
      const attachment = await attachments.saveImage({ data: bytes, mediaType, name })
      return { block: { type: 'image', attachment }, name }
    }
    const attachment = await attachments.saveFile({ data: bytes, name })
    return { block: { type: 'file', attachment }, name }
  }

  /**
   * Send an assistant answer with Telegram MarkdownV2 formatting.
   * Falls back to plain text when Telegram rejects the entities.
   * @param chatId - target chat.
   * @param text - raw Markdown answer.
   * @param signal - request lifetime.
   * @param threadId - topic thread.
   * @param options - `format`: `markdown` (default; converted to MarkdownV2),
   *   `html` (Telegram HTML, sent as is) or `plain`; `extra`: more
   *   sendMessage fields, such as `disable_notification`.
   * @returns the Bot API result, or undefined.
   */
  async function sendAnswer(chatId, text, signal, threadId, { format = 'markdown', extra = {} } = {}) {
    if (format === 'plain') return sendPlain(chatId, text, signal, threadId, extra)
    const html = format === 'html'
    try {
      return await call('sendMessage', {
        chat_id: chatId,
        ...topicTarget(chatId, threadId),
        ...extra,
        text: html ? text : toTelegramMarkdown(text),
        parse_mode: html ? 'HTML' : 'MarkdownV2',
      }, signal)
    } catch (error) {
      const detail = messageOf(error)
      if (!isTelegramParseError(detail)) throw error
      if (!signal.aborted) warn(`${html ? 'HTML' : 'MarkdownV2'} send failed, falling back to plain text: ${detail}`)
      await publishStatus({ lastFormatFallback: detail })
      return sendPlain(chatId, text, signal, threadId, extra)
    }
  }

  /**
   * Edit an assistant answer with Telegram MarkdownV2 formatting.
   * @param chatId - target chat.
   * @param messageId - message to edit.
   * @param text - raw Markdown answer.
   * @param signal - request lifetime.
   * @param threadId - topic thread.
   * @returns true when the message was edited.
   */
  async function editAnswer(chatId, messageId, text, signal, threadId) {
    const body = toTelegramMarkdown(text)
    try {
      await call('editMessageText', {
        chat_id: chatId,
        message_id: messageId,
        ...(threadId === undefined || threadId === 0 ? {} : { message_thread_id: threadId }),
        text: body,
        parse_mode: 'MarkdownV2',
      }, signal)
      return true
    } catch (error) {
      const detail = messageOf(error)
      if (/not modified/i.test(detail)) return true
      if (!isTelegramParseError(detail)) throw error
      if (!signal.aborted) {
        warn(`MarkdownV2 edit failed, falling back to plain text: ${detail}`)
        await publishStatus({ lastFormatFallback: detail })
      }
      return editPlain(chatId, messageId, text, signal, threadId)
    }
  }

  /**
   * Send one Markdown-formatted message with an inline keyboard.
   * @param chatId - target chat.
   * @param threadId - topic thread.
   * @param text - raw Markdown body.
   * @param keyboard - inline keyboard rows.
   * @param signal - request lifetime.
   * @returns the Bot API result, or undefined.
   */
  async function sendKeyboardMarkdown(chatId, threadId, text, keyboard, signal) {
    const body = toTelegramMarkdown(text)
    try {
      return await call('sendMessage', {
        chat_id: chatId,
        ...topicTarget(chatId, threadId),
        text: body,
        parse_mode: 'MarkdownV2',
        reply_markup: { inline_keyboard: keyboard },
      }, signal)
    } catch (error) {
      const detail = messageOf(error)
      if (!isTelegramParseError(detail)) throw error
      if (!signal.aborted) {
        warn(`MarkdownV2 keyboard send failed, falling back: ${detail}`)
        await publishStatus({ lastFormatFallback: detail })
      }
      return call('sendMessage', {
        chat_id: chatId,
        ...topicTarget(chatId, threadId),
        text,
        reply_markup: { inline_keyboard: keyboard },
      }, signal).catch(() => undefined)
    }
  }

  /**
   * Edit one Markdown-formatted message and replace its keyboard.
   * @param chatId - target chat.
   * @param threadId - topic thread.
   * @param messageId - message to edit.
   * @param text - raw Markdown body.
   * @param keyboard - inline keyboard rows.
   * @param signal - request lifetime.
   * @returns true when the edit succeeded.
   */
  async function editKeyboardMarkdown(chatId, threadId, messageId, text, keyboard, signal) {
    const body = toTelegramMarkdown(text)
    try {
      await call('editMessageText', {
        chat_id: chatId,
        message_id: messageId,
        ...(threadId === undefined || threadId === 0 ? {} : { message_thread_id: threadId }),
        text: body,
        parse_mode: 'MarkdownV2',
        reply_markup: { inline_keyboard: keyboard },
      }, signal)
      return true
    } catch (error) {
      const detail = messageOf(error)
      if (/not modified/i.test(detail)) return true
      if (!isTelegramParseError(detail)) throw error
      if (!signal.aborted) {
        warn(`MarkdownV2 keyboard edit failed, falling back: ${detail}`)
        await publishStatus({ lastFormatFallback: detail })
      }
      try {
        await call('editMessageText', {
          chat_id: chatId,
          message_id: messageId,
          ...(threadId === undefined || threadId === 0 ? {} : { message_thread_id: threadId }),
          text,
          reply_markup: { inline_keyboard: keyboard },
        }, signal)
        return true
      } catch {
        return false
      }
    }
  }

  /**
   * Render a Markdown main menu, editing the previous one when possible.
   * @param chatId - target chat.
   * @param threadId - topic thread.
   * @param messageId - panel message to edit.
   * @param text - raw Markdown body.
   * @param keyboard - inline keyboard rows.
   * @param signal - request lifetime.
   * @returns resolves after the send/edit.
   */
  async function renderMenuMarkdown(chatId, threadId, messageId, text, keyboard, signal) {
    if (messageId !== undefined && await editKeyboardMarkdown(chatId, threadId, messageId, text, keyboard, signal)) return
    await sendKeyboardMarkdown(chatId, threadId, text, keyboard, signal)
  }

  /**
   * Render the streaming buffer for Telegram.
   * @param chat - chat bridge state.
   * @returns a bounded message body.
   */
  function renderChat(chat) {
    const { text } = cutSilent(chat.text, { streaming: true })
    if (text.length === 0) return ''
    return fitAnswerText(text)
  }

  /** Pending inline approval prompts keyed by short callback id. */
  const pendingApprovals = new Map()
  /** Pending structured user questions keyed by short callback id. */
  const pendingQuestions = new Map()
  /** In-flight topic opens keyed by chat and DSH session. */
  const openingTopics = new Map()
  /** Short workspace codes for callback_data (Telegram limit is 64 bytes). */
  const workspaceCodes = new Map()
  let workspaceCodeSeq = 0

  /**
   * Resolve one pending approval and update its prompt in place.
   * @param id - short approval id.
   * @param outcome - approval outcome.
   * @returns whether a pending request was settled.
   */
  function settleApproval(id, outcome) {
    const pending = pendingApprovals.get(id)
    if (pending === undefined) return false
    pendingApprovals.delete(id)
    pending.signal?.removeEventListener('abort', pending.onAbort)
    pending.resolve(outcome)
    const label = outcome === 'allowed-once'
      ? tr('✅ Allowed', '✅ Разрешено')
      : outcome === 'rejected'
        ? tr('❌ Denied', '❌ Отклонено')
        : tr('⏹ Request cancelled', '⏹ Запрос отменён')
    void editKeyboard(
      pending.chatId,
      pending.threadId,
      pending.messageId,
      `${label}\n\n<b>${escapeHtml(pending.toolName)}</b>`,
      [],
      bridgeAbort.signal,
    )
    return true
  }

  /**
   * Ask the Telegram user to approve one tool call.
   * @param agent - requesting agent.
   * @param chat - chat bridge state.
   * @param req - approval request.
   * @param next - downstream answerer chain.
   * @returns approval outcome.
   */
  async function requestApproval(agent, chat, req, next) {
    if (chat.boundAgent !== agent) return next()
    if (req.signal?.aborted) return 'cancelled'
    const id = randomUUID().replaceAll('-', '').slice(0, 10)
    const reason = req.displayReason?.ru
      ?? req.displayReason?.en
      ?? req.reason
      ?? tr('The tool requested approval.', 'Инструмент запросил разрешение.')
    const text =
      `🔐 <b>${tr('Approval required', 'Требуется разрешение')}</b>\n\n` +
      `<b>${tr('Tool', 'Инструмент')}:</b> <code>${escapeHtml(req.toolName)}</code>\n` +
      `<b>${tr('Session', 'Сессия')}:</b> <code>${escapeHtml(String(chat.sessionId))}</code>\n\n` +
      `<blockquote>${escapeHtml(reason)}</blockquote>`
    const result = await sendKeyboard(
      chat.chatId,
      chat.threadId,
      text,
      [[
        { text: tr('❌ Deny', '❌ Отклонить'), callback_data: `a:n:${id}` },
        { text: tr('✅ Allow', '✅ Разрешить'), callback_data: `a:y:${id}` },
      ]],
      bridgeAbort.signal,
    )
    if (result?.message_id === undefined) return 'unavailable'
    const messageId = result.message_id
    return new Promise((resolve) => {
      const onAbort = () => {
        settleApproval(id, 'cancelled')
      }
      const pending = {
        resolve,
        chatId: chat.chatId,
        threadId: chat.threadId,
        messageId,
        toolName: req.toolName,
        signal: req.signal,
        onAbort,
      }
      pendingApprovals.set(id, pending)
      if (req.signal !== undefined) req.signal.addEventListener('abort', onAbort, { once: true })
      if (req.signal?.aborted) onAbort()
    })
  }

  /**
   * Find a pending question batch for one Telegram topic.
   * @param chatId - Telegram chat id.
   * @param threadId - topic thread.
   * @returns the pending batch, if any.
   */
  function pendingQuestionFor(chatId, threadId) {
    for (const pending of pendingQuestions.values()) {
      if (pending.chatId === chatId && pending.threadId === threadId) return pending
    }
    return undefined
  }

  /**
   * Render the current question prompt as raw Markdown.
   * @param pending - in-flight question batch.
   * @returns Markdown body.
   */
  function questionText(pending) {
    const question = pending.questions[pending.index]
    const lines = []
    if (question.header !== undefined) lines.push(`**${question.header}**`)
    if (question.intent?.kind === 'plan-review') lines.push(`**${tr('Plan review', 'Проверка плана')}**`)
    lines.push(question.question)
    if (question.detail !== undefined) {
      const detail = question.detail.length > 3000 ? `${question.detail.slice(0, 2999)}…` : question.detail
      lines.push('', detail)
    }
    // Button labels can't be encrypted: in an encrypted chat the choices are in the text and the buttons are numbers.
    if (encryptsChat(pending.chatId)) {
      for (const [index, option] of (question.options ?? []).slice(0, 8).entries()) lines.push(`${index + 1}. ${option.label}`)
    }
    lines.push('', `_${tr('Question', 'Вопрос')} ${pending.index + 1}/${pending.questions.length}_`)
    if (pending.awaitingCustom) lines.push(`**${tr('Reply to this message with your answer.', 'Ответь на это сообщение своим вариантом.')}**`)
    else if ((question.options ?? []).length === 0) lines.push(`**${tr('Reply to this message with your answer.', 'Ответь на это сообщение своим вариантом.')}**`)
    return lines.join('\n')
  }

  /**
   * Build the inline keyboard for the current question.
   * @param pending - in-flight question batch.
   * @returns keyboard rows.
   */
  function questionKeyboard(pending) {
    const question = pending.questions[pending.index]
    const rows = []
    for (const [index, option] of (question.options ?? []).slice(0, 8).entries()) {
      const mark = pending.selected.has(option.label) ? '✅ ' : ''
      const label = encryptsChat(pending.chatId) ? String(index + 1) : shortLabel(option.label, 50)
      rows.push([{ text: `${mark}${label}`, callback_data: `q:${pending.id}:${index}` }])
    }
    if (question.multiSelect === true) {
      rows.push([{ text: tr('✅ Done', '✅ Готово'), callback_data: `q:${pending.id}:done` }])
    }
    if ((question.options ?? []).length > 0) {
      rows.push([{ text: tr('✍️ Custom answer', '✍️ Свой ответ'), callback_data: `q:${pending.id}:custom` }])
    }
    return rows
  }

  /**
   * Send or update the current question prompt in its topic.
   * @param pending - in-flight question batch.
   * @returns true when Telegram accepted the prompt.
   */
  async function sendQuestionPrompt(pending) {
    const question = pending.questions[pending.index]
    pending.awaitingCustom = (question.options ?? []).length === 0
    const keyboard = pending.awaitingCustom ? [] : questionKeyboard(pending)
    const result = await sendKeyboardMarkdown(
      pending.chatId,
      pending.threadId,
      questionText(pending),
      keyboard,
      pending.signal,
    )
    if (result?.message_id === undefined) return false
    pending.messageId = result.message_id
    return true
  }

  /**
   * Finish a question batch and resolve the DSH request.
   * @param pending - completed batch.
   */
  function finishQuestions(pending) {
    if (!pendingQuestions.delete(pending.id)) return
    pending.signal?.removeEventListener('abort', pending.onAbort)
    pending.resolve({ answers: pending.answers })
    fireAndForget('question-ui', () => editKeyboardMarkdown(
      pending.chatId,
      pending.threadId,
      pending.messageId,
      `✅ **${tr('Answer recorded', 'Ответ принят')}**`,
      [],
      bridgeAbort.signal,
    ))
  }

  /**
   * Record one answer and advance to the next question.
   * @param pending - in-flight batch.
   * @param selected - selected option labels.
   * @param custom - optional free-text answer.
   * @param signal - request lifetime.
   */
  async function completeQuestion(pending, selected, custom, signal) {
    if (pending.busy) return
    pending.busy = true
    try {
      const question = pending.questions[pending.index]
      pending.answers.push({
        id: question.id,
        selected,
        ...(custom === undefined || custom.length === 0 ? {} : { custom }),
      })
      const summary = [
        `✅ **${tr('Answer recorded', 'Ответ принят')}**`,
        '',
        question.question,
        ...(selected.length > 0 ? [`${tr('Selected', 'Выбрано')}: ${selected.join(', ')}`] : []),
        ...(custom !== undefined && custom.length > 0 ? [`${tr('Custom', 'Свой ответ')}: ${custom}`] : []),
      ].join('\n')
      await editKeyboardMarkdown(pending.chatId, pending.threadId, pending.messageId, summary, [], signal)
      pending.selected = new Set()
      pending.awaitingCustom = false
      pending.index += 1
      if (pending.index < pending.questions.length) {
        if (!await sendQuestionPrompt(pending)) {
          pendingQuestions.delete(pending.id)
          pending.signal?.removeEventListener('abort', pending.onAbort)
          pending.reject(new Error('Telegram could not display the next question'))
        }
      } else {
        finishQuestions(pending)
      }
    } finally {
      pending.busy = false
    }
  }

  /**
   * Ask the Telegram user one structured question batch.
   * @param agent - requesting agent.
   * @param chat - chat bridge state.
   * @param req - user-questions request.
   * @param next - downstream answerer chain.
   * @returns the structured answer.
   */
  async function requestUserQuestions(agent, chat, req, next) {
    if (chat.boundAgent !== agent || typeof chat.sessionId !== 'string') return next()
    if (pendingQuestionFor(chat.chatId, chat.threadId) !== undefined) return next()
    const signal = req.signal ?? bridgeAbort.signal
    if (signal.aborted) return next()
    const id = randomUUID().replaceAll('-', '').slice(0, 10)
    let resolvePromise
    let rejectPromise
    const promise = new Promise((resolve, reject) => {
      resolvePromise = resolve
      rejectPromise = reject
    })
    const pending = {
      id,
      chatId: chat.chatId,
      threadId: chat.threadId,
      signal,
      questions: Array.isArray(req.questions) ? req.questions : [],
      index: 0,
      answers: [],
      selected: new Set(),
      awaitingCustom: false,
      busy: false,
      messageId: undefined,
      resolve: resolvePromise,
      reject: rejectPromise,
      onAbort: undefined,
    }
    if (pending.questions.length === 0) return next()
    pending.onAbort = () => {
      if (!pendingQuestions.delete(id)) return
      signal.removeEventListener('abort', pending.onAbort)
      rejectPromise(signal.reason ?? new Error('User question cancelled'))
      if (pending.messageId !== undefined) {
        fireAndForget('question-ui', () => editKeyboardMarkdown(
          pending.chatId,
          pending.threadId,
          pending.messageId,
          `⏹ **${tr('Question cancelled', 'Вопрос отменён')}**`,
          [],
          bridgeAbort.signal,
        ))
      }
    }
    signal.addEventListener('abort', pending.onAbort, { once: true })
    pendingQuestions.set(id, pending)
    let sent = false
    try {
      sent = await sendQuestionPrompt(pending)
    } catch (error) {
      if (!signal.aborted) warn(`user question prompt failed: ${messageOf(error)}`)
    }
    if (!sent) {
      pendingQuestions.delete(id)
      signal.removeEventListener('abort', pending.onAbort)
      return next()
    }
    return promise
  }

  /**
   * Handle one callback belonging to a pending user question.
   * @param ref - callback payload after `q:`.
   * @param chatId - Telegram chat id.
   * @param threadId - topic thread.
   * @param signal - request lifetime.
   * @returns true when the callback belonged to a question.
   */
  async function handleQuestionCallback(ref, chatId, threadId, signal) {
    const colon = ref.indexOf(':')
    const id = colon === -1 ? ref : ref.slice(0, colon)
    const action = colon === -1 ? '' : ref.slice(colon + 1)
    const pending = pendingQuestions.get(id)
    if (pending === undefined || pending.chatId !== chatId || pending.threadId !== threadId) {
      await send(chatId, tr('This question is already closed.', 'Этот вопрос уже закрыт.'), signal, threadId)
      return true
    }
    if (pending.busy) return true
    const question = pending.questions[pending.index]
    if (action === 'custom') {
      pending.awaitingCustom = true
      await editKeyboardMarkdown(pending.chatId, pending.threadId, pending.messageId, questionText(pending), [], signal)
      return true
    }
    if (action === 'done') {
      await completeQuestion(pending, [...pending.selected], undefined, signal)
      return true
    }
    const optionIndex = Number.parseInt(action, 10)
    if (!Number.isFinite(optionIndex) || question.options?.[optionIndex] === undefined) return true
    const label = question.options[optionIndex].label
    if (question.multiSelect === true) {
      if (pending.selected.has(label)) pending.selected.delete(label)
      else pending.selected.add(label)
      await editKeyboardMarkdown(pending.chatId, pending.threadId, pending.messageId, questionText(pending), questionKeyboard(pending), signal)
      return true
    }
    await completeQuestion(pending, [label], undefined, signal)
    return true
  }

  /**
   * Consume a free-text answer for the active question in this topic.
   * @param chat - chat bridge state.
   * @param text - user message.
   * @param signal - request lifetime.
   * @returns true when the message was an answer.
   */
  async function consumeQuestionReply(chat, text, signal) {
    const command = normalizeCommand(text.trim().split(/\s+/u)[0])
    if (BOT_COMMANDS.some((entry) => `/${entry.command}` === command)) return false
    const pending = pendingQuestionFor(chat.chatId, chat.threadId)
    if (pending === undefined || !pending.awaitingCustom) return false
    const question = pending.questions[pending.index]
    const selected = question.multiSelect === true ? [...pending.selected] : []
    await completeQuestion(pending, selected, text.trim(), signal)
    return true
  }

  /**
   * Cancel any pending questions in one topic.
   * @param chat - chat bridge state.
   */
  function cancelQuestionsForChat(chat) {
    for (const pending of [...pendingQuestions.values()]) {
      if (pending.chatId !== chat.chatId || pending.threadId !== chat.threadId) continue
      pendingQuestions.delete(pending.id)
      pending.signal?.removeEventListener('abort', pending.onAbort)
      pending.reject(new Error('Question cancelled by /stop'))
      if (pending.messageId !== undefined) {
        fireAndForget('question-ui', () => editKeyboardMarkdown(
          pending.chatId,
          pending.threadId,
          pending.messageId,
          `⏹ **${tr('Question cancelled', 'Вопрос отменён')}**`,
          [],
          bridgeAbort.signal,
        ))
      }
    }
  }

  /**
   * Register stream/error listeners on one live agent.
   * @param agent - agent to observe.
   * @param chat - chat bridge state.
   */
  function attachAgent(agent, chat) {
    if (chat.boundAgent === agent) return
    chat.boundAgent = agent
    // Bring a title from an older form, or with a changed person label, to
    // the current one when the session is used.
    const bound = agent.session === undefined ? undefined : topicOfSession(agent.session.id)
    if (bound !== undefined) {
      fireAndForget('topic-title', () => syncTopicTitle(agent.session, bound.chatId, bound.threadId))
    }
    agent.ctx.on('session/event', (session, event) => {
      try {
        if (chat.boundAgent !== agent || session?.id !== chat.sessionId) return
        if (event.type === 'turn/start') {
          chat.pendingTurn = event.data?.turn
          if (chat.turnSource === 'telegram' && chat.awaitingTurn) {
            chat.activeTurn = chat.pendingTurn
            chat.awaitingTurn = false
          }
          return
        }
        if (event.type === 'user/message' && event.data?.source?.kind === 'goal') {
          adoptGoalTurn(chat, event.data.source)
          return
        }
        if (event.type === 'turn/end') {
          const queued = chat.queuedGoalTurn
          if (queued !== undefined && queued.turn === event.data?.turn && chat.turnSource !== 'goal') {
            queued.ended = true
          }
          if ((chat.turnSource === 'telegram' || chat.turnSource === 'goal')
            && event.data?.turn === chat.activeTurn) {
            // finalizeChat still needs the number (per-turn file and send marks).
            chat.endedTurn = chat.activeTurn
            chat.activeTurn = undefined
            finalizeSafely(chat)
          }
        }
        if (event.type === 'goal/change') {
          // The panel must follow the goal phase immediately, without waiting
          // for the next turn.
          fireAndForget('goal-panel-change', async () => {
            const goals = ctx.get('goals')
            if (goals === undefined) return
            try {
              const view = goals.get(agent)
              if (view === undefined || !goalHasPanel(chat, view.id)) await clearGoalPanel(chat, bridgeAbort.signal)
              else await renderGoalPanel(chat, view, bridgeAbort.signal, 'update-only')
            } catch (error) {
              reportError('goal-panel-change', error)
            }
          })
          return
        }
      } catch (error) {
        reportError('session-event', error)
      }
    })
    agent.ctx.on('agent/assistant-stream', (payload) => {
      try {
        // Turns started elsewhere reach the topic through the Host-wide mirror;
        // goal rounds of a bound session are shown through this listener.
        if (chat.boundAgent !== agent || (chat.turnSource !== 'telegram' && chat.turnSource !== 'goal')) return
        onFrame(chat, payload?.frame)
      } catch (error) {
        reportError('assistant-stream', error)
      }
    })
    agent.ctx.on('agent/error', (payload) => {
      if (chat.boundAgent !== agent || (chat.turnSource !== 'telegram' && chat.turnSource !== 'goal')) return
      fireAndForget('agent-error', () => failChat(chat, payload?.error))
    })
    if (chat.approvalAgent !== agent) {
      chat.approvalAgent = agent
      agent.ctx.on('approval/request', (req, next) => {
        if (chat.boundAgent !== agent || (chat.turnSource !== 'telegram' && chat.turnSource !== 'goal')) return next()
        return Promise.resolve(requestApproval(agent, chat, req, next)).catch((error) => {
          reportError('approval', error)
          return next()
        })
      }, { prepend: true })
    }
    if (chat.questionAgent !== agent) {
      chat.questionAgent = agent
      agent.ctx.on('user-questions/request', (req, next) => {
        if (chat.boundAgent !== agent || (chat.turnSource !== 'telegram' && chat.turnSource !== 'goal')) return next()
        return Promise.resolve(requestUserQuestions(agent, chat, req, next)).catch((error) => {
          reportError('user-questions', error)
          return next()
        })
      }, { prepend: true })
    }
  }

  /**
   * Compose one agent's scoped world on the headless path (no session
   * controller) and attach the Telegram stream. The model is not touched
   * here: DSH registers the `provider` and `model` prompt variables from the
   * step's own model selection.
   * @param agentCtx - unpublished agent scope.
   * @param agent - unpublished agent.
   * @param chat - chat bridge state.
   */
  async function setupAgent(agentCtx, agent, chat) {
    const preset = presetOf()
    const presets = ctx.get('agentPresets')
    if (preset !== undefined && presets !== undefined) {
      try {
        await presets.mount(agentCtx, preset)
      } catch (error) {
        warn(`preset ${preset} not mounted: ${messageOf(error)}`)
      }
    }
    attachAgent(agent, chat)
  }

  /**
   * Agent options for the headless path, read from the deployment default at
   * each access like the Web session controller's, so a session that has not
   * recorded a model follows the current default.
   * @returns live agent options.
   */
  function defaultAgentOptions() {
    return {
      get provider() { return defaultModelOf(ctx)?.provider },
      get model() { return defaultModelOf(ctx)?.model },
      get reasoningEffort() { return defaultModelOf(ctx)?.reasoningEffort },
    }
  }

  /**
   * Make a session the bot just created for a topic its own: give it the
   * topic's title and end its blank state.
   *
   * DSH reuses a "blank" session (one that has never started a turn) for the
   * next New conversation in the Web UI, and only a `turn/start` event ends
   * that state; titles and queued messages do not. A topic session that waits
   * for its first Telegram message would otherwise be handed to whoever clicks
   * New in the Web UI, and their chat would be mirrored into the topic. So the
   * bot runs one empty turn right away: it queues a marker message and rejects
   * it at `agent/pre-step`, before any model request (the same gate DSH uses to
   * stop turns in archived sessions). The turn ends as `blocked` and the marker
   * is never recorded as a message.
   * Call it before the session is bound, so the mirror ignores this turn.
   * @param agent - the new session's agent.
   * @param chat - topic state.
   */
  async function claimForTopic(agent, chat) {
    const session = agent?.session
    if (session !== undefined && typeof chat.threadId === 'number') {
      const service = ctx.get('sessionTitle')
      let current
      try {
        current = service?.get(session)
      } catch {
        current = undefined
      }
      if (service !== undefined && current === undefined) {
        const person = personOf(chat.chatId)
        setSessionTitle(session, sessionTitleOf(person, topicNameFor(chat.chatId, chat.threadId)))
        rememberTitlePerson(session.id, person)
      }
    }
    const claimed = await claimSession(agent, { text: `[This session belongs to the Telegram topic ${chat.threadId}]`, rpcPrefix: 'telegram-claim' })
    if (!claimed) warn(`session ${session?.id ?? agent?.id} cannot run an empty turn; DSH may treat it as blank`)
  }

  /**
   * Create or resume the DSH agent for one Telegram chat. Sessions are created
   * and resumed through the Web session controller, so they are composed the
   * way the Web UI composes them (preset, model-switch notices, the default
   * model); the raw agent registry is the headless fallback.
   * @param chat - chat bridge state.
   * @param options - `model`: selection a newly created session starts with
   *   (`/new` carries the previous session's model); ignored on resume.
   * @returns the live agent.
   */
  /**
   * Move a topic's session off a model the catalog no longer offers (a
   * removed provider or a dropped model: every turn would fail before any
   * request, so no fallback can help). The session goes to the current
   * default, a stale per-topic pick is dropped, and the topic gets one line
   * about it. A model that is merely failing now, or no catalog, changes
   * nothing.
   * @param chat - chat bridge state.
   * @param agent - the session's live agent.
   */
  async function healRoute(chat, agent) {
    try {
      const catalog = await modelCatalog.load()
      const pickKey = `${chat.chatId}:${chat.threadId}`
      if (isGoneModel(catalog, state.pickedModels?.[pickKey])) {
        delete state.pickedModels[pickKey]
        void persistState()
      }
      const current = agent.model?.current?.()
      if (!isGoneModel(catalog, current)) return
      const fallback = defaultModelOf(ctx)
      if (fallback === undefined || isGoneModel(catalog, fallback)) return
      await selectSessionModel(ctx, agent, fallback)
      warn(`${agent.session?.id ?? agent.id} was on ${current.provider}/${current.model}, which is not offered any more; it continues on ${fallback.provider}/${fallback.model}`)
      const name = (selection) => findModel(catalog, selection)?.model.name ?? `${selection.provider}/${selection.model}`
      await send(
        chat.chatId,
        `🤖 ${tr(`${escapeHtml(`${current.provider}/${current.model}`)} is gone; this topic now uses ${escapeHtml(name(fallback))}.`, `${escapeHtml(`${current.provider}/${current.model}`)} больше недоступна; топик теперь использует ${escapeHtml(name(fallback))}.`)}`,
        bridgeAbort.signal,
        chat.threadId,
      )
    } catch (error) {
      warn(`could not check the model of ${agent.session?.id ?? agent.id}: ${messageOf(error)}`)
    }
  }

  async function ensureAgent(chat, options = {}) {
    const agents = ctx.get('agents')
    if (agents === undefined) throw new Error('dsh-agent is not mounted in this profile')
    const controller = controllerOf(ctx)
    const setup = (agentCtx, agent) => setupAgent(agentCtx, agent, chat)
    const targetCwd = chat.cwd
      ?? (typeof chat.sessionId === 'string' ? state.sessions[chat.sessionId]?.cwd : undefined)
      ?? cwdOf()

    if (typeof chat.sessionId === 'string' && chat.sessionId.length > 0) {
      const live = agents.get(chat.sessionId)
      if (live !== undefined) {
        if (typeof live.session?.header?.cwd === 'string') chat.cwd = live.session.header.cwd
        attachAgent(live, chat)
        await syncPermission(chat, live)
        await healRoute(chat, live)
        return live
      }
      try {
        const agent = await resolveAgent(ctx, chat.sessionId, { agentOptions: defaultAgentOptions(), setup })
        if (typeof agent?.session?.header?.cwd === 'string') chat.cwd = agent.session.header.cwd
        attachAgent(agent, chat)
        await syncPermission(chat, agent)
        await healRoute(chat, agent)
        info(`resumed Telegram session ${chat.sessionId}`)
        return agent
      } catch (error) {
        warn(`resume failed for ${chat.sessionId}: ${messageOf(error)}`)
        const failed = chat.sessionId
        chat.sessionId = undefined
        delete state.threads[chat.key]
        if (typeof failed === 'string') delete state.sessions[failed]
        await persistState()
      }
    }

    const agent = await createSession(ctx, { cwd: targetCwd, preset: presetOf(), setup, agentOptions: defaultAgentOptions(), warn })
    const sessionId = agent.session?.id ?? agent.id
    await startModel(agent, options.model)
    await claimForTopic(agent, chat)
    await bindSession(chat, sessionId, '', targetCwd)
    await attachToWorkspace(ctx, sessionId, targetCwd, warn)
    attachAgent(agent, chat)
    await syncPermission(chat, agent)
    info(`created Telegram session ${sessionId}${controller === undefined ? '' : ' via sessionController'}`)
    return agent
  }

  /**
   * Start a new session on a carried-over model. A model equal to the
   * default is left unrecorded, so the session follows the default like a new
   * Web session until its first request; a model the catalog no longer
   * offers is skipped, so the session is not born unable to answer.
   * @param agent - the new session's agent.
   * @param selection - model to start with, or undefined for the default.
   */
  async function startModel(agent, selection) {
    if (selection === undefined || sameSelection(selection, defaultModelOf(ctx))) return
    const catalog = await modelCatalog.load()
    if (catalog !== undefined && findModel(catalog, selection) === undefined) {
      warn(`${selection.provider}/${selection.model} is not offered any more; the new session uses the default model`)
      return
    }
    try {
      agent.model.select(selection)
    } catch (error) {
      warn(`could not start ${agent.session?.id ?? agent.id} on ${selection.provider}/${selection.model}: ${messageOf(error)}`)
    }
  }

  /** Stop a pending stream edit timer. */
  function clearEditTimer(chat) {
    if (chat.editTimer !== null) {
      clearTimeout(chat.editTimer)
      chat.editTimer = null
    }
  }

  /**
   * Throttle one streaming edit.
   * @param chat - chat bridge state.
   */
  function scheduleFlush(chat) {
    if (chat.editTimer !== null || chat.done) return
    const delay = Math.max(0, STREAM_EDIT_MS - (Date.now() - (chat.lastEdit ?? 0)))
    chat.editTimer = setTimeout(() => {
      chat.editTimer = null
      fireAndForget('stream-flush', () => flushChat(chat))
    }, delay)
  }

  /**
   * Publish the current streaming buffer.
   * @param chat - chat bridge state.
   */
  async function flushChat(chat) {
    // A goal round being adopted is still sending its placeholders.
    if (chat.done || chat.adopting) return
    // Encrypted chats get the finished answer only (see `encryptsChat`): each
    // live edit would be a new ciphertext, most of them too large to edit in.
    if (encryptsChat(chat.chatId)) return
    // A mirrored turn has no "Generating" placeholder, and a turn whose reply
    // was split by a message sent into it has none below that message; their
    // first flush sends the answer message.
    if (chat.messageId === null && chat.turnSource !== 'mirror' && !answerSplit(chat)) return
    const raw = renderChat(chat)
    if (raw.length === 0) return
    const next = toTelegramMarkdown(raw)
    if (next === chat.lastText) return
    chat.lastText = next
    chat.lastEdit = Date.now()
    chat.answerFlushing = true
    chat.answerEdit = (chat.answerEdit ?? Promise.resolve()).then(async () => {
      if (chat.done) return
      if (chat.messageId === null) {
        const result = await sendAnswer(chat.chatId, raw, bridgeAbort.signal, chat.threadId)
        if (result?.message_id !== undefined) chat.messageId = result.message_id
        return
      }
      await editAnswer(chat.chatId, chat.messageId, raw, bridgeAbort.signal, chat.threadId)
    }).catch((error) => {
      if (!bridgeAbort.signal.aborted) reportError('stream-edit', error)
    }).finally(() => {
      chat.answerFlushing = false
    })
    await chat.answerEdit
  }

  /**
   * How often "typing…" is renewed; Telegram shows it for about 5 seconds.
   * Tests use a short period, as they skip outbound pacing.
   */
  const TYPING_REFRESH_MS = process.env.NODE_ENV === 'test' ? 100 : 4000
  /** Minimum gap between streaming edits of one answer message. */
  const STREAM_EDIT_MS = 200

  /**
   * Show "typing…" in the topic while its turn runs. Each topic has its own
   * timer; it stops itself as soon as the topic is no longer busy, so a
   * missed stop costs at most one extra refresh.
   * @param chat - topic state.
   */
  function startTyping(chat) {
    if (chat.typingTimer !== null && chat.typingTimer !== undefined) return
    const tick = () => {
      if (!chat.busy || chat.done || lifetime === undefined || bridgeAbort.signal.aborted) {
        stopTyping(chat)
        return
      }
      // A slow or rate-limited call is not stacked with a second one.
      if (chat.typingInFlight === true) return
      chat.typingInFlight = true
      const payload = {
        chat_id: chat.chatId,
        ...actionTarget(chat.threadId),
        action: 'typing',
      }
      call('sendChatAction', payload, bridgeAbort.signal, 10_000)
        .catch(async (error) => {
          if (bridgeAbort.signal.aborted) return
          // Bot API 10 may reject message_thread_id for private-chat topics.
          // Typing is cosmetic; retry at chat level instead of failing the turn.
          if (payload.message_thread_id !== undefined && isTopicGone(messageOf(error))) {
            await call('sendChatAction', { chat_id: chat.chatId, action: 'typing' }, bridgeAbort.signal, 10_000)
              .catch((fallbackError) => {
                if (!bridgeAbort.signal.aborted) warn(`sendChatAction failed: ${messageOf(fallbackError)}`)
              })
            return
          }
          warn(`sendChatAction failed: ${messageOf(error)}`)
        })
        .finally(() => { chat.typingInFlight = false })
    }
    chat.typingTimer = setInterval(tick, TYPING_REFRESH_MS)
    chat.typingTimer.unref?.()
    tick()
  }

  /** Stop renewing "typing…" for one topic. */
  function stopTyping(chat) {
    if (chat.typingTimer !== null && chat.typingTimer !== undefined) clearInterval(chat.typingTimer)
    chat.typingTimer = null
  }

  /** Stop the thinking/tool display timers. */
  function clearAuxTimers(chat) {
    if (chat.thinkingTimer !== null) {
      clearTimeout(chat.thinkingTimer)
      chat.thinkingTimer = null
    }
    if (chat.toolTimer !== null) {
      clearTimeout(chat.toolTimer)
      chat.toolTimer = null
    }
  }

  /** Reset the per-turn reasoning and tool display buffers. */
  function resetAux(chat) {
    clearAuxTimers(chat)
    chat.textSeparator = false
    chat.thinkingText = ''
    chat.thinkingShown = 0
    chat.thinkingLastText = ''
    chat.thinkingMessageId = null
    chat.tools = []
    chat.toolLastText = ''
    chat.toolMessageId = null
  }

  /**
   * Delete one auxiliary message without failing the turn.
   * @param chatId - target chat.
   * @param threadId - topic thread.
   * @param messageId - message to delete.
   */
  async function deleteMessage(chatId, threadId, messageId) {
    if (messageId === null || messageId === undefined) return
    await call('deleteMessage', {
      chat_id: chatId,
      message_id: messageId,
    }, bridgeAbort.signal).catch(() => {})
  }

  /**
   * Publish the current reasoning block as the first message.
   * @param chat - chat bridge state.
   */
  async function flushThinking(chat) {
    return queueAuxEdit(chat, 'thinkingEdit', 'thinking-edit', async () => {
      if (chat.adopting || encryptsChat(chat.chatId)) return
      // The answer message is the important stream. Do not put reasoning edits
      // in front of an answer edit that is waiting on Telegram.
      if (chat.answerFlushing || (chat.editTimer !== null && chat.text.length > 0)) return
      const full = chat.thinkingText.replace(/\r/gu, '')
      if (full.trim().length === 0) return
      if (chat.done) chat.thinkingShown = full.length
      else chat.thinkingShown = Math.min(full.length, chat.thinkingShown + 40)
      const text = full.slice(0, chat.thinkingShown).trim()
      if (text.length === 0) return
      // Header counts as one line; keep at most nine wrapped content lines.
      const bounded = wrapThinkingLines(text, 36, 9).trimEnd()
      const body = `💭 Thinking\n${bounded}`
      if (body === chat.thinkingLastText) return
      chat.thinkingLastText = body
      if (chat.thinkingMessageId === null) {
        const result = await sendPlain(chat.chatId, body, bridgeAbort.signal, chat.threadId)
        if (chat.done) {
          if (result?.message_id !== undefined) await deleteMessage(chat.chatId, chat.threadId, result.message_id)
          return
        }
        chat.thinkingMessageId = result?.message_id ?? null
      } else {
        await editPlain(chat.chatId, chat.thinkingMessageId, body, bridgeAbort.signal, chat.threadId)
      }
      if (!chat.done && chat.thinkingShown < full.length) scheduleThinking(chat)
    })
  }

  /**
   * Add one streamed tool call to the rolling list.
   * @param chat - chat bridge state.
   * @param chunk - tool-call delta or completed block.
   * @returns the tool entry.
   */
  function upsertTool(chat, chunk) {
    const id = String(chunk.id ?? '')
    let tool = chat.tools.find((entry) => entry.id === id)
    if (tool === undefined) {
      tool = { id: id.length > 0 ? id : `tool-${chat.tools.length}`, name: '', args: '' }
      chat.tools.push(tool)
    }
    if (typeof chunk.name === 'string' && chunk.name.length > 0) tool.name = chunk.name
    if (typeof chunk.argumentsDelta === 'string') tool.args += chunk.argumentsDelta
    if (typeof chunk.arguments === 'string') tool.args = chunk.arguments
    if (chat.tools.length > 5) chat.tools = chat.tools.slice(-5)
    return tool
  }

  /**
   * Publish the rolling tool-call list as the second message.
   * @param chat - chat bridge state.
   */
  function queueAuxEdit(chat, field, label, task) {
    chat[field] = chat[field].then(task).catch((error) => reportError(label, error))
    return chat[field]
  }

  async function flushTool(chat) {
    return queueAuxEdit(chat, 'toolEdit', 'tool-edit', async () => {
      if (chat.done || chat.adopting || chat.tools.length === 0 || encryptsChat(chat.chatId)) return
      // Same priority rule as reasoning: a live answer must not queue behind
      // tool display edits.
      if (chat.answerFlushing || (chat.editTimer !== null && chat.text.length > 0)) return
      const epoch = chat.toolEpoch ?? 0
      const lines = chat.tools.slice(-5).map(formatToolCall).join('\n').split('\n')
      if (lines.length > 0) lines[lines.length - 1] = clipHtml(lines.at(-1), 26)
      const body = lines.join('\n')
      if (body === chat.toolLastText) return
      chat.toolLastText = body
      if (chat.toolMessageId === null) {
        const result = await sendKeyboard(chat.chatId, chat.threadId, body, [], bridgeAbort.signal)
        if (chat.done || (chat.toolEpoch ?? 0) !== epoch) {
          if (result?.message_id !== undefined) await deleteMessage(chat.chatId, chat.threadId, result.message_id)
          return
        }
        chat.toolMessageId = result?.message_id ?? null
      } else {
        await editKeyboard(chat.chatId, chat.threadId, chat.toolMessageId, body, [], bridgeAbort.signal)
      }
    })
  }

  /**
   * Throttle the thinking display.
   * @param chat - chat bridge state.
   */
  function scheduleThinking(chat) {
    if (chat.thinkingTimer !== null || chat.done) return
    chat.thinkingTimer = setTimeout(() => {
      chat.thinkingTimer = null
      fireAndForget('thinking-flush', () => flushThinking(chat))
    }, 650)
  }

  /** Coalesce bursts of completed tool calls into one display edit. */
  function scheduleTool(chat) {
    if (chat.toolTimer !== null || chat.done) return
    chat.toolTimer = setTimeout(() => {
      chat.toolTimer = null
      fireAndForget('tool-flush', () => flushTool(chat))
    }, 250)
  }

  /**
   * Consume one assistant stream frame.
   * @param chat - chat bridge state.
   * @param frame - stream frame.
   */
  function onFrame(chat, frame) {
    if (frame === undefined || chat.done || (chat.turnSource !== 'telegram' && chat.turnSource !== 'goal' && chat.turnSource !== 'mirror')) return
    if (frame.type === 'chunk' && frame.chunk?.type === 'block-start' && frame.chunk.blockType === 'reasoning') {
      if (chat.thinkingText.length > 0 && !chat.thinkingText.endsWith('\n')) chat.thinkingText += '\n'
      return
    }
    if (frame.type === 'chunk' && frame.chunk?.type === 'block-start' && frame.chunk.blockType === 'text') {
      chat.textSeparator = chat.text.length > 0
      return
    }
    if (frame.type === 'chunk' && frame.chunk?.type === 'text-delta') {
      const nextText = frame.chunk.text
      chat.lastTextDeltaAt = Date.now()
      // The first text delta starts the edit throttle, so the first visible
      // edit contains a readable chunk instead of a single character.
      if (chat.text.length === 0) chat.lastEdit = Date.now()
      if (chat.textSeparator && chat.text.length > 0 && !/\s$/u.test(chat.text) && !/^\s/u.test(nextText)) {
        chat.text += '\n\n'
      } else if (chat.text.length > 0 && !/\s$/u.test(chat.text) && /[.!?…]$/u.test(chat.text) && /^[A-ZА-ЯЁ]/u.test(nextText)) {
        chat.text += ' '
      }
      chat.textSeparator = false
      chat.text += nextText
      scheduleFlush(chat)
      return
    }
    if (frame.type === 'chunk' && frame.chunk?.type === 'reasoning-delta') {
      if (readLive(config.showThinking, true) !== true) return
      chat.thinkingText += frame.chunk.text
      scheduleThinking(chat)
      return
    }
    if (frame.type === 'chunk' && frame.chunk?.type === 'tool-call-delta') {
      if (readLive(config.showToolCalls, true) !== true) return
      // Tool arguments are only useful once complete; wait for block-end.
      chat.textSeparator = chat.text.length > 0
      return
    }
    if (frame.type === 'chunk' && frame.chunk?.type === 'block-end' && frame.chunk.block?.type === 'tool-call') {
      if (readLive(config.showToolCalls, true) !== true) return
      chat.textSeparator = chat.text.length > 0
      upsertTool(chat, frame.chunk.block)
      scheduleTool(chat)
    }
  }

  /** Finalize one turn and surface a finalization failure instead of hanging. */
  function finalizeSafely(chat) {
    fireAndForget('finalize', async () => {
      try {
        await finalizeChat(chat)
      } catch (error) {
        reportError('finalize', error)
        await failChat(chat, error, true)
      }
    })
  }

  /**
   * Flush the final assistant text into the first answer message and split it.
   * @param chat - chat bridge state.
   */
  async function finalizeChat(chat) {
    if (chat.done) return
    chat.done = true
    // A goal round that starts while this turn is finalized waits for it.
    chat.finalizing = true
    chat.adopting = false
    const source = chat.turnSource
    const turn = chat.activeTurn ?? chat.endedTurn
    chat.endedTurn = undefined
    clearEditTimer(chat)
    clearAuxTimers(chat)
    if (chat.answerEdit !== undefined) await chat.answerEdit.catch(() => {})
    // Take the finished turn out of the chat state before any network wait,
    // so the next turn (from any client) starts with clean buffers.
    let text = chat.text.trim()
    // The durable messages give the answer without the narration written
    // between tool calls, which the stream showed only as a live draft
    // (src/final-text.js). They are also complete when stream frames were
    // missed. The streamed text stays for a turn that left no answer.
    let recorded
    if (source === 'mirror') {
      recorded = (chat.mirrorTexts?.get(turn) ?? []).join('\n\n').trim()
      chat.mirrorTexts?.delete(turn)
    } else {
      recorded = turnAnswer(chat.boundAgent?.session?.log, turn)
    }
    if (recorded.length > 0) text = recorded
    const messageId = chat.messageId
    const thinkingId = chat.thinkingMessageId
    const toolId = chat.toolMessageId
    chat.text = ''
    chat.lastText = ''
    chat.answerFlushing = false
    chat.lastTextDeltaAt = 0
    chat.messageId = null
    resetAux(chat)
    chat.busy = false
    stopTyping(chat)
    chat.turnSource = undefined
    chat.awaitingTurn = false
    chat.activeTurn = undefined
    const deferred = chat.deferredMirrorTurn
    chat.deferredMirrorTurn = undefined
    if (deferred !== undefined) startMirrorTurn(chat, deferred.turn)
    // The final text is already available: remove auxiliary messages now,
    // before spending time on answer edits and sends.
    if (thinkingId !== null) await deleteMessage(chat.chatId, chat.threadId, thinkingId)
    if (toolId !== null) await deleteMessage(chat.chatId, chat.threadId, toolId)
    // A turn started elsewhere that produced no text adds nothing to the topic,
    // and neither does one that already answered with a sticker or file.
    // A final answer ending in the silent marker means "post nothing more".
    const answeredInTopic = typeof turn === 'number' && chat.sentInTurn === turn
    const cut = cutSilent(text)
    const silenced = cut.silent
    text = cut.text
    if (text.length === 0 && (silenced || answeredInTopic)) {
      // An empty answer placeholder would only add noise under the sticker.
      if (messageId !== null) await deleteMessage(chat.chatId, chat.threadId, messageId)
    } else if (text.length > 0 || source !== 'mirror' || messageId !== null) {
      const answer = text.length > 0 ? text : tr('✅ Done.', '✅ Готово.')
      // Lumigram never splits a message: an encrypted answer is one message or one file.
      const encrypted = encryptsChat(chat.chatId)
      const chunks = encrypted ? [answer] : splitAnswerText(answer)
      if (messageId !== null && encrypted) {
        await deleteMessage(chat.chatId, chat.threadId, messageId)
        await sendAnswer(chat.chatId, chunks[0], bridgeAbort.signal, chat.threadId)
      } else if (messageId !== null) {
        const edited = await editAnswer(chat.chatId, messageId, chunks[0], bridgeAbort.signal, chat.threadId)
        if (!edited) await sendAnswer(chat.chatId, chunks[0], bridgeAbort.signal, chat.threadId)
      } else {
        await sendAnswer(chat.chatId, chunks[0], bridgeAbort.signal, chat.threadId)
      }
      for (const chunk of chunks.slice(1)) {
        await sendAnswer(chat.chatId, chunk, bridgeAbort.signal, chat.threadId)
      }
    }
    // Local images in the reply show inline in the Web UI only; upload them.
    const images = localImagePaths(text)
    if (images.length > 0) {
      await forwardFiles(chat, images, { sessionId: chat.sessionId, turn, label: 'reply image', quiet: true })
    }
    if (deferred?.ended === true) finalizeSafely(chat)
    // A turn that started meanwhile keeps the queue; its own end runs it.
    const next = chat.busy ? undefined : chat.pendingPrompts?.shift()
    if (next !== undefined) {
      await runAgent(chat, next.text, bridgeAbort.signal, next.attachments ?? [], next.messageId)
    }
    await publishStatus({ lastOutcome: 'agent-replied' })
    chat.finalizing = false
    const queued = chat.queuedGoalTurn
    chat.queuedGoalTurn = undefined
    if (queued !== undefined && !queued.ended) adoptGoalTurn(chat, queued.source, queued.turn)
  }

  /**
   * Start showing a turn that began outside Telegram in its topic.
   * @param chat - topic state.
   * @param turn - DSH turn number.
   */
  function startMirrorTurn(chat, turn) {
    chat.busy = true
    chat.done = false
    chat.turnSource = 'mirror'
    chat.awaitingTurn = false
    chat.activeTurn = turn
    chat.turnEpoch = (chat.turnEpoch ?? 0) + 1
    chat.toolEpoch = (chat.toolEpoch ?? 0) + 1
    chat.text = ''
    chat.lastText = ''
    chat.messageId = null
    clearEditTimer(chat)
    resetAux(chat)
    // Keep the chain: a mirrored prompt may already be queued on it.
    chat.answerEdit ??= Promise.resolve()
    startTyping(chat)
  }

  /** Whether the shown turn's reply was split by a message sent into it. */
  function answerSplit(chat) {
    return chat.activeTurn !== undefined && chat.splitTurn === chat.activeTurn
  }

  /**
   * Close the reply shown so far, because a message was sent into the turn
   * below it: the reply message keeps the answers given before that message
   * (or goes, when there were none), and the live reply, thinking and tool
   * messages start again under it.
   * @param chat - topic state.
   */
  function splitAnswer(chat) {
    const turn = chat.activeTurn
    let text
    if (chat.turnSource === 'mirror') {
      text = (chat.mirrorTexts?.get(turn) ?? []).join('\n\n').trim()
      chat.mirrorTexts?.set(turn, [])
    } else {
      text = answerSegments(chat.boundAgent?.session?.log, turn).at(-2) ?? ''
    }
    text = cutSilent(text).text
    const messageId = chat.messageId
    const thinkingId = chat.thinkingMessageId
    const toolId = chat.toolMessageId
    chat.splitTurn = turn
    chat.messageId = null
    chat.text = ''
    chat.lastText = ''
    clearEditTimer(chat)
    resetAux(chat)
    chat.toolEpoch = (chat.toolEpoch ?? 0) + 1
    chat.answerEdit = (chat.answerEdit ?? Promise.resolve()).catch(() => {}).then(async () => {
      if (thinkingId !== null) await deleteMessage(chat.chatId, chat.threadId, thinkingId)
      if (toolId !== null) await deleteMessage(chat.chatId, chat.threadId, toolId)
      if (text.length === 0) {
        if (messageId !== null) await deleteMessage(chat.chatId, chat.threadId, messageId)
        return
      }
      const chunks = splitAnswerText(text)
      const edited = messageId !== null && await editAnswer(chat.chatId, messageId, chunks[0], bridgeAbort.signal, chat.threadId)
      if (!edited) await sendAnswer(chat.chatId, chunks[0], bridgeAbort.signal, chat.threadId)
      for (const chunk of chunks.slice(1)) await sendAnswer(chat.chatId, chunk, bridgeAbort.signal, chat.threadId)
    }).catch((error) => reportError('split-answer', error))
  }

  /**
   * The line a mirrored prompt goes under, from its recorded sender.
   * @param principal - the prompt's `source.principal`, if any.
   * @returns the label.
   */
  function mirrorLabel(principal) {
    const session = senderSession(principal)
    if (session === undefined) return tr('🖥 From Web', '🖥 Из Web')
    const short = session.replace(/^session-/, '').slice(0, 8)
    return tr(`🤖 From agent session ${short}`, `🤖 От агента, сессия ${short}`)
  }

  /**
   * Show a user message that reached the session from another client.
   * Messages the bridge itself submitted are skipped, so nothing echoes back.
   * @param chat - topic state.
   * @param message - durable user message.
   */
  function mirrorUserMessage(chat, message, queued = false) {
    const source = message?.source
    // Shown when it entered the session's inbox; DSH records it later.
    if (queued) {
      if (chat.mirroredQueued?.has(message?.id)) return
    } else if (chat.mirroredQueued?.delete(message?.id)) {
      return
    }
    let label
    if (source?.kind === 'user') {
      if (queued ? telegramMessageIds.has(message.id) : telegramMessageIds.delete(message.id)) return
      if (typeof source.rpcId === 'string' && source.rpcId.startsWith('telegram')) return
      // An agent's brief is written for a model, not for the people in the chat.
      if (senderSession(source.principal) !== undefined && readLive(config.mirrorAgentPrompts, false) !== true) return
      label = mirrorLabel(source.principal)
    } else if (source?.kind === 'schedule') {
      label = tr('⏰ Scheduled task', '⏰ Задача по расписанию')
    } else if (source?.kind === 'goal') {
      // Goals started from a topic show through their own panel and round
      // path. A goal started elsewhere gets the same panel; its round prompt is
      // a driver instruction for the model, so it is never posted.
      if (!queued && !goalIsTelegram(chat, source.goalId)) {
        chat.answerEdit = (chat.answerEdit ?? Promise.resolve())
          .then(() => showMirrorGoalPanel(chat))
          .catch((error) => reportError('mirror-goal-panel', error))
      }
      return
    } else {
      // Context injected by plugins (time, runtime notes, replies) is not a
      // message anyone typed.
      return
    }
    const content = Array.isArray(message.content) ? message.content : []
    const text = content.filter((block) => block?.type === 'text').map((block) => block.text).join('\n').trim()
    const files = content.filter((block) => block?.type === 'image' || block?.type === 'file').length
    if (text.length === 0 && files === 0) return
    const body = `${label}:\n${clipPreview(text, 3000)}${files === 0 ? '' : `\n📎 ${files}`}`
    if (queued && typeof message.id === 'string') {
      chat.mirroredQueued ??= new Set()
      chat.mirroredQueued.add(message.id)
      // Ids of queued messages that were withdrawn are never recorded.
      if (chat.mirroredQueued.size > 200) chat.mirroredQueued.delete(chat.mirroredQueued.values().next().value)
    }
    // Queue behind the answer stream so the prompt stays above its answer.
    chat.answerEdit = (chat.answerEdit ?? Promise.resolve())
      .then(() => sendPlain(chat.chatId, body, bridgeAbort.signal, chat.threadId))
      .catch((error) => reportError('mirror-user', error))
  }

  /**
   * Give the agent back the topic's messages that a cut turn took from the
   * inbox but never recorded (see `handover.js`), and tell the sender about
   * one that could not be delivered.
   * @param chat - topic state.
   * @param sessionId - the topic's session.
   * @param reason - the `turn/end` reason.
   */
  function restoreHandedOver(chat, sessionId, reason) {
    const agent = ctx.get('agents')?.get(sessionId)
    if (agent === undefined) return
    const { restored, failed } = restoreLost(chat, agent, reason)
    if (restored.length > 0) {
      // The new turn answers in the topic even with mirroring off.
      chat.steerFollow = true
      warn(`a cut turn dropped ${restored.join(', ')} before the agent saw it; handed back`)
    }
    if (failed.length > 0) {
      warn(`${failed.join(', ')} never reached the agent`)
      fireAndForget('handover-failed', () => sendPlain(chat.chatId, tr('⚠️ A message did not reach the agent. Please send it again.', '⚠️ Сообщение не дошло до агента. Отправь его ещё раз.'), bridgeAbort.signal, chat.threadId))
    }
  }

  /**
   * Mirror turns that started outside Telegram into the session's topic.
   * Telegram-started turns are handled by the per-agent listeners.
   * @param session - session that appended the event.
   * @param event - durable session event.
   */
  function onMirrorEvent(session, event) {
    if (lifetime === undefined) return
    const chat = chatForSession(session?.id)
    if (chat === undefined) return
    // After the turn has ended, so the hand-back is a new turn's input.
    if (event.type === 'turn/end') {
      setImmediate(() => {
        try {
          if (lifetime !== undefined) restoreHandedOver(chat, session.id, event.data?.reason)
        } catch (error) {
          reportError('handover', error)
        }
      })
    }
    // A steered message may open a turn of its own (the previous one ended as
    // it landed); that turn is shown even with mirroring off. Once a turn ends
    // with nothing left in the inbox, every steered message has been taken.
    const follow = readLive(config.mirrorTurns, true) === true || chat.steerFollow === true
    if (event.type === 'turn/end' && chat.steerFollow === true && !hasPendingInput(ctx.get('agents')?.get(session.id))) {
      chat.steerFollow = false
    }
    // A message sent into the turn after it started replying splits the reply:
    // what was answered so far stays above that message, the rest goes below.
    if (event.type === 'assistant/message' && !chat.done && chat.activeTurn !== undefined && event.data?.turn === chat.activeTurn) {
      chat.repliedTurn = chat.activeTurn
    } else if (event.type === 'user/message' && !chat.done && chat.activeTurn !== undefined
      && chat.repliedTurn === chat.activeTurn && isInterjection(event.data)) {
      splitAnswer(chat)
    }
    if (event.type === 'deliverables/presented') {
      // Presented files show in the Web UI; send them to the topic too, for
      // Telegram turns and for mirrored ones.
      if (!follow && chat.turnSource !== 'telegram') return
      const paths = (Array.isArray(event.data?.files) ? event.data.files : [])
        .map((file) => file?.path)
        .filter((path) => typeof path === 'string' && path.length > 0)
      if (paths.length === 0) return
      const options = { sessionId: session.id, turn: event.data?.turn, label: 'present' }
      // Queue behind the topic's other output so messages keep their order.
      chat.answerEdit = (chat.answerEdit ?? Promise.resolve())
        .catch(() => {})
        .then(() => forwardFiles(chat, paths, options))
        .catch((error) => reportError('forward-file', error))
      return
    }
    if (!follow) return
    const turn = event.data?.turn
    // A message from another client shows when it is sent, not when the agent
    // takes it at its next step.
    if (event.type === 'agent/inbox/spliced') {
      for (const message of Array.isArray(event.data?.inserted) ? event.data.inserted : []) mirrorUserMessage(chat, message, true)
      return
    }
    if (event.type === 'user/message') {
      mirrorUserMessage(chat, event.data)
      return
    }
    if (event.type === 'assistant/message') {
      const message = event.data?.message ?? event.data
      const text = messageAnswer(message)
      if (text.length === 0) return
      if (chat.turnSource !== 'mirror' && chat.deferredMirrorTurn?.turn !== turn) return
      chat.mirrorTexts ??= new Map()
      const texts = chat.mirrorTexts.get(turn) ?? []
      texts.push(text)
      chat.mirrorTexts.set(turn, texts)
      return
    }
    if (event.type === 'turn/start') {
      if (!chat.busy) startMirrorTurn(chat, turn)
      // The previous turn is still being finalized: start right after it.
      else if (chat.done) chat.deferredMirrorTurn = { turn, ended: false }
      return
    }
    if (event.type === 'turn/end') {
      if (chat.deferredMirrorTurn?.turn === turn) {
        chat.deferredMirrorTurn.ended = true
        return
      }
      if (chat.turnSource !== 'mirror' || turn !== chat.activeTurn) return
      const reason = event.data?.reason
      const recorded = chat.mirrorTexts?.get(turn) ?? []
      if (reason?.kind === 'error' && recorded.length === 0 && chat.text.trim().length === 0) {
        chat.mirrorTexts?.delete(turn)
        fireAndForget('mirror-error', () => failChat(chat, new Error(reason.error?.message ?? 'turn failed')))
        return
      }
      finalizeSafely(chat)
    }
  }

  /**
   * Report one agent failure into the chat.
   * @param chat - chat bridge state.
   * @param error - failure.
   */
  async function failChat(chat, error, force = false) {
    if (chat.done && !force) return
    chat.done = true
    chat.busy = false
    chat.finalizing = false
    chat.adopting = false
    chat.queuedGoalTurn = undefined
    stopTyping(chat)
    chat.turnSource = undefined
    chat.awaitingTurn = false
    chat.activeTurn = undefined
    chat.pendingPrompts = []
    clearEditTimer(chat)
    clearAuxTimers(chat)
    if (chat.answerEdit !== undefined) await chat.answerEdit.catch(() => {})
    const detail = error?.cause === undefined ? messageOf(error) : `${messageOf(error)}: ${messageOf(error.cause)}`
    const message = `❌ ${detail}`.slice(0, MAX_TELEGRAM_TEXT)
    if (chat.messageId !== null) {
      await editPlain(chat.chatId, chat.messageId, message, bridgeAbort.signal, chat.threadId)
    } else {
      await sendPlain(chat.chatId, message, bridgeAbort.signal, chat.threadId)
    }
    if (chat.thinkingMessageId !== null) await deleteMessage(chat.chatId, chat.threadId, chat.thinkingMessageId)
    if (chat.toolMessageId !== null) await deleteMessage(chat.chatId, chat.threadId, chat.toolMessageId)
    chat.text = ''
    chat.lastText = ''
    chat.answerFlushing = false
    chat.lastTextDeltaAt = 0
    chat.messageId = null
    resetAux(chat)
    await publishStatus({
      lastOutcome: 'agent-error',
      detail,
      lastError: { scope: 'agent', kind: classifyError(error), detail, at: new Date().toISOString() },
      lastErrorKind: classifyError(error),
      lastErrorScope: 'agent',
    })
  }

  /**
   * Send one user prompt to the chat's agent.
   * @param chat - chat bridge state.
   * @param text - prompt text.
   * @param signal - runtime lifetime.
   */
  async function runAgent(chat, text, signal, attachments = [], messageId) {
    const nativeText = attachments.length === 0 && Number.isSafeInteger(messageId)
    // A prompt that is still being handed to DSH goes first, so a quick second
    // message cannot overtake it.
    while (chat.admission !== undefined) await chat.admission
    if (chat.busy && busyMode(readLive(config.busyMessages, 'steer')) === 'steer') {
      if (await steerAgent(chat, text, signal, attachments, messageId)) return
    }
    if (chat.busy) {
      chat.pendingPrompts ??= []
      chat.pendingPrompts.push({ text, attachments, messageId })
      await sendPlain(chat.chatId, tr('📥 Accepted into the session queue. Send /clear to cancel.', '📥 Принято в очередь сессии. Отправь /clear, чтобы отменить.'), signal, chat.threadId)
      return
    }
    chat.busy = true
    chat.done = false
    startTyping(chat)
    chat.turnSource = 'telegram'
    chat.awaitingTurn = true
    chat.activeTurn = undefined
    chat.turnEpoch = (chat.turnEpoch ?? 0) + 1
    chat.toolEpoch = (chat.toolEpoch ?? 0) + 1
    const epoch = chat.turnEpoch
    chat.text = ''
    chat.lastText = ''
    chat.answerFlushing = false
    chat.lastTextDeltaAt = 0
    chat.messageId = null
    clearEditTimer(chat)
    resetAux(chat)
    chat.answerEdit = Promise.resolve()
    await admitInOrder(chat, () => startTurn(chat, text, signal, attachments, messageId, nativeText, epoch))
  }

  /**
   * Run one hand-over of a prompt to DSH while later prompts of the same topic
   * wait for it (`runAgent` waits on `chat.admission`), so messages reach the
   * agent in the order they were sent.
   * @param chat - chat bridge state.
   * @param task - the hand-over.
   * @returns the task's result.
   */
  async function admitInOrder(chat, task) {
    let admitted
    const admission = new Promise((resolve) => { admitted = resolve })
    chat.admission = admission
    try {
      return await task()
    } finally {
      if (chat.admission === admission) chat.admission = undefined
      admitted()
    }
  }

  /**
   * Send a prompt into the turn that is running in the topic's session; DSH
   * gives it to the agent at its next step (`steer`, as the Web UI does).
   * @param chat - chat bridge state.
   * @param text - prompt text.
   * @param signal - runtime lifetime.
   * @param attachments - stored attachment blocks.
   * @param messageId - Telegram message id.
   * @returns false when the prompt still needs a turn of its own or the queue.
   */
  async function steerAgent(chat, text, signal, attachments, messageId) {
    const steered = await admitInOrder(chat, async () => {
      let agent
      try {
        agent = await ensureAgent(chat)
      } catch (error) {
        reportError('steer', error)
        return false
      }
      if (!chat.busy) return false
      // The bridge shows a turn that DSH no longer runs and that is not being
      // finalized (a lost turn/end): forget it and start a fresh turn.
      if (agent.status === 'idle' && !chat.done) {
        resetStaleTurn(chat)
        return false
      }
      let requestId
      const prompt = { text, attachments, ...promptDetails(chat, messageId), clientTimeZone: clientTimeZone(messageTimeZone()) }
      try {
        requestId = await steerPrompt(ctx, agent, { chatId: chat.chatId, messageId, ...prompt }, signal, principals)
      } catch (error) {
        // Not admitted: the bot's queue still delivers it after the turn.
        reportError('steer', error)
        return false
      }
      if (requestId === undefined) return false
      noteHandedOver(chat, requestId, prompt)
      // If the turn ended just before the message landed, DSH opens a new turn
      // for it; follow that turn in the topic even when mirroring is off.
      chat.steerFollow = true
      return true
    })
    if (!steered) return false
    // After the hand-over, so the next message does not wait for Telegram.
    await acknowledgeSteer(chat, messageId, signal)
    await publishStatus({ lastOutcome: 'prompt-steered' })
    return true
  }

  /** Forget a bridge turn that DSH no longer runs. */
  function resetStaleTurn(chat) {
    clearEditTimer(chat)
    clearAuxTimers(chat)
    chat.busy = false
    stopTyping(chat)
    chat.done = true
    chat.turnSource = undefined
    chat.awaitingTurn = false
    chat.activeTurn = undefined
    chat.turnEpoch = (chat.turnEpoch ?? 0) + 1
  }

  /**
   * Tell the sender that a message reached the running turn: a reaction on
   * the message, or a short note when reactions are unavailable.
   */
  async function acknowledgeSteer(chat, messageId, signal) {
    if (Number.isSafeInteger(messageId)) {
      try {
        await call('setMessageReaction', {
          chat_id: chat.chatId,
          message_id: messageId,
          reaction: [{ type: 'emoji', emoji: STEER_REACTION }],
        }, signal)
        return
      } catch (error) {
        if (signal.aborted) return
        warn(`setMessageReaction failed: ${messageOf(error)}`)
      }
    }
    await sendPlain(chat.chatId, tr('↪️ Sent to the running turn.', '↪️ Отправлено в текущий ход.'), signal, chat.threadId)
  }

  /**
   * Bring a topic's archived session back before a message from the topic
   * starts a turn in it. DSH admits a prompt into an archived session but
   * rejects its every model step (the archived-session gate), so without this
   * the turn would end as `blocked` and the message would get no answer.
   * @param chat - chat bridge state.
   */
  async function unarchiveForTopic(chat) {
    const sessionId = chat.sessionId
    if (typeof sessionId !== 'string') return
    const outcome = await unarchive(ctx, sessionId)
    if (outcome === 'unsupported') warn(`session ${sessionId} is archived and this DSH cannot unarchive it; the message will not be answered`)
    if (outcome === 'unarchived') info(`unarchived session ${sessionId} for a message in its topic`)
  }

  /**
   * Show the turn's placeholders and hand its prompt to DSH.
   * @param chat - chat bridge state.
   * @param epoch - the turn epoch this prompt opened.
   */
  async function startTurn(chat, text, signal, attachments, messageId, nativeText, epoch) {
    // The goal panel is a normal per-topic message placed immediately before
    // the generation placeholder; it is not pinned.
    await showGoalBeforeTurn(chat)
    // An encrypted chat shows "typing…" and then the answer, without placeholders to edit.
    const live = !encryptsChat(chat.chatId)
    const answer = live ? await sendPlain(chat.chatId, tr('⏳ Generating…', '⏳ Генерирую…'), bridgeAbort.signal, chat.threadId) : undefined
    chat.messageId = answer?.message_id ?? null
    if (live && readLive(config.showThinking, true) === true) {
      const thinking = await sendPlain(chat.chatId, '💭 Thinking…', bridgeAbort.signal, chat.threadId)
      chat.thinkingMessageId = thinking?.message_id ?? null
    }
    chat.lastEdit = Date.now()
    try {
      const agent = await ensureAgent(chat)
      await unarchiveForTopic(chat)
      let admitted = false
      const details = promptDetails(chat, messageId)
      const zone = clientTimeZone(messageTimeZone())
      if (nativeText) {
        principals.remember(promptRequestId(chat.chatId, messageId), details)
        admitted = admitText(ctx, { sessionId: chat.sessionId, chatId: chat.chatId, messageId, text, clientTimeZone: zone }, signal)
        if (admitted !== false) await admitted
      }
      const handedOver = { text, attachments, ...details, clientTimeZone: zone }
      if (!admitted) {
        const id = randomUUID()
        telegramMessageIds.add(id)
        principals.remember(id, details)
        const { principal, envelope } = details
        // With a request id and a zone on the source, DSH's clock context reads
        // times in the sender's zone, as it does for a Web prompt.
        const rpcId = Number.isSafeInteger(messageId) ? promptRequestId(chat.chatId, messageId) : undefined
        agent.followup({ id, role: 'user', content: [...(text.trim().length === 0 ? [] : [{ type: 'text', text }]), ...attachments], source: { kind: 'user', ...(rpcId === undefined ? {} : { rpcId }), ...(rpcId === undefined || zone === undefined ? {} : { clientTimeZone: zone }), ...(principal === undefined ? {} : { principal }), ...(envelope === undefined ? {} : { envelope }) } })
      }
      if (Number.isSafeInteger(messageId)) noteHandedOver(chat, promptRequestId(chat.chatId, messageId), handedOver)
      // The turn/end listener finalizes the Telegram turn. whenIdle is only a
      // fallback for the turn that started this epoch, never a queued turn.
      void agent.whenIdle().then(() => {
        if (chat.turnSource === 'telegram' && chat.awaitingTurn && chat.turnEpoch === epoch) return finalizeChat(chat)
      }).catch((error) => fireAndForget('agent-idle', () => failChat(chat, error, true)))
    } catch (error) {
      fireAndForget('agent-start', () => failChat(chat, error))
    }
  }


  /**
   * Adopt an autonomous goal round for a Telegram-bound session so its
   * reasoning, tool calls and final answer appear in the topic like a normal
   * user-initiated turn. The goal-round driver queues these turns itself.
   */
  function adoptGoalTurn(chat, source, turn = chat.pendingTurn) {
    if (typeof source?.goalId !== 'string' || !goalIsTelegram(chat, source.goalId)) return false
    // The Host-wide mirror may have started showing this turn at its
    // turn/start, before its goal prompt said what it is. Nothing is in the
    // topic yet, so the goal path takes it over and the turn is shown once.
    if (chat.turnSource === 'mirror' && chat.activeTurn === turn && chat.messageId === null && chat.text.length === 0) {
      chat.mirrorTexts?.delete(turn)
      chat.busy = false
      chat.done = true
      chat.turnSource = undefined
      chat.activeTurn = undefined
    }
    if (chat.deferredMirrorTurn?.turn === turn) chat.deferredMirrorTurn = undefined
    if (chat.busy || chat.turnSource !== undefined || chat.finalizing) {
      chat.queuedGoalTurn = { turn, source, ended: false }
      return false
    }
    chat.queuedGoalTurn = undefined
    const epoch = (chat.turnEpoch ?? 0) + 1
    chat.busy = true
    chat.done = false
    chat.turnSource = 'goal'
    chat.awaitingTurn = false
    chat.activeTurn = turn
    chat.turnEpoch = epoch
    chat.toolEpoch = (chat.toolEpoch ?? 0) + 1
    chat.text = ''
    chat.lastText = ''
    chat.answerFlushing = false
    chat.lastTextDeltaAt = 0
    chat.messageId = null
    chat.adopting = true
    clearEditTimer(chat)
    resetAux(chat)
    chat.answerEdit = Promise.resolve()
    startTyping(chat)
    void publishStatus({
      lastGoalRound: {
        threadId: chat.threadId,
        round: typeof source?.round === 'number' ? source.round : null,
        at: Date.now(),
      },
    })
    fireAndForget('goal-turn', async () => {
      await showGoalBeforeTurn(chat)
      if (chat.done || chat.turnSource !== 'goal' || chat.turnEpoch !== epoch) {
        chat.adopting = false
        return
      }
      const live = !encryptsChat(chat.chatId)
      const answer = live ? await sendPlain(chat.chatId, tr('⏳ Generating…', '⏳ Генерирую…'), bridgeAbort.signal, chat.threadId) : undefined
      if (chat.done || chat.turnSource !== 'goal' || chat.turnEpoch !== epoch) {
        chat.adopting = false
        if (answer?.message_id !== undefined) await deleteMessage(chat.chatId, chat.threadId, answer.message_id)
        return
      }
      chat.messageId = answer?.message_id ?? null
      if (live && readLive(config.showThinking, true) === true) {
        const thinking = await sendPlain(chat.chatId, '💭 Thinking…', bridgeAbort.signal, chat.threadId)
        if (chat.done || chat.turnSource !== 'goal' || chat.turnEpoch !== epoch) {
          chat.adopting = false
          if (thinking?.message_id !== undefined) await deleteMessage(chat.chatId, chat.threadId, thinking.message_id)
          return
        }
        chat.thinkingMessageId = thinking?.message_id ?? null
      }
      chat.lastEdit = Date.now()
      chat.adopting = false
      scheduleFlush(chat)
      if (chat.thinkingText.length > 0) scheduleThinking(chat)
      if (chat.tools.length > 0) scheduleTool(chat)
    })
    return true
  }

  /**
   * Escape text for Telegram HTML parse mode.
   * @param value - raw text.
   * @returns escaped text.
   */
  function escapeHtml(value) {
    return String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
  }

  /** @returns a short one-line label. */
  function shortLabel(value, max = 48) {
    const text = String(value ?? '').replace(/\s+/gu, ' ').trim()
    return text.length > max ? `${text.slice(0, max - 1)}…` : text
  }

  /**
   * Send one message with an inline keyboard.
   * @param chatId - target chat.
   * @param threadId - topic thread, if any.
   * @param text - HTML body.
   * @param keyboard - inline keyboard rows.
   * @param signal - request lifetime.
   * @returns the Bot API result, or undefined.
   */
  async function sendKeyboard(chatId, threadId, text, keyboard, signal) {
    try {
      return await call('sendMessage', {
        chat_id: chatId,
        ...topicTarget(chatId, threadId),
        text,
        parse_mode: 'HTML',
        reply_markup: { inline_keyboard: keyboard },
      }, signal)
    } catch (error) {
      if (!signal.aborted) reportError('keyboard-send', error)
      return undefined
    }
  }

  /**
   * Edit one message and replace its inline keyboard.
   * @param chatId - target chat.
   * @param threadId - topic thread, if any.
   * @param messageId - message to edit.
   * @param text - HTML body.
   * @param keyboard - inline keyboard rows.
   * @param signal - request lifetime.
   */
  async function editKeyboard(chatId, threadId, messageId, text, keyboard, signal) {
    try {
      await call('editMessageText', {
        chat_id: chatId,
        message_id: messageId,
        ...(threadId === undefined || threadId === 0 ? {} : { message_thread_id: threadId }),
        text,
        parse_mode: 'HTML',
        reply_markup: { inline_keyboard: keyboard },
      }, signal)
      return true
    } catch (error) {
      const message = messageOf(error)
      if (!signal.aborted && !/not modified/i.test(message)) warn(`editKeyboard failed: ${message}`)
      return /not modified/i.test(message)
    }
  }

  /**
   * Edit a menu message in place, or send it when there is no message to edit.
   * @param chatId - target chat.
   * @param threadId - topic thread.
   * @param messageId - existing menu message, if any.
   * @param text - HTML body.
   * @param keyboard - inline keyboard rows.
   * @param signal - request lifetime.
   */
  async function renderMenu(chatId, threadId, messageId, text, keyboard, signal) {
    if (messageId !== undefined && messageId !== null) {
      if (await editKeyboard(chatId, threadId, messageId, text, keyboard, signal)) return
    }
    await sendKeyboard(chatId, threadId, text, keyboard, signal)
  }

  /**
   * Publish a lifecycle notification into All of the control chat
   * (`controlChatOf`). It comes from config only, so a message from another
   * allowed user never moves it.
   * @param text - HTML-safe body.
   * @param signal - request lifetime.
   */
  async function notifyAll(text, signal) {
    const chatId = controlChatOf(config)
    if (chatId === undefined) return false
    let lastError
    // Startup messages are easy to lose during a restart: the bot may still be
    // reconnecting to the network or Telegram may answer 429. Retry a few times
    // instead of silently dropping the lifecycle notice.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        await call('sendMessage', {
          chat_id: chatId,
          text,
          parse_mode: 'HTML',
        }, signal)
        return true
      } catch (error) {
        lastError = error
        if (signal.aborted) return false
        if (attempt < 2) await sleep(500 * (attempt + 1), signal)
      }
    }
    if (!signal.aborted) warn(`lifecycle notification failed: ${messageOf(lastError)}`)
    return false
  }

  /** @returns the display name for a permission preset. */
  function permissionLabel(value) {
    try {
      const service = ctx.get('permissionPresets')
      return service?.optionOf(value)?.name ?? value
    } catch {
      return value
    }
  }

  /**
   * Build the inline control panel for one session topic.
   * @param chat - chat bridge state.
   * @returns inline-keyboard rows.
   */
  async function controlKeyboard(chat) {
    const catalog = await modelCatalog.load()
    const current = await currentModel(chat)
    const permission = currentPermission(chat)
    const context = await contextSummary(chat)
    const contextLabel = context.used === undefined
      ? formatTokens(context.windowSize)
      : `${formatTokens(context.used)}/${formatTokens(context.windowSize)}`
    return [
      [
        { text: `🤖 ${modelName(catalog, current)}`, callback_data: 'o:model' },
        { text: `🧠 ${tr('Effort', 'Усилие')}: ${effortName(catalog, current, defaultEffortLabel())}`, callback_data: 'o:effort' },
      ],
      [
        { text: `🛡 ${permissionLabel(permission)}`, callback_data: 'o:mode' },
        { text: `📚 ${tr('Context', 'Контекст')}: ${contextLabel}`, callback_data: 'o:context' },
      ],
    ]
  }

  /**
   * Render the inline control panel, editing the previous panel when possible.
   * @param chatId - target chat.
   * @param threadId - topic thread.
   * @param chat - chat bridge state.
   * @param signal - request lifetime.
   * @param messageId - panel message to edit.
   */
  async function sendMenu(chatId, threadId, chat, signal, messageId, forceNew = false) {
    try {
      const keyboard = await controlKeyboard(chat)
      if (!forceNew) {
        const target = messageId ?? chat.panelMessageId
        if (target !== undefined && await editKeyboard(chatId, threadId, target, `<b>${tr('Session controls', 'Управление сессией')}</b>`, keyboard, signal)) {
          chat.panelMessageId = target
          return
        }
      } else if (typeof chat.panelMessageId === 'number') {
        // /menu asks for a visible panel, not a silent edit of an old one.
        await deleteMessage(chatId, threadId, chat.panelMessageId)
        chat.panelMessageId = undefined
      }
      const result = await sendKeyboard(chatId, threadId, `<b>${tr('Session controls', 'Управление сессией')}</b>`, keyboard, signal)
      if (typeof result?.message_id === 'number') chat.panelMessageId = result.message_id
      else throw new Error('session controls message was not sent')
    } catch (error) {
      if (!signal.aborted) reportError('menu', error)
    }
  }

  /**
   * Show the first level of the model picker: the providers of the Web model
   * catalog, the current one checked.
   * @param chat - chat bridge state.
   * @param signal - request lifetime.
   * @param messageId - panel message to edit.
   * @param page - provider page.
   */
  async function showModelMenu(chat, signal, messageId, page = 0) {
    const catalog = await modelCatalog.load()
    const target = messageId ?? chat.panelMessageId
    const back = [{ text: tr('⬅️ Back', '⬅️ Назад'), callback_data: 'b:menu' }]
    if (catalog === undefined || catalog.groups.length === 0) {
      await renderMenu(chat.chatId, chat.threadId, target, `<b>${tr('Model', 'Модель')}</b>\n\n${tr('No models are available right now.', 'Сейчас нет доступных моделей.')}`, [back], signal)
      return
    }
    const current = await currentModel(chat)
    const shown = pageOf(catalog.groups, page)
    const rows = shown.items.map((group) => [{
      text: `${group.id === current?.provider ? '✅ ' : ''}${group.name ?? group.id} (${group.models.length})`,
      callback_data: `mp:${catalogKey(group.id)}:0`,
    }])
    const nav = pagerRow(shown, (index) => `pp:${index}`)
    if (nav.length > 0) rows.push(nav)
    rows.push(back)
    const failed = catalog.failures.length === 0
      ? ''
      : `\n${tr('Unavailable', 'Недоступно')}: ${catalog.failures.map((failure) => escapeHtml(failure.name ?? failure.id)).join(', ')}`
    await renderMenu(
      chat.chatId,
      chat.threadId,
      target,
      `<b>${tr('Model', 'Модель')}</b>\n\n${tr('Now', 'Сейчас')}: ${escapeHtml(modelName(catalog, current))}\n${tr('Choose a provider.', 'Выбери провайдера.')}${failed}`,
      rows,
      signal,
    )
  }

  /**
   * Show the second level of the model picker: one provider's models.
   * @param chat - chat bridge state.
   * @param providerKey - `catalogKey(provider)`.
   * @param page - model page.
   * @param signal - request lifetime.
   * @param messageId - panel message to edit.
   */
  async function showProviderModels(chat, providerKey, page, signal, messageId) {
    const catalog = await modelCatalog.load()
    const group = providerByKey(catalog, providerKey)
    if (group === undefined) {
      await showModelMenu(chat, signal, messageId)
      return
    }
    const current = await currentModel(chat)
    const shown = pageOf(group.models, page)
    const rows = shown.items.map((model) => [{
      text: `${group.id === current?.provider && model.id === current?.model ? '✅ ' : ''}${model.name ?? model.id}`,
      callback_data: `ms:${catalogKey(group.id, model.id)}`,
    }])
    const nav = pagerRow(shown, (index) => `mp:${providerKey}:${index}`)
    if (nav.length > 0) rows.push(nav)
    rows.push([{ text: tr('⬅️ Providers', '⬅️ Провайдеры'), callback_data: 'o:model' }])
    await renderMenu(
      chat.chatId,
      chat.threadId,
      messageId ?? chat.panelMessageId,
      `<b>${escapeHtml(group.name ?? group.id)}</b>\n\n${tr('Choose a model for this session.', 'Выбери модель для этой сессии.')}`,
      rows,
      signal,
    )
  }

  /**
   * Previous/next buttons for a paged picker.
   * @param shown - `pageOf` result.
   * @param callback - callback data for a page index.
   * @returns the row, empty for a single page.
   */
  function pagerRow(shown, callback) {
    if (shown.pages <= 1) return []
    const row = []
    if (shown.page > 0) row.push({ text: '◀️', callback_data: callback(shown.page - 1) })
    row.push({ text: `${shown.page + 1}/${shown.pages}`, callback_data: callback(shown.page) })
    if (shown.page < shown.pages - 1) row.push({ text: '▶️', callback_data: callback(shown.page + 1) })
    return row
  }

  /**
   * Show the reasoning-effort picker: the current model's efforts from the
   * Web model catalog.
   * @param chat - chat bridge state.
   * @param signal - request lifetime.
   * @param messageId - panel message to edit.
   */
  async function showEffortMenu(chat, signal, messageId) {
    const catalog = await modelCatalog.load()
    const current = await currentModel(chat)
    const model = findModel(catalog, current)?.model
    const choices = effortChoices(model, defaultEffortLabel())
    const effective = current?.reasoningEffort ?? model?.reasoning?.defaultEffort
    const rows = []
    let row = []
    for (const choice of choices) {
      row.push({
        text: `${choice.id === effective ? '✅ ' : ''}${choice.name}`,
        callback_data: `e:${choice.id ?? '-'}`,
      })
      if (row.length === 2) {
        rows.push(row)
        row = []
      }
    }
    if (row.length > 0) rows.push(row)
    rows.push([{ text: tr('⬅️ Back', '⬅️ Назад'), callback_data: 'b:menu' }])
    const text = choices.length === 0
      ? tr('This model has no effort setting.', 'У этой модели нет настройки effort.')
      : tr('Choose the effort level.', 'Выбери уровень effort.')
    await renderMenu(chat.chatId, chat.threadId, messageId ?? chat.panelMessageId, `<b>${tr('Reasoning effort', 'Уровень effort')}</b>\n\n${text}`, rows, signal)
  }

  /**
   * Show the permission preset picker.
   * @param chat - chat bridge state.
   * @param signal - request lifetime.
   */
  async function showModeMenu(chat, signal, messageId) {
    const service = ctx.get('permissionPresets')
    let options
    try {
      options = service?.catalog()?.options
    } catch {
      options = undefined
    }
    if (!Array.isArray(options) || options.length === 0) {
      options = [
        { value: 'workspace-write', name: 'workspace-write' },
        { value: 'danger-full-access', name: 'danger-full-access' },
      ]
    }
    const current = currentPermission(chat)
    const rows = options.slice(0, 8).map((option) => [{
      text: `${option.value === current ? '✅ ' : ''}${option.name ?? option.value}`,
      callback_data: `p:${option.value}`,
    }])
    rows.push([{ text: tr('⬅️ Back', '⬅️ Назад'), callback_data: 'b:menu' }])
    await renderMenu(
      chat.chatId,
      chat.threadId,
      messageId ?? chat.panelMessageId,
      `<b>${tr('Access mode', 'Режим доступа')}</b>\n\n${tr('Access level for this session.', 'Уровень доступа для этой сессии.')}`,
      rows,
      signal,
    )
  }

  /**
   * Show context capacity and last usage.
   * @param chat - chat bridge state.
   * @param signal - request lifetime.
   */
  async function showContext(chat, signal, messageId) {
    const catalog = await modelCatalog.load()
    const current = await currentModel(chat)
    const context = await contextSummary(chat)
    const cacheHit = context.cacheRead !== undefined && context.inputTokens !== undefined
      ? `${Math.round((context.cacheRead / Math.max(1, context.inputTokens + context.cacheRead)) * 1000) / 10}%`
      : 'n/a'
    const lines = [
      `<b>${tr('Context', 'Контекст')}</b>`,
      `${tr('Model', 'Модель')}: ${escapeHtml(modelName(catalog, current))} (<code>${escapeHtml(current === undefined ? '?' : `${current.provider}/${current.model}`)}</code>)`,
      `${tr('Window', 'Окно')}: ${formatTokens(context.windowSize)}`,
      `${tr('Last request', 'Последний запрос')}: ${context.used === undefined ? tr('unknown', 'неизвестно') : formatTokens(context.used)}`,
      `${tr('Cache hit', 'Попадание в кэш')}: ${cacheHit}`,
      `${tr('Effort', 'Effort')}: ${escapeHtml(effortName(catalog, current, defaultEffortLabel()))}`,
      `${tr('Mode', 'Режим')}: ${escapeHtml(permissionLabel(currentPermission(chat)))}`,
    ]
    await renderMenu(
      chat.chatId,
      chat.threadId,
      messageId ?? chat.panelMessageId,
      lines.join('\n'),
      [[{ text: tr('⬅️ Back', '⬅️ Назад'), callback_data: 'b:menu' }]],
      signal,
    )
  }

  /**
   * Switch a topic's session to one model selection. Only that session and
   * the topic's later `/new` sessions change; the default for other new
   * sessions stays as it is. A failure reaches the caller, so the user sees it.
   * @param chat - chat bridge state.
   * @param selection - provider, model and optional effort.
   */
  async function selectModel(chat, selection) {
    // Remembered per topic, so /new keeps a model picked here and only that: a session that merely
    // ran on an older default starts its successor on today's default.
    const picked = { provider: selection.provider, model: selection.model }
    if (selection.reasoningEffort !== undefined) picked.reasoningEffort = selection.reasoningEffort
    state.pickedModels ??= {}
    state.pickedModels[`${chat.chatId}:${chat.threadId}`] = picked
    void persistState()
    await selectSessionModel(ctx, await ensureAgent(chat), selection)
  }

  /**
   * Remember a topic's name, for labels and the titles of bound sessions.
   * A rename of a topic with a bound session moves the title's topic prefix
   * and records a note in the session, so session search finds it under
   * either name.
   * @param chatId - chat holding the topic.
   * @param threadId - topic thread.
   * @param name - topic name.
   * @param authoritative - false fills only an unknown name.
   */
  function rememberTopicName(chatId, threadId, name, authoritative) {
    if (typeof threadId !== 'number' || isAllThread(threadId)) return
    const key = `${chatId}:${threadId}`
    state.topicNames ??= {}
    if (!authoritative && state.topicNames[key] !== undefined) return
    const previous = state.topicNames[key]
    if (previous === name) return
    state.topicNames[key] = name
    void persistState()
    if (typeof state.threads[key] !== 'string') return
    fireAndForget('topic-rename', () => onTopicRenamed(chatId, threadId, previous, name))
  }

  /**
   * Carry a topic rename into the bound session: move its title prefix and,
   * when the old name was known, record the rename as a note.
   * @param chatId - chat holding the topic.
   * @param threadId - topic thread.
   * @param previous - the old name, if the bot knew it.
   * @param name - the new name.
   */
  async function onTopicRenamed(chatId, threadId, previous, name) {
    const sessionId = state.threads[`${chatId}:${threadId}`]
    if (typeof sessionId !== 'string') return
    let agent = ctx.get('agents')?.get(sessionId)
    // The note must land in the session even when nobody has it open.
    if (agent === undefined && previous !== undefined) {
      const chat = await chatFor(chatId, threadId)
      if (chat.sessionId !== sessionId) return
      agent = await ensureAgent(chat)
    }
    if (agent?.session !== undefined) syncTopicTitle(agent.session, chatId, threadId, previous === undefined ? [] : [previous])
    if (previous === undefined || agent === undefined) return
    const text = `Telegram topic renamed: "${previous}" -> "${name}" (thread ${threadId})`
    recordNote(agent, text, `Topic renamed: ${previous} → ${name}`)
  }

  /**
   * Record a note in a session without starting a turn, as a message that
   * session search indexes. Search indexes `user/message` events; context
   * queued with `agent.inject` becomes one only when the next step claims it.
   * So an idle session gets the message appended now, the way the agent loop
   * commits claimed context, and a running one gets it queued for its next
   * step, which comes soon. The source is the bot's own notice kind, so the
   * mirror, title generation and the Web UI do not treat it as typed text.
   * A session that has not run its first step yet has no system prompt at
   * surface node 0. DSH's first step appends one there, and the session
   * format rejects a log whose first system/message comes after another
   * surface message, so such a session gets the note queued instead; the
   * first step then commits it after the system prompt.
   * @param agent - the session's live agent.
   * @param text - note text for the model and for search.
   * @param summary - one-line label the Web UI shows.
   */
  function recordNote(agent, text, summary) {
    recordMessage(agent, {
      id: randomUUID(),
      role: 'user',
      content: [{ type: 'text', text }],
      source: { kind: 'telegram-topic', form: 'notice', summary: summary.slice(0, 120) },
    })
  }

  /**
   * The topic name that stands in a bound session's title until DSH has
   * titled the conversation.
   * @param chatId - chat holding the topic.
   * @param threadId - topic thread.
   * @returns the topic's name, or "topic <id>" while it is unknown.
   */
  function topicNameFor(chatId, threadId) {
    const name = state.topicNames?.[`${chatId}:${threadId}`]
    return typeof name === 'string' && name.trim().length > 0 ? name.trim() : `topic ${threadId}`
  }

  /** Cached copy of the `userNamesFile` map, re-read when the file changes. */
  let userNamesCache = { path: '', key: '', mtimeMs: -1, names: {} }

  /**
   * Names the operator gave Telegram users (and chats): `userNames` from the
   * config over the map in `userNamesFile`.
   * @returns `{ "<id>": name }`.
   */
  function userNamesOf() {
    const inline = readLive(config.userNames, {})
    const path = String(readLive(config.userNamesFile, '') ?? '').trim()
    const key = String(readLive(config.userNamesKey, '') ?? '').trim()
    let fromFile = {}
    if (path.length > 0) {
      try {
        const mtimeMs = statSync(path).mtimeMs
        if (userNamesCache.path !== path || userNamesCache.key !== key || userNamesCache.mtimeMs !== mtimeMs) {
          const parsed = JSON.parse(readFileSync(path, 'utf8'))
          const map = key.length > 0 ? parsed?.[key] : parsed
          userNamesCache = { path, key, mtimeMs, names: map !== null && typeof map === 'object' && !Array.isArray(map) ? map : {} }
        }
        fromFile = userNamesCache.names
      } catch (error) {
        if (userNamesCache.path !== path || userNamesCache.mtimeMs !== -2) warn(`user names not read from ${path}: ${messageOf(error)}`)
        userNamesCache = { path, key, mtimeMs: -2, names: {} }
      }
    }
    const names = {}
    for (const source of [fromFile, inline]) {
      if (source === null || typeof source !== 'object') continue
      for (const [id, name] of Object.entries(source)) {
        if (typeof name === 'string' && name.trim().length > 0) names[String(id).trim()] = name.trim()
      }
    }
    return names
  }

  /**
   * Remember how Telegram names a chat, for session titles: a private chat's
   * first name, a group's title.
   * @param chat - Telegram chat object.
   */
  function rememberChatName(chat) {
    if (typeof chat?.id !== 'number') return
    const raw = chat.type === 'private' ? chat.first_name : chat.title
    const name = typeof raw === 'string' ? raw.trim() : ''
    if (name.length === 0) return
    state.chatNames ??= {}
    if (state.chatNames[String(chat.id)] === name) return
    state.chatNames[String(chat.id)] = name
    void persistState()
  }

  /**
   * Whose chat a session belongs to, as its title shows it: the name the
   * operator configured for the chat (a private chat's id is its user's id),
   * else the name Telegram gives the chat (first name, group title).
   * @param chatId - Telegram chat id.
   * @returns the label.
   */
  function personOf(chatId) {
    const configured = userNamesOf()[String(chatId)]
    if (configured !== undefined) return configured
    const known = state.chatNames?.[String(chatId)]
    return typeof known === 'string' && known.length > 0 ? known : `chat ${chatId}`
  }

  /**
   * The chat a session is bound to: a topic, or a chat without topics.
   * @param sessionId - DSH session id.
   * @returns `{ chatId, threadId }` (threadId undefined without topics), or undefined.
   */
  function topicOfSession(sessionId) {
    if (!stateLoaded || typeof sessionId !== 'string') return undefined
    const record = state.sessions[sessionId]
    if (typeof record?.chatId !== 'number') return undefined
    const threadId = typeof record.threadId === 'number' ? record.threadId : undefined
    if (state.threads[`${record.chatId}:${threadId ?? 0}`] !== sessionId) return undefined
    return { chatId: record.chatId, threadId }
  }

  /**
   * What a bound session's title may carry: the current person label and
   * placeholder names, plus earlier ones it may still show.
   * @param sessionId - DSH session id.
   * @param chatId - chat holding the session.
   * @param threadId - topic thread, undefined for a chat without topics.
   * @param previousNames - earlier topic names.
   * @returns `{ person, names, people }` for `plannedTitle`.
   */
  function titleContext(sessionId, chatId, threadId, previousNames = []) {
    const person = personOf(chatId)
    const names = typeof threadId === 'number' ? [topicNameFor(chatId, threadId), ...previousNames, `topic ${threadId}`] : []
    const earlier = state.sessions[sessionId]?.titlePerson
    return { person, names, people: typeof earlier === 'string' && earlier !== person ? [earlier] : [] }
  }

  /**
   * Bring a bound session's title to "Telegram-<person>-<conversation title>"
   * (see `plannedTitle`). DSH writes the conversation part (its title
   * provider; without one, the first-prompt fallback in a chat without
   * topics); before it exists a topic
   * session's title is "Telegram-<person>-<topic name>", set as a user title
   * so DSH's fallback does not replace it, and the bot asks DSH for the real
   * title at the first model request (see `startTopicTitle`). A title someone
   * typed is left alone.
   * @param session - live session.
   * @param chatId - chat holding the session.
   * @param threadId - topic thread, undefined for a chat without topics.
   * @param previousNames - earlier topic names the title may still carry.
   */
  function syncTopicTitle(session, chatId, threadId, previousNames = []) {
    const service = ctx.get('sessionTitle')
    if (service === undefined) return
    let current
    try {
      current = service.get(session)
    } catch (error) {
      warn(`session title not read for ${session?.id}: ${messageOf(error)}`)
      return
    }
    const context = titleContext(session.id, chatId, threadId, previousNames)
    const plan = plannedTitle(current, context)
    if (plan.kind === 'rename') {
      setSessionTitle(session, plan.title)
    } else if (plan.kind === 'append') {
      try {
        session.append('session/title', {
          title: plan.title,
          messageSeqs: Array.isArray(current.messageSeqs) ? [...current.messageSeqs] : [],
          source: current.source,
        })
      } catch (error) {
        warn(`session title not set for ${session?.id}: ${messageOf(error)}`)
        return
      }
    }
    rememberTitlePerson(session.id, context.person)
  }

  /**
   * Record which person label a session's title carries, so a later change
   * of that label (a new configured name) still finds the old prefix.
   * @param sessionId - DSH session id.
   * @param person - the label now in the title.
   */
  function rememberTitlePerson(sessionId, person) {
    const record = state.sessions[sessionId]
    if (record === undefined || record.titlePerson === person) return
    record.titlePerson = person
    void persistState()
  }

  /** Sessions whose first conversation title is being generated. */
  const titleRequests = new Set()

  /**
   * Ask DSH for a topic session's conversation title once the session has a
   * message and a model route, while its title is still the bot placeholder.
   * The placeholder is a user title, which stops DSH's automatic titling, so
   * the bot starts it with `sessionTitle.refresh`. Without a registered
   * provider it keeps the placeholder: refresh would then write DSH's
   * first-prompt fallback over it, and the topic name says more than the
   * first words of a prompt. It waits for a `request/header` event because
   * model providers take their route from the logged header.
   * @param session - live session that logged a request header.
   */
  function startTopicTitle(session) {
    const topic = topicOfSession(session?.id)
    const service = ctx.get('sessionTitle')
    // Without a topic there is no placeholder, so DSH's own titling runs.
    if (typeof topic?.threadId !== 'number' || typeof service?.refresh !== 'function' || titleRequests.has(session.id)) return
    if (!hasTitleProvider(service)) return
    const current = service.get(session)
    const { person, names, people } = titleContext(session.id, topic.chatId, topic.threadId)
    if (current !== undefined && (current.source?.kind !== 'user' || !isPlaceholderTitle(current.title, names, [person, ...people]))) return
    const events = typeof session.snapshotEvents === 'function' ? session.snapshotEvents() : []
    const hasPrompt = events.some((event) => event?.type === 'user/message'
      && event.data?.source?.kind === 'user'
      && (event.data.content ?? []).some((block) => block?.type === 'text' && block.text.trim().length > 0))
    if (!hasPrompt) return
    titleRequests.add(session.id)
    Promise.resolve()
      .then(() => service.refresh(session))
      .catch((error) => warn(`session title not generated for ${session.id}: ${messageOf(error)}`))
      .finally(() => titleRequests.delete(session.id))
  }

  /**
   * Whether DSH has a title provider registered. The title service keeps its
   * registration in a field with no public accessor.
   * @param service - DSH `sessionTitle` service.
   * @returns true when a provider would write the title.
   */
  function hasTitleProvider(service) {
    const registration = service?.registration
    return registration !== undefined && registration !== null && registration.closing !== true
  }

  /**
   * Set a live session's DSH title. Telegram topics are never renamed here.
   * @param session - live session.
   * @param title - new title.
   */
  function setSessionTitle(session, title) {
    try {
      ctx.get('sessionTitle')?.rename(session, title)
    } catch (error) {
      warn(`session title not set for ${session?.id}: ${messageOf(error)}`)
    }
  }

  /**
   * Upload one local file into a topic, shown the way its type suits
   * (`uploadMethod`). In an encrypted chat it goes as Lumigram's encrypted
   * media: one encrypted.pgp document whose signed notations say what it is.
   * @param chatId - target chat.
   * @param threadId - topic thread.
   * @param file - `{ name, data }`.
   * @param signal - request lifetime.
   * @param options - `asVoice`: Opus/Ogg audio as a voice message;
   *   `silent`: no notification sound.
   * @returns the Bot API message.
   */
  async function uploadFile(chatId, threadId, file, signal, { asVoice = false, silent = false } = {}) {
    const { method, field } = uploadMethod(file.name, file.data.length, asVoice)
    const target = topicTarget(chatId, threadId)
    const extra = silent ? { disable_notification: true } : {}
    if (lumigramOf() !== undefined) await lumigramReady
    if (encryptsChat(chatId)) {
      const data = await lumigramOf().sealFile(chatId, { name: file.name, data: file.data, details: mediaDetails(method, file) })
      await sendPendingKey(chatId, target, signal)
      return postFile('sendDocument', chatId, target, 'document', { name: MEDIA_FILE_NAME, data }, signal, { extra, contentType: MEDIA_MIME_TYPE, sealed: true })
    }
    return postFile(method, chatId, target, field, file, signal, { extra })
  }

  /**
   * Send one file with a Bot API upload method.
   * @param method - `sendDocument`, `sendPhoto`...
   * @param chatId - target chat.
   * @param target - topic fields from `topicTarget`.
   * @param field - the method's file field.
   * @param file - `{ name, data }`.
   * @param signal - request lifetime.
   * @param options - `extra`: more fields (objects go as JSON); `contentType`
   *   of the file part; `sealed`: the file is encrypted already.
   * @returns the Bot API message.
   */
  async function postFile(method, chatId, target, field, file, signal, { extra = {}, contentType = 'application/octet-stream', sealed = false } = {}) {
    const boundary = `----dsh-telegram-${randomUUID()}`
    const safeName = file.name.replace(/["\r\n]/gu, '_')
    // An encrypted file stays the encrypted.pgp document Lumigram looks for.
    if (sealed) extra = { ...extra, disable_content_type_detection: true }
    const formField = (name, value) => `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${typeof value === 'object' ? JSON.stringify(value) : value}\r\n`
    const encodedFor = (topicField, topicId) => ({
      body: Buffer.concat([
        Buffer.from([
          formField('chat_id', chatId),
          ...(topicField === undefined ? [] : [formField(topicField, topicId)]),
          ...Object.entries(extra).map(([name, value]) => formField(name, value)),
          `--${boundary}\r\nContent-Disposition: form-data; name="${field}"; filename="${safeName}"\r\nContent-Type: ${contentType}\r\n\r\n`,
        ].join(''), 'utf8'),
        file.data,
        Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8'),
      ]),
      contentType: `multipart/form-data; boundary=${boundary}`,
      sealed,
    })
    // The JSON payload only names the chat and topic for pacing and error
    // handling (a topic Telegram reports gone is forgotten).
    const upload = (fields) => {
      const [topicField, topicId] = Object.entries(fields)[0] ?? []
      return call(method, { chat_id: chatId, ...fields }, signal, 120_000, encodedFor(topicField, topicId))
    }
    if (target.message_thread_id === undefined) return upload(target)
    const threadId = target.message_thread_id
    try {
      // The first try names the chat only, so a rejected thread id is not
      // taken as a deleted topic before the direct-message retry.
      return await call(method, { chat_id: chatId }, signal, 120_000, encodedFor('message_thread_id', threadId))
    } catch (error) {
      // Bot API 10 may reject message_thread_id for private-chat topics.
      if (!/message thread not found/i.test(messageOf(error))) {
        if (isTopicGone(messageOf(error))) forgetGoneTopic(chatId, threadId, method)
        throw error
      }
      return upload({ direct_messages_topic_id: threadId })
    }
  }

  /** Bot API upload limit for sendDocument. */
  const MAX_UPLOAD_BYTES = 50 * 1024 * 1024

  /**
   * Read one local file for upload, checking the path and the size limit.
   * @param path - absolute path.
   * @returns `{ path, name, data }`.
   * @throws an error marked `retryable: false`.
   */
  async function readUploadFile(path) {
    if (!isAbsolute(path)) throw finalError(`File paths must be absolute: ${path}`)
    let data
    try {
      data = await readFile(path)
    } catch (error) {
      throw finalError(error)
    }
    if (data.length > MAX_UPLOAD_BYTES) throw finalError(`${path} is larger than the 50 MB bot upload limit.`)
    return { path, name: basename(path), data }
  }

  /**
   * The content blocks that show sent files in a session: pictures as images
   * (the Web UI draws them inline), everything else as file attachments. A
   * picture DSH refuses as an image is kept as a file; a file that cannot be
   * stored at all becomes a line naming it, so the rest is still recorded.
   * @param files - `{ name, data }` as read for upload.
   * @returns content blocks, in file order.
   */
  async function recordedFiles(files) {
    const store = ctx.get('attachments')
    const blocks = []
    for (const file of files) {
      const image = sniffImage(file.data)
      try {
        if (store === undefined) throw new Error('no attachment store')
        if (image !== undefined) {
          try {
            blocks.push({ type: 'image', attachment: await store.saveImage({ data: file.data, mediaType: image.mediaType, name: file.name }) })
            continue
          } catch (error) {
            warn(`${file.name} kept as a file, not an image: ${messageOf(error)}`)
          }
        }
        blocks.push({ type: 'file', attachment: await store.saveFile({ data: file.data, name: file.name }) })
      } catch (error) {
        warn(`${file.name} not stored in the session: ${messageOf(error)}`)
        blocks.push({ type: 'text', text: `[File ${file.name} was sent but could not be stored here: ${messageOf(error)}]` })
      }
    }
    return blocks
  }

  /**
   * The sticker's still picture as an image block, for the session record.
   * @param sticker - sticker library entry.
   * @param signal - request lifetime.
   * @returns one image block, or none when the sticker has no still picture
   *   or it cannot be stored (the text line still names the sticker).
   */
  async function recordedSticker(sticker, signal) {
    const store = ctx.get('attachments')
    if (store === undefined || typeof sticker?.id !== 'string') return []
    try {
      const preview = await stickerPreview(sticker, signal)
      if (preview === undefined) return []
      const attachment = await store.saveImage({ data: preview.data, mediaType: preview.mediaType, name: `sticker-${sticker.id}${extname(preview.path)}` })
      return [{ type: 'image', attachment }]
    } catch (error) {
      warn(`sticker ${sticker.id} preview not stored in the session: ${messageOf(error)}`)
      return []
    }
  }

  /**
   * Remember that a file went to a topic in one turn, so the same file is
   * not uploaded twice in that turn (present, telegram_send and reply images
   * may all name it).
   * @param chat - topic state.
   * @param turn - DSH turn number; without one nothing is remembered.
   * @param path - absolute path.
   * @returns false when the file already went to the topic in this turn.
   */
  function claimTurnFile(chat, turn, path) {
    if (typeof turn !== 'number') return true
    if (chat.turnFiles?.turn !== turn) chat.turnFiles = { turn, paths: new Set() }
    if (chat.turnFiles.paths.has(path)) return false
    chat.turnFiles.paths.add(path)
    return true
  }

  /**
   * Remember that a turn already put something in its topic itself.
   * @param chat - topic state.
   * @param turn - DSH turn number; without one nothing is remembered.
   */
  function markTurnSent(chat, turn) {
    if (typeof turn === 'number') chat.sentInTurn = turn
  }

  /**
   * Upload files the session showed its user (present, or local images in
   * the final reply) into the session's topic, so a reader on Telegram sees
   * what the Web UI shows. Uses the telegram_send limits and send log; the
   * session already has these files, so nothing is recorded back into it.
   * A file that cannot be sent gets a short note in the topic instead.
   * @param chat - topic state.
   * @param paths - absolute paths.
   * @param options - `{ sessionId, turn, label, quiet }`; `quiet` skips the
   *   note for files that cannot be read (a broken image link).
   */
  async function forwardFiles(chat, paths, { sessionId, turn, label, quiet = false }) {
    const failed = []
    for (const path of paths) {
      if (!claimTurnFile(chat, turn, path)) continue
      let file
      try {
        file = await readUploadFile(path)
      } catch (error) {
        warn(`${label}: ${path} not sent to topic ${chat.threadId}: ${messageOf(error)}`)
        if (!quiet) failed.push(`${basename(path)}: ${messageOf(error)}`)
        continue
      }
      try {
        const result = await uploadFile(chat.chatId, chat.threadId, file, bridgeAbort.signal)
        markTurnSent(chat, turn)
        await sentLog.record({
          chatId: chat.chatId,
          threadId: chat.threadId,
          topic: state.topicNames?.[`${chat.chatId}:${chat.threadId}`] ?? null,
          messageIds: result?.message_id === undefined ? [] : [result.message_id],
          text: '',
          files: [file.name],
          fromSession: sessionId ?? null,
          job: null,
          label,
          boundSession: sessionId ?? null,
          recorded: true,
        }).catch((error) => reportError('sent-log', error))
      } catch (error) {
        reportError('forward-file', error)
        // A deleted topic has dropped its binding; nothing more can go there.
        if (isTopicGone(messageOf(error))) return
        failed.push(`${file.name}: ${messageOf(error)}`)
      }
    }
    if (failed.length > 0) {
      await sendPlain(chat.chatId, `⚠️ ${tr('Could not send', 'Не удалось отправить')}:\n${failed.join('\n')}`.slice(0, MAX_TELEGRAM_TEXT), bridgeAbort.signal, chat.threadId)
        .catch((error) => reportError('forward-file', error))
    }
  }

  /** How sendToTopic's text may be written. */
  const SEND_FORMATS = ['markdown', 'html', 'plain']

  /** Messages sent through sendToTopic, for the context of later replies. */
  const sentLog = createSentLog({ onError: (error) => reportError('sent-log', error) })
  const actionStore = createActionStore()
  /** Action tokens whose press is being handed on, so a double tap emits once. */
  const pressing = new Set()

  /**
   * Who sent a topic message, as a short label for the session record.
   * @param from - `{ label, sessionId, job }`.
   * @returns label text, or an empty string.
   */
  function senderOf(from) {
    const job = typeof from?.job === 'string' && from.job.trim().length > 0 ? from.job.trim() : undefined
    const session = typeof from?.sessionId === 'string' && from.sessionId.length > 0 ? from.sessionId : undefined
    const label = typeof from?.label === 'string' && from.label.trim().length > 0 ? from.label.trim() : undefined
    const parts = []
    if (job !== undefined) parts.push(`job "${job}"`)
    if (session !== undefined) parts.push(`${job === undefined ? '' : 'from '}session ${session}`)
    if (parts.length === 0 && label !== undefined) parts.push(label)
    return parts.join(' ')
  }

  /**
   * The source of a send's copy in the bound session. It is not `user`, so
   * DSH does not take the copy for something the user typed (Web UI bubble,
   * session title, turn outline, last-prompt time) and the mirror skips it.
   * `form: 'notice'` with `summary` is how DSH's Chat shows it when the
   * bot's client is not loaded: a one-line notice row. The bot's client
   * draws it in full, pictures included, on the assistant's side.
   * The model reads who sent it and where from `principal` (rendered by
   * dsh-message-context), never from the text.
   * @param post - `{ summary, chatId, threadId, topic, from, self }`;
   *   `summary` is the notice row's label, `from` the request's sender.
   * @returns the message source.
   */
  function postSource({ summary, chatId, threadId, topic, from, self }) {
    const job = typeof from?.job === 'string' && from.job.trim().length > 0 ? from.job.trim() : null
    const label = typeof from?.label === 'string' && from.label.trim().length > 0 ? from.label.trim() : null
    const principal = postPrincipal(from, { id: String(chatId), thread: threadId, ...(topic == null ? {} : { name: topic }) })
    return {
      kind: POST_SOURCE_KIND,
      form: 'notice',
      summary: summary.slice(0, 120),
      principal,
      channel: 'telegram',
      chatId: String(chatId),
      threadId,
      topic: topic ?? null,
      job,
      label: job === null ? label : null,
      fromSession: typeof from?.sessionId === 'string' && from.sessionId.length > 0 ? from.sessionId : null,
      self: self === true,
    }
  }

  /**
   * An error a retry will not fix: callers such as scheduled-job delivery
   * read `retryable: false` and stop trying.
   * @param error - the error, or its message.
   * @returns the error, marked.
   */
  function finalError(error) {
    const marked = error instanceof Error ? error : new Error(String(error))
    marked.retryable = false
    return marked
  }

  /**
   * Topics the bot knows in every chat: bound topics and named ones.
   * @returns `"<chatId>:<threadId>"` keys, without the All view.
   */
  function knownTopicKeys() {
    const keys = new Set([...Object.keys(state.threads), ...Object.keys(state.topicNames ?? {})])
    return [...keys].filter((key) => {
      const threadId = Number(key.slice(key.lastIndexOf(':') + 1))
      return Number.isSafeInteger(threadId) && !isAllThread(threadId)
    })
  }

  /**
   * Send text and files into a topic, addressed by its thread id, and
   * record them in the session bound to that topic without starting a turn.
   * The Host service, the agent tool and the file spool all use this.
   * Errors a retry cannot fix (an unknown thread id, a bad file, a send that
   * already reached Telegram in part) carry `retryable: false`.
   * @param request - `{ to, chat, text, files, from, format, silent, asVoice }`;
   *   `to` is the topic's thread id; the message goes to the chat the bot saw
   *   that thread in, or to `chat` when given (needed only when two chats
   *   share the id); `from` may hold `label` (who sent it), `job` (a job name)
   *   and `sessionId` (the sender session; the bound session sending into
   *   its own topic gets its copy too, labelled "by this session");
   *   `format` is how the text is written: `markdown` (default), `html`
   *   (Telegram HTML) or `plain`; `silent` sends without a notification
   *   sound; `asVoice` sends Opus/Ogg files as voice messages; `actions`
   *   (`{ buttons: [{ id, label }], event, data, users, expires }`, see
   *   src/actions.js) puts buttons under the text whose press is emitted as
   *   `event` for the scheduler, with `data` and who pressed.
   * @param signal - request lifetime.
   * @returns where it went and whether the session recorded it.
   */
  async function sendToTopic(request, signal = bridgeAbort.signal) {
    await stateReady
    if (lifetime === undefined) throw new Error('The Telegram bot is not running.')
    const text = typeof request?.text === 'string' ? request.text : ''
    const paths = Array.isArray(request?.files) ? request.files.map(String) : []
    // A sticker library entry (`{ id, fileId, emoji, setName }`).
    const sticker = typeof request?.sticker?.fileId === 'string' ? request.sticker : undefined
    if (text.trim().length === 0 && paths.length === 0 && sticker === undefined) throw finalError('Nothing to send: give text, files or a sticker.')
    const format = request?.format ?? 'markdown'
    if (!SEND_FORMATS.includes(format)) throw finalError(`Unknown text format ${JSON.stringify(format)}: use ${SEND_FORMATS.join(', ')}.`)
    const silent = request?.silent === true
    const extra = silent ? { disable_notification: true } : {}
    let actions
    if (request?.actions !== undefined && request.actions !== null) {
      try {
        actions = checkActions(request.actions)
      } catch (error) {
        throw finalError(error)
      }
      if (text.trim().length === 0) throw finalError('Action buttons go under a text: give one.')
    }
    const actionToken = actions === undefined ? undefined : actionStore.token()
    let chatId
    let threadId
    try {
      ({ chatId, threadId } = resolveSendTarget(knownTopicKeys(), request?.chat, request?.to))
    } catch (error) {
      throw finalError(error)
    }
    const target = { threadId, name: state.topicNames?.[`${chatId}:${threadId}`] }
    // Read every file first, so a bad path fails before anything is sent.
    const files = []
    for (const path of paths) files.push(await readUploadFile(path))
    const messageIds = []
    try {
      if (text.trim().length > 0) {
        const chunks = splitAnswerText(text.trim())
        for (const [index, chunk] of chunks.entries()) {
          const last = index === chunks.length - 1
          const markup = last && actions !== undefined ? { reply_markup: { inline_keyboard: actionKeyboard(actionToken, actions.buttons) } } : {}
          const result = await sendAnswer(chatId, chunk, signal, threadId, { format, extra: { ...extra, ...markup } })
          if (result?.message_id === undefined) throw new Error('Telegram did not accept the message.')
          messageIds.push(result.message_id)
          if (last && actions !== undefined) await actionStore.add(actionToken, { ...actions, chatId, threadId, messageId: result.message_id })
        }
      }
      if (sticker !== undefined) {
        const result = await call('sendSticker', { chat_id: chatId, ...topicTarget(chatId, threadId), ...extra, sticker: sticker.fileId }, signal)
        if (result?.message_id !== undefined) messageIds.push(result.message_id)
      }
      // The bound session sending into its own topic: present later in the
      // same turn skips these files.
      const own = typeof request?.from?.sessionId === 'string' && state.threads[`${chatId}:${threadId}`] === request.from.sessionId
        ? chatForSession(request.from.sessionId)
        : undefined
      for (const file of files) {
        if (own !== undefined) claimTurnFile(own, own.activeTurn, file.path)
        const result = await uploadFile(chatId, threadId, file, signal, { asVoice: request?.asVoice === true, silent })
        if (result?.message_id !== undefined) messageIds.push(result.message_id)
      }
      // The turn already said something in its topic (a sticker, a file, a
      // message), so an empty final answer needs no "Done" placeholder.
      if (own !== undefined && messageIds.length > 0) markTurnSent(own, own.activeTurn)
    } catch (error) {
      // call() has already dropped the topic's binding and name.
      if (isTopicGone(messageOf(error))) {
        throw finalError(`Telegram thread ${threadId} no longer exists; the bot forgot it.`)
      }
      // Part of it is in Telegram already; sending again would repeat that part.
      throw messageIds.length > 0 ? finalError(`${messageOf(error)} (after ${messageIds.length} message(s) were sent)`) : error
    }
    let sessionId = state.threads[`${chatId}:${threadId}`]
    const sender = senderOf(request?.from)
    let recorded = false
    let recordError
    let note
    if (typeof sessionId !== 'string') {
      // A known topic without a session gets one, as /new would make, so the
      // message is recorded. A topic whose user is choosing a session is left
      // to that choice.
      const chat = await chatFor(chatId, threadId)
      if (chat.bindPickerShown === true) {
        note = 'The topic is waiting for someone to choose its session; the message was only sent to Telegram.'
      } else {
        try {
          chat.cwd = cwdOf()
          await ensureAgent(chat)
          sessionId = chat.sessionId
          info(`opened session ${sessionId} for topic ${threadId} to record a send`)
        } catch (error) {
          recordError = `no session could be opened for the topic: ${messageOf(error)}`
          reportError('topic-send-open', error)
        }
      }
    }
    // Every send is recorded in the bound session, the sender's own included:
    // the Web UI shows that session, and a tool call alone shows neither the
    // picture nor the sticker that went to Telegram.
    if (typeof sessionId === 'string') {
      try {
        const chat = await chatFor(chatId, threadId)
        const agent = ctx.get('agents')?.get(sessionId) ?? await ensureAgent(chat)
        const self = sessionId === request?.from?.sessionId
        const label = self ? ' by this session' : sender.length > 0 ? ` by ${sender}` : ''
        const where = target.name === undefined ? `topic ${threadId}` : `topic "${target.name}"`
        const summary = `Sent to the Telegram ${where}${label}`
        const buttons = actions === undefined ? '' : `[Buttons: ${actions.buttons.map((button) => button.label).join(' · ')}]`
        const body = [text.trim(), buttons, sticker === undefined ? '' : `[Sticker ${describeSticker(sticker)}]`].filter((part) => part.length > 0).join('\n')
        const content = body.length > 0 ? [{ type: 'text', text: body }] : []
        content.push(...await recordedFiles(files))
        if (sticker !== undefined) content.push(...await recordedSticker(sticker, signal))
        // Recording never starts a turn. The model reads it as user-role
        // context; the source says it is a post, not something the user typed.
        recordMessage(agent, {
          id: randomUUID(),
          role: 'user',
          content,
          source: postSource({ summary, chatId, threadId, topic: target.name, from: request?.from, self }),
        })
        recorded = true
      } catch (error) {
        // The message is already in Telegram; report the missing record
        // instead of failing the send.
        recordError = messageOf(error)
        reportError('topic-send-record', error)
      }
    }
    try {
      await sentLog.record({
        chatId,
        threadId,
        topic: target.name ?? null,
        messageIds,
        text: text.trim(),
        files: files.map((file) => file.name),
        ...(sticker === undefined ? {} : { sticker: { id: sticker.id ?? null, emoji: sticker.emoji ?? null, setName: sticker.setName ?? null } }),
        fromSession: typeof request?.from?.sessionId === 'string' ? request.from.sessionId : null,
        job: typeof request?.from?.job === 'string' && request.from.job.trim().length > 0 ? request.from.job.trim() : null,
        label: typeof request?.from?.label === 'string' ? request.from.label : null,
        boundSession: typeof sessionId === 'string' ? sessionId : null,
        recorded,
      })
    } catch (error) {
      reportError('sent-log', error)
    }
    await publishStatus({ lastTopicSend: { threadId, topic: target.name ?? null, at: new Date().toISOString(), recorded } })
    return {
      chatId,
      threadId,
      topic: target.name ?? null,
      sessionId: sessionId ?? null,
      recorded,
      ...(recordError === undefined ? {} : { recordError }),
      ...(note === undefined ? {} : { note }),
      messageIds,
      ...(actionToken === undefined ? {} : { actions: actionToken }),
    }
  }

  /**
   * A press on an action button (src/actions.js): only for the message it
   * was sent with and, when the sender named users, only by one of them;
   * once open and unexpired it is handed to the scheduler as the set's event
   * and the buttons become the outcome. A later press only hears what
   * happened.
   * @param query - callback query.
   * @param ref - callback data after the prefix.
   * @param chatId - chat of the pressed message.
   * @param threadId - its topic.
   * @param signal - runtime lifetime.
   */
  async function handleActionPress(query, ref, chatId, threadId, signal) {
    const reply = (text, alert = true) => call('answerCallbackQuery', { callback_query_id: query.id, ...(text === undefined ? {} : { text, show_alert: alert }) }, signal, 5000).catch(() => {})
    const parsed = parseActionData(ref)
    const entry = parsed === undefined ? undefined : await actionStore.get(parsed.token)
    if (entry === undefined) return reply(tr('These buttons are no longer known.', 'Эти кнопки больше не действуют.'))
    if (entry.chatId !== chatId || entry.threadId !== threadId || entry.messageId !== query.message?.message_id) {
      return reply(tr('These buttons belong to another message.', 'Эти кнопки относятся к другому сообщению.'))
    }
    if (entry.settled !== undefined) return reply(entry.settled.text)
    const button = parsed.index === undefined ? undefined : entry.buttons[parsed.index]
    if (button === undefined) return reply(tr('Unknown button.', 'Неизвестная кнопка.'))
    if (entry.users.length > 0 && !entry.users.includes(String(query.from.id))) {
      return reply(tr('Only the person this was sent to can answer it.', 'Ответить может только тот, кому это отправлено.'))
    }
    if (pressing.has(parsed.token)) return reply()
    pressing.add(parsed.token)
    try {
      if (entry.expires !== undefined && Date.now() >= entry.expires) {
        const text = tr('⌛ Expired', '⌛ Истекло')
        await actionStore.settle(parsed.token, { outcome: 'expired', text })
        await call('editMessageReplyMarkup', { chat_id: chatId, message_id: entry.messageId, reply_markup: { inline_keyboard: outcomeKeyboard(parsed.token, text) } }, signal).catch((error) => reportError('action-edit', error))
        return reply(tr('This has expired; nothing was decided.', 'Срок истёк; ничего не решено.'))
      }
      const publisher = ctx.get('cronJobs')?.controller?.()
      if (publisher === undefined || typeof publisher.emit !== 'function') {
        return reply(tr('The scheduler is not running, so nothing was decided. Try again in a minute.', 'Планировщик не запущен, ничего не решено. Попробуй через минуту.'))
      }
      const principal = telegramUserPrincipal(query.from, { chatId, threadId, topic: state.topicNames?.[`${chatId}:${threadId}`] })
      try {
        publisher.emit({ channel: entry.event, source: 'telegram', key: `telegram-action-${parsed.token}`, data: pressEvent(entry, button, principal, Date.now()) })
      } catch (error) {
        reportError('action-emit', error)
        return reply(tr(`Could not hand this on: ${messageOf(error)}`, `Не удалось передать: ${messageOf(error)}`))
      }
      const who = principal.name ?? (principal.username === undefined ? principal.id : `@${principal.username}`)
      const text = `✓ ${button.label} · ${who}`
      await actionStore.settle(parsed.token, { outcome: 'pressed', action: button.id, by: principal.id, text })
      await call('editMessageReplyMarkup', { chat_id: chatId, message_id: entry.messageId, reply_markup: { inline_keyboard: outcomeKeyboard(parsed.token, text) } }, signal).catch((error) => reportError('action-edit', error))
      return reply(button.label, false)
    } finally {
      pressing.delete(parsed.token)
    }
  }

  /**
   * Create a DM topic in the control chat.
   * @param chatId - chat with Topics enabled.
   * @param name - topic name.
   * @param signal - request lifetime.
   * @returns thread id, or undefined.
   */
  async function createTopic(chatId, name, signal) {
    createTopicSeq += 1
    await publishStatus({ lastCreateTopicCall: { chatId, name, seq: createTopicSeq, at: Date.now() } })
    const clean = shortLabel(name, 120) || 'DSH session'
    for (const candidate of [clean, `${clean} · ${randomUUID().slice(0, 4)}`]) {
      try {
        const topic = await call('createForumTopic', { chat_id: chatId, name: candidate }, signal)
        if (typeof topic?.message_thread_id === 'number') {
          rememberTopicName(chatId, topic.message_thread_id, candidate, true)
          const directTopicId = topic.direct_messages_topic?.topic_id ?? topic.direct_messages_topic_id
          if (typeof directTopicId === 'number') rememberDirectTopic(chatId, topic.message_thread_id, directTopicId)
          return topic.message_thread_id
        }
      } catch (error) {
        const detail = messageOf(error)
        await publishStatus({
          lastCreateTopicError: { chatId, name: clean, candidate, error: detail, at: Date.now() },
        })
        const lower = detail.toLowerCase()
        if (lower.includes('duplicate') || lower.includes('already')) continue
        // Do not mask a concrete Telegram error behind the Threaded-mode hint:
        // BOT_FORUM_CREATE_FORBIDDEN and permission errors need their real text.
        if (/chat is not a forum|forum.*disabled|threaded mode/iu.test(detail)) {
          throw new Error(tr('Enable Threaded mode in @BotFather → Bot Settings, then enable Topics in the bot chat (tap the bot name → Topics).', 'Включи Threaded mode в @BotFather → Bot Settings, затем включи Topics в чате с ботом (имя бота сверху → Topics).'))
        }
        throw new Error(tr(`Telegram could not create a topic: ${detail}`, `Telegram не смог создать topic: ${detail}`))
      }
    }
    return undefined
  }

  /**
   * Read a session title, falling back to a short id.
   * @param sessionId - session id.
   * @returns display title.
   */
  async function sessionTitle(sessionId, header) {
    const title = await storedTitle(ctx, sessionId)
    if (title !== undefined) return title
    const base = typeof header?.cwd === 'string' && header.cwd.length > 0 ? basename(header.cwd) : tr('Session', 'Сессия')
    const date = typeof header?.createdAt === 'number'
      ? new Date(header.createdAt).toLocaleDateString('ru-RU', { day: '2-digit', month: '2-digit' })
      : ''
    return date.length > 0 ? `${base} · ${date}` : `${base} · ${String(sessionId).slice(-6)}`
  }

  /**
   * Post a subagent status message, after what the topic has queued.
   * @param chat - topic state.
   * @param text - status text.
   * @returns the message id, or undefined.
   */
  function postAgentStatus(chat, text) {
    const posted = (chat.answerEdit ?? Promise.resolve()).catch(() => {}).then(async () => {
      // A live card is edited all the time; encrypted chats show no live displays.
      if (encryptsChat(chat.chatId)) return undefined
      try {
        const result = await call('sendMessage', {
          chat_id: chat.chatId,
          ...topicTarget(chat.chatId, chat.threadId),
          text,
          disable_notification: true,
        }, bridgeAbort.signal)
        return typeof result?.message_id === 'number' ? result.message_id : undefined
      } catch (error) {
        if (!bridgeAbort.signal.aborted) warn(`subagent status send failed: ${messageOf(error)}`)
        return undefined
      }
    })
    chat.answerEdit = posted.then(() => {}, () => {})
    return posted
  }

  /**
   * Edit a subagent status message in place.
   * @returns `ok`, `gone` when the message can no longer be edited, or `failed`.
   */
  async function editAgentStatus(chat, messageId, text) {
    try {
      await call('editMessageText', {
        chat_id: chat.chatId,
        message_id: messageId,
        ...(chat.threadId === undefined || chat.threadId === 0 ? {} : { message_thread_id: chat.threadId }),
        text,
      }, bridgeAbort.signal)
      return 'ok'
    } catch (error) {
      const message = messageOf(error)
      if (/not modified/i.test(message)) return 'ok'
      if (/message to edit not found|message can't be edited|message_id_invalid/i.test(message)) return 'gone'
      if (!bridgeAbort.signal.aborted) warn(`subagent status edit failed: ${message}`)
      return 'failed'
    }
  }

  /**
   * Deliver a session preview into its topic.
   * @param record - topic mapping.
   * @param chatId - control chat.
   * @param signal - request lifetime.
   * @returns true when the topic is usable.
   */
  async function deliverSessionTopic(record, chatId, signal) {
    try {
      const preview = (await recentAssistantTexts(ctx, record.sessionId, 1))[0] ?? ''
      const title = await sessionTitle(record.sessionId)
      const delivered = await sendKeyboardMarkdown(
        chatId,
        record.threadId,
        `📂 **${title}**\n\n${preview.length > 0 ? clipPreview(preview) : tr('No assistant messages yet.', 'Пока нет ответов ассистента.')}\n\n${tr('Send a message to continue this session.', 'Напиши сообщение, чтобы продолжить эту сессию.')}`,
        [],
        signal,
      )
      if (delivered === undefined) {
        await publishStatus({ lastTopicDelivery: { threadId: record.threadId, ok: false, reason: 'no result' } })
        return false
      }
      // A direct-message-topic response may carry only direct_messages_topic;
      // learn that id so later sends can use the canonical target.
      rememberDeliveredTopic(chatId, record.threadId, delivered)
      // If Telegram accepted the message but put it in General instead of the
      // stored thread, the topic is gone. A DM-topic response may omit thread
      // fields entirely, so those are accepted when the send used a direct id.
      if (!deliveredToTopic(state.directChats, state.directTopics, chatId, record.threadId, delivered)) {
        await publishStatus({
          lastTopicDelivery: {
            threadId: record.threadId,
            deliveredThreadId: delivered.message_thread_id ?? null,
            deliveredDirectTopicId: delivered.direct_messages_topic?.topic_id ?? null,
            ok: false,
            reason: 'wrong thread',
          },
        })
        return false
      }
      const fieldsMissing = delivered.message_thread_id === undefined && delivered.direct_messages_topic === undefined
      await publishStatus({
        lastTopicDelivery: {
          threadId: record.threadId,
          deliveredThreadId: delivered.message_thread_id ?? null,
          deliveredDirectTopicId: delivered.direct_messages_topic?.topic_id ?? null,
          ...(fieldsMissing ? { fieldsMissing: true } : {}),
          ok: true,
        },
      })
      try {
        await sendMenu(chatId, record.threadId, await chatFor(chatId, record.threadId), signal)
      } catch (error) {
        // The preview already reached the topic; a menu failure is not a
        // reason to create a second topic.
        if (!signal.aborted) reportError('topic-menu', error)
      }
      return true
    } catch (error) {
      if (!signal.aborted) reportError('topic-delivery', error)
      await publishStatus({ lastTopicDelivery: { threadId: record.threadId, ok: false, reason: messageOf(error) } })
      return false
    }
  }

  /** Create a fresh topic for an existing session, even if an old mapping remains. */
  async function openNewTopicForSession(sessionId, chatId, signal) {
    const key = `${chatId}:${sessionId}`
    const inFlight = openingTopics.get(key)
    if (inFlight !== undefined) return inFlight
    const opening = (async () => {
      const records = await ctx.get('sessionQuery')?.listSessions(signal)
      const header = records?.find((entry) => entry.header.id === sessionId)?.header
      const title = await sessionTitle(sessionId)
      const previous = state.sessions[sessionId]
      const threadId = await createTopic(chatId, title, signal)
      if (threadId === undefined) return undefined
      // One session, one topic: the old topic stays in Telegram (and keeps its
      // known name) but no longer shows this session.
      releaseSessionElsewhere(sessionId, `${chatId}:${threadId}`)
      if (previous?.chatId === chatId && typeof previous.threadId === 'number' && previous.threadId !== threadId) {
        delete state.goalPanels?.[`${chatId}:${previous.threadId}`]
      }
      const record = {
        sessionId,
        chatId,
        threadId,
        title,
        ...(header?.cwd === undefined ? {} : { cwd: header.cwd }),
        updatedAt: Date.now(),
      }
      state.sessions[sessionId] = record
      state.threads[`${chatId}:${threadId}`] = sessionId
      await persistState()
      await deliverSessionTopic(record, chatId, signal)
      return record
    })()
    openingTopics.set(key, opening)
    try {
      return await opening
    } finally {
      if (openingTopics.get(key) === opening) openingTopics.delete(key)
    }
  }

  /**
   * Create a fresh Telegram topic for a forked DSH session.
   * @param sessionId - forked session id.
   * @param chatId - control chat.
   * @param title - topic title.
   * @param signal - request lifetime.
   * @returns the new mapping, or undefined.
   */
  async function createForkTopic(sessionId, chatId, title, signal) {
    const records = await ctx.get('sessionQuery')?.listSessions(signal)
    const header = records?.find((entry) => entry.header.id === sessionId)?.header
    const threadId = await createTopic(chatId, title, signal)
    if (threadId === undefined) return undefined
    const record = {
      sessionId,
      chatId,
      threadId,
      title,
      titleLocked: true,
      ...(header?.cwd === undefined ? {} : { cwd: header.cwd }),
      updatedAt: Date.now(),
    }
    state.sessions[sessionId] = record
    state.threads[`${chatId}:${threadId}`] = sessionId
    await persistState()
    forgetChatState(chatId, threadId)
    await send(chatId, `📂 ${tr('Session opened', 'Открыта сессия')} <code>${escapeHtml(sessionId)}</code>`, signal, threadId)
    await deliverSessionTopic(record, chatId, signal)
    return record
  }

  /**
   * Drop any stale in-memory chat state for a newly created topic.
   * @param chatId - control chat.
   * @param threadId - new topic thread.
   */
  function forgetChatState(chatId, threadId) {
    const key = `${chatId}:${threadId}`
    const previous = chats.get(key)
    if (previous !== undefined) chats.delete(key)
  }

  /**
   * Build the next automatic fork title: "<source title> (N)".
   * @param sourceId - source session id.
   * @returns topic title.
   */
  async function nextForkTitle(sourceId) {
    const sourceTitle = await sessionTitle(sourceId)
    const records = await ctx.get('sessionQuery')?.listSessions(bridgeAbort.signal)
    const branch = (records ?? []).filter((entry) => entry.header?.parentSession === sourceId).length + 1
    return shortLabel(`${sourceTitle} (${branch})`, 120)
  }

  /**
   * Fork one session from the /sessions picker into a fresh topic.
   * @param sourceId - source session id.
   * @param chatId - control chat.
   * @param controlThreadId - topic that owns the picker.
   * @param signal - request lifetime.
   * @returns the new topic mapping, or undefined.
   */
  async function forkSessionFromMenu(sourceId, chatId, signal) {
    const controller = ctx.get('sessionController')
    if (controller === undefined || typeof controller.fork !== 'function') {
      throw new Error(tr('Session forking is unavailable in this profile.', 'Форк сессий недоступен в этом профиле.'))
    }
    const result = await controller.fork({ sessionId: sourceId })
    const forkId = typeof result === 'string' ? result : result?.sessionId
    if (typeof forkId !== 'string' || forkId.length === 0) throw new Error(tr('Fork returned no session id.', 'Форк не вернул id сессии.'))
    return createForkTopic(forkId, chatId, await nextForkTitle(sourceId), signal)
  }

  /**
   * Show the workspace picker in the control topic.
   * @param chatId - control chat.
   * @param threadId - control topic thread.
   * @param signal - request lifetime.
   */
  async function showWorkspaces(chatId, threadId, signal, messageId) {
    const registry = ctx.get('workspaceRegistry')
    const workspaces = registry === undefined ? [] : registry.list()
    const rows = workspaces.slice(0, 10).map((workspace) => [{
      text: `📁 ${shortLabel(workspace.title || workspace.path, 44)}`,
      callback_data: `w:${workspace.id}`,
    }])
    rows.push([{ text: tr('🌐 All sessions', '🌐 Все сессии'), callback_data: 'w:all' }])
    await renderMenu(
      chatId,
      threadId,
      messageId,
      `<b>DSH sessions</b>\n\n${tr('Choose a workspace or open all sessions.', 'Выбери workspace или открой все сессии.')}`,
      rows,
      signal,
    )
  }

  /** Return a short, stable callback code for a workspace reference. */
  function workspaceCode(workspaceRef) {
    if (workspaceRef === undefined || workspaceRef === 'all') return 'a'
    for (const [code, value] of workspaceCodes) if (value === workspaceRef) return code
    workspaceCodeSeq += 1
    const code = `w${workspaceCodeSeq}`
    workspaceCodes.set(code, workspaceRef)
    return code
  }

  /** Resolve a callback workspace code back to a workspace id. */
  function workspaceFromCode(code) {
    return code === 'a' ? 'all' : (workspaceCodes.get(code) ?? 'all')
  }

  /**
   * Show sessions in one workspace (or all sessions).
   * @param chatId - control chat.
   * @param threadId - control topic thread.
   * @param workspaceRef - workspace id or `all`.
   * @param signal - request lifetime.
   */
  async function showSessions(chatId, threadId, workspaceRef, signal, messageId) {
    const query = ctx.get('sessionQuery')
    if (query === undefined) {
      await send(chatId, tr('sessionQuery is unavailable in this profile.', 'sessionQuery недоступен в этом профиле.'), signal, threadId)
      return
    }
    const registry = ctx.get('workspaceRegistry')
    const workspace = workspaceRef === 'all' || workspaceRef === undefined ? undefined : registry?.get(workspaceRef)
    const matching = await sessionsInWorkspace(ctx, workspace, 12, signal)
    const rows = []
    if (workspace !== undefined) {
      rows.push([{ text: tr('➕ New session in this workspace', '➕ Новая сессия в этом workspace'), callback_data: `n:${workspace.id}` }])
    }
    for (const record of matching) {
      const title = await sessionTitle(record.header.id, record.header)
      rows.push([{
        text: `${record.live ? '🟢' : '⚪'} ${shortLabel(title, 44)}`,
        callback_data: `s:${workspaceCode(workspaceRef)}:${record.header.id}`,
      }])
    }
    rows.push([{ text: tr('⬅️ Back', '⬅️ Назад'), callback_data: 'w:root' }])
    const label = workspace === undefined ? tr('All sessions', 'Все сессии') : workspace.title
    await renderMenu(
      chatId,
      threadId,
      messageId,
      `<b>${escapeHtml(label)}</b>\n\n${matching.length === 0 ? tr('No sessions.', 'Сессий нет.') : `${tr('Found', 'Найдено')}: ${matching.length}`}`,
      rows,
      signal,
    )
  }

  /**
   * Show one session preview with a Continue button.
   * @param chatId - control chat.
   * @param threadId - control topic thread.
   * @param sessionId - selected session.
   * @param workspaceRef - workspace for the Back button.
   * @param signal - request lifetime.
   */
  async function showSessionPreview(chatId, threadId, sessionId, workspaceRef, signal, messageId) {
    const preview = (await recentAssistantTexts(ctx, sessionId, 1))[0] ?? ''
    const records = await ctx.get('sessionQuery')?.listSessions(signal)
    const record = records?.find((entry) => entry.header.id === sessionId)
    const title = await sessionTitle(sessionId, record?.header)
    const text =
      `**${title}**\n` +
      `${tr('Workspace', 'Workspace')}: \`${String(record?.header.cwd ?? 'unknown').replaceAll('`', '\\`')}\`\n` +
      `${tr('Status', 'Статус')}: ${record?.live ? tr('live', 'активна') : tr('persisted', 'сохранена')}\n\n` +
      `${preview.length > 0 ? clipPreview(preview) : tr('No assistant messages yet.', 'Пока нет ответов ассистента.')}`
    const workspace = ctx.get('workspaceRegistry')?.list()
      ?.find((entry) => entry.path === record?.header.cwd)
    const rows = []
    if (workspace !== undefined) {
      rows.push([{ text: tr('➕ New session in this workspace', '➕ Новая сессия в этом workspace'), callback_data: `n:${workspace.id}` }])
    }
    rows.push([{
      text: tr('▶️ Continue in Telegram', '▶️ Продолжить в Telegram'),
      callback_data: `c:${sessionId}`,
    }])
    rows.push([{
      text: tr('🔀 Continue in Telegram fork', '🔀 Продолжить в Telegram fork'),
      callback_data: `f:${sessionId}`,
    }])
    rows.push([{
      text: tr('⬅️ Back', '⬅️ Назад'),
      callback_data: `w:${workspaceRef}`,
    }])
    await renderMenuMarkdown(chatId, threadId, messageId, text, rows, signal)
  }

  /**
   * Handle one inline-keyboard callback from a control message.
   * @param query - callback query.
   * @param signal - runtime lifetime.
   */
  async function handleCallback(query, signal) {
    const chat = query.message?.chat
    const from = query.from
    const directTopicId = query.message?.direct_messages_topic?.topic_id
    const threadId = query.message?.message_thread_id ?? inferredTopicId(query.message)
    if (chat === undefined || from === undefined) return
    const data = String(query.data ?? '')
    await publishStatus({ lastCallback: data, lastCallbackAt: Date.now() })
    if (!userAllowed(from, allowedUsersOf(config))) {
      await call('answerCallbackQuery', { callback_query_id: query.id, text: tr('Access denied', 'Нет доступа'), show_alert: true }, signal, 5000).catch(() => {})
      return
    }
    if (chat.type === 'private') rememberDirectChat(chat.id)
    if (typeof directTopicId === 'number') rememberDirectTopic(chat.id, threadId, directTopicId)
    const colon = data.indexOf(':')
    const prefix = colon === -1 ? data : data.slice(0, colon)
    const ref = colon === -1 ? '' : data.slice(colon + 1)
    if (prefix === ACTION_PREFIX) {
      await handleActionPress(query, ref, chat.id, threadId, signal)
      return
    }
    await call('answerCallbackQuery', { callback_query_id: query.id }, signal, 5000).catch(() => {})
    try {
      if (prefix === 'a') {
        const [action, id] = ref.split(':')
        const pending = pendingApprovals.get(id)
        if (pending === undefined) {
          await send(chat.id, tr('This approval request is already closed.', 'Этот запрос уже закрыт.'), signal, threadId)
          return
        }
        if (pending.chatId !== chat.id || pending.threadId !== threadId) {
          await send(chat.id, tr('This approval request belongs to another topic.', 'Этот запрос относится к другому topic.'), signal, threadId)
          return
        }
        settleApproval(id, action === 'y' ? 'allowed-once' : 'rejected')
        return
      }
      if (prefix === 'q') {
        await handleQuestionCallback(ref, chat.id, threadId, signal)
        return
      }
      if (prefix === 'o') {
        const chatState = await chatFor(chat.id, threadId)
        if (typeof chatState.sessionId !== 'string') {
          await send(chat.id, tr('This topic is not bound to a session.', 'Этот topic не привязан к сессии.'), signal, threadId)
          return
        }
        if (ref === 'model') await showModelMenu(chatState, signal, query.message.message_id)
        else if (ref === 'effort') await showEffortMenu(chatState, signal, query.message.message_id)
        else if (ref === 'mode') await showModeMenu(chatState, signal, query.message.message_id)
        else if (ref === 'context') await showContext(chatState, signal, query.message.message_id)
        return
      }
      if (prefix === 'b' && ref === 'menu') {
        const chatState = await chatFor(chat.id, threadId)
        await sendMenu(chat.id, threadId, chatState, signal, query.message.message_id)
        return
      }
      if (prefix === 'pp' || prefix === 'mp') {
        const chatState = await chatFor(chat.id, threadId)
        if (typeof chatState.sessionId !== 'string') {
          await send(chat.id, tr('This topic is not bound to a session.', 'Этот topic не привязан к сессии.'), signal, threadId)
          return
        }
        if (prefix === 'pp') {
          await showModelMenu(chatState, signal, query.message.message_id, Number(ref))
        } else {
          const [providerKey, page] = ref.split(':')
          await showProviderModels(chatState, providerKey, Number(page), signal, query.message.message_id)
        }
        return
      }
      if (prefix === 'ms' || prefix === 'e' || prefix === 'p') {
        const chatState = await chatFor(chat.id, threadId)
        if (typeof chatState.sessionId !== 'string') {
          await send(chat.id, tr('This topic is not bound to a session.', 'Этот topic не привязан к сессии.'), signal, threadId)
          return
        }
        if (prefix === 'ms') {
          // Resolve against a fresh catalog: a key only names a model that is
          // still offered, never a stale or guessed one.
          const found = modelByKey(await modelCatalog.load(true), ref)
          if (found === undefined) {
            await send(chat.id, tr('That model is no longer available. Open the model menu again.', 'Эта модель больше недоступна. Открой меню моделей заново.'), signal, threadId)
            return
          }
          await selectModel(chatState, pickedSelection(await currentModel(chatState), found.group.id, found.model))
        } else if (prefix === 'e') {
          const catalog = await modelCatalog.load()
          const current = await currentModel(chatState)
          const model = findModel(catalog, current)?.model
          const choice = effortChoices(model, defaultEffortLabel()).find((entry) => (entry.id ?? '-') === ref)
          if (current === undefined || choice === undefined) {
            await send(chat.id, tr('Unknown effort.', 'Неизвестный effort.'), signal, threadId)
            return
          }
          await selectModel(chatState, { provider: current.provider, model: current.model, ...(choice.id === undefined ? {} : { reasoningEffort: choice.id }) })
        } else {
          const service = ctx.get('permissionPresets')
          const agent = await ensureAgent(chatState)
          if (service !== undefined && typeof service.set === 'function') {
            service.set(agent.session, ref)
            chatState.permission = ref
          } else if (!applyPermissionFallback(chatState, agent, ref)) {
            await send(chat.id, tr('Failed to apply the access mode.', 'Не удалось применить режим доступа.'), signal, threadId)
            return
          }
          await persistPermission(chatState)
        }
        await sendMenu(chat.id, threadId, chatState, signal, query.message.message_id)
        return
      }
      if (prefix === 'tw' || prefix === 'tr' || prefix === 'tn' || prefix === 'tb') {
        const chatState = await chatFor(chat.id, threadId)
        if (isAllThread(threadId)) return
        if (chatState.busy) {
          await send(chat.id, tr('Stop the current task first.', 'Сначала останови текущую задачу.'), signal, threadId)
          return
        }
        if (prefix === 'tr') {
          await showTopicWorkspacePicker(chatState, signal, query.message.message_id)
          return
        }
        if (prefix === 'tb') {
          await bindTopic(chatState, { sessionId: ref }, signal, query.message.message_id)
          return
        }
        const workspace = ctx.get('workspaceRegistry')?.get(ref)
        if (typeof workspace?.path !== 'string' || workspace.path.length === 0) {
          await send(chat.id, tr('Workspace not found. Send /workspace again.', 'Workspace не найден. Отправь /workspace снова.'), signal, threadId)
          return
        }
        if (prefix === 'tw') await showTopicSessionPicker(chatState, workspace, signal, query.message.message_id)
        else await bindTopic(chatState, { cwd: workspace.path }, signal, query.message.message_id)
        return
      }
      if (prefix === 'w') {
        if (ref === 'root') await showWorkspaces(chat.id, threadId, signal, query.message.message_id)
        else if (ref === 'all') await showSessions(chat.id, threadId, 'all', signal, query.message.message_id)
        else await showSessions(chat.id, threadId, ref, signal, query.message.message_id)
        return
      }
      if (prefix === 's') {
        const separator = ref.indexOf(':')
        const code = separator === -1 ? 'a' : ref.slice(0, separator)
        const sessionId = separator === -1 ? ref : ref.slice(separator + 1)
        await showSessionPreview(chat.id, threadId, sessionId, workspaceFromCode(code), signal, query.message.message_id)
        return
      }
      if (prefix === 'n') {
        const registry = ctx.get('workspaceRegistry')
        const target = registry?.get(ref)?.path
        if (typeof target !== 'string' || target.length === 0) {
          await send(chat.id, tr('Workspace not found. Open /sessions again.', 'Workspace не найден. Открой /sessions заново.'), signal, threadId)
          return
        }
        await createNewSessionTopic(chat.id, threadId, signal, target)
        return
      }
      if (prefix === 't') {
        const record = await openNewTopicForSession(ref, chat.id, signal)
        if (record === undefined) {
          await send(chat.id, tr('Failed to create a new topic. Check Topics in chat settings.', 'Не удалось создать новый topic. Проверь Topics в настройках чата.'), signal, threadId)
          return
        }
        await editKeyboard(
          chat.id,
          threadId,
          query.message.message_id,
          `✅ ${tr('New topic for session', 'Новый topic для сессии')} «${escapeHtml(record.title)}».`,
          [],
          signal,
        )
        return
      }
      if (prefix === 'f') {
        const record = await forkSessionFromMenu(ref, chat.id, signal)
        if (record === undefined) {
          await send(chat.id, tr('Failed to create a fork topic. Check Topics in chat settings.', 'Не удалось создать fork-topic. Проверь Topics в настройках чата.'), signal, threadId)
          return
        }
        await editKeyboard(
          chat.id,
          threadId,
          query.message.message_id,
          `✅ ${tr('Session forked in topic', 'Сессия форкнута в topic')} «${escapeHtml(record.title)}».`,
          [],
          signal,
        )
        return
      }
      if (prefix === 'c') {
        // Telegram may keep accepting messages for a topic deleted in the
        // client and even echo the thread id, so reusing it cannot be trusted.
        // Continue from All opens a fresh topic; from inside a topic it stays
        // in that topic. Exactly one creation attempt per Continue: an
        // ambiguous Telegram error after a committed create used to fall back
        // to another create path and leave two topics behind.
        if (!isAllThread(threadId)) {
          // The same path as choosing an existing session for a new topic.
          await bindTopic(await chatFor(chat.id, threadId), { sessionId: ref }, signal, query.message.message_id)
          return
        }
        const record = await openNewTopicForSession(ref, chat.id, signal)
        if (record === undefined) {
          await send(chat.id, tr('Failed to create a topic. Check Topics in chat settings.', 'Не удалось создать topic. Проверь Topics в настройках чата.'), signal, threadId)
          return
        }
        await editKeyboard(
          chat.id,
          threadId,
          query.message.message_id,
          `✅ ${tr('Session opened in topic', 'Сессия открыта в topic')} «${escapeHtml(record.title)}».`,
          [],
          signal,
        )
        return
      }
      await send(chat.id, tr('Unknown button. Open /sessions again.', 'Неизвестная кнопка. Открой /sessions заново.'), signal, threadId)
    } catch (error) {
      const detail = messageOf(error)
      await publishStatus({ lastCallbackError: detail, lastErrorKind: classifyError(error), lastErrorScope: 'callback' })
      // Replying into a deleted topic only produces a second identical error.
      if (!isTopicGone(detail)) {
        await send(chat.id, `❌ ${escapeHtml(detail)}`, signal, threadId)
      }
    }
  }

  /**
   * Create a fresh DSH session in a new topic.
   * @param chatId - control chat.
   * @param controlThreadId - thread that requested creation.
   * @param signal - request lifetime.
   */
  async function createNewSessionTopic(chatId, controlThreadId, signal, cwd, initialText = '', initialAttachments = [], messageId) {
    await publishStatus({ lastCreateTopic: { initialText: initialText.slice(0, 160), controlThreadId } })
    // A command must never be forwarded into a new session as a prompt.
    if (initialText.trim().startsWith('/')) {
      await send(chatId, tr('Unknown command. /help lists commands.', 'Неизвестная команда. /help — список.'), signal, controlThreadId)
      return
    }
    let threadId
    try {
      threadId = await createTopic(chatId, 'New session', signal)
    } catch (error) {
      await send(chatId, `❌ ${escapeHtml(messageOf(error))}`, signal, controlThreadId)
      return
    }
    if (threadId === undefined) {
      await send(chatId, tr('Failed to create a topic.', 'Не удалось создать topic.'), signal, controlThreadId)
      return
    }
    const chatState = await chatFor(chatId, threadId)
    if (typeof cwd === 'string' && cwd.length > 0) chatState.cwd = cwd
    try {
      await ensureAgent(chatState)
      await sendKeyboard(
        chatId,
        threadId,
        tr('🆕 New DSH session. Send the first message.', '🆕 Новая DSH-сессия. Напиши первое сообщение.'),
        [],
        signal,
      )
      await sendMenu(chatId, threadId, chatState, signal)
      if (initialText.trim().length > 0 || initialAttachments.length > 0) await runAgent(chatState, initialText, signal, initialAttachments, messageId)
    } catch (error) {
      await send(chatId, `❌ ${escapeHtml(messageOf(error))}`, signal, controlThreadId)
    }
  }

  /**
   * Detach the current session from a topic. The session stays in DSH and can
   * be bound again later from the session picker.
   * @param chatState - topic state.
   * @param keepPermission - keep the access choice for the next session.
   * @returns the detached session id, if any.
   */
  function releaseTopic(chatState, keepPermission) {
    const previousId = chatState.sessionId
    cancelQuestionsForChat(chatState)
    chatState.pendingPrompts = []
    chatState.steerFollow = false
    // Old agent listeners check boundAgent and go quiet once it changes.
    chatState.boundAgent = undefined
    chatState.sessionId = undefined
    chatState.panelMessageId = undefined
    if (!keepPermission) chatState.permission = undefined
    delete state.threads[chatState.key]
    // The old record would otherwise still point at this topic, and
    // "Continue in Telegram" would reopen it here.
    if (typeof previousId === 'string' && state.sessions[previousId]?.threadId === chatState.threadId) {
      delete state.sessions[previousId]
    }
    return previousId
  }

  /**
   * Remove a session's binding to any topic other than `exceptKey`, so one
   * session is never mirrored into two topics.
   * @param sessionId - session that moves.
   * @param exceptKey - topic key that keeps it.
   */
  function releaseSessionElsewhere(sessionId, exceptKey) {
    for (const [key, bound] of Object.entries(state.threads)) {
      if (bound !== sessionId || key === exceptKey) continue
      delete state.threads[key]
      const other = chats.get(key)
      if (other !== undefined) {
        other.sessionId = undefined
        other.boundAgent = undefined
        other.permission = undefined
      }
    }
  }

  /**
   * Drop everything the bot keeps about a topic Telegram says no longer exists
   * (its session binding, its name and its live bridge state), so stale topics
   * clean themselves up instead of failing on every later call. The session
   * stays in DSH and can be bound to another topic.
   * @param chatId - chat that held the topic.
   * @param threadId - the deleted topic's thread id.
   * @param method - Bot API method that reported it, for the log.
   * @returns whether anything was dropped.
   */
  function forgetGoneTopic(chatId, threadId, method) {
    if (typeof threadId !== 'number' || isAllThread(threadId)) return false
    const key = `${chatId}:${threadId}`
    const sessionId = state.threads[key]
    const chat = chats.get(key)
    const named = state.topicNames?.[key] !== undefined || state.goalPanels?.[key] !== undefined
    const records = Object.entries(state.sessions).filter(([, record]) => String(record?.chatId) === String(chatId) && record?.threadId === threadId)
    if (sessionId === undefined && chat === undefined && !named && records.length === 0) return false
    if (chat !== undefined) {
      releaseTopic(chat, false)
      chat.bindPrompts = []
      chats.delete(key)
    }
    delete state.threads[key]
    for (const [id] of records) delete state.sessions[id]
    const dropped = new Set([sessionId, ...records.map(([id]) => id)])
    for (const [goalId, origin] of Object.entries(state.goalOrigins ?? {})) {
      if (dropped.has(origin?.sessionId)) delete state.goalOrigins[goalId]
    }
    delete state.topicNames?.[key]
    delete state.directTopics?.[key]
    delete state.goalPanels?.[key]
    info(`Telegram topic ${threadId} no longer exists (${method}); dropped its binding${typeof sessionId === 'string' ? ` to ${sessionId}` : ''} and name`)
    void persistState()
    return true
  }

  /**
   * Bind a fresh DSH session to an existing topic in the same workspace. The
   * previous session stays in DSH as history.
   * @param chatState - current topic state.
   * @param signal - request lifetime.
   */
  async function startNewSessionInTopic(chatState, signal) {
    const previous = typeof chatState.sessionId === 'string' ? state.sessions[chatState.sessionId] : undefined
    const cwd = chatState.cwd ?? previous?.cwd ?? defaultWorkspaceCwd()
    const title = previous?.title
    // The new session starts on the model last picked in this topic's model
    // menu, else on the current default. Copying the old session's model carried
    // an old default forward after the default changed (2026-11-12).
    const model = state.pickedModels?.[`${chatState.chatId}:${chatState.threadId}`]
    const previousId = releaseTopic(chatState, true)
    chatState.cwd = cwd
    await persistState()
    await ensureAgent(chatState, { model })
    const record = state.sessions[chatState.sessionId]
    if (record !== undefined && typeof title === 'string' && title.length > 0) {
      record.title = title
      await persistState()
    }
    await send(
      chatState.chatId,
      `🆕 ${tr('New session started in this topic.', 'В этом топике начата новая сессия.')}` +
        (typeof previousId === 'string'
          ? `\n${tr('The previous session stays in DSH', 'Предыдущая сессия осталась в DSH')}: <code>${escapeHtml(previousId)}</code>`
          : ''),
      signal,
      chatState.threadId,
    )
    await sendMenu(chatState.chatId, chatState.threadId, chatState, signal)
  }

  /**
   * Ask which workspace an unbound topic (or /workspace) should use.
   * @param chatState - topic state.
   * @param signal - request lifetime.
   * @param messageId - picker message to edit, if any.
   */
  async function showTopicWorkspacePicker(chatState, signal, messageId) {
    const workspaces = listWorkspaces(ctx).slice(0, 10)
    const currentCwd = typeof chatState.sessionId === 'string' ? chatState.cwd : undefined
    const rows = workspaces.map((workspace) => [{
      text: `${workspace.path === currentCwd ? '✅' : '📁'} ${shortLabel(workspace.title || basename(workspace.path), 44)}`,
      callback_data: `tw:${workspace.id}`,
    }])
    await renderMenu(
      chatState.chatId,
      chatState.threadId,
      messageId,
      `<b>${tr('Which workspace should this topic use?', 'Какой workspace использовать в этом топике?')}</b>`,
      rows,
      signal,
    )
  }

  /**
   * Ask whether to start a new session in a workspace or bind an existing one.
   * @param chatState - topic state.
   * @param workspace - chosen workspace.
   * @param signal - request lifetime.
   * @param messageId - picker message to edit.
   */
  async function showTopicSessionPicker(chatState, workspace, signal, messageId) {
    const records = await sessionsInWorkspace(ctx, workspace, 8, signal)
    const rows = [[{ text: tr('🆕 New session', '🆕 Новая сессия'), callback_data: `tn:${workspace.id}` }]]
    for (const record of records) {
      const id = record.header.id
      const title = await sessionTitle(id, record.header)
      const boundHere = chatState.sessionId === id
      const boundElsewhere = !boundHere && Object.entries(state.threads).some(([key, bound]) => bound === id && key !== chatState.key)
      const mark = boundHere ? '✅' : boundElsewhere ? '🔗' : record.live ? '🟢' : '⚪'
      rows.push([{ text: `${mark} ${shortLabel(title, 44)}`, callback_data: `tb:${id}` }])
    }
    rows.push([{ text: tr('⬅️ Back', '⬅️ Назад'), callback_data: 'tr:' }])
    await renderMenu(
      chatState.chatId,
      chatState.threadId,
      messageId,
      `<b>${escapeHtml(workspace.title || basename(workspace.path))}</b>\n\n` +
        tr('Start a new session, or continue an existing one in this topic.', 'Начни новую сессию или продолжи существующую в этом топике.') +
        (records.some((record) => Object.entries(state.threads).some(([key, bound]) => bound === record.header.id && key !== chatState.key))
          ? `\n🔗 ${tr('is bound to another topic and moves here.', 'привязана к другому топику и переедет сюда.')}`
          : ''),
      rows,
      signal,
    )
  }

  /**
   * Remember a message sent before the topic has a session and ask for the
   * workspace once. The message runs after the topic is bound.
   * @param chatState - unbound topic state.
   * @param prompt - text, attachments and Telegram message id.
   * @param signal - request lifetime.
   */
  async function askTopicBinding(chatState, prompt, signal) {
    chatState.bindPrompts ??= []
    if (prompt !== undefined) chatState.bindPrompts.push(prompt)
    if (listWorkspaces(ctx).length === 0) {
      await bindTopic(chatState, { cwd: defaultWorkspaceCwd() }, signal)
      return
    }
    if (chatState.bindPickerShown === true) {
      await send(chatState.chatId, tr('Choose a workspace above first; your message is sent after that.', 'Сначала выбери workspace выше; сообщение отправится после этого.'), signal, chatState.threadId)
      return
    }
    chatState.bindPickerShown = true
    await showTopicWorkspacePicker(chatState, signal)
  }

  /**
   * Bind a topic to a new session in a workspace or to an existing session,
   * then send the messages that waited for the binding.
   * @param chatState - topic state.
   * @param target - `{ cwd }` for a new session or `{ sessionId }`.
   * @param signal - request lifetime.
   * @param messageId - picker message to replace with the result.
   */
  async function bindTopic(chatState, target, signal, messageId) {
    if (typeof target.sessionId === 'string') {
      const otherBusy = [...chats.values()].some((other) => other !== chatState && other.sessionId === target.sessionId && other.busy)
      if (otherBusy) {
        await send(chatState.chatId, tr('That session is working in another topic. Try again when it finishes.', 'Эта сессия сейчас работает в другом топике. Попробуй, когда она закончит.'), signal, chatState.threadId)
        return
      }
    }
    if (typeof target.sessionId === 'string' && target.sessionId === chatState.sessionId) {
      if (messageId !== undefined) await editKeyboard(chatState.chatId, chatState.threadId, messageId, `✅ ${tr('This topic already uses that session.', 'Этот топик уже использует эту сессию.')}`, [], signal)
      return
    }
    releaseTopic(chatState, false)
    let label
    if (typeof target.sessionId === 'string') {
      const records = await ctx.get('sessionQuery')?.listSessions(signal)
      const header = records?.find((entry) => entry.header.id === target.sessionId)?.header
      const title = await sessionTitle(target.sessionId, header)
      releaseSessionElsewhere(target.sessionId, chatState.key)
      chatState.cwd = header?.cwd
      await bindSession(chatState, target.sessionId, title, header?.cwd)
      await ensureAgent(chatState)
      label = title
    } else {
      chatState.cwd = target.cwd
      await persistState()
      await ensureAgent(chatState)
      label = tr('New session', 'Новая сессия')
    }
    chatState.bindPickerShown = false
    const where = typeof chatState.cwd === 'string' ? basename(chatState.cwd) : '?'
    const text = `✅ <b>${escapeHtml(label)}</b>\n${tr('Workspace', 'Workspace')}: <code>${escapeHtml(where)}</code>`
    if (messageId === undefined || !await editKeyboard(chatState.chatId, chatState.threadId, messageId, text, [], signal)) {
      await send(chatState.chatId, text, signal, chatState.threadId)
    }
    await sendMenu(chatState.chatId, chatState.threadId, chatState, signal)
    const waiting = (chatState.bindPrompts ?? []).splice(0)
    for (const prompt of waiting) {
      await runAgent(chatState, prompt.text, signal, prompt.attachments ?? [], prompt.messageId)
    }
  }

  /**
   * Handle one authorized Telegram message and dispatch its command or prompt.
   * @param message - Telegram message.
   * @param signal - runtime lifetime.
   * @param type - Telegram update key, for diagnostics.
   * @returns resolves after the reply attempt.
   */
  /**
   * Opens one private-chat message for Lumigram's encrypted chats before the
   * bot handles it: a key message is answered with ours, an encrypted text or
   * file becomes the message it holds (`lumigramMarks` keeps how it arrived),
   * and a plain message means the person's lock is off.
   * @param message - Bot API message from an allowed private chat.
   * @param signal - request lifetime.
   * @param threadId - topic thread.
   * @returns the message to handle (the same one when nothing was encrypted),
   *   or undefined when it was handled here.
   */
  async function openEncrypted(message, signal, threadId) {
    const lumigram = lumigramOf()
    await lumigramReady
    const chatId = message.chat.id
    let seen
    try {
      seen = await lumigram.receive(message, { download: (fileId) => downloadTelegramFile(fileId, signal) })
    } catch (error) {
      reportError('lumigram', error)
      seen = { type: 'failed', reason: error.code ?? 'internal' }
    }
    switch (seen.type) {
      case 'message':
        lumigramMarks.set(seen.message, seen.marker)
        return seen.message
      case 'key':
        await answerKeyMessage(message, seen, signal, threadId)
        return undefined
      case 'sas':
        // Emoji are compared over a channel the other side can't touch; a bot only has this chat.
        if (seen.kind === 'start') {
          await sendPlain(chatId, sasCancelText(seen.transaction), signal, threadId)
          await sendPlain(chatId, tr('Emoji verification needs a person on the other phone. Compare the safety code instead: /pgp code', 'Проверка по эмодзи требует человека на втором телефоне. Сверь код безопасности: /pgp code'), signal, threadId)
        }
        return undefined
      case 'verifiedNote':
        if (seen.valid) await noteInTopic(chatId, threadId, `Lumigram: ${personOf(chatId)} marked my key as verified.`, 'Lumigram: they verified my key')
        return undefined
      case 'failed':
        await sendPlain(chatId, seen.key
          ? `🔑 ${tr('I could not use that key', 'Не получилось использовать этот ключ')} (${seen.reason}).`
          : `🔒 ${tr('I could not open that encrypted message', 'Не получилось открыть это зашифрованное сообщение')} (${seen.reason}).`, signal, threadId)
        return undefined
      default:
        // Plain bot commands come from the command menu, which an encrypted chat may still send plain.
        if (seen.keepMode !== true && !/^\/\w/u.test(message.text ?? '')) await lumigram.notePlain(chatId)
        return message
    }
  }

  /**
   * Their key message: ours goes back (their key message is their invitation,
   * and the bot's answer is its consent), and a new or changed key is noted in
   * the topic's session.
   */
  async function answerKeyMessage(message, seen, signal, threadId) {
    const chatId = message.chat.id
    const name = personOf(chatId)
    const fingerprint = groupedFingerprint(seen.entry.key?.fingerprint ?? '')
    if (seen.change === 'earlier') return
    if (seen.change === 'revoked') {
      await sendPlain(chatId, tr('🔑 Your key was revoked, so my replies here are not encrypted any more.', '🔑 Твой ключ отозван, поэтому мои ответы здесь больше не шифруются.'), signal, threadId)
      await noteInTopic(chatId, threadId, `Lumigram: ${name} revoked their key ${fingerprint}; replies in this chat are plain again.`, 'Lumigram: their key was revoked')
      return
    }
    const text = await lumigramOf().keyMessage(chatId, tr)
    await callTelegram('sendMessage', { chat_id: chatId, ...topicTarget(chatId, threadId), text, link_preview_options: { is_disabled: true } }, signal)
    if (seen.change === 'new') {
      await noteInTopic(chatId, threadId, `Lumigram: ${name} turned on encrypted messages in this Telegram chat and my key went back to them. Their key: ${fingerprint}${seen.entry.key?.pq ? ' (post-quantum)' : ''}. Messages in this chat are now encrypted while they write encrypted; Telegram carries only ciphertext, the text still reaches this session.`, 'Lumigram: encrypted chat started')
    } else if (seen.change === 'switched') {
      await noteInTopic(chatId, threadId, `Lumigram: ${name}'s key changed from ${groupedFingerprint(seen.previous?.fingerprint ?? '')} to ${fingerprint}, and the old key did not vouch for the new one. It is used from now on, as Signal does; it is no longer marked verified. /pgp code shows the new safety code to compare.`, 'Lumigram: their key changed')
    }
  }

  /**
   * Record a note in the session of a topic, if it has one.
   * @param chatId - Telegram chat.
   * @param threadId - topic thread.
   * @param text - note for the model and for search.
   * @param summary - one-line label the Web UI shows.
   */
  async function noteInTopic(chatId, threadId, text, summary) {
    const sessionId = state.threads[`${chatId}:${threadId}`]
    if (typeof sessionId !== 'string') return
    const chat = await chatFor(chatId, threadId)
    if (chat.sessionId !== sessionId) return
    const agent = ctx.get('agents')?.get(sessionId) ?? await ensureAgent(chat).catch(() => undefined)
    if (agent?.session !== undefined) recordNote(agent, text, summary)
  }

  /**
   * `/pgp`: the chat's encryption status; `code` the safety code; `verified`
   * marks their key verified after comparing it; `key` sends our key again;
   * `forget` forgets their key.
   */
  async function pgpCommand(chat, threadId, sub, signal) {
    const lumigram = lumigramOf()
    const reply = (text) => sendPlain(chat.id, text, signal, threadId)
    if (lumigram === undefined) {
      await reply(tr('Encrypted messages are off: lumigramProgram and lumigramKeyFile are not set.', 'Шифрование выключено: не заданы lumigramProgram и lumigramKeyFile.'))
      return
    }
    if (chat.type !== 'private') {
      await reply(tr('Encrypted messages work in private chats only.', 'Шифрование работает только в личных чатах.'))
      return
    }
    await lumigramReady
    const entry = lumigram.entry(chat.id)
    let own
    try {
      own = await lumigram.ownKey()
    } catch (error) {
      await reply(`🔒 ${tr('My key cannot be used', 'Мой ключ нельзя использовать')}: ${messageOf(error)}`)
      return
    }
    if (sub === 'key') {
      const text = await lumigram.keyMessage(chat.id, tr)
      await callTelegram('sendMessage', { chat_id: chat.id, ...topicTarget(chat.id, threadId), text, link_preview_options: { is_disabled: true } }, signal)
      return
    }
    if (sub === 'forget') {
      await lumigram.forget(chat.id)
      await reply(tr('I forgot your key; my replies here are plain. To start again, use Send My Key Again in Lumigram (the chat\'s Encryption screen, Advanced).', 'Твой ключ забыт; мои ответы здесь без шифрования. Чтобы начать снова, нажми Send My Key Again в Lumigram (экран Encryption чата, Advanced).'))
      return
    }
    if (entry.key === undefined) {
      await reply(tr('No key from you yet. Tap the lock in Lumigram in this chat to start encrypted messages.', 'Твоего ключа ещё нет. Нажми на замок в Lumigram в этом чате, чтобы включить шифрование.'))
      return
    }
    if (sub === 'code') {
      const code = await lumigram.safetyCode(chat.id)
      await reply(`${tr('Safety code (compare it with Verify on this chat\'s Encryption screen in Lumigram)', 'Код безопасности (сверь с Verify на экране Encryption этого чата в Lumigram)')}:\n\n${code}\n\n${tr('It proves something only if you read one of the two copies somewhere Telegram does not carry, such as the DSH Web UI, where this session has it too.', 'Он что-то доказывает, только если одну из копий прочитать там, где нет Telegram, например в DSH Web UI: в этой сессии он тоже есть.')}`)
      await noteInTopic(chat.id, threadId, `Lumigram safety code for this chat with ${personOf(chat.id)}: ${code}`, 'Lumigram safety code')
      return
    }
    if (sub === 'verified') {
      await lumigram.update(chat.id, (e) => {
        e.verified = true
        delete e.replaced
      })
      // The note holds only the two public fingerprints, signed. Encrypted it would not fit one message once
      // post-quantum, and Lumigram reads such a note only from a message, so it goes as it is.
      await callTelegram('sendMessage', { chat_id: chat.id, ...topicTarget(chat.id, threadId), text: await lumigram.verifiedNoteFromUs(chat.id), link_preview_options: { is_disabled: true } }, signal)
      await reply(tr('Marked your key verified. If it changes, I will say so.', 'Твой ключ отмечен как проверенный. Если он изменится, я скажу.'))
      return
    }
    const lines = [
      `🔒 ${tr('Encrypted messages (Lumigram)', 'Шифрование (Lumigram)')}: ${lumigram.encrypts(chat.id) ? tr('my replies here are encrypted', 'мои ответы здесь зашифрованы') : tr('my replies here are plain (your last message was)', 'мои ответы здесь без шифрования (как твоё последнее сообщение)')}`,
      `${tr('Your key', 'Твой ключ')}: ${groupedFingerprint(entry.key.fingerprint)}${entry.key.pq ? ' (post-quantum)' : ''}${entry.verified ? ` ✅ ${tr('verified', 'проверен')}` : ''}${entry.revoked ? ` ⚠️ ${tr('revoked', 'отозван')}` : ''}`,
      `${tr('My key', 'Мой ключ')}: ${groupedFingerprint(own.fingerprint)}${own.pq ? ' (post-quantum)' : ''}`,
      '',
      tr('/pgp code: safety code · /pgp verified: mark your key verified · /pgp key: my key again · /pgp forget: forget your key', '/pgp code: код безопасности · /pgp verified: отметить ключ проверенным · /pgp key: мой ключ ещё раз · /pgp forget: забыть твой ключ'),
    ]
    await reply(lines.join('\n'))
  }

  async function handleMessage(message, signal, type = 'message') {
    const text = message.text
    const from = message.from
    const chat = message.chat
    // Publish before every guard: if Telegram delivers an unusual update, the
    // status file must still show that it arrived and what kind it was.
    await publishStatus({
      lastMessageAt: Date.now(),
      lastChatId: chat?.id ?? null,
      lastFromId: from?.id ?? null,
      lastUpdateType: type,
      lastThreadId: message.message_thread_id ?? inferredTopicId(message) ?? null,
      lastOutcome: 'received',
      detail: '',
    })
    const directTopicId = message.direct_messages_topic?.topic_id
    const threadId = message.message_thread_id ?? inferredTopicId(message)
    // A new message in the topic pushes its subagent card down.
    if (type !== 'edited_message' && chat !== undefined && Number.isSafeInteger(message.message_id)) {
      agentBoards.noteMessage(`${chat.id}:${threadId ?? 0}`, message.message_id)
    }
    const announced = topicNameOf(message)
    try {
      if (chat !== undefined && chatAllowed(chat, allowedChatsOf(config))) {
        rememberChatName(chat)
        if (announced !== undefined && typeof threadId === 'number') rememberTopicName(chat.id, threadId, announced.name, announced.authoritative)
      }
    } catch {
      // A malformed allowlist is reported by the main check below.
    }
    const hasAttachment = downloadableFile(message) !== undefined
    // A forward is a prompt even when its media cannot be attached (video,
    // voice, poll...): the agent still learns what was forwarded and from whom.
    const forwarded = isForwarded(message)
    if (((text === undefined || text.length === 0) && !hasAttachment && !forwarded) || from === undefined || chat === undefined) {
      await publishStatus({ lastOutcome: 'ignored' })
      return
    }

    const allowedUsers = allowedUsersOf(config)
    const allowedChats = allowedChatsOf(config)
    let allowedUser
    let allowedChat
    try {
      allowedUser = userAllowed(from, allowedUsers)
      allowedChat = chatAllowed(chat, allowedChats)
    } catch (error) {
      await publishStatus({ lastOutcome: 'handler-error', detail: messageOf(error) })
      throw error
    }
    await publishStatus({
      lastOutcome: allowedUser && allowedChat ? 'allowed' : 'denied',
    })
    if (allowedUser && allowedChat) {
      if (chat.type === 'private') rememberDirectChat(chat.id)
      if (typeof directTopicId === 'number') rememberDirectTopic(chat.id, threadId, directTopicId)
    }
    if (!allowedUser || !allowedChat) {
      // Setup hint: an empty user list is the first-run state. Tell a private
      // caller their ids once, so they can be pasted into Settings. Once the
      // list is non-empty, unauthorized callers get no response.
      if (allowedUsers.length === 0 && chat.type === 'private') {
        await send(
          chat.id,
          tr(
            `Setup mode.\nYour user id: <code>${from.id}</code>\nYour chat id: <code>${chat.id}</code>\n\nAdd the user id to <b>Settings → Telegram → Allowed users</b>, then press Restart.\n\nBefore opening sessions, enable <b>Threaded mode</b> in @BotFather → Bot Settings.`,
            `Режим настройки.\nТвой user id: <code>${from.id}</code>\nТвой chat id: <code>${chat.id}</code>\n\nДобавь user id в <b>Settings → Telegram → Allowed users</b> и нажми Restart.\n\nПеред открытием сессий включи <b>Threaded mode</b> в @BotFather → Bot Settings.`,
          ),
          signal,
          threadId,
        )
      }
      return
    }
    // An encrypted message (Lumigram) is opened first; the rest of the bot sees what it says.
    if (chat.type === 'private' && type !== 'edited_message' && !lumigramMarks.has(message) && lumigramOf() !== undefined) {
      const opened = await openEncrypted(message, signal, threadId)
      if (opened === undefined) return
      if (opened !== message) return handleMessage(opened, signal, type)
    }

    const chatState = await chatFor(chat.id, threadId)
    // Forwarded text is content, never an answer to a pending question or a command.
    if (!forwarded && await consumeQuestionReply(chatState, text ?? '', signal)) return
    const inSession = typeof chatState.sessionId === 'string'
    if (hasAttachment || forwarded) {
      // A file in All follows the same path as text: create one session topic.
      if (hasAttachment && !inSession && !isAllThread(threadId)) {
        await send(chat.id, tr('Open a session first: /sessions.', 'Сначала открой сессию: /sessions.'), signal, threadId)
        return
      }
      try {
        const prompt = await promptFrom(message, signal, chatState.sessionId)
        if (forwarded) batchForward(chatState, chat.id, threadId, prompt, signal)
        else await dispatchPrompt(chatState, chat.id, threadId, prompt, signal)
      } catch (error) {
        await send(chat.id, `❌ ${escapeHtml(messageOf(error))}`, signal, threadId)
      }
      return
    }
    const parts = text.trim().split(/\s+/u)
    const command = normalizeCommand(parts[0])
    await publishStatus({
      lastCommand: command,
      lastMessageText: text.slice(0, 160),
      lastInSession: inSession,
      lastThreadId: threadId ?? null,
    })

    const topicKey = `${chat.id}:${threadId}`
    const freshTopic = !isAllThread(threadId) && !inSession && chatState.bindPickerShown !== true
      && (chatState.bindPrompts?.length ?? 0) === 0
    if (isAutoCommandTopic(command, text, state.topicNames?.[topicKey], freshTopic)) {
      await answerInAll(message, signal, type)
      return
    }

    if (text.startsWith('🤖 Model:')) {
      if (!inSession) await send(chat.id, tr('Open a session first: /sessions.', 'Сначала открой сессию: /sessions.'), signal, threadId)
      else await showModelMenu(chatState, signal)
      return
    }
    if (text.startsWith('🧠 Effort:')) {
      if (!inSession) await send(chat.id, tr('Open a session first: /sessions.', 'Сначала открой сессию: /sessions.'), signal, threadId)
      else await showEffortMenu(chatState, signal)
      return
    }
    if (text.startsWith('🛡 Mode:')) {
      if (!inSession) await send(chat.id, tr('Open a session first: /sessions.', 'Сначала открой сессию: /sessions.'), signal, threadId)
      else await showModeMenu(chatState, signal)
      return
    }
    if (text.startsWith('📚 Context:')) {
      if (!inSession) await send(chat.id, tr('Open a session first: /sessions.', 'Сначала открой сессию: /sessions.'), signal, threadId)
      else await showContext(chatState, signal)
      return
    }

    if (command === '/start' || command === '/help') {
      await send(
        chat.id,
        `<b>DeepSeek Harness Telegram bot</b>\n\n` +
          `✅ <b>${tr('Telegram bot enabled', 'Telegram-бот включён')}</b>\n` +
          `${tr('Connected as', 'Подключён как')} @${me?.username ?? 'unknown'}.\n` +
          `Your user id: <code>${from.id}</code>\n` +
          `This chat id: <code>${chat.id}</code>\n` +
          `${tr('Topic', 'Топик')}: <code>${threadId ?? 0}</code>\n\n` +
          (inSession
            ? `${tr('Current session', 'Текущая сессия')}: <code>${chatState.sessionId}</code>\n`
            : isAllThread(threadId)
              ? `${tr('To start a conversation, create a topic and send a message in it, or just send a message here in All: Telegram makes a topic for it. In the topic, pick the workspace, then a new session or an existing one. /sessions opens existing sessions in new topics.', 'Чтобы начать разговор, создай топик и напиши в него, или просто напиши здесь, в All: Telegram сам создаст для сообщения топик. В топике выбери workspace, затем новую или существующую сессию. /sessions открывает существующие сессии в новых топиках.')}\n`
              : `${tr('This topic has no session yet. Send a message to choose a workspace.', 'У этого топика ещё нет сессии. Напиши сообщение, чтобы выбрать workspace.')}\n`) +
          `\n<b>${tr('First run', 'Первый запуск')}:</b> @BotFather → Bot Settings → <b>Threaded mode</b> → ${tr('Enable', 'Включить')}.\n` +
          `${tr('Commands', 'Команды')}: /sessions, /new, /workspace, /current, /menu, /rename, /topic, /fork, /last, /agents, /clear, /stop, /restart, /status, /id, /ping, /goal${lumigramOf() === undefined ? '' : ', /pgp'}.`,
        signal,
        threadId,
      )
      return
    }
    if (command === '/pgp') {
      await pgpCommand(chat, threadId, (parts[1] ?? '').toLowerCase(), signal)
      return
    }
    if (command === '/id') {
      await send(
        chat.id,
        `${tr('User', 'Пользователь')}: <code>${from.id}</code>\n${tr('Chat', 'Чат')}: <code>${chat.id}</code>\n${tr('Topic', 'Топик')}: <code>${threadId ?? 0}</code>`,
        signal,
        threadId,
      )
      return
    }
    if (command === '/topic') {
      const sub = (parts[1] ?? '').toLowerCase()
      if (sub === 'delete') {
        const target = parts.slice(2).join(' ').trim()
        if (target.length === 0) {
          await send(chat.id, tr('Usage: <code>/topic delete &lt;name|thread id&gt;</code>', 'Использование: <code>/topic delete &lt;имя|thread id&gt;</code>'), signal, threadId)
          return
        }
        let resolved
        try {
          resolved = resolveTopicTarget(state.topicNames, chat.id, target)
        } catch (error) {
          await send(chat.id, `❌ ${escapeHtml(messageOf(error))}`, signal, threadId)
          return
        }
        if (isAllThread(resolved.threadId)) {
          await send(chat.id, tr('The All topic cannot be deleted.', 'Топик All удалить нельзя.'), signal, threadId)
          return
        }
        const replyThread = resolved.threadId === threadId ? undefined : threadId
        try {
          await call('deleteForumTopic', { chat_id: chat.id, message_thread_id: resolved.threadId }, signal)
          forgetGoneTopic(chat.id, resolved.threadId, '/topic delete')
          await send(chat.id, `🗑 ${tr('Topic deleted', 'Topic удалён')}: <b>${escapeHtml(resolved.name ?? String(resolved.threadId))}</b>`, signal, replyThread)
        } catch (error) {
          const detail = messageOf(error)
          if (isTopicGone(detail)) {
            forgetGoneTopic(chat.id, resolved.threadId, '/topic delete')
            await send(
              chat.id,
              `🗑 ${tr('Topic was already deleted by Telegram', 'Telegram уже удалил topic')}: <b>${escapeHtml(resolved.name ?? String(resolved.threadId))}</b>\n` +
                tr(
                  'If it still shows in the Telegram client, clear the client cache or delete it from another official client. Bot API cannot remove a topic that reports TOPIC_ID_INVALID.',
                  'Если он всё ещё виден в клиенте — очисти кэш Telegram или удали его из другого официального клиента. Bot API не может удалить topic, который отвечает TOPIC_ID_INVALID.',
                ),
              signal,
              replyThread,
            )
          } else {
            await send(chat.id, `❌ ${escapeHtml(detail)}`, signal, threadId)
          }
        }
        return
      }
      if (sub === 'wipe') {
        const keys = new Set([...Object.keys(state.threads), ...Object.keys(state.topicNames ?? {})]
          .filter((key) => key.startsWith(`${chat.id}:`))
          .filter((key) => !isAllThread(Number(key.slice(String(chat.id).length + 1)))))
        if (keys.size === 0) {
          await send(chat.id, tr('No known topics to delete.', 'Известных topic для удаления нет.'), signal, threadId)
          return
        }
        if ((parts[2] ?? '').toLowerCase() !== 'confirm') {
          await send(
            chat.id,
            `⚠️ ${tr('This deletes', 'Это удалит')} <b>${keys.size}</b> ${tr('topics and all their messages.', 'topic и все сообщения в них.')}
` +
              tr('Send <code>/topic wipe confirm</code> to continue.', 'Отправь <code>/topic wipe confirm</code>, чтобы продолжить.'),
            signal,
            threadId,
          )
          return
        }
        // Answer in All: the command's own topic may be one of the deleted ones.
        await send(chat.id, `🧹 ${tr('Deleting', 'Удаляю')} ${keys.size} ${tr('topics…', 'topic…')}`, signal, undefined)
        let deleted = 0
        const failed = []
        for (const key of keys) {
          const targetThread = Number(key.slice(String(chat.id).length + 1))
          try {
            await call('deleteForumTopic', { chat_id: chat.id, message_thread_id: targetThread }, signal)
            forgetGoneTopic(chat.id, targetThread, '/topic wipe')
            deleted += 1
          } catch (error) {
            failed.push(targetThread)
            warn(`topic wipe failed for ${targetThread}: ${messageOf(error)}`)
          }
        }
        await send(
          chat.id,
          `🗑 ${tr('Deleted', 'Удалено')}: ${deleted}` +
            (failed.length === 0 ? '' : `
⚠️ ${tr('Failed', 'Не удалось')}: ${failed.join(', ')}`),
          signal,
          undefined,
        )
        return
      }
      await send(chat.id, tr('Usage: <code>/topic delete &lt;name&gt;</code> or <code>/topic wipe</code>', 'Использование: <code>/topic delete &lt;имя&gt;</code> или <code>/topic wipe</code>'), signal, threadId)
      return
    }
    if (command === '/menu') {
      if (!inSession) await send(chat.id, tr('The menu is available in a session topic.', 'Меню доступно в topic сессии.'), signal, threadId)
      else await sendMenu(chat.id, threadId, chatState, signal, undefined, true)
      return
    }
    if (command === '/sessions') {
      await showWorkspaces(chat.id, threadId, signal)
      return
    }
    if (command === '/new') {
      if (isAllThread(threadId)) {
        await createNewSessionTopic(chat.id, threadId, signal, defaultWorkspaceCwd())
        return
      }
      if (chatState.busy) {
        await send(chat.id, tr('Stop the current task before starting a new session.', 'Останови текущую задачу перед новой сессией.'), signal, threadId)
        return
      }
      if (!inSession) {
        // No workspace to keep yet: ask for one like any new topic.
        await askTopicBinding(chatState, undefined, signal)
        return
      }
      try {
        await startNewSessionInTopic(chatState, signal)
      } catch (error) {
        await send(chat.id, `❌ ${escapeHtml(messageOf(error))}`, signal, threadId)
      }
      return
    }
    if (command === '/workspace') {
      if (isAllThread(threadId)) {
        await send(chat.id, tr('Use /workspace inside a topic.', 'Используй /workspace внутри топика.'), signal, threadId)
        return
      }
      if (chatState.busy) {
        await send(chat.id, tr('Stop the current task before switching workspace.', 'Останови текущую задачу перед сменой workspace.'), signal, threadId)
        return
      }
      chatState.bindPickerShown = true
      await showTopicWorkspacePicker(chatState, signal)
      return
    }


    if (command === '/current') {
      if (!inSession) {
        await send(chat.id, tr('This topic is not bound to a session. /sessions.', 'Этот topic не привязан к сессии. /sessions.'), signal, threadId)
        return
      }
      const title = await sessionTitle(chatState.sessionId)
      await send(
        chat.id,
        `<b>${escapeHtml(title)}</b>\nSession: <code>${chatState.sessionId}</code>\nTopic: <code>${threadId ?? 0}</code>`,
        signal,
        threadId,
      )
      return
    }
    if (command === '/last') {
      if (!inSession) {
        await send(chat.id, tr('This topic is not bound to a session. /sessions.', 'Этот topic не привязан к сессии. /sessions.'), signal, threadId)
        return
      }
      const requested = Number.parseInt(parts[1] ?? '1', 10)
      const limit = Number.isFinite(requested) ? Math.min(5, Math.max(1, requested)) : 1
      const texts = (await recentAssistantTexts(ctx, chatState.sessionId, limit))
        .filter((text) => text.trim().length > 0)
      if (texts.length === 0) {
        await send(chat.id, tr('This session has no assistant messages yet.', 'В этой сессии пока нет ответов ассистента.'), signal, threadId)
        return
      }
      const title = await sessionTitle(chatState.sessionId)
      const total = texts.length
      for (const [index, text] of [...texts].reverse().entries()) {
        const chunks = splitAnswerText(text.trim())
        if (chunks.length === 0) continue
        const label = total === 1
          ? tr('Latest assistant answer', 'Последний ответ ассистента')
          : `${tr('Answer', 'Ответ')} ${index + 1}/${total}`
        try {
          for (const [chunkIndex, chunk] of chunks.entries()) {
            const body = chunkIndex === 0 ? `**${label}** · ${title}\n\n${chunk}` : chunk
            const sent = await sendAnswer(chat.id, body, signal, threadId)
            if (sent === undefined) throw new Error(`Telegram did not accept ${label} (${chunkIndex + 1}/${chunks.length})`)
          }
        } catch (error) {
          reportError('last-send', error)
          await send(chat.id, `❌ ${escapeHtml(messageOf(error))}`, signal, threadId)
          return
        }
      }
      return
    }

    if (command === '/agents') {
      if (!inSession) {
        await send(chat.id, tr('This topic is not bound to a session. /sessions.', 'Этот topic не привязан к сессии. /sessions.'), signal, threadId)
        return
      }
      const listed = await subagentsText(ctx, chatState.sessionId, tr)
      const body = listed ?? tr('This DSH has no subagent service.', 'В этом DSH нет сервиса субагентов.')
      await sendPlain(chat.id, body.length > MAX_TELEGRAM_TEXT ? `${body.slice(0, MAX_TELEGRAM_TEXT - 1)}…` : body, signal, threadId)
      return
    }

    if (command === '/fork') {
      if (!inSession) {
        await send(chat.id, tr('Open a session first: /sessions.', 'Сначала открой сессию: /sessions.'), signal, threadId)
        return
      }
      if (chatState.busy) {
        await send(chat.id, tr('Stop the current task before forking.', 'Останови текущую задачу перед форком.'), signal, threadId)
        return
      }
      const controller = ctx.get('sessionController')
      if (controller === undefined || typeof controller.fork !== 'function') {
        await send(chat.id, tr('Session forking is unavailable in this profile.', 'Форк сессий недоступен в этом профиле.'), signal, threadId)
        return
      }
      let requested = parts.slice(1).join(' ').trim()
      if ((requested.startsWith('"') && requested.endsWith('"')) || (requested.startsWith("'") && requested.endsWith("'"))) {
        requested = requested.slice(1, -1).trim()
      }
      if (requested.length > 120) {
        await send(chat.id, tr('Fork name must be at most 120 characters.', 'Имя форка должно быть не длиннее 120 символов.'), signal, threadId)
        return
      }
      const sourceId = chatState.sessionId
      let forkId
      try {
        const result = await controller.fork({ sessionId: sourceId })
        forkId = typeof result === 'string' ? result : result?.sessionId
      } catch (error) {
        await send(chat.id, `❌ ${escapeHtml(messageOf(error))}`, signal, threadId)
        return
      }
      if (typeof forkId !== 'string' || forkId.length === 0) {
        await send(chat.id, tr('Fork returned no session id.', 'Форк не вернул id сессии.'), signal, threadId)
        return
      }
      const title = requested.length > 0 ? requested : await nextForkTitle(sourceId)
      const record = await createForkTopic(forkId, chat.id, title, signal)
      if (record === undefined) {
        await send(chat.id, `❌ ${tr('Session was forked but the topic could not be created.', 'Сессия форкнута, но topic создать не удалось.')}`, signal, threadId)
        return
      }
      await send(
        chat.id,
        `🔀 ${tr('Session forked', 'Сессия форкнута')}: <b>${escapeHtml(record.title || title)}</b>`,
        signal,
        threadId,
      )
      return
    }

    if (command === '/rename') {
      if (!inSession || threadId === undefined) {
        await send(chat.id, tr('Only a session topic can be renamed.', 'Переименовать можно только topic сессии.'), signal, threadId)
        return
      }
      const name = parts.slice(1).join(' ').trim()
      if (name.length === 0) {
        await send(chat.id, tr('Usage: <code>/rename New topic name</code>', 'Использование: <code>/rename Новое имя топика</code>'), signal, threadId)
        return
      }
      if (name.length > 128) {
        await send(chat.id, tr('Topic name must be at most 128 characters.', 'Имя топика не должно быть длиннее 128 символов.'), signal, threadId)
        return
      }
      const record = state.sessions[chatState.sessionId]
      const previous = record === undefined ? undefined : { title: record.title, titleLocked: record.titleLocked }
      if (record !== undefined) {
        // Lock before the API call so a concurrent provider title event cannot
        // rename the topic back while the request is in flight.
        record.title = name
        record.titleLocked = true
        await persistState()
      }
      try {
        await publishStatus({ lastTopicRename: { threadId, name, source: 'rename' } })
        // Telegram's private-topic editForumTopic is currently inconsistent:
        // it returns true while some clients keep the old title. Repeating the
        // same edit gives those clients another service update to consume.
        for (let attempt = 0; attempt < 3; attempt += 1) {
          await call('editForumTopic', {
            chat_id: chat.id,
            message_thread_id: threadId,
            name,
          }, signal)
          if (attempt < 2) await sleep(200, signal)
        }
        rememberTopicName(chat.id, threadId, name, true)
        await send(chat.id, `✏️ ${tr('Topic renamed', 'Topic переименован')}: <b>${escapeHtml(name)}</b>`, signal, threadId)
      } catch (error) {
        if (record !== undefined) {
          record.title = previous?.title
          record.titleLocked = previous?.titleLocked
          await persistState()
        }
        await send(chat.id, `❌ ${escapeHtml(messageOf(error))}`, signal, threadId)
      }
      return
    }
    if (command === '/restart') {
      await send(chat.id, tr('♻️ Restarting the Telegram bot…', '♻️ Перезапускаю Telegram-бота…'), signal, threadId)
      scheduleRestart('command')
      return
    }
    if (command === '/goal') {
      if (!inSession) {
        await send(chat.id, tr('Open a session first: /sessions.', 'Сначала открой сессию: /sessions.'), signal, threadId)
        return
      }
      const goals = ctx.get('goals')
      if (goals === undefined) {
        await send(chat.id, tr('Goals are unavailable in this profile.', 'Цели недоступны в этом профиле.'), signal, threadId)
        return
      }
      try {
        const agent = await ensureAgent(chatState)
        const rest = parts.slice(1).join(' ').trim()
        const action = rest.split(/\s+/u)[0]?.toLowerCase()
        const objective = action === 'set' || action === 'edit'
          ? parts.slice(2).join(' ').trim()
          : rest
        let view = goals.get(agent)
        if (rest.length === 0) {
          if (view === undefined) await clearGoalPanel(chatState, signal)
          await send(chat.id, goalHelpText(view), signal, threadId)
          return
        }
        if (action === 'clear' || action === 'delete') {
          if (view === undefined) {
            await clearGoalPanel(chatState, signal)
            await send(chat.id, tr('🎯 No goal to clear.', '🎯 Нечего очищать.'), signal, threadId)
            return
          }
          goals.clear(agent, { id: view.id, revision: view.revision })
          await forgetGoalOrigin(view.id)
          await clearGoalPanel(chatState, signal)
          await send(
            chat.id,
            action === 'delete'
              ? tr('🎯 Goal deleted.', '🎯 Цель удалена.')
              : tr('🎯 Goal cleared.', '🎯 Цель очищена.'),
            signal,
            threadId,
          )
          return
        }
        if (action === 'pause') {
          if (view === undefined) {
            await send(chat.id, tr('🎯 No goal to pause.', '🎯 Нечего ставить на паузу.'), signal, threadId)
            return
          }
          view = goals.pause(agent, { id: view.id, revision: view.revision })
          await markTelegramGoal(chatState, view)
          await renderGoalPanel(chatState, view, signal)
          return
        }
        if (action === 'resume') {
          if (view === undefined) {
            await send(chat.id, tr('🎯 No goal is set.', '🎯 Цель не задана.'), signal, threadId)
            return
          }
          if (view.phase === 'complete') {
            await send(chat.id, tr('🎯 The goal is already complete.', '🎯 Цель уже завершена.'), signal, threadId)
            return
          }
          if (view.phase === 'active' && view.activation === 'armed') {
            await markTelegramGoal(chatState, view)
            await renderGoalPanel(chatState, view, signal)
            return
          }
          view = goals.resume(agent, { id: view.id, revision: view.revision })
          await markTelegramGoal(chatState, view)
          await renderGoalPanel(chatState, view, signal)
          return
        }
        if (action === 'edit') {
          if (objective.length === 0) {
            await send(chat.id, `🎯 ${tr('Usage: /goal edit &lt;objective&gt;', 'Использование: /goal edit &lt;цель&gt;')}`, signal, threadId)
            return
          }
          if (view === undefined || view.phase === 'complete') {
            if (view !== undefined) {
              goals.clear(agent, { id: view.id, revision: view.revision })
              await forgetGoalOrigin(view.id)
            }
            view = goals.create(agent, { objective })
            await markTelegramGoal(chatState, view)
            await renderGoalPanel(chatState, view, signal, 'fresh')
            return
          }
          view = goals.edit(agent, { id: view.id, revision: view.revision }, { objective })
          // Editing is also a request to keep working: rearm paused, blocked
          // or disarmed goals so the goal-round driver starts a new round.
          if (view.phase !== 'active' || view.activation !== 'armed') {
            try {
              view = goals.resume(agent, { id: view.id, revision: view.revision })
            } catch (error) {
              warn(`goal resume after edit failed: ${messageOf(error)}`)
            }
          }
          await markTelegramGoal(chatState, view)
          await renderGoalPanel(chatState, view, signal, 'fresh')
          return
        }
        if (action === 'set' && objective.length === 0) {
          await send(chat.id, `🎯 ${tr('Usage: /goal &lt;objective&gt;', 'Использование: /goal &lt;цель&gt;')}`, signal, threadId)
          return
        }
        // Reuse the same goal when it is not complete: edit it and rearm it.
        // Clearing first would delete the existing Telegram panel and create a
        // second one, which is exactly what we want to avoid.
        if (view !== undefined && view.phase !== 'complete') {
          view = goals.edit(agent, { id: view.id, revision: view.revision }, { objective })
          if (view.phase !== 'active' || view.activation !== 'armed') {
            try {
              view = goals.resume(agent, { id: view.id, revision: view.revision })
            } catch (error) {
              warn(`goal resume after replace failed: ${messageOf(error)}`)
            }
          }
          await markTelegramGoal(chatState, view)
          await renderGoalPanel(chatState, view, signal, 'fresh')
          return
        }
        view = goals.create(agent, { objective })
        await markTelegramGoal(chatState, view)
        await renderGoalPanel(chatState, view, signal, 'fresh')
      } catch (error) {
        await send(chat.id, `❌ ${escapeHtml(messageOf(error))}`, signal, threadId)
      }
      return
    }
    if (command === '/clear') {
      if (!inSession) {
        await send(chat.id, tr('There is no active session in this topic.', 'В этом topic нет активной сессии.'), signal, threadId)
        return
      }
      // The bot's own queue (busyMessages: queue) and Telegram messages that
      // DSH holds but the agent has not taken yet.
      let queued = chatState.pendingPrompts?.length ?? 0
      chatState.pendingPrompts = []
      try {
        const agent = ctx.get('agents')?.get(chatState.sessionId)
        queued += clearTelegramInbox(agent, chatState.chatId)
        forgetWithdrawn(chatState, agent)
      } catch (error) {
        reportError('clear', error)
      }
      await send(
        chat.id,
        queued === 0
          ? tr('🧹 Queue is already empty.', '🧹 Очередь уже пуста.')
          : `${tr('🧹 Cleared queued messages', '🧹 Очищена очередь')}: ${queued}`,
        signal,
        threadId,
      )
      return
    }
    if (command === '/stop') {
      if (!inSession) {
        await send(chat.id, tr('There is no active session in this topic.', 'В этом topic нет активной сессии.'), signal, threadId)
        return
      }
      // Telegram may deliver /stop twice (double tap or retry). The first
      // invocation owns cleanup; the duplicate must not enqueue more work.
      if (chatState.stopping === true || (!chatState.busy && chatState.done)) return
      chatState.stopping = true
      try {
        chatState.busy = false
        stopTyping(chatState)
        chatState.done = true
        chatState.turnSource = undefined
        chatState.awaitingTurn = false
        chatState.activeTurn = undefined
        chatState.turnEpoch = (chatState.turnEpoch ?? 0) + 1
        clearEditTimer(chatState)
        clearAuxTimers(chatState)
        cancelQuestionsForChat(chatState)
        // Stop stops the work, as the Web UI's stop button does: messages the
        // agent has not seen yet stay and get a turn of their own (DSH starts
        // it after this one ends; the topic follows it). /clear drops them.
        const agent = ctx.get('agents')?.get(chatState.sessionId)
        chatState.steerFollow = hasPendingInput(agent) || (chatState.handedOver?.size ?? 0) > 0
        try {
          agent?.cancel({ kind: 'user' }, { keepInbox: true })
        } catch {
          // Already idle or disposed.
        }
        // Do not wait for a pending network edit; the outbound bucket keeps
        // the stop marker ordered after any in-flight edit.
        // Delete auxiliary messages without blocking the stop acknowledgement.
        if (chatState.thinkingMessageId !== null) {
          const id = chatState.thinkingMessageId
          chatState.thinkingMessageId = null
          fireAndForget('stop-thinking-delete', () => deleteMessage(chat.id, threadId, id))
        }
        if (chatState.toolMessageId !== null) {
          const id = chatState.toolMessageId
          chatState.toolMessageId = null
          fireAndForget('stop-tool-delete', () => deleteMessage(chat.id, threadId, id))
        }
        // The streamed partial answer stays in the first message. Send the
        // marker separately and do not spend time re-editing that message.
        await send(chat.id, `⏹ ${tr('Stopped.', 'Остановлено.')}`, signal, threadId)
        chatState.text = ''
        chatState.lastText = ''
        chatState.messageId = null
        resetAux(chatState)
        await publishStatus({ lastOutcome: 'stopped', lastStopAt: Date.now() })
        // The bot's own queue (busyMessages: queue) is kept too; its next
        // message starts now and the rest follow as before.
        const queued = chatState.pendingPrompts?.shift()
        if (queued !== undefined) fireAndForget('stop-queue', () => runAgent(chatState, queued.text, bridgeAbort.signal, queued.attachments ?? [], queued.messageId))
      } finally {
        chatState.stopping = false
      }
      return
    }
    if (command === '/status') {
      const uptime = startedAt === 0 ? 0 : Math.max(0, Math.floor((Date.now() - startedAt) / 1000))
      const live = inSession ? ctx.get('agents')?.get(chatState.sessionId) : undefined
      const title = inSession ? await sessionTitle(chatState.sessionId) : undefined
      await send(
        chat.id,
        `<b>Telegram bot status</b>\n` +
          `${tr('Bot', 'Бот')}: @${me?.username ?? 'unknown'}\n` +
          `${tr('Enabled', 'Включён')}: ${isEnabled(config) ? tr('yes', 'да') : tr('no', 'нет')}\n` +
          `${tr('Uptime', 'Аптайм')}: ${uptime}s\n` +
          `${tr('Allowed users', 'Разрешённые пользователи')}: ${allowedUsers.length}\n` +
          `${tr('Allowed chats', 'Разрешённые чаты')}: ${allowedChats.length}\n` +
          `${tr('Session', 'Сессия')}: <code>${chatState.sessionId ?? 'none'}</code>\n` +
          (title === undefined ? '' : `${tr('Title', 'Название')}: ${escapeHtml(title)}\n`) +
          `${tr('Agent', 'Агент')}: ${chatState.busy ? tr('running', 'работает') : (live?.status === 'running' ? tr('running', 'работает') : tr('idle', 'ожидает'))}`,
        signal,
        threadId,
      )
      return
    }
    if (command === '/ping') {
      await send(chat.id, 'pong', signal, threadId)
      return
    }
    if (command !== undefined && command.startsWith('/')) {
      await send(chat.id, tr('Unknown command. /help lists commands.', 'Неизвестная команда. /help — список.'), signal, threadId)
      return
    }

    // Ordinary text becomes a prompt, with what it replies to or quotes.
    await dispatchPrompt(chatState, chat.id, threadId, await promptFrom(message, signal, chatState.sessionId), signal)
  }

  /**
   * Answer a chat-wide command that Telegram moved into a topic created for
   * it: run it as if sent in All, then delete that topic so it does not stay
   * behind as an empty conversation.
   * @param message - the command message, still carrying its topic.
   * @param signal - runtime lifetime.
   * @param type - Telegram update key, for diagnostics.
   */
  async function answerInAll(message, signal, type) {
    const chatId = message.chat.id
    const threadId = message.message_thread_id ?? inferredTopicId(message)
    const key = `${chatId}:${threadId}`
    const { message_thread_id: _thread, direct_messages_topic: _directTopic, is_topic_message: _topic, ...rest } = message
    const inAll = { ...rest }
    // The reply target of a topic's first message is the topic creation itself.
    if (inAll.reply_to_message?.forum_topic_created !== undefined) delete inAll.reply_to_message
    await handleMessage(inAll, signal, type)
    chats.delete(key)
    delete state.threads[key]
    delete state.topicNames?.[key]
    await persistState()
    try {
      await call('deleteForumTopic', { chat_id: chatId, message_thread_id: threadId }, signal)
      await publishStatus({ lastAutoTopicDeleted: { threadId, at: Date.now() } })
    } catch (error) {
      reportError('auto-topic-delete', error)
      await send(
        chatId,
        tr(
          'Telegram made this topic from a command sent in All. The answer is in All; this topic can be deleted.',
          'Telegram создал этот топик из команды, отправленной в All. Ответ — в All; этот топик можно удалить.',
        ),
        signal,
        threadId,
      )
    }
  }

  /**
   * Build the agent prompt for one message: its text, what it replies to,
   * quotes or forwards, its own photo or document and a replied-to one.
   * @param message - Telegram message.
   * @param signal - request lifetime.
   * @param currentSession - session bound to the message's topic, if any.
   * @returns prompt text, its context for the notice before it, attachment
   *   blocks, Telegram message id, sender and send time (Unix seconds).
   */
  async function promptFrom(message, signal, currentSession) {
    const attachments = []
    const forwarded = isForwarded(message)
    let ownFile = false
    if (downloadableFile(message) !== undefined) {
      const saved = await saveTelegramAttachment(message, signal)
      if (saved.note !== undefined) attachments.push(saved.note)
      if (saved.block !== undefined) attachments.push(saved.block)
      ownFile = true
    }
    // A replied-to photo or document is attached as well; a failure only
    // changes the note, the message itself still goes through.
    let replyFile
    const target = forwarded ? undefined : (repliedMessage(message) ?? message.external_reply ?? undefined)
    const file = downloadableFile(target)
    if (file !== undefined) {
      if (file.size !== undefined && file.size > DOWNLOAD_LIMIT_BYTES) {
        replyFile = 'too-large'
      } else {
        try {
          const saved = await saveTelegramAttachment(target, signal)
          if (saved.note !== undefined) attachments.push(saved.note)
          if (saved.block !== undefined) attachments.push(saved.block)
          replyFile = 'attached'
        } catch (error) {
          replyFile = 'failed'
          warn(`replied-to file not attached: ${messageOf(error)}`)
        }
      }
    }
    // A reply to something the bot sent on another sender's behalf carries
    // that message in full, with its sender and time.
    let sent
    const reference = replyReference(message)
    if (reference !== undefined) {
      try {
        sent = await sentLog.find(reference.chatId, reference.messageId)
      } catch (error) {
        warn(`sent-message lookup failed: ${messageOf(error)}`)
      }
    }
    const timeZone = messageTimeZone()
    let { text, replyTo, forwardedFrom } = composePrompt(message, { botId: me?.id, ownFile, replyFile, sent, currentSession, formatDate: (seconds) => formatTelegramDate(seconds, timeZone) })
    // A recording speaks for itself through its transcript, a sticker through its note.
    if (ownFile && !forwarded && spokenMediaOf(message) === undefined && message.sticker === undefined && messageBody(message).trim().length === 0) {
      text = tr('Analyze the attached file.', 'Проанализируй приложенный файл.')
    }
    // A prompt is never empty: a bare reply or forward with nothing the bot
    // can attach still reaches the agent, its context in the envelope.
    if (text.length === 0 && attachments.length === 0 && (replyTo !== undefined || forwardedFrom !== undefined)) {
      text = '(no text)'
    }
    // A message that arrived encrypted says so, and whether its signature is theirs.
    const mark = lumigramMarks.get(message)
    if (mark !== undefined) text = text.length > 0 ? `${mark}\n${text}` : mark
    // The line a later forward keeps next to its text when forwards are sent together.
    const forwardLine = forwardedFrom === undefined ? undefined : describeForward(message, { botId: me?.id, ownFile, formatDate: (seconds) => formatTelegramDate(seconds, timeZone) })
    // An edited message is the text as of its edit.
    return { text, replyTo, forwardedFrom, forwardLine, attachments, messageId: message.message_id, from: message.from, date: message.edit_date ?? message.date }
  }

  /**
   * Keep who wrote a Telegram message, when, and what it replies to or
   * forwards, until the prompt reaches DSH.
   * @param chatId - Telegram chat.
   * @param prompt - `{ messageId, from, replyTo, forwardedFrom, date }` from `promptFrom`.
   */
  function rememberPrompt(chatId, { messageId, from, replyTo, forwardedFrom, date }) {
    if (!Number.isSafeInteger(messageId)) return
    const sender = from === null ? undefined : from
    const sent = typeof date === 'number' && Number.isFinite(date) ? date : undefined
    if (sender === undefined && replyTo === undefined && forwardedFrom === undefined && sent === undefined) return
    const key = `${chatId}:${messageId}`
    promptSenders.delete(key)
    promptSenders.set(key, { from: sender, replyTo, forwardedFrom, date: sent })
    if (promptSenders.size > 1024) promptSenders.delete(promptSenders.keys().next().value)
  }

  /**
   * The sender of a Telegram message, recorded on its prompt's source.
   * @param chat - the topic the prompt runs in.
   * @param messageId - Telegram message id.
   * @returns the principal, or undefined when the sender is not known.
   */
  function promptPrincipal(chat, messageId) {
    const from = promptSenders.get(`${chat.chatId}:${messageId}`)?.from
    if (from === undefined) return undefined
    return telegramUserPrincipal(from, {
      chatId: chat.chatId,
      threadId: chat.threadId,
      topic: typeof chat.threadId === 'number' ? topicNameFor(chat.chatId, chat.threadId) : undefined,
    })
  }

  /**
   * The metadata recorded on a Telegram message's prompt: its sender, and its
   * envelope (when it was sent, what it replies to, where a forward comes
   * from), which dsh-message-context shows the model.
   * @param chat - the topic the prompt runs in.
   * @param messageId - Telegram message id.
   * @returns `{ principal, envelope }`, each undefined when not known.
   */
  function promptDetails(chat, messageId) {
    const entry = promptSenders.get(`${chat.chatId}:${messageId}`)
    const envelope = {
      ...(typeof entry?.date === 'number' ? { sentAt: entry.date * 1000 } : {}),
      ...(entry?.replyTo === undefined ? {} : { replyTo: entry.replyTo }),
      ...(entry?.forwardedFrom === undefined ? {} : { forwardedFrom: entry.forwardedFrom }),
    }
    return {
      principal: promptPrincipal(chat, messageId),
      envelope: Object.keys(envelope).length === 0 ? undefined : envelope,
    }
  }

  /**
   * The zone message times are shown in: `timeZone`, else this process's zone.
   * A name the runtime does not know is reported once and the process zone is used.
   */
  function messageTimeZone() {
    const { timeZone, error } = resolveTimeZone(readLive(config.timeZone, ''))
    if (error !== undefined && error !== reportedTimeZoneError) {
      reportedTimeZoneError = error
      warn(error)
    }
    return timeZone
  }

  /**
   * Route one prompt: a new topic from All, the workspace picker in a topic
   * without a session, or a turn in the bound session.
   * @param chatState - topic state.
   * @param chatId - Telegram chat.
   * @param threadId - topic thread.
   * @param prompt - text, attachments and Telegram message id.
   * @param signal - runtime lifetime.
   */
  async function dispatchPrompt(chatState, chatId, threadId, prompt, signal) {
    // Who is writing, when, and what the message replies to or forwards are
    // recorded on the prompt's source (see `promptDetails`).
    rememberPrompt(chatId, prompt)
    const route = routeMessage({ threadId, inSession: typeof chatState.sessionId === 'string' })
    if (route === 'new-topic') {
      await createNewSessionTopic(chatId, threadId, signal, defaultWorkspaceCwd(), prompt.text, prompt.attachments, prompt.messageId)
      return
    }
    if (route === 'current-topic') {
      // A topic the user created (or Telegram created for a message sent in
      // All) has no session yet: ask for the workspace, then run the message.
      await askTopicBinding(chatState, prompt, signal)
      return
    }
    await runAgent(chatState, prompt.text, signal, prompt.attachments, prompt.messageId)
  }

  /** Forwards waiting to be sent as one prompt, by topic key. */
  const forwardBatches = new Map()

  /**
   * Collect forwarded messages that arrive together in one topic and send
   * them as one prompt once no more arrive for FORWARD_BATCH_MS.
   * @param chatState - topic state.
   * @param chatId - Telegram chat.
   * @param threadId - topic thread.
   * @param prompt - one forwarded message's prompt.
   * @param signal - runtime lifetime.
   */
  function batchForward(chatState, chatId, threadId, prompt, signal) {
    const key = `${chatId}:${threadId ?? 0}`
    let batch = forwardBatches.get(key)
    if (batch === undefined) {
      batch = { prompts: [], timer: undefined }
      forwardBatches.set(key, batch)
    }
    batch.prompts.push(prompt)
    clearTimeout(batch.timer)
    batch.timer = setTimeout(() => {
      forwardBatches.delete(key)
      if (signal.aborted) return
      const prompts = batch.prompts
      // The first forward's origin goes in the envelope; later ones stay next
      // to their own text, so each text keeps its origin.
      const [first, ...rest] = prompts
      const merged = {
        text: [first.text, ...rest.map((item) => [item.forwardLine, item.text].filter((part) => typeof part === 'string' && part.length > 0).join('\n'))].filter((text) => text.length > 0).join('\n\n'),
        forwardedFrom: first.forwardedFrom,
        attachments: prompts.flatMap((item) => item.attachments),
        messageId: first.messageId,
        from: first.from,
        date: first.date,
      }
      fireAndForget('forward-batch', () => dispatchPrompt(chatState, chatId, threadId, merged, signal))
    }, FORWARD_BATCH_MS)
  }

  /** Horizontal rule used to separate the goal objective from its metadata. */
  const GOAL_SEPARATOR = '----------------'

  /** Discoverable /goal subcommands. */
  function goalCommands() {
    return tr(
      '/goal &lt;objective&gt; · /goal edit &lt;objective&gt; · /goal pause · /goal resume · /goal clear',
      '/goal &lt;цель&gt; · /goal edit &lt;цель&gt; · /goal pause · /goal resume · /goal clear',
    )
  }

  /** Human label for one goal phase. */
  function goalPhaseLabel(view) {
    return view.phase === 'active'
      ? tr('active', 'активна')
      : view.phase === 'paused' ? tr('paused', 'на паузе') : view.phase === 'blocked' ? tr('blocked', 'заблокирована') : tr('complete', 'завершена')
  }

  /** Human label for process-local goal activation. */
  function goalActivationLabel(view) {
    return view.activation === 'armed' ? tr('armed', 'включена') : tr('disarmed', 'выключена')
  }

  /** Format the goal panel. */
  function goalPanelText(view) {
    return `🎯 <b>${tr('Goal', 'Цель')}</b>\n${escapeHtml(view.objective)}\n` +
      `${GOAL_SEPARATOR}\n` +
      `${tr('Status', 'Статус')}: ${goalPhaseLabel(view)} (${goalActivationLabel(view)}) ${view.roundsStarted}/${view.maxGoalRounds}\n` +
      `${tr('Commands', 'Команды')}: ${goalCommands()}`
  }

  /** Status first, then the discoverable goal hints for a bare /goal. */
  function goalHelpText(view) {
    const status = view === undefined
      ? `${tr('Status', 'Статус')}: ${tr('not set', 'не задана')}`
      : `${tr('Status', 'Статус')}: ${goalPhaseLabel(view)} (${goalActivationLabel(view)}) ${view.roundsStarted}/${view.maxGoalRounds}`
    const objective = view === undefined ? '' : `\n${escapeHtml(view.objective)}\n`
    return `🎯 <b>${tr('Goal', 'Цель')}</b>${objective}\n${status}\n\n` +
      `<b>${tr('Hints', 'Подсказки')}</b>\n` +
      `/goal &lt;objective&gt; — ${tr('create a goal', 'создать цель')}\n` +
      `/goal edit &lt;objective&gt; — ${tr('edit the current goal', 'изменить текущую цель')}\n` +
      `/goal pause — ${tr('pause automatic rounds', 'поставить авто-раунды на паузу')}\n` +
      `/goal resume — ${tr('resume the goal', 'продолжить цель')}\n` +
      `/goal clear — ${tr('clear the goal and panel', 'очистить цель и панель')}`
  }

  /**
   * Edit the goal panel in place. False means the tracked message is gone and
   * a fresh panel has to be sent.
   */
  async function editGoalPanel(chatState, messageId, text, signal) {
    try {
      await call('editMessageText', {
        chat_id: chatState.chatId,
        message_id: messageId,
        ...(chatState.threadId === undefined || chatState.threadId === 0 ? {} : { message_thread_id: chatState.threadId }),
        text,
        parse_mode: 'HTML',
      }, signal)
      return true
    } catch (error) {
      const detail = messageOf(error)
      if (/not modified/iu.test(detail)) return true
      if (/message to edit not found|message can't be edited|MESSAGE_ID_INVALID|message_id_invalid/iu.test(detail)) return false
      throw error
    }
  }

  /**
   * Render the single goal panel for a topic: create it once, then edit the
   * same message in place. Pinning is intentionally disabled; older pinned
   * panels are unpinned once after a restart.
   */
  async function renderGoalPanel(chatState, view, signal, mode = 'edit') {
    chatState.goalPanelEdit = (chatState.goalPanelEdit ?? Promise.resolve()).then(async () => {
      state.goalPanels ??= {}
      const key = chatState.key
      const text = goalPanelText(view)
      let messageId = state.goalPanels[key]
      if (mode === 'update-only') {
        // Goal events only update an existing panel. The /goal command owns
        // creating the fresh message, so an event can never race it into a
        // duplicate.
        if (typeof messageId !== 'number') return
        if (!await editGoalPanel(chatState, messageId, text, signal)) delete state.goalPanels[key]
        return
      }
      if (mode === 'fresh' && typeof messageId === 'number') {
        await call('unpinChatMessage', { chat_id: chatState.chatId, message_id: messageId }, signal).catch(() => {})
        chatState.goalPanelPinCleared = true
        await deleteMessage(chatState.chatId, chatState.threadId, messageId)
        delete state.goalPanels[key]
        messageId = undefined
      }
      let edited = false
      if (typeof messageId === 'number') {
        edited = await editGoalPanel(chatState, messageId, text, signal)
      }
      if (!edited) {
        // The tracked panel is gone; drop it and send exactly one new panel.
        if (typeof messageId === 'number') {
          await call('unpinChatMessage', { chat_id: chatState.chatId, message_id: messageId }, signal).catch(() => {})
          chatState.goalPanelPinCleared = true
          delete state.goalPanels[key]
        }
        messageId = undefined
        const result = await send(chatState.chatId, text, signal, chatState.threadId)
        if (typeof result?.message_id === 'number') {
          messageId = result.message_id
          state.goalPanels[key] = messageId
          await persistState()
        }
      }
      if (typeof messageId === 'number' && chatState.goalPanelPinCleared !== true) {
        // Clean up a pin left by an older plugin revision, once per process.
        await call('unpinChatMessage', { chat_id: chatState.chatId, message_id: messageId }, signal).catch(() => {})
        chatState.goalPanelPinCleared = true
      }
    }).catch((error) => {
      if (!signal.aborted) reportError('goal-panel', error)
    })
    return chatState.goalPanelEdit
  }

  /** Remove the topic's goal panel. */
  async function clearGoalPanel(chatState, signal) {
    chatState.goalPanelEdit = (chatState.goalPanelEdit ?? Promise.resolve()).then(async () => {
      state.goalPanels ??= {}
      const key = chatState.key
      const messageId = state.goalPanels[key]
      delete state.goalPanels[key]
      await persistState()
      if (typeof messageId === 'number') {
        await call('unpinChatMessage', { chat_id: chatState.chatId, message_id: messageId }, signal).catch(() => {})
        chatState.goalPanelPinCleared = true
        await deleteMessage(chatState.chatId, chatState.threadId, messageId)
      }
    }).catch((error) => {
      if (!signal.aborted) reportError('goal-panel', error)
    })
    return chatState.goalPanelEdit
  }

  /** Show the current goal before a new assistant generation starts. */
  /** @returns whether a goal was started or driven from this Telegram topic. */
  function goalIsTelegram(chatState, goalId) {
    const origin = typeof goalId === 'string' ? state.goalOrigins?.[goalId] : undefined
    return origin !== undefined && origin.sessionId === chatState.sessionId
  }

  /**
   * @returns whether the topic shows this goal's panel: a goal started in the
   * topic, or one started elsewhere whose panel was posted while mirroring.
   */
  function goalHasPanel(chatState, goalId) {
    if (goalIsTelegram(chatState, goalId)) return true
    return readLive(config.mirrorTurns, true) === true && typeof state.goalPanels?.[chatState.key] === 'number'
  }

  /** Remember that work on this goal started in a Telegram topic. */
  async function markTelegramGoal(chatState, view) {
    if (typeof view?.id !== 'string' || typeof chatState.sessionId !== 'string') return
    state.goalOrigins ??= {}
    for (const [id, origin] of Object.entries(state.goalOrigins)) {
      if (origin?.sessionId === chatState.sessionId && id !== view.id) delete state.goalOrigins[id]
    }
    state.goalOrigins[view.id] = {
      sessionId: chatState.sessionId,
      chatId: chatState.chatId,
      threadId: chatState.threadId,
      at: Date.now(),
    }
    await persistState()
  }

  /** Drop the Telegram origin of a cleared goal. */
  async function forgetGoalOrigin(goalId) {
    if (typeof goalId !== 'string' || state.goalOrigins?.[goalId] === undefined) return
    delete state.goalOrigins[goalId]
    await persistState()
  }

  async function showGoalBeforeTurn(chatState) {
    const goals = ctx.get('goals')
    if (goals === undefined || typeof chatState.sessionId !== 'string') return
    try {
      const agent = ctx.get('agents')?.get(chatState.sessionId) ?? await ensureAgent(chatState)
      const view = goals.get(agent)
      if (view === undefined || !goalHasPanel(chatState, view.id)) {
        await clearGoalPanel(chatState, bridgeAbort.signal)
        return
      }
      await renderGoalPanel(chatState, view, bridgeAbort.signal)
    } catch (error) {
      warn(`goal panel before turn failed: ${messageOf(error)}`)
    }
  }

  /** Show the panel of a goal started outside Telegram when its round is mirrored. */
  async function showMirrorGoalPanel(chatState) {
    const goals = ctx.get('goals')
    if (goals === undefined || typeof chatState.sessionId !== 'string') return
    const agent = ctx.get('agents')?.get(chatState.sessionId) ?? await ensureAgent(chatState)
    const view = goals.get(agent)
    if (view !== undefined) await renderGoalPanel(chatState, view, bridgeAbort.signal)
  }

  /** Remove pins left by older plugin revisions; pinning is no longer used. */
  async function unpinLegacyGoalPanels(signal) {
    await stateReady
    for (const [key, messageId] of Object.entries(state.goalPanels ?? {})) {
      if (typeof messageId !== 'number') continue
      const chatId = Number(key.split(':')[0])
      if (!Number.isSafeInteger(chatId)) continue
      await call('unpinChatMessage', { chat_id: chatId, message_id: messageId }, signal).catch(() => {})
    }
  }

  /**
   * Warn when BotFather forum settings would make Telegram create topics for
   * ordinary messages in All.
   * @param bot - getMe result.
   * @param signal - runtime lifetime.
   */
  async function checkForumConfiguration(bot, signal) {
    const topicsEnabled = bot?.has_topics_enabled
    const usersCanCreate = bot?.allows_users_to_create_topics
    await publishStatus({
      threadedMode: typeof topicsEnabled === 'boolean' ? topicsEnabled : null,
      usersCanCreateTopics: typeof usersCanCreate === 'boolean' ? usersCanCreate : null,
    })
    if (topicsEnabled === false) {
      await notifyAll(
        `⚠️ <b>${tr('Threaded mode is disabled', 'Threaded mode выключен')}</b>\n` +
          tr('Enable it in @BotFather → Bot Settings → Threaded mode.', 'Включи его в @BotFather → Bot Settings → Threaded mode.'),
        signal,
      )
      return
    }
    if (usersCanCreate === false) {
      // Topics are created by the user; each new topic asks for its workspace.
      await notifyAll(
        `⚠️ <b>${tr('Users cannot create topics', 'Пользователи не могут создавать топики')}</b>\n` +
          tr(
            'Create topics yourself to start sessions. In @BotFather → Bot Settings → Threaded mode, turn off “Disallow users to create new threads”.',
            'Топики для сессий создаёшь ты. В @BotFather → Bot Settings → Threaded mode выключи «Disallow users to create new threads».',
          ),
        signal,
      )
    }
  }

  /**
   * Poll getUpdates until the runtime is stopped.
   * @param tokenLifetime - this runtime's lifetime.
   * @returns resolves when polling stops.
   */
  /** Dispatch one committed Telegram update without owning its cursor. */
  async function dispatchUpdate(update, signal) {
    const type = Object.keys(update).find((key) => key !== 'update_id') ?? 'unknown'
    await publishStatus({ lastUpdateKeys: Object.keys(update), lastUpdateType: type })
    if (update.callback_query !== undefined) {
      await handleCallback(update.callback_query, signal)
      return
    }
    const message = update.message ?? update.business_message ?? update.channel_post ?? update.edited_message
    if (message !== undefined) {
      await handleMessage(message, signal, type)
      return
    }
    await publishStatus({ lastUpdateAt: Date.now() })
  }

  async function poll(tokenLifetime) {
    await stateReady
    const admission = createUpdateAdmission({
      getState: () => state,
      persist: persistState,
      handle: dispatchUpdate,
      onError: async (error, update) => {
        await publishStatus({ state: 'error', detail: messageOf(error), lastUpdateKeys: Object.keys(update) })
      },
    })
    let healthy = false
    let connected = false
    while (!tokenLifetime.signal.aborted) {
      try {
        // A webhook left by another deployment silently disables getUpdates.
        // Hermes deletes it before starting polling; do the same, without
        // dropping updates that were queued while the bot was down.
        try {
          await call('deleteWebhook', { drop_pending_updates: false }, tokenLifetime.signal, 10_000)
        } catch (error) {
          if (!tokenLifetime.signal.aborted) warn(`deleteWebhook failed: ${messageOf(error)}`)
        }
        me = await call('getMe', {}, tokenLifetime.signal)
        startedAt = Date.now()
        healthy = true
        connected = true
        info(`connected as @${me.username ?? me.id}`)
        await publishStatus({ state: 'running', detail: '', username: me.username ?? String(me.id), startupStage: 'polling' })
        // Menu publication and the startup notice must never delay getUpdates.
        // Either request can be rate-limited or time out independently.
        void publishCommands(tokenLifetime.signal)
        void unpinLegacyGoalPanels(tokenLifetime.signal)
        void checkForumConfiguration(me, tokenLifetime.signal)
        void notifyAll(
          `🟢 <b>${tr('Telegram bot enabled', 'Telegram-бот включён')}</b>\n` +
            `@${escapeHtml(me.username ?? String(me.id))}\n` +
            tr('Polling started. Send /start to open the menu.', 'Polling запущен. Отправь /start, чтобы открыть меню.'),
          tokenLifetime.signal,
        ).then((sent) => publishStatus({ lastStartupNotice: { sent, at: Date.now() } })).catch(() => {})
        break
      } catch (error) {
        if (tokenLifetime.signal.aborted) return
        warn(`getMe failed: ${messageOf(error)}`)
        await publishStatus({ state: 'error', detail: messageOf(error) })
        await sleep(RETRY_DELAY_MS, tokenLifetime.signal)
      }
    }
    if (!connected || tokenLifetime.signal.aborted) return

    while (!tokenLifetime.signal.aborted) {
      let updates
      try {
        updates = await call(
          'getUpdates',
          {
            offset: state.updateOffset ?? 0,
            timeout: POLL_TIMEOUT_SECONDS,
            allowed_updates: ['message', 'edited_message', 'business_message', 'channel_post', 'callback_query'],
          },
          tokenLifetime.signal,
          35_000,
        )
      } catch (error) {
        if (tokenLifetime.signal.aborted) break
        healthy = false
        const detail = messageOf(error)
        warn(`getUpdates failed: ${detail}`)
        await publishStatus({ state: 'error', detail })
        if (detail.toLowerCase().includes('conflict')) break
        await sleep(RETRY_DELAY_MS, tokenLifetime.signal)
        continue
      }
      if (!healthy) {
        healthy = true
        await publishStatus({ state: 'running', detail: '', username: me?.username ?? String(me?.id ?? '') })
      }
      await publishStatus({ lastPollAt: Date.now() })
      if (!Array.isArray(updates)) continue
      for (const update of updates) {
        try {
          await admission.accept(update, tokenLifetime.signal)
        } catch (error) {
          if (!tokenLifetime.signal.aborted) reportError('update-handler', error)
        }
      }
    }
  }

  /** Retry startup after the credential store becomes ready. */
  function scheduleStartRetry() {
    if (startRetryTimer !== undefined || !isEnabled(config)) return
    startRetryTimer = setTimeout(() => {
      startRetryTimer = undefined
      fireAndForget('start-retry', () => start())
    }, 5000)
  }

  /** Stop the active runtime and wait for its loop to settle. */
  async function stop() {
    startEpoch += 1
    if (startRetryTimer !== undefined) {
      clearTimeout(startRetryTimer)
      startRetryTimer = undefined
    }
    const current = lifetime
    lifetime = undefined
    me = undefined
    startedAt = 0
    if (current === undefined) return
    for (const chat of chats.values()) stopTyping(chat)
    current.abort()
    await current.settled
    await publishStatus({ state: 'stopped', detail: '', username: '' })
  }

  /** Coalesce concurrent runtime starts. */
  async function start() {
    while (startInFlight !== undefined) await startInFlight.catch(() => {})
    if (lifetime !== undefined) return
    const epoch = startEpoch
    const task = startInternal(epoch)
    startInFlight = task
    try {
      return await task
    } finally {
      if (startInFlight === task) startInFlight = undefined
    }
  }

  /** Start the runtime if enabled and a token is available. */
  async function startInternal(epoch) {
    if (startRetryTimer !== undefined) {
      clearTimeout(startRetryTimer)
      startRetryTimer = undefined
    }
    await publishStatus({
      state: 'starting',
      detail: '',
      username: '',
      tokenRef: tokenRefOf(config),
      usersCount: allowedUsersOf(config).length,
      chatsCount: allowedChatsOf(config).length,
    })
    if (!isEnabled(config)) {
      info('runtime disabled')
      await publishStatus({ state: 'disabled', detail: 'Enable bot is off' })
      return
    }
    let token
    try {
      token = await resolveToken()
    } catch (error) {
      reportError('token', error)
      await publishStatus({ state: 'error', detail: messageOf(error) })
      scheduleStartRetry()
      return
    }
    if (token === undefined) {
      await publishStatus({ state: 'idle', detail: 'TELEGRAM_BOT_TOKEN is not configured' })
      scheduleStartRetry()
      return
    }
    if (epoch !== startEpoch) return
    const controller = new AbortController()
    const current = {
      controller,
      abort: () => controller.abort(),
    }
    current.settled = poll({ signal: controller.signal })
      .catch((error) => {
        if (!controller.signal.aborted) reportError('poll', error)
      })
      .finally(() => {
        if (lifetime === current) {
          lifetime = undefined
          me = undefined
          startedAt = 0
        }
      })
    lifetime = current
  }

  /** Stop and start the runtime, coalescing overlapping requests. */
  async function restart(reason) {
    if (restarting) {
      restartQueued = true
      return
    }
    restarting = true
    try {
      info(
        `restart (${reason}): enabled=${isEnabled(config)}, users=${allowedUsersOf(config).length}, chats=${allowedChatsOf(config).length}`,
      )
      await stop()
      await start()
    } catch (error) {
      warn(`restart failed: ${messageOf(error)}`)
    } finally {
      restarting = false
      if (restartQueued) {
        restartQueued = false
        scheduleRestart('queued')
      }
    }
  }

  /**
   * Debounce restart requests so a settings write and a token write that arrive
   * together produce one restart.
   * @param reason - short diagnostic label.
   */
  function scheduleRestart(reason) {
    if (restartTimer !== undefined) clearTimeout(restartTimer)
    restartTimer = setTimeout(() => {
      restartTimer = undefined
      fireAndForget('restart', () => restart(reason))
    }, RESTART_DEBOUNCE_MS)
  }

  /** Topic sending for other plugins: `ctx.get('telegramTopics').send(...)`. */
  const topicService = {
    /**
     * @param request - `{ to, chat, text, files, from, format, silent, asVoice }`:
     *   `to` is the topic's thread id, sent to the chat that owns it (`chat`
     *   picks one when several chats share the id), `text` Markdown unless
     *   `format` says `html` or `plain`, `files` absolute paths, `from`
     *   `{ job, sessionId, label }` naming the sender, `silent` no
     *   notification sound, `asVoice` Opus/Ogg files as voice messages,
     *   `actions` buttons whose press is emitted for the scheduler (src/actions.js).
     */
    send: ({ to, chat, text, files = [], from, format, silent, asVoice, actions } = {}) => sendToTopic({ to, chat, text, files, from, format, silent, asVoice, actions }),
    /** @returns the topics the bot knows in every chat: chat id, thread id, last known name, bound session. */
    topics: () => knownTopicKeys()
      .map((key) => {
        const split = key.lastIndexOf(':')
        return { chatId: Number(key.slice(0, split)), threadId: Number(key.slice(split + 1)), name: state.topicNames?.[key] ?? null, sessionId: state.threads[key] ?? null }
      })
      .sort((left, right) => left.chatId - right.chatId || left.threadId - right.threadId),
  }
  if (typeof ctx.provide === 'function') ctx.provide('telegramTopics', topicService)

  /** Model-facing tool for sending into a topic; see sendToTopic. */
  const sendTool = {
    name: 'telegram_send',
    description: 'Send a message, and optionally files, into a Telegram topic of the DSH Telegram bot, addressed by its numeric thread id. The message appears in the topic and is recorded in the session bound to that topic, files and pictures included, so it also shows there in the Web UI; that session reads it at its next step, and no turn is started. Use it to notify the user on Telegram. It goes to the chat that owns the thread; fails on a thread id the bot does not know.',
    parameters: {
      type: 'object',
      properties: {
        thread: { type: 'string', description: 'Numeric Telegram thread id of the topic (/id in the topic shows it).' },
        chat: { type: 'string', description: 'Numeric chat id; only needed when the error says several chats share the thread id.' },
        text: { type: 'string', description: 'Message text; Markdown is converted for Telegram.' },
        files: { type: 'array', items: { type: 'string' }, description: 'Absolute paths of files to attach.' },
      },
      required: ['thread'],
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
    },
    async execute(args, exec) {
      if (typeof args?.thread !== 'string' && typeof args?.thread !== 'number') throw new Error('thread is required')
      const sessionId = exec?.agent?.id ?? exec?.agent?.session?.id
      return sendToTopic({
        to: args.thread,
        chat: args.chat,
        text: typeof args.text === 'string' ? args.text : '',
        files: Array.isArray(args.files) ? args.files : [],
        from: typeof sessionId === 'string' ? { label: `session ${sessionId}`, sessionId } : undefined,
      }, exec?.signal ?? bridgeAbort.signal)
    },
  }
  /** A library entry as the agent sees it. */
  const stickerView = (entry) => ({ id: entry.id, emoji: entry.emoji, set: entry.setName, setTitle: entry.setTitle, kind: entry.kind, meaning: entry.meaning })

  /** Model-facing tool for the sticker library; see stickers.js. */
  const stickerTool = {
    name: 'telegram_sticker',
    description: 'Use the Telegram sticker library: stickers the user sent (added automatically) and whole sets you add. find: search by meaning words, emoji or set. view: see one sticker as an image. note: save what a sticker means and when to use it, so find can pick it later. add_set: load every sticker of a set by its name (the part after t.me/addstickers/). send: send a sticker into a topic by thread id; it is recorded in the bound session, with its picture, like telegram_send.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['find', 'view', 'note', 'add_set', 'send'], description: 'What to do.' },
        id: { type: 'string', description: 'Sticker id from find or from a received sticker (view, note, send).' },
        query: { type: 'string', description: 'find: words to match in meanings, emoji, set name or title.' },
        emoji: { type: 'string', description: 'find: only stickers with this emoji.' },
        set: { type: 'string', description: 'find: only this set. add_set: the set name.' },
        meaning: { type: 'string', description: 'note: what the sticker shows or says and when to use it; empty clears it.' },
        thread: { type: 'string', description: 'send: numeric Telegram thread id of the topic.' },
        chat: { type: 'string', description: 'send: numeric chat id; only needed when several chats share the thread id.' },
        limit: { type: 'number', description: 'find: most results (default 20, max 100).' },
      },
      required: ['action'],
    },
    output: {
      schema: {},
      render: (_args, value) => {
        const { image, ...rest } = value ?? {}
        const blocks = [{ type: 'text', text: JSON.stringify(rest, null, 2) }]
        if (image !== undefined && image !== null) blocks.push({ type: 'image', attachment: image })
        return blocks
      },
    },
    async execute(args, exec) {
      const signal = exec?.signal ?? bridgeAbort.signal
      const action = args?.action
      const known = async () => {
        const entry = await stickerLibrary.get(typeof args?.id === 'string' ? args.id.trim() : undefined)
        if (entry === undefined) throw new Error(`Unknown sticker id ${args?.id}; use find to list stickers.`)
        return entry
      }
      if (action === 'find') {
        const found = await stickerLibrary.find({ query: args.query, emoji: args.emoji, set: args.set, limit: args.limit })
        return { total: found.total, stickers: found.stickers.map(stickerView) }
      }
      if (action === 'view') {
        const entry = await known()
        const preview = await stickerPreview(entry, signal)
        if (preview === undefined) return { sticker: stickerView(entry), note: 'No still image is available for this animated sticker.' }
        const store = ctx.get('attachments')
        const image = store === undefined ? undefined : await store.saveImage({ data: preview.data, mediaType: preview.mediaType, name: `sticker-${entry.id}${extname(preview.path)}` })
        return { sticker: stickerView(entry), path: preview.path, ...(image === undefined ? {} : { image }) }
      }
      if (action === 'note') {
        const entry = await known()
        return { sticker: stickerView(await stickerLibrary.setMeaning(entry.id, args.meaning ?? '')) }
      }
      if (action === 'add_set') {
        const setName = typeof args.set === 'string' ? args.set.trim().replace(/^https?:\/\/t\.me\/addstickers\//u, '') : ''
        if (setName.length === 0) throw new Error('set is required: the sticker set name.')
        const result = await call('getStickerSet', { name: setName }, signal)
        const stored = await stickerLibrary.remember(Array.isArray(result?.stickers) ? result.stickers : [], { setTitle: result?.title, source: 'set' })
        return { set: result?.name ?? setName, title: result?.title ?? null, added: stored.length, stickers: stored.map(stickerView) }
      }
      if (action === 'send') {
        const entry = await known()
        if (typeof args.thread !== 'string' && typeof args.thread !== 'number') throw new Error('thread is required')
        const sessionId = exec?.agent?.id ?? exec?.agent?.session?.id
        return sendToTopic({
          to: args.thread,
          chat: args.chat,
          sticker: entry,
          from: typeof sessionId === 'string' ? { label: `session ${sessionId}`, sessionId } : undefined,
        }, signal)
      }
      throw new Error('action must be find, view, note, add_set or send')
    },
  }

  if (typeof ctx.inject === 'function') {
    // Register whenever the Host tool registry is available; the
    // registration ends with this plugin.
    ctx.inject(['tools'], (scoped) => {
      scoped.tools.register(sendTool)
      scoped.tools.register(stickerTool)
    })
  } else if (typeof ctx.get('tools')?.register === 'function') {
    ctx.effect(() => ctx.get('tools').register(sendTool), 'dsh-telegram-bot: telegram_send tool')
    ctx.effect(() => ctx.get('tools').register(stickerTool), 'dsh-telegram-bot: telegram_sticker tool')
  }

  /** Requests written by `dsh-telegram-send` or any process with DSH home access. */
  const outbox = createSpool({
    dir: OUTBOX_DIR,
    handle: (request) => sendToTopic(request),
    ready: () => lifetime !== undefined && !bridgeAbort.signal.aborted,
    onError: (error) => reportError('outbox', error),
  })
  ctx.effect(() => {
    void stateReady.then(() => outbox.start()).catch((error) => reportError('outbox', error))
    return () => outbox.stop()
  }, 'dsh-telegram-bot: outbox')

  // Subagents a topic's session starts share one status card at the bottom of
  // the topic (createAgentBoards in @soffits/dsh-plugin-sdk/channel).
  const agentBoards = createAgentBoards({
    parentOf: (id) => ctx.get('agents')?.get(id)?.session?.header?.parentSession,
    topicOf: (sessionId) => (lifetime === undefined ? undefined : chatForSession(sessionId)),
    showsTurn: (chat) => chat.busy && !chat.done,
    labelOf: (parentId, childId) => subagentLabel(ctx, parentId, childId),
    modelOf: async (id) => (await sessionModelOf(ctx, id).catch(() => undefined))?.model,
    post: postAgentStatus,
    edit: editAgentStatus,
    remove: (chat, messageId) => deleteMessage(chat.chatId, chat.threadId, messageId),
    reportError,
    tr,
  })
  ctx.on('subagent/start', (info) => fireAndForget('subagent status', () => agentBoards.onStart(info)), { global: true })
  ctx.on('subagent/end', (info) => {
    try {
      agentBoards.onEnd(info)
    } catch (error) {
      reportError('subagent status', error)
    }
  }, { global: true })
  ctx.effect(() => () => agentBoards.dispose(), 'dsh-telegram-bot: subagent status')

  // Record each Telegram sender on the prompt the session controller built for it.
  ctx.on('agent/pre-step', (payload, next) => principals.preStep(payload, next), { global: true })
  // Host-wide feeds: every session's events, whichever client started the
  // turn. Only sessions bound to a topic are mirrored.
  ctx.on('session/event', (session, event) => {
    try {
      onMirrorEvent(session, event)
    } catch (error) {
      reportError('mirror-event', error)
    }
    // Topic session titles: prefix every title DSH generates with the topic
    // name, and start the first one. Both run after the current event, so the
    // title service has folded it and no event is appended inside another's
    // delivery.
    if (event?.type === 'session/title' && event.data?.source?.kind !== 'user') {
      const topic = topicOfSession(session?.id)
      if (topic !== undefined) {
        fireAndForget('topic-title', () => {
          const live = ctx.get('agents')?.get(session.id)?.session
          if (live !== undefined) syncTopicTitle(live, topic.chatId, topic.threadId)
        })
      }
    } else if (event?.type === 'request/header') {
      fireAndForget('topic-title', () => startTopicTitle(session))
    }
  }, { global: true })
  ctx.on('agent/assistant-stream', (payload) => {
    try {
      const chat = chatForSession(payload?.agent?.session?.id)
      if (chat === undefined || chat.turnSource !== 'mirror') return
      if (readLive(config.mirrorTurns, true) !== true && chat.steerFollow !== true) return
      onFrame(chat, payload.frame)
    } catch (error) {
      reportError('mirror-stream', error)
    }
  }, { global: true })

  ctx.on('settings/document-updated', (ns) => {
    if (ns === name) scheduleRestart('settings')
  })
  ctx.on('credentials/reference-updated', (ref) => {
    if (ref === tokenRefOf(config)) scheduleRestart('token')
  })

  ctx.effect(
    () => {
      void start().catch((error) => reportError('start', error))
      return () => {
        if (restartTimer !== undefined) {
          clearTimeout(restartTimer)
          restartTimer = undefined
        }
        if (startRetryTimer !== undefined) {
          clearTimeout(startRetryTimer)
          startRetryTimer = undefined
        }
        bridgeAbort.abort()
        void stop().catch((error) => reportError('stop', error))
      }
    },
    'dsh-telegram-bot: runtime',
  )
}


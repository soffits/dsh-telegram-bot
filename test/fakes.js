/** Fakes of the DSH Host and the Bot API for tests that run the whole bridge. */
import './setup-home.js'
import { EventEmitter } from 'node:events'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import https from 'node:https'
import { STATUS_DIR } from '../src/constants.js'
import { followupThroughGate, makeAgentModel, makeTitleService } from '@soffits/dsh-plugin-sdk/channel/testing'

export const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** The Web model catalog the fake session controller offers. */
export const CATALOG_GROUPS = [
  {
    id: 'anthropic',
    name: 'Anthropic',
    models: [
      { id: 'claude-opus-5-5', name: 'Claude Opus 5.5', reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'medium', name: 'Medium' }, { id: 'high', name: 'High' }], defaultEffort: 'medium' } },
      { id: 'claude-sonnet-5', name: 'Claude Sonnet 5', reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }], defaultEffort: 'high' } },
    ],
  },
  { id: 'example-gateway', name: 'Gateway', models: [{ id: 'gemini-pro-high', name: 'Gemini Pro (High)' }] },
  {
    id: 'deepseek-official',
    name: 'DeepSeek',
    models: [{ id: 'deepseek-flash', name: 'DeepSeek V4.1 Flash', reasoning: { efforts: [{ id: 'off', name: 'Off' }, { id: 'high', name: 'High' }, { id: 'max', name: 'Max' }] } }],
  },
  {
    id: 'openrouter',
    name: 'OpenRouter',
    models: Array.from({ length: 11 }, (_, index) => ({ id: `vendor/model-${index + 1}`, name: `Router Model ${index + 1}` })),
  },
]
export const OPUS = { provider: 'anthropic', model: 'claude-opus-5-5', reasoningEffort: 'medium' }
export const GEMINI = { provider: 'example-gateway', model: 'gemini-pro-high' }

/**
 * Fake Host with live agents. Agent-scoped events also reach listeners that
 * the plugin registered with `{ global: true }`, as in the real event bus.
 */
export function makeHost() {
  const hostEvents = new EventEmitter()
  hostEvents.setMaxListeners(100)
  const live = new Map()
  const created = []
  const logs = []
  const cleanups = []
  let sequence = 0
  const sessionRecords = []
  /** Titles persisted in session logs, by session id: `{ title, source }`. */
  const titleSnapshots = new Map()
  const workspaces = [
    { id: 'workspace-default', path: '/tmp/default-workspace', title: 'default-workspace', sessionIds: [], attachSession() {} },
    { id: 'workspace-notes', path: '/tmp/notes', title: 'notes', sessionIds: [], attachSession() {} },
  ]

  function makeAgent(id, cwd, options = defaultOptions) {
    const events = new EventEmitter()
    events.setMaxListeners(100)
    const session = {
      id,
      header: { cwd },
      events: [],
      append(type, data) {
        const event = { type, data, seq: this.events.length, time: Date.now() }
        this.events.push(event)
        if (type === 'session/title') Object.assign(this, { title: data.title, titleSource: data.source, titleSeqs: data.messageSeqs })
        agent.emit('session/event', this, event)
        return event
      },
      snapshotEvents() { return [...this.events] },
      requestHeader() { return this.events.findLast((event) => event.type === 'request/header')?.data.header },
    }
    const persisted = titleSnapshots.get(id)
    if (persisted !== undefined) Object.assign(session, { title: persisted.title, titleSource: persisted.source, titleSeqs: [] })
    const agent = {
      id,
      session,
      model: makeAgentModel(session, options),
      ctx: { on: (name, fn) => { events.on(name, fn); return () => events.off(name, fn) } },
      status: 'idle',
      received: [],
      followup(message) { followupThroughGate(this, message, [...events.listeners('agent/pre-step'), ...hostEvents.listeners('agent/pre-step')]) },
      injected: [],
      inject(message) { this.injected.push(message) },
      /** Messages sent into a running turn; the test plays what DSH does next. */
      steered: [],
      steer(message) {
        this.steered.push(message)
        this.inbox.nextStep.push(message)
        this.onSteer?.(message)
      },
      inbox: {
        nextStep: [],
        nextTurn: [],
        get hasPending() { return this.nextStep.length > 0 || this.nextTurn.length > 0 },
        remove(id) {
          for (const list of [this.nextStep, this.nextTurn]) {
            const index = list.findIndex((message) => message.id === id)
            if (index !== -1) list.splice(index, 1)
          }
        },
      },
      whenIdle() { return wait(20) },
      cancel() {},
      /** Emit one agent-scoped event to the agent and to global listeners. */
      emit(name, ...args) {
        events.emit(name, ...args)
        hostEvents.emit(name, ...args)
      },
    }
    live.set(id, agent)
    return agent
  }

  /** Saved default model, as the Web UI's model picker saves it. */
  const defaults = {
    selection: { ...OPUS },
    saved: [],
    currentSelection() { return { ...this.selection } },
    async saveSelection(selection) {
      this.selection = { ...selection }
      this.saved.push({ ...selection })
    },
  }
  /** Agent options that follow the default, like the session controller's. */
  const defaultOptions = {
    get provider() { return defaults.selection.provider },
    get model() { return defaults.selection.model },
    get reasoningEffort() { return defaults.selection.reasoningEffort },
  }
  const modelSelections = []
  const goals = new Map()
  const services = {
    credentials: { resolve: async () => ({ value: 'TEST_TOKEN' }) },
    goals: { get: (agent) => goals.get(agent?.id) },
    agentDefaultModel: defaults,
    agents: {
      get: (id) => live.get(id),
      list: () => [...live.values()],
      create: async ({ sessionId, meta, agentOptions }) => ({ agent: makeAgent(sessionId, meta?.cwd, agentOptions) }),
      resume: async ({ resumeSessionId, agentOptions }) => ({ agent: live.get(resumeSessionId) ?? makeAgent(resumeSessionId, undefined, agentOptions) }),
    },
    sessionController: {
      create: async (options) => {
        sequence += 1
        created.push(options)
        return { sessionId: makeAgent(`session-${sequence}`, options.cwd).id }
      },
      resolveAgent: async (id) => ({ agent: live.get(id) ?? makeAgent(id, undefined) }),
      fork: async () => ({ sessionId: 'session-fork' }),
      modelCatalog: async () => ({ default: defaults.currentSelection(), groups: CATALOG_GROUPS, failures: [] }),
      /** The Web UI's model switch: check, record on the agent, save the default. */
      selectModel: async (request) => {
        const { sessionId, ...selection } = request
        await services.llm.resolveCallConfig(selection)
        live.get(sessionId).model.select(selection)
        await defaults.saveSelection(selection)
        return { selected: selection }
      },
    },
    sessionQuery: {
      listSessions: async () => sessionRecords,
      readTitleSnapshot: async (id) => ({ session: { id }, title: titleSnapshots.get(id) ?? { title: 'Generated title', source: { kind: 'provider', provider: 'fake' } } }),
      readSurface: async () => ({ events: [] }),
      readSession: async () => ({ events: [] }),
    },
    workspaceRegistry: {
      list: () => workspaces.map(({ path, ...workspace }) => ({ ...workspace, defaultEnvironmentId: `env-${workspace.id}` })),
      environments: { mainDirectory: (id) => workspaces.find((workspace) => `env-${workspace.id}` === id)?.path },
      create: async () => ({ id: 'workspace-new', attachSession() {} }),
    },
    llm: {
      listModels: async () => [],
      resolveModelInfo: async () => ({ context: { contextWindow: 262_144 } }),
      /** The host's routing check, which every model switch runs first. */
      resolveCallConfig: async (selection) => {
        const offered = CATALOG_GROUPS.find((group) => group.id === selection.provider)?.models.some((model) => model.id === selection.model)
        if (!offered) throw new Error(`model ${selection.provider}/${selection.model} is unavailable`)
        modelSelections.push({ ...selection })
        return {}
      },
    },
    attachments: {
      async saveFile({ data, name }) { return { attachmentId: `file-${name}`, name, bytes: data.length } },
      async saveImage({ data, name, mediaType }) { return { attachmentId: `image-${name}`, name, bytes: data.length, mediaType, width: 1, height: 1 } },
    },
    sessionTitle: makeTitleService(),
    tools: { register(definition) { tools.set(definition.name, definition); return () => tools.delete(definition.name) } },
  }
  const provided = {}
  const tools = new Map()
  const ctx = {
    provide(name, value) { provided[name] = value },
    logger: { info(message) { logs.push(`I ${message}`) }, warn(message) { logs.push(`W ${message}`) } },
    get: (name) => services[name] ?? provided[name],
    on(name, fn) { hostEvents.on(name, fn); return () => hostEvents.off(name, fn) },
    bail(name, ...args) {
      for (const listener of hostEvents.listeners(name)) {
        const answer = listener(...args)
        if (answer !== undefined && answer !== null) return answer
      }
      return undefined
    },
    effect(fn) { cleanups.push(fn()) },
  }
  return { ctx, services, goals, live, created, logs, makeAgent, sessionRecords, titleSnapshots, provided, tools, defaults, modelSelections, cleanup: () => { for (const fn of cleanups) fn?.() } }
}

/**
 * Fake Bot API. Updates are pushed by the test; getUpdates long-polls briefly.
 */
export function makeTelegram() {
  const calls = []
  const pending = []
  const missingThreads = new Set()
  /** Thread id -> Bot API error for every call into that topic. */
  const goneThreads = new Map()
  const undeletable = new Set()
  /** Method -> retry_after values Telegram's flood control answers with, one per call, before it lets the method through. */
  const floods = new Map()
  /** Method -> how many calls reach Telegram and get no answer. */
  const lost = new Map()
  /** Method -> how many calls never connect. */
  const unreachable = new Map()
  /** Chats `getChat` knows, by id. */
  const chats = new Map()
  /** Files the bot can download, by file id: `{ data, ext }`. */
  const files = new Map()
  let messageId = 0
  let topicId = 7000
  let updateId = 0
  const fake = (options, callback) => {
    const method = String(options.path).split('/').pop()
    const request = new EventEmitter()
    const response = new EventEmitter()
    response.setEncoding = () => {}
    response.statusCode = 200
    request.destroy = (error) => request.emit('error', error ?? new Error('destroyed'))
    request.on = (name, fn) => EventEmitter.prototype.on.call(request, name, fn)
    process.nextTick(() => callback(response))
    const deliver = (payload, delay = 0) => {
      setTimeout(() => {
        response.emit('data', JSON.stringify(payload))
        response.emit('end')
        request.emit('close')
      }, delay)
    }
    request.end = (value = '') => {
      let body
      try {
        body = value.length > 0 ? JSON.parse(String(value)) : undefined
      } catch {
        // A multipart upload; keep the raw form fields for assertions.
        const raw = Buffer.from(value).toString('latin1')
        const field = (name) => {
          const match = new RegExp(`name="${name}"\r\n\r\n(\\d+)`, 'u').exec(raw)
          return match === null ? undefined : Number(match[1])
        }
        body = { raw, message_thread_id: field('message_thread_id'), direct_messages_topic_id: field('direct_messages_topic_id') }
      }
      if (String(options.path).includes('/file/')) {
        const served = files.get(/\/files\/([^/.]+)\.[^/]*$/u.exec(String(options.path))?.[1])
        setTimeout(() => {
          if (served !== undefined) {
            response.emit('data', served.data)
            response.emit('end')
            request.emit('close')
            return
          }
          // Sticker files and thumbnails are WebP images.
          response.emit('data', String(options.path).includes('sticker') ? Buffer.from('RIFF\0\0\0\0WEBPVP8 data', 'latin1') : Buffer.from('file-data'))
          response.emit('end')
          request.emit('close')
        }, 0)
        return
      }
      if (method === 'getMe') return deliver({ ok: true, result: { id: 1, username: 'testbot' } })
      if (method === 'getFile') {
        calls.push({ method, body })
        const served = files.get(body.file_id)
        return deliver({ ok: true, result: { file_path: `files/${body.file_id}.${served?.ext ?? 'jpg'}`, file_size: served?.data.length ?? 9 } })
      }
      if (method === 'getUpdates') return deliver({ ok: true, result: pending.splice(0) }, 15)
      if (method === 'getChat') {
        calls.push({ method, body })
        return chats.has(body.chat_id) ? deliver({ ok: true, result: chats.get(body.chat_id) }) : deliver({ ok: false, description: 'Bad Request: chat not found' })
      }
      calls.push({ method, body })
      const faults = [[unreachable, false], [lost, true]].find(([table]) => table.get(method) > 0)
      if (faults !== undefined) {
        const [table, connected] = faults
        table.set(method, table.get(method) - 1)
        calls.at(-1)[connected ? 'lost' : 'unreachable'] = true
        setTimeout(() => {
          if (connected) {
            const socket = new EventEmitter()
            request.emit('socket', socket)
            socket.emit('secureConnect')
          }
          request.emit('error', new Error(connected ? 'socket hang up' : 'connect ECONNREFUSED'))
          request.emit('close')
        })
        return
      }
      const flood = floods.get(method)?.shift()
      if (flood !== undefined) {
        calls.at(-1).flooded = true
        return deliver({ ok: false, error_code: 429, description: `Too Many Requests: retry after ${flood}`, parameters: { retry_after: flood } })
      }
      // A deleted topic is gone whichever field addresses it (private-chat
      // topics may be retried with direct_messages_topic_id).
      const topicField = body?.message_thread_id ?? body?.direct_messages_topic_id
      if (goneThreads.has(topicField)) return deliver({ ok: false, description: goneThreads.get(topicField) })
      if (method === 'createForumTopic') {
        topicId += 1
        return deliver({ ok: true, result: { message_thread_id: topicId, name: body.name } })
      }
      if (method === 'editForumTopic') {
        if (missingThreads.has(body.message_thread_id)) return deliver({ ok: false, description: 'Bad Request: message thread not found' })
        return deliver({ ok: true, result: true })
      }
      if (method === 'deleteForumTopic' && undeletable.has(body.message_thread_id)) {
        return deliver({ ok: false, description: 'Bad Request: not enough rights to delete the topic' })
      }
      if (method === 'getStickerSet') {
        return deliver({ ok: true, result: { name: body.name, title: 'Cat Moods', stickers: [
          { file_id: 'sticker-set-1', file_unique_id: 'U-SET-1', emoji: '😾', set_name: body.name, is_animated: false, is_video: false },
          { file_id: 'sticker-set-2', file_unique_id: 'U-SET-2', emoji: '😻', set_name: body.name, is_animated: true, is_video: false, thumbnail: { file_id: 'sticker-set-2-thumb' } },
        ] } })
      }
      if (['sendDocument', 'sendPhoto', 'sendSticker', 'sendVoice', 'sendAudio', 'sendVideo', 'sendAnimation'].includes(method)) {
        messageId += 1
        return deliver({ ok: true, result: { message_id: messageId } })
      }
      if (method === 'sendMessage' || method === 'editMessageText') {
        messageId += 1
        calls.at(-1).result = { message_id: messageId }
        return deliver({ ok: true, result: { message_id: messageId } })
      }
      return deliver({ ok: true, result: true })
    }
    return request
  }
  const pushCallback = (threadId, data, callbackMessageId, from = { id: 42 }) => {
    updateId += 1
    pending.push({
      update_id: updateId,
      callback_query: {
        id: `cb-${updateId}`,
        from,
        data,
        message: { message_id: callbackMessageId, chat: { id: 100, type: 'private' }, message_thread_id: threadId },
      },
    })
  }
  const push = (message) => {
    updateId += 1
    messageId += 1
    pending.push({ update_id: updateId, message: { message_id: messageId, date: 1, chat: { id: 100, type: 'private', first_name: 'Annie' }, from: { id: 42 }, ...message } })
  }
  return { fake, calls, push, pushCallback, missingThreads, goneThreads, undeletable, chats, floods, lost, unreachable, files }
}

/** Start the plugin against fresh fakes and an optional initial state. */
export async function start(config = {}, initialState = {}, prepare = () => {}) {
  await mkdir(STATUS_DIR, { recursive: true })
  // Message ids restart with every fake bot; old sends must not match them.
  await rm(join(STATUS_DIR, 'sent-messages.json'), { force: true })
  await rm(join(STATUS_DIR, 'stickers.json'), { force: true })
  await rm(join(STATUS_DIR, 'actions.json'), { force: true })
  await rm(join(STATUS_DIR, 'sticker-previews'), { recursive: true, force: true })
  await writeFile(join(STATUS_DIR, 'state.json'), JSON.stringify({ version: 2, sessions: {}, threads: {}, updateLedger: {}, updateOffset: 0, ...initialState }))
  const host = makeHost()
  const telegram = makeTelegram()
  prepare({ host, telegram })
  const originalRequest = https.request
  https.request = telegram.fake
  const { apply } = await import('../src/index.js')
  apply(host.ctx, {
    enabled: true,
    tokenRef: 'TEST_TOKEN',
    allowedUsers: ['42'],
    allowedChats: ['100'],
    cwd: '/tmp/default-workspace',
    language: 'en',
    showThinking: false,
    showToolCalls: false,
    ...config,
  })
  await wait(80)
  return {
    host,
    telegram,
    readState: async () => JSON.parse(await readFile(join(STATUS_DIR, 'state.json'), 'utf8')),
    stop: () => {
      host.cleanup()
      https.request = originalRequest
    },
  }
}


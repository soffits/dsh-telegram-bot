/**
 * Receipts of what the plugin sends into topics on someone's behalf (the Host
 * service, the `telegram_send` tool, the `dsh-telegram-send` spool, and the
 * uploads of presented files and reply images). One is written before the send
 * and closed after it, so a send that a lost connection or a restart left open
 * is known as such and never repeated, and a later reply to a sent message can
 * tell the agent what was sent, when and by whom, even when the topic's session
 * has changed since.
 *
 * A receipt's `status` is `queued` (nothing has left, it may still be sent),
 * `pending` (being sent), `confirmed`, `failed` (nothing reached the chat),
 * `partial` (some of it did) or `uncertain` (Telegram never answered).
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { STATUS_DIR } from './constants.js'

/** Default file of the log. */
export const SENT_LOG_PATH = join(STATUS_DIR, 'sent-messages.json')
/** Most sends kept; older ones are dropped first. */
export const SENT_LOG_MAX_ENTRIES = 1000
/** Sends older than this are dropped. */
export const SENT_LOG_MAX_AGE_MS = 180 * 24 * 60 * 60 * 1000
/** Longest text kept per send, in characters. */
export const SENT_LOG_MAX_TEXT = 20_000

/**
 * Set while a receipted send runs: inside it a request that may have reached
 * Telegram is never sent again.
 */
export const receiptedSend = new AsyncLocalStorage()

/** Whether sending a Bot API request a second time would show the chat something twice. */
export const showsTwice = (method) => /^(send(?!ChatAction)|copy|forward|create)/u.test(method)

/**
 * Open the log. Reading happens once, on first use; a missing or broken file
 * starts an empty log. Receipts an earlier run left `pending` become `partial`
 * or `uncertain` as they are read; `takeInterrupted` hands them out.
 * @param options.path - log file.
 * @param options.now - clock, for tests.
 * @param options.onError - reports a failed write.
 */
export function createSentLog({ path = SENT_LOG_PATH, now = Date.now, onError = () => {} } = {}) {
  let entries
  let loading
  let writing = Promise.resolve()
  let interrupted = []

  async function load() {
    if (entries !== undefined) return entries
    loading ??= (async () => {
      let read = []
      try {
        const data = JSON.parse(await readFile(path, 'utf8'))
        if (Array.isArray(data?.entries)) read = data.entries.filter((entry) => entry !== null && typeof entry === 'object')
      } catch {
        read = []
      }
      interrupted = read.filter((entry) => entry.status === 'pending' || entry.status === 'queued')
      for (const entry of interrupted) {
        if (entry.status === 'pending') entry.status = entry.messageIds?.length > 0 ? 'partial' : 'uncertain'
      }
      entries = read
      return entries
    })()
    return loading
  }

  function prune() {
    const oldest = now() - SENT_LOG_MAX_AGE_MS
    entries = entries.filter((entry) => Date.parse(entry.sentAt ?? '') >= oldest)
    if (entries.length > SENT_LOG_MAX_ENTRIES) entries = entries.slice(-SENT_LOG_MAX_ENTRIES)
  }

  function save() {
    const snapshot = JSON.stringify({ version: 1, entries }) + '\n'
    writing = writing.then(async () => {
      await mkdir(dirname(path), { recursive: true, mode: 0o700 })
      const temporary = `${path}.tmp`
      await writeFile(temporary, snapshot, { mode: 0o600 })
      await rename(temporary, path)
    }).catch(onError)
    return writing
  }

  return {
    /** The receipt of one operation id, if any. */
    async operation(operationId) {
      await load()
      return entries.findLast((entry) => entry.operationId === operationId)
    },
    /**
     * Write the receipt of one send, before anything leaves.
     * @param entry - `{ chatId, threadId, topic, text, files, sticker,
     *   fromSession, job, label, boundSession, recorded, status, operationId,
     *   path, quiet }`; `status` is `pending` unless the send waits in a
     *   queue (`queued`, with the `path` to upload it from). An earlier try
     *   of the same `operationId` is replaced.
     * @returns the receipt, for `settle` and `discard`.
     */
    async open(entry) {
      await load()
      if (entry.operationId !== undefined) entries = entries.filter((earlier) => earlier.operationId !== entry.operationId)
      const text = typeof entry.text === 'string' ? entry.text : ''
      const receipt = {
        chatId: entry.chatId,
        threadId: entry.threadId ?? null,
        topic: entry.topic ?? null,
        messageIds: [],
        sentAt: new Date(now()).toISOString(),
        status: entry.status ?? 'pending',
        text: text.length > SENT_LOG_MAX_TEXT ? text.slice(0, SENT_LOG_MAX_TEXT) : text,
        textCut: text.length > SENT_LOG_MAX_TEXT ? text.length - SENT_LOG_MAX_TEXT : 0,
        files: Array.isArray(entry.files) ? entry.files : [],
        ...(entry.sticker === undefined || entry.sticker === null ? {} : { sticker: entry.sticker }),
        ...(entry.operationId === undefined ? {} : { operationId: entry.operationId }),
        ...(entry.path === undefined ? {} : { path: entry.path, quiet: entry.quiet === true }),
        fromSession: entry.fromSession ?? null,
        job: entry.job ?? null,
        label: entry.label ?? null,
        boundSession: entry.boundSession ?? null,
        recorded: entry.recorded === true,
      }
      entries.push(receipt)
      prune()
      await save()
      return receipt
    },
    /**
     * Update a receipt with what happened.
     * @param receipt - from `open`.
     * @param outcome - the fields that changed, `status` among them.
     */
    async settle(receipt, outcome) {
      Object.assign(receipt, outcome)
      await save()
    },
    /** Remove the receipt of a send that was never needed. */
    async discard(receipt) {
      await load()
      const index = entries.indexOf(receipt)
      if (index !== -1) entries.splice(index, 1)
      await save()
    },
    /**
     * The receipts an earlier run left open, each handed out once: those
     * `queued` still have to be sent, the others may or may not be in the chat.
     */
    async takeInterrupted() {
      await load()
      const taken = interrupted
      interrupted = []
      if (taken.length > 0) await save()
      return taken
    },
    /**
     * Find the send one Telegram message belongs to.
     * @param chatId - chat of the message.
     * @param messageId - its id.
     * @returns the entry, or undefined.
     */
    async find(chatId, messageId) {
      if (chatId === undefined || chatId === null || !Number.isSafeInteger(messageId)) return undefined
      await load()
      const chat = String(chatId)
      for (let index = entries.length - 1; index >= 0; index -= 1) {
        const entry = entries[index]
        if (String(entry.chatId) === chat && entry.messageIds?.includes(messageId)) return entry
      }
      return undefined
    },
    /** Wait for pending writes (tests and shutdown). */
    flush: () => writing,
  }
}

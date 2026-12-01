/**
 * Lumigram's encrypted chats (OpenPGP over ordinary Telegram messages) from the bot's side.
 *
 * Everything cryptographic runs in `lumigram-pgp`, a command built from Lumigram's own Rust crate
 * (lumigram-cli/), so keys, messages, notations and limits are exactly the app's. This file holds the wire
 * formats Lumigram's Swift code adds around that crate (key messages, chat names, media details, verification
 * notes) and the per-chat state: whose key, whether replies are encrypted.
 */
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, extname, join } from 'node:path'
import { STATUS_DIR } from './constants.js'

export const LUMIGRAM_STATE_PATH = join(STATUS_DIR, 'lumigram.json')

const MESSAGE_HEADER = '-----BEGIN PGP MESSAGE-----'
const MESSAGE_FOOTER = '-----END PGP MESSAGE-----'
const KEY_HEADER = '-----BEGIN PGP PUBLIC KEY BLOCK-----'
const KEY_FOOTER = '-----END PGP PUBLIC KEY BLOCK-----'
const SIGNED_HEADER = '-----BEGIN PGP SIGNED MESSAGE-----'
const SIGNATURE_FOOTER = '-----END PGP SIGNATURE-----'

/** The file name Lumigram gives encrypted media and long texts. */
export const MEDIA_FILE_NAME = 'encrypted.pgp'
export const MEDIA_MIME_TYPE = 'application/pgp-encrypted'
/** Emoji verification messages (LumigramSAS.swift) and the "I verified your key" note (LumigramVerifyNote.swift). */
export const SAS_MARKER = '🔐 Lumigram verification'
export const VERIFIED_MARKER = '✅ Lumigram: key verified'

/** Lumigram reads at most this much text from a long-text file as a text bubble. */
const MAX_TEXT_FILE = 64 * 1024
/** The Bot API lets bots download files up to 20 MB. */
const MAX_DOWNLOAD = 20 * 1024 * 1024

/** Exactly one armored block from `header` to `footer`, nothing around it (LumigramArmor.isBlock). */
function isBlock(text, header, footer) {
  if (typeof text !== 'string' || Buffer.byteLength(text) >= 70_000) return false
  const trimmed = text.trim()
  return trimmed.startsWith(header) && trimmed.endsWith(footer) && trimmed.split(header).length === 2
}

/** An OpenPGP message and nothing else. */
export function isArmoredMessage(text) {
  return isBlock(text, MESSAGE_HEADER, MESSAGE_FOOTER)
}

export function isClearsigned(text) {
  return isBlock(text, SIGNED_HEADER, SIGNATURE_FOOTER)
}

/** A message carrying a public key block: a key message, or a key pasted by hand. */
export function isKeyMessage(text) {
  return typeof text === 'string' && Buffer.byteLength(text) < 70_000 && text.includes(KEY_HEADER) && text.includes(KEY_FOOTER)
}

/**
 * Lumigram's key message: up to 400 characters starting with 🔑, then one key block and nothing after it. Only
 * this form brings a chat partner's key; a key pasted by hand is not taken.
 */
export function isMarkedKeyMessage(text) {
  if (typeof text !== 'string') return false
  const trimmed = text.trim()
  const start = trimmed.indexOf(KEY_HEADER)
  if (!trimmed.startsWith('🔑') || start < 0) return false
  return [...trimmed.slice(0, start)].length <= 400 && isBlock(trimmed.slice(start), KEY_HEADER, KEY_FOOTER)
}

/** The one public key block in `text`, or undefined when there is none or more than one. */
export function keyBlock(text) {
  const start = text.indexOf(KEY_HEADER)
  if (start < 0) return undefined
  const end = text.indexOf(KEY_FOOTER, start + KEY_HEADER.length)
  if (end < 0) return undefined
  if (text.indexOf(KEY_HEADER, end) >= 0) return undefined
  return text.slice(start, end + KEY_FOOTER.length)
}

/** Whether a Telegram document is an OpenPGP file (LumigramArmor.isFile). */
export function isPgpDocument(document) {
  if (document === null || typeof document !== 'object') return false
  const ext = extname(String(document.file_name ?? '')).toLowerCase()
  return ['.pgp', '.gpg', '.asc'].includes(ext) || document.mime_type === MEDIA_MIME_TYPE
}

/**
 * Telegram's packed 64-bit peer id for a user (Postbox `PeerId.toInt64()`, namespace 0): the id's low 32 bits stay,
 * its high bits move up three places. Lumigram names chats by these values.
 * @param id - Telegram user id.
 * @returns the packed id, as a decimal string.
 */
export function packedPeerId(id) {
  const value = BigInt(id)
  return String(((value >> 32n) << 35n) | (value & 0xffffffffn))
}

/**
 * The chat a signature names (Lumigram's chat notation): both people of a one-to-one chat, the same on both
 * sides (LumigramEncryptionRules.chatName). For a bot's private chat, the bot and the user.
 */
export function chatNotation(botId, userId) {
  const [a, b] = [BigInt(packedPeerId(botId)), BigInt(packedPeerId(userId))]
  return a <= b ? `users:${a}:${b}` : `users:${b}:${a}`
}

/** A fingerprint in groups of four, as Lumigram shows it. */
export function groupedFingerprint(fingerprint) {
  return String(fingerprint).match(/.{1,4}/gu)?.join(' ') ?? ''
}

/**
 * The key message Lumigram sends (LumigramEncryptionEngine.keyMessage): a 🔑 intro, the fingerprint, the key.
 * @param fingerprint - hex fingerprint.
 * @param publicKey - armored public key as `shareKey` makes it.
 * @param tr - the bot's translator (English, Russian).
 */
export function keyMessageText(fingerprint, publicKey, tr) {
  const intro = tr('🔑 My OpenPGP key for encrypted messages. Any OpenPGP app can use it.', '🔑 Мой ключ OpenPGP для зашифрованных сообщений. Подойдёт любое приложение OpenPGP.')
  return `${intro}\n${tr('Fingerprint', 'Отпечаток')}: ${groupedFingerprint(fingerprint)}\n\n${publicKey.trim()}`
}

/** One emoji-verification message: a marker line and one line of JSON with `type` and a 32-hex transaction `t`. */
export function parseSasMessage(text) {
  const lines = String(text).split('\n')
  if (lines.length !== 2 || lines[0] !== SAS_MARKER || Buffer.byteLength(lines[1]) >= 1024) return undefined
  let object
  try {
    object = JSON.parse(lines[1])
  } catch {
    return undefined
  }
  if (object === null || typeof object !== 'object' || typeof object.type !== 'string' || !/^[0-9a-fA-F]{32}$/u.test(object.t ?? '')) return undefined
  return { type: object.type, transaction: object.t }
}

/** The `cancel` that ends an emoji verification (keys sorted, as JSONSerialization's `.sortedKeys` writes them). */
export function sasCancelText(transaction) {
  return `${SAS_MARKER}\n${JSON.stringify({ t: transaction, type: 'cancel', v: '1' })}`
}

/** "I verified your key": the verified key, then the key that verified it; no MAC, since no QR code was scanned. */
export function verifiedNoteText(shown, scanner) {
  return [VERIFIED_MARKER, shown, scanner].join('\n')
}

export function parseVerifiedNote(text) {
  const lines = String(text).split('\n')
  if ((lines.length !== 3 && lines.length !== 4) || lines[0] !== VERIFIED_MARKER || lines[1] === '' || lines[2] === '') return undefined
  return { shown: lines[1], scanner: lines[2], proven: lines.length === 4 }
}

/** Width and height of a PNG, JPEG, GIF or WebP picture, when its header says. */
export function imageSize(data) {
  if (data.length >= 24 && data.toString('latin1', 1, 4) === 'PNG') return { width: data.readUInt32BE(16), height: data.readUInt32BE(20) }
  if (data.length >= 10 && data.toString('latin1', 0, 4) === 'GIF8') return { width: data.readUInt16LE(6), height: data.readUInt16LE(8) }
  if (data.length >= 30 && data.toString('latin1', 0, 4) === 'RIFF' && data.toString('latin1', 8, 12) === 'WEBP') {
    const chunk = data.toString('latin1', 12, 16)
    if (chunk === 'VP8X') return { width: 1 + data.readUIntLE(24, 3), height: 1 + data.readUIntLE(27, 3) }
    if (chunk === 'VP8L') {
      const bits = data.readUInt32LE(21)
      return { width: 1 + (bits & 0x3fff), height: 1 + ((bits >> 14) & 0x3fff) }
    }
    if (chunk === 'VP8 ') return { width: data.readUInt16LE(26) & 0x3fff, height: data.readUInt16LE(28) & 0x3fff }
  }
  if (data.length >= 4 && data[0] === 0xff && data[1] === 0xd8) {
    let offset = 2
    while (offset + 9 < data.length) {
      if (data[offset] !== 0xff) return undefined
      const marker = data[offset + 1]
      const length = data.readUInt16BE(offset + 2)
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
        return { width: data.readUInt16BE(offset + 7), height: data.readUInt16BE(offset + 5) }
      }
      offset += 2 + length
    }
  }
  return undefined
}

/** An Ogg Opus recording's length in seconds, from its last page's granule position (48 kHz). */
export function oggDuration(data) {
  const last = data.lastIndexOf(Buffer.from('OggS'))
  if (last < 0 || last + 14 > data.length) return undefined
  const granule = Number(data.readBigUInt64LE(last + 6))
  return granule > 0 ? granule / 48_000 : undefined
}

const MIME_BY_EXTENSION = {
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.gif': 'image/gif',
  '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.aac': 'audio/aac', '.flac': 'audio/flac', '.wav': 'audio/wav',
  '.ogg': 'audio/ogg', '.oga': 'audio/ogg', '.opus': 'audio/ogg',
  '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm', '.mkv': 'video/x-matroska',
  '.pdf': 'application/pdf', '.txt': 'text/plain', '.md': 'text/markdown', '.json': 'application/json',
  '.zip': 'application/zip', '.csv': 'text/csv', '.html': 'text/html',
  '.tgs': 'application/x-tgsticker',
}

/**
 * What an outgoing file is, as Lumigram's `media@` notation describes it (LumigramMediaDetails), from the Bot API
 * method the plain upload would use. Videos go as files: Lumigram draws a video bubble from its size, which only a
 * container parser could read here, and a file opens just the same.
 * @param method - `sendPhoto`, `sendVoice`, `sendAudio`, `sendAnimation`, `sendVideo` or `sendDocument`.
 * @param file - `{ name, data }`.
 */
export function mediaDetails(method, file) {
  const mimeType = MIME_BY_EXTENSION[extname(file.name).toLowerCase()] ?? 'application/octet-stream'
  const size = () => imageSize(file.data) ?? {}
  switch (method) {
    case 'sendPhoto': return { kind: 'photo', mimeType, ...size() }
    case 'sendAnimation': return { kind: 'gif', mimeType: 'image/gif', ...size() }
    case 'sendVoice': {
      const duration = oggDuration(file.data)
      return { kind: 'voice', mimeType: 'audio/ogg', ...(duration === undefined ? {} : { duration }) }
    }
    case 'sendAudio': return { kind: 'audio', mimeType: mimeType.startsWith('audio/') ? mimeType : 'audio/mpeg' }
    default: return { kind: 'file', mimeType }
  }
}

/** Thrown for an `{"error":…}` answer of lumigram-pgp. */
export class PgpError extends Error {
  constructor(code, detail) {
    super(`${code}${detail ? `: ${detail}` : ''}`)
    this.code = code
  }
}

/**
 * Runs lumigram-pgp, one request per process. Requests that use our key name the key files; the key itself never
 * passes through this process.
 * @param options - `program`; `secretKeyFile`, `passphraseFile` (may be empty); `timeoutMs`.
 * @returns `request(op, fields, { own })`, resolving to the `ok` value.
 */
export function createPgpCli({ program, secretKeyFile, passphraseFile, timeoutMs = 60_000 }) {
  return {
    request(op, fields = {}, { own = false } = {}) {
      const body = JSON.stringify({
        op,
        ...fields,
        ...(own ? { secretKeyFile, ...(passphraseFile ? { passphraseFile } : {}) } : {}),
      })
      return new Promise((resolve, reject) => {
        const child = spawn(program, [], { stdio: ['pipe', 'pipe', 'ignore'] })
        const chunks = []
        const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs)
        child.on('error', (error) => {
          clearTimeout(timer)
          reject(new PgpError('unavailable', error.message))
        })
        child.stdout.on('data', (chunk) => chunks.push(chunk))
        child.on('close', (status) => {
          clearTimeout(timer)
          let answer
          try {
            answer = JSON.parse(Buffer.concat(chunks).toString('utf8'))
          } catch {
            reject(new PgpError('unavailable', `lumigram-pgp exited with ${status}`))
            return
          }
          if (answer?.ok !== undefined) resolve(answer.ok)
          else reject(new PgpError(answer?.error?.code ?? 'internal', answer?.error?.detail ?? ''))
        })
        child.stdin.on('error', () => {})
        child.stdin.end(body)
      })
    },
  }
}

/**
 * The bot's memory of each private chat: the person's key (trusted on first use), the keys it replaced, whether it
 * was verified, which of our keys went there, and whether the person writes encrypted now. A JSON file the plugin
 * alone writes.
 * @param options - `path`; `onError` for failed writes.
 */
export function createLumigramStore({ path = LUMIGRAM_STATE_PATH, onError = () => {} } = {}) {
  let data
  let writing = Promise.resolve()
  return {
    async load() {
      try {
        const parsed = JSON.parse(await readFile(path, 'utf8'))
        data = parsed !== null && typeof parsed === 'object' && parsed.chats !== null && typeof parsed.chats === 'object' ? parsed : undefined
      } catch {
        data = undefined
      }
      data ??= { version: 1, chats: {} }
    },
    /** The entry of a chat; never undefined after `load`. */
    get(chatId) {
      return data?.chats[String(chatId)] ?? {}
    },
    has(chatId) {
      return data?.chats[String(chatId)] !== undefined
    },
    async update(chatId, change) {
      data ??= { version: 1, chats: {} }
      const entry = { ...(data.chats[String(chatId)] ?? {}) }
      const result = change(entry)
      if (Object.keys(entry).length === 0) delete data.chats[String(chatId)]
      else data.chats[String(chatId)] = entry
      const snapshot = JSON.stringify(data, null, 2)
      writing = writing.then(async () => {
        await mkdir(dirname(path), { recursive: true, mode: 0o700 })
        const temporary = `${path}.${randomUUID()}.tmp`
        await writeFile(temporary, snapshot, { mode: 0o600 })
        await rename(temporary, path)
      }).catch(onError)
      await writing
      return result
    },
  }
}

/** Whether `incoming` (a key message) comes after the stored copy `key` (LumigramEncryptionRules.receiveKey). */
function isNewer(incoming, key) {
  if (!Number.isSafeInteger(key?.messageId)) return true
  if (incoming.messageId > key.messageId) return true
  return typeof incoming.date === 'number' && typeof key.date === 'number' && incoming.date > key.date
}

/**
 * A key message from the chat partner, Signal's way: the first key is trusted, a new one takes over at once and is
 * reported, unless their current key vouched for it (Lumigram's rotation certification), which takes over quietly.
 * @param entry - the chat's entry, changed in place.
 * @param incoming - `{ fingerprint, publicKey, messageId, date }`.
 * @param options - `vouched`: their current key certified this one; `merged`: the stored copy merged with this
 *   one when the fingerprint is the same.
 * @returns `new`, `same`, `vouched`, `switched` or `earlier`.
 */
export function receiveKey(entry, incoming, { vouched = false, merged } = {}) {
  const current = entry.key
  if (current === undefined) {
    entry.key = incoming
    return 'new'
  }
  if (current.fingerprint === incoming.fingerprint) {
    const key = { ...current, publicKey: merged ?? current.publicKey }
    if (isNewer(incoming, current)) Object.assign(key, { messageId: incoming.messageId, date: incoming.date ?? current.date })
    entry.key = key
    return 'same'
  }
  if ((entry.retired ?? []).some((key) => key.fingerprint === incoming.fingerprint) || !isNewer(incoming, current)) return 'earlier'
  entry.retired = [...(entry.retired ?? []).filter((key) => key.fingerprint !== current.fingerprint), current]
  entry.key = incoming
  if (vouched) {
    entry.vouchedFrom = current.fingerprint
    return 'vouched'
  }
  entry.replaced = current.fingerprint
  delete entry.vouchedFrom
  entry.verified = false
  return 'switched'
}

/**
 * The bot's side of Lumigram's encrypted chats.
 * @param options - `cli` (createPgpCli), `store` (createLumigramStore), `botId()`; `tempDir` for file work.
 */
export function createLumigram({ cli, store, botId, tempDir = tmpdir() }) {
  let own
  let names
  /** Decrypted files waiting for the bot's attachment code, by stand-in file id. */
  const files = new Map()

  /** Our key as shared: fingerprint, post-quantum or not, the armored public key. Read once. */
  async function ownKey() {
    if (own !== undefined) return own
    const status = await cli.request('ownKeyStatus', {}, { own: true })
    if (status.problem !== null && status.problem !== undefined) throw new PgpError(status.problem, 'our key cannot be used')
    const shared = await cli.request('shareKey', {}, { own: true })
    own = {
      fingerprint: status.key.fingerprint,
      pq: status.key.pq === true,
      publicKey: shared.publicKey,
      version: status.key.fingerprint + (status.key.pq === true ? '+pq' : ''),
    }
    return own
  }

  /** The names of Lumigram's signature notations, as its core defines them (`chat`, `media`, `fileName`, `caption`). */
  async function notationNames() {
    names ??= await cli.request('notations')
    return names
  }

  function notation(chatId) {
    return chatNotation(botId(), chatId)
  }

  /** Their keys a signature is checked against: the current one and those it replaced. */
  function senderKeys(entry) {
    return [entry.key, ...(entry.retired ?? [])].filter(Boolean).map((key) => key.publicKey)
  }

  /** How a signature reads, for the line the agent sees. */
  function signatureNote(signature, entry) {
    const theirs = (fingerprint) => [entry.key, ...(entry.retired ?? [])].some((key) => key?.fingerprint === fingerprint)
    switch (signature?.status) {
      case 'verified': return theirs(signature.fingerprint) ? 'signature verified' : '⚠️ signed by a key that is not theirs'
      case 'readdressed': return '⚠️ signed by them for another chat or person, then re-sent here'
      case 'unsigned': return '⚠️ not signed'
      case 'unknownSigner': return '⚠️ signed by an unknown key'
      default: return '⚠️ bad signature'
    }
  }

  function marker(result, entry) {
    return `[🔒 encrypted${result.quantumSafe === true ? ' (post-quantum)' : ''}, ${signatureNote(result.signature, entry)}]`
  }

  async function withTemp(task) {
    const directory = await mkdtemp(join(tempDir, 'dsh-lumigram-'))
    try {
      return await task(directory)
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  }

  /**
   * Opens one encrypted file from the chat.
   * @returns `{ data, name, details, caption, result }`.
   */
  async function openFile(chatId, bytes, senders) {
    return withTemp(async (directory) => {
      const input = join(directory, 'in.pgp')
      const output = join(directory, 'out')
      await writeFile(input, bytes, { mode: 0o600 })
      const maxOutput = Math.min(Math.max(bytes.length * 4, 1 << 20), 200 << 20)
      const result = await cli.request('decryptFile', { input, output, senders, chat: notation(chatId), maxOutput }, { own: true })
      const data = await readFile(output)
      const notes = Object.fromEntries((result.notations ?? []).map((n) => [n.name, n.value]))
      const named = await notationNames()
      let details
      try {
        details = JSON.parse(notes[named.media] ?? 'null')
      } catch {
        details = null
      }
      const name = String(notes[named.fileName] ?? result.fileName ?? 'file').split(/[\\/]/u).pop().replace(/[\r\n]/gu, '').slice(0, 200) || 'file'
      return { data, name, details: details ?? { kind: 'file' }, caption: notes[named.caption] ?? '', result }
    })
  }

  /**
   * A decrypted file as the Telegram message fields that carry that kind of file, pointing at a stand-in file id
   * that `takeFile` serves, so the bot's usual attachment code (pictures, transcribed voice) handles it.
   */
  function standIn(opened) {
    const id = `lumigram:${randomUUID()}`
    const mimeType = typeof opened.details.mimeType === 'string' ? opened.details.mimeType : 'application/octet-stream'
    files.set(id, { data: opened.data, expires: Date.now() + 15 * 60_000 })
    for (const [key, value] of files) if (value.expires < Date.now()) files.delete(key)
    const base = { file_id: id, file_unique_id: id, file_size: opened.data.length }
    const duration = Number.isFinite(opened.details.duration) ? Math.round(opened.details.duration) : undefined
    switch (opened.details.kind) {
      // Telegram photos are JPEG; another picture goes as a document that keeps its type.
      case 'photo': if (mimeType === 'image/jpeg') return { photo: [{ ...base, width: opened.details.width ?? 0, height: opened.details.height ?? 0 }] }
        return { document: { ...base, file_name: opened.name, mime_type: mimeType } }
      case 'voice': return { voice: { ...base, mime_type: mimeType, ...(duration === undefined ? {} : { duration }) } }
      case 'round': return { video_note: { ...base, length: 0, duration: duration ?? 0 } }
      case 'audio': return { audio: { ...base, mime_type: mimeType, file_name: opened.name, duration: duration ?? 0 } }
      default: return { document: { ...base, file_name: opened.name, mime_type: mimeType } }
    }
  }

  /** The kind of media in words, for the agent's marker line. */
  function kindNote(details) {
    if (details.kind === 'sticker') return ` sticker${details.emoji ? ` ${details.emoji}` : ''}`
    return ['photo', 'voice', 'round', 'audio', 'gif', 'video'].includes(details.kind) ? ` ${details.kind === 'round' ? 'round video' : details.kind}` : ' file'
  }

  return {
    /** Whether replies to this chat are encrypted: the person's last message was, and their key can be used. */
    encrypts(chatId) {
      const entry = store.get(chatId)
      return entry.mode === 'encrypted' && entry.key !== undefined && entry.revoked !== true
    },

    /** A decrypted file the message stand-in points at, or undefined for a real Telegram file id. */
    takeFile(fileId) {
      const entry = files.get(fileId)
      if (entry === undefined || entry.expires < Date.now()) return undefined
      return entry.data
    },

    ownKey,

    /**
     * The person wrote something plain (not OpenPGP): their lock is off, so replies are plain too.
     * @returns true when replies were encrypted until now.
     */
    async notePlain(chatId) {
      if (store.get(chatId).mode !== 'encrypted') return false
      await store.update(chatId, (entry) => { entry.mode = 'plain' })
      return true
    },

    /** Forgets the person's key and everything about this chat. */
    async forget(chatId) {
      await store.update(chatId, (entry) => {
        for (const key of Object.keys(entry)) delete entry[key]
      })
    },

    /** Our key message, and that this version of our key went to the chat. */
    async keyMessage(chatId, tr) {
      const key = await ownKey()
      await store.update(chatId, (entry) => { entry.sentOwnKey = key.version })
      return keyMessageText(key.fingerprint, key.publicKey, tr)
    },

    /** Our key message when the chat has not had this version of our key yet (it gained a post-quantum part). */
    async pendingKeyMessage(chatId, tr) {
      const key = await ownKey()
      if (store.get(chatId).sentOwnKey === key.version) return undefined
      return this.keyMessage(chatId, tr)
    },

    /**
     * Reads one incoming message of a private chat.
     * @param message - Bot API message (its chat is private).
     * @param options - `download(fileId)` for .pgp files.
     * @returns one of: `{ type: 'key', change, entry, previous }` (a key message, answered with ours);
     *   `{ type: 'message', message }` (decrypted: the message as the rest of the bot should see it);
     *   `{ type: 'sas', transaction }` (an emoji verification request); `{ type: 'verifiedNote', note, ours }`;
     *   `{ type: 'failed', reason }`; `{ type: 'plain' }` (nothing encrypted; the person's lock is off).
     */
    async receive(message, { download }) {
      const chatId = message.chat.id
      const text = typeof message.text === 'string' ? message.text : undefined
      const forwarded = message.forward_origin !== undefined || message.forward_date !== undefined || message.via_bot !== undefined
      if (text !== undefined && isMarkedKeyMessage(text) && !forwarded && message.from?.id === chatId) {
        return this.receiveKeyMessage(message, text)
      }
      const entry = store.get(chatId)
      if (text !== undefined && isArmoredMessage(text)) {
        let result
        try {
          result = await cli.request('decrypt', { message: text, senders: senderKeys(entry), chat: notation(chatId) }, { own: true })
        } catch (error) {
          return { type: 'failed', reason: error.code ?? 'internal' }
        }
        if (entry.key !== undefined && !forwarded) await store.update(chatId, (e) => { e.mode = 'encrypted' })
        const sas = parseSasMessage(result.text)
        if (sas !== undefined) return { type: 'sas', transaction: sas.transaction, kind: sas.type }
        const note = isClearsigned(result.text) ? await this.verifiedNote(chatId, result.text) : undefined
        if (note !== undefined) return note
        return { type: 'message', message: { ...message, text: result.text, entities: undefined, ...(await this.openReply(message, entry)) }, marker: marker(result, entry) }
      }
      if (text !== undefined && isClearsigned(text)) {
        const note = await this.verifiedNote(chatId, text)
        if (note !== undefined) return note
        return { type: 'plain', keepMode: true }
      }
      if (text !== undefined && isKeyMessage(text)) return { type: 'plain', keepMode: true }
      if (isPgpDocument(message.document)) {
        const size = message.document.file_size
        if (typeof size === 'number' && size > MAX_DOWNLOAD) return { type: 'failed', reason: 'tooLarge' }
        let opened
        try {
          opened = await openFile(chatId, await download(message.document.file_id), senderKeys(entry))
        } catch (error) {
          return { type: 'failed', reason: error.code ?? 'internal' }
        }
        if (entry.key !== undefined && !forwarded) await store.update(chatId, (e) => { e.mode = 'encrypted' })
        const line = marker(opened.result, entry)
        const { document: _document, caption: _caption, caption_entities: _entities, ...rest } = message
        const reply = await this.openReply(message, entry)
        if (opened.details.kind === 'text' && opened.data.length <= MAX_TEXT_FILE) {
          return { type: 'message', message: { ...rest, ...reply, text: opened.data.toString('utf8') }, marker: line }
        }
        const caption = opened.caption.length > 0 ? { caption: opened.caption } : {}
        return { type: 'message', message: { ...rest, ...reply, ...caption, ...standIn(opened) }, marker: `${line.slice(0, -1)},${kindNote(opened.details)}]` }
      }
      return { type: 'plain' }
    },

    /** The message a reply points at, opened when it is encrypted (often one of ours). */
    async openReply(message, entry) {
      const target = message.reply_to_message
      if (target === undefined || target === null) return {}
      const own = await ownKey().catch(() => undefined)
      const senders = [...senderKeys(entry), ...(own === undefined ? [] : [own.publicKey])]
      if (isArmoredMessage(target.text)) {
        try {
          const result = await cli.request('decrypt', { message: target.text, senders, chat: notation(message.chat.id) }, { own: true })
          return { reply_to_message: { ...target, text: result.text, entities: undefined }, quote: undefined }
        } catch {
          return {}
        }
      }
      if (isPgpDocument(target.document) && (target.document.file_size ?? 0) <= MAX_DOWNLOAD) return { reply_to_message: { ...target, document: undefined, text: target.caption ?? '' } }
      return {}
    },

    /** Their key message: the key is stored (or replaces theirs), and the caller answers with ours. */
    async receiveKeyMessage(message, text) {
      const chatId = message.chat.id
      let info
      try {
        info = await cli.request('inspectPublic', { armored: keyBlock(text) })
      } catch (error) {
        // A revoked copy of their stored key ends its use.
        const stored = store.get(chatId).key
        if (error.code === 'revoked' && stored !== undefined) {
          const merged = await cli.request('mergePublic', { stored: stored.publicKey, incoming: keyBlock(text) }).catch(() => undefined)
          if (merged !== undefined) {
            await store.update(chatId, (entry) => {
              entry.key = { ...entry.key, publicKey: merged.publicKey }
              entry.revoked = true
              entry.mode = 'plain'
            })
            return { type: 'key', change: 'revoked', entry: store.get(chatId) }
          }
        }
        return { type: 'failed', reason: error.code ?? 'internal', key: true }
      }
      const before = store.get(chatId)
      const current = before.key
      let vouched = false
      let merged
      if (current !== undefined && current.fingerprint === info.fingerprint && current.publicKey !== info.publicKey) {
        merged = (await cli.request('mergePublic', { stored: current.publicKey, incoming: info.publicKey }).catch(() => undefined))?.publicKey
      } else if (current !== undefined && current.fingerprint !== info.fingerprint) {
        vouched = ((await cli.request('certifiedBy', { armored: keyBlock(text), certifiers: [current.publicKey] }).catch(() => ({ fingerprints: [] }))).fingerprints ?? []).length > 0
      }
      const incoming = { fingerprint: info.fingerprint, publicKey: info.publicKey, messageId: message.message_id, date: Math.min(message.date ?? 0, Math.floor(Date.now() / 1000)), pq: info.pq === true }
      const change = await store.update(chatId, (entry) => {
        const outcome = receiveKey(entry, incoming, { vouched, merged })
        if (outcome !== 'earlier') {
          // Their key message is their invitation: they turned encryption on.
          entry.mode = 'encrypted'
          delete entry.revoked
          entry.name = [message.from?.first_name, message.from?.last_name].filter(Boolean).join(' ') || entry.name
        }
        return outcome
      })
      return { type: 'key', change, entry: store.get(chatId), previous: current }
    },

    /** A "key verified" note (Lumigram's, after a QR scan), when it is about our key and theirs and signed by them. */
    async verifiedNote(chatId, signed) {
      const entry = store.get(chatId)
      if (entry.key === undefined) return undefined
      let checked
      try {
        checked = await cli.request('verifyClearsigned', { text: signed, senders: senderKeys(entry) })
      } catch {
        return undefined
      }
      const note = parseVerifiedNote(checked.text)
      if (note === undefined) return undefined
      const key = await ownKey()
      const valid = checked.signature?.status === 'verified' && checked.signature.fingerprint === entry.key.fingerprint
      return { type: 'verifiedNote', note, valid: valid && note.shown === key.fingerprint && note.scanner === entry.key.fingerprint }
    },

    /**
     * Encrypts one text to the chat partner and us, signed for this chat: one armored message, or `{ file }` (one
     * encrypted.pgp Lumigram shows as text) when it doesn't fit one Telegram message.
     */
    async sealText(chatId, text) {
      const entry = store.get(chatId)
      try {
        const sealed = await cli.request('encrypt', { text, recipients: [entry.key.publicKey], chat: notation(chatId) }, { own: true })
        return { armored: sealed.message }
      } catch (error) {
        if (error.code !== 'tooLarge') throw error
      }
      return { file: await this.sealFile(chatId, { name: 'message.txt', data: Buffer.from(text, 'utf8'), details: { kind: 'text', mimeType: 'text/plain' } }) }
    },

    /** Encrypts one file the way Lumigram encrypts media: the bytes, with name, kind and caption in signed notations. */
    async sealFile(chatId, { name, data, details, caption = '' }) {
      const entry = store.get(chatId)
      const named = await notationNames()
      const notations = [
        { name: named.media, value: JSON.stringify(details) },
        { name: named.fileName, value: name },
        ...(caption.length > 0 ? [{ name: named.caption, value: caption }] : []),
        { name: named.chat, value: notation(chatId) },
      ]
      return withTemp(async (directory) => {
        const input = join(directory, 'in')
        const output = join(directory, 'out.pgp')
        await writeFile(input, data, { mode: 0o600 })
        await cli.request('encryptFile', { input, output, recipients: [entry.key.publicKey], notations }, { own: true })
        return readFile(output)
      })
    },

    /** A "key verified" note from us, signed in the clear: the person's app shows that we verified their key. */
    async verifiedNoteFromUs(chatId) {
      const entry = store.get(chatId)
      const key = await ownKey()
      return (await cli.request('clearsign', { text: verifiedNoteText(entry.key.fingerprint, key.fingerprint) }, { own: true })).armored
    },

    /** The 60-digit safety code both sides show for this chat. */
    async safetyCode(chatId) {
      const entry = store.get(chatId)
      if (entry.key === undefined) return undefined
      const key = await ownKey()
      return (await cli.request('safetyCode', { a: entry.key.fingerprint, b: key.fingerprint })).code
    },

    entry: (chatId) => store.get(chatId),
    update: (chatId, change) => store.update(chatId, change),
    hasChat: (chatId) => store.has(chatId),
  }
}

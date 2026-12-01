import './setup-home.js'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { STATUS_DIR } from '../src/constants.js'
import { telegramToPlain, toTelegramMarkdown } from '../src/formatting.js'
import {
  chatNotation,
  createPgpCli,
  imageSize,
  isArmoredMessage,
  isMarkedKeyMessage,
  keyBlock,
  keyMessageText,
  mediaDetails,
  oggDuration,
  packedPeerId,
  parseSasMessage,
  receiveKey,
  sasCancelText,
} from '../src/lumigram.js'
import { start, wait } from './fakes.js'

const english = (en) => en

test('chat names use Telegram\'s packed peer ids, smaller first', () => {
  assert.equal(packedPeerId(42), '42')
  assert.equal(packedPeerId(0xffffffff), String(0xffffffff))
  // Ids past 32 bits keep their low half and move the rest up three bits (Postbox PeerId.toInt64).
  assert.equal(packedPeerId(7_123_456_789), String((1n << 35n) + (7_123_456_789n - (1n << 32n))))
  assert.equal(chatNotation(1, 42), 'users:1:42')
  assert.equal(chatNotation(42, 1), 'users:1:42')
  assert.equal(chatNotation(8_000_000_000, 42), `users:42:${packedPeerId(8_000_000_000)}`)
})

test('key messages are Lumigram\'s marked form only', () => {
  const key = '-----BEGIN PGP PUBLIC KEY BLOCK-----\n\nxjMEZ\n-----END PGP PUBLIC KEY BLOCK-----'
  const message = keyMessageText('0123456789ABCDEF0123456789ABCDEF01234567', key, english)
  assert.equal(message, `🔑 My OpenPGP key for encrypted messages. Any OpenPGP app can use it.\nFingerprint: 0123 4567 89AB CDEF 0123 4567 89AB CDEF 0123 4567\n\n${key}`)
  assert.ok(isMarkedKeyMessage(message))
  assert.equal(keyBlock(message), key)
  assert.ok(!isMarkedKeyMessage(key), 'a bare key is only offered')
  assert.ok(!isMarkedKeyMessage(`${message}\nand more`), 'nothing may follow the key')
  assert.ok(!isMarkedKeyMessage(`🔑 ${'x'.repeat(400)}\n${key}`), 'the intro is short')
  assert.ok(isArmoredMessage('\n-----BEGIN PGP MESSAGE-----\n\nwcBMA\n-----END PGP MESSAGE-----\n'))
  assert.ok(!isArmoredMessage('see -----BEGIN PGP MESSAGE-----\n\nwcBMA\n-----END PGP MESSAGE-----'))
})

test('an emoji verification is cancelled in Lumigram\'s format', () => {
  const t = '0123456789abcdef0123456789abcdef'
  const cancel = sasCancelText(t)
  assert.equal(cancel, `🔐 Lumigram verification\n{"t":"${t}","type":"cancel","v":"1"}`)
  assert.deepEqual(parseSasMessage(cancel), { type: 'cancel', transaction: t })
  assert.equal(parseSasMessage('🔐 Lumigram verification\n{"type":"start","t":"short"}'), undefined)
})

test('formatted messages become the plain text they show', () => {
  const markdown = '# Plan\n\nSome **bold**, a [link](https://example.org/a_b) and `x_y` cost $1.50 (maybe)!\n\n```js\nconst a = 1 * 2;\n```'
  assert.equal(telegramToPlain(toTelegramMarkdown(markdown), 'MarkdownV2').trim(),
    'Plan\n\nSome bold, a link (https://example.org/a_b) and x_y cost $1.50 (maybe)!\n\nconst a = 1 * 2;')
  assert.equal(telegramToPlain('<b>Done</b> &lt;3 <a href="https://a.example/?q=1&amp;r=2">site</a> <code>x</code>', 'HTML'), 'Done <3 site (https://a.example/?q=1&r=2) x')
  assert.equal(telegramToPlain('*kept* as is', undefined), '*kept* as is')
})

test('a changed key takes over at once and is reported, unless the old one vouched for it', () => {
  const entry = {}
  const key = (fingerprint, messageId) => ({ fingerprint, publicKey: `key ${fingerprint}`, messageId, date: messageId })
  assert.equal(receiveKey(entry, key('A', 10)), 'new')
  assert.equal(receiveKey(entry, key('A', 12), { merged: 'merged A' }), 'same')
  assert.equal(entry.key.publicKey, 'merged A')
  assert.equal(entry.key.messageId, 12)
  entry.verified = true
  assert.equal(receiveKey(entry, key('B', 11)), 'earlier', 'an older key message is history')
  assert.equal(receiveKey(entry, key('B', 20)), 'switched')
  assert.equal(entry.verified, false)
  assert.equal(entry.replaced, 'A')
  assert.equal(receiveKey(entry, key('A', 30)), 'earlier', 'a key they used before does not come back on its own')
  assert.equal(receiveKey(entry, key('C', 40), { vouched: true }), 'vouched')
  assert.equal(entry.vouchedFrom, 'B')
  assert.deepEqual(entry.retired.map((k) => k.fingerprint), ['A', 'B'])
})

test('outgoing files are described the way Lumigram describes media', () => {
  const png = Buffer.alloc(24)
  png.write('\x89PNG', 0, 'latin1')
  png.writeUInt32BE(640, 16)
  png.writeUInt32BE(480, 20)
  assert.deepEqual(imageSize(png), { width: 640, height: 480 })
  assert.deepEqual(mediaDetails('sendPhoto', { name: 'chart.png', data: png }), { kind: 'photo', mimeType: 'image/png', width: 640, height: 480 })
  const ogg = Buffer.alloc(40)
  ogg.write('OggS', 0, 'latin1')
  ogg.writeBigUInt64LE(48_000n * 3n, 6)
  assert.equal(oggDuration(ogg), 3)
  assert.deepEqual(mediaDetails('sendVoice', { name: 'note.ogg', data: ogg }), { kind: 'voice', mimeType: 'audio/ogg', duration: 3 })
  assert.deepEqual(mediaDetails('sendVideo', { name: 'clip.mp4', data: Buffer.alloc(4) }), { kind: 'file', mimeType: 'video/mp4' })
  assert.deepEqual(mediaDetails('sendDocument', { name: 'report.pdf', data: Buffer.alloc(4) }), { kind: 'file', mimeType: 'application/pdf' })
})

// The rest plays a Lumigram user against the bot, with Lumigram's own OpenPGP core on both sides.
const PROGRAM = process.env.LUMIGRAM_PGP ?? fileURLToPath(new URL('../lumigram-cli/target/release/lumigram-pgp', import.meta.url))
const skip = existsSync(PROGRAM) ? false : 'lumigram-pgp is not built (lumigram-cli/build.sh)'
const USER = 42
const BOT = 1
const CHAT = chatNotation(BOT, USER)

/** The file part of a multipart upload the fake Bot API kept. */
function uploaded(call) {
  const raw = call.body.raw
  const head = raw.indexOf('filename="encrypted.pgp"')
  assert.ok(head > 0, 'sent as encrypted.pgp')
  assert.match(raw.slice(head, head + 80), /Content-Type: application\/pgp-encrypted/u)
  const begin = raw.indexOf('\r\n\r\n', head) + 4
  return Buffer.from(raw.slice(begin, raw.lastIndexOf('\r\n--')), 'latin1')
}

/** Lumigram's notation names, from its core. */
const notationNames = () => createPgpCli({ program: PROGRAM }).request('notations')

async function keys() {
  const dir = await mkdtemp(join(tmpdir(), 'lumigram-test-'))
  const make = async (name) => {
    const file = join(dir, `${name}.asc`)
    const made = await createPgpCli({ program: PROGRAM }).request('generate', { userId: name, secretKeyOutFile: file })
    return { file, fingerprint: made.key.fingerprint, publicKey: made.key.publicKey, pq: made.key.pq, cli: createPgpCli({ program: PROGRAM, secretKeyFile: file }) }
  }
  return { dir, bot: await make('Bot'), user: await make('Ana') }
}

/** A message from the user in their private chat with the bot. */
function fromUser(run, message) {
  run.telegram.push({ chat: { id: USER, type: 'private', first_name: 'Ana' }, from: { id: USER, first_name: 'Ana' }, message_thread_id: 1, ...message })
}

async function decryptAs(person, armored, chat = CHAT, senders) {
  return person.cli.request('decrypt', { message: armored, senders, chat }, { own: true })
}

test('a Lumigram user turns encryption on, talks encrypted, and turns it off', { skip }, async () => {
  const { dir, bot, user } = await keys()
  await rm(join(STATUS_DIR, 'lumigram.json'), { force: true })
  const run = await start({ allowedUsers: [String(USER)], allowedChats: [], lumigramProgram: PROGRAM, lumigramKeyFile: bot.file })
  const named = await notationNames()
  try {
    // 1. The lock: the user's key message, exactly as Lumigram writes it.
    const shared = await user.cli.request('shareKey', {}, { own: true })
    fromUser(run, { text: keyMessageText(user.fingerprint, shared.publicKey, english) })
    await wait(1500)
    const answer = run.telegram.calls.find((call) => call.method === 'sendMessage' && isMarkedKeyMessage(call.body.text))
    assert.ok(answer, 'the bot answers with its key message')
    assert.equal(answer.body.message_thread_id, undefined, 'in the topic the key came from (All)')
    const botKey = await user.cli.request('inspectPublic', { armored: keyBlock(answer.body.text) })
    assert.equal(botKey.fingerprint, bot.fingerprint)
    assert.equal(botKey.pq, true, 'the bot\'s key carries the post-quantum subkey')
    const stored = JSON.parse(await readFile(join(STATUS_DIR, 'lumigram.json'), 'utf8')).chats[String(USER)]
    assert.equal(stored.key.fingerprint, user.fingerprint)
    assert.equal(stored.mode, 'encrypted')
    assert.equal(run.host.created.length, 0, 'a key message starts no session')
    const sinceOn = run.telegram.calls.length

    // 2. An encrypted message reaches the agent as text, marked.
    const sealed = await user.cli.request('encrypt', { text: 'hello in secret', recipients: [botKey.publicKey], chat: CHAT }, { own: true })
    fromUser(run, { text: sealed.message })
    await wait(1500)
    const agent = run.host.live.get('session-1')
    assert.ok(agent, 'a session started for it')
    const prompt = agent.received[0].content.filter((block) => block.type === 'text').map((block) => block.text).join('\n')
    assert.equal(prompt, '[🔒 encrypted (post-quantum), signature verified]\nhello in secret')
    const topic = run.telegram.calls.find((call) => call.method === 'createForumTopic')
    assert.equal(topic.body.name, '🔒 Session', 'a topic the bot names in an encrypted chat gets a plain name')
    const thread = 7001

    // 3. What the bot sends there leaves encrypted, signed for this chat and to this user.
    const plainTexts = () => run.telegram.calls.slice(sinceOn).filter((call) => (call.method === 'sendMessage' || call.method === 'editMessageText') && call.body.chat_id === USER && !isArmoredMessage(call.body.text) && !isMarkedKeyMessage(call.body.text) && !String(call.body.text).startsWith('-----BEGIN PGP SIGNED MESSAGE-----'))
    await wait(300)
    assert.deepEqual(plainTexts().map((call) => call.body.text), [], 'nothing went out in plain text')
    fromUser(run, { message_thread_id: thread, text: (await user.cli.request('encrypt', { text: '/pgp', recipients: [botKey.publicKey], chat: CHAT }, { own: true })).message })
    await wait(1500)
    const status = run.telegram.calls.filter((call) => call.method === 'sendMessage' && call.body.message_thread_id === thread).at(-1)
    assert.ok(isArmoredMessage(status.body.text), 'the /pgp answer is encrypted')
    assert.equal(status.body.parse_mode, undefined)
    const opened = await decryptAs(user, status.body.text, CHAT, [botKey.publicKey])
    assert.match(opened.text, /my replies here are encrypted/u)
    assert.match(opened.text, new RegExp(user.fingerprint.slice(0, 4)))
    assert.deepEqual(opened.signature, { status: 'verified', fingerprint: bot.fingerprint, addressed: true })
    assert.equal(opened.quantumSafe, true)
    assert.deepEqual(new Set(opened.recipients), new Set([bot.fingerprint, user.fingerprint]))
    const elsewhere = await decryptAs(user, status.body.text, chatNotation(BOT, 99), [botKey.publicKey])
    assert.equal(elsewhere.signature.status, 'readdressed', 'the signature names this chat')

    // The safety code matches the one Lumigram computes, and "verified" tells the app with a signed note.
    const inThread = () => run.telegram.calls.filter((call) => call.method === 'sendMessage' && call.body.message_thread_id === thread)
    const ask = async (text, replies = 1) => {
      const before = inThread().length
      fromUser(run, { message_thread_id: thread, text: (await user.cli.request('encrypt', { text, recipients: [botKey.publicKey], chat: CHAT }, { own: true })).message })
      for (let waited = 0; inThread().length < before + replies && waited < 10_000; waited += 100) await wait(100)
      return inThread().slice(before)
    }
    const code = (await user.cli.request('safetyCode', { a: bot.fingerprint, b: user.fingerprint })).code
    const coded = await ask('/pgp code')
    assert.ok((await decryptAs(user, coded[0].body.text, CHAT, [botKey.publicKey])).text.includes(code))
    const verified = await ask('/pgp verified', 2)
    // Only fingerprints, signed: sent as it is, since Lumigram reads the note only from a message.
    const checked = await user.cli.request('verifyClearsigned', { text: verified[0].body.text, senders: [botKey.publicKey] })
    assert.equal(checked.text, `✅ Lumigram: key verified\n${user.fingerprint}\n${bot.fingerprint}`)
    assert.equal(checked.signature.status, 'verified')

    // A file the agent sends is Lumigram's encrypted media.
    const chart = join(dir, 'chart.png')
    const header = Buffer.alloc(24)
    header.write('\x89PNG', 0, 'latin1')
    header.writeUInt32BE(320, 16)
    header.writeUInt32BE(200, 20)
    await writeFile(chart, header)
    await run.host.tools.get('telegram_send').execute({ thread: String(thread), files: [chart] }, { agent: { id: agent.id } })
    const media = run.telegram.calls.filter((call) => call.method === 'sendDocument').at(-1)
    await writeFile(join(dir, 'chart.pgp'), uploaded(media))
    const shown = await user.cli.request('decryptFile', { input: join(dir, 'chart.pgp'), output: join(dir, 'chart.out'), senders: [botKey.publicKey], chat: CHAT }, { own: true })
    const described = Object.fromEntries(shown.notations.map((n) => [n.name, n.value]))
    assert.deepEqual(JSON.parse(described[named.media]), { kind: 'photo', mimeType: 'image/png', width: 320, height: 200 })
    assert.equal(described[named.fileName], 'chart.png')
    assert.deepEqual(await readFile(join(dir, 'chart.out')), header)

    // 4. A long answer is one encrypted file Lumigram shows as text, never split.
    const long = `${'A long answer. '.repeat(300)}The end.`
    const session = { id: agent.id }
    agent.emit('session/event', session, { type: 'turn/start', data: { turn: 7 } })
    agent.emit('session/event', session, { type: 'assistant/message', data: { turn: 7, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: long }] } } })
    agent.emit('session/event', session, { type: 'turn/end', data: { turn: 7, reason: { kind: 'completed' } } })
    await wait(2000)
    const file = run.telegram.calls.filter((call) => call.method === 'sendDocument').at(-1)
    assert.ok(file, 'sent as a document')
    assert.match(file.body.raw, /name="disable_content_type_detection"\r\n\r\ntrue/u)
    const input = join(dir, 'long.pgp')
    await writeFile(input, uploaded(file))
    const output = join(dir, 'long.txt')
    const read = await user.cli.request('decryptFile', { input, output, senders: [botKey.publicKey], chat: CHAT }, { own: true })
    assert.ok(await readFile(output, 'utf8') === long, 'the whole answer, as written')
    const notations = Object.fromEntries(read.notations.map((n) => [n.name, n.value]))
    assert.deepEqual(JSON.parse(notations[named.media]), { kind: 'text', mimeType: 'text/plain' })
    assert.equal(notations[named.fileName], 'message.txt')
    assert.equal(notations[named.chat], CHAT)
    assert.equal(read.signature.status, 'verified')
    assert.deepEqual(plainTexts().map((call) => call.body.text), [], 'still nothing in plain text')

    // 5. An encrypted picture arrives as the picture.
    const png = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000', 'hex')
    const picture = join(dir, 'picture.png')
    await writeFile(picture, png)
    const sealedPicture = join(dir, 'picture.pgp')
    await user.cli.request('encryptFile', {
      input: picture,
      output: sealedPicture,
      recipients: [botKey.publicKey],
      notations: [
        { name: named.media, value: JSON.stringify({ kind: 'photo', mimeType: 'image/png', width: 1, height: 1 }) },
        { name: named.fileName, value: 'photo.png' },
        { name: named.caption, value: 'look' },
        { name: named.chat, value: CHAT },
      ],
    }, { own: true })
    const bytes = await readFile(sealedPicture)
    run.telegram.files.set('enc-photo', { data: bytes, ext: 'pgp' })
    fromUser(run, { message_thread_id: thread, document: { file_id: 'enc-photo', file_unique_id: 'enc-photo', file_name: 'encrypted.pgp', mime_type: 'application/pgp-encrypted', file_size: bytes.length } })
    await wait(1500)
    const last = agent.received.at(-1)
    const image = last.content.find((block) => block.type === 'image')
    assert.ok(image, 'the decrypted picture is attached as an image')
    assert.equal(image.attachment.mediaType, 'image/png')
    assert.match(last.content.filter((block) => block.type === 'text').map((block) => block.text).join('\n'), /^\[🔒 encrypted \(post-quantum\), signature verified, photo\]\nlook/u)

    // 6. Emoji verification can't work with a bot: it is cancelled, so the app stops waiting.
    const transaction = 'ab'.repeat(16)
    const start = `🔐 Lumigram verification\n${JSON.stringify({ t: transaction, type: 'start', v: '1' })}`
    fromUser(run, { message_thread_id: thread, text: (await user.cli.request('encrypt', { text: start, recipients: [botKey.publicKey], chat: CHAT }, { own: true })).message })
    await wait(1500)
    const replies = run.telegram.calls.filter((call) => call.method === 'sendMessage' && call.body.message_thread_id === thread).slice(-2)
    const cancel = await decryptAs(user, replies[0].body.text, CHAT, [botKey.publicKey])
    assert.deepEqual(parseSasMessage(cancel.text), { type: 'cancel', transaction })

    // 7. A plain message means the lock is off: replies are plain again.
    fromUser(run, { message_thread_id: thread, text: 'plain now' })
    await wait(800)
    agent.emit('session/event', session, { type: 'turn/start', data: { turn: 9 } })
    agent.emit('session/event', session, { type: 'assistant/message', data: { turn: 9, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'plain answer' }] } } })
    agent.emit('session/event', session, { type: 'turn/end', data: { turn: 9, reason: { kind: 'completed' } } })
    await wait(800)
    assert.ok(run.telegram.calls.some((call) => call.method === 'sendMessage' && String(call.body.text).includes('plain answer')))
  } finally {
    run.stop()
    await rm(dir, { recursive: true, force: true })
  }
})

test('a changed key is used at once and noted in the session', { skip }, async () => {
  const { dir, bot, user } = await keys()
  await rm(join(STATUS_DIR, 'lumigram.json'), { force: true })
  const run = await start({ allowedUsers: [String(USER)], allowedChats: [], lumigramProgram: PROGRAM, lumigramKeyFile: bot.file })
  try {
    fromUser(run, { text: 'hello' })
    await wait(300)
    const agent = run.host.live.get('session-1')
    fromUser(run, { message_thread_id: 7001, text: keyMessageText(user.fingerprint, (await user.cli.request('shareKey', {}, { own: true })).publicKey, english) })
    await wait(1200)
    const fresh = await createPgpCli({ program: PROGRAM }).request('generate', { userId: 'Ana', secretKeyOutFile: join(dir, 'new.asc') })
    fromUser(run, { message_thread_id: 7001, text: keyMessageText(fresh.key.fingerprint, fresh.key.publicKey, english) })
    await wait(1200)
    const notes = [
      ...agent.session.events.filter((event) => event.type === 'user/message').map((event) => event.data),
      ...agent.injected,
    ].filter((message) => message.source?.kind === 'telegram-topic').map((message) => message.content[0].text)
    assert.equal(notes.length, 2)
    assert.match(notes[0], /turned on encrypted messages/u)
    assert.match(notes[1], /key changed/u)
    const stored = JSON.parse(await readFile(join(STATUS_DIR, 'lumigram.json'), 'utf8')).chats[String(USER)]
    assert.equal(stored.key.fingerprint, fresh.key.fingerprint)
    assert.equal(stored.replaced, user.fingerprint)
  } finally {
    run.stop()
    await rm(dir, { recursive: true, force: true })
  }
})

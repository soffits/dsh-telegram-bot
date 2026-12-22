import './setup-home.js'
import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createExtensions } from '../src/extensions.js'
import { start, wait } from './fakes.js'

const PNG = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000', 'hex')

test('extensions are checked when added and keep their order', async () => {
  let changes = 0
  const extensions = createExtensions({ builtIn: ['new'], onChange: () => { changes += 1 } })
  assert.throws(() => extensions.add({ commands: [] }), /needs a name/u)
  assert.throws(() => extensions.add({ name: 'a', commands: [{ command: 'new', run() {} }] }), /\/new is taken/u)
  assert.throws(() => extensions.add({ name: 'a', commands: [{ command: 'Bad-Name', run() {} }] }), /a-z/u)
  const remove = extensions.add({ name: 'a', outbound: (request) => ({ ...request, payload: { ...request.payload, text: `${request.payload.text}a` } }) })
  extensions.add({ name: 'b', outbound: (request) => ({ ...request, payload: { ...request.payload, text: `${request.payload.text}b` } }), liveDrafts: () => { throw new Error('broken') } })
  assert.equal((await extensions.send({ method: 'sendMessage', payload: { text: '' } }, {})).payload.text, 'ab')
  assert.equal(extensions.liveDrafts(1), false, 'an extension that fails to answer keeps drafts out')
  remove()
  assert.equal((await extensions.send({ method: 'sendMessage', payload: { text: '' } }, {})).payload.text, 'b')
  assert.equal(changes, 3)
})

test('an extension reads messages first, rewrites what goes out and keeps drafts out of a chat', async () => {
  const run = await start()
  const seen = []
  try {
    const remove = run.host.provided.telegramTopics.extend({
      name: 'test',
      inbound: async (message, context) => {
        seen.push({ type: context.type, threadId: context.threadId, botId: context.botId })
        if (message.text === 'take it') {
          await context.reply('taken')
          return null
        }
        if (message.text === 'picture') {
          const { text: _text, ...rest } = message
          return { message: { ...rest, document: { file_id: 'made-1', file_unique_id: 'made-1', file_name: 'p.png', mime_type: 'image/png', file_size: PNG.length } }, marker: '[made]', files: { 'made-1': PNG } }
        }
        if (message.text?.startsWith('sealed:')) return { message: { ...message, text: message.text.slice(7) }, marker: '[opened]' }
        return undefined
      },
      outbound: async (request, context) => {
        if (context.chatId !== 100) return undefined
        if (request.method === 'sendPhoto') throw new Error('no pictures here')
        if (request.method === 'sendMessage' && typeof request.payload.text === 'string') {
          const { parse_mode: _mode, ...payload } = request.payload
          return { method: 'sendMessage', payload: { ...payload, text: `<${request.payload.text.length}>` } }
        }
        return undefined
      },
      liveDrafts: (chatId) => chatId !== 100,
      commands: [{ command: 'hello', description: { en: 'Say hello', ru: 'Привет' }, run: (args, context) => context.reply(`hello ${args.join(' ')} from ${context.chat.id}`) }],
    })
    await wait(1200)
    const menu = run.telegram.calls.filter((call) => call.method === 'setMyCommands').at(-1)
    assert.deepEqual(menu.body.commands.at(-1), { command: 'hello', description: 'Say hello' }, 'the menu is published again with the command')

    run.telegram.push({ text: 'take it' })
    await wait(400)
    assert.equal(run.host.created.length, 0, 'a message an extension took starts nothing')
    assert.equal(run.telegram.calls.filter((call) => call.method === 'sendMessage').at(-1).body.text, '<5>', 'its own reply goes out through the outbound transforms too')

    run.telegram.push({ text: 'sealed:hello there' })
    await wait(800)
    const agent = run.host.live.get('session-1')
    const prompt = agent.received[0].content.filter((block) => block.type === 'text').map((block) => block.text).join('\n')
    assert.equal(prompt, '[opened]\nhello there')
    assert.deepEqual(seen[1], { type: 'message', threadId: undefined, botId: 1 })
    const thread = run.telegram.calls.find((call) => call.method === 'createForumTopic').body
    assert.ok(thread !== undefined)

    run.telegram.push({ message_thread_id: 7001, text: 'picture' })
    await wait(800)
    const last = agent.received.at(-1)
    assert.equal(last.content.find((block) => block.type === 'image')?.attachment.mediaType, 'image/png', 'a made-up file id serves the bytes the extension gave')
    assert.match(last.content.find((block) => block.type === 'text').text, /^\[made\]/u)

    run.telegram.push({ message_thread_id: 7001, text: '/hello you' })
    await wait(400)
    assert.equal(run.telegram.calls.filter((call) => call.method === 'sendMessage').at(-1).body.text, `<${'hello you from 100'.length}>`)

    // No live drafts: no placeholders, and the answer goes out whole.
    const before = run.telegram.calls.length
    const long = 'word '.repeat(2000)
    const session = { id: agent.id }
    agent.emit('session/event', session, { type: 'turn/start', data: { turn: 5 } })
    agent.emit('session/event', session, { type: 'assistant/message', data: { turn: 5, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: long }] } } })
    agent.emit('session/event', session, { type: 'turn/end', data: { turn: 5, reason: { kind: 'completed' } } })
    await wait(1500)
    const sent = run.telegram.calls.slice(before).filter((call) => call.method === 'sendMessage' || call.method === 'editMessageText')
    assert.equal(sent.length, 1, 'one message, not split')
    assert.ok(Number(sent[0].body.text.slice(1, -1)) >= long.trim().length, 'the whole answer')

    // A refused send is not sent another way.
    const picture = join(tmpdir(), 'chart.png')
    await writeFile(picture, PNG)
    await assert.rejects(run.host.provided.telegramTopics.send({ to: 7001, files: [picture] }), /no pictures here/u)
    assert.equal(run.telegram.calls.filter((call) => call.method === 'sendPhoto' || call.method === 'sendDocument').length, 0)

    remove()
    run.telegram.push({ message_thread_id: 7001, text: 'sealed:as is' })
    await wait(600)
    assert.equal(agent.received.at(-1).content.find((block) => block.type === 'text').text, 'sealed:as is', 'a removed extension sees nothing')
  } finally {
    run.stop()
  }
})

test('an extension gets the presses on its own buttons and answers in Markdown', async () => {
  const run = await start()
  const presses = []
  try {
    const remove = run.host.provided.telegramTopics.extend({
      name: 'ask',
      inbound: async (message, context) => {
        const ids = await context.answer(`${'word '.repeat(1000)}\n\n**done**`, { reply_markup: { inline_keyboard: [[{ text: 'Yes', callback_data: 'ext:ask:7:yes' }]] } })
        presses.push(ids)
        return null
      },
      pressed: async ({ data, query }, context) => {
        if (data === 'late') throw new Error('too late')
        presses.push({ data, by: query.from.id, chatId: context.chatId, threadId: context.threadId })
        return 'noted'
      },
    })
    run.telegram.push({ message_thread_id: 7001, text: 'hi' })
    await wait(600)
    const sent = run.telegram.calls.filter((call) => call.method === 'sendMessage' && call.body.message_thread_id === 7001)
    assert.ok(sent.length > 1, 'a long answer is split')
    assert.equal(presses[0].length, sent.length)
    assert.equal(sent[0].body.reply_markup, undefined)
    assert.equal(sent.at(-1).body.reply_markup.inline_keyboard[0][0].callback_data, 'ext:ask:7:yes')
    assert.equal(sent.at(-1).body.text.trim().slice(-6), '*done*')

    const answer = () => run.telegram.calls.filter((call) => call.method === 'answerCallbackQuery').at(-1).body
    run.telegram.pushCallback(7001, 'ext:ask:7:yes', presses[0].at(-1))
    await wait(300)
    assert.deepEqual(presses[1], { data: '7:yes', by: 42, chatId: 100, threadId: 7001 })
    assert.equal(answer().text, 'noted')
    run.telegram.pushCallback(7001, 'ext:ask:late', presses[0].at(-1))
    await wait(300)
    assert.deepEqual([answer().text, answer().show_alert], ['too late', true])
    run.telegram.pushCallback(7001, 'ext:ask:7:yes', presses[0].at(-1), { id: 99 })
    await wait(300)
    assert.equal(answer().text, 'Access denied')
    remove()
    run.telegram.pushCallback(7001, 'ext:ask:7:yes', presses[0].at(-1))
    await wait(300)
    assert.match(answer().text, /no longer known/u)
    assert.equal(presses.length, 2)
    assert.equal(run.host.created.length, 0)
  } finally {
    run.stop()
  }
})

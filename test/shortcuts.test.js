import './setup-home.js'
import assert from 'node:assert/strict'
import test from 'node:test'
import { Config } from '../src/config.js'
import { shortcutFor, shortcutKeyboard } from '../src/shortcuts.js'
import { start, wait } from './fakes.js'

const SKIP = { text: 'skip', button: true, command: 'skip', description: 'Leave the question to the agent' }
const KEYBOARD = { keyboard: [[{ text: 'skip' }]], resize_keyboard: true }
const bodies = (run, method) => run.telegram.calls.filter((call) => call.method === method).map((call) => call.body)
const said = (agent) => agent.received.map((message) => message.content.filter((block) => block.type === 'text').map((block) => block.text).join('\n'))

/** Open topic 7001 on session-1. */
async function openTopic(run) {
  run.telegram.push({ message_thread_id: 1, text: 'hello' })
  await wait(250)
  const agent = run.host.live.get('session-1')
  agent.whenIdle = () => new Promise(() => {})
  return agent
}

/** Run one turn of topic 7001 with streamed text, and give the message calls it made. */
async function turn(run, agent, number, text) {
  const before = run.telegram.calls.length
  run.telegram.push({ message_thread_id: 7001, text: `question ${number}` })
  await wait(200)
  agent.status = 'running'
  const emit = (type, data) => agent.emit('session/event', { id: agent.id }, { type, data: { turn: number, ...data } })
  const stream = (chunk) => agent.emit('agent/assistant-stream', { agent, frame: { type: 'chunk', chunk } })
  emit('turn/start')
  stream({ type: 'block-start', blockType: 'text' })
  for (const part of [text.slice(0, 5), text.slice(5)]) {
    stream({ type: 'text-delta', text: part })
    await wait(300)
  }
  emit('assistant/message', { step: 1, message: { role: 'assistant', content: [{ type: 'text', text }] } })
  agent.status = 'idle'
  emit('turn/end', { reason: { kind: 'completed' } })
  await wait(400)
  return run.telegram.calls.slice(before).filter((call) => ['sendMessage', 'editMessageText', 'deleteMessage'].includes(call.method))
}

/** What the person sees happen, without message ids: `[method, text]`. */
const shown = (calls) => calls.map((call) => [call.method, call.body.text?.trim()])

test('a shortcut is its whole word or its command, in any case', () => {
  for (const text of ['skip', 'SKIP', ' Skip ', '/skip', '/skip@a_bot']) assert.equal(shortcutFor([SKIP], text), SKIP)
  for (const text of ['skip it', '/skipped', '/skip now', undefined]) assert.equal(shortcutFor([SKIP], text), undefined)
  assert.equal(shortcutFor([{ ...SKIP, command: '' }], '/skip'), undefined)
  assert.deepEqual(shortcutKeyboard([SKIP]), KEYBOARD)
  assert.equal(shortcutKeyboard([{ ...SKIP, button: false }]), undefined)
  assert.throws(() => Config({ chatShortcuts: { 100: [{ text: 'skip', command: 'Skip-It' }] } }))
})

test('the command is in the menu of its chat only', async () => {
  const run = await start({ allowedChats: ['100', '200'], allowedUsers: ['42'], chatShortcuts: { 100: [SKIP] } })
  try {
    await wait(300)
    const menus = bodies(run, 'setMyCommands')
    const own = menus.filter((body) => body.scope.type === 'chat')
    assert.equal(own.length, 1)
    assert.deepEqual(own[0].scope, { type: 'chat', chat_id: 100 })
    assert.deepEqual(own[0].commands[0], { command: 'skip', description: 'Leave the question to the agent' })
    assert.ok(own[0].commands.length > 10, 'the usual commands stay')
    assert.ok(menus.filter((body) => body.scope.type === 'default').every((body) => body.commands.every((entry) => entry.command !== 'skip')))

  } finally {
    run.stop()
  }
})

/** Two streamed turns in a topic that is open before the chat gets these shortcuts. */
async function twoTurns(shortcuts) {
  const chatShortcuts = {}
  const run = await start({ chatShortcuts })
  try {
    const agent = await openTopic(run)
    chatShortcuts[100] = shortcuts
    return { first: await turn(run, agent, 1, 'first answer?'), second: await turn(run, agent, 2, 'second answer?'), state: await run.readState() }
  } finally {
    run.stop()
  }
}

test('the first finished answer brings the button, and streaming stays the same', async () => {
  const plain = await twoTurns([])
  const { first, second, state } = await twoTurns([SKIP])
  const placed = first.at(-2)
  assert.deepEqual([placed.method, placed.body.text.trim(), placed.body.reply_markup, placed.body.disable_notification], ['sendMessage', 'first answer?', KEYBOARD, true], 'the finished answer brings the button')
  assert.deepEqual([first.at(-1).method, first.at(-1).body.message_id], ['deleteMessage', first[0].result.message_id], 'and takes the place of its draft')
  assert.ok(first.slice(0, -2).every((call) => call.body.reply_markup === undefined))
  assert.ok(plain.first.filter((call) => call.method === 'editMessageText').length > 1, 'the comparison streamed')
  assert.deepEqual(shown(first.slice(0, -2)), shown(plain.first.slice(0, -1)), 'the first answer streams as it does without shortcuts')
  assert.deepEqual(shown(second), shown(plain.second), 'and later ones are the same to the end')
  assert.deepEqual(state.shortcutTopics, { '100:7001': JSON.stringify(KEYBOARD) })
})

test('a topic with the older keyboard gets the current one once, and nothing opens it again', async () => {
  const run = await start({ chatShortcuts: { 100: [SKIP] } }, { shortcutTopics: { '100:7001': JSON.stringify(KEYBOARD.keyboard) }, threads: { '100:7001': 'session-x' } })
  try {
    await wait(300)
    for (const text of ['news', 'more news', 'long news '.repeat(1000)]) await run.host.provided.telegramTopics.send({ to: 7001, text })
    const sent = bodies(run, 'sendMessage').filter((body) => body.message_thread_id === 7001)
    assert.ok(sent.length > 3)
    assert.deepEqual(sent.map((body) => body.reply_markup), [KEYBOARD, ...sent.slice(1).map(() => undefined)])
    assert.deepEqual((await run.readState()).shortcutTopics, { '100:7001': JSON.stringify(KEYBOARD) })
  } finally {
    run.stop()
  }
})

test('a chat without shortcuts gets no button and no menu of its own', async () => {
  const run = await start({ chatShortcuts: { 200: [SKIP] } })
  try {
    await turn(run, await openTopic(run), 1, 'an answer')
    assert.ok(bodies(run, 'setMyCommands').every((body) => body.scope.type === 'default' || body.scope.chat_id === 200))
    assert.ok(run.telegram.calls.every((call) => call.body?.reply_markup?.keyboard === undefined))
    run.telegram.push({ message_thread_id: 7001, text: '/skip' })
    await wait(400)
    assert.match(bodies(run, 'sendMessage').at(-1).text, /Unknown command/u)
  } finally {
    run.stop()
  }
})

test('a press reaches the session as the word, from its topic or from All', async () => {
  const run = await start({ chatShortcuts: { 100: [SKIP] } })
  try {
    const agent = await openTopic(run)
    await turn(run, agent, 1, 'red or blue?')
    run.telegram.push({ message_thread_id: 7001, text: '/skip' })
    await wait(500)
    run.telegram.push({ message_thread_id: 7001, text: 'skip the small talk' })
    await wait(500)
    run.telegram.push({ message_thread_id: 9001, text: 'skip', reply_to_message: { message_id: 1, forum_topic_created: { name: 'skip' } } })
    await wait(800)
    assert.deepEqual(said(agent).slice(-3), ['skip', 'skip the small talk', 'skip'])
    assert.equal(run.host.created.length, 1, 'no new session')
    assert.deepEqual(bodies(run, 'deleteForumTopic').map((body) => body.message_thread_id), [9001], 'the topic Telegram made for the press is gone')
  } finally {
    run.stop()
  }
})

test('removing the shortcuts takes the menu and the buttons away', async () => {
  const run = await start({}, { shortcutMenus: ['100'], shortcutTopics: { '100:7001': JSON.stringify(KEYBOARD) }, threads: { '100:7001': 'session-x' } })
  try {
    await wait(300)
    assert.ok(bodies(run, 'deleteMyCommands').some((body) => body.scope.type === 'chat' && body.scope.chat_id === 100))
    await run.host.provided.telegramTopics.send({ to: 7001, text: 'news' })
    assert.deepEqual(bodies(run, 'sendMessage').at(-1).reply_markup, { remove_keyboard: true })
    await run.host.provided.telegramTopics.send({ to: 7001, text: 'more news' })
    assert.equal(bodies(run, 'sendMessage').at(-1).reply_markup, undefined)
  } finally {
    run.stop()
  }
})

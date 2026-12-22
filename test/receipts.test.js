import './setup-home.js'
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { waitForResult } from '@soffits/dsh-plugin-sdk/channel'
import { OUTBOX_DIR, STATUS_DIR } from '../src/constants.js'
import { start, wait } from './fakes.js'

const LOG = join(STATUS_DIR, 'sent-messages.json')

const notifyState = {
  sessions: { 'session-notify': { sessionId: 'session-notify', chatId: 100, threadId: 7100, title: 'Notify', cwd: '/tmp/default-workspace', updatedAt: 1 } },
  threads: { '100:7100': 'session-notify' },
}

const entries = async () => JSON.parse(await readFile(LOG, 'utf8')).entries
const textsOf = (calls) => calls.filter((call) => call.method === 'sendMessage').map((call) => String(call.body.text).trim())

/** Resolve when a condition holds, or fail after the timeout. */
async function until(predicate, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs
  while (!await predicate()) {
    if (Date.now() > deadline) throw new Error('condition was not met in time')
    await wait(20)
  }
}

/** A receipt an earlier run left behind. */
const leftover = (fields) => ({ chatId: 100, threadId: 7100, topic: null, messageIds: [], sentAt: new Date().toISOString(), text: '', textCut: 0, files: [], fromSession: null, job: null, label: null, boundSession: 'session-notify', recorded: false, ...fields })

const logWith = (...left) => () => {
  writeFileSync(LOG, JSON.stringify({ version: 1, entries: left }))
}

async function running(initialState = notifyState, prepare) {
  const run = await start({}, initialState, prepare)
  run.host.makeAgent('session-notify', '/tmp/default-workspace')
  run.topics = run.host.provided.telegramTopics
  return run
}

test('a send that reached Telegram and got no answer is not sent again, and says so', async () => {
  const run = await running()
  try {
    run.telegram.lost.set('sendMessage', 1)
    await assert.rejects(run.topics.send({ to: 7100, text: 'once only' }), (error) => /may or may not/.test(error.message) && error.retryable === false)
    assert.equal(textsOf(run.telegram.calls).filter((text) => text === 'once only').length, 1)
    assert.deepEqual((await entries()).map((entry) => entry.status), ['uncertain'])
  } finally {
    run.stop()
  }
})

test('a send that never connected is tried on the next route and confirmed', async () => {
  const run = await running()
  try {
    run.telegram.unreachable.set('sendMessage', 1)
    const result = await run.topics.send({ to: 7100, text: 'second route' })
    assert.equal(textsOf(run.telegram.calls).filter((text) => text === 'second route').length, 2)
    assert.equal(result.messageIds.length, 1)
    assert.deepEqual((await entries()).map((entry) => [entry.status, entry.messageIds.length]), [['confirmed', 1]])
  } finally {
    run.stop()
  }
})

test('the same operationId sends once: a repeat gets the first result, an unconfirmed one is refused', async () => {
  const run = await running()
  try {
    const first = await run.topics.send({ to: 7100, text: 'daily', operationId: 'op-1' })
    const again = await run.topics.send({ to: 7100, text: 'daily', operationId: 'op-1' })
    assert.deepEqual(again.messageIds, first.messageIds)
    run.telegram.lost.set('sendMessage', 1)
    await assert.rejects(run.topics.send({ to: 7100, text: 'weekly', operationId: 'op-2' }), /may or may not/)
    await assert.rejects(run.topics.send({ to: 7100, text: 'weekly', operationId: 'op-2' }), /may or may not/)
    assert.deepEqual(textsOf(run.telegram.calls).filter((text) => text === 'daily' || text === 'weekly'), ['daily', 'weekly'])
  } finally {
    run.stop()
  }
})

test('a send that reached nothing may be tried again under the same operationId', async () => {
  const run = await running()
  try {
    run.telegram.unreachable.set('sendMessage', 100)
    await assert.rejects(run.topics.send({ to: 7100, text: 'later', operationId: 'op-3' }), (error) => error.retryable !== false)
    assert.deepEqual((await entries()).map((entry) => entry.status), ['failed'])
    run.telegram.unreachable.clear()
    await run.topics.send({ to: 7100, text: 'later', operationId: 'op-3' })
    assert.deepEqual((await entries()).map((entry) => entry.status), ['confirmed'])
  } finally {
    run.stop()
  }
})

test('a queued send cut off mid-way is not sent again, and the topic hears of it', async () => {
  const id = `${Date.now()}-cutoff01`
  await mkdir(OUTBOX_DIR, { recursive: true })
  await writeFile(join(OUTBOX_DIR, `${id}.processing`), JSON.stringify({ id, to: '7100', text: 'nightly report\nwith details' }))
  const run = await running(notifyState, logWith(leftover({ status: 'pending', operationId: id, text: 'nightly report\nwith details' })))
  try {
    const result = await waitForResult(id, 5000, OUTBOX_DIR)
    assert.equal(result?.ok, false, JSON.stringify(result))
    assert.match(result.error, /may or may not/)
    await until(() => textsOf(run.telegram.calls).some((text) => text.includes('• nightly report')))
    assert.equal(textsOf(run.telegram.calls).filter((text) => text.startsWith('nightly report')).length, 0)
    assert.deepEqual((await entries()).map((entry) => entry.status), ['uncertain'])
  } finally {
    run.stop()
  }
})

test('files an earlier run left queued are uploaded by the next one', async () => {
  const path = join(STATUS_DIR, 'queued.txt')
  await mkdir(STATUS_DIR, { recursive: true })
  await writeFile(path, 'still to send')
  const run = await running(notifyState, logWith(leftover({ status: 'queued', path, files: ['queued.txt'], label: 'present' })))
  try {
    await until(async () => (await entries())[0]?.status === 'confirmed')
    assert.equal(run.telegram.calls.filter((call) => call.method === 'sendDocument' && call.body.message_thread_id === 7100).length, 1)
  } finally {
    run.stop()
  }
})

test('stopping the bot mid-upload leaves the started file unsure and the waiting one queued', async () => {
  const names = ['first.txt', 'second.txt']
  await mkdir(STATUS_DIR, { recursive: true })
  const paths = names.map((name) => join(STATUS_DIR, name))
  for (const path of paths) await writeFile(path, 'data')
  let held
  const holdFirstUpload = ({ telegram }) => {
    const fake = telegram.fake
    telegram.fake = (options, callback) => {
      const request = fake(options, callback)
      if (held === undefined && String(options.path).endsWith('/sendDocument')) {
        held = request
        request.end = () => {
          const socket = { once: (_name, listener) => listener() }
          request.emit('socket', socket)
        }
      }
      return request
    }
  }
  const run = await running(notifyState, holdFirstUpload)
  const session = { id: 'session-notify' }
  const agent = run.host.live.get(session.id)
  agent.emit('session/event', session, { type: 'turn/start', data: { turn: 2 } })
  agent.emit('session/event', session, { type: 'deliverables/presented', data: { turn: 2, callId: 'c1', files: paths.map((path) => ({ path })) } })
  await until(() => held !== undefined)
  run.stop()
  await wait(150)
  const left = await readFile(LOG, 'utf8')
  assert.deepEqual(JSON.parse(left).entries.map((entry) => entry.status), ['pending', 'queued'])
  const next = await running(notifyState, () => writeFileSync(LOG, left))
  try {
    await until(() => textsOf(next.telegram.calls).some((text) => text.includes('• first.txt')))
    await until(async () => (await entries()).map((entry) => entry.status).join() === 'uncertain,confirmed')
    const uploads = next.telegram.calls.filter((call) => call.method === 'sendDocument')
    assert.equal(uploads.length, 1)
    assert.ok(uploads[0].body.raw.includes('second.txt'))
  } finally {
    next.stop()
  }
})

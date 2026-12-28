import './setup-home.js'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { STATUS_DIR } from '../src/constants.js'
import { enqueue, waitForResult } from '@soffits/dsh-plugin-sdk/channel'
import { OUTBOX_DIR } from '../src/constants.js'
import { isAutoCommandTopic, isMessageGone, isTopicGone, resolveSendTarget, titlePlaces, topicNameOf } from '../src/topics.js'
import { CATALOG_GROUPS, GEMINI, OPUS, start, wait } from './fakes.js'
import { Config } from '../src/config.js'

/** Find the latest message whose inline keyboard has a button with this callback prefix. */
function picker(calls, prefix) {
  const found = calls.filter((call) => (call.method === 'sendMessage' || call.method === 'editMessageText')
    && (call.body.reply_markup?.inline_keyboard ?? []).flat().some((button) => String(button.callback_data).startsWith(prefix)))
  const last = found.at(-1)
  if (last === undefined) return undefined
  return {
    messageId: last.body.message_id ?? last.result?.message_id,
    buttons: last.body.reply_markup.inline_keyboard.flat(),
  }
}

const SENDER = ''
const sent = (calls, threadId) => calls.filter((call) => call.method === 'sendMessage' && call.body.message_thread_id === threadId)

test('/new binds a fresh session to the same topic and keeps the old one in DSH', async () => {
  const run = await start()
  try {
    run.telegram.push({ message_thread_id: 1, text: 'hello' })
    await wait(200)
    let state = await run.readState()
    assert.equal(state.threads['100:7001'], 'session-1')
    run.telegram.push({ message_thread_id: 7001, text: '/new' })
    await wait(200)
    state = await run.readState()
    assert.equal(state.threads['100:7001'], 'session-2', 'the topic is bound to the new session')
    assert.equal(state.sessions['session-1'], undefined, 'the old session no longer claims the topic')
    assert.equal(state.sessions['session-2'].threadId, 7001)
    assert.equal(run.host.created.length, 2)
    assert.equal(run.host.created[1].cwd, '/tmp/default-workspace', '/new keeps the workspace')
    assert.equal(run.telegram.calls.filter((call) => call.method === 'createForumTopic').length, 1, '/new creates no topic')
    run.telegram.push({ message_thread_id: 7001, text: 'second' })
    await wait(150)
    assert.equal(run.host.live.get('session-2').received.at(-1).content[0].text, 'second')
    assert.equal(run.host.live.get('session-1').received.length, 1)
  } finally {
    run.stop()
  }
})

test('after /new the old session still reports what its background work found, in the topic and to the new session', async () => {
  const run = await start()
  try {
    const old = await openSessionTopic(run)
    run.telegram.push({ message_thread_id: 7001, text: '/new' })
    await wait(200)
    const fresh = run.host.live.get('session-2')
    const before = run.telegram.calls.length
    const settled = { id: 'n-1', role: 'user', content: [{ type: 'text', text: 'helper finished' }], source: { kind: 'subagent-settled', form: 'notice', summary: 'helper finished' } }
    await playExternalTurn(old, 2, settled, 'The sync is fixed.')
    const shown = sent(run.telegram.calls.slice(before), 7001).map((call) => call.body.text)
    assert.equal(shown.length, 1, shown.join('\n---\n'))
    assert.match(shown[0], /From the earlier conversation in this topic[\s\S]*The sync is fixed/u)
    const copy = fresh.injected.at(-1)
    assert.match(copy.content[0].text, /The sync is fixed\./u, 'the new session knows what the topic was told')
    assert.equal(copy.source.principal.id, 'session-1')
    assert.equal(fresh.received.length, 0, 'and starts no turn for it')
  } finally {
    run.stop()
  }
})

test('after /new the old session stays quiet for typed prompts, silent answers, mirroring off, and once it has a topic again', async () => {
  const post = { id: 'n', role: 'user', content: [{ type: 'text', text: 'note' }], source: { kind: 'dsh-session-post', principal: { kind: 'dsh-session', channel: 'dsh', id: 'session-x' } } }
  for (const mirrorTurns of [true, false]) {
    const run = await start({ mirrorTurns })
    try {
      const old = await openSessionTopic(run)
      run.telegram.push({ message_thread_id: 7001, text: '/new' })
      await wait(200)
      const before = run.telegram.calls.length
      await playExternalTurn(old, 2, { id: 'w', role: 'user', content: [{ type: 'text', text: 'typed on the web' }], source: { kind: 'user', rpcId: 'rpc-web' } }, 'read on the web')
      await playExternalTurn(old, 3, post, '[SILENT]')
      if (!mirrorTurns) await playExternalTurn(old, 4, post, 'not mirrored')
      assert.deepEqual(texts(run.telegram.calls.slice(before), 7001), [], `mirrorTurns ${mirrorTurns}`)
    } finally {
      run.stop()
    }
  }
  const back = await start({}, {
    sessions: { 'session-old': { sessionId: 'session-old', chatId: 100, threadId: 7100, title: 'Chat' } },
    threads: { '100:7100': 'session-old' },
    topicNames: { '100:7001': 'Earlier', '100:7100': 'Chat' },
    formerTopics: { 'session-old': { chatId: 100, threadId: 7001, at: Date.now() }, 'session-late': { chatId: 100, threadId: 7001, at: Date.now() - 8 * 24 * 60 * 60_000 } },
  })
  try {
    await playExternalTurn(back.host.makeAgent('session-old', '/tmp/default-workspace'), 2, post, 'shown where it lives now')
    await playExternalTurn(back.host.makeAgent('session-late', '/tmp/default-workspace'), 2, post, 'too long ago')
    assert.deepEqual(texts(back.telegram.calls, 7001), [])
    assert.ok(texts(back.telegram.calls, 7100).some((text) => text.includes('shown where it lives now')))
  } finally {
    back.stop()
  }
})

test('a reply owed by a session that left its topic survives a bot restart', async () => {
  const run = await start({}, {
    sessions: { 'session-now': { sessionId: 'session-now', chatId: 100, threadId: 7001, title: 'Chat' } },
    threads: { '100:7001': 'session-now' },
    formerTopics: { 'session-old': { chatId: 100, threadId: 7001, at: Date.now() - 60_000 } },
  })
  try {
    run.host.makeAgent('session-now', '/tmp/default-workspace')
    await playExternalTurn(run.host.makeAgent('session-old', '/tmp/default-workspace'), 5, undefined, 'done after the restart')
    assert.ok(texts(run.telegram.calls, 7001).some((text) => text.includes('done after the restart')))
  } finally {
    run.stop()
  }
})

test('/new in All opens a new session topic', async () => {
  const run = await start()
  try {
    run.telegram.push({ message_thread_id: 1, text: '/new' })
    await wait(200)
    const topics = run.telegram.calls.filter((call) => call.method === 'createForumTopic')
    assert.equal(topics.length, 1)
    assert.equal(run.host.created.length, 1)
  } finally {
    run.stop()
  }
})

test('a new topic asks for a workspace, then runs the waiting message in a new session', async () => {
  const run = await start()
  try {
    run.telegram.push({ message_thread_id: 9001, text: 'first question' })
    await wait(120)
    const workspaces = picker(run.telegram.calls, 'tw:')
    assert.ok(workspaces, 'workspace picker shown')
    assert.deepEqual(workspaces.buttons.map((button) => button.callback_data), ['tw:workspace-default', 'tw:workspace-notes'])
    assert.equal(run.host.created.length, 0, 'no session before the choice')
    run.telegram.pushCallback(9001, 'tw:workspace-notes', workspaces.messageId)
    await wait(120)
    const sessions = picker(run.telegram.calls, 'tn:')
    assert.ok(sessions, 'new-or-existing picker shown')
    run.telegram.pushCallback(9001, 'tn:workspace-notes', sessions.messageId)
    await wait(200)
    assert.equal(run.host.created.length, 1)
    assert.equal(run.host.created[0].cwd, '/tmp/notes')
    const state = await run.readState()
    assert.equal(state.threads['100:9001'], 'session-1')
    assert.equal(run.host.live.get('session-1').received[0].content[0].text, 'first question')
    assert.equal(run.telegram.calls.filter((call) => call.method === 'createForumTopic').length, 0)
  } finally {
    run.stop()
  }
})

test('a topic can bind an existing session, which leaves its old topic', async () => {
  const existing = {
    'session-old': { sessionId: 'session-old', chatId: 100, threadId: 5000, title: 'Old topic', cwd: '/tmp/notes', updatedAt: 1 },
  }
  const run = await start({}, { sessions: existing, threads: { '100:5000': 'session-old' } })
  try {
    run.host.makeAgent('session-old', '/tmp/notes')
    run.host.sessionRecords.push({ header: { id: 'session-old', cwd: '/tmp/notes', createdAt: 1 }, live: true })
    run.telegram.push({ message_thread_id: 9002, text: 'continue here' })
    await wait(120)
    run.telegram.pushCallback(9002, 'tw:workspace-notes', picker(run.telegram.calls, 'tw:').messageId)
    await wait(120)
    const sessions = picker(run.telegram.calls, 'tb:')
    assert.ok(sessions.buttons.some((button) => button.callback_data === 'tb:session-old'))
    run.telegram.pushCallback(9002, 'tb:session-old', sessions.messageId)
    await wait(200)
    const state = await run.readState()
    assert.equal(state.threads['100:9002'], 'session-old')
    assert.equal(state.threads['100:5000'], undefined, 'one session is bound to one topic')
    assert.equal(state.sessions['session-old'].threadId, 9002)
    assert.equal(run.host.created.length, 0)
    assert.equal(run.host.live.get('session-old').received.at(-1).content[0].text, 'continue here')
  } finally {
    run.stop()
  }
})

test('/workspace switches the topic to a session in another workspace', async () => {
  const run = await start()
  try {
    run.telegram.push({ message_thread_id: 1, text: 'hello' })
    await wait(200)
    run.telegram.push({ message_thread_id: 7001, text: '/workspace' })
    await wait(120)
    run.telegram.pushCallback(7001, 'tw:workspace-notes', picker(run.telegram.calls, 'tw:').messageId)
    await wait(120)
    run.telegram.pushCallback(7001, 'tn:workspace-notes', picker(run.telegram.calls, 'tn:').messageId)
    await wait(200)
    const state = await run.readState()
    assert.equal(state.threads['100:7001'], 'session-2')
    assert.equal(state.sessions['session-2'].cwd, '/tmp/notes')
    assert.equal(state.sessions['session-1'], undefined)
  } finally {
    run.stop()
  }
})

test('session titles never rename the topic', async () => {
  const run = await start()
  try {
    run.telegram.push({ message_thread_id: 1, text: 'hello' })
    await wait(200)
    run.host.live.get('session-1').emit('session/event', { id: 'session-1' }, { type: 'session/title', data: { title: 'Provider title' } })
    await wait(80)
    assert.equal(run.telegram.calls.filter((call) => call.method === 'editForumTopic').length, 0)
  } finally {
    run.stop()
  }
})

/** Play one complete turn that another client started in a session. */
async function playExternalTurn(agent, turn, userMessage, answer) {
  const session = { id: agent.id }
  agent.emit('session/event', session, { type: 'turn/start', data: { turn } })
  if (userMessage !== undefined) agent.emit('session/event', session, { type: 'user/message', data: userMessage })
  agent.emit('agent/assistant-stream', { agent, frame: { type: 'chunk', chunk: { type: 'block-start', blockType: 'text' } } })
  agent.emit('agent/assistant-stream', { agent, frame: { type: 'chunk', chunk: { type: 'text-delta', text: answer.slice(0, 4) } } })
  await wait(30)
  agent.emit('agent/assistant-stream', { agent, frame: { type: 'chunk', chunk: { type: 'text-delta', text: answer.slice(4) } } })
  agent.emit('session/event', session, { type: 'assistant/message', data: { turn, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: answer }] } } })
  agent.emit('session/event', session, { type: 'turn/end', data: { turn, reason: { kind: 'completed' } } })
  await wait(120)
}

const texts = (calls, threadId) => [
  ...calls.filter((call) => (call.method === 'sendMessage' || call.method === 'editMessageText') && (call.body.message_thread_id === threadId)),
].map((call) => call.body.text)

/** Start a Web turn that stays open, so /stop has something to interrupt. */
function beginOpenWebTurn(agent, turn) {
  const session = { id: agent.id }
  agent.emit('session/event', session, { type: 'turn/start', data: { turn } })
  agent.emit('session/event', session, { type: 'user/message', data: { id: `m-${turn}`, role: 'user', content: [{ type: 'text', text: 'from web' }], source: { kind: 'user', rpcId: `web-${turn}` } } })
  agent.emit('agent/assistant-stream', { agent, frame: { type: 'chunk', chunk: { type: 'block-start', blockType: 'text' } } })
  agent.emit('agent/assistant-stream', { agent, frame: { type: 'chunk', chunk: { type: 'text-delta', text: 'partial answer' } } })
}

for (const mirrorTurns of [false, true]) {
  test(`/stop ${mirrorTurns ? 'stops' : 'leaves alone'} a Web turn with mirrorTurns ${mirrorTurns}`, async () => {
    const run = await start({ mirrorTurns })
    try {
      run.telegram.push({ message_thread_id: 1, text: 'hello' })
      await wait(200)
      const agent = run.host.live.get('session-1')
      let cancelled = 0
      agent.cancel = () => { cancelled += 1 }
      beginOpenWebTurn(agent, 2)
      await wait(150)
      run.telegram.push({ message_thread_id: 7001, text: '/stop' })
      await wait(200)
      assert.equal(cancelled, mirrorTurns ? 1 : 0)
      assert.equal(run.telegram.calls.some((call) => call.body?.text === '⏹ Stopped.'), mirrorTurns)
    } finally {
      run.stop()
    }
  })
}

test('a turn started in the Web UI appears in the bound topic', async () => {
  const run = await start()
  try {
    run.telegram.push({ message_thread_id: 1, text: 'hello' })
    await wait(200)
    const agent = run.host.live.get('session-1')
    const before = run.telegram.calls.length
    await playExternalTurn(agent, 2, { id: 'web-1', role: 'user', content: [{ type: 'text', text: 'question from web' }], source: { kind: 'user', rpcId: 'rpc-web-1' } }, 'answer for web')
    const shown = texts(run.telegram.calls.slice(before), 7001)
    assert.ok(shown.some((text) => text.includes('From Web') && text.includes('question from web')), shown.join('\n---\n'))
    assert.ok(shown.some((text) => text.includes('answer for web')), shown.join('\n---\n'))
    assert.equal(shown.filter((text) => text.includes('From Web')).length, 1, 'the prompt is shown once')
    const answerSends = run.telegram.calls.slice(before).filter((call) => call.method === 'sendMessage' && !String(call.body.text).includes('From Web'))
    assert.equal(answerSends.length, 1, 'one answer message, then edits')
  } finally {
    run.stop()
  }
})

test('a prompt another agent session sent is not mirrored by default', async () => {
  const run = await start()
  try {
    run.telegram.push({ message_thread_id: 1, text: 'hello' })
    await wait(200)
    const agent = run.host.live.get('session-1')
    const before = run.telegram.calls.length
    const principal = { kind: 'dsh-session', channel: 'dsh', id: 'session-1a2b3c4d-5e6f' }
    await playExternalTurn(agent, 2, { id: 'agent-1', role: 'user', content: [{ type: 'text', text: 'brief from a parent' }], source: { kind: 'user', rpcId: 'rpc-agent-1', principal } }, 'answer for agent')
    const shown = texts(run.telegram.calls.slice(before), 7001)
    assert.ok(!shown.some((text) => text.includes('brief from a parent') || text.includes('From Web')), shown.join('\n---\n'))
  } finally {
    run.stop()
  }
})

test('a prompt another agent session sent is mirrored as the agent\'s with mirrorAgentPrompts', async () => {
  const run = await start({ mirrorAgentPrompts: true })
  try {
    run.telegram.push({ message_thread_id: 1, text: 'hello' })
    await wait(200)
    const agent = run.host.live.get('session-1')
    const before = run.telegram.calls.length
    const principal = { kind: 'dsh-session', channel: 'dsh', id: 'session-1a2b3c4d-5e6f' }
    await playExternalTurn(agent, 2, { id: 'agent-1', role: 'user', content: [{ type: 'text', text: 'brief from a parent' }], source: { kind: 'user', rpcId: 'rpc-agent-1', principal } }, 'answer for agent')
    const shown = texts(run.telegram.calls.slice(before), 7001)
    assert.ok(shown.some((text) => text.startsWith('🤖 From agent session 1a2b3c4d:') && text.includes('brief from a parent')), shown.join('\n---\n'))
    assert.ok(!shown.some((text) => text.includes('From Web')), shown.join('\n---\n'))
  } finally {
    run.stop()
  }
})

test('messages sent from Telegram are not echoed back', async () => {
  const run = await start()
  try {
    run.telegram.push({ message_thread_id: 1, text: 'hello' })
    await wait(200)
    const agent = run.host.live.get('session-1')
    const legacyId = agent.received[0].id
    const before = run.telegram.calls.length
    agent.emit('session/event', { id: 'session-1' }, { type: 'user/message', data: { id: legacyId, role: 'user', content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } } })
    agent.emit('session/event', { id: 'session-1' }, { type: 'user/message', data: { id: 'x', role: 'user', content: [{ type: 'text', text: 'hello' }], source: { kind: 'user', rpcId: 'telegram:100:1' } } })
    agent.emit('session/event', { id: 'session-1' }, { type: 'user/message', data: { id: 'y', role: 'user', content: [{ type: 'text', text: 'now is 10:00' }], source: { kind: 'time-context' } } })
    agent.emit('session/event', { id: 'session-1' }, { type: 'user/message', data: { id: 'z', role: 'user', content: [{ type: 'text', text: '[Sent to the Telegram topic 1]\nposted' }], source: { kind: 'telegram-post', form: 'notice', summary: 'Sent to the Telegram topic 1' } } })
    await wait(80)
    assert.deepEqual(texts(run.telegram.calls.slice(before), 7001), [])
  } finally {
    run.stop()
  }
})

test('a message to a topic whose session was archived brings the session back first', async () => {
  const run = await start({}, {
    sessions: { 'session-old': { sessionId: 'session-old', chatId: 100, threadId: 7001, title: 'Chat-1' } },
    threads: { '100:7001': 'session-old' },
  })
  try {
    const agent = run.host.makeAgent('session-old', '/tmp/default-workspace')
    const registry = run.host.services.workspaceRegistry
    registry.archivedSessionIds = ['session-old']
    const unarchived = []
    registry.unarchiveSession = async (id) => {
      unarchived.push({ id, receivedBefore: agent.received.length })
      registry.archivedSessionIds = registry.archivedSessionIds.filter((entry) => entry !== id)
    }
    run.telegram.push({ message_thread_id: 7001, text: 'are you there?' })
    await wait(200)
    assert.deepEqual(unarchived, [{ id: 'session-old', receivedBefore: 0 }], 'unarchived once, before the message went in')
    assert.equal(agent.received.length, 1)
    assert.ok(run.host.logs.some((line) => line.includes('unarchived session session-old')), run.host.logs.join('\n'))
  } finally {
    run.stop()
  }
})

test('a scheduled task shows its reply in the topic, not its prompt', async () => {
  const run = await start()
  try {
    run.telegram.push({ message_thread_id: 1, text: 'hello' })
    await wait(200)
    const agent = run.host.live.get('session-1')
    const before = run.telegram.calls.length
    const prompt = { id: 's-1', role: 'user', content: [{ type: 'text', text: 'daily check brief' }], source: { kind: 'schedule' } }
    agent.emit('session/event', { id: 'session-1' }, { type: 'agent/inbox/spliced', data: { inserted: [prompt] } })
    await playExternalTurn(agent, 3, prompt, 'all good')
    const shown = texts(run.telegram.calls.slice(before), 7001)
    assert.ok(!shown.some((text) => text.includes('daily check brief') || text.includes('Scheduled task')), shown.join('\n---\n'))
    assert.ok(shown.some((text) => text.includes('all good')), shown.join('\n---\n'))
  } finally {
    run.stop()
  }
})

test('scheduled prompts are labelled with mirrorAgentPrompts, and mirroring can be turned off', async () => {
  const run = await start({ mirrorAgentPrompts: true })
  try {
    run.telegram.push({ message_thread_id: 1, text: 'hello' })
    await wait(200)
    const agent = run.host.live.get('session-1')
    let before = run.telegram.calls.length
    await playExternalTurn(agent, 3, { id: 's-1', role: 'user', content: [{ type: 'text', text: 'daily check' }], source: { kind: 'schedule' } }, 'all good')
    const shown = texts(run.telegram.calls.slice(before), 7001)
    assert.ok(shown.some((text) => text.includes('Scheduled task') && text.includes('daily check')))
    assert.ok(shown.some((text) => text.includes('all good')))
  } finally {
    run.stop()
  }
  const quiet = await start({ mirrorTurns: false })
  try {
    quiet.telegram.push({ message_thread_id: 1, text: 'hello' })
    await wait(200)
    const before = quiet.telegram.calls.length
    await playExternalTurn(quiet.host.live.get('session-1'), 2, { id: 'w', role: 'user', content: [{ type: 'text', text: 'web' }], source: { kind: 'user' } }, 'hidden answer')
    assert.deepEqual(texts(quiet.telegram.calls.slice(before), 7001), [])
  } finally {
    quiet.stop()
  }
})

test('a goal round of a goal from the topic is shown once, through the goal path, with or without mirroring', async () => {
  const goalOrigins = { 'goal-1': { sessionId: 'session-1', chatId: 100, threadId: 7001, at: 1 } }
  for (const mirrorTurns of [true, false]) {
    const run = await start({ mirrorTurns }, { goalOrigins })
    try {
      run.telegram.push({ message_thread_id: 1, text: 'hello' })
      await wait(200)
      const agent = run.host.live.get('session-1')
      const before = run.telegram.calls.length
      const goal = { id: 'goal-msg-1', role: 'user', content: [{ type: 'text', text: '<goal_round>' }], source: { kind: 'goal', goalId: 'goal-1', revision: 1, round: 1 } }
      await playExternalTurn(agent, 4, goal, 'goal round answer')
      await wait(150)
      const calls = run.telegram.calls.slice(before).filter((call) => call.body?.message_thread_id === 7001)
      assert.ok(calls.some((call) => call.method === 'sendMessage' && String(call.body.text).includes('Generating')), `mirrorTurns ${mirrorTurns}: the goal path shows a placeholder`)
      const carrying = new Set(calls
        .filter((call) => (call.method === 'sendMessage' || call.method === 'editMessageText') && String(call.body.text).includes('goal round answer'))
        .map((call) => call.method === 'sendMessage' ? call.result?.message_id : call.body.message_id))
      assert.equal(carrying.size, 1, `mirrorTurns ${mirrorTurns}: the answer is in one message`)
      assert.ok(!calls.some((call) => String(call.body.text ?? '').includes('<goal_round>')), 'the goal prompt is not shown')
    } finally {
      run.stop()
    }
  }
})

test('a goal round of a goal started elsewhere stays out of the topic while mirroring is off', async () => {
  const run = await start({ mirrorTurns: false })
  try {
    run.telegram.push({ message_thread_id: 1, text: 'hello' })
    await wait(200)
    const agent = run.host.live.get('session-1')
    const before = run.telegram.calls.length
    const goal = { id: 'goal-msg-1', role: 'user', content: [{ type: 'text', text: '<goal_round>' }], source: { kind: 'goal', goalId: 'goal-web', revision: 1, round: 1 } }
    await playExternalTurn(agent, 4, goal, 'web goal answer')
    await wait(150)
    const calls = run.telegram.calls.slice(before).filter((call) => call.body?.message_thread_id === 7001)
    assert.ok(!calls.some((call) => String(call.body.text ?? '').includes('web goal answer')), 'a Web goal round is not shown')
  } finally {
    run.stop()
  }
})

test('a goal started elsewhere gets the goal panel, not its driver prompt, while mirroring is on', async () => {
  const run = await start({ mirrorTurns: true })
  try {
    run.telegram.push({ message_thread_id: 1, text: 'hello' })
    await wait(200)
    const agent = run.host.live.get('session-1')
    run.host.goals.set('session-1', { id: 'goal-web', objective: 'Test the WAN discovery path', phase: 'active', activation: 'armed', roundsStarted: 2, maxGoalRounds: 256 })
    const before = run.telegram.calls.length
    const goal = { id: 'goal-msg-1', role: 'user', content: [{ type: 'text', text: '<goal_round>Continue working' }], source: { kind: 'goal', goalId: 'goal-web', revision: 1, round: 2 } }
    await playExternalTurn(agent, 4, goal, 'web goal answer')
    const shown = texts(run.telegram.calls.slice(before), 7001)
    assert.ok(shown.some((text) => text.includes('🎯') && text.includes('Test the WAN discovery path')), 'the goal panel is posted')
    assert.ok(!shown.some((text) => text.includes('<goal_round>') || text.includes('Continue working')), 'the driver prompt stays out of Telegram')
    assert.ok(shown.some((text) => text.includes('web goal answer')))
    // The next round edits the same panel instead of posting another.
    const panels = () => run.telegram.calls.filter((call) => call.method === 'sendMessage' && String(call.body.text).includes('Test the WAN discovery path')).length
    const count = panels()
    await playExternalTurn(agent, 5, { ...goal, id: 'goal-msg-2', source: { ...goal.source, round: 3 } }, 'second answer')
    assert.equal(panels(), count, 'one panel message')
  } finally {
    run.stop()
  }
})

test('with busyMessages: queue, a Telegram message during a Web turn waits for that turn', async () => {
  const run = await start({ busyMessages: 'queue' })
  try {
    run.telegram.push({ message_thread_id: 1, text: 'hello' })
    await wait(200)
    const agent = run.host.live.get('session-1')
    agent.emit('session/event', { id: 'session-1' }, { type: 'turn/start', data: { turn: 5 } })
    run.telegram.push({ message_thread_id: 7001, text: 'queued from phone' })
    await wait(100)
    assert.equal(agent.received.length, 1, 'not sent while the Web turn runs')
    agent.emit('session/event', { id: 'session-1' }, { type: 'assistant/message', data: { turn: 5, step: 1, message: { content: [{ type: 'text', text: 'done on web' }] } } })
    agent.emit('session/event', { id: 'session-1' }, { type: 'turn/end', data: { turn: 5, reason: { kind: 'completed' } } })
    await wait(150)
    assert.equal(agent.received.at(-1).content[0].text, 'queued from phone')
  } finally {
    run.stop()
  }
})


/**
 * Open topic 7001, then start a second Telegram turn that keeps running until
 * the test ends it (DSH would report `running`).
 * @returns the session's fake agent.
 */
async function runningTelegramTurn(run) {
  run.telegram.push({ message_thread_id: 1, text: 'hello' })
  await wait(250)
  const agent = run.host.live.get('session-1')
  agent.whenIdle = () => new Promise(() => {})
  run.telegram.push({ message_thread_id: 7001, text: 'long task' })
  await wait(120)
  agent.status = 'running'
  agent.emit('session/event', { id: 'session-1' }, { type: 'turn/start', data: { turn: 2 } })
  return agent
}

const reactions = (calls) => calls.filter((call) => call.method === 'setMessageReaction')
const queueNotes = (calls) => calls.filter((call) => call.method === 'sendMessage' && String(call.body.text).includes('Accepted into the session queue'))

test('a Telegram message during a Web turn goes into that turn', async () => {
  const run = await start()
  try {
    run.telegram.push({ message_thread_id: 1, text: 'hello' })
    await wait(200)
    const agent = run.host.live.get('session-1')
    agent.status = 'running'
    agent.emit('session/event', { id: 'session-1' }, { type: 'turn/start', data: { turn: 5 } })
    run.telegram.push({ message_thread_id: 7001, text: 'steer from phone' })
    await wait(120)
    assert.equal(agent.received.length, 1, 'no turn of its own')
    assert.equal(agent.steered.length, 1)
    assert.equal(promptText(agent.steered[0]), 'steer from phone')
    assert.match(agent.steered[0].source.rpcId, /^telegram:100:\d+$/u)
    assert.equal(agent.steered[0].source.principal.id, '42')
    assert.equal(agent.steered[0].source.principal.chat.thread, 7001)
    const reacted = reactions(run.telegram.calls)
    assert.equal(reacted.length, 1, 'the message gets a reaction')
    assert.deepEqual(reacted[0].body.reaction, [{ type: 'emoji', emoji: '👀' }])
    assert.equal(queueNotes(run.telegram.calls).length, 0)
    // The steered message is not echoed back when DSH records it.
    const before = run.telegram.calls.length
    agent.emit('session/event', { id: 'session-1' }, { type: 'user/message', data: { ...agent.steered[0], id: 'recorded' } })
    await wait(50)
    assert.deepEqual(texts(run.telegram.calls.slice(before), 7001), [])
  } finally {
    run.stop()
  }
})

test('a photo sent during a Telegram turn is steered with its image', async () => {
  const run = await start()
  try {
    const agent = await runningTelegramTurn(run)
    run.telegram.push({ message_thread_id: 7001, caption: 'also this one', photo: [{ file_id: 'small', file_size: 5 }, { file_id: 'big', file_size: 9 }] })
    await wait(200)
    assert.equal(agent.received.length, 2, 'only the two turn-opening prompts were follow-ups')
    assert.equal(agent.steered.length, 1)
    const message = agent.steered[0]
    assert.equal(message.content.filter((block) => block.type === 'image').length, 1)
    assert.match(promptText(message), /also this one/u)
    assert.match(message.source.rpcId, /^telegram:100:\d+$/u)
    assert.equal(reactions(run.telegram.calls).length, 1)
    // The turn then ends normally and its answer lands in the topic.
    agent.inbox.nextStep.splice(0)
    agent.emit('agent/assistant-stream', { agent, frame: { type: 'chunk', chunk: { type: 'text-delta', text: 'both done' } } })
    agent.emit('session/event', { id: 'session-1' }, { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } })
    await wait(150)
    assert.ok(texts(run.telegram.calls, 7001).some((text) => text.includes('both done')))
  } finally {
    run.stop()
  }
})

for (const mirrorTurns of [true, false]) {
  test(`a message that lands as the turn ends gets a new turn, shown in the topic (mirrorTurns ${mirrorTurns})`, async () => {
    const run = await start({ mirrorTurns })
    try {
      const agent = await runningTelegramTurn(run)
      const session = { id: 'session-1' }
      agent.onSteer = (message) => {
        // DSH ended turn 2 just as the message arrived: it stays in the inbox,
        // so DSH starts turn 3 for it right away.
        agent.emit('agent/assistant-stream', { agent, frame: { type: 'chunk', chunk: { type: 'text-delta', text: 'first answer' } } })
        agent.emit('session/event', session, { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } })
        setTimeout(() => {
          agent.inbox.nextStep.splice(0)
          agent.emit('session/event', session, { type: 'turn/start', data: { turn: 3 } })
          agent.emit('session/event', session, { type: 'user/message', data: { ...message, id: 'claimed' } })
          agent.emit('agent/assistant-stream', { agent, frame: { type: 'chunk', chunk: { type: 'text-delta', text: 'answer to the late one' } } })
          agent.emit('session/event', session, { type: 'assistant/message', data: { turn: 3, step: 1, message: { content: [{ type: 'text', text: 'answer to the late one' }] } } })
          agent.emit('session/event', session, { type: 'turn/end', data: { turn: 3, reason: { kind: 'completed' } } })
          agent.status = 'idle'
        }, 5)
      }
      run.telegram.push({ message_thread_id: 7001, text: 'late message' })
      await wait(400)
      assert.equal(agent.steered.length, 1, 'delivered once')
      assert.equal(agent.received.length, 2, 'not also sent as a follow-up')
      assert.equal(queueNotes(run.telegram.calls).length, 0)
      const shown = texts(run.telegram.calls, 7001)
      assert.ok(shown.some((text) => text.includes('first answer')), shown.join('\n---\n'))
      assert.ok(shown.some((text) => text.includes('answer to the late one')), shown.join('\n---\n'))
      assert.equal(shown.filter((text) => text.includes('late message')).length, 0, 'the prompt is not echoed')
      // With mirroring off, following ends with that turn.
      if (!mirrorTurns) {
        const before = run.telegram.calls.length
        await playExternalTurn(agent, 4, { id: 'w', role: 'user', content: [{ type: 'text', text: 'web' }], source: { kind: 'user' } }, 'hidden answer')
        assert.deepEqual(texts(run.telegram.calls.slice(before), 7001), [])
      }
    } finally {
      run.stop()
    }
  })
}

test('/clear drops steered messages the agent has not taken yet', async () => {
  const run = await start()
  try {
    const agent = await runningTelegramTurn(run)
    run.telegram.push({ message_thread_id: 7001, text: 'never mind this' })
    await wait(150)
    assert.equal(agent.inbox.nextStep.length, 1)
    run.telegram.push({ message_thread_id: 7001, text: '/clear' })
    await wait(150)
    assert.equal(agent.inbox.nextStep.length, 0)
    assert.ok(texts(run.telegram.calls, 7001).some((text) => text.includes('Cleared queued messages') && text.includes('1')))
  } finally {
    run.stop()
  }
})

test('a message falls back to the bot queue when this DSH cannot steer', async () => {
  const run = await start()
  try {
    const agent = await runningTelegramTurn(run)
    agent.steer = undefined
    run.telegram.push({ message_thread_id: 7001, text: 'old dsh' })
    await wait(150)
    assert.equal(queueNotes(run.telegram.calls).length, 1)
    assert.equal(agent.received.length, 2)
  } finally {
    run.stop()
  }
})

test('send targets are thread ids the bot knows; names are not addresses', () => {
  const known = ['100:7001', '100:7002']
  assert.deepEqual(resolveSendTarget(known, undefined, '7002'), { chatId: 100, threadId: 7002 })
  assert.deepEqual(resolveSendTarget(known, undefined, 7001), { chatId: 100, threadId: 7001 })
  assert.throws(() => resolveSendTarget(known, undefined, 'Notify'), /"Notify" is not a Telegram thread id/)
  assert.throws(() => resolveSendTarget(known, undefined, 4242), /Unknown thread id 4242/)
  assert.throws(() => resolveSendTarget(known, undefined, ' '), /thread id is required/)
  assert.equal(topicNameOf({ forum_topic_edited: { name: 'Alerts' } }).name, 'Alerts')
  assert.equal(topicNameOf({ reply_to_message: { forum_topic_created: { name: 'Old' } } }).authoritative, false)
  assert.equal(isTopicGone('Bad Request: message thread not found'), true)
  assert.equal(isTopicGone('Bad Request: TOPIC_ID_INVALID'), true)
  assert.equal(isTopicGone('Bad Request: TOPIC_DELETED'), true)
  assert.equal(isTopicGone('Bad Request: TOPIC_CLOSED'), false, 'a closed topic can be reopened')
})

test('an edit that finds its message deleted is told apart from a failed one', () => {
  for (const detail of ['message to edit not found', "message can't be edited", 'MESSAGE_ID_INVALID', 'not Found']) {
    assert.equal(isMessageGone(`Bad Request: ${detail}`), true, detail)
  }
  for (const detail of ['message thread not found', 'chat not found', 'message is not modified']) {
    assert.equal(isMessageGone(`Bad Request: ${detail}`), false, detail)
  }
})

/** State with one topic named "Notify" bound to session-notify. */
const notifyState = {
  sessions: { 'session-notify': { sessionId: 'session-notify', chatId: 100, threadId: 7100, title: 'Notify', cwd: '/tmp/default-workspace', updatedAt: 1 } },
  threads: { '100:7100': 'session-notify' },
}

test('topic sends can be silent, HTML or plain, and send audio, voice, video and GIFs by type', async () => {
  const run = await start({}, notifyState)
  try {
    run.host.makeAgent('session-notify', '/tmp/default-workspace')
    const names = ['note.ogg', 'song.mp3', 'clip.mp4', 'loop.gif']
    const files = []
    for (const name of names) {
      const file = join(STATUS_DIR, name)
      await writeFile(file, 'data')
      files.push(file)
    }
    await run.host.provided.telegramTopics.send({ to: 7100, text: '<b>Done</b>', files, format: 'html', silent: true, asVoice: true })
    const text = sent(run.telegram.calls, 7100).find((call) => call.body.text === '<b>Done</b>')
    assert.equal(text.body.parse_mode, 'HTML')
    assert.equal(text.body.disable_notification, true)
    const uploads = run.telegram.calls.filter((call) => ['sendVoice', 'sendAudio', 'sendVideo', 'sendAnimation'].includes(call.method))
    assert.deepEqual(uploads.map((call) => call.method), ['sendVoice', 'sendAudio', 'sendVideo', 'sendAnimation'])
    assert.ok(uploads.every((call) => call.body.raw.includes('name="disable_notification"\r\n\r\ntrue')), 'every upload is silent')
    await run.host.provided.telegramTopics.send({ to: 7100, text: 'a_b *c*', format: 'plain' })
    const plain = sent(run.telegram.calls, 7100).find((call) => call.body.text === 'a_b *c*')
    assert.equal(plain.body.parse_mode, undefined)
    assert.equal(plain.body.disable_notification, undefined, 'only a silent send is silent')
    await assert.rejects(run.host.provided.telegramTopics.send({ to: 7100, text: 'x', format: 'bbcode' }), (error) => /Unknown text format/.test(error.message) && error.retryable === false)
  } finally {
    run.stop()
  }
})

test('the Host service posts into a topic by thread id and records it in the bound session', async () => {
  const run = await start({}, notifyState)
  try {
    const agent = run.host.makeAgent('session-notify', '/tmp/default-workspace')
    const file = join(STATUS_DIR, 'report.txt')
    await writeFile(file, 'report body')
    const result = await run.host.provided.telegramTopics.send({ to: 7100, text: 'Backup **done**', files: [file], from: { label: 'backup job' } })
    assert.equal(result.threadId, 7100)
    assert.equal(result.recorded, true)
    assert.ok(sent(run.telegram.calls, 7100).some((call) => call.body.text.includes('Backup')))
    assert.equal(run.telegram.calls.filter((call) => call.method === 'sendDocument' && call.body.message_thread_id === 7100).length, 1)
    assert.equal(agent.received.length, 0, 'no turn is started')
    assert.equal(agent.injected.length, 1)
    const content = agent.injected[0].content
    assert.equal(content[0].text, 'Backup **done**', 'the text is only what was sent; who and where are metadata')
    assert.equal(content[1].type, 'file')
    assert.deepEqual(agent.injected[0].source, {
      kind: 'telegram-post',
      form: 'notice',
      summary: 'Sent to the Telegram topic "Notify" by backup job',
      principal: { kind: 'external', channel: 'external', id: 'backup job', name: 'backup job', chat: { channel: 'telegram', id: '100', thread: 7100, name: 'Notify' } },
      channel: 'telegram',
      chatId: '100',
      threadId: 7100,
      topic: 'Notify',
      job: null,
      label: 'backup job',
      fromSession: null,
      self: false,
    }, 'a post is not something the user typed, and DSH shows it as a notice without the client')
    await assert.rejects(run.host.provided.telegramTopics.send({ to: 4242, text: 'x' }), (error) => /Unknown thread id 4242/.test(error.message) && error.retryable === false)
    await assert.rejects(run.host.provided.telegramTopics.send({ to: 'notify', text: 'x' }), (error) => /not a Telegram thread id/.test(error.message) && error.retryable === false)
    await assert.rejects(run.host.provided.telegramTopics.send({ to: 7100, text: 'x', files: [join(STATUS_DIR, 'missing.txt')] }), (error) => error.retryable === false)
    await assert.rejects(run.host.provided.telegramTopics.send({ to: 7100, text: ' ' }), (error) => /Nothing to send/.test(error.message) && error.retryable === false)
  } finally {
    run.stop()
  }
})

test('a thread-id send goes to the chat that owns the thread, not the chat that spoke last', async () => {
  // Two private chats with their own topics: 100 owns 7100, 200 owns 8100.
  const twoChats = {
    sessions: {
      ...notifyState.sessions,
      'session-other': { sessionId: 'session-other', chatId: 200, threadId: 8100, title: 'Other', cwd: '/tmp/default-workspace', updatedAt: 1 },
    },
    threads: { ...notifyState.threads, '200:8100': 'session-other' },
  }
  const run = await start({ allowedUsers: ['42', '43'], allowedChats: ['100', '200'] }, twoChats)
  try {
    run.host.makeAgent('session-notify', '/tmp/default-workspace')
    run.host.makeAgent('session-other', '/tmp/default-workspace')
    // Chat 200 writes last; the control chat follows it.
    run.telegram.push({ chat: { id: 200, type: 'private' }, from: { id: 43 }, text: '/id' })
    await wait(150)
    const before = run.telegram.calls.length
    const toFirst = await run.host.provided.telegramTopics.send({ to: 7100, text: 'for chat 100' })
    assert.equal(toFirst.chatId, 100)
    const toSecond = await run.host.provided.telegramTopics.send({ to: '8100', text: 'for chat 200' })
    assert.equal(toSecond.chatId, 200)
    const sends = run.telegram.calls.slice(before).filter((call) => call.method === 'sendMessage')
    assert.deepEqual(sends.map((call) => [Number(call.body.chat_id), call.body.message_thread_id, call.body.text.trim()]), [[100, 7100, 'for chat 100'], [200, 8100, 'for chat 200']])
    // The chat a caller names is kept, and must own the thread.
    assert.equal((await run.host.provided.telegramTopics.send({ to: 8100, chat: '200', text: 'named' })).chatId, 200)
    await assert.rejects(run.host.provided.telegramTopics.send({ to: 8100, chat: 100, text: 'x' }), (error) => /Unknown thread id 8100 in chat 100/.test(error.message) && error.retryable === false)
    // Unknown anywhere: fail, never guess a chat.
    const count = run.telegram.calls.length
    await assert.rejects(run.host.provided.telegramTopics.send({ to: 9999, text: 'x' }), (error) => /Unknown thread id 9999: the bot knows no topic with that id in any chat/.test(error.message) && error.retryable === false)
    assert.equal(run.telegram.calls.slice(count).filter((call) => call.method === 'sendMessage').length, 0)
    assert.deepEqual(run.host.provided.telegramTopics.topics().map((topic) => [topic.chatId, topic.threadId]), [[100, 7100], [200, 8100]])
  } finally {
    run.stop()
  }
})

/** Chats that got the "Polling started" lifecycle notice. */
const startupNoticeChats = (calls) => calls
  .filter((call) => call.method === 'sendMessage' && /Polling started/u.test(call.body.text))
  .map((call) => call.body.chat_id)

test('lifecycle notices stay with the first allowed user when another allowed user writes', async () => {
  // A private chat's id is the user's id: 42 owns chat 42, 43 owns chat 43.
  const users = { allowedUsers: ['42', '43'], allowedChats: [] }
  let run = await start(users)
  try {
    await wait(100)
    assert.deepEqual(startupNoticeChats(run.telegram.calls), [42])
    run.telegram.push({ chat: { id: 43, type: 'private' }, from: { id: 43 }, text: 'hello from the second user' })
    run.telegram.push({ chat: { id: 43, type: 'private' }, from: { id: 43 }, text: '/start' })
    await wait(250)
    assert.ok(run.telegram.calls.some((call) => call.method === 'sendMessage' && call.body.chat_id === 43 && /Telegram bot enabled/u.test(call.body.text)), '/start is answered where it was sent')
  } finally {
    run.stop()
  }
  // The next start still notifies the first allowed user.
  run = await start(users)
  try {
    await wait(100)
    assert.deepEqual(startupNoticeChats(run.telegram.calls), [42])
  } finally {
    run.stop()
  }
})

test('controlChat picks the lifecycle chat; a @username owner without it gets no notice', async () => {
  let run = await start({ allowedUsers: ['42'], controlChat: ' -1005550001 ' })
  try {
    await wait(100)
    assert.deepEqual(startupNoticeChats(run.telegram.calls), [-1005550001])
  } finally {
    run.stop()
  }
  run = await start({ allowedUsers: ['@owner', '42'] })
  try {
    await wait(100)
    assert.deepEqual(startupNoticeChats(run.telegram.calls), [], 'a username has no known chat id')
  } finally {
    run.stop()
  }
})

test('a thread id shared by two chats needs the chat named', async () => {
  const shared = { sessions: notifyState.sessions, threads: { ...notifyState.threads, '200:7100': 'session-other' } }
  const run = await start({ allowedUsers: ['42', '43'], allowedChats: ['100', '200'] }, shared)
  try {
    run.host.makeAgent('session-notify', '/tmp/default-workspace')
    run.host.makeAgent('session-other', '/tmp/default-workspace')
    await assert.rejects(run.host.provided.telegramTopics.send({ to: 7100, text: 'x' }), (error) => /exists in several chats \(100, 200\)/.test(error.message) && error.retryable === false)
    assert.equal((await run.host.provided.telegramTopics.send({ to: 7100, chat: 200, text: 'y' })).chatId, 200)
  } finally {
    run.stop()
  }
})

test('send({ to, text, files, from }) takes a thread id and names the job and its session as the sender', async () => {
  const run = await start({}, notifyState)
  try {
    const agent = run.host.makeAgent('session-notify', '/tmp/default-workspace')
    const result = await run.host.provided.telegramTopics.send({ to: '7100', text: 'Nothing new today', files: [], from: { job: 'Check-in', sessionId: 'session-job' } })
    assert.equal(result.threadId, 7100)
    assert.equal(result.recorded, true)
    assert.equal(agent.injected[0].content[0].text, 'Nothing new today')
    assert.deepEqual(agent.injected[0].source.principal, { kind: 'cron-job', channel: 'cron', id: 'Check-in', name: 'Check-in', sessionId: 'session-job', chat: { channel: 'telegram', id: '100', thread: 7100, name: 'Notify' } })
    const { kind, job, label, fromSession, self } = agent.injected[0].source
    assert.deepEqual({ kind, job, label, fromSession, self }, { kind: 'telegram-post', job: 'Check-in', label: null, fromSession: 'session-job', self: false })
  } finally {
    run.stop()
  }
})

test('a renamed topic keeps its thread id after /new, and the name only labels it', async () => {
  const run = await start({}, notifyState)
  try {
    run.host.makeAgent('session-notify', '/tmp/default-workspace')
    run.telegram.push({ message_thread_id: 7100, forum_topic_edited: { name: 'Alerts' } })
    await wait(100)
    run.telegram.push({ message_thread_id: 7100, text: '/new' })
    await wait(200)
    const result = await run.host.provided.telegramTopics.send({ to: '7100', text: 'after new' })
    assert.equal(result.threadId, 7100)
    assert.equal(result.sessionId, 'session-1')
    assert.equal(run.host.live.get('session-1').injected[0].source.principal.chat.name, 'Alerts')
    assert.deepEqual(run.host.provided.telegramTopics.topics(), [{ chatId: 100, threadId: 7100, name: 'Alerts', sessionId: 'session-1' }])
  } finally {
    run.stop()
  }
})

test('the agent tool and the file spool use the same path', async () => {
  const run = await start({}, notifyState)
  try {
    const agent = run.host.makeAgent('session-notify', '/tmp/default-workspace')
    const tool = run.host.tools.get('telegram_send')
    assert.ok(tool, 'tool registered')
    const own = await tool.execute({ thread: '7100', text: 'from my own session' }, { agent: { id: 'session-notify' } })
    assert.equal(own.recorded, true, 'the sending session gets its own copy, so the Web UI shows it')
    assert.equal(agent.injected[0].content[0].text, 'from my own session')
    assert.equal(agent.injected[0].source.principal.kind, 'dsh-session')
    const other = await tool.execute({ thread: '7100', text: 'from elsewhere' }, { agent: { id: 'session-other' } })
    assert.equal(other.recorded, true)
    const id = await enqueue({ to: '7100', text: 'from cron', from: { label: 'cron' } }, OUTBOX_DIR)
    const result = await waitForResult(id, 3000, OUTBOX_DIR)
    assert.equal(result?.ok, true, JSON.stringify(result))
    assert.equal(result.result.threadId, 7100)
    const bad = await waitForResult(await enqueue({ to: '4242', text: 'x' }, OUTBOX_DIR), 3000, OUTBOX_DIR)
    assert.equal(bad.ok, false)
    assert.match(bad.error, /Unknown thread id 4242/)
    assert.equal(agent.injected.length, 3)
  } finally {
    run.stop()
  }
})

/** Smallest byte strings the image sniffer accepts. */
const PNG_BYTES = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('png-body')])
const GIF_BYTES = Buffer.from('GIF89a-gif-body', 'latin1')

test('a session sending into its own topic records the pictures and files it sent, for the Web UI', async () => {
  const run = await start({}, notifyState)
  try {
    const agent = run.host.makeAgent('session-notify', '/tmp/default-workspace')
    agent.status = 'running'
    const picture = join(STATUS_DIR, 'cat.png')
    const animation = join(STATUS_DIR, 'dance.gif')
    const report = join(STATUS_DIR, 'notes.txt')
    await writeFile(picture, PNG_BYTES)
    await writeFile(animation, GIF_BYTES)
    await writeFile(report, 'plain text')
    const tool = run.host.tools.get('telegram_send')
    const result = await tool.execute({ thread: '7100', text: 'look', files: [picture, animation, report] }, { agent: { id: 'session-notify' } })
    assert.equal(result.recorded, true)
    assert.equal(agent.received.length, 0, 'no turn is started')
    assert.equal(agent.injected.length, 1, 'a running session gets the copy at its next step')
    const [header, ...blocks] = agent.injected[0].content
    assert.equal(header.text, 'look')
    assert.deepEqual(blocks.map((block) => [block.type, block.attachment.mediaType ?? null, block.attachment.name]), [
      ['image', 'image/png', 'cat.png'],
      ['image', 'image/gif', 'dance.gif'],
      ['file', null, 'notes.txt'],
    ])
    assert.equal(agent.injected[0].source.kind, 'telegram-post')
    assert.equal(agent.injected[0].source.self, true)
    assert.equal(agent.injected[0].source.fromSession, 'session-notify')
    const log = JSON.parse(await readFile(join(STATUS_DIR, 'sent-messages.json'), 'utf8'))
    assert.equal(log.entries.at(-1).recorded, true)
    assert.equal(log.entries.at(-1).boundSession, 'session-notify')
    // The copy is not echoed back into the topic as a Web message.
    agent.emit('session/event', { id: 'session-notify' }, { type: 'user/message', data: agent.injected[0] })
    await wait(100)
    assert.ok(!texts(run.telegram.calls, 7100).some((text) => /From Web/u.test(text ?? '')))
  } finally {
    run.stop()
  }
})

test('an idle session gets a send appended at once; a picture DSH refuses stays a file and an unstorable file stays a line', async () => {
  const run = await start({}, notifyState)
  try {
    const agent = run.host.makeAgent('session-notify', '/tmp/default-workspace')
    agent.session.append('system/message', { turn: 1, step: 1, message: { id: 's1', role: 'system', content: [], source: { kind: 'system-prompt' } } })
    agent.session.surface = { get nodes() { return agent.session.events.filter((event) => event.type.endsWith('/message')).map((event) => event.seq) } }
    agent.session.eventAt = (seq) => agent.session.events[seq]
    const store = run.host.services.attachments
    const saveImage = store.saveImage
    const saveFile = store.saveFile
    store.saveImage = async () => { throw new Error('image too large') }
    store.saveFile = async ({ data, name }) => {
      if (name === 'broken.bin') throw new Error('disk full')
      return saveFile({ data, name })
    }
    const picture = join(STATUS_DIR, 'huge.png')
    const broken = join(STATUS_DIR, 'broken.bin')
    await writeFile(picture, PNG_BYTES)
    await writeFile(broken, 'x')
    try {
      const result = await run.host.provided.telegramTopics.send({ to: 7100, text: 'daily', files: [picture, broken], from: { job: 'Digest', sessionId: 'session-job' } })
      assert.equal(result.recorded, true)
    } finally {
      store.saveImage = saveImage
      store.saveFile = saveFile
    }
    assert.equal(agent.injected.length, 0, 'nothing waits in the inbox')
    const messages = agent.session.events.filter((event) => event.type === 'user/message')
    assert.equal(messages.length, 1)
    const content = messages[0].data.content
    assert.equal(content[0].text, 'daily')
    assert.equal(content[1].type, 'file')
    assert.equal(content[1].attachment.name, 'huge.png')
    assert.deepEqual(content[2], { type: 'text', text: '[File broken.bin was sent but could not be stored here: disk full]' })
  } finally {
    run.stop()
  }
})

test('a long send from a job is recorded with its sender, and a reply after /new gets it in full', async () => {
  const run = await start({}, notifyState)
  try {
    const old = run.host.makeAgent('session-notify', '/tmp/default-workspace')
    const long = Array.from({ length: 900 }, (_, index) => `word${index}`).join(' ')
    const id = await enqueue({ to: '7100', text: long, from: { job: 'Morning digest', sessionId: 'session-cron' } }, OUTBOX_DIR)
    const result = (await waitForResult(id, 3000, OUTBOX_DIR)).result
    assert.ok(result.messageIds.length >= 2, 'split into several messages')
    assert.equal(result.recorded, true)
    assert.equal(old.received.length, 0, 'no turn is started')
    assert.match(old.injected[0].content[0].text, /^word0 /u)
    assert.equal(old.injected[0].source.principal.name, 'Morning digest')
    assert.deepEqual(old.injected[0].source.principal, { kind: 'cron-job', channel: 'cron', id: 'Morning digest', name: 'Morning digest', sessionId: 'session-cron', chat: { channel: 'telegram', id: '100', thread: 7100, name: 'Notify' } })
    run.telegram.push({ message_thread_id: 7100, text: '/new' })
    await wait(200)
    const fresh = run.host.live.get('session-1')
    run.telegram.push({
      message_thread_id: 7100,
      is_topic_message: true,
      text: 'thanks',
      reply_to_message: { message_id: result.messageIds.at(-1), date: 1, chat: { id: 100 }, from: { id: 1, is_bot: true, first_name: 'testbot' }, message_thread_id: 7100, text: 'word899' },
    })
    await wait(250)
    assert.equal(promptText(fresh.received.at(-1)), 'thanks', 'the prompt holds only what the person wrote')
    const reply = fresh.received.at(-1).source.envelope.replyTo
    assert.deepEqual(reply.from, { kind: 'cron-job', channel: 'cron', id: 'Morning digest', name: 'Morning digest' })
    assert.equal(reply.text, long, 'the whole send, not only the replied-to part')
    assert.equal(reply.details[0], 'posted by the bot on behalf of another sender')
    assert.ok(reply.details.includes('recorded in session session-notify, not this one'))
    assert.ok(reply.details.includes('for more context, open session session-cron or session-notify'))
    assert.equal(fresh.notices?.length ?? 0, 0, 'the bot adds no message of its own')
    // A reply to an ordinary bot message adds no such block.
    run.telegram.push({
      message_thread_id: 7100,
      is_topic_message: true,
      text: 'and this?',
      reply_to_message: { message_id: 9999, date: 1, chat: { id: 100 }, from: { id: 1, is_bot: true, first_name: 'testbot' }, message_thread_id: 7100, text: 'an answer' },
    })
    await wait(250)
    assert.equal(promptText(fresh.received.at(-1)), 'and this?')
    assert.deepEqual(fresh.received.at(-1).source.envelope.replyTo, { from: { role: 'assistant' }, sentAt: 1000, text: 'an answer' })
  } finally {
    run.stop()
  }
})

test('a known topic without a session gets one like /new, and a session that cannot record still gets the message', async () => {
  const run = await start({ userNames: { 100: 'Ana' } }, { threads: {}, topicNames: { '100:7200': 'Loose' } })
  try {
    const unbound = await run.host.provided.telegramTopics.send({ to: '7200', text: 'hello', files: [], from: { job: 'probe' } })
    assert.equal(sent(run.telegram.calls, 7200).length, 1)
    assert.equal(unbound.sessionId, 'session-1')
    assert.equal(unbound.recorded, true)
    assert.equal(unbound.note, undefined)
    assert.equal(run.host.created[0].cwd, '/tmp/default-workspace', 'the configured working directory')
    const opened = run.host.live.get('session-1')
    assert.equal(opened.turns, 1, 'never left blank')
    assert.equal(opened.received.length, 0)
    assert.equal(opened.session.title, 'Telegram-Ana-Loose', 'the configured name, before Telegram has named the chat')
    assert.equal(opened.injected[0].content[0].text, 'hello')
    assert.equal(opened.injected[0].source.principal.chat.name, 'Loose')
    const state = await run.readState()
    assert.equal(state.threads['100:7200'], 'session-1')
  } finally {
    run.stop()
  }
  const broken = await start({}, notifyState)
  try {
    const agent = broken.host.makeAgent('session-notify', '/tmp/default-workspace')
    agent.inject = () => { throw new Error('session closed') }
    const result = await broken.host.provided.telegramTopics.send({ to: '7100', text: 'still sent' })
    assert.equal(result.recorded, false)
    assert.equal(result.recordError, 'session closed')
    assert.ok(sent(broken.telegram.calls, 7100).some((call) => call.body.text.includes('still sent')))
  } finally {
    broken.stop()
  }
})

/** Open topic 7001 bound to session-1 and wait for its first turn to end. */
async function openSessionTopic(run) {
  run.telegram.push({ message_thread_id: 1, text: 'hello' })
  await wait(250)
  return run.host.live.get('session-1')
}

const promptText = (message) => message.content.filter((block) => block.type === 'text').map((block) => block.text).join('\n')

test('a reply carries the replied-to text, its author and its photo', async () => {
  const run = await start({ timeZone: 'UTC' })
  try {
    const agent = await openSessionTopic(run)
    run.telegram.push({
      message_thread_id: 7001,
      is_topic_message: true,
      text: 'what does this show?',
      reply_to_message: {
        message_id: 500,
        date: 1_762_600_000,
        chat: { id: 100, type: 'private' },
        from: { id: 1, is_bot: true, first_name: 'testbot' },
        message_thread_id: 7001,
        caption: 'Weekly chart',
        photo: [{ file_id: 'small', file_size: 5 }, { file_id: 'large', file_size: 9 }],
      },
    })
    await wait(250)
    const last = agent.received.at(-1)
    assert.equal(promptText(last), 'what does this show?')
    assert.deepEqual(last.source.envelope.replyTo, { from: { role: 'assistant' }, sentAt: 1_762_600_000_000, text: 'Weekly chart', details: ['contains a photo, attached'] })
    assert.equal(last.content.filter((block) => block.type === 'image').length, 1)
    assert.ok(run.telegram.calls.some((call) => call.method === 'getFile' && call.body.file_id === 'large'))
  } finally {
    run.stop()
  }
})

test('a partial quote replaces the full text, and the topic root is not a reply', async () => {
  const run = await start()
  try {
    const agent = await openSessionTopic(run)
    run.telegram.push({
      message_thread_id: 7001,
      is_topic_message: true,
      text: 'plain message',
      reply_to_message: { message_id: 7001, date: 1, chat: { id: 100 }, forum_topic_created: { name: 'hello' } },
    })
    await wait(250)
    assert.equal(promptText(agent.received.at(-1)), 'plain message')
    run.telegram.push({
      message_thread_id: 7001,
      is_topic_message: true,
      text: 'is this right?',
      quote: { text: 'the second step', position: 10 },
      reply_to_message: {
        message_id: 501,
        date: 1_762_600_000,
        chat: { id: 100 },
        from: { id: 77, first_name: 'Sam', username: 'sam' },
        text: 'the first step, the second step, the third step',
      },
    })
    await wait(250)
    assert.equal(promptText(agent.received.at(-1)), 'is this right?')
    assert.deepEqual(agent.received.at(-1).source.envelope.replyTo, {
      from: { kind: 'telegram-user', channel: 'telegram', id: '77', name: 'Sam', username: 'sam' },
      sentAt: 1_762_600_000_000,
      text: 'the second step',
      quoted: true,
    })
  } finally {
    run.stop()
  }
})

test('a reply to a mirrored Web prompt is not shown as an assistant message', async () => {
  const run = await start()
  try {
    const agent = await openSessionTopic(run)
    run.telegram.push({
      message_thread_id: 7001,
      text: 'and this one too',
      reply_to_message: { message_id: 502, date: 1, chat: { id: 100 }, from: { id: 1, is_bot: true }, text: '🖥 From Web:\nsummarize the logs' },
    })
    await wait(250)
    assert.equal(promptText(agent.received.at(-1)), 'and this one too')
    assert.deepEqual(agent.received.at(-1).source.envelope.replyTo.from, { name: 'the Web UI (a user prompt this bot mirrored into the chat, not an assistant answer)' })
  } finally {
    run.stop()
  }
})

test('several forwarded messages become one prompt and never run as commands', async () => {
  const run = await start()
  try {
    const agent = await openSessionTopic(run)
    const before = agent.received.length
    run.telegram.push({
      message_thread_id: 7001,
      text: 'Release notes are out',
      forward_origin: { type: 'channel', chat: { id: -1001234, title: 'Project News', username: 'projnews', type: 'channel' }, message_id: 88, date: 1_762_000_000 },
    })
    run.telegram.push({
      message_thread_id: 7001,
      text: '/new',
      forward_origin: { type: 'user', sender_user: { id: 77, first_name: 'Sam' }, date: 1_762_000_100 },
    })
    run.telegram.push({
      message_thread_id: 7001,
      video: { file_id: 'v1' },
      caption: 'clip',
      forward_origin: { type: 'hidden_user', sender_user_name: 'Alex', date: 1_762_000_200 },
    })
    await wait(1800)
    assert.equal(agent.received.length, before + 1, 'one prompt for the whole batch')
    const text = promptText(agent.received.at(-1))
    // The first forward's origin is in the envelope, so the prompt starts with its text.
    assert.deepEqual(agent.received.at(-1).source.envelope.forwardedFrom, { from: { name: 'channel "Project News" (@projnews)' }, sentAt: 1_762_000_000_000, details: ['https://t.me/projnews/88'] })
    assert.match(text, /^Release notes are out\n\n/u)
    assert.match(text, /\[Forwarded message from Sam \(originally sent [^)]+\)\]\n\/new/u)
    assert.match(text, /\[Forwarded message from Alex \(account hidden\) \(originally sent [^;]+; contains a video, not attached\)\]\nclip$/u)
    assert.equal(run.host.created.length, 1, 'a forwarded /new is not a command')
  } finally {
    run.stop()
  }
})

test('isAutoCommandTopic matches only chat-wide commands in a fresh topic named after them', () => {
  assert.equal(isAutoCommandTopic('/start', '/start', '/start', true), true)
  assert.equal(isAutoCommandTopic('/sessions', '/sessions@testbot', '/sessions@testbot', true), true)
  assert.equal(isAutoCommandTopic('/start', '/start', '/start', false), false, 'a topic with a session or activity')
  assert.equal(isAutoCommandTopic('/start', '/start', 'My topic', true), false, 'a topic the user named')
  assert.equal(isAutoCommandTopic('/start', '/start', undefined, true), false, 'unknown topic name')
  assert.equal(isAutoCommandTopic('/new', '/new', '/new', true), false, '/new belongs to the topic')
  assert.equal(isAutoCommandTopic(undefined, 'hello', 'hello', true), false)
})

/** The two messages Telegram delivers when a user sends text in All with topic creation on. */
function pushAutoTopic(run, threadId, text) {
  run.telegram.push({ message_thread_id: threadId, forum_topic_created: { name: text, icon_color: 1 } })
  run.telegram.push({
    message_thread_id: threadId,
    is_topic_message: true,
    text,
    reply_to_message: { message_id: threadId, chat: { id: 100, type: 'private' }, forum_topic_created: { name: text, icon_color: 1 } },
  })
}

test('a chat-wide command that Telegram turned into a topic is answered in All and the topic is deleted', async () => {
  const run = await start()
  try {
    pushAutoTopic(run, 9100, '/start')
    await wait(200)
    const replies = run.telegram.calls.filter((call) => call.method === 'sendMessage' && !/Polling started/u.test(call.body.text))
    assert.equal(replies.length, 1)
    assert.equal(replies[0].body.message_thread_id, undefined, 'the reply goes to All')
    assert.match(replies[0].body.text, /send a message here in All/u)
    assert.match(replies[0].body.text, /pick the workspace, then a new session or an existing one/u)
    const deleted = run.telegram.calls.filter((call) => call.method === 'deleteForumTopic')
    assert.deepEqual(deleted.map((call) => call.body), [{ chat_id: 100, message_thread_id: 9100 }])
    assert.equal(picker(run.telegram.calls, 'tw:'), undefined, 'no workspace picker')
    const state = await run.readState()
    assert.equal(state.topicNames['100:9100'], undefined, 'the deleted topic is forgotten')
    assert.equal(run.host.created.length, 0)

    pushAutoTopic(run, 9110, '/sessions')
    await wait(200)
    const last = run.telegram.calls.filter((call) => call.method === 'sendMessage').at(-1)
    assert.equal(last.body.message_thread_id, undefined, '/sessions answers in All')
    assert.equal(run.telegram.calls.filter((call) => call.method === 'deleteForumTopic').length, 2)
  } finally {
    run.stop()
  }
})

test('an ordinary message in a fresh auto-created topic still asks for the workspace', async () => {
  const run = await start()
  try {
    pushAutoTopic(run, 9120, 'what is on my list today')
    await wait(200)
    assert.ok(picker(run.telegram.calls, 'tw:'), 'workspace picker shown')
    assert.equal(sent(run.telegram.calls, 9120).length >= 1, true, 'the picker is in the topic')
    assert.equal(run.telegram.calls.filter((call) => call.method === 'deleteForumTopic').length, 0)
  } finally {
    run.stop()
  }
})

test('a command in a topic that already has a session stays in that topic', async () => {
  const run = await start({}, {
    sessions: { 'session-old': { sessionId: 'session-old', chatId: 100, threadId: 9130, title: '/status', cwd: '/tmp/notes', updatedAt: 1 } },
    threads: { '100:9130': 'session-old' },
    topicNames: { '100:9130': '/status' },
  })
  try {
    run.host.makeAgent('session-old', '/tmp/notes')
    run.telegram.push({ message_thread_id: 9130, text: '/status' })
    await wait(200)
    assert.equal(sent(run.telegram.calls, 9130).length, 1)
    assert.equal(run.telegram.calls.filter((call) => call.method === 'deleteForumTopic').length, 0)
  } finally {
    run.stop()
  }
})

test('when the auto-created topic cannot be deleted, a short note is left in it', async () => {
  const run = await start()
  try {
    run.telegram.undeletable.add(9140)
    pushAutoTopic(run, 9140, '/ping')
    await wait(200)
    const all = run.telegram.calls.filter((call) => call.method === 'sendMessage' && call.body.message_thread_id === undefined)
    assert.equal(all.at(-1).body.text, 'pong')
    const note = sent(run.telegram.calls, 9140)
    assert.equal(note.length, 1)
    assert.match(note[0].body.text, /The answer is in All/u)
    assert.ok(run.host.logs.some((line) => /auto-topic-delete/u.test(line)), 'the failure is logged')
  } finally {
    run.stop()
  }
})

test('every Telegram prompt records who wrote it and when on its source, once per forwarded batch', async () => {
  const run = await start({ timeZone: 'Asia/Tokyo' })
  try {
    run.telegram.push({ message_thread_id: 1, text: 'hello', date: 1_772_440_872, from: { id: 42, first_name: 'Ana', username: 'ana' } })
    await wait(200)
    const agent = run.host.live.get('session-1')
    assert.equal(promptText(agent.received[0]), 'hello', 'the prompt holds only what the person wrote')
    assert.deepEqual(agent.received[0].source.principal, {
      kind: 'telegram-user',
      channel: 'telegram',
      id: '42',
      name: 'Ana',
      username: 'ana',
      chat: { id: '100', thread: 7001, name: 'New session' },
    })
    assert.equal(agent.notices?.length ?? 0, 0, 'the bot adds no message of its own')
    // Telegram's own send time.
    assert.deepEqual(agent.received[0].source.envelope, { sentAt: 1_772_440_872_000 })
    // The zone reaches DSH on the prompt, for its clock context and for renderers.
    assert.equal(agent.received[0].source.clientTimeZone, 'Asia/Tokyo')
    assert.match(agent.received[0].source.rpcId, /^telegram:100:\d+$/u)
    const before = agent.received.length
    run.telegram.push({ message_thread_id: 7001, text: 'one', forward_origin: { type: 'hidden_user', sender_user_name: 'A', date: 1 } })
    run.telegram.push({ message_thread_id: 7001, text: 'two', forward_origin: { type: 'hidden_user', sender_user_name: 'B', date: 2 } })
    await wait(1800)
    assert.equal(agent.received.length, before + 1)
    const batch = agent.received.at(-1)
    assert.deepEqual(batch.source.envelope.forwardedFrom, { from: { name: 'A (account hidden)' }, sentAt: 1000 })
    assert.equal(promptText(batch), 'one\n\n[Forwarded message from B (account hidden) (originally sent Thu 1970-01-01 09:00 UTC+09:00)]\ntwo')
  } finally {
    run.stop()
  }
})

test('a session opened for a topic is never blank and carries the topic title', async () => {
  const run = await start({}, notifyState)
  try {
    run.host.makeAgent('session-notify', '/tmp/default-workspace')
    run.telegram.push({ message_thread_id: 7100, forum_topic_edited: { name: 'Alerts' } })
    await wait(100)
    run.telegram.push({ message_thread_id: 7100, text: '/new' })
    await wait(250)
    const fresh = run.host.live.get('session-1')
    // DSH reuses a session for the Web UI's New conversation until it has
    // started a turn; the bot runs one at once, rejected before any model call.
    assert.equal(fresh.turns, 1, 'one turn started right after creation')
    assert.equal(fresh.received.length, 0, 'nothing reached the model')
    assert.equal(fresh.rejected.length, 1)
    assert.match(fresh.rejected[0].source.rpcId, /^telegram-claim:/u)
    assert.equal(fresh.session.title, 'Telegram-Annie-Alerts', 'the topic name stands in until DSH titles the conversation')
    const before = run.telegram.calls.length
    run.telegram.push({ message_thread_id: 7100, text: 'real question' })
    await wait(200)
    assert.equal(fresh.received.at(-1).content[0].text, 'real question', 'later prompts pass the gate')
    assert.equal(run.telegram.calls.slice(before).filter((call) => String(call.body?.text ?? '').includes('belongs to the Telegram topic')).length, 0, 'the marker is not shown in the topic')
  } finally {
    run.stop()
  }
})

test('without a title provider a topic session keeps its topic name, and no title starts with the sender line', async () => {
  const run = await start()
  try {
    const agent = await openSessionTopic(run)
    const first = (await run.readState()).topicNames['100:7001']
    const titles = run.host.ctx.get('sessionTitle')
    titles.registration = undefined
    run.telegram.push({ message_thread_id: 7001, text: 'fix the empty sessions', from: { id: 42, first_name: 'Ana', username: 'ana' } })
    await wait(200)
    // DSH records the step's messages; its fallback title reads the first human one.
    agent.session.append('user/message', agent.received.at(-1))
    agent.session.append('request/header', { header: {} })
    await wait(50)
    assert.deepEqual(titles.refreshed, [], 'no refresh: it would write the first-prompt fallback over the topic name')
    assert.equal(agent.session.title, `Telegram-Annie-${first}`)
    // Where DSH does fall back to the first prompt, it gets the person's words; the topic name stays.
    await titles.refresh(agent.session)
    await wait(50)
    const fallback = agent.session.events.find((event) => event.type === 'session/title' && event.data.source.kind === 'fallback')
    assert.equal(fallback.data.title, 'fix the empty sessions')
    assert.equal(agent.session.title, `Telegram-Annie-${first}`)
  } finally {
    run.stop()
  }
})

test('a reply or forward as the first message titles the session from the words sent, not the bot context', async () => {
  const run = await start()
  try {
    const agent = await openSessionTopic(run)
    const titles = run.host.ctx.get('sessionTitle')
    titles.registration = undefined
    agent.session.events.length = 0
    run.telegram.push({
      message_thread_id: 7001,
      is_topic_message: true,
      text: 'can you check this',
      reply_to_message: { message_id: 600, date: 1, chat: { id: 100 }, from: { id: 77, first_name: 'Sam' }, text: 'the leak sensor is offline' },
    })
    await wait(250)
    assert.equal(agent.received.at(-1).source.envelope.replyTo.text, 'the leak sensor is offline', 'what was replied to travels with the message')
    // DSH records the step's messages; its fallback title reads the first human one.
    agent.session.append('user/message', agent.received.at(-1))
    await titles.refresh(agent.session)
    assert.equal(agent.session.events.find((event) => event.type === 'session/title' && event.data.source.kind === 'fallback').data.title, 'can you check this')
    run.telegram.push({ message_thread_id: 7001, text: 'Release notes are out', forward_origin: { type: 'user', sender_user: { id: 77, first_name: 'Sam' }, date: 1 } })
    await wait(1800)
    assert.equal(promptText(agent.received.at(-1)), 'Release notes are out', "a forward's text is its content; where it came from is in the envelope")
    assert.deepEqual(agent.received.at(-1).source.envelope.forwardedFrom.from, { kind: 'telegram-user', channel: 'telegram', id: '77', name: 'Sam' })
  } finally {
    run.stop()
  }
})

test('a topic session is titled "Telegram-<person>-<topic>-<name>"; a topic rename changes only the topic part', async () => {
  const run = await start()
  try {
    const agent = await openSessionTopic(run)
    const state = await run.readState()
    const first = state.topicNames['100:7001']
    assert.equal(agent.session.title, `Telegram-Annie-${first}`, 'the topic name is there before any conversation name')
    assert.equal(state.chatNames['100'], 'Annie', 'the chat name Telegram gives is remembered')
    const titles = run.host.ctx.get('sessionTitle')
    // DSH's first step puts the system prompt at surface node 0.
    agent.session.append('system/message', { turn: 1, step: 1, message: { id: 's1', role: 'system', content: [], source: { kind: 'system-prompt' } } })

    // A model request with no typed message yet does not ask for a title.
    agent.session.append('request/header', { header: {} })
    await wait(20)
    assert.deepEqual(titles.refreshed, [])

    // The first model request after a typed message asks DSH for the title.
    agent.session.append('user/message', { id: 'u1', role: 'user', content: [{ type: 'text', text: 'fix the empty sessions' }], source: { kind: 'user' } })
    agent.session.append('request/header', { header: {} })
    await wait(50)
    assert.deepEqual(titles.refreshed, [agent.id])
    assert.equal(agent.session.title, `Telegram-Annie-${first}-Generated task`)
    assert.equal(agent.session.titleSource.kind, 'provider')

    // A later model request does not ask again.
    agent.session.append('request/header', { header: {} })
    await wait(50)
    assert.deepEqual(titles.refreshed, [agent.id])

    // A title DSH generates anew goes behind the topic too, once.
    agent.session.append('session/title-llm-request', {})
    agent.session.append('session/title', { title: 'Better task', messageSeqs: [1], source: { kind: 'provider', provider: 'fake' } })
    await wait(50)
    assert.equal(agent.session.title, `Telegram-Annie-${first}-Better task`)
    assert.equal(agent.session.events.filter((event) => event.type === 'session/title' && event.data.title === `Telegram-Annie-${first}-Better task`).length, 1)

    // A topic rename changes only the topic part and leaves a searchable note.
    run.telegram.push({ message_thread_id: 7001, forum_topic_edited: { name: 'Ops' } })
    await wait(150)
    assert.equal(agent.session.title, 'Telegram-Annie-Ops-Better task')
    const notes = agent.session.events.filter((event) => event.type === 'user/message' && event.data.source.kind === 'telegram-topic')
    assert.equal(notes.length, 1)
    assert.equal(notes[0].data.content[0].text, `Telegram topic renamed: "${first}" -> "Ops" (thread 7001)`)
    assert.equal(notes[0].data.source.form, 'notice')
    assert.equal(run.telegram.calls.filter((call) => String(call.body?.text ?? '').includes('topic renamed')).length, 0, 'the note is not mirrored into the topic')

    // A title someone typed is left alone.
    agent.session.append('session/title', { title: 'My own title', messageSeqs: [], source: { kind: 'user' } })
    run.telegram.push({ message_thread_id: 7001, forum_topic_edited: { name: 'Ops 2' } })
    await wait(150)
    assert.equal(agent.session.title, 'My own title')
    assert.equal(run.telegram.calls.filter((call) => call.method === 'editForumTopic').length, 0, 'the topic itself is never renamed')
  } finally {
    run.stop()
  }
})

test('a topic rename while its session is busy queues the note, and an unopened session is opened for it', async () => {
  const run = await start({}, notifyState)
  try {
    const agent = run.host.makeAgent('session-notify', '/tmp/default-workspace')
    agent.status = 'running'
    run.telegram.push({ message_thread_id: 7100, forum_topic_edited: { name: 'Alerts' } })
    await wait(150)
    assert.equal(agent.injected.length, 1)
    assert.equal(agent.injected[0].source.kind, 'telegram-topic')
    assert.match(agent.injected[0].content[0].text, /^Telegram topic renamed: "Notify" -> "Alerts" \(thread 7100\)$/u)
  } finally {
    run.stop()
  }
  const cold = await start({}, notifyState)
  try {
    cold.telegram.push({ message_thread_id: 7100, forum_topic_edited: { name: 'Alerts' } })
    await wait(150)
    const opened = cold.host.live.get('session-notify')
    assert.ok(opened, 'the bound session was opened to record the note')
    // It has had no turn yet, so the note waits for the first step instead of
    // landing ahead of the system prompt.
    assert.equal(opened.session.events.filter((event) => event.type === 'user/message').length, 0)
    assert.equal(opened.injected.length, 1)
  } finally {
    cold.stop()
  }
})

test('a note never lands ahead of the system prompt of a session that has not run yet', async () => {
  const run = await start({}, notifyState)
  try {
    // Idle and never run: an append would put a user/message at surface node
    // 0, and DSH's first system/message after it makes the log unreadable.
    const fresh = run.host.makeAgent('session-notify', '/tmp/default-workspace')
    run.telegram.push({ message_thread_id: 7100, forum_topic_edited: { name: 'Alerts' } })
    await wait(150)
    assert.equal(fresh.session.events.filter((event) => event.type === 'user/message').length, 0)
    assert.equal(fresh.injected.length, 1)
    assert.match(fresh.injected[0].content[0].text, /"Notify" -> "Alerts"/u)

    // A session whose surface starts with the system prompt gets the note
    // appended at once, read through DSH's surface API.
    fresh.session.append('system/message', { turn: 1, step: 1, message: { id: 's1', role: 'system', content: [], source: { kind: 'system-prompt' } } })
    fresh.session.surface = { get nodes() { return fresh.session.events.filter((event) => event.type.endsWith('/message')).map((event) => event.seq) } }
    fresh.session.eventAt = (seq) => fresh.session.events[seq]
    run.telegram.push({ message_thread_id: 7100, forum_topic_edited: { name: 'Alerts 2' } })
    await wait(150)
    const notes = fresh.session.events.filter((event) => event.type === 'user/message')
    assert.equal(notes.length, 1)
    assert.match(notes[0].data.content[0].text, /"Alerts" -> "Alerts 2"/u)
    assert.equal(fresh.injected.length, 1)
  } finally {
    run.stop()
  }
})

test('a send into a deleted topic drops its binding and name', async () => {
  const run = await start({}, { ...notifyState, topicNames: { '100:7100': 'Notify', '100:7200': 'Other' } })
  try {
    run.host.makeAgent('session-notify', '/tmp/default-workspace')
    run.telegram.goneThreads.set(7100, 'Bad Request: message thread not found')
    await assert.rejects(run.host.provided.telegramTopics.send({ to: 7100, text: 'x' }), (error) => /no longer exists/.test(error.message) && error.retryable === false)
    await wait(50)
    const state = await run.readState()
    assert.equal(state.threads['100:7100'], undefined)
    assert.equal(state.sessions['session-notify'], undefined)
    assert.equal(state.topicNames['100:7100'], undefined)
    assert.equal(state.topicNames['100:7200'], 'Other', 'other topics are kept')
    assert.ok(run.host.logs.some((line) => line.includes('topic 7100 no longer exists') && line.includes('session-notify')))
    await assert.rejects(run.host.provided.telegramTopics.send({ to: 7100, text: 'x' }), /Unknown thread id 7100/)
  } finally {
    run.stop()
  }
})

test('any Telegram call into a deleted topic, such as a mirrored turn, drops its binding', async () => {
  const run = await start()
  try {
    const agent = await openSessionTopic(run)
    run.telegram.goneThreads.set(7001, 'Bad Request: TOPIC_ID_INVALID')
    await playExternalTurn(agent, 2, { id: 'web-9', role: 'user', content: [{ type: 'text', text: 'from web' }], source: { kind: 'user', rpcId: 'rpc-web-9' } }, 'web answer')
    await wait(100)
    const state = await run.readState()
    assert.equal(state.threads['100:7001'], undefined)
    assert.equal(state.sessions['session-1'], undefined)
    assert.equal(state.topicNames['100:7001'], undefined)
  } finally {
    run.stop()
  }
})

test('a voice message reaches the agent as a transcript plus the audio file', async () => {
  const command = [process.execPath, '-e', 'process.stdout.write("buy oat milk")', '{file}']
  const run = await start({ transcriber: 'command', transcribeCommand: command })
  try {
    const agent = await openSessionTopic(run)
    run.telegram.push({ message_thread_id: 7001, is_topic_message: true, voice: { file_id: 'voice-1', duration: 3, mime_type: 'audio/ogg' } })
    await wait(400)
    const content = agent.received.at(-1).content
    const note = content.find((block) => block.type === 'text' && block.text.includes('voice message'))
    assert.ok(note, JSON.stringify(content))
    assert.match(note.text, /transcribed by the configured transcription command; the transcript may contain mistakes, and the file is attached/u)
    assert.match(note.text, /\nbuy oat milk$/u)
    assert.equal(content.find((block) => block.type === 'file').attachment.name.endsWith('.ogg'), true)
    assert.doesNotMatch(promptText(agent.received.at(-1)), /Analyze the attached file/u)
  } finally {
    run.stop()
  }
})

test('a voice message that cannot be transcribed still passes the file and says why', async () => {
  const run = await start({ transcriber: 'dsh' })
  try {
    const agent = await openSessionTopic(run)
    run.telegram.push({ message_thread_id: 7001, is_topic_message: true, video_note: { file_id: 'round-1', duration: 4 } })
    await wait(400)
    const content = agent.received.at(-1).content
    assert.ok(content.some((block) => block.type === 'text' && /video message .*not transcribed \(the speech-to-text service is not enabled\); the file is attached/u.test(block.text)), JSON.stringify(content))
    assert.ok(content.some((block) => block.type === 'file'))
  } finally {
    run.stop()
  }
})

test('a session title says where it is from: "Telegram-<person>-<topic>", or the person alone', () => {
  assert.deepEqual(titlePlaces('Ana', ['Chat-1', 'topic 7']), {
    base: 'Telegram-Ana-Chat-1',
    own: ['Telegram-Ana-topic 7', 'Chat-1', 'topic 7'],
    pin: true,
  })
  assert.deepEqual(titlePlaces('Ana', ['修 Telegram-会话'], ['Annie']), {
    base: 'Telegram-Ana-修 Telegram-会话',
    own: ['Telegram-Annie-修 Telegram-会话', '修 Telegram-会话'],
    pin: true,
  })
  assert.deepEqual(titlePlaces('Mara', [], ['Mara', 'Old']), { base: 'Telegram-Mara', own: ['Telegram-Old'], pin: false })
})

/** Uploads into one topic, as `[method, filename]`. */
const uploads = (calls, threadId) => calls
  .filter((call) => (call.method === 'sendPhoto' || call.method === 'sendDocument') && call.body.message_thread_id === threadId)
  .map((call) => [call.method, /filename="([^"]+)"/u.exec(call.body.raw)?.[1]])

/** Files a turn can present, in a fresh folder. */
async function presentable() {
  const dir = await mkdtemp(join(tmpdir(), 'present-'))
  await writeFile(join(dir, 'camel.png'), Buffer.from('png-bytes'))
  await writeFile(join(dir, 'notes.txt'), 'text file')
  return { dir, png: join(dir, 'camel.png'), txt: join(dir, 'notes.txt'), missing: join(dir, 'gone.pdf') }
}

test('files presented in a Web turn are uploaded to the bound topic and logged', async () => {
  const run = await start()
  const files = await presentable()
  try {
    run.telegram.push({ message_thread_id: 1, text: 'hello' })
    await wait(200)
    const agent = run.host.live.get('session-1')
    const session = { id: agent.id }
    const before = run.telegram.calls.length
    agent.emit('session/event', session, { type: 'turn/start', data: { turn: 2 } })
    agent.emit('session/event', session, { type: 'deliverables/presented', data: { turn: 2, callId: 'c1', files: [{ path: files.png }, { path: files.txt, description: 'notes' }, { path: files.missing }] } })
    await wait(100)
    agent.emit('session/event', session, { type: 'assistant/message', data: { turn: 2, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'here they are' }] } } })
    agent.emit('session/event', session, { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } })
    await wait(150)
    const calls = run.telegram.calls.slice(before)
    assert.deepEqual(uploads(calls, 7001), [['sendPhoto', 'camel.png'], ['sendDocument', 'notes.txt']])
    const shown = texts(calls, 7001)
    assert.ok(shown.some((text) => text.includes('Could not send') && text.includes('gone.pdf')), shown.join('\n---\n'))
    assert.ok(shown.some((text) => text.includes('here they are')))
    assert.equal(agent.injected.length, 0, 'the session is not sent its own files back')
    const log = JSON.parse(await readFile(join(STATUS_DIR, 'sent-messages.json'), 'utf8'))
    const entries = log.entries.filter((entry) => entry.label === 'present')
    assert.deepEqual(entries.map((entry) => entry.files), [['camel.png'], ['notes.txt']])
    assert.equal(entries[0].boundSession, 'session-1')
  } finally {
    run.stop()
    await rm(files.dir, { recursive: true, force: true })
  }
})

test('a file presented under flood control waits out a long retry_after and still reaches the topic', async () => {
  const run = await start()
  const files = await presentable()
  try {
    const agent = await runningTelegramTurn(run)
    const session = { id: agent.id }
    // Telegram asks for 70 s (0.7 s here): longer than the bot used to wait, so the file was dropped.
    run.telegram.floods.set('sendPhoto', [70])
    agent.emit('session/event', session, { type: 'deliverables/presented', data: { turn: 2, callId: 'c1', files: [{ path: files.png }] } })
    await wait(100)
    // A message sent meanwhile waits for the flood control to end instead of hitting it again.
    const during = run.telegram.calls.length
    const note = run.host.tools.get('telegram_send').execute({ thread: '7001', text: 'meanwhile' }, { agent: { id: 'someone-else' } })
    await wait(300)
    assert.equal(run.telegram.calls.slice(during).filter((call) => call.method === 'sendMessage' && call.body.text === 'meanwhile').length, 0, 'nothing is sent during flood control')
    await note
    await wait(700)
    const photos = run.telegram.calls.filter((call) => call.method === 'sendPhoto' && call.body.message_thread_id === 7001)
    assert.deepEqual(photos.map((call) => call.flooded === true), [true, false], 'one refused try, then the upload')
    assert.ok(!texts(run.telegram.calls, 7001).some((text) => text.includes('Could not send')))
    const log = JSON.parse(await readFile(join(STATUS_DIR, 'sent-messages.json'), 'utf8'))
    assert.deepEqual(log.entries.filter((entry) => entry.label === 'present').map((entry) => entry.files), [['camel.png']])
  } finally {
    run.stop()
    await rm(files.dir, { recursive: true, force: true })
  }
})

test('"typing…" is not sent during flood control', async () => {
  const run = await start()
  try {
    await runningTelegramTurn(run)
    run.telegram.floods.set('sendMessage', [5000])
    await run.host.tools.get('telegram_send').execute({ thread: '7001', text: 'hit the limit' }, { agent: { id: 'someone-else' } }).catch(() => {})
    const before = run.telegram.calls.length
    await wait(300)
    assert.equal(run.telegram.calls.slice(before).filter((call) => call.method === 'sendChatAction').length, 0)
  } finally {
    run.stop()
  }
})

test('a queued send that hits a long flood control stays queued and goes out when it ends', async () => {
  const run = await start()
  try {
    await runningTelegramTurn(run)
    run.telegram.floods.set('sendMessage', [1000])
    const id = await enqueue({ to: '7001', text: 'report after the block' }, OUTBOX_DIR)
    const early = await waitForResult(id, 2000, OUTBOX_DIR)
    assert.equal(early, undefined, JSON.stringify(early))
    const result = await waitForResult(id, 15_000, OUTBOX_DIR)
    assert.equal(result?.ok, true, JSON.stringify(result))
    assert.deepEqual(run.telegram.calls.filter((call) => JSON.stringify(call.body).includes('report after the block')).map((call) => [call.method, call.flooded === true]), [['sendMessage', true], ['sendMessage', false]])
  } finally {
    run.stop()
  }
})

test('the tool-call line is cut by what it shows, so its HTML stays whole', async () => {
  const run = await start({ showToolCalls: true })
  try {
    const agent = await runningTelegramTurn(run)
    const before = run.telegram.calls.length
    const block = { type: 'tool-call', id: 't1', name: 'bash', arguments: JSON.stringify({ command: 'grep -rn "present" src/app.js && echo "<done>" | head -40 && ls -la ~/.dsh/telegram/outbox' }) }
    agent.emit('agent/assistant-stream', { frame: { type: 'chunk', chunk: { type: 'block-end', block } } })
    await wait(600)
    const shown = run.telegram.calls.slice(before).filter((call) => call.method === 'sendMessage' && call.body.parse_mode === 'HTML' && String(call.body.text).includes('bash'))
    assert.equal(shown.length, 1, 'the tool list is posted')
    const html = String(shown[0].body.text)
    const tags = [...html.matchAll(/<(\/?)(\w+)[^>]*>/gu)]
    const stack = []
    for (const [, closing, tag] of tags) {
      if (closing === '') stack.push(tag)
      else assert.equal(stack.pop(), tag, html)
    }
    assert.deepEqual(stack, [], html)
    assert.ok(!/&[#\w]*$/u.test(html.replace(/<[^>]*>/gu, '')), 'no entity cut in half')
  } finally {
    run.stop()
  }
})

test('local images in the final reply are uploaded once, even when also presented or sent', async () => {
  const run = await start({}, notifyState)
  const files = await presentable()
  try {
    const agent = run.host.makeAgent('session-notify', '/tmp/default-workspace')
    const session = { id: agent.id }
    const before = run.telegram.calls.length
    agent.emit('session/event', session, { type: 'turn/start', data: { turn: 5 } })
    await wait(20)
    await run.host.tools.get('telegram_send').execute({ thread: '7100', files: [files.txt] }, { agent: { id: 'session-notify' } })
    agent.emit('session/event', session, { type: 'deliverables/presented', data: { turn: 5, callId: 'c1', files: [{ path: files.png }, { path: files.txt }] } })
    await wait(100)
    const answer = `Look:\n\n![camel](<${files.png}>)\n![broken](${files.missing})\n\n\`![code](${files.txt})\``
    agent.emit('session/event', session, { type: 'assistant/message', data: { turn: 5, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: answer }] } } })
    agent.emit('session/event', session, { type: 'turn/end', data: { turn: 5, reason: { kind: 'completed' } } })
    await wait(150)
    const calls = run.telegram.calls.slice(before)
    assert.deepEqual(uploads(calls, 7100), [['sendDocument', 'notes.txt'], ['sendPhoto', 'camel.png']])
    assert.ok(!texts(calls, 7100).some((text) => text.includes('Could not send')), 'a broken image link adds no note')
    // The same image in a later turn is sent again.
    agent.emit('session/event', session, { type: 'turn/start', data: { turn: 6 } })
    agent.emit('session/event', session, { type: 'assistant/message', data: { turn: 6, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: `again ![camel](file://${files.png})` }] } } })
    agent.emit('session/event', session, { type: 'turn/end', data: { turn: 6, reason: { kind: 'completed' } } })
    await wait(150)
    assert.equal(uploads(run.telegram.calls.slice(before), 7100).filter(([, name]) => name === 'camel.png').length, 2)
  } finally {
    run.stop()
    await rm(files.dir, { recursive: true, force: true })
  }
})

test('with mirroring off, files presented in a Telegram turn still reach the topic but Web turns stay quiet', async () => {
  const run = await start({ mirrorTurns: false })
  const files = await presentable()
  try {
    const agent = await runningTelegramTurn(run)
    const session = { id: agent.id }
    agent.emit('session/event', session, { type: 'deliverables/presented', data: { turn: 2, callId: 'c1', files: [{ path: files.png }] } })
    await wait(100)
    assert.deepEqual(uploads(run.telegram.calls, 7001), [['sendPhoto', 'camel.png']])
    agent.emit('session/event', session, { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } })
    await wait(150)
    agent.emit('session/event', session, { type: 'turn/start', data: { turn: 3 } })
    agent.emit('session/event', session, { type: 'deliverables/presented', data: { turn: 3, callId: 'c2', files: [{ path: files.txt }] } })
    await wait(100)
    assert.deepEqual(uploads(run.telegram.calls, 7001), [['sendPhoto', 'camel.png']])
  } finally {
    run.stop()
    await rm(files.dir, { recursive: true, force: true })
  }
})

test('each busy topic shows its own "typing…" until its turn ends', async () => {
  const run = await start()
  try {
    run.telegram.push({ message_thread_id: 1, text: 'first' })
    await wait(250)
    run.telegram.push({ message_thread_id: 1, text: 'second' })
    await wait(250)
    const one = run.host.live.get('session-1')
    const two = run.host.live.get('session-2')
    assert.ok(one && two, 'two topic sessions')
    const typing = (threadId) => run.telegram.calls.filter((call) => call.method === 'sendChatAction' && call.body.message_thread_id === threadId && call.body.action === 'typing').length
    // Both earlier turns have ended: the topics are idle and stay quiet.
    const idleOne = typing(7001)
    const idleTwo = typing(7002)
    await wait(300)
    assert.equal(typing(7001), idleOne, 'an idle topic shows nothing')
    assert.equal(typing(7002), idleTwo)
    one.whenIdle = () => new Promise(() => {})
    two.whenIdle = () => new Promise(() => {})
    run.telegram.push({ message_thread_id: 7001, text: 'task one' })
    run.telegram.push({ message_thread_id: 7002, text: 'task two' })
    await wait(450)
    assert.ok(typing(7001) - idleOne >= 3, `topic one refreshed: ${typing(7001) - idleOne}`)
    assert.ok(typing(7002) - idleTwo >= 3, `topic two refreshed: ${typing(7002) - idleTwo}`)
    one.emit('session/event', { id: 'session-1' }, { type: 'turn/start', data: { turn: 2 } })
    one.emit('session/event', { id: 'session-1' }, { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } })
    await wait(250)
    const stoppedOne = typing(7001)
    const runningTwo = typing(7002)
    await wait(350)
    assert.equal(typing(7001), stoppedOne, 'the finished topic stops')
    assert.ok(typing(7002) > runningTwo, 'the other topic keeps typing')
    // A failed turn stops too.
    two.emit('session/event', { id: 'session-2' }, { type: 'turn/start', data: { turn: 2 } })
    two.emit('session/event', { id: 'session-2' }, { type: 'turn/end', data: { turn: 2, reason: { kind: 'error', error: { message: 'boom' } } } })
    await wait(250)
    const stoppedTwo = typing(7002)
    await wait(300)
    assert.equal(typing(7002), stoppedTwo, 'the failed topic stops')
  } finally {
    run.stop()
  }
})

test('a received sticker reaches the agent as an image with its set, emoji and saved meaning', async () => {
  const run = await start({}, notifyState)
  try {
    const agent = run.host.makeAgent('session-notify', '/tmp/default-workspace')
    run.telegram.push({ message_thread_id: 7100, sticker: { file_id: 'sticker-hi', file_unique_id: 'U-HI', emoji: '👋', set_name: 'CatWaves', is_animated: false, is_video: false } })
    await wait(250)
    const first = agent.received.at(-1)
    assert.ok(first, 'a turn is started for a lone sticker')
    const note = first.content.find((block) => block.type === 'text' && block.text.includes('[Sticker'))
    assert.match(note.text, /\[Sticker 👋 from set "CatWaves" \(sticker U-HI\)\]\nNo meaning saved yet/u)
    assert.ok(first.content.some((block) => block.type === 'image' && block.attachment.mediaType === 'image/webp'))
    assert.doesNotMatch(promptText(first), /Analyze the attached file/u)
    const tool = run.host.tools.get('telegram_sticker')
    await tool.execute({ action: 'note', id: 'U-HI', meaning: 'waving hello; use as a greeting' }, {})
    // An animated sticker uses its thumbnail; the saved meaning comes along.
    run.telegram.push({ message_thread_id: 7100, sticker: { file_id: 'sticker-dance', file_unique_id: 'U-DANCE', emoji: '💃', set_name: 'CatWaves', is_animated: true, is_video: false, thumbnail: { file_id: 'sticker-dance-thumb' } } })
    await wait(250)
    const second = agent.received.at(-1)
    assert.ok(second.content.some((block) => block.type === 'image'))
    const fetched = run.telegram.calls.filter((call) => call.method === 'getFile').map((call) => call.body.file_id)
    assert.ok(fetched.includes('sticker-dance-thumb') && !fetched.includes('sticker-dance'), fetched.join(','))
    run.telegram.push({ message_thread_id: 7100, sticker: { file_id: 'sticker-hi-2', file_unique_id: 'U-HI', emoji: '👋', set_name: 'CatWaves', is_animated: false, is_video: false } })
    await wait(250)
    assert.match(promptText(agent.received.at(-1)) + agent.received.at(-1).content.map((block) => block.text ?? '').join('\n'), /Saved meaning: waving hello; use as a greeting/u)
    const library = JSON.parse(await readFile(join(STATUS_DIR, 'stickers.json'), 'utf8'))
    assert.equal(library.stickers['U-HI'].fileId, 'sticker-hi-2', 'the newest file id is kept for sending')
    assert.equal(library.stickers['U-HI'].meaning, 'waving hello; use as a greeting')
  } finally {
    run.stop()
  }
})

test('telegram_sticker finds, views, loads sets and sends stickers into a topic', async () => {
  const run = await start({}, notifyState)
  try {
    const agent = run.host.makeAgent('session-notify', '/tmp/default-workspace')
    const tool = run.host.tools.get('telegram_sticker')
    assert.ok(tool, 'tool registered')
    const loaded = await tool.execute({ action: 'add_set', set: 'https://t.me/addstickers/CatMoods' }, {})
    assert.equal(loaded.added, 2)
    assert.equal(loaded.title, 'Cat Moods')
    assert.equal(run.telegram.calls.find((call) => call.method === 'getStickerSet').body.name, 'CatMoods')
    await tool.execute({ action: 'note', id: 'U-SET-1', meaning: 'grumpy, annoyed, no' }, {})
    assert.deepEqual((await tool.execute({ action: 'find', query: 'annoyed' }, {})).stickers.map((entry) => entry.id), ['U-SET-1'])
    assert.deepEqual((await tool.execute({ action: 'find', emoji: '😻' }, {})).stickers.map((entry) => entry.id), ['U-SET-2'])
    assert.equal((await tool.execute({ action: 'find', set: 'catmoods' }, {})).total, 2)
    const viewed = await tool.execute({ action: 'view', id: 'U-SET-2' }, {})
    assert.equal(viewed.image.mediaType, 'image/webp')
    const rendered = tool.output.render({}, viewed)
    assert.equal(rendered[1].type, 'image')
    await assert.rejects(tool.execute({ action: 'view', id: 'nope' }, {}), /Unknown sticker id/u)
    const sent = await tool.execute({ action: 'send', id: 'U-SET-1', thread: '7100' }, { agent: { id: 'session-other' } })
    const call = run.telegram.calls.find((entry) => entry.method === 'sendSticker')
    assert.equal(call.body.sticker, 'sticker-set-1')
    assert.equal(call.body.message_thread_id, 7100)
    assert.equal(sent.recorded, true)
    assert.match(agent.injected.at(-1).content[0].text, /\[Sticker 😾 from set "CatMoods" \(Cat Moods\) \(sticker U-SET-1\)\]/u)
    assert.equal(agent.injected.at(-1).content[1].type, 'image', 'the sticker shows as its picture')
    assert.equal(agent.injected.at(-1).content[1].attachment.mediaType, 'image/webp')
    const log = JSON.parse(await readFile(join(STATUS_DIR, 'sent-messages.json'), 'utf8'))
    assert.deepEqual(log.entries.at(-1).sticker, { id: 'U-SET-1', emoji: '😾', setName: 'CatMoods' })
    assert.deepEqual(log.entries.at(-1).messageIds, sent.messageIds)
    // The bound session's own sticker is recorded the same way.
    const own = await tool.execute({ action: 'send', id: 'U-SET-2', thread: '7100' }, { agent: { id: 'session-notify' } })
    assert.equal(own.recorded, true)
    assert.match(agent.injected.at(-1).content[0].text, /^\[Sticker 😻/u)
    assert.equal(agent.injected.at(-1).content[1].type, 'image')
  } finally {
    run.stop()
  }
})

test('a Telegram turn that answered with only a sticker posts no "Done" placeholder', async () => {
  const run = await start()
  try {
    run.telegram.push({ message_thread_id: 1, text: 'first' })
    await wait(250)
    const one = run.host.live.get('session-1')
    assert.ok(one, 'topic session')
    const tool = run.host.tools.get('telegram_sticker')
    await tool.execute({ action: 'add_set', set: 'CatMoods' }, {})
    const done = () => texts(run.telegram.calls, 7001).filter((text) => text.includes('Done')).length
    const finish = async (turn, withSticker) => {
      one.whenIdle = () => new Promise(() => {})
      run.telegram.push({ message_thread_id: 7001, text: `hi ${turn}` })
      await wait(150)
      one.emit('session/event', { id: 'session-1' }, { type: 'turn/start', data: { turn } })
      await wait(20)
      if (withSticker) await tool.execute({ action: 'send', id: 'U-SET-1', thread: '7001' }, { agent: { id: 'session-1' } })
      one.emit('session/event', { id: 'session-1' }, { type: 'turn/end', data: { turn, reason: { kind: 'completed' } } })
      await wait(200)
    }
    const before = done()
    await finish(2, true)
    assert.equal(done(), before, 'a sticker-only answer adds no placeholder')
    await finish(3, false)
    assert.equal(done(), before + 1, 'an empty answer with nothing sent still says Done')
  } finally {
    run.stop()
  }
})

test('a final answer of exactly [SILENT] posts nothing, after a sticker or alone', async () => {
  const run = await start()
  try {
    run.telegram.push({ message_thread_id: 1, text: 'first' })
    await wait(250)
    const one = run.host.live.get('session-1')
    assert.ok(one, 'topic session')
    const tool = run.host.tools.get('telegram_sticker')
    await tool.execute({ action: 'add_set', set: 'CatMoods' }, {})
    const noisy = () => texts(run.telegram.calls, 7001).filter((text) => /SILENT|Done|\[/u.test(text ?? '')).length
    const finish = async (turn, withSticker) => {
      one.whenIdle = () => new Promise(() => {})
      run.telegram.push({ message_thread_id: 7001, text: `hi ${turn}` })
      await wait(150)
      one.emit('session/event', { id: 'session-1' }, { type: 'turn/start', data: { turn } })
      await wait(20)
      if (withSticker) await tool.execute({ action: 'send', id: 'U-SET-1', thread: '7001' }, { agent: { id: 'session-1' } })
      one.emit('agent/assistant-stream', { agent: one, frame: { type: 'chunk', chunk: { type: 'block-start', blockType: 'text' } } })
      one.emit('agent/assistant-stream', { agent: one, frame: { type: 'chunk', chunk: { type: 'text-delta', text: '[SIL' } } })
      await wait(1200)
      one.emit('agent/assistant-stream', { agent: one, frame: { type: 'chunk', chunk: { type: 'text-delta', text: 'ENT]' } } })
      await wait(1200)
      one.emit('session/event', { id: 'session-1' }, { type: 'turn/end', data: { turn, reason: { kind: 'completed' } } })
      await wait(200)
    }
    const before = noisy()
    await finish(2, true)
    assert.equal(noisy(), before, 'a sticker plus [SILENT] adds no text')
    await finish(3, false)
    assert.equal(noisy(), before, 'a lone [SILENT] adds no text either')
  } finally {
    run.stop()
  }
})

test('a Telegram turn keeps the access mode the session has, even when changed elsewhere', async () => {
  const run = await start()
  try {
    let mode = 'workspace-write'
    const sets = []
    run.host.services.permissionPresets = {
      defaultPreset: 'danger-full-access',
      current: () => mode,
      set: (_session, preset) => { sets.push(preset); mode = preset },
    }
    run.telegram.push({ message_thread_id: 1, text: 'first' })
    await wait(250)
    const one = run.host.live.get('session-1')
    assert.ok(one, 'topic session')
    const record = async () => JSON.parse(await readFile(join(STATUS_DIR, 'state.json'), 'utf8')).sessions['session-1']
    assert.equal((await record()).permission, 'workspace-write', 'the session mode is recorded')
    // Ana switches the session to full access in the Web UI.
    mode = 'danger-full-access'
    run.telegram.push({ message_thread_id: 7001, text: 'second' })
    await wait(250)
    assert.deepEqual(sets, [], 'the bot never writes its cached mode back')
    assert.equal(mode, 'danger-full-access')
    assert.equal((await record()).permission, 'danger-full-access', 'the record follows the session')
  } finally {
    run.stop()
  }
})

test('a [SILENT] message after real text in the same turn is cut, and the text is kept', async () => {
  const run = await start()
  try {
    run.telegram.push({ message_thread_id: 1, text: 'hello' })
    await wait(200)
    const agent = run.host.live.get('session-1')
    const before = run.telegram.calls.length
    const session = { id: agent.id }
    agent.emit('session/event', session, { type: 'turn/start', data: { turn: 4 } })
    agent.emit('session/event', session, { type: 'user/message', data: { id: 'n-1', role: 'user', content: [{ type: 'text', text: 'subagent report' }], source: { kind: 'user' } } })
    agent.emit('session/event', session, { type: 'assistant/message', data: { turn: 4, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'the long report' }] } } })
    agent.emit('session/event', session, { type: 'assistant/message', data: { turn: 4, step: 2, message: { role: 'assistant', content: [{ type: 'text', text: '[SILENT]' }] } } })
    agent.emit('session/event', session, { type: 'turn/end', data: { turn: 4, reason: { kind: 'completed' } } })
    await wait(300)
    const shown = texts(run.telegram.calls.slice(before), 7001)
    assert.ok(shown.some((text) => text.includes('the long report')), shown.join('\n---\n'))
    assert.ok(!shown.some((text) => (text ?? '').includes('SILENT')), shown.join('\n---\n'))
  } finally {
    run.stop()
  }
})

/** Record a model request on a fake session, as DSH does before each model call. */
function requestOn(agent, selection) {
  agent.session.append('request/header', { header: { config: { ...selection } } })
}

/** The latest control panel: its model and effort button labels. */
function panelOf(calls) {
  const panel = picker(calls, 'o:model')
  if (panel === undefined) return undefined
  return {
    messageId: panel.messageId,
    model: panel.buttons.find((button) => button.callback_data === 'o:model').text,
    effort: panel.buttons.find((button) => button.callback_data === 'o:effort').text,
    context: panel.buttons.find((button) => button.callback_data === 'o:context').text,
  }
}

test('a fallback switch that was undone does not leak into the menu or into /new', async () => {
  // A stale model copy left in state.json by an older version is ignored.
  const run = await start({}, {
    sessions: { 'session-old': { sessionId: 'session-old', chatId: 100, threadId: 7001, title: 'Chat-1', model: 'gemini-pro-high', provider: 'example-gateway', effort: 'high' } },
    threads: { '100:7001': 'session-old' },
  })
  try {
    const old = run.host.makeAgent('session-old', '/tmp/default-workspace')
    // The fallback plugin's continuation: select Gemini, one request on it,
    // then the original model is selected again at turn end.
    requestOn(old, OPUS)
    old.model.select(GEMINI)
    requestOn(old, GEMINI)
    old.model.select(OPUS)
    run.telegram.push({ message_thread_id: 7001, text: '/menu' })
    await wait(150)
    assert.equal(panelOf(run.telegram.calls).model, '🤖 Claude Opus 5.5', 'the menu shows the agent\'s own model')
    assert.equal(panelOf(run.telegram.calls).effort, '🧠 Effort: Medium')
    assert.equal(panelOf(run.telegram.calls).context, '📚 Context: 262.1k', 'the panel reads the window from llm.resolveModelInfo')

    run.telegram.push({ message_thread_id: 7001, text: '/new' })
    await wait(200)
    const state = await run.readState()
    const fresh = run.host.live.get(state.threads['100:7001'])
    assert.notEqual(fresh.id, 'session-old')
    assert.deepEqual(fresh.model.current(), OPUS, 'the new session runs the restored model')
    assert.equal(fresh.session.events.filter((event) => event.type === 'model/selection').length, 0, 'the default needs no recorded selection')
    assert.equal(panelOf(run.telegram.calls).model, '🤖 Claude Opus 5.5', 'and the menu after /new shows it')
    for (const record of Object.values(state.sessions)) {
      assert.equal(record.model, undefined, 'no model copy is stored')
      assert.equal(record.provider, undefined)
      assert.equal(record.effort, undefined)
    }
  } finally {
    run.stop()
  }
})

test('/new starts on the default unless a model was picked in the topic', async () => {
  const run = await start()
  try {
    run.telegram.push({ message_thread_id: 1, text: 'hello' })
    await wait(200)
    const first = run.host.live.get('session-1')
    // The old session ran on another model (an older default, a Web UI choice): not carried.
    const sonnet = { provider: 'anthropic', model: 'claude-sonnet-5', reasoningEffort: 'low' }
    first.model.select(sonnet)
    requestOn(first, sonnet)
    run.telegram.push({ message_thread_id: 7001, text: '/new' })
    await wait(200)
    const second = run.host.live.get('session-2')
    assert.deepEqual(second.session.events.filter((event) => event.type === 'model/selection'), [], 'follows the default')
    assert.deepEqual(run.host.defaults.saved, [], '/new does not change the default')
  } finally {
    run.stop()
  }
})

const SONNET_LOW = { provider: 'anthropic', model: 'claude-sonnet-5', reasoningEffort: 'low' }
const chosenModels = (agent) => agent.session.events.filter((event) => event.type === 'model/selection')

test('a chat with its own default model starts new sessions on it, and /new keeps a model picked in the topic', async () => {
  const { chatDefaultModels } = Config({ chatDefaultModels: { 100: SONNET_LOW } })
  const run = await start({ chatDefaultModels })
  const topicModel = async () => run.host.live.get((await run.readState()).threads['100:7001']).model.current()
  try {
    run.telegram.push({ message_thread_id: 1, text: 'hello' })
    await wait(200)
    assert.deepEqual(await topicModel(), SONNET_LOW)
    run.telegram.push({ message_thread_id: 7001, text: '/new' })
    await wait(250)
    assert.equal((await run.readState()).threads['100:7001'], 'session-2')
    assert.deepEqual(await topicModel(), SONNET_LOW)
    assert.equal(panelOf(run.telegram.calls).effort, '🧠 Effort: Low')
    run.telegram.pushCallback(7001, 'e:high', panelOf(run.telegram.calls).messageId)
    await wait(200)
    run.telegram.push({ message_thread_id: 7001, text: '/new' })
    await wait(250)
    assert.equal((await run.readState()).threads['100:7001'], 'session-3')
    assert.deepEqual(await topicModel(), { ...SONNET_LOW, reasoningEffort: 'high' }, 'the pick wins')
    assert.deepEqual(run.host.defaults.saved, [], 'the deployment default is left alone')
  } finally {
    run.stop()
  }
})

test('a chat default is declared to other plugins until a model is picked in the topic', async () => {
  const run = await start({ chatDefaultModels: { 100: SONNET_LOW } })
  const declared = async () => run.host.ctx.bail('fallback-models/default-model', run.host.live.get((await run.readState()).threads['100:7001']))
  try {
    run.telegram.push({ message_thread_id: 1, text: 'hello' })
    await wait(200)
    assert.deepEqual(await declared(), SONNET_LOW)
    assert.equal(run.host.ctx.bail('fallback-models/default-model', { id: 'not-a-topic-session' }), undefined)
    run.telegram.push({ message_thread_id: 7001, text: '/menu' })
    await wait(150)
    run.telegram.pushCallback(7001, 'e:high', panelOf(run.telegram.calls).messageId)
    await wait(200)
    assert.equal(await declared(), undefined, 'a picked model is not a default')
  } finally {
    run.stop()
  }
})

test('a chat without its own default model follows the deployment default', async () => {
  const run = await start({ chatDefaultModels: { '-500': SONNET_LOW } })
  try {
    run.telegram.push({ message_thread_id: 1, text: 'hello' })
    await wait(200)
    assert.deepEqual(chosenModels(run.host.live.get('session-1')), [])
  } finally {
    run.stop()
  }
})

for (const [why, configured] of [
  ['the catalog does not list', { provider: 'anthropic', model: 'claude-opus-9' }],
  ['the host refuses', { ...SONNET_LOW, reasoningEffort: 'ultra' }],
]) {
  test(`a chat default ${why} leaves the session on the deployment default, warns once and still answers`, async () => {
    const run = await start({ chatDefaultModels: { 100: configured } }, {}, ({ host }) => {
      const check = host.services.llm.resolveCallConfig
      host.services.llm.resolveCallConfig = async (selection) => {
        if (selection.reasoningEffort === 'ultra') throw new Error('unsupported reasoning effort "ultra"')
        return check(selection)
      }
    })
    try {
      run.telegram.push({ message_thread_id: 1, text: 'hello' })
      await wait(250)
      const agent = run.host.live.get('session-1')
      assert.deepEqual(chosenModels(agent), [])
      assert.deepEqual(agent.model.current(), OPUS)
      assert.equal(run.host.logs.filter((line) => line.startsWith('W ') && line.includes(configured.model)).length, 1)
      assert.ok(agent.received.some((message) => message.content.some((part) => part.text === 'hello')), 'the message reaches the agent')
    } finally {
      run.stop()
    }
  })
}

test('a removed model gives way to the chat default before the deployment default', async () => {
  const run = await start({ chatDefaultModels: { 100: SONNET_LOW } }, {
    sessions: { 'session-old': { sessionId: 'session-old', chatId: 100, threadId: 7001, title: 'Chat-1' } },
    threads: { '100:7001': 'session-old' },
  })
  try {
    const old = run.host.makeAgent('session-old', '/tmp/default-workspace')
    old.model.select({ provider: 'gone-provider', model: 'x' })
    run.telegram.push({ message_thread_id: 7001, text: 'hello' })
    await wait(250)
    assert.deepEqual(old.model.current(), SONNET_LOW)
    assert.equal(texts(run.telegram.calls, 7001).filter((text) => /is gone; this topic now uses Claude Sonnet 5/.test(text)).length, 1)
  } finally {
    run.stop()
  }
})

test('a topic whose model was removed from the catalog moves to the default, drops its pick and says so', async () => {
  const run = await start({}, {
    sessions: { 'session-old': { sessionId: 'session-old', chatId: 100, threadId: 7001, title: 'Chat-1' } },
    threads: { '100:7001': 'session-old' },
    pickedModels: { '100:7001': { provider: 'gone-provider', model: 'x' } },
  })
  try {
    run.host.defaults.selection = { ...GEMINI }
    // The anthropic provider is no longer in the catalog.
    run.host.services.sessionController.modelCatalog = async () => ({ groups: CATALOG_GROUPS.filter((group) => group.id !== 'anthropic'), failures: [] })
    const old = run.host.makeAgent('session-old', '/tmp/default-workspace')
    old.model.select(OPUS)
    run.telegram.push({ message_thread_id: 7001, text: 'hello' })
    await wait(250)
    assert.deepEqual(old.model.current(), GEMINI)
    assert.deepEqual(run.host.modelSelections.at(-1), GEMINI, 'checked with the host first')
    assert.deepEqual(run.host.defaults.saved, [], 'the default is left alone')
    assert.equal((await run.readState()).pickedModels?.['100:7001'], undefined, 'the stale pick is dropped')
    const notices = texts(run.telegram.calls, 7001).filter((text) => /is gone/.test(text))
    assert.equal(notices.length, 1)
    assert.match(notices[0], /anthropic\/claude-opus-5-5 is gone; this topic now uses/)
    run.telegram.push({ message_thread_id: 7001, text: 'again' })
    await wait(200)
    assert.equal(texts(run.telegram.calls, 7001).filter((text) => /is gone/.test(text)).length, 1, 'said once')
  } finally {
    run.stop()
  }
})

test('the model picker lists providers, then their models, and a pick switches the agent', async () => {
  const run = await start()
  try {
    run.telegram.push({ message_thread_id: 1, text: 'hello' })
    await wait(200)
    const agent = run.host.live.get('session-1')
    run.telegram.push({ message_thread_id: 7001, text: '/menu' })
    await wait(150)
    const panel = panelOf(run.telegram.calls)
    run.telegram.pushCallback(7001, 'o:model', panel.messageId)
    await wait(150)
    const providers = picker(run.telegram.calls, 'mp:')
    assert.deepEqual(providers.buttons.filter((button) => button.callback_data.startsWith('mp:')).map((button) => button.text), [
      '✅ Anthropic (2)', 'Gateway (1)', 'DeepSeek (1)', 'OpenRouter (11)',
    ])
    for (const button of providers.buttons) assert.ok(Buffer.byteLength(button.callback_data) <= 64, 'callback data fits Telegram')

    // A long provider list pages: 8 models, then the rest.
    const openrouter = providers.buttons.find((button) => button.text.startsWith('OpenRouter'))
    run.telegram.pushCallback(7001, openrouter.callback_data, providers.messageId)
    await wait(150)
    let models = picker(run.telegram.calls, 'ms:')
    assert.equal(models.buttons.filter((button) => button.callback_data.startsWith('ms:')).length, 8)
    const next = models.buttons.find((button) => button.text === '▶️')
    run.telegram.pushCallback(7001, next.callback_data, models.messageId)
    await wait(150)
    models = picker(run.telegram.calls, 'ms:')
    assert.deepEqual(models.buttons.filter((button) => button.callback_data.startsWith('ms:')).map((button) => button.text), ['Router Model 9', 'Router Model 10', 'Router Model 11'])
    assert.ok(models.buttons.some((button) => button.text === '◀️'))

    // Pick a model on another provider: Gemini, which has no effort levels.
    run.telegram.pushCallback(7001, 'o:model', models.messageId)
    await wait(150)
    const again = picker(run.telegram.calls, 'mp:')
    run.telegram.pushCallback(7001, again.buttons.find((button) => button.text.startsWith('Gateway')).callback_data, again.messageId)
    await wait(150)
    const gemini = picker(run.telegram.calls, 'ms:')
    assert.equal(gemini.buttons[0].text, 'Gemini Pro (High)')
    run.telegram.pushCallback(7001, gemini.buttons[0].callback_data, gemini.messageId)
    await wait(150)
    assert.deepEqual(agent.model.current(), GEMINI, 'the pick reaches the agent')
    assert.deepEqual(run.host.modelSelections.at(-1), GEMINI, 'checked with the host first')
    assert.deepEqual(run.host.defaults.saved, [], 'only this session changes, not the default for new sessions')
    assert.equal(panelOf(run.telegram.calls).model, '🤖 Gemini Pro (High)')

    // Back to Anthropic Sonnet: the effort starts at the model's default, then changes.
    run.telegram.pushCallback(7001, 'o:model', gemini.messageId)
    await wait(150)
    const third = picker(run.telegram.calls, 'mp:')
    run.telegram.pushCallback(7001, third.buttons.find((button) => button.text.startsWith('Anthropic')).callback_data, third.messageId)
    await wait(150)
    const claude = picker(run.telegram.calls, 'ms:')
    run.telegram.pushCallback(7001, claude.buttons.find((button) => button.text === 'Claude Sonnet 5').callback_data, claude.messageId)
    await wait(150)
    assert.deepEqual(agent.model.current(), { provider: 'anthropic', model: 'claude-sonnet-5', reasoningEffort: 'high' })
    run.telegram.pushCallback(7001, 'o:effort', claude.messageId)
    await wait(150)
    const efforts = picker(run.telegram.calls, 'e:')
    assert.deepEqual(efforts.buttons.filter((button) => button.callback_data.startsWith('e:')).map((button) => button.text), ['Low', '✅ High'])
    run.telegram.pushCallback(7001, 'e:low', efforts.messageId)
    await wait(150)
    assert.deepEqual(agent.model.current(), { provider: 'anthropic', model: 'claude-sonnet-5', reasoningEffort: 'low' })
    assert.equal(panelOf(run.telegram.calls).effort, '🧠 Effort: Low')
  } finally {
    run.stop()
  }
})

test('subagents of a Telegram topic show in one status card that stays at the bottom, and /agents lists them with their report', async () => {
  const run = await start()
  try {
    run.telegram.push({ message_thread_id: 1, text: 'hello' })
    await wait(250)
    const parent = run.host.live.get('session-1')
    parent.whenIdle = () => new Promise(() => {})
    const catalog = []
    const query = run.host.services.sessionQuery
    let timings = {}
    query.observeSession = async (id) => ({ projections: { values: { ...(id === 'session-1' ? { subagentCatalog: [...catalog] } : {}), ...(timings[id] === undefined ? {} : { subagentTiming: timings[id] }) } }, [Symbol.dispose]() {} })
    run.telegram.push({ message_thread_id: 7001, text: 'research this' })
    await wait(250)
    const child = run.host.makeAgent('child-a', '/tmp/default-workspace')
    child.session.header.parentSession = 'session-1'
    child.status = 'running'
    catalog.push({ id: 'child-a', name: 'prices', label: 'Research prices', createdAt: Date.now(), mode: 'continuable' })
    const before = run.telegram.calls.length
    child.emit('subagent/start', { runId: 'run-a', provider: 'spawn', id: 'child-a', local: true })
    await wait(1700)
    const posted = run.telegram.calls.slice(before).filter((call) => call.method === 'sendMessage' && String(call.body.text).startsWith('🤖'))
    assert.equal(posted.length, 1, 'one status message')
    assert.equal(posted[0].body.message_thread_id, 7001)
    assert.equal(posted[0].body.disable_notification, true)
    assert.equal(posted[0].body.text, '🤖 1 subagent · 1 running · claude-opus-5-5\n⏳ prices · <1m')
    // A message lands in the topic below the card: the card is sent again
    // under it, silently, and the copy above is deleted.
    const moving = run.telegram.calls.length
    run.telegram.push({ message_thread_id: 7001, text: 'and check the reviews too' })
    await wait(1900)
    const moved = run.telegram.calls.slice(moving).filter((call) => call.method === 'sendMessage' && String(call.body.text).startsWith('🤖'))
    assert.equal(moved.length, 1, 'the card moves once')
    assert.equal(moved[0].body.message_thread_id, 7001)
    assert.equal(moved[0].body.disable_notification, true, 'no notification sound')
    assert.equal(moved[0].body.text, posted[0].body.text)
    assert.ok(run.telegram.calls.slice(moving).some((call) => call.method === 'deleteMessage' && call.body.message_id === posted[0].result.message_id), 'the old card is deleted')
    child.status = 'idle'
    child.emit('subagent/end', { runId: 'run-a', provider: 'spawn', id: 'child-a', local: true, stopReason: 'completed' })
    await wait(1700)
    const edited = run.telegram.calls.slice(before).filter((call) => call.method === 'editMessageText' && call.body.message_id === moved[0].result.message_id)
    assert.equal(edited.length, 1)
    assert.match(edited[0].body.text, /^🤖 1 subagent · all done · claude-opus-5-5\n✓ prices · \d+s$/u)
    // The topic's turn ends; /agents reads the catalog and the child's log.
    parent.emit('session/event', { id: 'session-1' }, { type: 'turn/start', data: { turn: 2 } })
    parent.emit('session/event', { id: 'session-1' }, { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } })
    await wait(250)
    timings = { 'child-a': { settledMs: 75_000, lastTurnCompleted: true } }
    query.readSurface = async (id) => ({ events: id !== 'child-a' ? [] : [
      { type: 'assistant/message', data: { message: { content: [{ type: 'tool-call', name: 'send_message', arguments: JSON.stringify({ agent_id: 'session-1', message: 'Found three stores with it.' }) }] } } },
    ] })
    const listed = run.telegram.calls.length
    run.telegram.push({ message_thread_id: 7001, text: '/agents' })
    await wait(300)
    const reply = texts(run.telegram.calls.slice(listed), 7001).find((text) => text.startsWith('🤖 Subagents'))
    assert.equal(reply, '🤖 Subagents:\n\n✓ prices\n   done · claude-opus-5-5 · 1m 15s · just now\n   “Found three stores with it.”')
  } finally {
    run.stop()
  }
})

const helperOf = (host, id, parent) => {
  const child = host.makeAgent(id, '/tmp/default-workspace')
  Object.assign(child.session.header, { origin: 'subagent', parentSession: parent })
  child.status = 'running'
  return child
}

const cardTexts = (calls, method) => calls.filter((call) => call.method === method && String(call.body.text).startsWith('🤖'))

test('a restart takes the old subagent card over, and a resumed helper comes back on it', async () => {
  const startedAt = Date.now() - 600_000
  const run = await start({}, {
    sessions: { 'session-9': { sessionId: 'session-9', chatId: 100, threadId: 7009 } },
    threads: { '100:7009': 'session-9' },
    agentCards: { '100:7009': { chatId: 100, threadId: 7009, messageId: 900, savedAt: startedAt + 120_000, entries: [{ id: 'child-9', parentId: 'session-9', depth: 1, label: 'friend-qr', model: 'claude-opus-5-5', startedAt }] } },
  })
  try {
    await wait(1700)
    const [taken] = cardTexts(run.telegram.calls, 'editMessageText')
    assert.equal(taken.body.message_id, 900)
    assert.equal(taken.body.text, '🤖 1 subagent · done, 1 interrupted · claude-opus-5-5\n⚠️ friend-qr · 2m 0s · interrupted')
    const child = helperOf(run.host, 'child-9', 'session-9')
    child.emit('subagent/start', { runId: 'run-9', provider: 'spawn', id: 'child-9', local: true })
    await wait(1700)
    assert.equal(cardTexts(run.telegram.calls, 'sendMessage').length, 0, 'no second card')
    assert.equal(cardTexts(run.telegram.calls, 'editMessageText').at(-1).body.text, '🤖 1 subagent · 1 running · claude-opus-5-5\n⏳ friend-qr · <1m')
    assert.equal((await run.readState()).agentCards['100:7009'].messageId, 900)
    child.status = 'idle'
    child.emit('subagent/end', { runId: 'run-9', provider: 'spawn', id: 'child-9', local: true, stopReason: 'completed' })
    await wait(1700)
    assert.deepEqual((await run.readState()).agentCards, {})
  } finally {
    run.stop()
  }
})

test('a turn the topic shows lists helpers already running, with how far they are', async () => {
  const run = await start()
  try {
    run.telegram.push({ message_thread_id: 1, text: 'hello' })
    await wait(250)
    const parent = run.host.live.get('session-1')
    parent.whenIdle = () => new Promise(() => {})
    const child = helperOf(run.host, 'child-t', 'session-1')
    run.host.services.sessionQuery.observeSession = async (id) => ({ projections: { values: id === 'session-1'
      ? { subagentCatalog: [{ id: 'child-t', name: 'friend-qr', createdAt: 1, mode: 'continuable' }] }
      : { todos: [{ content: 'read', status: 'completed' }, { content: 'compiling on the Mac', status: 'in_progress' }] } }, [Symbol.dispose]() {} })
    await wait(1700)
    assert.equal(cardTexts(run.telegram.calls, 'sendMessage').length, 0, 'the topic shows nothing yet')
    run.telegram.push({ message_thread_id: 7001, text: 'are they really running?' })
    await wait(1900)
    assert.equal(cardTexts(run.telegram.calls, 'sendMessage').at(-1).body.text, '🤖 1 subagent · 1 running · claude-opus-5-5\n⏳ friend-qr · <1m · 1/2 · compiling on the Mac')
    child.status = 'idle'
    child.emit('subagent/end', { runId: 'run-t', provider: 'spawn', id: 'child-t', local: true, stopReason: 'completed' })
    await wait(1700)
  } finally {
    run.stop()
  }
})

test('the subagent card keeps one named line per child however many times it runs', async () => {
  const run = await start()
  try {
    run.telegram.push({ message_thread_id: 1, text: 'hello' })
    await wait(250)
    const parent = run.host.live.get('session-1')
    parent.whenIdle = () => new Promise(() => {})
    const catalog = []
    run.host.services.sessionQuery.observeSession = async (id) => ({ projections: { values: id === 'session-1' ? { subagentCatalog: [...catalog] } : {} }, [Symbol.dispose]() {} })
    run.telegram.push({ message_thread_id: 7001, text: 'work on these' })
    await wait(250)
    const children = ['burrow', 'nx2a-mac', 'prices'].map((name, index) => {
      const child = run.host.makeAgent(`child-${index}`, '/tmp/default-workspace')
      child.session.header.parentSession = 'session-1'
      child.status = 'running'
      catalog.push({ id: `child-${index}`, name, label: `task ${index}`, createdAt: Date.now() + index, mode: 'continuable' })
      return child
    })
    children.forEach((child, index) => child.emit('subagent/start', { runId: `first-${index}`, provider: 'spawn', id: child.id, local: true }))
    await wait(300)
    children[0].emit('subagent/end', { runId: 'first-0', provider: 'spawn', id: 'child-0', local: true, stopReason: 'completed' })
    await wait(100)
    children[0].emit('subagent/start', { runId: 'second-0', provider: 'spawn', id: 'child-0', local: true })
    await wait(1700)
    const card = run.telegram.calls.filter((call) => (call.method === 'sendMessage' || call.method === 'editMessageText') && String(call.body.text).startsWith('🤖')).at(-1)
    assert.equal(card.body.text, '🤖 3 subagents · 3 running · claude-opus-5-5\n⏳ burrow · <1m\n⏳ nx2a-mac · <1m\n⏳ prices · <1m')
  } finally {
    run.stop()
  }
})

/** Stream one text block of the running turn, as DSH does before recording it. */
async function streamText(agent, text) {
  agent.emit('agent/assistant-stream', { agent, frame: { type: 'chunk', chunk: { type: 'block-start', blockType: 'text' } } })
  agent.emit('agent/assistant-stream', { agent, frame: { type: 'chunk', chunk: { type: 'text-delta', text } } })
  await wait(300)
}

/** Ids of the messages that ever showed `text` (as sent, Markdown-escaped). */
const carrying = (calls, text) => new Set(calls
  .filter((call) => (call.method === 'sendMessage' || call.method === 'editMessageText') && String(call.body.text).includes(text))
  .map((call) => (call.method === 'sendMessage' ? call.result?.message_id : call.body.message_id)))

test('the reply to a Telegram message sent into a running turn goes below that message', async () => {
  const run = await start()
  try {
    const agent = await runningTelegramTurn(run)
    agent.session.log = agent.session.events
    const placeholder = run.telegram.calls.filter((call) => call.method === 'sendMessage' && String(call.body.text).includes('Generating')).at(-1).result.message_id
    await streamText(agent, 'First answer.')
    agent.session.append('assistant/message', { turn: 2, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'First answer.' }] } })
    run.telegram.push({ message_thread_id: 7001, text: 'also check the reviews' })
    await wait(150)
    const interjection = reactions(run.telegram.calls).at(-1).body.message_id
    assert.ok(interjection > placeholder)
    // DSH takes the message at the next step; the answer so far stays above it.
    agent.session.append('user/message', { ...agent.steered[0] })
    await wait(100)
    await streamText(agent, 'Reviews are good.')
    agent.session.append('assistant/message', { turn: 2, step: 2, message: { role: 'assistant', content: [{ type: 'text', text: 'Reviews are good.' }] } })
    agent.session.append('turn/end', { turn: 2, reason: { kind: 'completed' } })
    await wait(300)
    const calls = run.telegram.calls
    const above = calls.filter((call) => call.method === 'editMessageText' && call.body.message_id === placeholder).map((call) => call.body.text)
    assert.match(above.at(-1), /First answer/u)
    assert.ok(!above.some((text) => text.includes('Reviews are good')), 'the reply to it is not written above it')
    const below = [...carrying(calls, 'Reviews are good')]
    assert.ok(below.length > 0 && below.every((id) => id > interjection), `reply in ${below} after ${interjection}`)
  } finally {
    run.stop()
  }
})

test('a Web message sent into a running turn shows at once, and the reply goes below it', async () => {
  const run = await start()
  try {
    const agent = await runningTelegramTurn(run)
    agent.session.log = agent.session.events
    const placeholder = run.telegram.calls.filter((call) => call.method === 'sendMessage' && String(call.body.text).includes('Generating')).at(-1).result.message_id
    await streamText(agent, 'Working on it.')
    agent.session.append('assistant/message', { turn: 2, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'Working on it.' }, { type: 'tool-call', id: 'c1', name: 'bash', input: {} }] } })
    const web = { id: 'web-2', role: 'user', content: [{ type: 'text', text: 'use the blue one' }], source: { kind: 'user', rpcId: 'rpc-web-2' } }
    agent.session.append('agent/inbox/spliced', { target: 'next-step', start: 0, inserted: [web] })
    await wait(100)
    const mirrored = run.telegram.calls.filter((call) => call.method === 'sendMessage' && String(call.body.text).includes('use the blue one'))
    assert.equal(mirrored.length, 1, 'shown when it was sent')
    assert.match(mirrored[0].body.text, /From Web/u)
    agent.session.append('user/message', web)
    await wait(100)
    assert.equal(run.telegram.calls.filter((call) => call.method === 'sendMessage' && String(call.body.text).includes('use the blue one')).length, 1, 'and only once')
    await streamText(agent, 'Switched to blue.')
    agent.session.append('assistant/message', { turn: 2, step: 2, message: { role: 'assistant', content: [{ type: 'text', text: 'Switched to blue.' }] } })
    agent.session.append('turn/end', { turn: 2, reason: { kind: 'completed' } })
    await wait(300)
    const calls = run.telegram.calls
    assert.ok(calls.some((call) => call.method === 'deleteMessage' && call.body.message_id === placeholder), 'the reply above held only narration, so it goes')
    const below = [...carrying(calls, 'Switched to blue')]
    assert.ok(below.length > 0 && below.every((id) => id > mirrored[0].result.message_id), `reply in ${below} after ${mirrored[0].result.message_id}`)
  } finally {
    run.stop()
  }
})

/** A scheduler stand-in remembering what it was handed. */
function withScheduler(emitted) {
  return ({ host }) => {
    host.services.cronJobs = { controller: () => ({ emit(event) { emitted.push(event); return { matched: ['job-1'] } } }) }
  }
}

const keyboardOf = (call) => call?.body?.reply_markup?.inline_keyboard ?? []
const answers = (calls) => calls.filter((call) => call.method === 'answerCallbackQuery')

test('action buttons go under the last part of a send and a press by the named user is emitted once', async () => {
  const emitted = []
  const run = await start({ allowedUsers: ['42', '43'] }, notifyState, withScheduler(emitted))
  try {
    const agent = run.host.makeAgent('session-notify', '/tmp/default-workspace')
    const result = await run.host.provided.telegramTopics.send({
      to: 7100,
      text: 'New device: code 4821',
      actions: { buttons: [{ id: 'yes', label: '一样' }, { id: 'no', label: '不一样' }], event: 'notify.answer', data: { confirm: 'abcd1234' }, users: ['42'], expires: new Date(Date.now() + 60_000).toISOString() },
    })
    const message = sent(run.telegram.calls, 7100).find((call) => call.body.text.includes('4821'))
    const keys = keyboardOf(message).flat()
    assert.deepEqual(keys.map((key) => key.text), ['一样', '不一样'])
    assert.deepEqual(keys.map((key) => key.callback_data), [`x:${result.actions}:0`, `x:${result.actions}:1`])
    const messageId = result.messageIds.at(-1)
    const stored = JSON.parse(await readFile(join(STATUS_DIR, 'actions.json'), 'utf8')).entries[result.actions]
    assert.equal(stored.messageId, messageId)

    run.telegram.pushCallback(7100, keys[0].callback_data, messageId, { id: 43, first_name: 'Ben' })
    await wait(150)
    assert.equal(emitted.length, 0, 'someone else cannot answer')
    assert.match(answers(run.telegram.calls).at(-1).body.text, /Only the person/)

    run.telegram.pushCallback(7100, keys[1].callback_data, messageId, { id: 42, first_name: 'Ana' })
    await wait(150)
    assert.equal(emitted.length, 1)
    assert.equal(emitted[0].channel, 'notify.answer')
    assert.equal(emitted[0].data.confirm, 'abcd1234')
    assert.equal(emitted[0].data.action, 'no')
    assert.equal(emitted[0].data.label, '不一样')
    assert.deepEqual([emitted[0].data.by.channel, emitted[0].data.by.id, emitted[0].data.by.name], ['telegram', '42', 'Ana'])
    assert.equal(emitted[0].data.message.messageId, messageId)
    const edit = run.telegram.calls.filter((call) => call.method === 'editMessageReplyMarkup').at(-1)
    assert.equal(edit.body.message_id, messageId)
    assert.deepEqual(keyboardOf(edit).flat().map((key) => key.text), ['✓ 不一样 · Ana'])

    run.telegram.pushCallback(7100, keys[0].callback_data, messageId, { id: 42, first_name: 'Ana' })
    await wait(150)
    assert.equal(emitted.length, 1, 'a settled set takes no second press')
    assert.equal(answers(run.telegram.calls).at(-1).body.text, '✓ 不一样 · Ana')
    assert.equal(agent.injected[0].content[0].text, 'New device: code 4821\n[Buttons: 一样 · 不一样]', 'the bound session sees which buttons went out')
  } finally {
    run.stop()
  }
})

test('an expired set only shows that it expired, and a set needs a valid event and text', async () => {
  const emitted = []
  const run = await start({}, notifyState, withScheduler(emitted))
  try {
    run.host.makeAgent('session-notify', '/tmp/default-workspace')
    const result = await run.host.provided.telegramTopics.send({
      to: 7100, text: 'Approve?', actions: { buttons: [{ id: 'yes', label: 'Yes' }], event: 'files.pairing', expires: '2020-01-01T00:00:00Z' },
    })
    run.telegram.pushCallback(7100, `x:${result.actions}:0`, result.messageIds.at(-1))
    await wait(150)
    assert.equal(emitted.length, 0)
    const edit = run.telegram.calls.filter((call) => call.method === 'editMessageReplyMarkup').at(-1)
    assert.deepEqual(keyboardOf(edit).flat().map((key) => key.text), ['⌛ Expired'])
    await assert.rejects(run.host.provided.telegramTopics.send({ to: 7100, text: 'x', actions: { buttons: [{ id: 'yes', label: 'Yes' }], event: 'not a channel' } }),
      (error) => /not a channel name/.test(error.message) && error.retryable === false)
    await assert.rejects(run.host.provided.telegramTopics.send({ to: 7100, text: 'x', actions: { buttons: [], event: 'a.b' } }), /1 to 8 buttons/)
    await assert.rejects(run.host.provided.telegramTopics.send({ to: 7100, files: [], text: ' ', actions: { buttons: [{ id: 'y', label: 'Y' }], event: 'a.b' } }), /Nothing to send/)
  } finally {
    run.stop()
  }
})

test('a press with no scheduler running decides nothing and can be repeated', async () => {
  const run = await start({}, notifyState)
  try {
    run.host.makeAgent('session-notify', '/tmp/default-workspace')
    const result = await run.host.provided.telegramTopics.send({ to: 7100, text: 'Approve?', actions: { buttons: [{ id: 'yes', label: 'Yes' }], event: 'a.b' } })
    run.telegram.pushCallback(7100, `x:${result.actions}:0`, result.messageIds.at(-1))
    await wait(150)
    assert.match(answers(run.telegram.calls).at(-1).body.text, /scheduler is not running/)
    const stored = JSON.parse(await readFile(join(STATUS_DIR, 'actions.json'), 'utf8')).entries[result.actions]
    assert.equal(stored.settled, undefined)
  } finally {
    run.stop()
  }
})


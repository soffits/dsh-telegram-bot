import './setup-home.js'
import assert from 'node:assert/strict'
import test from 'node:test'
import { admitText, promptRequestId } from '../src/admission.js'
import { createUpdateAdmission } from '../src/update-ledger.js'

test('update ledger persists offsets and never handles the same update twice', async () => {
  const state = { updateLedger: {}, updateOffset: 0 }
  const handled = []
  let writes = 0
  const admission = createUpdateAdmission({
    getState: () => state,
    persist: async () => { writes += 1 },
    handle: async (update) => { handled.push(update.update_id) },
  })
  await admission.accept({ update_id: 10 })
  await admission.accept({ update_id: 10 })
  await admission.accept({ update_id: 9 })
  await admission.accept({ update_id: 11 })
  await admission.idle()
  assert.deepEqual(handled, [10, 11])
  assert.equal(state.updateOffset, 12)
  assert.equal(state.updateLedger['10'], 'done')
  assert.ok(writes >= 2)
})

test('a slow lane does not hold up another, and each lane keeps its order', async () => {
  const state = { updateLedger: {}, updateOffset: 0 }
  const handled = []
  let release
  const held = new Promise((resolve) => { release = resolve })
  const admission = createUpdateAdmission({
    getState: () => state,
    persist: async () => {},
    laneOf: (update) => update.lane,
    handle: async (update) => {
      if (update.update_id === 1) await held
      handled.push(update.update_id)
    },
  })
  await admission.accept({ update_id: 1, lane: 'a' })
  await admission.accept({ update_id: 2, lane: 'a' })
  await admission.accept({ update_id: 3, lane: 'b' })
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(handled, [3])
  assert.equal(state.updateOffset, 4)
  release()
  await admission.idle()
  assert.deepEqual(handled, [3, 1, 2])
})

test('a restart replays what had no side effects yet and never what had', async () => {
  const state = { updateLedger: {}, updateOffset: 0 }
  const stopping = new AbortController()
  const first = createUpdateAdmission({
    getState: () => state,
    persist: async () => {},
    laneOf: (update) => update.lane,
    handle: async (update, signal, commit) => {
      if (update.lane === 'acting') await commit()
      await new Promise((resolve) => signal.addEventListener('abort', resolve))
      if (update.lane === 'loading') await commit()
    },
  })
  await first.accept({ update_id: 20, lane: 'acting' }, stopping.signal)
  await first.accept({ update_id: 21, lane: 'loading' }, stopping.signal)
  await first.accept({ update_id: 22, lane: 'loading' }, stopping.signal)
  await new Promise((resolve) => setImmediate(resolve))
  const crashed = structuredClone(state)
  stopping.abort()
  await first.idle()
  assert.equal(state.updateLedger['21'].update_id, 21)
  assert.equal(state.updateLedger['22'].update_id, 22)

  const handled = []
  const errors = []
  const second = createUpdateAdmission({
    getState: () => crashed,
    persist: async () => {},
    handle: async (update) => { handled.push(update.update_id) },
    onError: (error, update) => { errors.push(update.update_id) },
  })
  await second.recover()
  await second.accept({ update_id: 20 })
  await second.idle()
  assert.deepEqual(handled, [21, 22])
  assert.deepEqual(errors, [20])
  assert.equal(crashed.updateLedger['20'], 'uncertain')
})

test('native prompt admission uses a stable request id and queue mode', async () => {
  let captured
  const controller = {
    prompt(request, signal) {
      captured = { request, signal }
      return Promise.resolve({ accepted: true })
    },
  }
  const ctx = { get: (name) => name === 'sessionController' ? controller : undefined }
  const signal = new AbortController().signal
  const result = admitText(ctx, { sessionId: 'session-1', chatId: 99, messageId: 42, text: 'hello' }, signal)
  await result
  assert.equal(promptRequestId(99, 42), 'telegram:99:42')
  assert.equal(captured.request.sessionId, 'session-1')
  assert.equal(captured.request.requestId, 'telegram:99:42')
  assert.equal(captured.request.mode, 'queue')
  assert.deepEqual(captured.request.content, [{ type: 'text', text: 'hello' }])
})

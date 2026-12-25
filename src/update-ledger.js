/**
 * Accept Telegram updates into a durable inbox and handle them in lanes: one
 * lane in order, lanes side by side. An accepted update is kept whole until
 * `commit` says its side effects start, so a restart before that runs it
 * again; after that it is never replayed.
 */
export function createUpdateAdmission({ getState, persist, handle, laneOf = () => '', onError = () => {} }) {
  const lanes = new Map()

  const ledger = () => (getState().updateLedger ??= {})

  async function report(error, update) {
    try {
      await onError(error, update)
    } catch {
      // Error reporting must never replay the update.
    }
  }

  async function settle(key, outcome) {
    const entries = ledger()
    entries[key] = outcome
    const settled = Object.keys(entries)
      .filter((id) => entries[id] === 'done' || entries[id] === 'uncertain')
      .sort((a, b) => Number(b) - Number(a))
    for (const old of settled.slice(256)) delete entries[old]
    await persist()
  }

  async function run(update, signal) {
    if (signal?.aborted) return
    const key = String(update.update_id)
    let committed = false
    const commit = async () => {
      signal?.throwIfAborted()
      if (committed) return
      committed = true
      ledger()[key] = 'pending'
      await persist()
    }
    let failure
    try {
      await handle(update, signal, commit)
    } catch (error) {
      failure = error
    }
    if (!committed && signal?.aborted) return
    await settle(key, failure === undefined ? 'done' : 'uncertain')
    if (failure !== undefined) await report(failure, update)
  }

  function enqueue(update, signal) {
    const lane = laneOf(update)
    const tail = (lanes.get(lane) ?? Promise.resolve())
      .then(() => run(update, signal))
      .catch((error) => report(error, update))
      .then(() => {
        if (lanes.get(lane) === tail) lanes.delete(lane)
      })
    lanes.set(lane, tail)
  }

  return {
    async recover(signal) {
      const entries = ledger()
      for (const key of Object.keys(entries).sort((a, b) => Number(a) - Number(b))) {
        const entry = entries[key]
        if (entry === 'done' || entry === 'uncertain') continue
        const state = getState()
        state.updateOffset = Math.max(state.updateOffset ?? 0, Number(key) + 1)
        if (entry === 'pending') {
          await settle(key, 'uncertain')
          await report(new Error(`Update ${key} has an uncertain outcome; refusing to replay`), { update_id: Number(key) })
        } else {
          enqueue(entry, signal)
        }
      }
    },
    async accept(update, signal) {
      if (!Number.isSafeInteger(update?.update_id)) return
      const state = getState()
      state.updateOffset ??= 0
      const key = String(update.update_id)
      if (ledger()[key] !== undefined || update.update_id < state.updateOffset) return
      ledger()[key] = update
      state.updateOffset = update.update_id + 1
      await persist()
      enqueue(update, signal)
    },
    async idle() {
      while (lanes.size > 0) await Promise.all(lanes.values())
    },
  }
}

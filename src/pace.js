/**
 * Outbound pacing per chat. Telegram asks for about one message a second in a
 * chat and tolerates short bursts; going far beyond that for long earns a
 * flood control of an hour or more, during which the chat gets nothing.
 */
const BURST = 10
const INTERVAL_MS = 1000
const MAX_INTERVAL_MS = 5000
const HISTORY_MS = 10 * 60 * 1000

/**
 * A token bucket per chat that also counts what was called lately.
 * @param options - `now` and `sleep`, replaced by tests.
 */
export function createPacer({ now = Date.now, sleep }) {
  const chats = new Map()

  function stateOf(chatId) {
    const key = String(chatId)
    let state = chats.get(key)
    if (state === undefined) {
      state = { tokens: BURST, capacity: BURST, intervalMs: INTERVAL_MS, updatedAt: now(), tail: Promise.resolve(), successes: 0, calls: [] }
      chats.set(key, state)
    }
    return state
  }

  function refill(state) {
    const at = now()
    state.tokens = Math.min(state.capacity, state.tokens + (at - state.updatedAt) / state.intervalMs)
    state.updatedAt = at
  }

  function count(state, method) {
    const since = now() - HISTORY_MS
    state.calls = state.calls.filter((call) => call.at > since)
    state.calls.push({ at: now(), method })
  }

  return {
    /** Wait for this chat's turn to make one call. */
    async pace(chatId, method, signal) {
      const state = stateOf(chatId)
      const previous = state.tail
      let release
      state.tail = new Promise((resolve) => { release = resolve })
      await previous
      try {
        refill(state)
        if (state.tokens < 1) {
          await sleep(Math.ceil((1 - state.tokens) * state.intervalMs), signal)
          refill(state)
        }
        state.tokens -= 1
        count(state, method)
      } finally {
        release()
      }
    },
    /** Whether a call could go now and still leave one for a message. */
    hasRoom(chatId) {
      const state = stateOf(chatId)
      refill(state)
      return state.tokens >= 2
    },
    /** Telegram refused a call: slow this chat down. */
    slow(chatId, retryAfter) {
      const state = stateOf(chatId)
      state.tokens = 0
      state.updatedAt = now()
      state.intervalMs = Math.min(MAX_INTERVAL_MS, Math.max(INTERVAL_MS, Math.ceil((retryAfter ?? 1) * 1000)))
      state.capacity = 2
      state.successes = 0
    },
    /** A call went through: recover step by step. */
    succeeded(chatId) {
      const state = stateOf(chatId)
      if (state.intervalMs <= INTERVAL_MS && state.capacity >= BURST) return
      state.successes += 1
      if (state.successes < 2) return
      state.successes = 0
      state.intervalMs = Math.max(INTERVAL_MS, Math.floor(state.intervalMs / 2))
      state.capacity = Math.min(BURST, state.capacity + 2)
    },
    /** How many calls of each method this chat got in the last ten minutes. */
    recent(chatId) {
      const since = now() - HISTORY_MS
      const totals = {}
      for (const call of stateOf(chatId).calls) {
        if (call.at > since) totals[call.method] = (totals[call.method] ?? 0) + 1
      }
      return totals
    },
  }
}

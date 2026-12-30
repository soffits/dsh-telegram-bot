/** Durable Telegram state file. */
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { STATUS_DIR } from './constants.js'

/** Durable Telegram chat → DSH session mapping. */
const STATE_PATH = join(STATUS_DIR, 'state.json')

/**
 * Drop the model copies older versions kept on session records. The session
 * itself records its model; a copy here went stale and was read back as truth.
 * @param sessions - session records by id.
 * @returns the records without `provider`, `model` and `effort`.
 */
function withoutModelCopies(sessions) {
  return Object.fromEntries(Object.entries(sessions).map(([id, record]) => {
    if (record === null || typeof record !== 'object') return [id, record]
    const { provider: _provider, model: _model, effort: _effort, ...rest } = record
    return [id, rest]
  }))
}

/**
 * Read the chat/session mapping. A missing or malformed file starts empty.
 * @returns the mapping document.
 */
async function loadState() {
  try {
    const parsed = JSON.parse(await readFile(STATE_PATH, 'utf8'))
    if (parsed !== null && typeof parsed === 'object') {
      return {
        version: 2,
        sessions: parsed.sessions !== null && typeof parsed.sessions === 'object' ? withoutModelCopies(parsed.sessions) : {},
        threads: parsed.threads !== null && typeof parsed.threads === 'object' ? parsed.threads : {},
        updateLedger: parsed.updateLedger !== null && typeof parsed.updateLedger === 'object' && !Array.isArray(parsed.updateLedger) ? parsed.updateLedger : {},
        updateOffset: Number.isSafeInteger(parsed.updateOffset) && parsed.updateOffset >= 0 ? parsed.updateOffset : 0,
        topicNames: parsed.topicNames !== null && typeof parsed.topicNames === 'object' && !Array.isArray(parsed.topicNames) ? parsed.topicNames : {},
        chatNames: parsed.chatNames !== null && typeof parsed.chatNames === 'object' && !Array.isArray(parsed.chatNames) ? parsed.chatNames : {},
        directChats: parsed.directChats !== null && typeof parsed.directChats === 'object' && !Array.isArray(parsed.directChats) ? parsed.directChats : {},
        directTopics: parsed.directTopics !== null && typeof parsed.directTopics === 'object' && !Array.isArray(parsed.directTopics) ? parsed.directTopics : {},
        goalPanels: parsed.goalPanels !== null && typeof parsed.goalPanels === 'object' && !Array.isArray(parsed.goalPanels) ? parsed.goalPanels : (parsed.goalPins !== null && typeof parsed.goalPins === 'object' && !Array.isArray(parsed.goalPins) ? parsed.goalPins : {}),
        migrations: parsed.migrations !== null && typeof parsed.migrations === 'object' && !Array.isArray(parsed.migrations) ? parsed.migrations : {},
        goalOrigins: parsed.goalOrigins !== null && typeof parsed.goalOrigins === 'object' && !Array.isArray(parsed.goalOrigins) ? parsed.goalOrigins : {},
        agentCards: parsed.agentCards !== null && typeof parsed.agentCards === 'object' && !Array.isArray(parsed.agentCards) ? parsed.agentCards : {},
        shortcutTopics: parsed.shortcutTopics !== null && typeof parsed.shortcutTopics === 'object' && !Array.isArray(parsed.shortcutTopics) ? parsed.shortcutTopics : {},
        shortcutMenus: Array.isArray(parsed.shortcutMenus) ? parsed.shortcutMenus : [],
        lastAnswers: parsed.lastAnswers !== null && typeof parsed.lastAnswers === 'object' && !Array.isArray(parsed.lastAnswers) ? parsed.lastAnswers : {},
        formerTopics: parsed.formerTopics !== null && typeof parsed.formerTopics === 'object' && !Array.isArray(parsed.formerTopics) ? parsed.formerTopics : {},
      }
    }
  } catch {
    // Missing or corrupt state is nonfatal; the next session creates a mapping.
  }
  return { version: 2, sessions: {}, threads: {}, updateLedger: {}, updateOffset: 0, topicNames: {}, chatNames: {}, directChats: {}, directTopics: {}, goalPanels: {}, goalOrigins: {}, migrations: {}, agentCards: {}, formerTopics: {}, shortcutTopics: {}, shortcutMenus: [], lastAnswers: {} }
}

export { STATE_PATH, loadState }

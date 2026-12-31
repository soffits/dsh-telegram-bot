/**
 * Words a chat can send with one tap (`chatShortcuts`): a button under the
 * message box, a command in that chat's own menu, or both. Either way the
 * session gets the word itself, as if the person had typed it.
 */
import { readLive } from '@soffits/dsh-plugin-sdk/channel'
import { normalizeCommand } from './formatting.js'

/** @returns the shortcuts configured for this chat. */
export function shortcutsOf(config, chatId) {
  const entries = readLive(config.chatShortcuts, {})[String(chatId)]
  return Array.isArray(entries) ? entries.filter((entry) => entry.text.trim().length > 0) : []
}

/** @returns ids of the chats that have shortcuts. */
export function chatsWithShortcuts(config) {
  return Object.keys(readLive(config.chatShortcuts, {})).filter((chatId) => shortcutsOf(config, chatId).length > 0)
}

/** @returns the menu entries of these shortcuts. */
export function shortcutCommands(shortcuts) {
  return shortcuts
    .filter((entry) => entry.command.length > 0)
    .map((entry) => ({ command: entry.command, description: entry.description || entry.text }))
}

/** @returns the shortcut this message uses, by its command or its whole text. */
export function shortcutFor(shortcuts, text) {
  if (typeof text !== 'string') return undefined
  const said = normalizeCommand(text)
  return shortcuts.find((entry) => (entry.command.length > 0 && said === `/${entry.command}`) || said === entry.text.trim().toLowerCase())
}

/**
 * The person can fold the buttons away, and an icon in the message box opens
 * them again. Not `one_time_keyboard`: Telegram for iOS drops that icon after
 * the first press.
 * @returns the reply keyboard for these shortcuts, or undefined when none has a button.
 */
export function shortcutKeyboard(shortcuts) {
  const buttons = shortcuts.filter((entry) => entry.button).map((entry) => ({ text: entry.text.trim() }))
  return buttons.length === 0 ? undefined : { keyboard: [buttons], resize_keyboard: true }
}

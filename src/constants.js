/** Shared constants and Telegram command menus. */
import { homedir } from 'node:os'
import { join } from 'node:path'

/** Default credential reference holding the bot token. */
export const DEFAULT_TOKEN_REF = 'TELEGRAM_BOT_TOKEN'
/** Long-poll timeout requested from Telegram, in seconds. */
export const POLL_TIMEOUT_SECONDS = 25
/** Pause after a failed poll before trying again, in milliseconds. */
export const RETRY_DELAY_MS = 3000
/** Coalesce a settings write and a token write into one restart. */
export const RESTART_DEBOUNCE_MS = 300
/**
 * Forwarding several messages delivers one update per message. Forwards that
 * arrive in the same topic within this window become a single prompt.
 */
export const FORWARD_BATCH_MS = 1200
/** How long a session that left its topic (/new) may still report back there. */
export const FORMER_TOPIC_MS = 7 * 24 * 60 * 60_000

/** Loader row id and settings namespace; the npm package name is @soffits/dsh-telegram-bot. */
export const name = 'telegram-bot'

/**
 * Source kind of the copy a topic send leaves in the bound session; the
 * client draws these as posts on the assistant's side.
 */
export const POST_SOURCE_KIND = 'telegram-post'

/** Command menu shown by Telegram clients while the user types `/`. */
const BOT_COMMANDS = [
  { command: 'start', description: 'Start the bot and show help' },
  { command: 'help', description: 'List commands' },
  { command: 'stop', description: 'Stop the current task' },
  { command: 'clear', description: 'Clear queued Telegram messages' },
  { command: 'status', description: 'Bot and session status' },
  { command: 'sessions', description: 'Browse workspaces and sessions' },
  { command: 'new', description: 'Start a new session in this topic' },
  { command: 'workspace', description: 'Switch this topic to another workspace' },
  { command: 'current', description: 'Show the topic session' },
  { command: 'menu', description: 'Show the model and session controls' },
  { command: 'rename', description: 'Rename this Telegram topic' },
  { command: 'topic', description: 'Manage topics: delete, wipe' },
  { command: 'fork', description: 'Fork this session into a new topic' },
  { command: 'last', description: 'Show the latest assistant messages' },
  { command: 'agents', description: 'List running and recent subagents' },
  { command: 'goal', description: 'Goal: /goal <objective>, edit, pause, resume, clear' },
  { command: 'restart', description: 'Restart the Telegram bot runtime' },
  { command: 'id', description: 'Show user and chat ids' },
  { command: 'ping', description: 'Check connectivity' },
]

/** Russian command menu for clients with language_code=ru. */
const BOT_COMMANDS_RU = [
  { command: 'start', description: 'Запустить бота и показать справку' },
  { command: 'help', description: 'Список команд' },
  { command: 'stop', description: 'Остановить текущую задачу' },
  { command: 'clear', description: 'Очистить очередь сообщений' },
  { command: 'status', description: 'Статус бота и сессии' },
  { command: 'sessions', description: 'Выбрать workspace и сессию' },
  { command: 'new', description: 'Новая сессия в этом топике' },
  { command: 'workspace', description: 'Сменить workspace этого топика' },
  { command: 'current', description: 'Показать сессию этого топика' },
  { command: 'menu', description: 'Показать меню модели и сессии' },
  { command: 'rename', description: 'Переименовать Telegram-топик' },
  { command: 'topic', description: 'Управление топиками: delete, wipe' },
  { command: 'fork', description: 'Форкнуть сессию в новый topic' },
  { command: 'last', description: 'Показать последние ответы ассистента' },
  { command: 'agents', description: 'Работающие и недавние субагенты' },
  { command: 'goal', description: 'Цель: /goal <цель>, edit, pause, resume, clear' },
  { command: 'restart', description: 'Перезапустить Telegram-бота' },
  { command: 'id', description: 'Показать user id и chat id' },
  { command: 'ping', description: 'Проверить связь' },
]

/** Chinese command menu for clients with language_code=zh. */
const BOT_COMMANDS_ZH = [
  { command: 'start', description: '启动机器人并显示帮助' },
  { command: 'help', description: '查看命令列表' },
  { command: 'stop', description: '停止当前任务' },
  { command: 'clear', description: '清空排队的 Telegram 消息' },
  { command: 'status', description: '机器人和会话状态' },
  { command: 'sessions', description: '浏览工作区和会话' },
  { command: 'new', description: '在此主题开始新会话' },
  { command: 'workspace', description: '把此主题切换到其他工作区' },
  { command: 'current', description: '显示此主题的会话' },
  { command: 'menu', description: '显示模型和会话控制' },
  { command: 'rename', description: '重命名此 Telegram 主题' },
  { command: 'topic', description: '管理主题：delete、wipe' },
  { command: 'fork', description: '把此会话分叉到新主题' },
  { command: 'last', description: '显示最新的助手消息' },
  { command: 'agents', description: '列出运行中和最近的子代理' },
  { command: 'goal', description: '目标：/goal <目标>、edit、pause、resume、clear' },
  { command: 'restart', description: '重启 Telegram 机器人运行时' },
  { command: 'id', description: '显示 user id 和 chat id' },
  { command: 'ping', description: '检查连通性' },
]

/** Bound one Telegram message body to stay under the 4096-character API limit. */
const MAX_TELEGRAM_TEXT = 3800
/** Host-local diagnostics directory; no secrets are written here. */
const STATUS_DIR = join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'telegram')
/** File spool of sends from outside the Host process (`dsh-telegram-send`, jobs). */
const OUTBOX_DIR = join(STATUS_DIR, 'outbox')


export {
  BOT_COMMANDS,
  BOT_COMMANDS_RU,
  BOT_COMMANDS_ZH,
  MAX_TELEGRAM_TEXT,
  OUTBOX_DIR,
  STATUS_DIR,
}

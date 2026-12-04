/**
 * dsh-groupchat — pure helpers. Nothing here touches the host context, so
 * every function is safe to call from any module and trivial to test.
 */

import {
  CREATE_MEMBER_COMMAND,
  HUMAN_NAMES,
  SUPERVISOR_ALIASES,
} from './constants.js'

/**
 * Default display name for a session we have never nicknamed.
 *
 * Derived from the id WITHOUT its `session-` prefix: every id DSH mints
 * carries that prefix, so slicing from the front of the raw id labelled
 * every session `会话-sessio` — the same name on several rows of one
 * roster, and @ with nothing to tell them apart. Skip the shared prefix,
 * use the uuid's own head.
 */
export function defaultNick(sessionId) {
  const id = String(sessionId)
  const tail = id.startsWith('session-') ? id.slice('session-'.length) : id
  return `会话-${tail.slice(0, 6)}`
}

/** Basename of a path (trailing separators trimmed); '' when unusable. */
export function baseNameOf(path) {
  if (typeof path !== 'string' || path === '') return ''
  const trimmed = path.replace(/[\\/]+$/, '')
  return trimmed.split(/[\\/]/).pop() ?? ''
}

/** Case-insensitive path equality with forward slashes, no trailing separator. */
export function samePath(a, b) {
  const norm = p => String(p).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
  return norm(a) === norm(b)
}

/**
 * Truncate by CODE POINT, never by UTF-16 code unit: an emoji straddling the
 * cap would otherwise be cut in half, and the lone half surrogate makes the
 * whole model request fail with 400 INVALID_REQUEST (it is invalid Unicode,
 * and the message stays in the member's history for good).
 */
export function clip(text, cap) {
  const points = [...text]
  return points.length > cap ? `${points.slice(0, cap).join('')}…` : text
}

/**
 * Parse `@nick` mentions out of message text.
 *
 * A nick may contain SPACES — a session titled "Sum of 1 and 1" carries that
 * title as its nick — so a whitespace-delimited token cannot be the unit:
 * `@Sum of 1 and 1` would parse as `Sum`, which resolves to nobody and the @
 * silently does nothing.
 *
 * The unit is therefore the LONGEST known nick that starts here, which is why
 * the caller has to hand over the group's roster: only the roster knows where
 * a name ends. When nothing matches we fall back to the old
 * whitespace-delimited token, because that is what carries the reserved
 * commands (`@创建成员`, `@创建群管理`) and names this group does not own.
 */
export function parseMentions(text, nicks = []) {
  const src = String(text)
  // Longest first, so a nick that is a prefix of another never wins.
  const known = [...new Set(nicks)]
    .filter(nick => typeof nick === 'string' && nick !== '')
    .sort((a, b) => b.length - a.length)
  const found = []
  let cursor = 0
  while (cursor < src.length) {
    const at = src.indexOf('@', cursor)
    if (at === -1) break
    const rest = src.slice(at + 1)
    let hit = null
    for (const nick of known) {
      if (rest.startsWith(nick)) { hit = nick; break }
    }
    if (hit === null) {
      const token = rest.match(/^([^\s@，,。；;：:]{1,32})/)
      hit = token === null ? null : token[1]
    }
    if (hit === null) { cursor = at + 1; continue }
    if (!found.includes(hit)) found.push(hit)
    cursor = at + 1 + hit.length
  }
  return found
}

/**
 * Compare dotted numeric versions. Returns >0 when `a` is NEWER than `b`,
 * <0 when older, 0 when equal or either side is unparseable — an unknown
 * version must never fake an update prompt.
 */
export function compareVersions(a, b) {
  const parse = v => String(v ?? '')
    .split('-')[0]
    .split('.')
    .map(part => Number.parseInt(part, 10))
  const left = parse(a)
  const right = parse(b)
  if (left.length === 0 || right.length === 0) return 0
  if (left.some(n => !Number.isFinite(n)) || right.some(n => !Number.isFinite(n))) return 0
  const len = Math.max(left.length, right.length)
  for (let i = 0; i < len; i++) {
    const diff = (left[i] ?? 0) - (right[i] ?? 0)
    if (diff !== 0) return diff
  }
  return 0
}

/**
 * Coerce a message body to a real string, refusing the two values that
 * `String()` would otherwise turn into literal content.
 *
 * `String(undefined)` is the string "undefined", not "". An agent that calls
 * `groupchat_post` without a body (or with `message: null`) therefore posted
 * a group message whose text was the word `undefined` — visible to everyone
 * and impossible to explain to the user. A defensively-written `String()`
 * made that case LOOK handled while actually manufacturing garbage, so the
 * nullish check has to happen first.
 */
export function bodyText(value) {
  if (value === undefined || value === null) return ''
  return typeof value === 'string' ? value : String(value)
}

/**
 * Names no member may hold: the human's own, the `创建成员` command, and
 * every spelling of the manager. One list, because a name reserved in one
 * tool but not another is a name that eventually gets taken.
 */
export function isReservedName(name) {
  return HUMAN_NAMES.includes(name)
    || name === CREATE_MEMBER_COMMAND
    || SUPERVISOR_ALIASES.has(name)
}

/** One-line ticket state, used by the panel and by tool replies. */
export function ticketStateLabel(ticket) {
  if (ticket.kind === 'chat') return '闲聊'
  if (ticket.kind === 'auto') return '已放行'
  if (ticket.status === 'approved') return '已认可'
  if (ticket.status === 'awaiting') return '待用户认可'
  if (ticket.status === 'closed') return '无需处理'
  return '待转化'
}

/** Reject after `ms`; the wrapped promise keeps running, its result is dropped. */
export function withTimeout(promise, ms) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timeout')), ms)
    Promise.resolve(promise).then(
      value => { clearTimeout(timer); resolve(value) },
      error => { clearTimeout(timer); reject(error) },
    )
  })
}

/** Split a tool argument that is documented as "one item per line". */
export function linesOf(value) {
  return (Array.isArray(value) ? value : String(value ?? '').split(/\r?\n/))
    .map(item => (typeof item === 'string' ? item.trim() : ''))
    .filter(item => item !== '')
}

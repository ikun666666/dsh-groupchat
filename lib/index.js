/**
 * dsh-groupchat — host half.
 *
 * One group per project (cwd basename). Membership = "the session's agent loop
 * is RUNNING right now" and nothing else: `agent/status` transitions move
 * sessions in and out, so a stopped session simply leaves the group.
 *
 * Message flow: any message (human via the web tab, agent via groupchat_post)
 *   is injected into every CURRENTLY ONLINE member's next step boundary via
 *   agent.inject() (queued, no wake) — as a truncated preview plus a hint, so
 *   two members chatting never flood a third member's context; the full text
 *   stays behind groupchat_read. A member whose nick the message @s gets the
 *   addressed variant ("… @你:", "群聊有人@你"). Offline sessions are not
 *   members and receive nothing.
 *
 * The human's @ (posting as「用户」from the web tab) both wakes and creates:
 *   it delivers the message to an offline-but-known session via
 *   agent.followup() (next-turn + wake); that session comes online,
 *   auto-joins its project group, and sees the message in its very first
 *   turn. The reserved mention `@创建成员` (picked from the @-popup, rest of
 *   the message is normal prose) creates ONE new member session in the
 *   group's project directory — unnamed, told to name itself via
 *   groupchat_nick. An AGENT's @ is a plain mention — online members get the
 *   addressed marker, offline ones stay asleep (wakes and creations cost
 *   tokens, and agents doing either invites @ storms). Mentions only resolve
 *   within the same project — groups stay project-isolated.
 *
 * Everything lives in process memory: groups, messages (capped), and the
 * known-sessions table (mention candidates, including offline ones) all
 * vanish when DSH restarts.
 *
 * ── Layout ────────────────────────────────────────────────────────────────
 * This file is the composition root and nothing else: it builds the shared
 * `core` (state + module registry), wires host events to it, and registers the
 * route. The behaviour lives in lib/host/:
 *
 *   constants.js  every cap, reserved name and fixed string
 *   util.js       pure helpers (mentions, clipping, versions, paths)
 *   prompt.js     the supervisor's operating manual
 *   events.js     the SSE stream behind /groupchat?events=1
 *   update.js     "is a newer version published?" / "what is on disk?"
 *   model.js      the new-member model pick + catalog
 *   store.js      groups, known sessions, renames, system lines
 *   tickets.js    requirement tickets, the judge, and the two gates
 *   sessions.js   membership, session creation, waking people up
 *   post.js       the one message path and its three rules
 *   tools.js      the six agent tools
 *   route.js      the HTTP payload and the human-only actions
 *
 * Modules reach each other through `core.<module>` at CALL time, never at
 * creation time — which is what lets `post` use `sessions` while `sessions`
 * uses `post`, without an import cycle.
 */

import { createEvents } from './host/events.js'
import { createModelPicker } from './host/model.js'
import { createPosting } from './host/post.js'
import { createRoute } from './host/route.js'
import { createSessions } from './host/sessions.js'
import { createStore } from './host/store.js'
import { createTickets } from './host/tickets.js'
import { createTools } from './host/tools.js'
import { createUpdateChecker } from './host/update.js'
import { CURRENT_VERSION, ROUTE_PATH } from './host/constants.js'
import { ticketStateLabel } from './host/util.js'

export { ROUTE_PATH, CURRENT_VERSION }

export const inject = ['webServer', 'tools', 'agents', 'llm', 'workspaceRegistry', 'workspaceController', 'sessionTitle', 'sessionQuery', 'agentDefaultModel', 'agentPresets', 'sessionController']

/**
 * Live activation bookkeeping, one entry per process — the module instance
 * outlives every enable/disable cycle, so this is where the previous
 * activation leaves its mark. `webServer.register` stores routes in a
 * service-level Map, NOT in the calling fiber, and hands back a disposer; drop
 * that disposer (as an early version did) and disabling the plugin tears down
 * its tools and listeners while /groupchat stays in the table forever, so the
 * next enable dies on "duplicate exact route". Holding both the disposer and
 * the owning fiber lets the next activation tell those two cases apart.
 */
let live = null

/** Cordis fiber state for a disposed fiber (const enum mirrored — no runtime object). */
const FIBER_DISPOSED = 4

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx - host root context.
 */
export function apply(ctx) {
  // Re-activation in the same process: either a previous fiber is still alive
  // (enable pressed twice — keep the live one, activating again would
  // duplicate its tools, listeners and route), or it was disposed and only its
  // route lingers in the webserver table (reclaim it before registering).
  if (live !== null) {
    if (live.fiber !== undefined && live.fiber.state !== FIBER_DISPOSED) {
      ctx.logger.warn('groupchat: already active in this process; duplicate activation ignored')
      return
    }
    try {
      live.disposeRoute?.()
    } catch (error) {
      ctx.logger.warn('groupchat: stale /groupchat route cleanup failed', error)
    }
    live = null
  }

  // Loud once, at load: without the LLM service every judge silently degrades
  // to "don't block", which looks like the rules simply never firing.
  if (ctx.llm === undefined || typeof ctx.llm.stream !== 'function') {
    ctx.logger.warn('groupchat: ctx.llm is unavailable — requirement judging is disabled, dispatch still requires an approved ticket')
  }

  /**
   * `ctx.agents` is a required-service getter: once the fiber is inactive (the
   * plugin unloaded, or the boot already failed) it THROWS instead of returning
   * undefined. Anything running in a promise continuation can land there — a
   * warm-up callback firing after teardown turned a shutdown into a fatal load
   * failure once. Best-effort reads go through here.
   */
  function liveAgentOf(sessionId) {
    try {
      return ctx.agents?.get?.(sessionId) ?? null
    } catch {
      return null
    }
  }

  /** Best-effort log: the logger itself is a service and can be gone. */
  function safeWarn(...args) {
    try {
      ctx.logger?.warn?.(...args)
    } catch {
      // Logging must never be the reason a callback throws.
    }
  }

  /** Shared state + module registry. Modules read each other off this. */
  const core = {
    ctx,
    /** projectKey → Group. */
    groups: new Map(),
    /** sessionId → { nick, projectKey, lastSeenAt } — @ candidates, kept after going offline. Archived sessions may live here too (their workspace slots survive archiving); every read path filters them through `store.archivedSet()` — do not add a second filter elsewhere. */
    knownSessions: new Map(),
    /** Sessions the human invited into the global group, for the life of the process. */
    claimedByGlobal: new Set(),
    /** Ids of direct human messages already booked as requirements. */
    directSeen: new Set(),
    /** groupKey → debounced offline notices. */
    offlinePending: new Map(),
    /** group → the supervisor's serialized wake chain. */
    supervisorWakeChains: new WeakMap(),
    ticketStateLabel,
    liveAgentOf,
    safeWarn,
  }

  core.events = createEvents(core)
  core.model = createModelPicker(core)
  core.store = createStore(core)
  core.tickets = createTickets(core)
  core.sessions = createSessions(core)
  core.post = createPosting(core)
  core.tools = createTools(core)
  core.update = createUpdateChecker(core)
  core.route = createRoute(core)

  // ------------------------------------------------------------ host events

  ctx.on('agent/status', ({ agent, status }) => {
    try {
      core.sessions.handleStatus(agent, status)
    } catch (error) {
      ctx.logger.warn('groupchat: status handler failed', error)
    }
  })

  // Every `session/title` append, from any session, is one group name moving
  // (see `followSessionTitle`: names must match the sidebar, and a session
  // starts running before it has a title). Untagged listeners receive events
  // from every scope, so this covers all workspaces — same guarantee the
  // status handler above relies on.
  ctx.on('session/event', (session, event) => {
    try {
      if (event.type === 'session/title') core.store.followSessionTitle(session.id, event.data.title)
    } catch (error) {
      ctx.logger.warn('groupchat: title follow failed', error)
    }
  })

  // The second door into the requirement flow: a human message typed into the
  // manager's OWN conversation. `agent/pre-step` normally gets there first and
  // claims the message id; this listener is what catches the case where no
  // step ever ran (the host refused the turn, the user is only reading, …).
  ctx.on('session/event', (session, event) => {
    try {
      if (event.type !== 'user/message') return
      const message = event.data
      const text = core.tickets.humanTextFrom(message)
      if (text === '') return
      if (!core.tickets.claimHuman(message)) return
      const group = core.store.supervisedGroupOf(session.id)
      if (group === undefined) return
      void core.tickets.handleHumanMessage(group, text, { text, fromName: '用户' }, true)
        .catch(error => safeWarn('groupchat: direct-message book-keeping failed', error))
    } catch (error) {
      safeWarn('groupchat: direct-message bookkeeping failed', error)
    }
  })

  core.tickets.registerPreStep()
  core.tickets.registerToolGate()

  /**
   * The OTHER direction of the same coupling: the user renaming a Workspace in
   * DSH's own sidebar. DSH announces every Workspace commit as
   * `domain/changed` (this is exactly how its own workspace feed learns about
   * renames), so that is what we listen to — there is no `workspace/renamed`
   * event to subscribe to, and without this the sidebar and the group tab
   * simply drift apart the moment the user renames outside our tab.
   *
   * Deliberately one-way: this FOLLOWS the Workspace, never writes to it. The
   * write direction is `store.renameGroupAndWorkspace`, and routing both
   * through the event would echo our own rename back and could ping-pong.
   */
  ctx.on('domain/changed', change => {
    try {
      core.store.handleWorkspaceChange(change)
    } catch (error) {
      ctx.logger.warn('groupchat: workspace change handling failed', error)
    }
  })

  // ------------------------------------------------------------- boot work

  // Pre-create one group per known DSH workspace, so the tab shows every
  // workspace's group before any session runs.
  core.store.precreateWorkspaceGroups()

  try {
    if (typeof ctx.inject === 'function') ctx.inject(['agents'], core.sessions.seedAndAdopt)
    else core.sessions.seedAndAdopt()
  } catch {
    // No injectable agents service (very old host): the warm-up is optional.
  }

  live = { disposeRoute: core.route.disposeRoute, fiber: ctx.fiber }

  ctx.logger.info(`groupchat: serving per-project group chat at ${ROUTE_PATH}`)
}

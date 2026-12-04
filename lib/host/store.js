/**
 * dsh-groupchat — the in-memory store: groups, the known-session table, and
 * the handful of lookups everything else is built on.
 *
 * Everything here lives in process memory: groups, messages (capped) and the
 * known-sessions table (mention candidates, including offline ones) all vanish
 * when DSH restarts. The SESSIONS behind them are durable, which is why
 * `seedKnownSessions` and `adoptSupervisor` exist.
 */

import {
  GLOBAL_KEY,
  GLOBAL_NAME,
  MESSAGE_CAP,
  SUPERVISOR_NAME,
  SUPERVISOR_NAMES,
  SUPERVISOR_ROLE,
  SUPERVISION_ON,
} from './constants.js'
import { baseNameOf, defaultNick, samePath } from './util.js'

export function createStore(core) {
  const { ctx, groups, knownSessions } = core

  /**
   * Get-or-create one group; `name`/`cwd` only apply at creation time.
   *
   * Group = { key, name, cwd, dormant, global, messages: Message[], members:
   * Map<sessionId, Member>, supervisorId, requirements, requirementSeq,
   * approvalMode, supervision, recentHuman, … }
   * Message = { id, at, kind: 'human'|'agent'|'system', name, text, mentions }
   * Member  = { nick, agent, joinedAt, role? }
   */
  function ensureGroupNamed(key, name, cwd) {
    let group = groups.get(key)
    if (group === undefined) {
      group = {
        key, name: name || key, cwd: cwd || '', dormant: true, messages: [], members: new Map(),
        global: key === GLOBAL_KEY,
        // The supervisor is per-group and starts out nonexistent. There is no
        // roster to keep: supervision is FORCED — every message posted to the
        // group calls the supervisor (see `postMessage`), so "who is being
        // watched" is simply "everyone who speaks here".
        supervisorId: undefined,
        // Requirement tickets: one per user message (merged while unread), the
        // manager's conversion of it, and the user's verdict read by a model.
        // In memory like everything else here — a restart clears them.
        requirements: [],
        requirementSeq: 1,
        // How a requirement gets approved:
        //   'auto'   — the flow judge reads the user's reply (the default so far)
        //   'manual' — ONLY the user's click on the card counts; the judge keeps
        //              guarding tool calls but never reads approval out of words.
        approvalMode: 'auto',
        // Whether the requirement machinery runs at all (see constants.js).
        supervision: SUPERVISION_ON,
        // What the USER said, whichever door they came through (group page or
        // the manager's own conversation). The judge needs this: 「Cannon这个」
        // is meaningless without 「给我翻译下面这个」 right before it.
        recentHuman: [],
      }
      groups.set(key, group)
    }
    return group
  }

  /**
   * The global group, created lazily and never auto-populated. It appears in
   * the sidebar from the first time the tab is opened, so the human always has
   * somewhere to invite people to.
   */
  function ensureGlobalGroup() {
    return ensureGroupNamed(GLOBAL_KEY, GLOBAL_NAME, '')
  }

  /** Is this session the supervisor of this group? */
  function isSupervisorOf(group, sessionId) {
    return group.supervisorId !== undefined && group.supervisorId === sessionId
  }

  /** The supervisor's own member entry, or undefined when there is none. */
  function supervisorMemberOf(group) {
    return group.supervisorId === undefined ? undefined : group.members.get(group.supervisorId)
  }

  /** The project group this session supervises, or undefined. */
  function supervisedGroupOf(sessionId) {
    for (const group of groups.values()) {
      if (group.global !== true && group.supervisorId === sessionId) return group
    }
    return undefined
  }

  /** Append a grey system line to one group (joins/leaves/renames). */
  function sys(group, text) {
    group.messages.push({
      id: crypto.randomUUID(), at: Date.now(), kind: 'system', name: '', text, mentions: [],
    })
    if (group.messages.length > MESSAGE_CAP) {
      group.messages.splice(0, group.messages.length - MESSAGE_CAP)
    }
    // Joins, leaves and renames all land here, so this is the one place that
    // has to wake the tab; anything else it learns on its next poll.
    core.events.broadcast('changed', { reason: 'system', group: group.key })
  }

  /**
   * The registry-global archive set as a live Set. Archived sessions keep
   * their workspace accounting slots (so the seed pass still picks them up)
   * and their wakes are blocked at agent/pre-step — they must never resurface
   * as @ candidates either. Read lazily on every lookup, never cached: the
   * sidebar can archive/unarchive while DSH keeps running, and a cached copy
   * would go stale exactly then.
   */
  function archivedSet() {
    try {
      return new Set(ctx.workspaceRegistry?.archivedSessionIds ?? [])
    } catch {
      return new Set()
    }
  }

  /**
   * Project identity from the session's working directory: lowercased basename
   * as key (Windows cwd spellings must not split one project into two groups),
   * the original basename as default display name, and the raw cwd. Null when
   * unknown.
   */
  function projectKeyOf(agent) {
    const cwd = agent.session?.header?.cwd ?? agent.session?.meta?.cwd
    if (typeof cwd !== 'string' || cwd === '') return null
    const base = baseNameOf(cwd)
    if (base === '') return null
    return { key: base.toLowerCase(), base, cwd }
  }

  /**
   * The session's own title (what the workspace sidebar shows), so group
   * member names always match the session list. Null when unavailable.
   */
  function sessionTitleOf(agent) {
    try {
      const title = ctx.sessionTitle?.get?.(agent.session)?.title
      if (typeof title !== 'string') return null
      const trimmed = title.trim()
      return trimmed === '' ? null : trimmed
    } catch {
      return null
    }
  }

  /**
   * Move a session's group names onto its own current title (README: 昵称 =
   * 会话名, so the sidebar row and the roster row are the same name).
   *
   * The nickname→title direction already exists (`groupchat_nick` renames the
   * session); this is the OTHER direction, and it is the one that keeps fresh
   * conversations honest: a session is born BEFORE its title. A new
   * conversation goes `running` — the moment the first status pass files it —
   * ~100ms before the title service appends even the fallback title, so that
   * first pass can only reach for `defaultNick`. Without this follow-up the
   * placeholder stuck for the life of the process, and the group showed
   * `会话-xxxxxx` next to a sidebar reading a real title. The fallback →
   * provider swap (seconds into the first turn) lands here too.
   *
   * The supervisor is exempt: its name is RESERVED (`@群管理` must resolve to
   * exactly one session, and restart-time adoption finds it BY that name), so
   * a title change must never move it.
   */
  function followSessionTitle(sessionId, title) {
    if (typeof title !== 'string') return
    const next = title.trim()
    if (next === '') return
    for (const group of groups.values()) {
      if (isSupervisorOf(group, sessionId)) return
    }
    let changed = false
    const known = knownSessions.get(sessionId)
    if (known !== undefined && known.nick !== next) {
      known.nick = next
      changed = true
    }
    for (const group of groups.values()) {
      const member = group.members.get(sessionId)
      if (member !== undefined && member.nick !== next) {
        member.nick = next
        changed = true
      }
    }
    if (changed) ctx.logger.info(`groupchat: ${sessionId} followed its session title to "${next}"`)
  }

  /**
   * Every nick addressable in this group: the roster, plus every known session
   * in the group's scope (offline ones are addressable too — that is what @
   * wakes). The parser needs exactly this set to cut an `@`-run at the right
   * boundary, and the tab builds the same set so highlight and resolution agree.
   */
  function nickListOf(group) {
    const out = new Set()
    for (const member of group.members.values()) out.add(member.nick)
    for (const known of knownSessions.values()) {
      if (group.global !== true && known.projectKey !== group.key) continue
      out.add(known.nick)
    }
    return [...out]
  }

  /**
   * Resolve a nick to a known session, for @-invite and @-wake.
   *
   * Project groups scope to their own directory so two projects that happen to
   * share a member name cannot invite each other's sessions by accident. The
   * global group deliberately searches EVERY workspace — it is the one place
   * where a session from project A can reach a session from project B.
   */
  function findKnownByNick(group, nick) {
    const archived = archivedSet()
    for (const [sessionId, known] of knownSessions) {
      if (archived.has(sessionId)) continue // archived sessions cannot be woken
      if (group.global !== true && known.projectKey !== group.key) continue
      if (known.nick === nick) {
        return { sessionId, ...known }
      }
    }
    return null
  }

  /**
   * The Workspace backing one group, located by path — the only identity a
   * group actually has. Its `key` is the lowercased path basename, which stays
   * correct across a rename: renaming a Workspace changes its TITLE, never its
   * path, so the group key survives while the display name moves underneath it.
   * Null when the workspace is gone (deleted while DSH ran) or the service is
   * unavailable.
   */
  function workspaceOfGroup(group) {
    if (group.cwd === '') return null
    try {
      const list = ctx.workspaceRegistry?.list?.() ?? []
      return list.find(ws => samePath(ws.path, group.cwd)) ?? null
    } catch (error) {
      return null
    }
  }

  /**
   * Rename a group AND the Workspace behind it as ONE operation, because in
   * this UI the two are the same row shown twice: the sidebar lists Workspaces,
   * the group tab lists groups. Half-renaming leaves the user staring at two
   * different names for one project, which is worse than not renaming at all.
   *
   * So this is all-or-nothing, and the ORDER is what makes it so: the
   * Workspace goes first, because its rename is the one that can be REFUSED
   * (DSH rejects a title another Workspace already owns —
   * `workspace/name-conflict`). Only once it has actually landed do we touch
   * the group. A group whose backing Workspace is gone or uncontrollable is
   * renamed on its own, since there is nothing to disagree with.
   *
   * Returns `{ name, workspaceTitle, workspaceRenamed, error }`; `error` is
   * non-empty exactly when nothing was changed.
   */
  async function renameGroupAndWorkspace(group, name) {
    const previous = group.name
    const unchanged = { name: previous, workspaceTitle: null, workspaceRenamed: false, error: '' }

    const workspace = workspaceOfGroup(group)
    if (workspace === null) {
      // Session-only group, or the registry is unavailable. The group name is
      // the only name there is, so it just takes the new one.
      if (name !== previous) {
        group.name = name
        sys(group, `群改名为「${name}」`)
      }
      return { name, workspaceTitle: null, workspaceRenamed: false, error: '' }
    }

    if (workspace.title === name) {
      // Already in agreement; treat as a no-op success rather than calling the
      // rename for nothing.
      if (name !== previous) {
        group.name = name
        sys(group, `群改名为「${name}」`)
      }
      return { name, workspaceTitle: name, workspaceRenamed: true, error: '' }
    }

    if (ctx.workspaceController?.rename === undefined) {
      return {
        ...unchanged,
        workspaceTitle: workspace.title,
        error: '这个 DSH 没有工作区改名接口，群名和工作区名都没改',
      }
    }

    // `id` is the registry field; the wire shape calls it workspaceId.
    const id = workspace.id ?? workspace.workspaceId
    if (typeof id !== 'string' || id === '') {
      return {
        ...unchanged,
        workspaceTitle: workspace.title,
        error: '找不到这个工程的工作区编号，群名和工作区名都没改',
      }
    }

    try {
      await ctx.workspaceController.rename({ workspaceId: id, title: name })
    } catch (error) {
      const message = String(error && error.message || error)
      const conflict = message.includes('already in use') || message.includes('name-conflict')
      ctx.logger.warn('groupchat: workspace rename failed, group name left untouched', error)
      return {
        ...unchanged,
        workspaceTitle: workspace.title,
        error: conflict
          ? `工作区「${name}」已被其他工程占用，群名和工作区名都没改（都还是「${previous}」）`
          : `工作区改名失败，群名和工作区名都没改：${message}`,
      }
    }

    // The Workspace took the new title, so it is now safe to move the group.
    group.name = name
    sys(group, `群改名为「${name}」`)
    ctx.logger.info(`groupchat: renamed workspace ${id} and group ${group.key} to "${name}"`)
    return { name, workspaceTitle: name, workspaceRenamed: true, error: '' }
  }

  /**
   * Warm the @-candidate table from PERSISTED sessions, so @ works right
   * after a DSH restart before any session runs again. Titles are folded the
   * same way the workspace sidebar shows them. Explicit groupchat_nick renames
   * recorded earlier in this boot win over the stored title.
   */
  async function seedKnownSessions() {
    try {
      const idToKey = new Map()
      for (const ws of ctx.workspaceRegistry?.list?.() ?? []) {
        const base = baseNameOf(ws.path)
        if (base === '') continue
        // Both the key and the display name: the key is the identity, the name
        // is what the global group's candidate list shows (`projb` vs `ProjB`).
        for (const sid of ws.sessionIds ?? []) idToKey.set(sid, { key: base.toLowerCase(), project: base })
      }
      const ids = [...idToKey.keys()]
      if (ids.length === 0) return
      const results = await ctx.sessionQuery?.readTitleSnapshots?.(ids) ?? []
      let seeded = 0
      for (const result of results) {
        if (result?.status !== 'fulfilled' || !result.value?.session) continue
        const header = result.value.session
        if (header.origin === 'subagent') continue // children are not chat peers
        const sid = header.id
        const mapped = idToKey.get(sid)
        if (mapped === undefined || knownSessions.has(sid)) continue
        const title = typeof result.value.title?.title === 'string' && result.value.title.title.trim() !== ''
          ? result.value.title.title.trim()
          : defaultNick(sid)
        knownSessions.set(sid, {
          nick: title, projectKey: mapped.key, project: mapped.project, lastSeenAt: 0,
        })
        seeded += 1
      }
      if (seeded > 0) ctx.logger.info(`groupchat: warmed ${seeded} @-candidates from persisted sessions`)
    } catch (error) {
      core.safeWarn('groupchat: persisted-session warmup failed', error)
    }
  }

  /**
   * Follow a Workspace rename made in DSH's own sidebar.
   *
   * The group is keyed by the lowercased path basename, which a rename never
   * touches, so the group is found by path and not by name. The `sys()` call is
   * what pushes the SSE frame; the assignment above it is what the tab reads
   * when it refetches on that frame.
   */
  function handleWorkspaceChange(change) {
    if (change?.domain !== 'workspace' || change?.table !== 'workspaces') return
    if (change.operation !== 'put') return
    const record = change.value
    const path = typeof record?.path === 'string' ? record.path : ''
    const title = typeof record?.title === 'string' ? record.title.trim() : ''
    if (path === '' || title === '') return
    const key = baseNameOf(path).toLowerCase()
    if (key === '') return
    const group = groups.get(key)
    if (group === undefined) return
    if (group.name === title) return
    group.name = title
    sys(group, `群名跟随工作区改为「${title}」`)
    ctx.logger.info(`groupchat: group ${key} followed its workspace title to "${title}"`)
  }

  /** Pre-create one group per known DSH workspace, so the tab shows them all. */
  function precreateWorkspaceGroups() {
    try {
      for (const ws of ctx.workspaceRegistry?.list?.() ?? []) {
        const base = baseNameOf(ws.path)
        if (base !== '') ensureGroupNamed(base.toLowerCase(), ws.title || base, ws.path)
      }
    } catch (error) {
      core.safeWarn('groupchat: workspace group pre-create failed', error)
    }
  }

  return {
    ensureGroupNamed,
    ensureGlobalGroup,
    isSupervisorOf,
    supervisorMemberOf,
    supervisedGroupOf,
    sys,
    archivedSet,
    projectKeyOf,
    sessionTitleOf,
    followSessionTitle,
    nickListOf,
    findKnownByNick,
    workspaceOfGroup,
    renameGroupAndWorkspace,
    handleWorkspaceChange,
    seedKnownSessions,
    precreateWorkspaceGroups,
    // re-exported for callers that only need the reserved names
    SUPERVISOR_NAME,
    SUPERVISOR_NAMES,
    SUPERVISOR_ROLE,
  }
}

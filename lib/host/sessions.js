/**
 * dsh-groupchat — membership, session creation, and everything that wakes
 * somebody up.
 *
 * Membership rule: a project group's members are "the sessions whose agent
 * loop is RUNNING right now" and nothing else, so a stopped session simply
 * leaves. The global group is the exception — there membership is a human
 * decision, so an invited member that goes offline stays a member. The
 * supervisor is the exception to the exception: it is created by the human,
 * sits idle most of the time, and must stay @-able.
 */

import {
  GLOBAL_KEY,
  SUPERVISOR_NAME,
  SUPERVISOR_NAMES,
  SUPERVISOR_ROLE,
  TEXT_BUDGET,
} from './constants.js'
import { PROMPT_REVISION, SUPERVISOR_PROMPT } from './prompt.js'
import { clip, defaultNick, samePath } from './util.js'

export function createSessions(core) {
  const { ctx, groups, knownSessions, claimedByGlobal } = core

  /**
   * Launch ingredients every composed agent needs, matching what the web UI
   * does when it opens or creates a session: the deployment's default
   * provider/model pair (the {{model}} prompt variable reads options.model —
   * a bare create/resume leaves it undefined and prompt assembly dies) and
   * the agent preset mounted into the agent scope. `presetId` picks a stored
   * session's own preset; undefined resolves the deployment default.
   * `modelOverride` replaces that default pair (the web tab's "new member
   * model" picker) and carries its own reasoning effort when the catalog has
   * one for the model.
   */
  async function composeAgentLaunch(presetId, modelOverride) {
    const fallback = ctx.agentDefaultModel.currentSelection()
    const picked = modelOverride ?? fallback
    const agentOptions = { provider: picked.provider, model: picked.model }
    if (picked.reasoningEffort !== undefined) agentOptions.reasoningEffort = picked.reasoningEffort
    let setup
    let resolvedPreset
    try {
      const presets = ctx.agentPresets
      if (presets !== undefined) {
        resolvedPreset = await presets.resolve(presetId)
        setup = async (agentCtx) => { await presets.mount(agentCtx, resolvedPreset.id) }
      }
    } catch (error) {
      resolvedPreset = undefined
      core.safeWarn('groupchat: agent preset composition failed; continuing without one', error)
    }
    return {
      agentOptions,
      ...(setup === undefined ? {} : { setup }),
      ...(resolvedPreset === undefined ? {} : { preset: resolvedPreset.id }),
    }
  }

  /**
   * Create a brand-new session inside a group's project directory and attach
   * it to the matching DSH workspace.
   *
   * `agents.create` with `meta.cwd` alone does NOT register the session into
   * a workspace — the UI's session/create does that explicitly via
   * `workspace.attachSession`, and so do we, or the new session never shows in
   * the workspace's sidebar list.
   */
  async function createSession(group, what) {
    const cwd = group.cwd
    if (typeof cwd !== 'string' || cwd === '') {
      throw new Error('这个群没有记录工作区目录，无法在里面创建会话')
    }
    const launch = await composeAgentLaunch(undefined, core.model.preferred() ?? undefined)
    const sessionId = `session-${crypto.randomUUID()}`
    const { agent } = await ctx.agents.create({
      sessionId,
      meta: {
        cwd,
        ...(launch.preset === undefined ? {} : { agentPreset: launch.preset }),
      },
      agentOptions: launch.agentOptions,
      ...(launch.setup === undefined ? {} : { setup: launch.setup }),
    })
    try {
      const ws = ctx.workspaceRegistry?.list?.().find(w => samePath(w.path, cwd))
      if (ws !== undefined) await ws.attachSession(agent.id)
      else ctx.logger.warn(`groupchat: no workspace matches "${cwd}"; ${what} stays unattached`)
    } catch (error) {
      core.safeWarn('groupchat: workspace attach after create failed', error)
    }
    return { agent, sessionId }
  }

  /** Names already taken in this project, so a newcomer picks a distinct one. */
  function takenNames(group) {
    const archived = core.store.archivedSet()
    const taken = new Set()
    for (const [sid, known] of knownSessions) {
      if (known.projectKey === group.key && !archived.has(sid)) taken.add(known.nick)
    }
    return [...taken]
  }

  // ------------------------------------------------------- membership (online)

  function handleStatus(agent, status) {
    const sessionId = agent.id
    const store = core.store
    if (status === 'running') {
      const proj = store.projectKeyOf(agent)
      if (proj !== null) {
        // The session's OWN project group, always — a session is in exactly
        // the group its directory names, plus the global group if invited.
        const group = store.ensureGroupNamed(proj.key, proj.base, proj.cwd)
        const existing = group.members.get(sessionId)
        if (existing === undefined) {
          const known = knownSessions.get(sessionId)
          const nick = known?.nick ?? store.sessionTitleOf(agent) ?? defaultNick(sessionId)
          group.members.set(sessionId, { nick, agent, joinedAt: Date.now() })
          // `project` (the display name) is stored alongside the key because
          // the global group has to label candidates from workspaces that are
          // NOT running — with no live group there is no name to look up, and
          // the raw lowercased key (`projb`) is not something to show anyone.
          knownSessions.set(sessionId, {
            nick, projectKey: proj.key, project: proj.base, lastSeenAt: Date.now(),
          })
          group.dormant = false
          store.sys(group, `${nick} 上线了`)
        } else {
          existing.agent = agent // same session, fresh driver instance
        }
        // A session wearing the reserved nick IS this group's supervisor — no
        // ambiguity, since nobody else may hold it. This is the second path
        // (alongside the boot-time adoption) by which the role comes back after
        // a restart, and the one that fires when the supervisor merely starts
        // running again. Archived sessions are excluded: the user retired that
        // one, and re-attaching it would undo their decision.
        if (!store.archivedSet().has(sessionId)
          && (store.isSupervisorOf(group, sessionId)
            || (knownSessions.get(sessionId)?.nick ?? '') === SUPERVISOR_NAME)) {
          group.supervisorId = sessionId
          const member = group.members.get(sessionId)
          if (member !== undefined) member.role = SUPERVISOR_ROLE
        }
      }
      // Re-armed on every start: the driver instance is new, so the global
      // group must point at it or @-injection would write into a dead handle.
      if (claimedByGlobal.has(sessionId)) {
        const global = store.ensureGlobalGroup()
        const member = global.members.get(sessionId)
        const nick = member?.nick ?? knownSessions.get(sessionId)?.nick ?? defaultNick(sessionId)
        if (member === undefined) {
          global.members.set(sessionId, { nick, agent, joinedAt: Date.now(), invited: true })
          global.dormant = false
          store.sys(global, `${nick} 上线了`)
        } else {
          member.agent = agent
        }
      }
      return
    }
    // Any non-running transition removes the session from project groups — a
    // project group lists who is ONLINE in that directory, full stop.
    for (const group of groups.values()) {
      if (group.global === true) continue // handled below, on its own rule
      // The supervisor is the one exception. It is created by the human rather
      // than auto-joined, and it sits idle most of the time — dropping it here
      // would take it off the roster the moment it finished a round, and an
      // off-roster member cannot be @-ed, which is the only way to reach it.
      if (store.isSupervisorOf(group, sessionId)) {
        const member = group.members.get(sessionId)
        if (member !== undefined) {
          member.agent = null
          store.sys(group, `${member.nick} 离线了`)
        }
        continue
      }
      if (group.members.delete(sessionId)) {
        const nick = knownSessions.get(sessionId)?.nick ?? defaultNick(sessionId)
        store.sys(group, `${nick} 下线了`)
        // The manager has to know: a member that goes offline mid-task is a
        // stalled task, and it is the one who decides whether to re-dispatch,
        // re-wake or take over. The roster alone is not enough — it only shows
        // the present, not the disappearance.
        void notifyOffline(group, nick)
        if (group.members.size === 0) group.dormant = true
      }
    }
    // The global group is invitation-only, so an invited member going offline
    // STAYS a member — it just has no live driver any more. Dropping it would
    // silently undo the human's invite the moment that session finished a turn.
    const global = groups.get(GLOBAL_KEY)
    if (global !== undefined) {
      const member = global.members.get(sessionId)
      if (member !== undefined && member.agent !== null && member.agent !== undefined) {
        member.agent = null
        store.sys(global, `${member.nick} 离线了`)
        if (!store.isSupervisorOf(global, sessionId)) {
          notifyOffline(global, member.nick)
        }
      }
    }
  }

  // ---------------------------------------------------------- the supervisor

  /**
   * Find this group's supervisor, recovering it from storage when the in-memory
   * id is missing. Returns its sessionId, or undefined when there is none.
   *
   * `group.supervisorId` is process memory, but the SESSION is durable: it lives
   * in storage and its nick comes back on the next boot. Trusting only the id
   * meant a restart made the group forget it had a supervisor — and the next
   * creation request then built a SECOND session with the same name. The user
   * ended up staring at two 群管理 rows in their sidebar.
   *
   * The nick is the identity to look for because it is reserved: nobody else
   * may hold 群管理, so a known session wearing it IS the supervisor — and so
   * is one still wearing the old 验收官 spelling, which is renamed here.
   *
   * Archiving is the one removal path this design has, so it is honoured here:
   * a supervisor the user archived is RETIRED, not merely offline. Clinging to
   * the stale id was a dead end — `@群管理` kept trying to wake a session the
   * user had explicitly put away, and since the id was still set the
   * create-if-missing branch could never run, so no new one could be made
   * either. Retiring clears the id and the roster entry, which lets the next
   * `@群管理` build a fresh one.
   */
  function adoptSupervisor(group) {
    const store = core.store
    if (group.supervisorId !== undefined) {
      if (!store.archivedSet().has(group.supervisorId)) return group.supervisorId
      group.members.delete(group.supervisorId)
      group.supervisorId = undefined
      // Nobody is left to convert them: leaving 待转化 tickets on the panel
      // would promise work that can never happen.
      let stranded = 0
      for (const ticket of group.requirements) {
        if (ticket.status !== 'new' && ticket.status !== 'awaiting') continue
        ticket.status = 'closed'
        ticket.closedAt = Date.now()
        stranded += 1
      }
      if (stranded > 0) store.sys(group, `${stranded} 张未完成的需求单随 ${SUPERVISOR_NAME} 一起关闭`)
      store.sys(group, `${SUPERVISOR_NAME} 已被归档 —— 想再要一个就 @${SUPERVISOR_NAME}`)
    }
    if (group.global === true) return undefined
    const archived = store.archivedSet()
    const matches = []
    for (const [sessionId, known] of knownSessions) {
      // Old spelling included on purpose: a manager created before the rename
      // is found by the name it still wears, then renamed below.
      if (!SUPERVISOR_NAMES.includes(known.nick)) continue
      if (known.projectKey !== group.key) continue
      if (archived.has(sessionId)) continue
      matches.push(sessionId)
    }
    if (matches.length === 0) return undefined
    if (matches.length > 1) {
      // The nick is reserved, so more than one means leftovers — either from
      // before that rule existed, or from the duplicate-creation bug this
      // adoption is here to stop. Say so instead of silently picking one: the
      // spares are real sessions sitting in the user's sidebar.
      core.safeWarn(`groupchat: ${matches.length} sessions named ${SUPERVISOR_NAME} in "${group.key}"`)
      store.sys(group, `发现 ${matches.length} 个叫「${SUPERVISOR_NAME}」的会话，只认第一个 —— 多余的那个请手动删掉`)
    }
    const found = matches[0]
    group.supervisorId = found
    // Adopted under the old spelling? Move it to the current name in memory
    // right away. The session TITLE cannot be touched here — that needs a
    // Session handle — so it is fixed on the first wake (`wakeSupervisor`).
    const knownFound = knownSessions.get(found)
    if (knownFound !== undefined) knownFound.nick = SUPERVISOR_NAME
    // Back onto the roster: the id alone is not membership, and an off-roster
    // session cannot be @-ed. It sits idle here — `agent: null` — which is the
    // normal resting state for a supervisor.
    const rosterEntry = group.members.get(found)
    if (rosterEntry !== undefined) {
      rosterEntry.nick = SUPERVISOR_NAME
      rosterEntry.role = SUPERVISOR_ROLE
    } else {
      group.members.set(found, {
        nick: SUPERVISOR_NAME,
        agent: core.liveAgentOf(found),
        joinedAt: Date.now(),
        role: SUPERVISOR_ROLE,
      })
      group.dormant = false
    }
    return found
  }

  /**
   * Make sure this group has a manager, creating one when it does not.
   *
   * The user used to have to type `@群管理` first; that is busywork — a group
   * whose owner is talking but which has no manager simply drops the request on
   * the floor. Creation happens AFTER the ticket exists, so the newborn manager
   * already has an `R1` to convert instead of inventing one.
   *
   * Guarded per group: two messages arriving together must not build two
   * managers (the platform refuses duplicates anyway, but the failure path is
   * ugly).
   */
  async function ensureSupervisor(group, msg) {
    if (group.global === true) return
    if (!core.tickets.supervisionOn(group)) return
    if (group.supervisorId !== undefined || group.creatingSupervisor === true) return
    group.creatingSupervisor = true
    try {
      await createSupervisor(group, msg)
    } catch (error) {
      core.safeWarn('groupchat: auto-create supervisor failed', error)
      try {
        core.store.sys(group, `自动创建${SUPERVISOR_NAME}失败：${String(error && error.message || error).slice(0, 120)}`)
      } catch {
        // The group is in a teardown; there is nobody to tell.
      }
    } finally {
      group.creatingSupervisor = false
    }
  }

  /**
   * Create the group's supervisor. Human-only, one per group.
   *
   * Modelled on `createMember` deliberately: same launch ingredients, same
   * workspace attach (without it the session never shows in the sidebar). What
   * differs is that membership is registered up front and the session is told
   * what it is, instead of being asked to name itself.
   */
  async function createSupervisor(group, msg) {
    const { agent, sessionId } = await createSession(group, 'supervisor')
    group.supervisorId = sessionId
    // It is about to receive the prompt in full as its first message, so no
    // update delivery is owed on its first wake.
    group.promptRevision = PROMPT_REVISION
    group.members.set(sessionId, {
      nick: SUPERVISOR_NAME, agent, joinedAt: Date.now(), role: SUPERVISOR_ROLE,
    })
    group.dormant = false
    knownSessions.set(sessionId, {
      nick: SUPERVISOR_NAME, projectKey: group.key, project: group.name, lastSeenAt: Date.now(),
    })
    try {
      ctx.sessionTitle?.rename?.(agent.session, SUPERVISOR_NAME)
    } catch (error) {
      core.safeWarn('groupchat: supervisor session rename failed', error)
    }
    const pendingTicket = core.tickets.openTicket(group) ?? core.tickets.latestTicket(group)
    const ticketLine = pendingTicket === undefined
      ? ''
      : `\n当前需求单：${pendingTicket.id}（${core.ticketStateLabel(pendingTicket)}）` +
        `\n用户原话：${clip(pendingTicket.raw, 200)}\n`
    const modeLine = group.approvalMode === 'manual'
      ? '认可方式：手工 —— 用户点需求卡片上的「认可」才算通过，别从他的回复里推断。\n'
      : '认可方式：自动 —— 用户回一句认可就算通过。\n'
    agent.followup({
      id: crypto.randomUUID(),
      role: 'user',
      source: { kind: 'groupchat', group: group.key, from: '用户', at: msg.at },
      content: [{ type: 'text', text:
        `[群聊 · ${group.name}] 用户 创建了你 —— 你是这个群的「${SUPERVISOR_NAME}」。\n` +
        `用户 说：${msg.text}\n` + ticketLine + modeLine + '\n' +
        SUPERVISOR_PROMPT }],
    })
    core.store.sys(group, `${SUPERVISOR_NAME} 已创建`)
  }

  // ------------------------------------------------------------- new members

  /**
   * Create a brand-new session as a group member, triggered by the human's
   * `@创建成员` command (the rest of that message is normal prose, delivered
   * below). The session lands in the group's project directory with the
   * deployment's default preset; its first message tells it to name itself
   * via groupchat_nick — member name == session name from then on.
   */
  async function createMember(group, msg) {
    const { agent } = await createSession(group, 'created session')
    // Names already taken in this group, so the newcomer picks a distinct one.
    const taken = takenNames(group)
    agent.followup({
      id: crypto.randomUUID(),
      role: 'user',
      source: { kind: 'groupchat', group: group.key, from: '用户', at: msg.at },
      content: [{ type: 'text', text:
        `[群聊 · ${group.name}] 用户 创建了你，把你加入了这个群聊。\n` +
        `用户 说：${msg.text}\n` +
        `（请先调用 groupchat_nick 给自己取一个名字：1~32 个字符，**必须与下面这些已有名字都不同**、容易区分、好被 @，名字会同步成你的会话名。` +
        `群里已有的名字：${taken.join('、') || '（还没有别人）'}。\n` +
        '之后群里有新消息会通知你；要发言就调 groupchat_post，看群消息调 groupchat_read。）' }],
    })
    const picked = core.model.preferred()
    if (picked === null) {
      core.store.sys(group, '一位新成员被创建并加入（正在给自己取名）')
    } else {
      core.store.sys(group, `一位新成员被创建并加入（模型 ${core.model.labelOf(picked)}，正在给自己取名）`)
    }
  }

  /**
   * Task dispatch: the supervisor builds a session and hands it a task.
   * Triggered by its `groupchat_dispatch` tool.
   *
   * A close relative of `createMember` (same launch ingredients, same
   * workspace attach, same self-naming offer), with the two differences the
   * dispatch flow needs:
   *
   *  · the supervisor MAY name the newcomer up front (`name`) — that is what
   *    makes it @-able from the very first round; unnamed, it self-names
   *    exactly like a `@创建成员` member;
   *  · the newcomer is registered as a member BEFORE its first round runs.
   *    Waiting for `handleStatus` to file it under the placeholder nick would
   *    leave the roster showing a name nobody chose until it renames itself,
   *    and a session the group does not know cannot be @-ed at all.
   *
   * Returns the new session's id and the nick it currently goes by.
   */
  async function createDispatchedMember(group, task, name, purpose = 'work') {
    const research = purpose === 'research'
    // Names already taken in this group, collected BEFORE our own
    // registration below, so the newcomer's self-naming hint never lists
    // itself.
    const taken = takenNames(group)
    const { agent, sessionId } = await createSession(group, 'dispatched session')
    const nick = name ?? defaultNick(sessionId)
    group.members.set(sessionId, { nick, agent, joinedAt: Date.now() })
    group.dormant = false
    knownSessions.set(sessionId, {
      nick, projectKey: group.key, project: group.name, lastSeenAt: Date.now(),
    })
    if (name !== null) {
      // A named member is addressable at once, so its session title has to
      // agree from the start — the rename inside `groupchat_nick` never runs
      // for it.
      try {
        ctx.sessionTitle?.rename?.(agent.session, name)
      } catch (error) {
        core.safeWarn('groupchat: dispatched session rename failed', error)
      }
    }
    // The newcomer's whole briefing: who it is and the task. The task is the
    // one thing the supervisor wrote itself — the newcomer has no access to
    // the conversation it came from. It also learns the two limits it will hit
    // immediately: the per-message cap, and that the manager reads everything.
    const who = name === null
      ? '请先调用 groupchat_nick 给自己取一个名字：1~32 个字符，**必须与下面这些已有名字都不同**、容易区分、好被 @，名字会同步成你的会话名。\n' +
        `群里已有的名字：${taken.join('、') || '（还没有别人）'}。\n`
      : `你的名字是「${name}」（会话名已同步，不用再取名字）。\n`
    agent.followup({
      id: crypto.randomUUID(),
      role: 'user',
      source: { kind: 'groupchat', group: group.key, from: SUPERVISOR_NAME, at: Date.now() },
      content: [{ type: 'text', text:
        `[群聊 · ${group.name}] ${SUPERVISOR_NAME} 创建了你，把你加入了这个群聊，并给你派了一个${research ? '**调查**' : ''}任务（任务来自用户）。\n` +
        who +
        `任务：${task}\n` +
        (research
          ? `（这只是调研：**不要改任何文件、不要动工作区**。要发言就调 groupchat_post（每条最多 ${TEXT_BUDGET} 字），查群消息调 groupchat_read。结论直接发到群里 @${SUPERVISOR_NAME}。）`
          : `（要发言就调 groupchat_post（每条最多 ${TEXT_BUDGET} 字），看群消息调 groupchat_read。你发到群里的进展 ${SUPERVISOR_NAME} 都会看到。）`) }],
    })
    return { sessionId, nick, named: name !== null }
  }

  /**
   * Bring an offline session into the group the human just addressed, resuming
   * it from storage when it is not running.
   *
   * In a project group this is a WAKE: the session lives in this project, so it
   * will also rejoin on its own the next time it runs. In the global group it
   * is an INVITE: the session belongs to some other project and nothing else
   * would ever put it here, so membership is granted explicitly below and
   * remembered for the rest of the process' life.
   */
  async function inviteInto(group, target, nick, msg) {
    let agent = ctx.agents.get(target.sessionId)
    let resumed = false
    if (agent === undefined) {
      let presetId
      try {
        const observation = await ctx.sessionQuery.observeSession(target.sessionId)
        presetId = observation?.projections?.values?.agentPreset ?? undefined
      } catch {
        presetId = undefined // unreadable projection: the default preset
      }
      const launch = await composeAgentLaunch(presetId)
      const handle = await ctx.agents.resume({
        resumeSessionId: target.sessionId,
        agentOptions: launch.agentOptions,
        ...(launch.setup === undefined ? {} : { setup: launch.setup }),
      })
      agent = handle.agent
      resumed = true
    }
    // Register membership BEFORE the followup: the agent is running now, and
    // `handleStatus('running')` has already put it in its OWN project group —
    // which is correct and stays. The global group needs its own entry.
    const wasMember = group.members.has(target.sessionId)
    if (!wasMember) {
      group.members.set(target.sessionId, { nick, agent, joinedAt: Date.now(), invited: true })
      group.dormant = false
    } else {
      group.members.get(target.sessionId).agent = agent
    }
    // ONLY the global group remembers an invitation. Writing this for a project
    // group too meant a session woken in its own project silently joined the
    // global group the next time it ran — an invitation the user never gave.
    if (group.global === true) claimedByGlobal.add(target.sessionId)
    agent.followup(core.post.buildUserMessage(group, msg, { addressed: true }))
    knownSessions.set(target.sessionId, { ...target, lastSeenAt: Date.now() })
    if (group.global) {
      // A member woken back up reads as "woken", not "pulled in" — it never
      // left the roster. Only a genuinely new arrival is a 拉入.
      const what = wasMember ? '被唤醒' : '被拉入'
      core.store.sys(group, resumed ? `${nick} ${what}（会话已从存档恢复）` : `${nick} ${what}`)
    } else {
      core.store.sys(group, resumed ? `${nick} 被 @ 唤醒（会话已从存档恢复）` : `${nick} 被 @ 唤醒`)
    }
  }

  /**
   * A live agent for a session id, resuming it when nothing owns it right now.
   * `undefined` means the session cannot be brought back (deleted, or the host
   * refuses the resume) — callers must treat that as "cannot deliver".
   */
  async function resumeAgent(sessionId) {
    let agent
    try {
      agent = ctx.agents.get(sessionId)
    } catch {
      agent = undefined
    }
    if (agent !== undefined) return agent
    let presetId
    try {
      const observation = await ctx.sessionQuery.observeSession(sessionId)
      presetId = observation?.projections?.values?.agentPreset ?? undefined
    } catch {
      presetId = undefined // unreadable projection: the default preset
    }
    const launch = await composeAgentLaunch(presetId)
    const handle = await ctx.agents.resume({
      resumeSessionId: sessionId,
      agentOptions: launch.agentOptions,
      ...(launch.setup === undefined ? {} : { setup: launch.setup }),
    })
    return handle.agent
  }

  /** Member lookup by nick, exact first then case-insensitive. */
  function findMemberByNick(group, nick) {
    const want = String(nick).trim()
    if (want === '') return undefined
    for (const [sessionId, member] of group.members) {
      if (member.nick === want) return { sessionId, member }
    }
    const lower = want.toLowerCase()
    for (const [sessionId, member] of group.members) {
      if (String(member.nick).toLowerCase() === lower) return { sessionId, member }
    }
    return undefined
  }

  /**
   * Hand a task to a session that ALREADY exists — the counterpart of waking it
   * with an @.
   *
   * An @ is a nudge ("look at the group"); this is a job order: it names the
   * requirement, carries the acceptance criteria and says where to report back.
   * Delivery mirrors the supervisor's wake: inject while the agent runs (it
   * reads it at its next step), followup when it is idle — that followup IS the
   * wake that starts a round.
   *
   * Returns the agent, or undefined when the session cannot be revived.
   */
  async function deliverTask(group, member, sessionId, brief, ticket) {
    const agent = await resumeAgent(sessionId)
    if (agent === undefined) return undefined
    member.agent = agent
    const header = ticket === undefined
      ? `[任务 · 来自${SUPERVISOR_NAME}]`
      : `[任务 · 需求 ${ticket.id}（已认可）· 来自${SUPERVISOR_NAME}]`
    const message = {
      id: crypto.randomUUID(),
      role: 'user',
      source: { kind: 'groupchat', group: group.key, from: SUPERVISOR_NAME, at: Date.now() },
      content: [{ type: 'text', text:
        `${header}\n${brief}\n\n` +
        `做完把结果发到群里（groupchat_post），@${SUPERVISOR_NAME} 让它验收。` }],
    }
    if (agent.status === 'running') {
      try {
        agent.inject(message)
        return { agent, injected: true }
      } catch (error) {
        core.safeWarn(`groupchat: injecting the task into ${member.nick} failed`, error)
      }
    }
    agent.followup(message)
    return { agent, injected: false }
  }

  // ------------------------------------------------------------ waking up

  /** Queue work on the group's supervisor chain (never two resumes at once). */
  function queueForSupervisor(group, task) {
    const previous = core.supervisorWakeChains.get(group) ?? Promise.resolve()
    const next = previous
      .then(task)
      .catch(error => {
        core.safeWarn(`groupchat: supervisor task failed (${group.key})`, error)
      })
    core.supervisorWakeChains.set(group, next)
    return next
  }

  /**
   * Ask the supervisor to look at one message — the whole supervision
   * mechanism, fired from `postMessage` for EVERY message (see Rule 3).
   *
   * Serialized per group: two messages landing in the same tick would both see
   * "no live agent" and both call `ctx.agents.resume` for the same session,
   * which is a race the group cannot afford. Chaining means the second call
   * sees the handle the first one created and simply injects into it.
   *
   * `force` is for the user naming the manager explicitly (`@群管理`): that
   * reaches it even while the group's supervision switch is off, because it is
   * a request, not the automatic per-message call.
   */
  function notifySupervisor(group, why, { force = false } = {}) {
    if (!force && !core.tickets.supervisionOn(group)) return Promise.resolve(undefined)
    return queueForSupervisor(group, () => wakeSupervisor(group, why))
  }

  /**
   * Offline notices, debounced per group.
   *
   * Every finished turn makes a session go offline, and a shutdown makes them
   * ALL go offline at once. Waking once per session would queue a burst of
   * rounds (and, during shutdown, resume sessions that are on their way out).
   * One short timer folds them into a single "A、B 下线了" wake.
   */
  function notifyOffline(group, nick) {
    let entry = core.offlinePending.get(group.key)
    if (entry === undefined) {
      entry = { names: new Set(), timer: null }
      core.offlinePending.set(group.key, entry)
    }
    entry.names.add(nick)
    if (entry.timer !== null) clearTimeout(entry.timer)
    entry.timer = setTimeout(() => {
      const names = [...entry.names].join('、')
      core.offlinePending.delete(group.key)
      void notifySupervisor(group, `${names} 下线了（会话空闲/关闭）`)
    }, 1500)
    if (typeof entry.timer?.unref === 'function') entry.timer.unref()
  }

  /**
   * Bring the supervisor back and hand it the reason it is being called.
   *
   * Delivery adapts the way the group's own injection does:
   *   · a RUNNING supervisor gets an `inject` — the reason lands in its
   *     current flow (next step boundary) the moment it happens; waiting for
   *     the round to finish would delay every review by a whole turn;
   *   · an idle/offline one gets a `followup` — waking it IS the point (an
   *     injected message would just sit in its inbox with no step to ride).
   * It sits offline by design (its membership survives that), so the usual
   * path resumes the session from storage first, exactly like `inviteInto` does.
   */
  async function wakeSupervisor(group, why) {
    const sessionId = group.supervisorId
    if (sessionId === undefined) return undefined
    const member = group.members.get(sessionId)
    if (member === undefined) return undefined
    const agent = await resumeAgent(sessionId)
    if (agent === undefined) return undefined
    member.agent = agent
    // A manager adopted under the old spelling still carries 验收官 as its
    // session TITLE — `adoptSupervisor` only has ids, and renaming a title
    // needs a Session handle. The first wake is where that handle finally
    // exists, so the rename lands here and the sidebar stops disagreeing with
    // the roster.
    if (member.nick !== SUPERVISOR_NAME) {
      member.nick = SUPERVISOR_NAME
      const known = knownSessions.get(sessionId)
      if (known !== undefined) known.nick = SUPERVISOR_NAME
      try {
        ctx.sessionTitle?.rename?.(agent.session, SUPERVISOR_NAME)
      } catch (error) {
        core.safeWarn('groupchat: renaming the adopted supervisor failed', error)
      }
    }
    // One short line, because this now fires on EVERY group message. It only
    // has to hand over the reason and the two shapes of a reply; the full
    // manual is the first message of the session, still in its history.
    //
    // The ticket IN PLAY wins over the newest row: a 闲聊 line after an open
    // ticket would otherwise tell the manager "需求 R2：闲聊" and drop the
    // reminder to convert R1.
    const ticket = core.tickets.openTicket(group) ?? core.tickets.latestTicket(group)
    const ticketLine = ticket === undefined
      ? ''
      : `需求 ${ticket.id}：${core.ticketStateLabel(ticket)}` +
        (ticket.status === 'new' ? ' —— 先把这张单转化掉，再干别的' : '') + '\n'
    // Approval is a per-group switch, and the manager is the one who has to act
    // on it: in manual mode 「认可啊」means nothing until the card is clicked.
    const modeLine = group.approvalMode === 'manual'
      ? '认可方式：手工 —— 用户点需求卡片上的「认可」才算通过，别从他的回复里推断，也别催他去说话\n'
      : '认可方式：自动 —— 用户回一句认可就算通过\n'
    // A manager born under an older prompt still carries it as its first
    // message, and history cannot be edited: it kept saying "加入监督名单"
    // long after that roster was deleted. Re-deliver the current rules once,
    // marked as the version that wins, on top of this wake.
    const rulesStale = group.promptRevision !== PROMPT_REVISION
    if (rulesStale) group.promptRevision = PROMPT_REVISION
    const rulesBlock = rulesStale
      ? `【规则已更新 · 以这份为准，你之前收到的旧规则全部作废】\n${SUPERVISOR_PROMPT}\n\n`
      : ''
    const message = {
      id: crypto.randomUUID(),
      role: 'user',
      source: { kind: 'groupchat', group: group.key, from: '系统', at: Date.now() },
      content: [{ type: 'text', text:
        rulesBlock +
        `[群聊 · ${group.name}] ${why}。\n` + ticketLine + modeLine +
        '`groupchat_read` 看上下文：要验收就自己核实 → 不达标在 `groupchat_post` 里 @它、说清哪条要改；' +
        '达标就说「通过」；不需要你表态就别吭声。' }],
    }
    // Running: inject into the live round (it reads this at its next step).
    // Anything else: followup — that is the wake that starts a new round.
    if (agent.status === 'running') {
      try {
        agent.inject(message)
      } catch (error) {
        core.safeWarn('groupchat: injecting into the running supervisor failed', error)
      }
    } else {
      agent.followup(message)
    }
    return agent
  }

  // ------------------------------------------------------------- boot sweep

  /**
   * Warm the nick table and re-attach supervisors.
   *
   * Behind `ctx.inject(['agents'])` on purpose: the seed callback reads
   * `ctx.agents`, and a required-service getter THROWS when the fiber is not
   * active (service not mounted yet, or shutdown already started). Accessing it
   * from a bare promise continuation at boot is what crashed the whole app with
   * "cannot get required service 'agents' in inactive context".
   */
  function seedAndAdopt() {
    // Sessions that were already running before this plugin loaded. Doing this
    // here (and not at apply time) is what makes the read safe.
    try {
      for (const agent of ctx.agents.list()) {
        if (agent.status === 'running') handleStatus(agent, 'running')
      }
    } catch (error) {
      core.safeWarn('groupchat: initial agent sweep skipped', error)
    }
    void core.store.seedKnownSessions().then(() => {
      try {
        for (const group of groups.values()) adoptSupervisor(group)
      } catch (error) {
        core.safeWarn('groupchat: supervisor adoption skipped (context inactive)', error)
      }
    })
  }

  return {
    composeAgentLaunch,
    handleStatus,
    adoptSupervisor,
    ensureSupervisor,
    createSupervisor,
    createMember,
    createDispatchedMember,
    inviteInto,
    resumeAgent,
    findMemberByNick,
    deliverTask,
    queueForSupervisor,
    notifySupervisor,
    notifyOffline,
    wakeSupervisor,
    seedAndAdopt,
  }
}

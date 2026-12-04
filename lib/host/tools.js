/**
 * dsh-groupchat — the six tools agents get.
 *
 * `groupchat_post` / `read` / `members` are for everyone in a group;
 * `groupchat_requirement` / `dispatch` are the supervisor's alone and say so
 * in their own error text; `groupchat_nick` belongs to the session rather than
 * to a group, so it takes no `group` argument.
 */

import {
  GLOBAL_KEY,
  GLOBAL_NAME,
  REVIEWER_NAME,
  SUPERVISOR_NAME,
  TEXT_BUDGET,
  TEXT_CAP,
} from './constants.js'
import { bodyText, clip, isReservedName, linesOf, ticketStateLabel } from './util.js'

export function createTools(core) {
  const { ctx, groups, knownSessions } = core

  /** The calling agent, or a thrown error the model can read. */
  function requireAgent(exec) {
    if (!exec.agent) throw new Error('groupchat 工具需要一个发起调用的 agent 会话')
    return exec.agent
  }

  /** The project group the calling agent belongs to (auto-ensures it exists). */
  function groupOfAgent(agent) {
    const proj = core.store.projectKeyOf(agent)
    if (proj === null) throw new Error('这个会话没有工作目录，进不了任何群')
    return core.store.ensureGroupNamed(proj.key, proj.base, proj.cwd)
  }

  /**
   * Every group this agent is currently a member of, project group first.
   *
   * A session can be in both: its own project group (automatic) and the global
   * group (by invitation). A tool that targets "my group" has to say which,
   * else the two would be indistinguishable to the model.
   */
  function groupsOfAgent(agent) {
    const out = []
    const proj = core.store.projectKeyOf(agent)
    if (proj !== null) out.push(core.store.ensureGroupNamed(proj.key, proj.base, proj.cwd))
    const global = groups.get(GLOBAL_KEY)
    if (global !== undefined && global.members.has(agent.id)) out.push(global)
    return out
  }

  /**
   * Resolve a tool's optional `group` argument.
   *
   *  * omitted / '项目' -> the project group
   *  * '全局' / the global group's name -> the global group, but ONLY when the
   *    agent was invited into it; membership is never granted by asking.
   */
  function resolveTargetGroup(agent, selector) {
    const proj = groupOfAgent(agent)
    if (selector === undefined || selector === null || selector === '') return proj
    const want = String(selector).trim()
    if (want === '项目' || want === proj.name || want === proj.key) return proj
    const global = groups.get(GLOBAL_KEY)
    if (global !== undefined && (want === '全局' || want === GLOBAL_NAME || want === GLOBAL_KEY)) {
      if (!global.members.has(agent.id)) {
        throw new Error('你不在全局群聊里 —— 只有用户 @你 才能把你拉进去')
      }
      return global
    }
    throw new Error(`找不到群「${want}」。可用的群：${groupsOfAgent(agent).map(g => g.name).join('、')}`)
  }

  function nickOfAgent(group, agent) {
    return group.members.get(agent.id)?.nick
      ?? knownSessions.get(agent.id)?.nick
      ?? core.store.sessionTitleOf(agent)
      ?? `会话-${String(agent.id).replace(/^session-/, '').slice(0, 6)}`
  }

  /** Shared output contract: one JSON value rendered into a single text block. */
  function textOutput(render) {
    return {
      schema: { type: 'object', additionalProperties: true },
      render: (args, value) => [{ type: 'text', text: render(value) }],
    }
  }

  const GROUP_PARAM = {
    type: 'string',
    description:
      '发到哪个群，省略=你所在项目的群聊。「全局」=全局群聊（跨工作区，只在你被用户拉入后才可用）。',
  }

  ctx.tools.register({
    name: 'groupchat_post',
    description:
      '在群聊里通报消息，用来**避免和其他成员撞车**（谁在动什么文件、占着什么资源）。' +
      '群聊不是协作关系：其他成员默认与你各自独立，不是队友，不要指挥别人、也不要为配合别人改自己的任务。' +
      `**每条最多 ${TEXT_BUDGET} 字**，超出的部分会被截断 —— 长内容分几条发，或者写进文件、只在群里说路径。` +
      '群里所有在线成员（含用户）都会看到（他们收到的是截断预览，全文要调 groupchat_read）。' +
      '@成员昵称 是点名标记。先用 groupchat_members 看谁在线、名字怎么写。',
    parameters: {
      type: 'object',
      properties: {
        message: { type: 'string', description: `要发到群里的内容，最多 ${TEXT_BUDGET} 字。` },
        group: GROUP_PARAM,
      },
      required: ['message'],
    },
    output: textOutput(v => v.ok
      ? `已发到群「${v.group}」（${v.online} 人在线）。`
        + (v.truncated
          ? `\n「${v.keptTail}」之后的内容被截断 —— 接着发剩下的，别重发。`
          : '')
        + (v.unwoken.length > 0 ? `\n${v.unwoken.join('、')} 不在线，消息已留在群里。` : '')
        + (v.unknown.length > 0 ? `\n${v.unknown.join('、')} 不是群成员，这个 @ 没有落到任何人身上。` : '')
      : `发送失败：${v.error}`),
    execute(args, exec) {
      try {
        const agent = requireAgent(exec)
        const group = resolveTargetGroup(agent, args.group)
        const from = { kind: 'agent', name: nickOfAgent(group, agent), sessionId: agent.id }
        // Reject before posting: a missing body must come back as an error the
        // agent can act on, not as a group message reading "undefined".
        const body = bodyText(args.message).trim()
        if (body === '') {
          return { ok: false, error: 'message 不能为空', unwoken: [], unknown: [], truncated: false }
        }
        const msg = core.post.postMessage(group, from, args.message)
        if (msg === null) {
          return { ok: false, error: 'message 不能为空', unwoken: [], unknown: [], truncated: false }
        }
        // Which @s named a known-but-offline session, and which named nobody at
        // all? Both are facts about this post, not explanations of who is
        // allowed to wake whom — the sender only needs to know its @ landed on
        // air.
        const unwoken = []
        const unknown = []
        for (const nick of msg.mentions) {
          if (nick === '我' || nick === '用户') continue
          const target = core.store.findKnownByNick(group, nick)
          if (target === null) { unknown.push(nick); continue }
          if (!group.members.has(target.sessionId)) unwoken.push(nick)
        }
        // Counted in code points, exactly like `clip` — a JS `.length` would
        // report a wrapped emoji as two characters and claim a 250-char message
        // was truncated. The tail is echoed back so the sender knows precisely
        // which sentence to continue from.
        const points = [...body]
        const truncated = points.length > TEXT_CAP
        return {
          ok: true, group: group.name, online: group.members.size, unwoken, unknown,
          truncated,
          keptTail: truncated ? points.slice(Math.max(0, TEXT_CAP - 24), TEXT_CAP).join('') : '',
          dropped: truncated ? points.length - TEXT_CAP : 0,
        }
      } catch (error) {
        return { ok: false, error: String(error && error.message || error), unwoken: [], unknown: [], truncated: false }
      }
    },
  })

  ctx.tools.register({
    name: 'groupchat_read',
    description: '读群聊的最近消息（默认 20 条），附成员名单。默认读你所在项目的群聊。',
    parameters: {
      type: 'object',
      properties: {
        count: { type: 'integer', description: '要读多少条最近消息，默认 20，最多 100。' },
        group: GROUP_PARAM,
      },
    },
    output: textOutput(v => v.ok ? v.text : `读取失败：${v.error}`),
    execute(args, exec) {
      try {
        const agent = requireAgent(exec)
        const group = resolveTargetGroup(agent, args.group)
        const count = Math.min(Math.max(Number(args.count) || 20, 1), 100)
        const lines = group.messages.slice(-count).map((msg) => {
          const time = new Date(msg.at).toLocaleTimeString('zh-CN', { hour12: false })
          return msg.kind === 'system' ? `  — ${msg.text} —` : `[${time}] ${msg.name}: ${msg.text}`
        })
        // Online MEMBERS only, and flat — no workspace buckets. This line is
        // "who is reachable right now", and a member with no live driver is
        // not; the per-workspace breakdown belongs in `groupchat_members`,
        // where the model goes to pick an @ target.
        const online = [...group.members.values()]
          .filter(m => m.agent !== null && m.agent !== undefined)
          .map(m => m.nick)
        const onlineText = online.join('、') || '（无）'
        const text = lines.length > 0
          ? `群「${group.name}」最近 ${lines.length} 条（在线：${onlineText}）：\n${lines.join('\n')}`
          : `群「${group.name}」还没有消息（在线：${onlineText}）。`
        return { ok: true, text }
      } catch (error) {
        return { ok: false, error: String(error && error.message || error) }
      }
    },
  })

  /** group key -> display name, rebuilt per call (groups change as sessions run). */
  function projectNamesOf() {
    const out = new Map()
    for (const g of groups.values()) out.set(g.key, g.name)
    return out
  }

  /**
   * The roster as the MODEL should read it: every member, grouped by workspace
   * when the group spans more than one.
   *
   * A project group's members all live in the group's own directory, so the
   * label would be pure repetition — one flat line is right there. The global
   * group is exactly the case where it is load-bearing: two projects can both
   * have a "小深助手" and the nick alone cannot tell an agent which one an @
   * would reach, so names are bucketed under their workspace instead of being
   * strung out with a parenthesised suffix each (which read as noise, and put
   * an un-@-able string like "小深助手（projb）" in front of the model).
   */
  function rosterOf(group, members) {
    if (members.length === 0) return '（无）'
    if (group.global !== true) return members.join('、')
    const projectNames = projectNamesOf()
    const byProject = new Map()
    for (const [sessionId, member] of group.members) {
      if (!members.includes(member.nick)) continue
      const known = knownSessions.get(sessionId)
      const where = known?.project ?? projectNames.get(known?.projectKey) ?? ''
      const names = byProject.get(where) ?? []
      names.push(member.nick)
      byProject.set(where, names)
    }
    // A name in `members` that is no longer in the group is dropped, so the
    // buckets can be empty even though `members` was not — say nothing rather
    // than emitting a blank roster.
    const parts = [...byProject.entries()]
      .map(([where, names]) => (where === '' ? names.join('、') : `${where}：${names.join('、')}`))
    return parts.length === 0 ? '（无）' : parts.join('；')
  }

  ctx.tools.register({
    name: 'groupchat_members',
    description:
      '列出群聊的成员，以及可以 @ 的候选。发言或 @ 之前先调这个，免得 @ 错名字。' +
      '在项目群里，候选就是同目录的会话；在全局群里，名册就是成员本身 —— ' +
      '那个群只能由**用户**拉人，你 @ 不到名单外的人，所以只报谁在群里（跨工作区时按工作区分组）、' +
      '不报任何群外的名字。',
    parameters: {
      type: 'object',
      properties: {
        include_offline: {
          type: 'integer', enum: [0, 1],
          description: '1=同时列出可 @ 的不在线候选（默认），0=只列在线成员。',
        },
        group: GROUP_PARAM,
      },
    },
    output: textOutput(v => v.ok ? v.text : `查询失败：${v.error}`),
    execute(args, exec) {
      try {
        const agent = requireAgent(exec)
        const group = resolveTargetGroup(agent, args.group)
        const includeOffline = args.include_offline !== 0
        const online = [...group.members.entries()]
          .filter(([, m]) => m.agent !== null && m.agent !== undefined)
          .map(([, m]) => m.nick)
        const line = (label, names) => `${label}（${names.length}）：${rosterOf(group, names)}`
        // The global group's candidates are a DIFFERENT thing from a project
        // group's, and pretending otherwise is what produced a useless list.
        // There, membership is a human decision: only the user can add anyone
        // (@ admits an invited session; a name nobody invited is not reachable
        // at all), so enumerating every known session across every workspace
        // just hands the model a roster it cannot act on — and invites it to @
        // people outside the group. Offline MEMBERS are the useful half, and
        // they are named already.
        if (group.global === true) {
          const offlineMembers = [...group.members.entries()]
            .filter(([, m]) => m.agent === null || m.agent === undefined)
            .map(([, m]) => m.nick)
          // Just the buckets. No sentence about who may wake what: it made
          // callers reason about permissions instead of about people.
          return {
            ok: true,
            text: `群「${group.name}」（跨所有工作区，成员只能由用户拉入）\n` +
              line('在线', online) + '\n' +
              (includeOffline ? line('不在线', offlineMembers) : ''),
          }
        }
        // Members with no live driver. They are NOT the same thing as
        // "candidates": the supervisor is a member that is idle almost always,
        // and the old lists dropped it from both sides — excluded from 「在线」
        // for having no agent, excluded from 「候选」 for being a member — so it
        // simply never appeared. Offline members go on their own line.
        const offlineMembers = [...group.members.entries()]
          .filter(([, m]) => m.agent === null || m.agent === undefined)
          .map(([, m]) => m.nick)
        const offline = [...offlineMembers]
        if (includeOffline) {
          const archived = core.store.archivedSet()
          for (const [sessionId, known] of knownSessions) {
            if (known.projectKey !== group.key) continue
            if (group.members.has(sessionId)) continue
            if (archived.has(sessionId)) continue // archived chats are not @-able
            offline.push(known.nick)
          }
        }
        // No explanation of WHO may wake whom — that sentence used to send the
        // model off trying to work out its own permissions. The label just says
        // what the bucket is.
        return {
          ok: true,
          text: `群「${group.name}」\n` + line('在线', online) + '\n' +
            (includeOffline || offlineMembers.length > 0
              ? line('不在线', offline)
              : '') +
            supervisorNoteOf(group),
        }
      } catch (error) {
        return { ok: false, error: String(error && error.message || error) }
      }
    },
  })

  /**
   * One line telling the model this group has a manager, if it has one.
   *
   * Omitted entirely for the vast majority of groups. Kept to a fact — the
   * manager sees every message — because anything more detailed either repeats
   * what the manager's own prompt says or hints at limits other members have.
   */
  function supervisorNoteOf(group) {
    if (core.store.supervisorMemberOf(group) === undefined) return ''
    const ticket = core.tickets.openTicket(group) ?? core.tickets.latestTicket(group)
    const line = ticket === undefined ? '' : `\n需求 ${ticket.id}：${ticketStateLabel(ticket)}`
    return `\n本群有${SUPERVISOR_NAME}：群里每条消息都会叫它起来。${line}`
  }

  /**
   * The requirement tool: the manager's half of the plan-mode contract.
   *
   * `convert` is the ONLY way a ticket leaves `new`, and it is what makes the
   * manager's understanding visible to the user before anything runs. It posts
   * the conversion into the group as the manager's own message, because that is
   * what the user replies to — and the approval judge reads that reply.
   *
   * Fields are validated here rather than trusted: a conversion without a goal
   * or without a single acceptance item is not "understanding", it is a
   * sentence, and letting it through would make the gate decorative.
   */
  ctx.tools.register({
    name: 'groupchat_requirement',
    description:
      `需求单：用户每发一条消息，系统就开一张（R1、R2…）。**只有${SUPERVISOR_NAME}能调**。` +
      'action="convert" 把一张单转化成 目标 / 验收标准 / 限制条件 / 交付物，贴到群里等用户认可；' +
      '用户认可之前 `groupchat_dispatch` 会被直接拒绝。' +
      'action="list" 看所有单子和状态。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['convert', 'list'], description: 'convert=转化需求；list=看所有需求单。' },
        requirement: { type: 'string', description: '需求单号，例如 R2。省略 = 最新一张「待转化」的。' },
        kind: {
          type: 'string', enum: ['work', 'no_requirement'],
          description: 'work=确实有活要干；no_requirement=用户只是闲聊 / 提问，没有要你做的事。',
        },
        goal: { type: 'string', description: '要达成什么，一句话。' },
        // Strings, NOT arrays, on purpose: a long array of Chinese sentences is
        // where the model's JSON breaks ("Expected ',' or '}' after array
        // element") and the whole call dies at the host parser before this tool
        // ever runs. One string with newlines has no commas to forget.
        acceptance: { type: 'string', description: '验收标准：一行一条，用换行分隔（不要写成数组）。' },
        constraints: { type: 'string', description: '限制条件：一行一条，用换行分隔（不要写成数组）。' },
        deliverable: { type: 'string', description: '交付物：改哪些文件 / 产出什么。' },
        group: GROUP_PARAM,
      },
      required: ['action'],
    },
    output: textOutput(v => v.ok ? v.text : `操作失败：${v.error}`),
    execute(args, exec) {
      try {
        const agent = requireAgent(exec)
        const group = resolveTargetGroup(agent, args.group)
        if (!core.store.isSupervisorOf(group, agent.id)) {
          return { ok: false, error: `只有本群的${SUPERVISOR_NAME}才能操作需求单` }
        }
        const tickets = core.tickets
        if (args.action === 'list') {
          if (group.requirements.length === 0) return { ok: true, text: '还没有需求单。' }
          return {
            ok: true,
            text: group.requirements.map(ticket =>
              `${ticket.id} · ${ticketStateLabel(ticket)}${ticket.converted === null ? '' : ` · ${ticket.converted.goal}`}\n  原话：${clip(ticket.raw, 100)}`,
            ).join('\n'),
          }
        }
        if (args.action !== 'convert') return { ok: false, error: 'action 只能是 convert 或 list' }
        const ticket = args.requirement === undefined || String(args.requirement).trim() === ''
          ? [...group.requirements].reverse().find(t => t.status === 'new')
          : tickets.ticketById(group, args.requirement)
        if (ticket === undefined) {
          return { ok: false, error: '没有这张需求单 —— 先用 action="list" 看单号' }
        }
        if (ticket.status !== 'new') {
          return { ok: false, error: `需求 ${ticket.id} 已经转化过了（${ticketStateLabel(ticket)}），等用户回应` }
        }
        const kind = args.kind === 'no_requirement' ? 'no_requirement' : 'work'
        if (kind === 'no_requirement') {
          ticket.status = 'closed'
          ticket.kind = kind
          ticket.convertedAt = Date.now()
          core.store.sys(group, `需求 ${ticket.id}：用户这句话不需要动手（${clip(ticket.raw, 40)}）`)
          return { ok: true, text: `已把 ${ticket.id} 标记为「无需处理」。` }
        }
        const goal = typeof args.goal === 'string' ? args.goal.trim() : ''
        // Accept both shapes: the schema asks for a newline-separated string, but
        // an older prompt (or a model that ignores the schema) may still send an
        // array. Normalising here keeps both working.
        const acceptance = linesOf(args.acceptance)
        const constraints = linesOf(args.constraints)
        const deliverable = typeof args.deliverable === 'string' ? args.deliverable.trim() : ''
        if (goal === '') return { ok: false, error: 'goal 不能为空 —— 一句话说清用户要达成什么' }
        if (acceptance.length === 0) {
          return { ok: false, error: 'acceptance 至少一条 —— 没有验收标准就等于没理解' }
        }
        ticket.kind = kind
        ticket.converted = { goal, acceptance, constraints, deliverable }
        ticket.convertedAt = Date.now()
        ticket.status = 'awaiting'
        // The conversion becomes the manager's own message in the group: the
        // user replies to THIS, and the approval judge reads it against the
        // ticket's original words.
        // Posted as 需求评审, not as the manager: see REVIEWER_NAME.
        core.post.postMessage(group, { kind: 'agent', name: REVIEWER_NAME }, tickets.ticketCard(ticket))
        // No quality verdict here on purpose: whether this conversion says what
        // the user meant is the USER's call — they reply, and that reply is what
        // opens the gate. The judge only enforces "no approval, no execution".
        return {
          ok: true,
          text: `已把 ${ticket.id} 转化成需求并贴到群里，等用户认可。\n` +
            '认可前不要派活 —— `groupchat_dispatch` 会因为单子未认可被拒绝。',
        }
      } catch (error) {
        return { ok: false, error: String(error && error.message || error) }
      }
    },
  })

  /**
   * Task dispatch — the supervisor's second job. It is the ONLY agent that may
   * create a session: an ordinary member's @ is a plain mention and creation
   * stays human-only, but the supervisor is the user's delegated hand, and
   * "requirement arrived, nobody is on it" is exactly the case this covers.
   *
   * HARD GATE: a dispatch must name an APPROVED ticket. This is the one rule
   * that cannot live in a prompt — "不要提前开工" is advice, whereas a tool that
   * refuses is a wall. The requirement id also makes every dispatched session
   * traceable back to the sentence the user actually approved.
   */
  ctx.tools.register({
    name: 'groupchat_dispatch',
    description:
      `把一个任务派出去。**只有${SUPERVISOR_NAME}能调**。` +
      '`target` 决定派给谁：' +
      '- 填了已有成员的昵称 → **交给它**（正在跑就插进它下一步，空闲就当场叫醒），不新建会话；' +
      '- 不填 → 新建一个成员，把任务交给它。' +
      '`purpose` 决定两种用法：' +
      '- `"work"`（默认）：执行任务。`requirement` 必填，且那张单必须已被用户认可，否则直接拒绝。' +
      '- `"research"`：**派人去查资料 / 看代码来支撑需求转化**。不需要认可，转化阶段随时可用；' +
      '  派出去的成员只做只读调查，结论回群里。' +
      '用于「用户提了需求、这个需求又没安排给谁」的情况：接不接、怎么派由你判断；' +
      '已经有人在做了、或用户只是要你看住时，不要重复造人 —— 派给现成的人就填 `target`。' +
      '任务描述要写全（目标、验收标准、限制条件）—— 新会话看不到你和用户的对话，只会收到你写的这段字。' +
      '全局群聊不能派（新会话需要一个工作区目录，全局群没有）。',
    parameters: {
      type: 'object',
      properties: {
        purpose: {
          type: 'string', enum: ['work', 'research'],
          description: 'work=执行任务（需要已认可的需求单）；research=只做调查，用来支撑需求转化（不需要认可）。',
        },
        requirement: { type: 'string', description: '需求单号（例如 R2）。purpose=work 时必填且必须已被用户认可；research 时可省略。' },
        task: { type: 'string', description: '要派发的任务全文：目标、验收标准、限制条件。' },
        target: { type: 'string', description: '可选：派给**已有**成员，填它的昵称。填了就唤醒那个会话、不新建成员；不填则新建一个。' },
        name: { type: 'string', description: '可选：给新成员指定名字（1~32 个字符，不能与群内已有名字重复）。不填则由它自己取名。' },
        group: GROUP_PARAM,
      },
      required: ['task'],
    },
    output: textOutput(v => v.ok ? v.text : `派发失败：${v.error}`),
    async execute(args, exec) {
      try {
        const agent = requireAgent(exec)
        const group = resolveTargetGroup(agent, args.group)
        if (!core.store.isSupervisorOf(group, agent.id)) {
          return { ok: false, error: `只有本群的${SUPERVISOR_NAME}才能派发任务` }
        }
        if (group.global === true) {
          return { ok: false, error: '全局群聊不能派发任务 —— 新会话需要一个工作区目录，全局群没有' }
        }
        const tickets = core.tickets
        const sessions = core.sessions
        const purpose = args.purpose === 'research' ? 'research' : 'work'
        let ticket
        if (purpose === 'work') {
          const ticketId = String(args.requirement ?? '').trim()
          if (ticketId === '') {
            return { ok: false, error: 'purpose="work" 时 requirement 必填 —— 先转化需求，等用户认可，再按单号派活' }
          }
          ticket = tickets.ticketById(group, ticketId)
          if (ticket === undefined) {
            return { ok: false, error: `没有需求单「${ticketId}」—— 先用 groupchat_requirement list 看单号` }
          }
          if (ticket.status !== 'approved') {
            return {
              ok: false,
              error: `需求 ${ticket.id} 还没被用户认可（当前：${ticketStateLabel(ticket)}），不能派活。` +
                '先把需求贴到群里等用户认可；只是要查资料来支撑转化，用 purpose="research"',
            }
          }
        } else {
          const ticketId = String(args.requirement ?? '').trim()
          if (ticketId !== '') {
            ticket = tickets.ticketById(group, ticketId)
            if (ticket === undefined) {
              return { ok: false, error: `没有需求单「${ticketId}」—— 先用 groupchat_requirement list 看单号` }
            }
          }
        }
        const task = String(args.task ?? '').trim()
        if (task === '') {
          return { ok: false, error: 'task 不能为空 —— 把任务写全：目标、验收标准、限制条件' }
        }
        // Research is a READ-ONLY errand: the newcomer must know that in its
        // first sentence, because the point is to inform the conversion, not to
        // start changing the workspace before the user approved anything.
        const brief = purpose === 'research'
          ? `【只调研，不要改任何文件、不要跑会改工作区的命令】${task}\n` +
            `产出：把结论和依据发到群里，@${SUPERVISOR_NAME}`
          : task
        // Existing session: hand the task order to it instead of building a new
        // member. An @ is only a nudge — this carries the requirement number and
        // the acceptance criteria, and it wakes an idle session on the way.
        const target = String(args.target ?? '').trim()
        if (target !== '') {
          // Members are "sessions that are running right now", so an idle
          // session of this project is NOT in the roster — dispatching to it used
          // to fail with「还没有别人」even though the session was one keystroke
          // away. Fall back to the project's known sessions and resume it.
          let found = sessions.findMemberByNick(group, target)
          if (found === undefined) {
            const known = core.store.findKnownByNick(group, target)
            if (known !== null) {
              const resumed = await sessions.resumeAgent(known.sessionId)
              if (resumed !== undefined) {
                const member = { nick: known.nick, agent: resumed, joinedAt: Date.now(), invited: true }
                group.members.set(known.sessionId, member)
                group.dormant = false
                found = { sessionId: known.sessionId, member }
                core.store.sys(group, `${SUPERVISOR_NAME} 叫醒了「${known.nick}」`)
              }
            }
          }
          if (found === undefined) {
            const names = [...new Set([
              ...[...group.members.values()].map(entry => entry.nick),
              ...[...knownSessions.entries()]
                .filter(([sessionId, known]) => !core.store.archivedSet().has(sessionId) &&
                  (group.global === true || known.projectKey === group.key))
                .map(([, known]) => known.nick),
            ])].filter(nick => nick !== SUPERVISOR_NAME)
            return {
              ok: false,
              error: `这个群里没有叫「${target}」的会话。现有：${names.join('、') || '（还没有别人）'}`,
            }
          }
          if (found.sessionId === group.supervisorId) {
            return { ok: false, error: `不能把任务派给${SUPERVISOR_NAME}自己 —— 你的活是验收和派活` }
          }
          const delivered = await sessions.deliverTask(group, found.member, found.sessionId, brief, ticket)
          if (delivered === undefined) {
            return { ok: false, error: `「${target}」的会话唤不回来（可能已被删除），换个人，或者不填 target 新建一个` }
          }
          core.store.sys(group, `${SUPERVISOR_NAME} 派活给「${found.member.nick}」` +
            `${ticket === undefined ? '' : `（需求 ${ticket.id}）`}：${clip(task, 60)}`)
          return {
            ok: true,
            text: `已把任务交给「${found.member.nick}」` +
              (delivered.injected ? '（它正在运行，任务会在下一步读到）' : '（它当时不在跑，已经叫醒）') +
              '。它会把进展发到群里，你来验收。',
          }
        }
        // An optional pre-chosen name. It goes through the same gates as
        // `groupchat_nick`: reserved words and duplicates both break @
        // resolution, and this name has to be @-able from day one.
        let name = null
        if (args.name !== undefined && args.name !== null && String(args.name).trim() !== '') {
          name = String(args.name).trim().slice(0, 32)
          if (isReservedName(name)) {
            return { ok: false, error: `「${name}」是保留名（用户 / 创建成员 / ${SUPERVISOR_NAME} / 创建${SUPERVISOR_NAME} / 我），换一个` }
          }
          const clash = core.store.findKnownByNick(group, name)
          if (clash !== null) {
            return { ok: false, error: `这里已经有叫「${name}」的了，@ 会分不清人；换一个好区分的名字` }
          }
        }
        const created = await sessions.createDispatchedMember(group, brief, name, purpose)
        if (purpose === 'research') {
          core.store.sys(group, `${SUPERVISOR_NAME} 派新成员${created.named ? `「${created.nick}」` : '（正在取名）'}去调查：${clip(task, 60)}`)
          return {
            ok: true,
            text: `已创建新成员${created.named ? `「${created.nick}」` : '（它会自己取名，取好名会出现在群消息里）'}，` +
              '派它去做只读调查。它的结论会回到群里，你再据此转化需求。这不算执行，不用等认可。',
          }
        }
        core.store.sys(group, `${SUPERVISOR_NAME} 按需求 ${ticket.id} 派活：${clip(task, 60)}`)
        return {
          ok: true,
          text: `已创建新成员${created.named ? `「${created.nick}」` : '（它会自己取名，取好名会出现在群消息里）'}，` +
            `任务来自已认可的需求 ${ticket.id}，已派给它。它发到群里的进展你会看到。`,
        }
      } catch (error) {
        return { ok: false, error: String(error && error.message || error) }
      }
    },
  })

  // NOTE: there is deliberately no `groupchat_rename` tool. Renaming a project
  // is the user's call alone: the same rename moves the DSH Workspace title,
  // which is a durable change to their sidebar, and an agent deciding that on
  // its own (or being talked into it mid-task) would be reaching outside its
  // remit. The web tab does it instead, and announces it to the group.

  ctx.tools.register({
    name: 'groupchat_nick',
    description:
      '修改你自己在群聊里的显示昵称（别人 @ 你时用的就是这个名字）。' +
      '会话名称会同步改成这个昵称，保持群成员名和会话列表一致；群里会广播一条改名通知。' +
      `${SUPERVISOR_NAME}的名字固定，不能改。`,
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: '你的新昵称，1~32 个字符，建议短一点好 @。' },
      },
      required: ['name'],
    },
    output: textOutput(v => v.ok ? `你的昵称已改为「${v.name}」。` : `改昵称失败：${v.error}`),
    execute(args, exec) {
      try {
        const agent = requireAgent(exec)
        const group = groupOfAgent(agent)
        const name = String(args.name ?? '').trim().slice(0, 32)
        if (name === '') return { ok: false, error: '昵称不能为空' }
        // The supervisor's name is FIXED: `@群管理` has to resolve to exactly
        // one session, so letting it pick another name would break the only way
        // anyone can address it.
        if (core.store.isSupervisorOf(group, agent.id)) {
          return { ok: false, error: `你是${SUPERVISOR_NAME}，名字是固定的，不能改` }
        }
        // Reserved names: '用户' is the human sender, the `创建…` words are
        // commands, and every spelling of the supervisor's name addresses it —
        // a member holding any of them would make @ ambiguous.
        if (isReservedName(name)) {
          return {
            ok: false,
            error: `这个名字是保留字（用户 / 创建成员 / ${SUPERVISOR_NAME} / 创建${SUPERVISOR_NAME} / 我），换一个`,
          }
        }
        // Duplicate names break @ resolution (it targets the first match),
        // so a name another visible session already uses is refused outright.
        // Scoping follows the group: project-local for a project group,
        // across every workspace for the global group.
        const clash = core.store.findKnownByNick(group, name)
        if (clash !== null && clash.sessionId !== agent.id) {
          return { ok: false, error: `这里已经有叫「${name}」的了，@ 会分不清人；换一个好区分的名字` }
        }
        const old = nickOfAgent(group, agent)
        if (name === old) return { ok: true, name }
        // The nick is one per SESSION, so every group it belongs to has to move
        // with it — including the global group when the session was invited.
        // `knownSessions` records the session's PROJECT key, which must not be
        // overwritten by a group that is not its project (the global group).
        for (const g of groupsOfAgent(agent)) {
          const member = g.members.get(agent.id)
          if (member !== undefined) member.nick = name
          core.store.sys(g, `${old} 改名为 ${name}`)
        }
        const prior = knownSessions.get(agent.id)
        const proj = core.store.projectKeyOf(agent)
        // Spread the prior record first: a rename only changes the NICK. The
        // workspace identity (`projectKey` / `project`) must survive — dropping
        // `project` here would blank out the global group's workspace labels.
        knownSessions.set(agent.id, {
          ...prior,
          nick: name,
          projectKey: proj?.key ?? prior?.projectKey ?? group.key,
          project: proj?.base ?? prior?.project,
          lastSeenAt: Date.now(),
        })
        // Keep the session list in sync: the workspace sidebar shows the
        // session title, and the user wants member name == session name.
        try {
          ctx.sessionTitle?.rename?.(agent.session, name)
        } catch (titleError) {
          core.safeWarn('groupchat: session title rename failed', titleError)
        }
        return { ok: true, name }
      } catch (error) {
        return { ok: false, error: String(error && error.message || error) }
      }
    },
  })

  return { resolveTargetGroup, groupOfAgent, groupsOfAgent, nickOfAgent }
}

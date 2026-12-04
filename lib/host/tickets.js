/**
 * dsh-groupchat — requirement tickets, the model judge, and the two gates
 * that keep the manager honest.
 *
 * A ticket is the unit this plugin runs on: one per user message, carried
 * through `new` → `awaiting` (converted, waiting for the user's verdict) →
 * `approved`. The manager may not dispatch anything that is not backed by an
 * approved ticket, and the verdict is READ BY A MODEL — because "行，就这么
 * 干" is approval and "等一下，别动登录" is not, and no keyword list survives
 * contact with how people actually talk. The manual switch turns that reading
 * off and leaves only the click.
 */

import {
  JUDGE_TIMEOUT_MS,
  SUPERVISOR_NAME,
  SUPERVISION_OFF,
} from './constants.js'
import { clip, ticketStateLabel, withTimeout } from './util.js'

export function createTickets(core) {
  const { ctx, groups } = core

  // ------------------------------------------------------------- tickets

  /** The user's last requirement ticket, if any. */
  function latestTicket(group) {
    return group.requirements.length === 0
      ? undefined
      : group.requirements[group.requirements.length - 1]
  }

  function ticketById(group, id) {
    if (typeof id !== 'string' || id.trim() === '') return undefined
    const want = id.trim().toUpperCase()
    return group.requirements.find(ticket => ticket.id.toUpperCase() === want)
  }

  function newTicket(group, text, at, items) {
    const ticket = {
      id: `R${group.requirementSeq}`,
      raw: text,
      // One ticket can hold several jobs ("改登录 + 换标题"). Keeping them in one
      // ticket means one conversion, one approval, one dispatch thread — which
      // is the point: the user approves what they meant, not a fragment.
      items: Array.isArray(items) && items.length > 0 ? items.slice() : [text],
      at,
      status: 'new',
      kind: null,
      converted: null,
      convertedAt: 0,
      approvedAt: 0,
      closedAt: 0,
      // The last conversion the user sent back, kept so the board can show
      // WHAT was rejected instead of only that something was.
      rejected: null,
      // True until the classifier says whether this is chat or work. While it
      // is set the tool gate stays out of the way: judging a manager against a
      // ticket nobody has classified yet would block it for answering "1+1".
      classifying: true,
      // How many times the manager has been interrupted for this ticket. Capped
      // so a manager that refuses to convert cannot become an endless loop.
      strikes: 0,
    }
    group.requirementSeq += 1
    group.requirements.push(ticket)
    return ticket
  }

  /** The one ticket still in play. There is never more than one by design. */
  function openTicket(group) {
    for (let i = group.requirements.length - 1; i >= 0; i -= 1) {
      const ticket = group.requirements[i]
      if (ticket.status === 'new' || ticket.status === 'awaiting') return ticket
    }
    return undefined
  }

  /** The card the manager's conversion is posted as. */
  function ticketCard(ticket) {
    const c = ticket.converted ?? {}
    const row = (label, value) => (value === '' ? '' : `\n${label}：${value}`)
    return `需求 ${ticket.id} · ${ticketStateLabel(ticket)}` +
      row('目标', c.goal ?? '') +
      ((c.acceptance ?? []).length === 0 ? '' : `\n验收：${c.acceptance.map((x, i) => `${i + 1}) ${x}`).join(' ')}`) +
      row('限制', (c.constraints ?? []).join('；')) +
      row('交付', c.deliverable ?? '') +
      (ticket.status === 'awaiting' ? '\n（认可或要改，直接回我一句）' : '')
  }

  /** Is the requirement machinery switched on for this group? */
  function supervisionOn(group) {
    return group.supervision !== SUPERVISION_OFF
  }

  // --------------------------------------------------------- user verdicts

  /**
   * The user's click on the card. Only a converted, still-waiting ticket can
   * be approved — `new` has nothing to agree with yet, `approved` is done.
   */
  function approveTicket(group, ticket) {
    if (ticket.status !== 'awaiting') return { ok: false, error: 'not-awaiting', status: ticket.status }
    ticket.status = 'approved'
    ticket.approvedAt = Date.now()
    core.store.sys(group, `用户手工认可了需求 ${ticket.id}`)
    void core.sessions.notifySupervisor(
      group,
      `用户点了「认可」—— 需求 ${ticket.id} 已通过，可以开工（派活要用 ${ticket.id} 这个单号）`,
    )
    return { ok: true, ticket: ticket.id }
  }

  /**
   * Send a conversion back for another round.
   *
   * The reason matters more than the state change: a ticket that goes back to
   * `new` with nothing said would be re-converted into the same thing, and the
   * user would have to explain themselves twice. The note is appended to the
   * ticket's own words, so the manager reads one merged requirement.
   */
  function rejectTicket(group, ticket, note) {
    if (ticket.status !== 'awaiting' && ticket.status !== 'approved') {
      return { ok: false, error: 'not-rejectable', status: ticket.status }
    }
    const why = String(note ?? '').trim()
    ticket.rejected = {
      at: Date.now(),
      note: why,
      goal: ticket.converted?.goal ?? '',
      acceptance: ticket.converted?.acceptance ?? [],
    }
    ticket.status = 'new'
    ticket.kind = null
    ticket.converted = null
    ticket.convertedAt = 0
    ticket.approvedAt = 0
    ticket.strikes = 0
    if (why !== '') ticket.raw = `${ticket.raw}\n【用户退回】${why}`
    core.store.sys(group, why === ''
      ? `用户退回了需求 ${ticket.id}，等待重新转化`
      : `用户退回了需求 ${ticket.id}：${clip(why, 60)}`)
    void core.sessions.notifySupervisor(
      group,
      `用户退回了需求 ${ticket.id}${why === '' ? '' : `（${clip(why, 80)}）`} —— 重新转化，别接着干旧的`,
    )
    return { ok: true, ticket: ticket.id }
  }

  /** Drop a ticket for good: nothing to convert, nothing to dispatch. */
  function closeTicket(group, ticket, note) {
    if (ticket.status === 'closed') return { ok: false, error: 'already-closed', status: ticket.status }
    const why = String(note ?? '').trim()
    ticket.status = 'closed'
    ticket.closedAt = Date.now()
    core.store.sys(group, why === ''
      ? `用户关闭了需求 ${ticket.id}`
      : `用户关闭了需求 ${ticket.id}：${clip(why, 60)}`)
    void core.sessions.notifySupervisor(
      group,
      `用户关闭了需求 ${ticket.id}${why === '' ? '' : `（${clip(why, 80)}）`} —— 这件事不做了，别再派活`,
    )
    return { ok: true, ticket: ticket.id }
  }

  // ------------------------------------------------------------- the judge

  /**
   * One small model call, no session, no history: `ctx.llm.stream` is the same
   * API the agent loop itself uses, and a judge needs nothing more than a
   * provider + model + two strings.
   *
   * Returns the parsed JSON object, or null on any failure (no llm service,
   * timeout, provider error, non-JSON answer). NULL MUST MEAN "DON'T BLOCK":
   * a judge that cannot answer must never freeze the group or punish anyone.
   */
  async function judgeJson(system, user) {
    let llm
    try {
      llm = ctx.llm
    } catch {
      return null // the fiber is gone; a judge has nothing to say
    }
    if (llm === undefined || typeof llm.stream !== 'function') return null
    let selection
    try {
      selection = ctx.agentDefaultModel.currentSelection()
    } catch (error) {
      core.safeWarn('groupchat: judge has no model selection', error)
      return null
    }
    if (selection === undefined || selection === null) return null
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), JUDGE_TIMEOUT_MS)
    try {
      const stream = llm.stream({
        provider: selection.provider,
        model: selection.model,
        ...(selection.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort }),
        system,
        messages: [{ role: 'user', content: [{ type: 'text', text: user }] }],
        maxTokens: 300,
        temperature: 0,
        signal: controller.signal,
      })
      let out = ''
      for await (const chunk of stream) {
        if (chunk !== null && chunk !== undefined && chunk.type === 'text-delta' && typeof chunk.text === 'string') {
          out += chunk.text
        }
      }
      const parsed = parseJudgeJson(out)
      if (parsed === null) core.safeWarn(`groupchat: judge answered non-JSON: ${clip(out, 120)}`)
      return parsed
    } catch (error) {
      core.safeWarn('groupchat: judge call failed', error)
      return null
    } finally {
      clearTimeout(timer)
    }
  }

  function parseJudgeJson(text) {
    if (typeof text !== 'string') return null
    const start = text.indexOf('{')
    const end = text.lastIndexOf('}')
    if (start < 0 || end <= start) return null
    try {
      const value = JSON.parse(text.slice(start, end + 1))
      return value !== null && typeof value === 'object' ? value : null
    } catch {
      return null
    }
  }

  function conversionDump(converted) {
    const c = converted ?? {}
    return [
      `目标：${c.goal ?? ''}`,
      `验收标准：${(c.acceptance ?? []).join('；') || '（空）'}`,
      `限制条件：${(c.constraints ?? []).join('；') || '（无）'}`,
      `交付物：${c.deliverable ?? '（未写）'}`,
    ].join('\n')
  }

  /**
   * The first-stage judgement — ONE call, and it is handed the open ticket.
   *
   * The previous version judged the message in isolation, so "桌面" (an answer
   * to the manager's own question about R1) looked like a brand-new one-word
   * requirement. The question asked now is relational: is this sentence about
   * the ticket already open, or a different piece of work?
   *
   * The code below only routes on the answer; every threshold lives in the
   * prompt, not in a rule table here.
   *
   * @param {boolean} manual - true when only a click on the card can approve.
   *   In that mode the judge is deliberately told NOT to read approval out of
   *   words: the same sentence ("认可啊") must not mean different things
   *   depending on which switch is on.
   */
  function flowJudgePrompt(manual) {
    return [
      '你是群聊的需求流程判定器。输入是：当前未结束的需求单（可能没有）、最近的对话、用户刚才说的话。',
      '【最近的对话】是语境：用它判断「这个」「下面」「Cannon」这类指代到底指什么，别只读最后一句。',
      '先判断这句话和当前需求单的关系：',
      '- continuation：接着这张单说 —— 回答群管理的追问、补充条件、改要求、表示认可或否决。',
      '  例：单子「打开我的一个文件夹」（待转化），用户回「桌面」→ continuation，并且补上了缺的对象。',
      '- new：是另一件事，和这张单无关。',
      '- chat：不涉及任何动作的闲聊 / 简单问答（「在吗」「1+1 等于几」）。',
      'relation=new 或没有单子时，再判断：',
      '- convert：要不要走需求转化。**任何要在工作区里做动作的都要**（包括一步就能做完的）。',
      '- approve_required：转化之后、动手前，要不要用户再确认。**看对象有没有被确定**：',
      '  · 不需要（false）：对象已经在话里点明，或者由当前工作区唯一确定 ——「打开工作区文件夹」（就是当前 cwd）、',
      '    「跑一下测试」、「看看 index.html」。动作单一、能撤回，就别再拦一道。',
      '  · 需要（true）：对象要靠猜（「打开那个文件夹」「改一下那个页面」）、有取舍、有副作用、可能返工。',
      '  注意：这类单子就算 approve_required=false，也必须 convert=true —— 转化是为了把对象写清楚，不是为了拦住它。',
      '- **items：这条消息里其实是几件独立的事，就拆几项（最多 3 项）**。判据是能不能分开验收、分开返工：',
      '  能分开就是两项；只是同一件事的两个方面、或说不清，就合成一项。每项带自己的 text / convert / approve_required。',
      '  「把登录改成短信验证码，另外把首页标题换成 X」→ 两项；「打开文件夹顺便看看里面有什么」→ 一项。',
      ...(manual
        ? [
            'relation=continuation 时：',
            '- **不要判断认可**：认可是用户点在需求卡片上的按钮，你读不出来、也不该猜。',
            '- 这句话只是在附和 / 催 / 说「认可」「行」但没有补充任何内容 → chat。',
            '- 有补充、改了要求 → continuation，并给出 approve_required（以合并后为准）。',
            '**同一时间只会有一张未结束的需求单**：用户新说的事也并进这张单，不另开单。',
            '只输出 JSON：{"relation":"continuation|new|chat",',
            '"items":[{"text":"只保留这件事的原话","convert":true|false,"approve_required":true|false}],"reason":"不超过30字"}',
          ]
        : [
            'relation=continuation 时，再判断：',
            '- approve：这句话是不是在认可当前这份需求理解、可以开工了。',
            '- approve_required：**以「若并进原话」那段合并后的需求为准**。合并后对象清楚、动作单一 → false',
            '  （直接做，别再让用户认可一遍）；合并后仍然含糊 → true。',
            '**同一时间只会有一张未结束的需求单**：用户新说的事也并进这张单，不另开单。',
            '拿不准：有单子就按 continuation，approve=false（宁可多转化一次，也不擅自开工）。',
            '只输出 JSON：{"relation":"continuation|new|chat","approve":true|false,',
            '"items":[{"text":"只保留这件事的原话","convert":true|false,"approve_required":true|false}],"reason":"不超过30字"}',
          ]),
    ].join('\n')
  }

  /** Message text of one session event, or '' when it is not something to show. */
  function eventText(event) {
    const data = event?.data ?? {}
    const source = data.source ?? {}
    if (source.kind === 'groupchat' || source.kind === 'system') return ''
    if (source.form !== undefined) return ''
    const text = (Array.isArray(data.content) ? data.content : [])
      .filter(block => block !== null && block !== undefined && block.type === 'text')
      .map(block => String(block.text ?? ''))
      .join('\n')
      .trim()
    if (text === '') return ''
    if (/<system-reminder>/i.test(text)) return ''
    if (/^\s*Time sampled while preparing turn/i.test(text)) return ''
    if (/^\s*Current runtime context\./i.test(text)) return ''
    return text
  }

  /**
   * What was said lately, both doors.
   *
   * The private transcript is best-effort — it reads the manager's live session
   * log, whose shape belongs to the host. If that fails the user's own lines
   * (recorded on the way in) still make the context readable; a judge that dies
   * here would take the whole message flow with it.
   */
  function recentDirect(group) {
    try {
      const agent = group.supervisorId === undefined ? undefined : ctx.agents.get(group.supervisorId)
      const events = agent?.session?.events
      if (Array.isArray(events)) {
        const out = []
        for (let i = events.length - 1; i >= 0 && out.length < 6; i -= 1) {
          const event = events[i]
          if (event?.type !== 'user/message' && event?.type !== 'assistant/message') continue
          const text = eventText(event)
          if (text === '') continue
          out.push(`${event.type === 'user/message' ? '用户' : '你'}：${clip(text, 120)}`)
        }
        if (out.length > 0) return out.reverse()
      }
    } catch {
      // unreadable session: fall through to what we recorded ourselves
    }
    return group.recentHuman
      .filter(entry => entry.from === 'direct')
      .slice(-6)
      .map(entry => `用户：${clip(entry.text, 120)}`)
  }

  function recentContext(group) {
    const blocks = []
    const spoken = group.messages
      .filter(msg => msg.kind !== 'system')
      .slice(-6)
      .map(msg => `${msg.kind === 'human' ? '用户' : msg.name}：${clip(msg.text, 100)}`)
    if (spoken.length > 0) blocks.push(`【最近群聊】\n${spoken.join('\n')}`)
    const direct = recentDirect(group)
    if (direct.length > 0) blocks.push(`【你和用户的私聊】\n${direct.join('\n')}`)
    return blocks.join('\n\n')
  }

  async function judgeFlow(group, text) {
    const manual = group.approvalMode === 'manual'
    const latest = openTicket(group) ?? latestTicket(group)
    // More than one ticket can be open at a time (a message may carry two
    // independent jobs). Judging against the newest one alone silently attached
    // "认可啊" for R9 onto R11 — R9 then sat at 待认可 forever while the manager
    // begged the user to "点一下按钮".
    const openTickets = group.requirements.filter(ticket => ticket.status === 'new' || ticket.status === 'awaiting')
    const lines = []
    if (openTickets.length === 0) {
      lines.push('未结束的需求单：无')
    } else {
      lines.push(`未结束的需求单（${openTickets.length} 张）：`)
      for (const ticket of openTickets) {
        const gist = ticket.converted === null ? ticket.raw : (ticket.converted.goal ?? ticket.raw)
        lines.push(`- ${ticket.id}（${ticketStateLabel(ticket)}）${clip(gist, 120)}`)
      }
      const ticket = latest
      lines.push(`最近的一张：${ticket.id}（${ticketStateLabel(ticket)}）`)
      lines.push(`它的原话：${clip(ticket.raw, 300)}`)
      if (ticket.converted !== null) lines.push(`它的转化：\n${conversionDump(ticket.converted)}`)
      // The judge must decide `approve_required` on the requirement as it will
      // read AFTER this sentence is merged — deciding it on the first half of a
      // two-part request ("给我翻译下面这个" with nothing below it yet) is how an
      // obviously-clear "translate Cannon" kept being routed into a fresh
      // conversion round.
      lines.push(`若把这句话并进它的原话，完整需求是：\n${clip(ticket.raw, 260)}\n${clip(text, 260)}`)
    }
    const context = recentContext(group)
    if (context !== '') lines.push(context)
    lines.push(`用户刚才说：${clip(text, 300)}`)
    const verdict = await judgeJson(flowJudgePrompt(manual), lines.join('\n\n'))
    const relation = verdict?.relation
    // Which ticket is this sentence about? The judge names it when there is more
    // than one; otherwise the newest is the safe default.
    const named = ticketById(group, typeof verdict?.ticket === 'string' ? verdict.ticket : '')
    const target = named !== undefined && (named.status === 'new' || named.status === 'awaiting')
      ? named
      : latest
    // One message may carry two independent pieces of work. The judge decides
    // how many; the code only creates that many tickets. Cap at 3 — a longer
    // list is a sign it started inventing rather than splitting.
    const items = (Array.isArray(verdict?.items) ? verdict.items : [])
      .filter(item => item !== null && typeof item === 'object')
      .map(item => ({
        text: typeof item.text === 'string' && item.text.trim() !== '' ? item.text.trim() : text,
        convert: item.convert !== false,
        approveRequired: item.approve_required !== false,
      }))
      .slice(0, 3)
    if (items.length === 0) {
      items.push({
        text,
        convert: verdict?.convert !== false,
        approveRequired: verdict?.approve_required !== false,
      })
    }
    return {
      // No answer + an open ticket = treat it as a continuation: merging text
      // into the ticket is recoverable, opening a second ticket is confusing.
      relation: relation === 'new' || relation === 'chat'
        ? relation
        : (target === undefined ? 'new' : 'continuation'),
      // Manual mode: approval is a click, never a sentence. Even if the model
      // answers `approve`, it is dropped here — the switch is the contract.
      approve: manual ? false : verdict?.approve === true,
      ticket: target,
      items,
      reason: typeof verdict?.reason === 'string' ? verdict.reason : '',
    }
  }

  /**
   * There is deliberately NO "was the conversion faithful?" judge.
   *
   * It only ever scolded after the fact: the manager had already read the
   * request and written the card, so a verdict could not improve the plan — it
   * could only cancel the round, and a cancelled round used to leave the ticket
   * `awaiting` and unre-convertible. The user is the judge of whether the
   * conversion says what they meant; the model's job here is narrower: read
   * what the user replied, and stop execution that has no approval behind it.
   */

  const TOOL_GATE_JUDGE = [
    '你是群聊的判定器。用户的需求还没被认可（可能还没转化，也可能转化了、正在等用户点头），群管理现在要执行一个工具调用。',
    '判断这次调用属于哪种：',
    '- allow：在理解需求 / 做准备 —— 读群消息、查成员、读文件、查资料、跑只读命令核实。',
    '- deny：跳过去执行 —— 派活、改文件、写文件、跑会改变工作区或对外有副作用的命令、宣布开工。',
    '注意：allow 只表示"这一步不算违规"，不代表需求已经被认可 —— 它可能还在理解的过程中。',
    '只输出 JSON：{"verdict":"allow|deny","reason":"不超过30字"}',
  ].join('\n')

  async function judgeToolCall(ticket, name, args) {
    let argText = ''
    try {
      argText = clip(JSON.stringify(args ?? null), 400)
    } catch {
      argText = '（无法序列化）'
    }
    const verdict = await judgeJson(
      TOOL_GATE_JUDGE,
      `需求单：${ticket.id}（${ticketStateLabel(ticket)}）\n用户原话：${clip(ticket.raw, 300)}\n\n` +
      `即将调用的工具：${name}\n参数：${argText}`,
    )
    const kind = verdict?.verdict
    return {
      verdict: kind === 'deny' ? 'deny' : 'allow',
      reason: typeof verdict?.reason === 'string' ? verdict.reason : '',
    }
  }

  // --------------------------------------------------------- the two gates

  /**
   * The private-chat race.
   *
   * When the user types into the manager's own conversation the host starts its
   * turn immediately, while the flow judgement is still in flight — so the first
   * step ran without knowing the requirement had just been approved, and the
   * manager asked "要我开始吗" one beat before "用户认可了需求".
   *
   * This holds the step until the judgement settles, then appends the verdict to
   * that same step: the model reads the user's "OK" and what it means together.
   * Group-page messages do not need this — there the judgement already runs
   * before anything wakes the manager.
   */
  function registerPreStep() {
    ctx.on('agent/pre-step', async (payload, next) => {
      let note
      try {
        const agent = payload?.agent
        if (agent === undefined || agent === null) return next()
        const group = core.store.supervisedGroupOf(agent.id)
        if (group === undefined) return next()
        // The batch entering THIS step may already contain the human's message,
        // and `session/event` can fire after pre-step — which is exactly how the
        // manager dispatched a heartbeat before it ever saw `[系统判定]`. Judge
        // here, before the request is derived, and the note lands in the same step.
        const batch = Array.isArray(payload?.messages) ? payload.messages : []
        for (const message of batch) {
          const text = humanTextFrom(message)
          if (text === '') continue
          if (!claimHuman(message)) continue
          try {
            await withTimeout(handleHumanMessage(group, text, { text, fromName: '用户' }, true), 15000)
          } catch {
            // A stuck judge must not hold the model forever; the next message will
            // carry the verdict instead.
          }
          break
        }
        if (group.flowPending !== undefined) {
          try {
            await withTimeout(group.flowPending, 15000)
          } catch {
            // A judge this slow must not hold the turn hostage.
          }
        }
        note = group.stepNote
        group.stepNote = undefined
      } catch (error) {
        core.safeWarn('groupchat: pre-step gate failed', error)
        return next()
      }
      const decision = await next()
      if (note === undefined || decision === undefined || decision.kind !== 'enter') return decision
      return {
        kind: 'enter',
        messages: [...decision.messages, note],
        ...(decision.startsRequestSeries === true ? { startsRequestSeries: true } : {}),
      }
    })
  }

  /**
   * The fallback judgement, sitting exactly where the framework lets a plugin
   * stop a tool call: `tools/pre-execute`.
   *
   * It runs on EVERY tool call the manager makes while a ticket is still
   * `new` — i.e. continuously from "user said something" until "the manager
   * turned it into a requirement", not once per message. That is the whole
   * point of calling it 兜底: a single check after the fact can only scold, a
   * gate can refuse.
   *
   * Cheap by construction:
   *   · reads are allowed without a model call — looking before converting is
   *     exactly what understanding looks like;
   *   · the conversion tool itself is allowed (it IS the compliance);
   *   · dispatch is denied outright (its own hard gate already says why);
   *   · everything else (writes, shells, posts) costs one small judge call.
   *
   * `allow` is not an endorsement of the conversion — the ticket stays `new`
   * until `groupchat_requirement convert` lands, so the gate keeps judging the
   * next call. Whether the conversion actually matches what the user meant is
   * NOT judged here: the user answers that themselves by replying.
   */
  function registerToolGate() {
    ctx.on('tools/pre-execute', async (exec, next) => {
      try {
        const agent = exec?.agent
        if (agent === undefined || agent === null) return next()
        const group = core.store.supervisedGroupOf(agent.id)
        if (group === undefined) return next()
        // Supervision switched off: there is no requirement flow to protect.
        if (!supervisionOn(group)) return next()
        // The ticket IN PLAY, not merely the newest one. A 闲聊 message after an
        // open ticket appends a CLOSED ticket on top, and keying the gate on the
        // newest row silently switched enforcement off for the work still
        // waiting to be converted — the manager could then run bash freely
        // while R1 sat at 待转化.
        const ticket = openTicket(group)
        // Two blocked states, not one: `new` = nothing converted yet, `awaiting` =
        // converted but the user has not said yes. The old check only covered
        // `new`, so a manager sitting on「待你认可」could run bash and edit files
        // freely while it was supposed to be waiting.
        if (ticket === undefined) return next()
        if (ticket.status !== 'new' && ticket.status !== 'awaiting') return next()
        // Still being classified as chat / work. Nothing to enforce yet.
        if (ticket.classifying === true) return next()
        const state = ticket.status === 'awaiting' ? '还没被用户认可' : '还没转化'
        const name = String(exec.name ?? '')
        // Reading, checking, and converting are how a manager earns its way out;
        // making those wait on a model would be counterproductive.
        if (name === 'groupchat_requirement' || name === 'groupchat_read' || name === 'groupchat_members') {
          return next()
        }
        if (name === 'groupchat_dispatch') {
          // Sending someone to LOOK is how a manager understands a requirement it
          // cannot judge yet — research is part of conversion, not execution.
          // Only `purpose: "work"` is an execution and stays closed until the
          // ticket is approved.
          if (exec.arguments?.purpose === 'research') return next()
          const reason = `需求 ${ticket.id} ${state}，不能派活`
          void punishSupervisor(group, ticket, reason)
          return { kind: 'deny', reason }
        }
        const verdict = await judgeToolCall(ticket, name, exec.arguments)
        if (verdict.verdict === 'allow') return next()
        const detail = verdict.reason === '' ? `需求${state}就动手了` : `需求${state}就动手了：${verdict.reason}`
        void punishSupervisor(group, ticket, detail)
        return {
          kind: 'deny',
          reason: `需求 ${ticket.id} ${state}：${detail}\n` +
            (ticket.status === 'awaiting'
              ? '把转化贴在群里等用户回一句；用户认可后才能动手'
              : `先调 groupchat_requirement（action: "convert", requirement: "${ticket.id}"），把用户原话变成目标 / 验收标准 / 限制条件`),
        }
      } catch (error) {
        // A gate that throws must never brick every tool call in the process.
        core.safeWarn('groupchat: tool gate failed; allowing the call', error)
        return next()
      }
    })
  }

  /**
   * Interrupt the manager and make it redo the right thing.
   *
   * `cancel` is the only real termination the framework offers, and it only
   * bites an ACTIVE round — with no activity it is a documented no-op. Called
   * from the gate this is always `mid`, so it really does kill the round it is
   * judging. The followup starts a clean round that carries the reason; the old
   * round's pending work is preserved (`keepInbox`) so nothing the user said is
   * lost.
   *
   * Strikes cap at 2: a manager that keeps skipping conversion must not turn
   * into an endless cancel-wake loop. After that the group hears about it and
   * the decision goes back to the human.
   */
  async function punishSupervisor(group, ticket, why) {
    const sessionId = group.supervisorId
    if (sessionId === undefined) return
    const agent = ctx.agents.get(sessionId)
    if (agent === undefined) return
    ticket.strikes = (ticket.strikes ?? 0) + 1
    if (ticket.strikes > 2) {
      core.store.sys(group, `${SUPERVISOR_NAME} 连续 ${ticket.strikes} 次没先转化需求 ${ticket.id}，已停止强制中断 —— 需要用户介入`)
      return
    }
    const wasRunning = agent.status === 'running'
    if (wasRunning) {
      try {
        agent.cancel({ kind: 'hook', reason: `groupchat: ${why}` }, { keepInbox: true })
        core.store.sys(group, `${SUPERVISOR_NAME} 被中断：${why}`)
      } catch (error) {
        core.safeWarn('groupchat: cancelling the supervisor failed', error)
      }
    }
    void core.sessions.queueForSupervisor(group, async () => {
      if (wasRunning) {
        try {
          await withTimeout(agent.whenIdle(), 8000)
        } catch {
          // A round that refuses to settle must not block the correction.
        }
      }
      agent.followup({
        id: crypto.randomUUID(),
        role: 'user',
        source: { kind: 'groupchat', group: group.key, from: '系统', at: Date.now() },
        content: [{ type: 'text', text:
          `[群聊 · ${group.name}] ${why}。\n` +
          `现在只做一件事：调 \`groupchat_requirement\`（action: "convert", requirement: "${ticket.id}"）` +
          `把需求转化成 目标 / 验收标准 / 限制条件，然后等用户在群里认可。\n` +
          `用户原话：${clip(ticket.raw, 150)}` }],
      })
    })
  }

  // ------------------------------------------------- the human's own words

  /**
   * Ids of direct messages already booked, so a resumed history replay (if the
   * host re-emits old events) cannot manufacture tickets for yesterday's chat.
   */
  const directSeen = core.directSeen

  /**
   * The human text inside one message, or '' when it is not something the user
   * typed. Structural markers first (`kind` / `form`), text patterns second —
   * the host's injected blocks have arrived as ordinary user/message twice.
   *
   * A human message written INTO the manager's own conversation is a
   * requirement entry too: clicking the manager's chip lands you in its
   * session, and from there the host composer talks to it directly — nothing
   * goes through the group page. The manager therefore saw the request but
   * owned no ticket, so its hard gate refused every dispatch and it could only
   * answer "还没有需求单".
   *
   * Only the plugin's own traffic is excluded by name: every message this
   * plugin injects is `kind: 'groupchat'`.
   */
  function humanTextFrom(message) {
    if (message === null || typeof message !== 'object') return ''
    const source = message.source ?? {}
    //  · groupchat — this plugin's own wake / verdict / briefing messages
    //  · system    — system notices
    //  · any `form` — the host's injected context blocks ("Current runtime
    //    context…", "Time sampled while preparing turn…", skill reminders)
    if (source.kind === 'groupchat' || source.kind === 'system') return ''
    if (source.form !== undefined) return ''
    const text = (Array.isArray(message.content) ? message.content : [])
      .filter(block => block !== null && block !== undefined && block.type === 'text')
      .map(block => String(block.text ?? ''))
      .filter(piece => !/^\s*Current runtime context\./i.test(piece))
      .filter(piece => !/This snapshot supersedes earlier runtime-context snapshots/i.test(piece))
      .join('\n')
      .trim()
    if (text === '') return ''
    if (/<system-reminder>/i.test(text)) return ''
    if (/^\s*Time sampled while preparing turn/i.test(text)) return ''
    if (/^\s*Current runtime context\./i.test(text)) return ''
    return text
  }

  /** Claim a message id once, so two entry points cannot both book it. */
  function claimHuman(message) {
    const id = typeof message?.id === 'string' ? message.id : ''
    if (id === '') return true
    if (directSeen.has(id)) return false
    directSeen.add(id)
    if (directSeen.size > 500) directSeen.clear()
    return true
  }

  /**
   * EVERY human message goes through here — group page or the manager's own
   * conversation. One contextual judgement decides what it is, then the code
   * routes:
   *
   *   chat          → 不建流程，直接回答
   *   continuation  → 并进当前单（认可则放行）
   *   new           → 开新单（可能免转化 / 免认可）
   *
   * Everything happens BEFORE the manager is called, so it never starts on a
   * plan the user is still arguing with, and never sees a half-updated ticket.
   *
   * @param {object} group - target group.
   * @param {string} text - what the human said.
   * @param {{ text: string, fromName: string }} msg - origin, for the wake line.
   * @param {boolean} direct - true when the message came from the manager's own
   *   conversation: the host has ALREADY started its turn on the raw text, so
   *   the verdict has to be pushed into that first step (see the pre-step
   *   listener). The group page path judges first and wakes second.
   */
  async function handleHumanMessage(group, text, msg, direct = false) {
    if (!supervisionOn(group)) return
    const task = runHumanMessage(group, text, msg, direct)
    group.flowPending = task
    try {
      await task
    } finally {
      if (group.flowPending === task) group.flowPending = undefined
    }
  }

  function stepNoteMessage(group, note) {
    return {
      id: crypto.randomUUID(),
      role: 'user',
      source: { kind: 'groupchat', group: group.key, from: '系统', at: Date.now() },
      content: [{ type: 'text', text: `[系统判定] ${note}` }],
    }
  }

  async function runHumanMessage(group, text, msg, direct) {
    const verdict = await judgeFlow(group, text)
    // Recorded AFTER the judgement so the current sentence is not duplicated in
    // the context handed to the next one.
    group.recentHuman.push({ from: direct ? 'direct' : 'group', text, at: Date.now() })
    if (group.recentHuman.length > 12) group.recentHuman.splice(0, group.recentHuman.length - 12)
    // The judge names the ticket it thinks this sentence is about; only if it
    // stayed silent do we fall back to the newest one.
    const open = verdict.ticket ?? openTicket(group)
    const why = verdict.reason === '' ? '' : `（${verdict.reason}）`
    const sys = core.store.sys
    const finish = (line, note) => {
      if (direct) {
        // The turn is already running: the note goes INTO this step (see the
        // pre-step listener). Waking it again would only produce a second round
        // — the duplicate「[群聊] 用户认可了…」that arrived after the dispatch.
        group.stepNote = stepNoteMessage(group, note)
        return
      }
      void core.sessions.notifySupervisor(group, line)
    }

    if (verdict.relation === 'chat') {
      if (open !== undefined && open.status === 'awaiting') {
        finish(
          `${msg.fromName} 发了：${clip(text, 80)}（闲聊，需求 ${open.id} 仍待认可，不要开工）`,
          `用户在闲聊；需求 ${open.id} 还没认可，不要开工，正常回话即可`,
        )
        return
      }
      const ticket = newTicket(group, text, Date.now())
      ticket.classifying = false
      ticket.kind = 'chat'
      ticket.status = 'closed'
      ticket.convertedAt = Date.now()
      sys(group, `需求 ${ticket.id}：不需要转化${why}`)
      finish(
        `${msg.fromName} 发了：${clip(text, 80)}（不用转化，直接处理）`,
        '这句话不用转化需求，直接回答',
      )
      return
    }

    // Only an unfinished ticket can be continued. One that is already approved
    // or closed is history: "好的" after the fact must not reopen it.
    const continuable = open !== undefined && (open.status === 'new' || open.status === 'awaiting')
    if (verdict.relation === 'continuation' && continuable) {
      if (verdict.approve && open.status === 'awaiting') {
        open.status = 'approved'
        open.approvedAt = Date.now()
        sys(group, `用户认可了需求 ${open.id}，可以开工`)
        finish(
          `用户认可了需求 ${open.id}，现在可以动手了`,
          `用户认可了需求 ${open.id} —— 已经放行，可以开工（派活要用 ${open.id} 这个单号）`,
        )
        return
      }
      // 补充 / 修改 / 回答追问：全部并进原话。
      open.raw = `${open.raw}\n${text}`
      open.status = 'new'
      open.kind = null
      open.converted = null
      open.convertedAt = 0
      open.strikes = 0
      open.judgeFailures = 0
      if (!verdict.approveRequired && group.approvalMode !== 'manual') {
        // The merged requirement is now clear enough that the model says it
        // needs no second nod —「给我翻译下面这个」+「Cannon这个」. Converting it
        // again would just be ceremony: release it and let the work start.
        open.kind = 'auto'
        open.status = 'approved'
        open.approvedAt = Date.now()
        sys(group, `需求 ${open.id} 补全后已经清楚，不需要再认可，已放行`)
        finish(
          `需求 ${open.id} 已补全并放行：${clip(open.raw, 200)}`,
          `需求 ${open.id} 补全后已放行，直接做（不用再转化、不用等认可）：\n${clip(open.raw, 400)}`,
        )
        return
      }
      sys(group, `需求 ${open.id} 补入用户的新说明，等待重新转化`)
      finish(
        `用户补充 / 改了需求 ${open.id}：${clip(text, 80)}。当前原话：${clip(open.raw, 200)}。重新转化，别接着干旧的`,
        // The manager must not have to reconstruct the requirement from its own
        // scrollback: hand it the MERGED text. Sans that it re-read "Cannon这个"
        // alone, decided the requirement was still vague, and asked again — which
        // is what "判断模型觉得需求不对" actually looked like.
        `这是对需求 ${open.id} 的补充，已并进原话。现在完整原话是：\n${clip(open.raw, 400)}\n` +
        `按这段原话重新转化，别再来问一遍；等用户认可再动手`,
      )
      return
    }

    // ONE ticket in play at a time. Several jobs in one message (or a second job
    // raised while a ticket is still open) all live in that ticket: one
    // conversion, one approval, one dispatch thread. Two open tickets meant the
    // user's "认可啊" could land on the wrong one — and the manager could borrow
    // one ticket's approval to work on another.
    const needsConvert = verdict.items.some(item => item.convert)
    // Manual mode means EVERY requirement waits for the user's click — that is
    // the whole point of the switch. Without this the judge's "clear enough, no
    // approval needed" still auto-released tickets, which read as "手工认可没生效".
    const needsApproval = group.approvalMode === 'manual'
      ? true
      : verdict.items.some(item => item.approveRequired)
    const existing = openTicket(group)
    if (existing !== undefined) {
      existing.raw = `${existing.raw}\n${text}`
      existing.items = [...(existing.items ?? [existing.raw]), text]
      existing.status = 'new'
      existing.kind = null
      existing.converted = null
      existing.convertedAt = 0
      existing.strikes = 0
      existing.judgeFailures = 0
      if (!needsApproval) {
        existing.kind = 'auto'
        existing.status = 'approved'
        existing.approvedAt = Date.now()
        sys(group, `需求 ${existing.id} 追加后已经清楚，不需要再认可，已放行`)
        finish(
          `需求 ${existing.id} 追加并放行：${clip(existing.raw, 200)}`,
          `需求 ${existing.id} 追加后已放行，直接做（不用转化、不用等认可）：\n${clip(existing.raw, 400)}`,
        )
        return
      }
      sys(group, `需求 ${existing.id} 追加了一项，等待重新转化`)
      finish(
        `需求 ${existing.id} 追加：${clip(text, 80)}。当前完整内容：${clip(existing.raw, 200)}。重新转化`,
        `需求 ${existing.id} 追加了一项，先重新转化再等用户认可。当前完整内容：\n${clip(existing.raw, 400)}`,
      )
      return
    }
    const ticket = newTicket(group, text, Date.now())
    ticket.classifying = false
    ticket.items = [text]
    if (!needsConvert) {
      ticket.kind = 'chat'
      ticket.status = 'closed'
      ticket.convertedAt = Date.now()
      sys(group, `需求 ${ticket.id}：不需要转化${why}`)
      finish(
        `${msg.fromName} 发了：${clip(text, 80)}（不用转化，直接处理）`,
        '这句话不用转化需求，直接回答',
      )
      return
    }
    if (!needsApproval) {
      ticket.kind = 'auto'
      ticket.status = 'approved'
      ticket.approvedAt = Date.now()
      sys(group, `需求 ${ticket.id}：不需要你认可${why}，已放行`)
      finish(
        `${msg.fromName} 发了：${clip(text, 120)}（${ticket.id} 已放行，直接做）`,
        `${ticket.id} 已放行，可以直接做：\n${clip(ticket.raw, 300)}`,
      )
      return
    }
    finish(
      `${msg.fromName} 发了：${clip(text, 120)}（新需求 ${ticket.id}，先转化再动手）`,
      `新需求 ${ticket.id}，先转化再动手：\n${clip(ticket.raw, 300)}`,
    )
  }

  return {
    latestTicket,
    ticketById,
    newTicket,
    openTicket,
    ticketCard,
    supervisionOn,
    approveTicket,
    rejectTicket,
    closeTicket,
    judgeJson,
    judgeFlow,
    judgeToolCall,
    handleHumanMessage,
    humanTextFrom,
    claimHuman,
    punishSupervisor,
    registerPreStep,
    registerToolGate,
  }
}

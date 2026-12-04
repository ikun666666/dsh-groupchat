/**
 * dsh-groupchat — the one and only message path.
 *
 * Three rules run on every post:
 *   1. inject a preview into every ONLINE member's next step (no wake);
 *   2. decide which @s may WAKE somebody (the human, and the supervisor);
 *   3. call the supervisor — forced supervision, one call per message.
 */

import {
  CREATE_MEMBER_COMMAND,
  GROUP_PURPOSE,
  HUMAN_NAMES,
  MESSAGE_CAP,
  REVIEWER_NAME,
  REVIEW_CARD_CAP,
  SNIPPET_CAP,
  SUPERVISOR_ALIASES,
  SUPERVISOR_NAME,
  TEXT_CAP,
} from './constants.js'
import { bodyText, clip, parseMentions } from './util.js'

export function createPosting(core) {
  const { ctx, groups } = core

  /**
   * Build the UserMessage that lands in a member's conversation. Only a
   * truncated preview travels — two members chatting must not flood a third
   * member's context; the full text stays behind groupchat_read.
   */
  function buildUserMessage(group, msg, { addressed = false } = {}) {
    const snippet = clip(msg.text, SNIPPET_CAP)
    const head = `[群聊 · ${group.name}] ${msg.fromName}${addressed ? ' @你' : ''}: `
    const hint = addressed
      ? '\n' + GROUP_PURPOSE + '\n（有人@你，回应请调 groupchat_post；看完整上下文调 groupchat_read。）'
      : '\n' + GROUP_PURPOSE + '\n（看完整内容调 groupchat_read。）'
    return {
      id: crypto.randomUUID(),
      role: 'user',
      source: { kind: 'groupchat', group: group.key, from: msg.fromName, at: msg.at },
      content: [{ type: 'text', text: head + snippet + hint }],
    }
  }

  /**
   * Post one message into a group and run the three rules on it.
   *
   * @param {object} group - target group.
   * @param {{ kind: 'human'|'agent', name: string, sessionId?: string }} from - sender.
   * @param {string} text - message body.
   * @returns the stored message, or null when the body was empty.
   */
  function postMessage(group, from, text) {
    const body = bodyText(text).trim()
    // An empty body is not a message. Callers that need to reject it do so
    // before getting here (the HTTP route and the tool both check) — this is
    // the backstop that keeps "undefined" out of the transcript regardless.
    if (body === '') return null
    const store = core.store
    const sessions = core.sessions
    const tickets = core.tickets
    // Mentions are parsed from the CLIPPED text on purpose: an @ sitting past
    // the cap is not in the message anyone reads, so it must not wake
    // anybody either.
    // TEXT_CAP is the anti-spam limit for things people and agents type. A
    // requirement card is a document, not chatter: clipping it at the message
    // cap cut the acceptance criteria off at the source, so "展开全文" could
    // never show what was never stored.
    const limit = from.name === REVIEWER_NAME ? REVIEW_CARD_CAP : TEXT_CAP
    // Readers only need a hint that the text goes on; the CALLER learns exactly
    // where it was cut (see `groupchat_post`), because it is the one that has to
    // send the rest.
    const clipped = clip(body, limit)
    const msg = {
      id: crypto.randomUUID(),
      at: Date.now(),
      kind: from.kind,
      name: from.name,
      text: clipped,
      mentions: parseMentions(clipped, store.nickListOf(group)),
      fromName: from.name,
    }
    group.messages.push(msg)
    if (group.messages.length > MESSAGE_CAP) {
      group.messages.splice(0, group.messages.length - MESSAGE_CAP)
    }
    // Every post is a visible change; the tab refetches on the frame instead of
    // waiting out its poll.
    core.events.broadcast('changed', { reason: 'message', group: group.key })

    // The human's requirement book-keeping is a MODEL judgement that needs
    // context (the open ticket), so it runs asynchronously — see
    // `handleHumanMessage`. Nothing here mutates the ticket synchronously any
    // more: the judgement has to see the state as it was when the user spoke.

    // Rule 1: inject into every online member's next step (no wake), except
    // sender. A member whose nick the message @s gets the addressed variant
    // ("… @你:", "群聊有人@你") — the marker is how they know it is THEM,
    // without having to know their own nick.
    //
    // The supervisor is skipped ON PURPOSE: Rule 3 hands it the same message
    // with the reason and the action attached. Injecting both would give it two
    // copies of every message, one of them telling it to do nothing in
    // particular.
    const supervisorId = group.global === true ? undefined : sessions.adoptSupervisor(group)
    // A review card is for the human, not for the ranks: injecting it into every
    // member would hand them a copy of the plan before anyone approved it.
    const isReviewCard = from.kind === 'agent' && from.name === REVIEWER_NAME
    if (!isReviewCard) for (const [sessionId, member] of group.members) {
      if (from.kind === 'agent' && sessionId === from.sessionId) continue
      if (sessionId === supervisorId) continue
      // An invited member of the global group can be offline and still a
      // member; it has no driver to inject into until something wakes it.
      if (member.agent === null || member.agent === undefined) continue
      try {
        const addressed = msg.mentions.includes(member.nick)
        member.agent.inject(buildUserMessage(group, msg, { addressed }))
      } catch (error) {
        core.safeWarn(`groupchat: inject into ${member.nick} failed`, error)
      }
    }

    // Rule 2: who may WAKE with an @. Everyone else's @ stays a plain mention
    // marker. Wakes cost real tokens and agents waking agents invites @ storms,
    // so the list is deliberately tiny:
    //
    //   * the human, always;
    //   * the SUPERVISOR — waking a lagging member is its only lever.
    //
    // The supervisor itself is NOT woken here: Rule 3 calls it for every
    // message, so an @ on it needs no separate path. Two reserved mentions
    // stay human-only commands: `@创建成员` creates a member, `@创建群管理`
    // creates the group's supervisor.
    const senderIsSupervisor = from.kind === 'agent' && store.isSupervisorOf(group, from.sessionId)
    const mayWakeOthers = from.kind === 'human' || senderIsSupervisor

    for (const nick of msg.mentions) {
      if (HUMAN_NAMES.includes(nick)) continue // the human's own names
      // `@群管理` is the ONE entry to the supervisor: if it exists — in memory,
      // or recovered from storage by `adoptSupervisor` — this only has to make
      // sure it is on the roster; the wake itself is not special-cased here any
      // more, because EVERY message now calls the manager (Rule 3 below). If it
      // does not exist, the HUMAN's @ creates it and hands over the task.
      //
      // One path on purpose. The old separate `@创建群管理` command could build a
      // SECOND session after a restart (the in-memory id was gone while the
      // session was still on disk) — which is exactly how the user ended up with
      // two 群管理 rows in their sidebar. `@创建群管理` is still accepted, but
      // only as an alias that lands right here. So is the role's old spelling
      // (`@验收官`), so an upgraded install keeps reaching the same session.
      if (SUPERVISOR_ALIASES.has(nick)) {
        const viaAlias = nick !== SUPERVISOR_NAME
        if (group.global !== true) {
          const existing = sessions.adoptSupervisor(group)
          if (existing !== undefined) {
            if (viaAlias && from.kind === 'human') store.sys(group, `${SUPERVISOR_NAME} 已经在群里了`)
            continue
          }
          if (from.kind === 'human') {
            sessions.createSupervisor(group, msg).catch(error => {
              core.safeWarn('groupchat: create supervisor failed', error)
              store.sys(group, `创建${SUPERVISOR_NAME}失败：${String(error && error.message || error).slice(0, 120)}`)
            })
            continue
          }
        }
        continue
      }
      if (from.kind === 'human') {
        // The global group has no project, so its @ resolution searches every
        // workspace — that is the whole reason it exists.
        const target = store.findKnownByNick(group, nick)
        if (target !== null) {
          // Only an ONLINE member is skipped here (their copy was injected
          // above). An offline member of the global group keeps its membership
          // with no live driver — an @ on it is exactly how the human wakes it.
          const member = group.members.get(target.sessionId)
          if (member !== undefined && member.agent !== null && member.agent !== undefined) continue
          sessions.inviteInto(group, target, nick, msg).catch(error => {
            core.safeWarn(`groupchat: wake-up ${nick} failed`, error)
            store.sys(group, `${nick} 唤醒失败：${String(error && error.message || error).slice(0, 120)}`)
          })
          continue
        }
        if (nick === CREATE_MEMBER_COMMAND) {
          if (group.global) {
            // Invitation-only, by design: this group spans workspaces, so a new
            // session would have no directory to be created in.
            store.sys(group, '全局群聊不能创建新成员 —— 只能 @ 拉入已有的会话')
            continue
          }
          sessions.createMember(group, msg).catch(error => {
            core.safeWarn('groupchat: create member failed', error)
            store.sys(group, `创建成员失败：${String(error && error.message || error).slice(0, 120)}`)
          })
          continue
        }
        continue
      }
      if (!mayWakeOthers) continue
      // The supervisor's @ is a real wake, exactly like the human's.
      const target = store.findKnownByNick(group, nick)
      if (target === null) continue
      // Same rule as the human's branch: only an ONLINE member is skipped (the
      // message was injected above); an offline member gets woken.
      const member = group.members.get(target.sessionId)
      if (member !== undefined && member.agent !== null && member.agent !== undefined) continue
      sessions.inviteInto(group, target, nick, msg).catch(error => {
        core.safeWarn(`groupchat: supervisor wake-up ${nick} failed`, error)
        store.sys(group, `${nick} 唤醒失败：${String(error && error.message || error).slice(0, 120)}`)
      })
    }

    // Rule 3 — FORCED supervision: every real message calls the manager. There
    // is no roster to keep, so "who is being watched" is simply "anyone who
    // speaks here". `wakeSupervisor` already picks the shape: a running manager
    // gets the message injected into its current round, an idle one is woken
    // (resumed from storage) and starts a new round from it.
    //
    // Two exclusions, both about cost rather than semantics:
    //   * the manager's OWN messages — otherwise every reply would wake it
    //     again, and it would answer itself forever;
    //   * system notices (`sys()`) never reach this path at all (they append
    //     directly), so 上线 / 下线 / 改名 这些公告不会白烧一个回合.
    //
    // The body goes into the reason: a manager that can see what was said
    // decides in one step whether it has to act, instead of burning a tool call
    // on `groupchat_read` for "好的" every time.
    //
    // With the group's supervision switch OFF none of this runs: no judgement,
    // no ticket, no automatic call. The one exception is the user naming the
    // manager in the message — that is a request, and it is delivered.
    const supervision = tickets.supervisionOn(group)
    if (from.kind === 'human' && group.global !== true) {
      if (supervision) {
        // One contextual judgement decides what this message is; the manager is
        // only called after it lands, so it never acts on a stale ticket.
        void (async () => {
          await tickets.handleHumanMessage(group, msg.text, { text: msg.text, fromName: '用户' })
          // Nobody here to convert or execute? Build the manager on the spot —
          // but only when there is work in play. A "在吗" or "谢谢" must not
          // spawn a session, and neither must a 闲聊 line that landed on top of
          // an older ticket: what matters is whether something is still open or
          // was just released, not which row happens to be newest.
          const open = tickets.openTicket(group)
          const latest = tickets.latestTicket(group)
          const workInPlay = open !== undefined || (latest !== undefined && latest.status === 'approved')
          if (!workInPlay) return
          await sessions.ensureSupervisor(group, msg)
        })().catch(error => core.safeWarn('groupchat: human message book-keeping failed', error))
      } else if (supervisorId !== undefined && msg.mentions.some(nick => SUPERVISOR_ALIASES.has(nick))) {
        void sessions.notifySupervisor(group, `用户 @了你：${clip(msg.text, 80)}`, { force: true })
      }
    } else if (supervisorId !== undefined && !isReviewCard && !(from.kind === 'agent' && from.sessionId === supervisorId)) {
      if (supervision) void sessions.notifySupervisor(group, `${from.name} 发了：${clip(msg.text, 80)}`)
    }
    return msg
  }

  return { buildUserMessage, postMessage }
}

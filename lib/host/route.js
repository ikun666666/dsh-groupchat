/**
 * dsh-groupchat — the HTTP surface: one exact route, a GET payload for the web
 * tab, a handful of human-only POST actions, and the event stream.
 *
 * Everything a person can do to a group goes through here. There is no agent
 * tool for any of it: renaming moves a Workspace title, adding somebody to the
 * global group grants membership, approving a ticket opens the execution gate
 * — all decisions that belong to the user.
 */

import {
  CURRENT_VERSION,
  GLOBAL_KEY,
  INSTALL_URL,
  MESSAGE_CAP,
  REQUIREMENT_PAYLOAD_CAP,
  ROUTE_PATH,
  SNIPPET_CAP,
  SUPERVISION_OFF,
  SUPERVISION_ON,
  TEXT_BUDGET,
  TEXT_CAP,
} from './constants.js'
import { bodyText, clip } from './util.js'

export function createRoute(core) {
  const { ctx, groups, knownSessions } = core

  /** The newest ticket still in play, or undefined. */
  function openTicketOf(group) {
    for (let i = group.requirements.length - 1; i >= 0; i -= 1) {
      const ticket = group.requirements[i]
      if (ticket.status === 'new' || ticket.status === 'awaiting') return ticket
    }
    return undefined
  }

  /** JSON view of every group (for the web tab). */
  function groupsPayload() {
    const store = core.store
    // Retire archived supervisors BEFORE reading the roster. The user can
    // archive a session while DSH runs, and without this sweep the tab would
    // keep showing a 群管理 chip for a session they had already put away —
    // until something happened to @ it. Runs once per retirement (the sweep
    // clears the id, so every later call takes the cheap path).
    for (const group of groups.values()) core.sessions.adoptSupervisor(group)
    const archived = store.archivedSet()
    const onlineIds = new Set()
    for (const group of groups.values()) {
      for (const sessionId of group.members.keys()) {
        if (group.global !== true) onlineIds.add(sessionId)
      }
    }
    const mentionables = {}
    const allWorkspaces = []
    // Candidates carry the workspace they belong to so a flat cross-workspace
    // list stays readable — two projects can both have a "小深助手", and the
    // only way to tell them apart is where they live. Group key -> display name
    // is the group's own name (it follows the DSH workspace title).
    const groupNames = new Map()
    for (const group of groups.values()) groupNames.set(group.key, group.name)
    for (const [sessionId, known] of knownSessions) {
      if (archived.has(sessionId)) continue // archived chats stay out of @ candidates
      // Offline-but-known sessions stay listable: that is exactly what @ wakes.
      const agent = core.liveAgentOf(sessionId)
      const entry = {
        nick: known.nick,
        online: onlineIds.has(sessionId),
        busy: agent?.status === 'running',
        projectKey: known.projectKey,
        project: groupNames.get(known.projectKey) ?? known.projectKey,
        lastSeenAt: known.lastSeenAt ?? 0,
      }
      ;(mentionables[known.projectKey] ??= []).push(entry)
      // The global group can invite from every workspace, so it gets one flat
      // list. Deduplicated by nick: two projects may both have a "小深助手",
      // and an ambiguous @ would be worse than a missing one.
      if (!allWorkspaces.some(c => c.nick === entry.nick)) allWorkspaces.push(entry)
    }
    allWorkspaces.sort((a, b) => (a.online === b.online ? 0 : a.online ? -1 : 1))
    return {
      ok: true,
      serverTime: Date.now(),
      globalKey: GLOBAL_KEY,
      // The numbers the tab has to agree with the host about. They used to be
      // duplicated as literals in the client (and drifted: the input box
      // refused character 251 while the host allowed 400).
      caps: {
        messageCap: MESSAGE_CAP,
        textCap: TEXT_CAP,
        textBudget: TEXT_BUDGET,
        snippetCap: SNIPPET_CAP,
        requirementCap: REQUIREMENT_PAYLOAD_CAP,
      },
      // Project groups first, the global one last. The client already splits
      // them by `global`, but pinning the order here means callers (and tests)
      // never depend on Map insertion order, which shifts as groups are created.
      groups: [...groups.values()]
        .sort((a, b) => (a.global === true ? 1 : 0) - (b.global === true ? 1 : 0))
        .map(group => {
          // Who has been talking, and when — the raw material for the tab's
          // roster panel and its swimlane timeline. Counted from the retained
          // messages only, so it is "lately", not "ever".
          const stats = new Map()
          for (const msg of group.messages) {
            if (msg.kind === 'system') continue
            const row = stats.get(msg.name) ?? { last: 0, count: 0 }
            row.count += 1
            if (msg.at > row.last) row.last = msg.at
            stats.set(msg.name, row)
          }
          const open = openTicketOf(group)
          return {
            key: group.key,
            name: group.name,
            global: group.global === true,
            dormant: group.global === true
              ? group.members.size === 0
              : group.dormant && group.members.size === 0,
            supervision: group.supervision === SUPERVISION_OFF ? SUPERVISION_OFF : SUPERVISION_ON,
            members: [...group.members.entries()].map(([sessionId, m]) => {
              const row = stats.get(m.nick)
              return {
                id: sessionId,
                nick: m.nick, joinedAt: m.joinedAt,
                online: m.agent !== null && m.agent !== undefined,
                // `online` only means "has a driver"; `busy` is the one that
                // says whether it is mid-round right now.
                busy: m.agent?.status === 'running',
                ...(m.role === undefined ? {} : { role: m.role }),
                lastSpokeAt: row?.last ?? 0,
                messageCount: row?.count ?? 0,
              }
            }),
            approvalMode: group.approvalMode === 'manual' ? 'manual' : 'auto',
            // The requirement board: every ticket, newest last. The tab renders
            // the latest as a strip and the whole list in its 需求 view, so
            // "需求现在转化到哪一步" is always on screen instead of being
            // something the user has to ask about.
            openRequirementId: open?.id ?? null,
            requirements: group.requirements.slice(-REQUIREMENT_PAYLOAD_CAP).map(ticket => ({
              id: ticket.id,
              raw: clip(ticket.raw, 600),
              items: (ticket.items ?? []).slice(-6),
              status: ticket.status,
              kind: ticket.kind,
              goal: ticket.converted?.goal ?? '',
              acceptance: ticket.converted?.acceptance ?? [],
              constraints: ticket.converted?.constraints ?? [],
              deliverable: ticket.converted?.deliverable ?? '',
              at: ticket.at,
              convertedAt: ticket.convertedAt ?? 0,
              approvedAt: ticket.approvedAt ?? 0,
              closedAt: ticket.closedAt ?? 0,
              strikes: ticket.strikes ?? 0,
              ...(ticket.rejected == null
                ? {}
                : {
                    rejected: {
                      at: ticket.rejected.at,
                      note: ticket.rejected.note,
                      goal: ticket.rejected.goal,
                      acceptance: ticket.rejected.acceptance,
                    },
                  }),
            })),
            // The supervisor is `role: 'supervisor'` on its member entry — that
            // is what the tab badges. There is no supervision roster to report:
            // every message calls it, so "who is watched" has no list any more.
            messages: group.messages.map(msg => ({
              id: msg.id, at: msg.at, kind: msg.kind, name: msg.name,
              text: msg.text, mentions: msg.mentions,
            })),
          }
        }),
      mentionables,
      allMentionables: allWorkspaces,
    }
  }

  /** Collect and JSON-parse a POST body (small payloads only). */
  async function readJsonBody(req) {
    let raw = ''
    for await (const chunk of req) raw += chunk
    if (raw.length > 64 * 1024) throw new Error('body too large')
    return JSON.parse(raw || '{}')
  }

  function sendJson(res, status, value) {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
    res.end(JSON.stringify(value))
  }

  /** The group a POST names, or the 404 answer for it. */
  function groupOfBody(body, res) {
    const group = groups.get(String(body.group ?? ''))
    if (group === undefined) {
      sendJson(res, 404, { ok: false, error: 'group-not-found' })
      return undefined
    }
    return group
  }

  const disposeRoute = ctx.webServer.register({
    kind: 'exact',
    path: ROUTE_PATH,
    async handler(req, res) {
      try {
        // The event stream shares the poll endpoint's path with a query flag,
        // so the tab needs no second route and a duplicate registration can
        // never be the reason the stream fails to open.
        if (req.url === `${ROUTE_PATH}?events=1`) {
          if (req.method !== 'GET' && req.method !== 'HEAD') {
            sendJson(res, 405, { ok: false, error: 'method-not-allowed' })
            return
          }
          core.events.openEventStream(req, res)
          return
        }
        if (req.method === 'GET' || req.method === 'HEAD') {
          // Always present, even with nobody in it: the human needs somewhere
          // to drag people to, and an empty global group is the affordance.
          core.store.ensureGlobalGroup()
          const catalog = await core.model.getModelCatalog()
          // Raw deployment default; the tab resolves its display name and the
          // effective effort from the catalog, exactly like DSH's own selector.
          let defaultSelection = null
          try {
            defaultSelection = ctx.agentDefaultModel.currentSelection()
          } catch (error) {
            core.safeWarn('groupchat: default model lookup failed', error)
          }
          // Update state rides along on the poll the tab already makes.
          // `installedVersion` is what DSH has ON DISK, which is not the loaded
          // constant after an update (no hot reload) and not the published one;
          // the tab compares the two. `active` is false once the bundle is
          // disabled or uninstalled, so the tab can say so instead of sitting
          // greyed behind a route that is still answering.
          //
          // A null here means "no disk reading", never "nothing installed" —
          // the tab must treat it as unknown and stay quiet, because the only
          // alternative left to it is the loaded constant, which after an
          // update is the OLD version and would say "update available" for a
          // plugin the user had just reinstalled.
          const state = await core.update.installedState()
          sendJson(res, 200, {
            ...groupsPayload(),
            modelGroups: catalog?.groups ?? [],
            modelFailures: catalog?.failures ?? [],
            newMemberModel: core.model.preferred(),
            defaultSelection,
            currentVersion: CURRENT_VERSION,
            installedVersion: state?.version ?? null,
            active: state === null ? true : (state.installed && state.enabled),
            latestVersion: await core.update.checkForUpdate(),
            installUrl: INSTALL_URL,
          })
          return
        }
        if (req.method === 'POST') {
          const body = await readJsonBody(req)
          const tickets = core.tickets
          const sessions = core.sessions
          const store = core.store

          if (body.action === 'post') {
            const group = groupOfBody(body, res)
            if (group === undefined) return
            const text = bodyText(body.text).trim()
            if (text === '') return sendJson(res, 400, { ok: false, error: 'empty-text' })
            core.post.postMessage(group, { kind: 'human', name: '用户' }, text)
            return sendJson(res, 200, { ok: true })
          }

          if (body.action === 'rename') {
            const group = groupOfBody(body, res)
            if (group === undefined) return
            const name = String(body.name ?? '').trim().slice(0, 32)
            if (name === '') return sendJson(res, 400, { ok: false, error: 'empty-name' })
            // All-or-nothing: on failure NOTHING moved, so the reply says so
            // with a non-2xx and the tab keeps the user in the editor.
            const result = await store.renameGroupAndWorkspace(group, name)
            if (result.error !== '') {
              return sendJson(res, 409, { ok: false, error: result.error, name: result.name, workspaceTitle: result.workspaceTitle })
            }
            return sendJson(res, 200, { ok: true, ...result })
          }

          if (body.action === 'approval-mode') {
            const group = groupOfBody(body, res)
            if (group === undefined) return
            const mode = body.mode === 'manual' ? 'manual' : 'auto'
            group.approvalMode = mode
            store.sys(group, mode === 'manual'
              ? '需求认可改成手工：只有你点「认可」才通过，群管理不能再从话里推断'
              : '需求认可改回自动：由模型从你的回复里判断')
            return sendJson(res, 200, { ok: true, approvalMode: mode })
          }

          if (body.action === 'supervision') {
            const group = groupOfBody(body, res)
            if (group === undefined) return
            if (group.global === true) {
              return sendJson(res, 400, { ok: false, error: '全局群聊没有群管理，没有可关的监督' })
            }
            const mode = body.mode === SUPERVISION_OFF ? SUPERVISION_OFF : SUPERVISION_ON
            if (group.supervision === mode) return sendJson(res, 200, { ok: true, supervision: mode })
            group.supervision = mode
            store.sys(group, mode === SUPERVISION_OFF
              ? '群管理已暂停：消息照常发给成员，但不再判定需求、不再自动叫醒群管理（@群管理 仍然叫得动它）'
              : '群管理已恢复：每条消息重新走需求判定')
            return sendJson(res, 200, { ok: true, supervision: mode })
          }

          if (body.action === 'approve' || body.action === 'reject' || body.action === 'close') {
            const group = groupOfBody(body, res)
            if (group === undefined) return
            const ticket = tickets.ticketById(group, String(body.ticket ?? ''))
            if (ticket === undefined) return sendJson(res, 404, { ok: false, error: 'ticket-not-found' })
            const note = body.note === undefined || body.note === null ? '' : String(body.note)
            const result = body.action === 'approve'
              ? tickets.approveTicket(group, ticket)
              : body.action === 'reject'
                ? tickets.rejectTicket(group, ticket, note)
                : tickets.closeTicket(group, ticket, note)
            // A refusal is a state problem (nothing to approve, already closed),
            // not a server problem: 409 so the tab can say it in place.
            if (result.ok !== true) return sendJson(res, 409, { ok: false, ...result })
            return sendJson(res, 200, { ok: true, ticket: result.ticket })
          }

          if (body.action === 'new-member-model') {
            const effort = body.reasoningEffort === undefined || body.reasoningEffort === null
              ? undefined
              : String(body.reasoningEffort)
            // An empty model clears the pick: follow the deployment default
            // again (what the tab's "跟随默认" row sends).
            const result = await core.model.choose(String(body.provider ?? ''), String(body.model ?? ''), effort)
            if (result.ok !== true) return sendJson(res, 400, { ok: false, error: result.error })
            return sendJson(res, 200, { ok: true, newMemberModel: result.newMemberModel })
          }

          // The human-only way into the global group. Deliberately an explicit
          // action rather than the @ path: @ also wakes, and the user asked to
          // be able to add someone WITHOUT spending a wake.
          if (body.action === 'add-member') {
            const group = groupOfBody(body, res)
            if (group === undefined) return
            const nick = String(body.nick ?? '').trim()
            if (nick === '') return sendJson(res, 400, { ok: false, error: 'empty-nick' })
            if (group.global !== true) {
              return sendJson(res, 400, { ok: false, error: '只有全局群聊支持手动拉人；项目群的成员由运行中的会话自动进出' })
            }
            const target = store.findKnownByNick(group, nick)
            if (target === null) return sendJson(res, 404, { ok: false, error: `找不到叫「${nick}」的会话` })
            if (group.members.has(target.sessionId)) {
              return sendJson(res, 200, { ok: true, already: true })
            }
            const agent = core.liveAgentOf(target.sessionId)
            group.members.set(target.sessionId, {
              nick, agent: agent ?? null, joinedAt: Date.now(), invited: true,
            })
            group.dormant = false
            core.claimedByGlobal.add(target.sessionId)
            // An invite without a wake: the member is in the roster, sees
            // nothing until something is posted (offline members receive
            // nothing until the human @s them, which is when they resume).
            if (agent !== undefined && agent !== null) {
              try {
                agent.inject(core.post.buildUserMessage(group, {
                  id: 'invite', at: Date.now(), fromName: '用户',
                  text: '用户把你拉进了全局群聊（跨所有工作区）。这里用于避免和其它工作区的会话撞车 —— 其他成员默认与你各自独立，不是协作关系。',
                  mentions: [],
                }, { addressed: true }))
              } catch (error) { /* best effort */ }
            }
            store.sys(group, `${nick} 被用户拉入${agent === undefined || agent === null ? '（当前不在线，@ 可唤醒）' : ''}`)
            return sendJson(res, 200, { ok: true })
          }

          if (body.action === 'remove-member') {
            const group = groupOfBody(body, res)
            if (group === undefined) return
            const sessionId = String(body.sessionId ?? '')
            if (group.global !== true) {
              return sendJson(res, 400, { ok: false, error: '只有全局群聊支持手动移除；项目群的成员由运行中的会话自动进出' })
            }
            const member = group.members.get(sessionId)
            if (member === undefined) return sendJson(res, 404, { ok: false, error: 'not-a-member' })
            group.members.delete(sessionId)
            core.claimedByGlobal.delete(sessionId)
            if (group.members.size === 0) group.dormant = true
            store.sys(group, `${member.nick} 被用户移出`)
            return sendJson(res, 200, { ok: true })
          }

          // Wake a known-but-offline session without typing an @ — the panel's
          // one-click version of the same thing. In a project group it is a
          // wake; in the global group it is an invite plus a wake, exactly like
          // an @ there.
          if (body.action === 'wake') {
            const group = groupOfBody(body, res)
            if (group === undefined) return
            const nick = String(body.nick ?? '').trim()
            if (nick === '') return sendJson(res, 400, { ok: false, error: 'empty-nick' })
            const target = store.findKnownByNick(group, nick)
            if (target === null) return sendJson(res, 404, { ok: false, error: `找不到叫「${nick}」的会话` })
            const member = group.members.get(target.sessionId)
            if (member !== undefined && member.agent !== null && member.agent !== undefined) {
              return sendJson(res, 200, { ok: true, already: true })
            }
            try {
              await sessions.inviteInto(group, target, nick, {
                id: crypto.randomUUID(), at: Date.now(), fromName: '用户',
                text: '用户从群聊面板把你叫醒了。', mentions: [nick],
              })
              return sendJson(res, 200, { ok: true })
            } catch (error) {
              const message = String(error && error.message || error).slice(0, 120)
              store.sys(group, `${nick} 唤醒失败：${message}`)
              return sendJson(res, 409, { ok: false, error: `唤醒「${nick}」失败：${message}` })
            }
          }

          // Memory-only messages, so "clear" is a screen reset, not a deletion
          // of anything durable.
          if (body.action === 'clear') {
            const group = groupOfBody(body, res)
            if (group === undefined) return
            group.messages.length = 0
            store.sys(group, '用户清空了群消息')
            return sendJson(res, 200, { ok: true })
          }

          return sendJson(res, 400, { ok: false, error: 'unknown-action' })
        }
        sendJson(res, 405, { ok: false, error: 'method-not-allowed' })
      } catch (error) {
        core.safeWarn('groupchat: route handler failed', error)
        sendJson(res, 500, { ok: false, error: String(error && error.message || error) })
      }
    },
  })

  return { disposeRoute, groupsPayload }
}

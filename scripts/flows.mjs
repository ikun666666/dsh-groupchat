/**
 * Flow tests: run the REAL `apply()` against a fake host and drive the whole
 * plugin through its own route, tools and event listeners.
 *
 * scripts/smoke.mjs proves the plugin loads and registers; this file proves it
 * behaves. Every case below is one user-visible rule, checked on the data the
 * host actually produced (injected messages, tickets, roster, payload fields)
 * rather than on internals.
 *
 *   node scripts/flows.mjs
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { apply, inject, CURRENT_VERSION } from '../lib/index.js'

const here = fileURLToPath(new URL('.', import.meta.url))
const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))

// The update check must never reach the network from a test.
globalThis.fetch = async () => { throw new Error('offline (flows)') }

const failures = []
let checks = 0
function check(name, ok, detail = '') {
  checks += 1
  if (ok !== true) {
    failures.push(`${name}${detail === '' ? '' : ` — ${detail}`}`)
    console.error('FAIL:', name, detail)
  }
}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
/** Poll until `fn()` is truthy (awaited), or give up after `ms`. */
async function waitFor(fn, ms = 2000) {
  const deadline = Date.now() + ms
  for (;;) {
    const value = await fn()
    if (value) return value
    if (Date.now() > deadline) return null
    await sleep(10)
  }
}

// ------------------------------------------------------------------ fake host

const listeners = new Map()
const tools = new Map()
const routes = []
const liveAgents = new Map()
/** sessionId → { cwd } — what a resume can bring back. */
const stored = new Map()
const renames = []
const attached = []
const judgeCalls = []
/** Queued judge answers; each llm.stream call shifts one. */
const judgeQueue = []
const disposers = []

function emit(event, ...args) {
  for (const handler of listeners.get(event) ?? []) handler(...args)
}

function makeAgent(id, cwd) {
  return {
    id,
    status: 'running',
    session: { header: { cwd }, meta: { cwd }, events: [] },
    injected: [],
    followups: [],
    cancelled: [],
    inject(message) { this.injected.push(message) },
    followup(message) { this.followups.push(message) },
    cancel(reason) { this.cancelled.push(reason) },
    async whenIdle() {},
  }
}

const ctx = {
  logger: {
    warn: (...args) => { if (String(args[0]).includes('Cannot read properties')) failures.push(`runtime warning: ${args[0]}`) },
    info: () => {}, error: () => {}, debug: () => {},
  },
  on(event, handler) {
    if (!listeners.has(event)) listeners.set(event, [])
    listeners.get(event).push(handler)
  },
  inject(deps, fn) { if (typeof fn === 'function') fn(ctx) },
  effect(fn) {
    const dispose = fn()
    if (typeof dispose === 'function') disposers.push(dispose)
  },
  tools: { register(definition) { tools.set(definition.name, definition) } },
  webServer: { register(route) { routes.push(route); return { dispose() {}, ...route } } },
  agents: {
    list: () => [...liveAgents.values()],
    get: id => liveAgents.get(id),
    async create({ sessionId, meta }) {
      const agent = makeAgent(sessionId, meta?.cwd ?? 'D:/tmp/proj')
      liveAgents.set(sessionId, agent)
      stored.set(sessionId, { cwd: agent.session.header.cwd })
      emit('agent/status', { agent, status: 'running' })
      return { agent }
    },
    async resume({ resumeSessionId }) {
      let agent = liveAgents.get(resumeSessionId)
      if (agent === undefined) {
        agent = makeAgent(resumeSessionId, stored.get(resumeSessionId)?.cwd ?? 'D:/tmp/proj')
        liveAgents.set(resumeSessionId, agent)
      }
      agent.status = 'running'
      emit('agent/status', { agent, status: 'running' })
      return { agent }
    },
  },
  llm: {
    stream({ system, messages }) {
      judgeCalls.push({ system, user: messages?.[0]?.content?.[0]?.text ?? '' })
      const answer = judgeQueue.length > 0 ? judgeQueue.shift() : '{"relation":"chat"}'
      return (async function* () { yield { type: 'text-delta', text: answer } })()
    },
  },
  agentDefaultModel: { currentSelection: () => ({ provider: 'p', model: 'm' }) },
  agentPresets: { resolve: async () => ({ id: 'preset-default' }), mount: async () => {} },
  sessionTitle: {
    get: () => ({ title: 'stub-title' }),
    rename: (session, name) => renames.push(name),
  },
  sessionQuery: {
    observeSession: async () => ({ projections: { values: { agentPreset: 'preset-stored' } } }),
    readTitleSnapshots: async ids => ids.map(id => ({
      status: 'fulfilled',
      value: { session: { id, origin: 'user' }, title: { title: `存档-${id.slice(-4)}` } },
    })),
  },
  sessionController: undefined,
  workspaceRegistry: {
    list: () => [{
      path: 'D:/tmp/proj', title: 'proj', id: 'ws-1', sessionIds: [...stored.keys()],
      attachSession: async id => attached.push(id),
    }],
    archivedSessionIds: [],
  },
  workspaceController: { rename: async ({ workspaceId, title }) => { renames.push(`ws:${workspaceId}:${title}`) } },
  reflect: {
    get: name => (name === 'pluginManager'
      ? { listBundles: async () => [{ name: 'dsh-groupchat', installed: true, enabled: true, version: pkg.version }] }
      : undefined),
  },
  fiber: { state: 0 },
}

// A persisted-but-not-running session, so the boot seed pass has something to
// warm the @-candidate table with (this is what makes @ work right after a
// restart, before anything runs again).
const SEEDED = 'session-seeded'
const SEEDED_NICK = `存档-${SEEDED.slice(-4)}`
stored.set(SEEDED, { cwd: 'D:/tmp/proj' })

apply(ctx)

// ------------------------------------------------------------------- plumbing

const route = routes[0]
const group = () => route && ctx

function makeReq(method, url, body) {
  return {
    method,
    url,
    async *[Symbol.asyncIterator]() {
      if (body !== undefined) yield JSON.stringify(body)
    },
  }
}

async function call(method, url, body) {
  const state = { status: 0, body: '' }
  const res = { writeHead(status) { state.status = status }, end(text) { state.body = String(text ?? '') } }
  await route.handler(makeReq(method, url, body), res)
  let json = null
  try { json = JSON.parse(state.body) } catch { /* non-JSON */ }
  return { status: state.status, json }
}

const getPayload = async () => (await call('GET', '/groupchat')).json
const findGroup = (payload, key) => payload?.groups?.find(g => g.key === key)
const projGroup = async () => findGroup(await getPayload(), 'proj')
const globalGroup = async () => findGroup(await getPayload(), '__global__')
const textOf = message => (message?.content ?? []).map(block => block.text ?? '').join('')

/** Queue one judge answer (a JSON string) for the next llm call. */
const judge = answer => judgeQueue.push(typeof answer === 'string' ? answer : JSON.stringify(answer))

const WORK_VERDICT = {
  relation: 'new',
  items: [{ text: '把登录改成短信验证码', convert: true, approve_required: true }],
  reason: '新需求',
}

// ---------------------------------------------------------------------- cases

// 1. The update check's left-hand side must be the version on disk.
check('package.json version matches CURRENT_VERSION', pkg.version === CURRENT_VERSION, `${pkg.version} vs ${CURRENT_VERSION}`)
check('inject still declares the host services', Array.isArray(inject) && inject.includes('llm') && inject.includes('webServer'))

// 2. A session that starts running joins its project group and gets nothing else.
const alice = makeAgent('session-alice', 'D:/tmp/proj')
liveAgents.set('session-alice', alice)
stored.set('session-alice', { cwd: 'D:/tmp/proj' })
emit('agent/status', { agent: alice, status: 'running' })
{
  const g = await projGroup()
  check('running session joins its project group', g?.members?.some(m => m.id === 'session-alice') === true)
  check('member carries online/busy/stats fields',
    g?.members?.[0]?.online === true && g?.members?.[0]?.busy === true
    && typeof g?.members?.[0]?.lastSpokeAt === 'number' && typeof g?.members?.[0]?.messageCount === 'number',
    JSON.stringify(g?.members?.[0]))
  const payload = await getPayload()
  check('payload exposes caps', payload?.caps?.textCap === 400 && payload?.caps?.messageCap === 200, JSON.stringify(payload?.caps))
  check('group reports supervision on', g?.supervision === 'on')
}

// 3. A human message: injected into the online member, judged, ticket opened,
//    supervisor created on the spot.
judge(WORK_VERDICT)
{
  const posted = await call('POST', '/groupchat', { action: 'post', group: 'proj', text: '把登录改成短信验证码' })
  check('post accepted', posted.json?.ok === true, JSON.stringify(posted.json))
  const g = await waitFor(async () => {
    const current = await projGroup()
    return current?.requirements?.length > 0 && current.members.some(m => m.role === 'supervisor') ? current : null
  })
  check('ticket opened for a real request', g?.requirements?.[0]?.status === 'new', JSON.stringify(g?.requirements))
  check('ticket payload carries the full shape',
    g?.requirements?.[0]?.raw === '把登录改成短信验证码'
    && Array.isArray(g?.requirements?.[0]?.acceptance)
    && g?.openRequirementId === g?.requirements?.[0]?.id,
    JSON.stringify(g?.requirements?.[0]))
  check('online member got the injected preview', alice.injected.length === 1 && textOf(alice.injected[0]).includes('把登录改成短信验证码'))
  check('preview is truncated + points at groupchat_read',
    textOf(alice.injected[0]).includes('groupchat_read') && textOf(alice.injected[0]).includes('避免撞车'))
  const supervisor = g?.members?.find(m => m.role === 'supervisor')
  check('supervisor auto-created for a real request', supervisor?.nick === '群管理', JSON.stringify(g?.members))
  check('supervisor got its manual as the first message',
    liveAgents.get(supervisor.id)?.followups?.[0] !== undefined
    && textOf(liveAgents.get(supervisor.id).followups[0]).includes('groupchat_requirement'))
}

// 4. A chat message: booked as 闲聊, nothing left open, no supervisor built —
//    and the work ticket from case 3 is STILL the one in play.
{
  const before = await projGroup()
  const membersBefore = before?.members?.length ?? 0
  const openBefore = before?.openRequirementId
  judge({ relation: 'chat', reason: '闲聊' })
  await call('POST', '/groupchat', { action: 'post', group: 'proj', text: '在吗' })
  await sleep(150)
  const g = await projGroup()
  const newest = g.requirements[g.requirements.length - 1]
  check('chat is booked as 闲聊 and closed', newest?.kind === 'chat' && newest?.status === 'closed', JSON.stringify(newest))
  check('chat leaves the earlier work ticket in play', g.openRequirementId === openBefore && openBefore !== null,
    `${openBefore} -> ${g.openRequirementId}`)
  check('chat builds no supervisor', (g.members?.length ?? 0) === membersBefore)
}

// 5. The tool gate: with an unconverted ticket the supervisor may read and
//    research, but not execute or dispatch work — and a 闲聊 ticket sitting on
//    top of the open one must NOT switch the gate off.
{
  const supervisorId = (await projGroup()).members.find(m => m.role === 'supervisor').id
  const supervisor = liveAgents.get(supervisorId)
  const gate = listeners.get('tools/pre-execute')[0]
  const next = async () => ({ kind: 'enter', messages: [] })
  const judgeBefore = judgeCalls.length
  const allowed = await gate({ agent: supervisor, name: 'groupchat_read', arguments: {} }, next)
  check('gate allows reads without a judge call', allowed.kind === 'enter' && judgeCalls.length === judgeBefore)
  judge({ verdict: 'deny', reason: '要改文件' })
  const denied = await gate({ agent: supervisor, name: 'bash', arguments: { command: 'rm -rf x' } }, next)
  check('gate denies execution while unconverted', denied.kind === 'deny' && String(denied.reason).includes('还没转化'), JSON.stringify(denied))
  const work = await gate({ agent: supervisor, name: 'groupchat_dispatch', arguments: { purpose: 'work', requirement: 'R1', task: 'x' } }, next)
  check('gate denies work dispatch outright', work.kind === 'deny' && String(work.reason).includes('不能派活'))
  const research = await gate({ agent: supervisor, name: 'groupchat_dispatch', arguments: { purpose: 'research', task: 'x' } }, next)
  check('gate allows research dispatch', research.kind === 'enter')
  const outside = await gate({ agent: alice, name: 'bash', arguments: {} }, next)
  check('gate ignores agents that supervise nothing', outside.kind === 'enter')
}

// 6. Requirement flow: convert → card → manual approve → dispatch → reject →
//    close. Every step is checked on the ticket the payload reports.
{
  const g0 = await projGroup()
  const supervisorId = g0.members.find(m => m.role === 'supervisor').id
  const supervisor = liveAgents.get(supervisorId)
  const ticketId = g0.openRequirementId
  check('the ticket in play is the work ticket, not the chat one', ticketId === 'R1', String(ticketId))

  const convert = await tools.get('groupchat_requirement').execute({
    action: 'convert', requirement: ticketId, kind: 'work',
    goal: '登录改成短信验证码', acceptance: '收到验证码\n验证码能登录', constraints: '不动老接口', deliverable: 'auth.ts',
  }, { agent: supervisor })
  check('convert succeeds', convert.ok === true, JSON.stringify(convert))

  const g1 = await projGroup()
  const t1 = g1.requirements.find(t => t.id === ticketId)
  check('ticket is awaiting after convert', t1?.status === 'awaiting', JSON.stringify(t1))
  check('conversion fields reach the payload',
    t1?.goal === '登录改成短信验证码' && t1?.acceptance?.length === 2
    && t1?.constraints?.[0] === '不动老接口' && t1?.deliverable === 'auth.ts', JSON.stringify(t1))
  const card = g1.messages.filter(m => m.name === '需求评审').slice(-1)[0]
  check('review card posted as 需求评审', card !== undefined && card.text.includes('登录改成短信验证码'))
  check('review card is not injected into members', alice.injected.every(m => !textOf(m).includes('需求评审')))

  const early = await call('POST', '/groupchat', { action: 'approve', group: 'proj', ticket: ticketId })
  check('approve works on an awaiting ticket', early.json?.ok === true, JSON.stringify(early.json))

  const dispatch = await tools.get('groupchat_dispatch').execute({
    purpose: 'work', requirement: ticketId, task: '改 auth.ts', name: '施工员',
  }, { agent: supervisor })
  check('approved ticket unlocks dispatch', dispatch.ok === true, JSON.stringify(dispatch))
  const g2 = await projGroup()
  check('dispatched member is on the roster under its given name',
    g2.members.some(m => m.nick === '施工员') === true, JSON.stringify(g2.members))
  check('dispatched session was attached to the workspace', attached.length > 0)

  const rejected = await call('POST', '/groupchat', { action: 'reject', group: 'proj', ticket: ticketId, note: '验证码有效期写清楚' })
  check('reject accepted', rejected.json?.ok === true, JSON.stringify(rejected.json))
  const g3 = await projGroup()
  const t3 = g3.requirements.find(t => t.id === ticketId)
  check('reject sends the ticket back to 待转化', t3?.status === 'new' && t3?.goal === '', JSON.stringify(t3))
  check('reject keeps what was rejected', t3?.rejected?.goal === '登录改成短信验证码' && t3?.rejected?.note === '验证码有效期写清楚', JSON.stringify(t3?.rejected))
  check('reject folds the note into the ticket words', String(t3?.raw).includes('验证码有效期写清楚'))

  const blocked = await tools.get('groupchat_dispatch').execute({
    purpose: 'work', requirement: ticketId, task: '再改一次',
  }, { agent: supervisor })
  check('rejected ticket blocks dispatch again', blocked.ok === false && String(blocked.error).includes('还没被用户认可'), JSON.stringify(blocked))

  const closed = await call('POST', '/groupchat', { action: 'close', group: 'proj', ticket: ticketId, note: '先不做了' })
  check('close accepted', closed.json?.ok === true, JSON.stringify(closed.json))
  const g4 = await projGroup()
  check('closed ticket is closed', g4.requirements.find(t => t.id === ticketId)?.status === 'closed')
  const again = await call('POST', '/groupchat', { action: 'close', group: 'proj', ticket: ticketId })
  check('closing twice is refused with 409', again.status === 409 && again.json?.error === 'already-closed', JSON.stringify(again))
}

// 7. @ in a project group wakes a known-but-offline session — and must NOT
//    smuggle it into the global group (that was a real bug: `claimedByGlobal`
//    was written on every invite, so the session joined 全局群聊 the next time
//    it ran).
{
  const known = (await getPayload())?.mentionables?.proj ?? []
  const target = known.find(c => c.nick === SEEDED_NICK)
  check('seeded offline session is an @ candidate', target !== undefined && target.online === false, JSON.stringify(known))
  judge({ relation: 'chat' })
  await call('POST', '/groupchat', { action: 'post', group: 'proj', text: `@${SEEDED_NICK} 看一下登录` })
  const back = await waitFor(async () => {
    const g = await projGroup()
    return g.members.some(m => m.id === SEEDED) ? g : null
  })
  check('@ wakes the offline session back into the group', back !== null)
  check('woken session was resumed from storage', (liveAgents.get(SEEDED)?.followups?.length ?? 0) > 0)
  // Now prove the global group stayed empty across an idle→running cycle.
  const seeded = liveAgents.get(SEEDED)
  seeded.status = 'idle'
  emit('agent/status', { agent: seeded, status: 'idle' })
  seeded.status = 'running'
  emit('agent/status', { agent: seeded, status: 'running' })
  const global = await globalGroup()
  check('project wake does not join the global group', (global?.members?.length ?? 0) === 0, JSON.stringify(global?.members))
}

// 8. The panel's one-click wake, and the global group's invite/remove.
{
  const seeded = liveAgents.get(SEEDED)
  seeded.status = 'idle'
  emit('agent/status', { agent: seeded, status: 'idle' })
  const known = (await getPayload())?.mentionables?.proj ?? []
  const target = known.find(c => c.nick === SEEDED_NICK)
  check('an offline candidate exists to wake', target !== undefined && target.online === false, JSON.stringify(known))
  const woke = await call('POST', '/groupchat', { action: 'wake', group: 'proj', nick: SEEDED_NICK })
  check('wake action accepted', woke.json?.ok === true, JSON.stringify(woke.json))
  const g = await projGroup()
  check('wake puts the session back on the roster', g.members.some(m => m.id === SEEDED) === true, JSON.stringify(g.members))
  const already = await call('POST', '/groupchat', { action: 'wake', group: 'proj', nick: SEEDED_NICK })
  check('waking a running member is a no-op success', already.json?.already === true, JSON.stringify(already.json))
  const nobody = await call('POST', '/groupchat', { action: 'wake', group: 'proj', nick: '查无此人' })
  check('waking an unknown nick is a 404', nobody.status === 404, JSON.stringify(nobody.json))

  const added = await call('POST', '/groupchat', { action: 'add-member', group: '__global__', nick: SEEDED_NICK })
  check('global add-member accepted', added.json?.ok === true, JSON.stringify(added.json))
  const global = await globalGroup()
  check('invited session is a global member', global.members.some(m => m.id === SEEDED) === true, JSON.stringify(global.members))
  const twice = await call('POST', '/groupchat', { action: 'add-member', group: '__global__', nick: SEEDED_NICK })
  check('adding twice is a no-op success', twice.json?.already === true, JSON.stringify(twice.json))
  const refused = await call('POST', '/groupchat', { action: 'add-member', group: 'proj', nick: SEEDED_NICK })
  check('project group refuses manual adds', refused.status === 400, JSON.stringify(refused.json))
  const removed = await call('POST', '/groupchat', { action: 'remove-member', group: '__global__', sessionId: SEEDED })
  check('global remove-member accepted', removed.json?.ok === true, JSON.stringify(removed.json))
  check('global group is empty again', ((await globalGroup())?.members?.length ?? 0) === 0)
}

// 9. Supervision off: no judgement, no ticket, no automatic call — but the
//    message still reaches members, and an explicit @群管理 still lands.
{
  const off = await call('POST', '/groupchat', { action: 'supervision', group: 'proj', mode: 'off' })
  check('supervision off accepted', off.json?.ok === true && off.json?.supervision === 'off', JSON.stringify(off.json))
  const before = (await projGroup())?.requirements?.length ?? 0
  const judgeBefore = judgeCalls.length
  const injectedBefore = alice.injected.length
  const supervisorId = (await projGroup()).members.find(m => m.role === 'supervisor')?.id
  const supervisor = liveAgents.get(supervisorId)
  const followupsBefore = supervisor?.followups?.length ?? 0
  const injectedSupBefore = supervisor?.injected?.length ?? 0
  await call('POST', '/groupchat', { action: 'post', group: 'proj', text: '把首页标题换一下' })
  await sleep(150)
  const g = await projGroup()
  check('no ticket while supervision is off', (g.requirements?.length ?? 0) === before, `${before} -> ${g.requirements?.length}`)
  check('no judge call while supervision is off', judgeCalls.length === judgeBefore)
  check('members still receive the message', alice.injected.length > injectedBefore)
  check('supervisor is not called automatically',
    (supervisor?.followups?.length ?? 0) === followupsBefore && (supervisor?.injected?.length ?? 0) === injectedSupBefore)

  await call('POST', '/groupchat', { action: 'post', group: 'proj', text: '@群管理 过来一下' })
  const reached = await waitFor(() => (supervisor?.followups?.length ?? 0) > followupsBefore
    || (supervisor?.injected?.length ?? 0) > injectedSupBefore, 1000)
  check('explicit @群管理 still reaches it while off', reached !== null)

  const on = await call('POST', '/groupchat', { action: 'supervision', group: 'proj', mode: 'on' })
  check('supervision back on', on.json?.supervision === 'on')
  judge(WORK_VERDICT)
  await call('POST', '/groupchat', { action: 'post', group: 'proj', text: '把首页标题换成 X' })
  const after = await waitFor(async () => {
    const current = await projGroup()
    return (current?.requirements?.length ?? 0) > before ? current : null
  })
  check('tickets flow again once supervision is on', after !== null)
}

// 10. Nick rules: a member renames itself, reserved names are refused, the
//     supervisor cannot rename.
{
  const rename = await tools.get('groupchat_nick').execute({ name: '小王' }, { agent: alice })
  check('member rename succeeds', rename.ok === true && rename.name === '小王', JSON.stringify(rename))
  const g = await projGroup()
  check('roster shows the new nick', g.members.some(m => m.nick === '小王') === true, JSON.stringify(g.members))
  check('session title follows the nick', renames.includes('小王'))
  const reserved = await tools.get('groupchat_nick').execute({ name: '群管理' }, { agent: alice })
  check('reserved name refused', reserved.ok === false && String(reserved.error).includes('保留'), JSON.stringify(reserved))
  const supervisorId = g.members.find(m => m.role === 'supervisor')?.id
  const supervisorRename = await tools.get('groupchat_nick').execute({ name: '别的' }, { agent: liveAgents.get(supervisorId) })
  check('supervisor cannot rename', supervisorRename.ok === false && String(supervisorRename.error).includes('固定'), JSON.stringify(supervisorRename))
}

// 11. Mentions with spaces resolve (a session title can contain spaces).
{
  const spaced = makeAgent('session-spaced', 'D:/tmp/proj')
  liveAgents.set('session-spaced', spaced)
  stored.set('session-spaced', { cwd: 'D:/tmp/proj' })
  // The title service is the source of the nick; set it BEFORE the session goes
  // running, which is when the roster name is taken.
  const previousGet = ctx.sessionTitle.get
  ctx.sessionTitle.get = () => ({ title: 'Sum of 1 and 1' })
  emit('agent/status', { agent: spaced, status: 'running' })
  const nick = (await projGroup()).members.find(m => m.id === 'session-spaced')?.nick
  check('spaced nick adopted from the session title', nick === 'Sum of 1 and 1', String(nick))
  const before = spaced.injected.length
  judge({ relation: 'chat' })
  await call('POST', '/groupchat', { action: 'post', group: 'proj', text: '@Sum of 1 and 1 报一下进度' })
  await sleep(80)
  const addressed = spaced.injected.slice(before).some(m => textOf(m).includes('@你'))
  check('a nick with spaces is addressed, not truncated', addressed === true, JSON.stringify(spaced.injected.slice(before).map(textOf)))
  ctx.sessionTitle.get = previousGet
}

// 12. Clear, and the event stream.
{
  const frames = []
  const res = {
    writeHead() {}, write(frame) { frames.push(String(frame)) }, end() {},
    writableEnded: false, destroyed: false,
  }
  const req = { url: '/groupchat?events=1', method: 'GET', on() {} }
  await route.handler(req, res)
  check('event stream opens with a connected frame', frames.some(f => f.includes(': connected')), JSON.stringify(frames))
  const cleared = await call('POST', '/groupchat', { action: 'clear', group: 'proj' })
  check('clear accepted', cleared.json?.ok === true)
  const g = await projGroup()
  check('clear leaves only the notice', g.messages.length === 1 && g.messages[0].kind === 'system', JSON.stringify(g.messages))
  check('event stream got a frame', frames.some(f => f.includes('event: changed')), JSON.stringify(frames))
  const unknown = await call('POST', '/groupchat', { action: 'nope' })
  check('unknown action is a 400', unknown.status === 400 && unknown.json?.error === 'unknown-action')
  const missing = await call('POST', '/groupchat', { action: 'post', group: 'nope', text: 'x' })
  check('unknown group is a 404', missing.status === 404 && missing.json?.error === 'group-not-found')
}

for (const dispose of disposers) {
  try { dispose() } catch { /* teardown only */ }
}

if (failures.length > 0) {
  console.error(`\n${failures.length}/${checks} checks failed:`)
  for (const failure of failures) console.error(' -', failure)
  process.exitCode = 1
} else {
  console.log(`FLOWS OK — ${checks} checks`)
}

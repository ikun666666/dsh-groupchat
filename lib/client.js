/**
 * dsh-groupchat — browser half (web client).
 *
 * Registers the 「群聊」 tab into the conversation ViewMap. Pure consumer of the
 * host's /groupchat route: poll for the group list, post human messages and
 * renames back, and drive the human-only actions (wake / invite / approve /
 * reject / close / supervision). The @-mention popup completes against the
 * host-provided candidate list (online members + known offline sessions of that
 * project).
 *
 * Three modes share one group:
 *   聊天 — the transcript, with search, per-speaker filter and day separators
 *   现场 — a picture of the group: who is in it, who is busy, who is talking to
 *          whom, where the requirement is stuck, and a swimlane timeline
 *   需求 — the requirement board: pipeline, tickets, verdicts, both switches
 *
 * Hand-written closure-factory bundle: the host serves it verbatim and the
 * browser registers it through window.__ModuleLoader__. Only react is required
 * from the platform-shared modules.
 */

window.__ModuleLoader__.load({
  id: 'dsh-groupchat',
  factory: function (require) {
    var React = require('react')
    var primitives = require('@deepseek-ai/dsh-client-ui-primitives')
    var h = React.createElement
    var useState = React.useState
    var useEffect = React.useEffect
    var useRef = React.useRef
    var useMemo = React.useMemo

    var POLL_MS = 5000

    /**
     * 每个发言人一种配色。背景 tint + 左侧色条 + 名字着色都用它 —— 群里人一多，
     * 光靠左右对齐分不清谁是谁，颜色是最快的区分手段。用户固定用品牌蓝（和
     * @提及 的高亮同色系，右对齐一眼认出「我」），成员则按昵称哈希取色：同一个
     * 名字永远同一个颜色，改名才变。
     */
    var SPEAKER_COLORS = ['#378ADD', '#1D9E75', '#BA7517', '#7F77DD', '#D4537E', '#2AA1B3']
    var USER_COLOR = '#378ADD'
    var ONLINE_COLOR = '#1D9E75'
    var IDLE_COLOR = '#2AA1B3'
    var OFFLINE_COLOR = '#B4B2A9'
    var GOOD_COLOR = '#3FA34D'
    var WAIT_COLOR = '#C08A2E'
    var TODO_COLOR = '#D2673A'
    var MUTED_COLOR = '#8A8A8A'
    var DANGER_COLOR = '#E24B4A'

    function speakerColorOf(name) {
      var s = String(name)
      var hash = 0
      for (var i = 0; i < s.length; i++) hash = (hash * 31 + s.charCodeAt(i)) >>> 0
      return SPEAKER_COLORS[hash % SPEAKER_COLORS.length]
    }

    /** 一条消息的配色：人固定品牌蓝，成员按昵称取色。 */
    function speakerColorFor(msg) {
      return msg.kind === 'human' ? USER_COLOR : speakerColorOf(msg.name)
    }

    /**
     * 长消息自动折叠。成员们习惯发长文（总结、报告、日志），一条占满整屏，
     * 别人发的就看不见了 —— 超过阈值先折成预览，点「展开全文」看全部。
     * 阈值给得比"一屏"小得多：群里同时有多个人在发言，预览只需要够判断
     * "这条要不要读"，不需要替人读完。
     */
    var FOLD_CHARS = 120
    var FOLD_LINES = 4

    function isFoldableText(text) {
      var s = String(text)
      if (s.length > FOLD_CHARS) return true
      var lines = 1
      for (var i = 0; i < s.length; i++) {
        if (s.charCodeAt(i) === 10) {
          lines += 1
          if (lines > FOLD_LINES) return true
        }
      }
      return false
    }

    /** 按码点计数，别把 emoji 算成两个字。 */
    function codePoints(text) {
      return Array.from(String(text)).length
    }

    /** 截到 n 个字，尾巴加省略号（SVG 文本不会自动省略）。 */
    function truncate(text, n) {
      var points = Array.from(String(text == null ? '' : text))
      return points.length > n ? points.slice(0, n).join('') + '…' : points.join('')
    }

    /** 节点圈里的那个字：中文取第一个字，英文取前两个字母，不加省略号。 */
    function initialOf(name) {
      var points = Array.from(String(name == null ? '' : name).trim())
      if (points.length === 0) return '?'
      var first = points[0]
      var latin = /[A-Za-z0-9]/.test(first)
      return latin && points.length > 1 ? first + points[1] : first
    }

    /**
     * 未读红点。数据层：每个群存一个「已读到哪」的水位（消息时间戳，落
     * localStorage，刷新不丢）；只要最新的非系统消息比水位新，就把 群聊 标签
     * 点红。用户点进 群聊 页 = 全部已读，红点消失。
     *
     * 这个循环必须在**视图卸载时也活着**（视图切走就 unmount，组件里的轮询
     * 全停），所以整个机制放在模块作用域，视图只在挂载/卸载时接管与交还。
     * 红点本身画不进 DSH 的标签按钮（label 是纯字符串，React 渲染），
     * 直接在 DOM 上补一个 span —— 和 dsh-oasis-brand 改 hero 文案同一路数，
     * MutationObserver 负责补回被 React 重渲染冲掉的节点。
     */
    var READ_AT_PREFIX = 'dsh-groupchat.readAt.'

    function readWatermark(key) {
      try {
        var raw = window.localStorage.getItem(READ_AT_PREFIX + key)
        if (raw === null) return null
        var value = Number(raw)
        return Number.isFinite(value) ? value : null
      } catch (e) { return null }
    }

    function writeWatermark(key, at) {
      try { window.localStorage.setItem(READ_AT_PREFIX + key, String(at)) } catch (e) { /* private mode etc. */ }
    }

    /** 红点的模块状态与 DOM 注入。`viewMounted` 由视图挂载/卸载维护。 */
    var unreadActive = false
    var viewMounted = false
    var watchTimer = null
    var badgeBtn = null
    var badgeSpan = null
    var badgeScheduled = false
    var badgeObserver = null

    /**
     * 把红点补到「群聊」标签按钮里（没有就建，有就只更新显隐）。缓存按钮与
     * span 两个节点，正常路径只做 isConnected 检查 + 一次 display 写入；
     * 节点失效（React 重建了标签栏）才重新全量找一遍。
     */
    function ensureBadge() {
      if (badgeBtn === null || !badgeBtn.isConnected || badgeSpan === null || !badgeSpan.isConnected) {
        badgeBtn = null
        badgeSpan = null
        var strip = document.querySelector('[data-conversation-tabs]')
        if (strip !== null) {
          var buttons = strip.querySelectorAll('button')
          for (var i = 0; i < buttons.length; i++) {
            // 只认文字精确等于「群聊」的那个 —— 红点 span 自身没有文本，
            // 不会破坏这个匹配。
            if (buttons[i].textContent.trim() === '群聊') { badgeBtn = buttons[i]; break }
          }
        }
        if (badgeBtn !== null) {
          badgeSpan = badgeBtn.querySelector('[data-groupchat-unread]')
          if (badgeSpan === null) {
            badgeSpan = document.createElement('span')
            badgeSpan.setAttribute('data-groupchat-unread', '')
            badgeSpan.title = '群聊里有新消息'
            badgeSpan.style.cssText =
              'display:inline-block;width:7px;height:7px;border-radius:50%;' +
              'background:#E24B4A;margin-left:5px;vertical-align:1px;'
            badgeBtn.appendChild(badgeSpan)
          }
        }
      }
      if (badgeSpan !== null) badgeSpan.style.display = unreadActive ? 'inline-block' : 'none'
    }

    /** 同一帧里的多次触发只做一次 DOM 工作。 */
    function scheduleBadge() {
      if (badgeScheduled) return
      badgeScheduled = true
      var run = function () {
        badgeScheduled = false
        try { ensureBadge() } catch (e) { /* 红点不值得让页面崩 */ }
      }
      if (typeof requestAnimationFrame === 'function') requestAnimationFrame(run)
      else setTimeout(run, 16)
    }

    function setUnread(next) {
      unreadActive = next
      scheduleBadge()
    }

    /** 标签栏会被 React 整块重建，观察者负责把红点补回去。 */
    function installBadgeObserver() {
      if (badgeObserver !== null || typeof MutationObserver !== 'function') return
      if (document.body === null || document.body === undefined) return
      badgeObserver = new MutationObserver(function () { scheduleBadge() })
      badgeObserver.observe(document.body, { childList: true, subtree: true })
    }

    /**
     * 用一份 /groupchat 载荷算未读。`markRead` 是用户正在看着群聊页时的模式：
     * 水位直接推进到最新（进页面 = 全已读）。
     *
     * 第一次见到某个群时水位直接初始化为当前最新、**不点红点** —— 否则装上新
     * 版本的第一眼，所有历史消息都算未读，红点永远亮着。系统消息（上线/下线）
     * 推进水位但本身不算未读：那类广播不值得点红点。
     */
    function notePayload(payload, markRead) {
      if (!payload || payload.ok !== true || !Array.isArray(payload.groups)) return
      var anyUnread = false
      for (var i = 0; i < payload.groups.length; i++) {
        var g = payload.groups[i]
        var messages = g.messages || []
        var newest = 0
        var newestChat = 0
        for (var j = 0; j < messages.length; j++) {
          var at = Number(messages[j].at) || 0
          if (at > newest) newest = at
          if (messages[j].kind !== 'system' && at > newestChat) newestChat = at
        }
        var key = String(g.key)
        var watermark = readWatermark(key)
        if (watermark === null) {
          writeWatermark(key, newest)
          watermark = newest
        }
        if (markRead) {
          writeWatermark(key, newest)
          watermark = newest
        }
        if (newestChat > watermark) anyUnread = true
      }
      setUnread(anyUnread)
    }

    /** 视图不在时的一次未读巡检（视图在时它自己轮询并标记已读）。 */
    function watchRefresh() {
      if (viewMounted) return
      fetch('/groupchat', { cache: 'no-store' })
        .then(function (r) {
          if (r.status === 404) { stopWatch(true); return null }
          return r.json()
        })
        .then(function (payload) {
          if (payload === null) return
          if (!payload || payload.ok !== true) return
          if (payload.active === false) { stopWatch(true); return }
          if (viewMounted) return
          notePayload(payload, false)
        })
        .catch(function () { /* 网络抖动：下一拍重试 */ })
    }

    function startWatch() {
      if (viewMounted || watchTimer !== null) return
      installBadgeObserver()
      scheduleBadge()
      watchRefresh()
      watchTimer = setInterval(watchRefresh, POLL_MS)
    }

    function stopWatch(clear) {
      if (watchTimer !== null) {
        clearInterval(watchTimer)
        watchTimer = null
      }
      if (clear === true) setUnread(false)
    }

    // 页面在后台时计时器会被压到很慢，回到前台先立刻补一次巡检。
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState === 'visible' && watchTimer !== null) watchRefresh()
    })

    // The conversation "active" phase lets .viewArea grow with content and
    // scrolls the whole view in the resident scrollport. For an app-like chat
    // layout (own scrolling feed + pinned composer) we re-constrain the host
    // wrapper while OUR view is mounted, keyed off a marker attribute.
    // :has() is guaranteed available (DSH's own ConversationRoot CSS uses it).
    //
    // The keyframes below drive the 现场 view: a message that just went out is
    // drawn as a flowing dashed line, so "who is talking right now" is visible
    // without reading a single word.
    var layoutStyle = document.createElement('style')
    layoutStyle.textContent =
      "[data-slot='conversation.session']:has([data-groupchat-root]) {" +
      ' flex: 1 1 0 !important; min-height: 0 !important; display: flex !important;' +
      ' flex-direction: column !important; overflow: hidden !important; }' +
      "[data-slot='conversation.session']:has([data-groupchat-root]) > div {" +
      ' flex: 1 1 0 !important; min-height: 0 !important; overflow: hidden !important; }' +
      '@keyframes gc-dash { to { stroke-dashoffset: -24; } }' +
      '[data-gc-flow] { stroke-dasharray: 6 6; animation: gc-dash 1s linear infinite; }' +
      '[data-gc-node] { cursor: pointer; }' +
      '[data-gc-dot] { cursor: pointer; }'
    document.head.appendChild(layoutStyle)

    var LAST_GROUP_KEY = 'dsh-groupchat.lastGroup'
    var SIDEBAR_KEY = 'dsh-groupchat.sidebarCollapsed'
    var PANEL_KEY = 'dsh-groupchat.panelCollapsed'
    var MODE_KEY = 'dsh-groupchat.mode'
    var DRAFT_KEY_PREFIX = 'dsh-groupchat.draft.'

    /** Remember the group the user looked at last, across tab switches/reloads. */
    function rememberGroup(key) {
      try { window.localStorage.setItem(LAST_GROUP_KEY, key) } catch (e) { /* private mode etc. */ }
    }

    function recalledGroup() {
      try { return window.localStorage.getItem(LAST_GROUP_KEY) } catch (e) { return null }
    }

    /** Sidebar collapsed? Remembered, so a reload does not re-open it. */
    function readCollapsed() {
      try { return window.localStorage.getItem(SIDEBAR_KEY) === '1' } catch (e) { return false }
    }

    function rememberCollapsed(collapsed) {
      try {
        if (collapsed) window.localStorage.setItem(SIDEBAR_KEY, '1')
        else window.localStorage.removeItem(SIDEBAR_KEY)
      } catch (e) { /* private mode etc. */ }
    }

    /** The right-hand member panel, same deal. */
    function readPanelCollapsed() {
      try { return window.localStorage.getItem(PANEL_KEY) === '1' } catch (e) { return false }
    }

    function rememberPanelCollapsed(collapsed) {
      try {
        if (collapsed) window.localStorage.setItem(PANEL_KEY, '1')
        else window.localStorage.removeItem(PANEL_KEY)
      } catch (e) { /* private mode etc. */ }
    }

    function readMode() {
      try {
        var mode = window.localStorage.getItem(MODE_KEY)
        return mode === 'stage' || mode === 'board' ? mode : 'chat'
      } catch (e) { return 'chat' }
    }

    function rememberMode(mode) {
      try { window.localStorage.setItem(MODE_KEY, mode) } catch (e) { /* private mode etc. */ }
    }

    /**
     * The composer draft, remembered per group.
     *
     * The view is UNMOUNTED on every tab switch (and on reload), so component
     * state dies with it — a half-typed message used to be gone the moment the
     * user glanced at another tab. The draft therefore lives in localStorage,
     * keyed per group, which makes group switches keep each one's own text too.
     */
    function readDraft(key) {
      if (key === null || key === undefined) return ''
      try { return window.localStorage.getItem(DRAFT_KEY_PREFIX + key) || '' } catch (e) { return '' }
    }

    function writeDraft(key, value) {
      if (key === null || key === undefined) return
      try {
        if (value === '') window.localStorage.removeItem(DRAFT_KEY_PREFIX + key)
        else window.localStorage.setItem(DRAFT_KEY_PREFIX + key, value)
      } catch (e) { /* private mode etc. */ }
    }

    /** The panel-toggle glyph: a rounded frame with its left column filled. */
    function PanelIcon() {
      return h('svg', { viewBox: '0 0 16 16', width: 15, height: 15, style: { display: 'block', flexShrink: 0 } },
        h('rect', { x: 1.4, y: 2.6, width: 13.2, height: 10.8, rx: 2, fill: 'none', stroke: 'currentColor', strokeWidth: 1.3 }),
        h('path', { d: 'M3.4 2.6h3.1v10.8H3.4a2 2 0 0 1-2-2V4.6a2 2 0 0 1 2-2z', fill: 'currentColor', opacity: 0.9 }))
    }

    /** Same glyph mirrored, for the right-hand member panel. */
    function PanelIconRight() {
      return h('svg', { viewBox: '0 0 16 16', width: 15, height: 15, style: { display: 'block', flexShrink: 0 } },
        h('rect', { x: 1.4, y: 2.6, width: 13.2, height: 10.8, rx: 2, fill: 'none', stroke: 'currentColor', strokeWidth: 1.3 }),
        h('path', { d: 'M12.6 2.6H9.5v10.8h3.1a2 2 0 0 0 2-2V4.6a2 2 0 0 0-2-2z', fill: 'currentColor', opacity: 0.9 }))
    }

    /**
     * The supervisor's nick, fixed and reserved on the host side. The tab needs
     * it in two places — the always-present entry in the @ popup, and filtering
     * it out of the ordinary candidate list so it cannot be listed twice.
     * Must match `SUPERVISOR_NAME` in lib/host/constants.js.
     */
    var SUPERVISOR_NAME = '群管理'
    /** The voice that posts requirement conversions; rendered as a card, not a bubble. */
    var REVIEWER_NAME = '需求评审'
    var CREATE_MEMBER_COMMAND = '创建成员'

    /** Per-message cap fallback; the host sends the real number in `caps`. */
    var DEFAULT_TEXT_CAP = 400

    /**
     * The app's own navigation service (`ui-workspace`), the same one a click on
     * a sidebar row goes through: `openSession(id)` selects that session and
     * shows its Conversation. Filled in from `apply` when the service is
     * available; null means "this build cannot navigate", and the chips simply
     * stop being clickable targets rather than throwing on click.
     */
    var workspaceNav = null

    function openMemberSession(m) {
      if (!m || typeof m.id !== 'string' || m.id === '') return
      if (workspaceNav === null || typeof workspaceNav.openSession !== 'function') return
      try {
        workspaceNav.openSession(m.id)
      } catch (error) {
        // A session the navigation owner does not know (archived, stale list)
        // is refused there; a click that does nothing is the right outcome.
      }
    }

    var styles = {
      root: { display: 'flex', height: '100%', width: '100%', minWidth: 0, minHeight: 0, overflow: 'hidden', boxSizing: 'border-box', fontSize: '13px', lineHeight: 1.6 },
      sidebar: { width: '180px', flexShrink: 0, borderRight: '0.5px solid color-mix(in srgb, currentColor 15%, transparent)', padding: '10px 8px', display: 'flex', flexDirection: 'column', minHeight: 0 },
      sideList: { flex: '1 1 auto', minHeight: 0, overflowY: 'auto' },
      searchWrap: { flexShrink: 0, marginBottom: '8px' },
      searchInput: { width: '100%', height: '26px', padding: '0 8px', fontSize: '12px', borderRadius: '8px', border: '0.5px solid color-mix(in srgb, currentColor 25%, transparent)', background: 'transparent', color: 'inherit', outline: 'none' },
      sideCount: { marginLeft: 'auto', fontSize: '11px', opacity: 0.55, fontWeight: 400 },
      sideTitle: { fontSize: '11px', opacity: 0.55, margin: '0 0 8px 6px' },
      // The global group's own block, pinned BELOW the project list and above
      // the settings area. It is not a project, so it must not sit among them —
      // and keeping it out of the scrolling list means it never scrolls away.
      globalWrap: { flexShrink: 0, padding: '8px 8px 0', marginTop: '8px', borderTop: '0.5px solid color-mix(in srgb, currentColor 12%, transparent)' },
      globalItem: { border: '0.5px solid color-mix(in srgb, #378ADD 45%, transparent)', marginBottom: 0 },
      groupItem: { borderRadius: '8px', padding: '8px 10px', marginBottom: '4px', cursor: 'pointer' },
      groupItemActive: { background: 'color-mix(in srgb, currentColor 8%, transparent)' },
      groupName: { fontSize: '13px', fontWeight: 500, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
      groupPreview: { fontSize: '11px', opacity: 0.55, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', margin: '3px 0 0' },
      modelRowWrap: { flexShrink: 0, position: 'relative', marginTop: '8px', paddingTop: '8px', borderTop: '0.5px solid color-mix(in srgb, currentColor 12%, transparent)' },
      // The card and rows copy DSH's own model selector (ModelSelect.module.css):
      // 20px card, 4px padding, 40px root cells, 38px options, 10px radii.
      //
      // The surface MUST be opaque. This card floats up over the sidebar
      // (`bottom: 100%`), so anything showing through it collides with the card's
      // own text — the group preview line ("跨工作区 · @名字 拉人进来") was
      // landing right on top of the note at the bottom of this card.
      //
      // 🔴 Do NOT paint this with `--dsw-specific-menu`. That token is
      // translucent BY DESIGN — every definition DSH ships carries alpha
      // (`rgba(48, 49, 54, .94)`, `rgba(67, 69, 74, .45)`, `#303136f0`,
      // `#43454a73`) because DSH pairs it with `backdrop-filter` on its own
      // menus, and the blur is what keeps them legible.
      //
      // This card has no backdrop filter, so that alpha is just see-through:
      // whatever sits behind it (the sidebar's group list, its preview lines)
      // reads as ghost text inside the card. Both fixes have to line up —
      // first the 8% `currentColor` fallback went, then the token itself.
      //
      // `--dsw-alias-bg-layer-3` is the opaque surface `--dsw-specific-menu`
      // aliases to: dark `rgb(53, 54, 56)`, light `rgb(255, 255, 255)`. The
      // literal fallback matches the dark value so an unresolvable token still
      // yields an opaque card.
      modelCard: { position: 'absolute', left: 0, right: 0, bottom: '100%', marginBottom: '8px', zIndex: 20, display: 'flex', flexDirection: 'column', maxHeight: '280px', overflow: 'hidden', padding: '4px', borderRadius: '20px', background: 'var(--dsw-alias-bg-layer-3, #353638)', boxShadow: 'var(--dsw-elevation-prominent, 0 8px 28px rgba(0,0,0,0.28))', color: 'var(--dsw-alias-label-primary, inherit)' },
      modelScroll: { minHeight: 0, overflowY: 'auto' },
      modelCell: { display: 'flex', alignItems: 'center', gap: '8px', width: '100%', height: '40px', padding: '0 10px', border: 'none', borderRadius: '10px', background: 'transparent', color: 'inherit', fontSize: '14px', lineHeight: '22px', textAlign: 'left', cursor: 'pointer' },
      modelCellLabel: { flex: '0 0 auto', whiteSpace: 'nowrap' },
      modelCellValue: { flex: '1 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', textAlign: 'right', color: 'var(--dsw-alias-label-tertiary, currentColor)', opacity: 0.75 },
      modelCellChevron: { flex: '0 0 auto', opacity: 0.6, fontSize: '12px' },
      modelGroupTitle: { position: 'sticky', top: 0, padding: '5px 8px 3px', background: 'inherit', color: 'var(--dsw-alias-label-tertiary, currentColor)', opacity: 0.7, fontSize: '12px', lineHeight: '18px', fontWeight: 500 },
      modelOption: { display: 'flex', alignItems: 'center', gap: '8px', width: '100%', minHeight: '38px', padding: '6px 8px', border: 'none', borderRadius: '10px', background: 'transparent', color: 'inherit', textAlign: 'left', cursor: 'pointer' },
      modelOptionName: { flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: '14px', lineHeight: '20px', fontWeight: 500 },
      modelCheck: { flex: '0 0 18px', textAlign: 'center' },
      modelNote: { display: 'flex', alignItems: 'center', gap: '8px', padding: '8px 10px 6px', marginTop: '4px', borderTop: '0.5px solid color-mix(in srgb, currentColor 12%, transparent)', fontSize: '12px', lineHeight: '17px', color: 'var(--dsw-alias-label-tertiary, currentColor)', opacity: 0.8 },
      modelReset: { marginLeft: 'auto', flexShrink: 0, fontWeight: 600, color: '#378ADD', cursor: 'pointer' },
      modelTrigger: { display: 'flex', alignItems: 'center', gap: '4px', width: '100%', height: '28px', padding: '0 4px 0 8px', border: '0.5px solid color-mix(in srgb, currentColor 20%, transparent)', borderRadius: '24px', background: 'transparent', color: 'var(--dsw-alias-label-secondary, inherit)', fontSize: '13px', lineHeight: '20px', fontWeight: 500, cursor: 'pointer', textAlign: 'left' },
      modelTriggerLabel: { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
      modelTriggerEffort: { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: 'var(--dsw-alias-label-caption, currentColor)', opacity: 0.65 },
      modelChevron: { flex: '0 0 auto', marginLeft: 'auto', opacity: 0.6, fontSize: '11px', transition: 'transform 120ms ease' },
      modelChevronOpen: { transform: 'rotate(180deg)' },
      // Update notice: one line at the very bottom of the sidebar. Kept quiet
      // (amber, not a filled block) so it reads as information, not an alert
      // that competes with the group list.
      updateRow: { flexShrink: 0, position: 'relative', marginTop: '8px' },
      updateBar: { display: 'flex', alignItems: 'center', gap: '6px', width: '100%', padding: '5px 8px', border: '0.5px solid #BA7517', borderRadius: '8px', background: 'color-mix(in srgb, #BA7517 12%, transparent)', color: 'inherit', fontSize: '12px', lineHeight: '18px', textAlign: 'left', cursor: 'pointer' },
      updateBarLabel: { flex: '1 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
      updateBarAction: { flex: '0 0 auto', fontWeight: 500, color: '#BA7517' },
      // Wider than the sidebar on purpose: the address and the three steps do
      // not fit in 180px, and a card clipped to the sidebar width was both
      // cramped and unreadable. Anchored to the row's LEFT edge and allowed to
      // run past the sidebar border, with a real opaque surface — the model
      // card below already reads as solid, and matching it is what makes this
      // look like part of the same UI.
      updateCard: { position: 'absolute', left: 0, width: '340px', bottom: '100%', marginBottom: '8px', zIndex: 30, display: 'flex', flexDirection: 'column', padding: '12px', borderRadius: '16px', background: 'var(--dsw-specific-menu, #1c1c1e)', backdropFilter: 'blur(20px)', WebkitBackdropFilter: 'blur(20px)', border: '0.5px solid color-mix(in srgb, currentColor 20%, transparent)', boxShadow: 'var(--dsw-elevation-prominent, 0 8px 28px rgba(0,0,0,0.28))', color: 'var(--dsw-alias-label-primary, inherit)' },
      updateCardTitle: { display: 'flex', alignItems: 'center', gap: '8px', margin: 0, fontSize: '14px', lineHeight: '20px', fontWeight: 500 },
      updateClose: { flex: '0 0 auto', marginLeft: 'auto', border: 'none', background: 'transparent', color: 'inherit', opacity: 0.5, fontSize: '14px', lineHeight: '18px', cursor: 'pointer', padding: '0 2px' },
      updateSteps: { margin: '10px 0 0', padding: 0, listStyle: 'none', counterReset: 'gcstep' },
      updateStep: { display: 'flex', gap: '8px', margin: '0 0 8px', fontSize: '12px', lineHeight: '18px' },
      updateStepNum: { flex: '0 0 16px', height: '16px', marginTop: '1px', borderRadius: '50%', background: 'color-mix(in srgb, currentColor 12%, transparent)', fontSize: '10px', lineHeight: '16px', textAlign: 'center', fontWeight: 500 },
      updateStepBody: { flex: '1 1 auto', minWidth: 0 },
      updateStepNote: { display: 'block', marginTop: '1px', opacity: 0.6, fontSize: '11px', lineHeight: '16px' },
      updateUrlRow: { display: 'flex', alignItems: 'center', gap: '6px', margin: '2px 0 0' },
      updateUrl: { flex: '1 1 auto', minWidth: 0, padding: '5px 8px', border: '0.5px solid color-mix(in srgb, currentColor 25%, transparent)', borderRadius: '8px', background: 'transparent', color: 'inherit', fontSize: '11px', lineHeight: '16px', fontFamily: 'var(--font-mono, monospace)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
      updateCopy: { flex: '0 0 auto', padding: '5px 10px', border: '0.5px solid #378ADD', borderRadius: '8px', background: 'transparent', color: '#378ADD', fontSize: '12px', lineHeight: '16px', cursor: 'pointer' },
      updateCopyDone: { borderColor: '#1D9E75', color: '#1D9E75' },
      updateCopyFail: { borderColor: '#BA7517', color: '#BA7517' },
      updateFoot: { margin: '8px 0 0', paddingTop: '8px', borderTop: '0.5px solid color-mix(in srgb, currentColor 12%, transparent)', fontSize: '11px', lineHeight: '16px', opacity: 0.6 },
      onlineBadge: { fontSize: '11px', borderRadius: '8px', padding: '1px 7px', border: '0.5px solid color-mix(in srgb, currentColor 25%, transparent)', whiteSpace: 'nowrap' },
      main: { flex: 1, display: 'flex', flexDirection: 'column', minWidth: 0, minHeight: 0, overflow: 'hidden' },
      head: { padding: '10px 14px 8px', borderBottom: '0.5px solid color-mix(in srgb, currentColor 15%, transparent)' },
      headRow: { display: 'flex', alignItems: 'center', gap: '8px' },
      groupTitle: { fontSize: '14px', fontWeight: 500 },
      toggleBtn: { display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: '22px', height: '22px', padding: 0, borderRadius: '6px', border: '0.5px solid color-mix(in srgb, currentColor 25%, transparent)', background: 'transparent', color: 'inherit', cursor: 'pointer', flexShrink: 0, opacity: 0.75 },
      renameBtn: { fontSize: '11px', opacity: 0.55, border: '0.5px solid color-mix(in srgb, currentColor 25%, transparent)', borderRadius: '8px', padding: '1px 8px', cursor: 'pointer', background: 'transparent', color: 'inherit' },
      // The mode switch. Three segments, one of them always active.
      tabs: { display: 'inline-flex', alignItems: 'center', gap: '2px', padding: '2px', borderRadius: '10px', border: '0.5px solid color-mix(in srgb, currentColor 18%, transparent)' },
      tab: { display: 'inline-flex', alignItems: 'center', gap: '5px', fontSize: '12px', lineHeight: '18px', padding: '3px 10px', borderRadius: '8px', border: 'none', background: 'transparent', color: 'inherit', opacity: 0.6, cursor: 'pointer' },
      tabActive: { display: 'inline-flex', alignItems: 'center', gap: '5px', fontSize: '12px', lineHeight: '18px', padding: '3px 10px', borderRadius: '8px', border: 'none', background: 'color-mix(in srgb, currentColor 12%, transparent)', color: 'inherit', fontWeight: 500, cursor: 'pointer' },
      tabCount: { fontSize: '10px', lineHeight: '14px', padding: '0 5px', borderRadius: '6px', background: 'color-mix(in srgb, ' + WAIT_COLOR + ' 22%, transparent)', color: WAIT_COLOR, fontWeight: 600 },
      live: { display: 'inline-flex', alignItems: 'center', gap: '5px', fontSize: '11px', opacity: 0.55, whiteSpace: 'nowrap' },
      chips: { display: 'flex', gap: '6px', marginTop: '8px', flexWrap: 'wrap' },
      chip: { display: 'inline-flex', alignItems: 'center', gap: '5px', fontSize: '11px', border: '0.5px solid color-mix(in srgb, currentColor 25%, transparent)', borderRadius: '10px', padding: '2px 9px' },
      // The workspace heading inside the chip row (global group only): a plain
      // label, deliberately without a border so it does not read as a member.
      chipGroup: { fontSize: '11px', opacity: 0.5, marginLeft: '2px' },
      // The supervisor's chip. Bordered in the same blue the global group uses
      // for its own item, because both mean "this one is not an ordinary
      // member" — and it is the only member the user created by hand.
      chipSupervisor: { borderColor: 'color-mix(in srgb, #378ADD 55%, transparent)' },
      chipClickable: { cursor: 'pointer' },
      chipRole: { fontSize: '10px', lineHeight: '14px', padding: '0 5px', borderRadius: '6px', color: '#378ADD', background: 'color-mix(in srgb, #378ADD 14%, transparent)' },
      dot: { width: '6px', height: '6px', borderRadius: '50%', background: ONLINE_COLOR, display: 'inline-block', flexShrink: 0 },
      headHint: { fontSize: '11px', opacity: 0.45, margin: '6px 0 0' },
      banner: { display: 'flex', alignItems: 'center', gap: '8px', padding: '6px 14px', fontSize: '12px', color: DANGER_COLOR, borderBottom: '0.5px solid color-mix(in srgb, ' + DANGER_COLOR + ' 40%, transparent)', background: 'color-mix(in srgb, ' + DANGER_COLOR + ' 10%, transparent)' },
      bannerClose: { marginLeft: 'auto', border: 'none', background: 'transparent', color: 'inherit', cursor: 'pointer', fontSize: '12px', opacity: 0.7 },
      // The requirement strip. Always visible while a ticket is open: the user
      // must be able to see "需求现在到哪一步了" without asking — that IS the
      // plan-mode surface. Clicking it opens the 需求 board.
      reqBar: {
        flexShrink: 0, display: 'flex', alignItems: 'center', gap: '8px',
        padding: '6px 14px', minHeight: '28px', boxSizing: 'border-box',
        borderBottom: '0.5px solid color-mix(in srgb, currentColor 12%, transparent)',
        fontSize: '11px', cursor: 'pointer',
      },
      reqId: { fontWeight: 600, opacity: 0.7, flexShrink: 0 },
      reqStatus: { flexShrink: 0, fontWeight: 500 },
      reqText: {
        flex: '1 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis',
        whiteSpace: 'nowrap', opacity: 0.55,
      },
      reqApprove: {
        flexShrink: 0, fontSize: '11px', padding: '2px 10px', borderRadius: '6px',
        border: '0.5px solid color-mix(in srgb, ' + GOOD_COLOR + ' 55%, transparent)',
        background: 'color-mix(in srgb, ' + GOOD_COLOR + ' 18%, transparent)',
        color: 'inherit', cursor: 'pointer', fontWeight: 600,
      },
      reqMode: {
        flexShrink: 0, fontSize: '10px', padding: '1px 6px', borderRadius: '6px',
        border: '0.5px solid color-mix(in srgb, currentColor 25%, transparent)',
        background: 'transparent', color: 'inherit', cursor: 'pointer', opacity: 0.6,
      },
      // The pipeline stepper inside the strip: five dots, the current one lit.
      pipe: { display: 'inline-flex', alignItems: 'center', gap: '4px', flexShrink: 0 },
      pipeStep: { fontSize: '10px', lineHeight: '14px', padding: '0 6px', borderRadius: '6px', border: '0.5px solid color-mix(in srgb, currentColor 20%, transparent)', opacity: 0.45, whiteSpace: 'nowrap' },
      pipeStepDone: { fontSize: '10px', lineHeight: '14px', padding: '0 6px', borderRadius: '6px', border: '0.5px solid color-mix(in srgb, ' + GOOD_COLOR + ' 45%, transparent)', color: GOOD_COLOR, whiteSpace: 'nowrap' },
      pipeStepNow: { fontSize: '10px', lineHeight: '14px', padding: '0 6px', borderRadius: '6px', border: '0.5px solid color-mix(in srgb, ' + WAIT_COLOR + ' 60%, transparent)', background: 'color-mix(in srgb, ' + WAIT_COLOR + ' 16%, transparent)', color: WAIT_COLOR, fontWeight: 600, whiteSpace: 'nowrap' },
      pipeArrow: { fontSize: '10px', opacity: 0.3 },
      modeBody: { flex: 1, display: 'flex', flexDirection: 'column', minWidth: 0, minHeight: 0, overflow: 'hidden' },
      feedBar: { flexShrink: 0, display: 'flex', alignItems: 'center', gap: '8px', padding: '6px 14px', borderBottom: '0.5px solid color-mix(in srgb, currentColor 10%, transparent)' },
      feedSearch: { flex: '0 1 200px', minWidth: 0, height: '24px', padding: '0 8px', fontSize: '12px', borderRadius: '8px', border: '0.5px solid color-mix(in srgb, currentColor 22%, transparent)', background: 'transparent', color: 'inherit', outline: 'none' },
      filterChip: { display: 'inline-flex', alignItems: 'center', gap: '5px', fontSize: '11px', padding: '1px 8px', borderRadius: '8px', border: '0.5px solid color-mix(in srgb, currentColor 25%, transparent)', background: 'transparent', color: 'inherit', cursor: 'pointer' },
      feedCount: { marginLeft: 'auto', fontSize: '11px', opacity: 0.45, whiteSpace: 'nowrap' },
      feed: { flex: 1, width: '100%', minWidth: 0, overflowY: 'auto', overflowX: 'hidden', padding: '12px 14px', display: 'flex', flexDirection: 'column', gap: '10px', boxSizing: 'border-box' },
      sysLine: { textAlign: 'center', fontSize: '11px', opacity: 0.45, margin: 0 },
      dayLine: { display: 'flex', alignItems: 'center', gap: '8px', fontSize: '11px', opacity: 0.4, margin: '2px 0' },
      dayRule: { flex: 1, height: '0.5px', background: 'color-mix(in srgb, currentColor 20%, transparent)' },
      // 气泡的底色/色条/名字颜色由 speakerColorOf 逐条算出来（见 bubbleStyleOf），
      // 这两个只负责左右对齐：人靠右、成员靠左。
      bubble: { maxWidth: '80%', width: 'fit-content', minWidth: 0, borderRadius: '8px', padding: '8px 12px', boxSizing: 'border-box' },
      // 一条消息占满一行，气泡在行内靠左/靠右。百分比宽度只有相对一个"确定的"
      // 父宽度才生效——直接把气泡放在滚动列里，`maxWidth: 80%` 会因为父宽度
      // 不定而失效，长文本按 max-content 撑开，整块跑出可视区。行容器补上
      // `width: 100%` 后，气泡的 80% 才有参照。
      msgRow: { display: 'flex', width: '100%', minWidth: 0, boxSizing: 'border-box' },
      msgRowFocus: { display: 'flex', width: '100%', minWidth: 0, boxSizing: 'border-box', outline: '1px solid color-mix(in srgb, ' + USER_COLOR + ' 60%, transparent)', outlineOffset: '4px', borderRadius: '8px' },
      bubbleHuman: { marginLeft: 'auto' },
      bubbleAgent: { marginRight: 'auto' },
      bubbleMeta: { fontSize: '11px', margin: '0 0 3px' },
      bubbleName: { fontWeight: 500 },
      bubbleTime: { opacity: 0.55 },
      bubbleText: { margin: 0, whiteSpace: 'pre-wrap', wordBreak: 'break-word', overflowWrap: 'anywhere', minWidth: 0 },
      // 折起来的样子：4 行后截断（-webkit-line-clamp 会自己在末尾打省略号）。
      bubbleClamp: { display: '-webkit-box', WebkitBoxOrient: 'vertical', WebkitLineClamp: FOLD_LINES, overflow: 'hidden' },
      foldBtn: { marginTop: '4px', padding: 0, border: 'none', background: 'transparent', color: 'inherit', opacity: 0.55, fontSize: '11px', lineHeight: '16px', cursor: 'pointer' },
      mention: { fontWeight: 500, color: '#378ADD' },
      // A requirement conversion is a document, not chatter: full width, amber
      // edge, and a header that says which ticket it is.
      cardBubble: { width: '100%', maxWidth: '100%', borderRadius: '10px', padding: '10px 12px', boxSizing: 'border-box', border: '0.5px solid color-mix(in srgb, ' + WAIT_COLOR + ' 45%, transparent)', background: 'color-mix(in srgb, ' + WAIT_COLOR + ' 8%, transparent)' },
      cardHead: { display: 'flex', alignItems: 'center', gap: '8px', fontSize: '11px', margin: '0 0 6px' },
      cardTag: { fontSize: '10px', lineHeight: '14px', padding: '0 6px', borderRadius: '6px', color: WAIT_COLOR, background: 'color-mix(in srgb, ' + WAIT_COLOR + ' 16%, transparent)', fontWeight: 600 },
      composer: { padding: '10px 14px', borderTop: '0.5px solid color-mix(in srgb, currentColor 15%, transparent)', position: 'relative' },
      quickRow: { display: 'flex', gap: '6px', flexWrap: 'wrap', marginBottom: '8px' },
      quickChip: { fontSize: '11px', lineHeight: '16px', padding: '1px 8px', borderRadius: '8px', border: '0.5px solid color-mix(in srgb, currentColor 22%, transparent)', background: 'transparent', color: 'inherit', cursor: 'pointer', whiteSpace: 'nowrap' },
      quickChipAccent: { fontSize: '11px', lineHeight: '16px', padding: '1px 8px', borderRadius: '8px', border: '0.5px solid color-mix(in srgb, ' + USER_COLOR + ' 50%, transparent)', background: 'transparent', color: USER_COLOR, cursor: 'pointer', whiteSpace: 'nowrap' },
      composerRow: { display: 'flex', gap: '8px', alignItems: 'flex-end' },
      input: { flex: 1, fontSize: '13px', padding: '6px 10px', borderRadius: '8px', border: '0.5px solid color-mix(in srgb, currentColor 25%, transparent)', background: 'transparent', color: 'inherit', outline: 'none', fontFamily: 'inherit', lineHeight: 1.5, resize: 'none', minHeight: '34px', maxHeight: '120px' },
      sendBtn: { fontSize: '13px', padding: '6px 14px', borderRadius: '8px', border: '0.5px solid color-mix(in srgb, currentColor 25%, transparent)', background: 'transparent', color: 'inherit', cursor: 'pointer', flexShrink: 0 },
      counter: { fontSize: '10px', opacity: 0.45, marginTop: '4px', textAlign: 'right' },
      popup: { position: 'absolute', bottom: '100%', left: '14px', marginBottom: '6px', minWidth: '220px', border: '0.5px solid color-mix(in srgb, currentColor 30%, transparent)', borderRadius: '8px', background: 'var(--dsw-alias-bg-layer-3, #353638)', boxShadow: 'var(--dsw-elevation-prominent, 0 8px 28px rgba(0,0,0,0.28))', padding: '4px 0', zIndex: 10 },
      popupHead: { display: 'flex', alignItems: 'center', padding: '0 8px 4px' },
      popupFilter: { flex: 1, minWidth: 0, fontSize: '11px', padding: '3px 8px', borderRadius: '6px', border: '0.5px solid color-mix(in srgb, currentColor 25%, transparent)', background: 'transparent', color: 'inherit', outline: 'none' },
      // Capped height with its own scroll: the popup sits over the feed, so it
      // must never grow to the point of hiding the conversation. Every match is
      // in here — the list scrolls rather than truncating.
      popupList: { maxHeight: '216px', overflowY: 'auto', borderTop: '0.5px solid color-mix(in srgb, currentColor 12%, transparent)' },
      popupItem: { padding: '4px 10px', display: 'flex', alignItems: 'center', gap: '6px', fontSize: '12px', cursor: 'pointer' },
      popupItemActive: { background: 'color-mix(in srgb, currentColor 10%, transparent)' },
      // Where a candidate lives. Offline is stated once for the whole list, so
      // per-row hints stay down to just this — the workspace, which differs.
      popupWhere: { fontSize: '11px', opacity: 0.5, marginLeft: 'auto', paddingLeft: '8px', flexShrink: 0, maxWidth: '45%', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
      popupEmpty: { fontSize: '11px', opacity: 0.5, margin: '6px 10px' },
      popupNote: { fontSize: '11px', opacity: 0.5, margin: 0, padding: '4px 10px', borderTop: '0.5px solid color-mix(in srgb, currentColor 12%, transparent)' },
      popupCreate: { borderTop: '0.5px solid color-mix(in srgb, currentColor 15%, transparent)', marginTop: '2px', color: '#378ADD' },
      // ------------------------------------------------------ member panel
      panel: { width: '232px', flexShrink: 0, borderLeft: '0.5px solid color-mix(in srgb, currentColor 15%, transparent)', display: 'flex', flexDirection: 'column', minHeight: 0 },
      panelHead: { display: 'flex', alignItems: 'center', gap: '6px', padding: '10px 10px 6px' },
      panelTitle: { fontSize: '11px', opacity: 0.55 },
      panelBody: { flex: '1 1 auto', minHeight: 0, overflowY: 'auto', padding: '0 8px 10px' },
      panelSection: { fontSize: '11px', opacity: 0.45, margin: '10px 4px 4px' },
      panelRow: { display: 'flex', alignItems: 'center', gap: '6px', padding: '4px 6px', borderRadius: '8px' },
      panelRowActive: { background: 'color-mix(in srgb, currentColor 8%, transparent)' },
      panelNick: { flex: '1 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: '12px', cursor: 'pointer' },
      panelState: { fontSize: '10px', opacity: 0.5, whiteSpace: 'nowrap' },
      panelBtn: { fontSize: '10px', lineHeight: '14px', padding: '1px 6px', borderRadius: '6px', border: '0.5px solid color-mix(in srgb, currentColor 25%, transparent)', background: 'transparent', color: 'inherit', cursor: 'pointer', flexShrink: 0 },
      panelEmpty: { fontSize: '11px', opacity: 0.45, margin: '4px 6px' },
      panelFoot: { flexShrink: 0, padding: '8px 10px', borderTop: '0.5px solid color-mix(in srgb, currentColor 12%, transparent)', fontSize: '10px', opacity: 0.45, lineHeight: '15px' },
      // ----------------------------------------------------------- 现场
      stageWrap: { flex: '1 1 auto', minHeight: 0, overflowY: 'auto', padding: '12px 14px', display: 'flex', flexDirection: 'column', gap: '12px' },
      stageBox: { border: '0.5px solid color-mix(in srgb, currentColor 14%, transparent)', borderRadius: '12px', padding: '10px 12px' },
      stageBoxTitle: { display: 'flex', alignItems: 'center', gap: '8px', fontSize: '12px', fontWeight: 500, margin: '0 0 8px' },
      stageNote: { fontSize: '11px', opacity: 0.5, margin: '0 0 8px' },
      legend: { display: 'flex', flexWrap: 'wrap', gap: '10px', fontSize: '11px', opacity: 0.6, marginTop: '6px' },
      legendItem: { display: 'inline-flex', alignItems: 'center', gap: '5px' },
      nodeCard: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', padding: '8px 10px', borderRadius: '10px', border: '0.5px solid color-mix(in srgb, currentColor 16%, transparent)', fontSize: '12px' },
      nodeCardName: { fontWeight: 600 },
      nodeCardMeta: { fontSize: '11px', opacity: 0.55 },
      // ----------------------------------------------------------- 需求
      boardWrap: { flex: '1 1 auto', minHeight: 0, overflowY: 'auto', padding: '12px 14px', display: 'flex', flexDirection: 'column', gap: '12px' },
      switchRow: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' },
      switchLabel: { fontSize: '12px', opacity: 0.7 },
      switchBtn: { fontSize: '11px', lineHeight: '16px', padding: '2px 9px', borderRadius: '8px', border: '0.5px solid color-mix(in srgb, currentColor 25%, transparent)', background: 'transparent', color: 'inherit', cursor: 'pointer' },
      switchBtnOn: { fontSize: '11px', lineHeight: '16px', padding: '2px 9px', borderRadius: '8px', border: '0.5px solid color-mix(in srgb, ' + USER_COLOR + ' 60%, transparent)', background: 'color-mix(in srgb, ' + USER_COLOR + ' 14%, transparent)', color: 'inherit', cursor: 'pointer', fontWeight: 600 },
      explain: { display: 'flex', gap: '8px', flexWrap: 'wrap' },
      explainStep: { flex: '1 1 150px', minWidth: 0, padding: '8px 10px', borderRadius: '10px', border: '0.5px solid color-mix(in srgb, currentColor 14%, transparent)' },
      explainNum: { fontSize: '10px', opacity: 0.5, margin: '0 0 2px' },
      explainTitle: { fontSize: '12px', fontWeight: 600, margin: '0 0 2px' },
      explainBody: { fontSize: '11px', opacity: 0.6, margin: 0, lineHeight: '16px' },
      ticket: { border: '0.5px solid color-mix(in srgb, currentColor 16%, transparent)', borderRadius: '12px', padding: '10px 12px' },
      ticketHead: { display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '6px', flexWrap: 'wrap' },
      ticketId: { fontSize: '12px', fontWeight: 600 },
      ticketStatus: { fontSize: '10px', lineHeight: '14px', padding: '0 7px', borderRadius: '6px', fontWeight: 600 },
      ticketTime: { fontSize: '10px', opacity: 0.45, marginLeft: 'auto' },
      ticketField: { margin: '4px 0 0', fontSize: '12px' },
      ticketLabel: { fontSize: '11px', opacity: 0.5, marginRight: '6px' },
      ticketValue: { whiteSpace: 'pre-wrap', wordBreak: 'break-word', overflowWrap: 'anywhere' },
      ticketList: { margin: '2px 0 0', paddingLeft: '18px', fontSize: '12px' },
      ticketActions: { display: 'flex', alignItems: 'center', gap: '6px', marginTop: '8px', flexWrap: 'wrap' },
      noteRow: { display: 'flex', alignItems: 'center', gap: '6px', marginTop: '8px' },
      noteInput: { flex: 1, minWidth: 0, height: '26px', padding: '0 8px', fontSize: '12px', borderRadius: '8px', border: '0.5px solid color-mix(in srgb, currentColor 25%, transparent)', background: 'transparent', color: 'inherit', outline: 'none' },
      // --------------------------------------------------------- onboarding
      onboard: { margin: 'auto', maxWidth: '520px', padding: '16px', borderRadius: '14px', border: '0.5px solid color-mix(in srgb, currentColor 16%, transparent)' },
      onboardTitle: { fontSize: '14px', fontWeight: 600, margin: '0 0 4px' },
      onboardBody: { fontSize: '12px', opacity: 0.65, margin: '0 0 12px', lineHeight: '18px' },
      onboardSteps: { display: 'flex', flexDirection: 'column', gap: '8px' },
      onboardStep: { display: 'flex', gap: '10px', alignItems: 'flex-start' },
      onboardNum: { flex: '0 0 20px', height: '20px', borderRadius: '50%', background: 'color-mix(in srgb, ' + USER_COLOR + ' 18%, transparent)', color: USER_COLOR, fontSize: '11px', lineHeight: '20px', textAlign: 'center', fontWeight: 600 },
      onboardText: { fontSize: '12px', lineHeight: '18px', margin: 0 },
      empty: { flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', opacity: 0.45, fontSize: '13px' },
      gone: { flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: '6px', padding: '24px', textAlign: 'center' },
      goneTitle: { margin: 0, fontSize: '14px', fontWeight: 500 },
      goneBody: { margin: 0, maxWidth: '380px', fontSize: '12px', lineHeight: '18px', opacity: 0.6 },
    }

    // ---------------------------------------------------------------- helpers

    function fmtTime(at) {
      var d = new Date(at)
      var p = function (n) { return String(n).padStart(2, '0') }
      return p(d.getHours()) + ':' + p(d.getMinutes())
    }

    /** 今天 / 昨天 / M月D日 — the separator above a run of same-day messages. */
    function fmtDay(at) {
      var d = new Date(at)
      var now = new Date()
      var sameDay = function (a, b) {
        return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate()
      }
      if (sameDay(d, now)) return '今天'
      var yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1)
      if (sameDay(d, yesterday)) return '昨天'
      return (d.getMonth() + 1) + '月' + d.getDate() + '日'
    }

    /** "刚刚" / "3 分钟前" / "2 小时前" / "3 天前"; '' when unknown. */
    function fmtAgo(at) {
      if (!at) return ''
      var delta = Date.now() - Number(at)
      if (!Number.isFinite(delta)) return ''
      if (delta < 0) return '刚刚'
      var minute = 60000
      if (delta < minute) return '刚刚'
      if (delta < 60 * minute) return Math.floor(delta / minute) + ' 分钟前'
      if (delta < 24 * 60 * minute) return Math.floor(delta / (60 * minute)) + ' 小时前'
      return Math.floor(delta / (24 * 60 * minute)) + ' 天前'
    }

    /**
     * Is `latest` strictly newer than `current`? Same rules as the host's
     * compareVersions (numeric, prerelease suffix stripped, unknown = no):
     * the host uses it to decide WHAT to report, this decides WHETHER to show
     * what it reported, and the two must never disagree.
     */
    function isNewerVersion(latest, current) {
      var parse = function (v) {
        return String(v === null || v === undefined ? '' : v)
          .split('-')[0]
          .split('.')
          .map(function (part) { return Number.parseInt(part, 10) })
      }
      var left = parse(latest)
      var right = parse(current)
      if (left.length === 0 || right.length === 0) return false
      var usable = function (list) { return list.every(function (n) { return Number.isFinite(n) }) }
      if (!usable(left) || !usable(right)) return false
      var len = Math.max(left.length, right.length)
      for (var i = 0; i < len; i++) {
        var diff = (left[i] || 0) - (right[i] || 0)
        if (diff !== 0) return diff > 0
      }
      return false
    }

    /**
     * Render message text with @mentions highlighted.
     *
     * A nick can contain SPACES (a session titled "Sum of 1 and 1" carries that
     * title as its nick), so whitespace cannot be the boundary — the boundary is
     * the LONGEST known nick starting at the `@`, with the same
     * whitespace-delimited fallback the host uses for reserved commands.
     *
     * Keep this in step with `parseMentions` in the host half: if the two cut
     * differently, the tab highlights one name while the host resolves another.
     */
    function renderText(text, nicks) {
      var src = String(text)
      var known = (nicks || [])
        .filter(function (n) { return typeof n === 'string' && n !== '' })
        .sort(function (a, b) { return b.length - a.length })
      var parts = []
      var plain = ''
      function flush(mention) {
        if (plain !== '') { parts.push(plain); plain = '' }
        if (mention !== null) parts.push({ mention: mention })
      }
      var i = 0
      while (i < src.length) {
        if (src.charAt(i) !== '@') { plain += src.charAt(i); i += 1; continue }
        var rest = src.slice(i + 1)
        var hit = null
        for (var k = 0; k < known.length; k++) {
          if (rest.indexOf(known[k]) === 0) { hit = known[k]; break }
        }
        if (hit === null) {
          var token = rest.match(/^([^\s@，,。；;：:]{1,32})/)
          hit = token === null ? null : token[1]
        }
        if (hit === null) { plain += '@'; i += 1; continue }
        flush('@' + hit)
        i += 1 + hit.length
      }
      flush(null)
      return parts.map(function (part, idx) {
        return typeof part === 'string'
          ? part
          : h('span', { key: idx, style: styles.mention }, part.mention)
      })
    }

    /**
     * 气泡的完整样式：底色 tint + 左侧色条，色值来自发言人颜色。
     * `color-mix(..., transparent)` 叠在页面底色上，深浅两套主题都成立。
     */
    function bubbleStyleOf(msg) {
      var color = speakerColorFor(msg)
      return Object.assign(
        {},
        styles.bubble,
        msg.kind === 'human' ? styles.bubbleHuman : styles.bubbleAgent,
        {
          background: 'color-mix(in srgb, ' + color + ' 13%, transparent)',
          borderLeft: '2px solid color-mix(in srgb, ' + color + ' 55%, transparent)',
        },
      )
    }

    /** A ticket's one-word state, and the colour that goes with it. */
    function ticketState(ticket) {
      if (ticket.kind === 'chat') return { label: '闲聊', color: GOOD_COLOR }
      if (ticket.kind === 'auto') return { label: '已放行', color: GOOD_COLOR }
      if (ticket.status === 'approved') return { label: '已认可', color: GOOD_COLOR }
      if (ticket.status === 'awaiting') return { label: '待你认可', color: WAIT_COLOR }
      if (ticket.status === 'closed') return { label: '无需处理', color: MUTED_COLOR }
      return { label: '待转化', color: TODO_COLOR }
    }

    /** Is this ticket still waiting for something to happen? */
    function ticketOpen(ticket) {
      return ticket.status === 'new' || ticket.status === 'awaiting'
    }

    /** 0..4 along the pipeline; 4 = nothing left for the user to do. */
    function ticketStage(ticket) {
      if (ticket.status === 'new') return 1
      if (ticket.status === 'awaiting') return 2
      if (ticket.status === 'approved') return 3
      return 4
    }

    var PIPELINE = [
      { title: '你说一句', body: '在群里说人话就行，不用 @ 谁，也不用写格式。' },
      { title: '判定', body: '模型带上下文判断：这是接着上一句、是新活、还是闲聊。' },
      { title: '群管理转化', body: '它把你的话变成 目标 / 验收标准 / 限制条件，贴回群里。' },
      { title: '你认可', body: '回一句「行」算认可（自动），或点卡片上的按钮（手工）。' },
      { title: '派活 / 验收', body: '认可之后群管理才允许派活和开工，做完它自己核实再报通过。' },
    ]

    // ------------------------------------------------------------- components

    /** The status dot used everywhere: running / online-idle / offline. */
    function StateDot(props) {
      var color = props.busy ? ONLINE_COLOR : (props.online ? IDLE_COLOR : OFFLINE_COLOR)
      return h('i', { style: Object.assign({}, styles.dot, { background: color }) })
    }

    /** One chat message. A 需求评审 post is a document, so it renders as a card. */
    function MessageBubble(props) {
      var msg = props.msg
      var isCard = msg.name === REVIEWER_NAME
      var color = speakerColorFor(msg)
      var _expanded = useState(false), expanded = _expanded[0], setExpanded = _expanded[1]
      var foldable = !isCard && isFoldableText(msg.text)
      var clamped = foldable && !expanded
      var ticketId = isCard ? (String(msg.text).match(/需求 (R\d+)/) || [])[1] : null
      var body = h('p', { style: clamped ? Object.assign({}, styles.bubbleText, styles.bubbleClamp) : styles.bubbleText },
        renderText(msg.text, props.nicks))
      var fold = foldable
        ? h('button', {
            style: styles.foldBtn,
            onClick: function () { setExpanded(!expanded) },
          }, expanded ? '收起' : '展开全文 · ' + codePoints(msg.text) + ' 字')
        : null
      if (isCard) {
        return h('div', { style: props.focus ? styles.msgRowFocus : styles.msgRow, 'data-gc-msg': msg.id },
          h('div', { style: styles.cardBubble },
            h('p', { style: styles.cardHead },
              h('span', { style: styles.cardTag }, '需求评审'),
              ticketId ? h('span', { style: { fontWeight: 600 } }, ticketId) : null,
              h('span', { style: styles.bubbleTime }, fmtTime(msg.at)),
              props.onOpenBoard
                ? h('button', { style: Object.assign({}, styles.panelBtn, { marginLeft: 'auto' }), onClick: props.onOpenBoard }, '看需求单')
                : null),
            body))
      }
      return h('div', { style: props.focus ? styles.msgRowFocus : styles.msgRow, 'data-gc-msg': msg.id },
        h('div', { style: bubbleStyleOf(msg) },
          h('p', { style: styles.bubbleMeta },
            h('span', { style: Object.assign({}, styles.bubbleName, { color: color }) }, msg.name),
            h('span', { style: styles.bubbleTime }, ' · ' + fmtTime(msg.at))),
          body,
          fold))
    }

    /**
     * The requirement strip — the visible half of plan mode.
     *
     * 待转化 = 群管理还没把用户这句话变成需求；待你认可 = 转化贴出来了，等你
     * 一句话；已认可 = 可以开工。点整条进 需求 看板；认可 / 退回 / 关闭 三个按钮
     * 直接在这里做，不用切页。
     */
    function RequirementStrip(props) {
      var g = props.group
      var list = (g && g.requirements) || []
      if (list.length === 0) return null
      var latest = list[list.length - 1]
      var state = ticketState(latest)
      var manual = g.approvalMode === 'manual'
      var text = latest.goal || latest.raw || ''
      var openCount = list.filter(ticketOpen).length
      var stage = ticketStage(latest)
      // A released or chat ticket has nothing left to walk through: one quiet
      // line instead of a stepper that would only ever show "done".
      var steps = stage >= 4
        ? null
        : h('span', { style: styles.pipe },
            h('span', { style: styles.pipeStepDone }, '你说'),
            h('span', { style: styles.pipeArrow }, '›'),
            h('span', { style: stage === 1 ? styles.pipeStepNow : stage > 1 ? styles.pipeStepDone : styles.pipeStep }, '待转化'),
            h('span', { style: styles.pipeArrow }, '›'),
            h('span', { style: stage === 2 ? styles.pipeStepNow : stage > 2 ? styles.pipeStepDone : styles.pipeStep }, '待你认可'),
            h('span', { style: styles.pipeArrow }, '›'),
            h('span', { style: stage === 3 ? styles.pipeStepNow : stage > 3 ? styles.pipeStepDone : styles.pipeStep }, '已认可'),
            h('span', { style: styles.pipeArrow }, '›'),
            h('span', { style: styles.pipeStep }, '派活 / 验收'))
      return h('div', {
        style: styles.reqBar,
        title: text + '（点开看全部需求单）',
        'data-gc-strip': '1',
        'data-gc-strip-id': latest.id,
        'data-gc-strip-status': latest.status,
        onClick: function () { props.onOpenBoard() },
      },
        h('span', { style: styles.reqId }, '需求 ' + latest.id),
        h('span', { style: Object.assign({}, styles.reqStatus, { color: state.color }) }, state.label),
        steps,
        h('span', { style: styles.reqText }, text),
        openCount > 1 ? h('span', { style: { flexShrink: 0, opacity: 0.4 } }, '+' + (openCount - 1)) : null,
        // 认可按钮：手工模式下只有点这里才算通过；自动模式下你回一句话也会
        // 通过，但直接点一下同样作数 —— 不用为了点按钮先切开关。
        latest.status === 'awaiting'
          ? h('button', {
              style: styles.reqApprove,
              title: manual ? '手工认可：只有点这里才算通过' : '直接通过（自动模式下你回一句话也会通过）',
              onClick: function (e) { e.stopPropagation(); props.onApprove(latest.id) },
            }, '认可')
          : null,
        latest.status === 'awaiting' || latest.status === 'approved'
          ? h('button', {
              style: styles.reqMode,
              title: '退回给群管理重新转化（会问你要一句原因）',
              onClick: function (e) { e.stopPropagation(); props.onReject(latest.id) },
            }, '退回')
          : null,
        ticketOpen(latest)
          ? h('button', {
              style: styles.reqMode,
              title: '这件事不做了',
              onClick: function (e) { e.stopPropagation(); props.onClose(latest.id) },
            }, '关闭')
          : null,
        h('button', {
          style: styles.reqMode,
          title: manual ? '当前：手工认可（点按钮才算）' : '当前：自动认可（模型从你的回复判断）',
          onClick: function (e) { e.stopPropagation(); props.onApprovalMode(manual ? 'auto' : 'manual') },
        }, manual ? '认可方式：手工' : '认可方式：自动'))
    }

    /** What an empty group looks like: the three things worth knowing, in order. */
    function Onboarding(props) {
      var global = props.group.global === true
      return h('div', { style: styles.onboard },
        h('p', { style: styles.onboardTitle }, global ? '全局群聊：跨工作区通报板' : '这个群还没有人说话'),
        h('p', { style: styles.onboardBody }, global
          ? '成员只能由你拉进来 —— 在右边「可拉入的会话」里点「拉入」，或者直接在输入框 @ 它的名字。'
          : '成员 = 正在这个工程里运行的会话，跑起来就自动进群、跑完就退出。下面三步是它的用法：'),
        h('div', { style: styles.onboardSteps },
          h('div', { style: styles.onboardStep },
            h('span', { style: styles.onboardNum }, '1'),
            h('p', { style: styles.onboardText }, '直接在下面说话。你说的每一条都会注入在线成员的下一轮，它们看得到。')),
          h('div', { style: styles.onboardStep },
            h('span', { style: styles.onboardNum }, '2'),
            h('p', { style: styles.onboardText }, '要做事的话，插件会当场建一个「群管理」，把你的话变成需求单贴回群里等你认可；闲聊、问答不会建。')),
          h('div', { style: styles.onboardStep },
            h('span', { style: styles.onboardNum }, '3'),
            h('p', { style: styles.onboardText }, global
              ? '想叫谁看，就在输入框打 @ 加上它的名字；不在线的会被叫醒。'
              : '想叫谁看就打 @ 名字；不在线的会被叫醒。@创建成员 直接新建一个会话进群。'))),
        props.onDismiss
          ? h('button', { style: Object.assign({}, styles.panelBtn, { marginTop: '12px' }), onClick: props.onDismiss }, '知道了')
          : null)
    }

    // ------------------------------------------------------------- 现场 view

    var STAGE_W = 680
    var STAGE_H = 380
    var STAGE_CX = 340
    var STAGE_CY = 178
    var STAGE_RX = 250
    var STAGE_RY = 130
    var STAGE_FRESH_MS = 45000
    var STAGE_MAX_NODES = 11
    var TIMELINE_MESSAGES = 60

    /** Every person the stage draws: the user, the roster, a few offline candidates. */
    function stageNodes(group, data) {
      var nodes = [{
        key: '__user__', nick: '用户', kind: 'user', online: true, busy: false,
        color: USER_COLOR, lastSpokeAt: 0, messageCount: 0,
      }]
      var members = group.members || []
      for (var i = 0; i < members.length; i++) {
        var m = members[i]
        nodes.push({
          key: m.id, id: m.id, nick: m.nick,
          kind: m.role === 'supervisor' ? 'supervisor' : 'member',
          online: m.online !== false, busy: m.busy === true,
          color: speakerColorOf(m.nick),
          lastSpokeAt: m.lastSpokeAt || 0, messageCount: m.messageCount || 0,
        })
      }
      // Offline candidates are the actionable part of the picture: a grey node
      // you can click to wake. Only a few, or the ring turns into a wall.
      var pool = group.global === true
        ? (data.allMentionables || [])
        : ((data.mentionables || {})[group.key] || [])
      var memberNicks = {}
      members.forEach(function (m) { memberNicks[m.nick] = true })
      var extras = pool.filter(function (c) { return !memberNicks[c.nick] && c.online !== true })
      for (var j = 0; j < extras.length && nodes.length < STAGE_MAX_NODES; j++) {
        nodes.push({
          key: 'c:' + extras[j].nick + '#' + j, nick: extras[j].nick, kind: 'candidate',
          online: false, busy: false, color: speakerColorOf(extras[j].nick),
          project: extras[j].project, lastSpokeAt: 0, messageCount: 0,
        })
      }
      return nodes
    }

    /**
     * The 现场 view: a hub-and-spoke picture of the group plus a swimlane
     * timeline. Everything on it is derived from the payload the tab already
     * polls, so it can never disagree with the transcript.
     */
    function StageView(props) {
      var group = props.group
      var data = props.data
      var _pick = useState(null), picked = _pick[0], setPicked = _pick[1]
      var nodes = useMemo(function () { return stageNodes(group, data) }, [group, data])
      var messages = useMemo(function () {
        return (group.messages || []).filter(function (m) { return m.kind !== 'system' })
      }, [group])
      var now = Date.now()

      var byNick = {}
      nodes.forEach(function (n) { byNick[n.nick] = n })
      // Where each node sits on the ring: the user starts on the left, everyone
      // else follows clockwise, so the picture is stable as people come and go.
      var positions = {}
      nodes.forEach(function (n, i) {
        var angle = Math.PI + (i * 2 * Math.PI) / nodes.length
        positions[n.key] = {
          x: STAGE_CX + STAGE_RX * Math.cos(angle),
          y: STAGE_CY + STAGE_RY * Math.sin(angle),
        }
      })
      function nodeOf(name) {
        if (name === '用户' || name === '我') return byNick['用户']
        return byNick[name] || null
      }

      // Recent traffic: one edge per (speaker → mentioned) pair, newest wins.
      var edges = {}
      var spokes = {}
      messages.slice(-30).forEach(function (msg) {
        var from = nodeOf(msg.name)
        if (from === null) return
        var fresh = now - msg.at < STAGE_FRESH_MS
        var spoke = spokes[from.key] || { at: 0, fresh: false }
        if (msg.at > spoke.at) spoke.at = msg.at
        spoke.fresh = spoke.fresh || fresh
        spokes[from.key] = spoke
        ;(msg.mentions || []).forEach(function (nick) {
          var to = nodeOf(nick)
          if (to === null || to.key === from.key) return
          var key = from.key + '>' + to.key
          var prev = edges[key]
          if (prev !== undefined && prev.at >= msg.at) return
          edges[key] = { from: from, to: to, at: msg.at, fresh: fresh, text: msg.text }
        })
      })
      var edgeList = Object.keys(edges).map(function (k) { return edges[k] })
        .sort(function (a, b) { return a.at - b.at })

      var online = (group.members || []).filter(function (m) { return m.online !== false }).length
      var openTicket = null
      for (var i = (group.requirements || []).length - 1; i >= 0; i--) {
        if (ticketOpen(group.requirements[i])) { openTicket = group.requirements[i]; break }
      }

      var svg = h('svg', {
        viewBox: '0 0 ' + STAGE_W + ' ' + STAGE_H,
        style: { width: '100%', height: 'auto', display: 'block', maxHeight: '420px' },
        role: 'img',
        'aria-label': '群成员与消息流向图',
      },
        // Spokes first, so nodes and arrows draw on top of them.
        nodes.map(function (n) {
          var p = positions[n.key]
          var spoke = spokes[n.key]
          if (spoke === undefined) return null
          var dx = STAGE_CX - p.x
          var dy = STAGE_CY - p.y
          var len = Math.sqrt(dx * dx + dy * dy) || 1
          var x1 = p.x + (dx / len) * 30
          var y1 = p.y + (dy / len) * 30
          var x2 = STAGE_CX - (dx / len) * 50
          var y2 = STAGE_CY - (dy / len) * 50
          return h('line', {
            key: 'spoke:' + n.key,
            x1: x1, y1: y1, x2: x2, y2: y2,
            stroke: n.color,
            strokeWidth: spoke.fresh ? 1.6 : 1,
            strokeOpacity: spoke.fresh ? 0.55 : 0.22,
            'data-gc-flow': spoke.fresh ? '1' : undefined,
          })
        }),
        // @ arrows: a curve from the speaker to the one it named.
        edgeList.map(function (edge) {
          var a = positions[edge.from.key]
          var b = positions[edge.to.key]
          var mx = (a.x + b.x) / 2
          var my = (a.y + b.y) / 2
          // Pull the control point toward the hub so two nodes on opposite
          // sides do not draw a line straight through it.
          var cx = mx + (STAGE_CX - mx) * 0.35
          var cy = my + (STAGE_CY - my) * 0.35
          var path = 'M' + a.x + ' ' + a.y + ' Q' + cx + ' ' + cy + ' ' + b.x + ' ' + b.y
          var age = now - edge.at
          var opacity = edge.fresh ? 0.85 : Math.max(0.18, 0.6 - age / (60 * 60 * 1000))
          return h('g', { key: 'edge:' + edge.from.key + '>' + edge.to.key },
            h('path', {
              d: path, fill: 'none', stroke: edge.from.color, strokeWidth: 1.6,
              strokeOpacity: opacity,
              'data-gc-flow': edge.fresh ? '1' : undefined,
            }),
            h('circle', { cx: b.x, cy: b.y, r: 4.5, fill: edge.from.color, fillOpacity: opacity }))
        }),
        // The hub: the group itself, with the two numbers that matter.
        h('g', { key: 'hub' },
          h('circle', {
            cx: STAGE_CX, cy: STAGE_CY, r: 46,
            fill: 'color-mix(in srgb, currentColor 7%, transparent)',
            stroke: 'color-mix(in srgb, currentColor 28%, transparent)', strokeWidth: 1,
          }),
          h('text', {
            x: STAGE_CX, y: STAGE_CY - 6, textAnchor: 'middle', fontSize: 12, fontWeight: 600,
            fill: 'currentColor',
          }, truncate(group.name, 8)),
          h('text', {
            x: STAGE_CX, y: STAGE_CY + 12, textAnchor: 'middle', fontSize: 10, opacity: 0.6,
            fill: 'currentColor',
          }, online + ' 在线'),
          openTicket === null
            ? null
            : h('text', {
                x: STAGE_CX, y: STAGE_CY + 26, textAnchor: 'middle', fontSize: 10,
                fill: ticketState(openTicket).color,
              }, openTicket.id + ' ' + ticketState(openTicket).label)),
        // The people.
        nodes.map(function (n) {
          var p = positions[n.key]
          var selected = picked === n.key
          var ring = n.kind === 'supervisor' ? 2.4 : 1.6
          var dash = n.kind === 'candidate' ? '4 3' : undefined
          var fillOpacity = n.kind === 'candidate' ? 0.06 : 0.16
          return h('g', {
            key: 'node:' + n.key,
            'data-gc-node': '1',
            'data-gc-node-key': n.key,
            onClick: function () { setPicked(selected ? null : n.key) },
          },
            h('title', null, n.nick + (n.kind === 'candidate' ? '（不在线，可叫醒）' : '')),
            selected
              ? h('circle', {
                  cx: p.x, cy: p.y, r: 31, fill: 'none',
                  stroke: n.color, strokeOpacity: 0.5, strokeWidth: 1,
                })
              : null,
            h('circle', {
              cx: p.x, cy: p.y, r: 25,
              fill: 'color-mix(in srgb, ' + n.color + ' ' + Math.round(fillOpacity * 100) + '%, transparent)',
              stroke: n.color, strokeWidth: ring,
              strokeDasharray: dash,
              strokeOpacity: n.online ? 1 : 0.5,
            }),
            h('text', {
              x: p.x, y: p.y + 4, textAnchor: 'middle', fontSize: 12, fontWeight: 600,
              fill: 'currentColor',
            }, initialOf(n.nick)),
            // Status dot on the ring's shoulder. The user is not a session, so
            // it gets none — a dot there would claim a state it does not have.
            n.kind === 'user'
              ? null
              : h('circle', {
                  cx: p.x + 18, cy: p.y - 18, r: 4.5,
                  fill: n.busy ? ONLINE_COLOR : (n.online ? IDLE_COLOR : OFFLINE_COLOR),
                  stroke: 'var(--dsw-alias-bg-layer-3, #353638)', strokeWidth: 1.2,
                }),
            h('text', {
              x: p.x, y: p.y + 41, textAnchor: 'middle', fontSize: 11,
              fill: 'currentColor', opacity: n.online ? 0.85 : 0.5,
            }, truncate(n.nick, 9)),
            n.kind === 'supervisor'
              ? h('text', {
                  x: p.x, y: p.y + 54, textAnchor: 'middle', fontSize: 9,
                  fill: USER_COLOR,
                }, '管理')
              : null)
        }))

      var pickedNode = picked === null ? null : nodes.filter(function (n) { return n.key === picked })[0] || null

      // The swimlane: one lane per speaker plus a 需求 lane, over the time span
      // the retained messages cover.
      var recent = messages.slice(-TIMELINE_MESSAGES)
      var tickets = (group.requirements || []).filter(function (t) { return t.at > 0 })
      var stamps = []
      recent.forEach(function (m) { stamps.push(m.at) })
      tickets.forEach(function (t) {
        stamps.push(t.at)
        if (t.convertedAt) stamps.push(t.convertedAt)
        if (t.approvedAt) stamps.push(t.approvedAt)
        if (t.closedAt) stamps.push(t.closedAt)
      })
      var tMin = stamps.length > 0 ? Math.min.apply(null, stamps) : 0
      var tMax = stamps.length > 0 ? Math.max.apply(null, stamps) : 0
      var span = Math.max(tMax - tMin, 60000)
      var lanes = []
      var seenLane = {}
      recent.forEach(function (m) {
        if (seenLane[m.name] === true) return
        seenLane[m.name] = true
        lanes.push({ key: m.name, label: m.name, color: speakerColorFor(m), kind: 'speaker' })
      })
      if (tickets.length > 0) lanes.push({ key: '__req__', label: '需求', color: WAIT_COLOR, kind: 'req' })
      var LANE_X0 = 96
      var LANE_X1 = STAGE_W - 14
      var LANE_H = 24
      var laneTop = 22
      var timelineH = laneTop + lanes.length * LANE_H + 14
      var xOf = function (at) {
        return LANE_X0 + ((at - tMin) / span) * (LANE_X1 - LANE_X0)
      }
      var timeline = lanes.length === 0
        ? h('p', { style: styles.stageNote }, '还没有消息，时间轴是空的 —— 说一句就能看到谁在动。')
        : h('svg', {
            viewBox: '0 0 ' + STAGE_W + ' ' + timelineH,
            style: { width: '100%', height: 'auto', display: 'block' },
            role: 'img',
            'aria-label': '发言时间轴',
          },
            h('text', { x: 4, y: 12, fontSize: 10, fill: 'currentColor', opacity: 0.45 }, fmtTime(tMin)),
            h('text', { x: STAGE_W - 4, y: 12, textAnchor: 'end', fontSize: 10, fill: 'currentColor', opacity: 0.45 }, fmtTime(tMax)),
            lanes.map(function (lane, index) {
              var y = laneTop + index * LANE_H + LANE_H / 2
              return h('g', { key: 'lane:' + lane.key },
                h('line', {
                  x1: LANE_X0, y1: y, x2: LANE_X1, y2: y,
                  stroke: 'color-mix(in srgb, currentColor 12%, transparent)', strokeWidth: 1,
                }),
                h('text', {
                  x: LANE_X0 - 8, y: y + 4, textAnchor: 'end', fontSize: 10,
                  fill: 'currentColor', opacity: 0.7,
                }, truncate(lane.label, 8)))
            }),
            lanes.map(function (lane, index) {
              var y = laneTop + index * LANE_H + LANE_H / 2
              if (lane.kind === 'req') {
                return tickets.map(function (t) {
                  var end = t.closedAt || t.approvedAt || t.convertedAt || t.at
                  var color = ticketState(t).color
                  return h('g', { key: 'req:' + t.id, 'data-gc-dot': '1', onClick: function () { props.onOpenBoard() } },
                    h('title', null, t.id + ' · ' + ticketState(t).label),
                    h('line', {
                      x1: xOf(t.at), y1: y, x2: xOf(end), y2: y,
                      stroke: color, strokeWidth: 4, strokeOpacity: 0.45, strokeLinecap: 'round',
                    }),
                    h('circle', { cx: xOf(t.at), cy: y, r: 4, fill: color }),
                    h('text', { x: xOf(t.at) + 6, y: y - 6, fontSize: 9, fill: color }, t.id))
                })
              }
              return recent.filter(function (m) { return m.name === lane.key }).map(function (m) {
                var fresh = now - m.at < STAGE_FRESH_MS
                return h('circle', {
                  key: 'dot:' + m.id,
                  'data-gc-dot': '1',
                  'data-gc-msg': m.id,
                  cx: xOf(m.at), cy: y, r: fresh ? 5 : 3.5,
                  fill: lane.color, fillOpacity: fresh ? 1 : 0.65,
                  onClick: function () { props.onJump(m.id) },
                }, h('title', null, fmtTime(m.at) + ' ' + m.name + '：' + truncate(m.text, 40)))
              })
            }))

      return h('div', { style: styles.stageWrap },
        h('div', { style: styles.stageBox },
          h('p', { style: styles.stageBoxTitle }, '谁在群里、谁在跟谁说话'),
          h('p', { style: styles.stageNote },
            '中间是群本身。实线连到群 = 它最近发过言；带箭头的弧线 = 它 @ 了谁；虚线圈 = 不在线、可以叫醒。点任意一个节点看它的操作。'),
          svg,
          h('div', { style: styles.legend },
            h('span', { style: styles.legendItem }, h('i', { style: Object.assign({}, styles.dot, { background: ONLINE_COLOR }) }), '正在跑'),
            h('span', { style: styles.legendItem }, h('i', { style: Object.assign({}, styles.dot, { background: IDLE_COLOR }) }), '在线空闲'),
            h('span', { style: styles.legendItem }, h('i', { style: Object.assign({}, styles.dot, { background: OFFLINE_COLOR }) }), '不在线'),
            h('span', { style: styles.legendItem }, '流动的虚线 = 刚刚发生')),
          pickedNode === null
            ? null
            : h('div', { style: Object.assign({}, styles.nodeCard, { marginTop: '10px' }) },
                h('span', { style: styles.nodeCardName }, pickedNode.nick),
                h('span', { style: styles.nodeCardMeta },
                  pickedNode.kind === 'user' ? '这是你'
                    : pickedNode.kind === 'candidate' ? '不在线' + (pickedNode.project ? ' · ' + pickedNode.project : '')
                      : (pickedNode.busy ? '正在跑' : pickedNode.online ? '在线空闲' : '不在线')
                        + (pickedNode.lastSpokeAt ? ' · 最近发言 ' + fmtAgo(pickedNode.lastSpokeAt) : ' · 还没发过言')
                        + (pickedNode.messageCount ? ' · 共 ' + pickedNode.messageCount + ' 条' : '')),
                h('span', { style: { flex: 1 } }),
                pickedNode.kind === 'user'
                  ? null
                  : h('button', { style: styles.panelBtn, onClick: function () { props.onMention(pickedNode.nick) } }, '@ 它'),
                pickedNode.kind === 'candidate'
                  ? h('button', { style: styles.panelBtn, onClick: function () { props.onWake(pickedNode.nick) } }, group.global ? '拉入' : '叫醒')
                  : null,
                pickedNode.id
                  ? h('button', { style: styles.panelBtn, onClick: function () { openMemberSession(pickedNode) } }, '切到它的会话')
                  : null,
                pickedNode.kind === 'user'
                  ? null
                  : h('button', { style: styles.panelBtn, onClick: function () { props.onFilterSpeaker(pickedNode.nick) } }, '只看它的消息'))),
        h('div', { style: styles.stageBox },
          h('p', { style: styles.stageBoxTitle }, '时间轴：谁在什么时候说话'),
          h('p', { style: styles.stageNote }, '每条消息一个点，点它跳到聊天里那一条；最下面一行是需求单从提出到认可 / 关闭的过程。'),
          timeline))
    }

    // ------------------------------------------------------------- 需求 view

    /** One ticket, with everything the host knows about it and the three verdicts. */
    function TicketCard(props) {
      var t = props.ticket
      var state = ticketState(t)
      var manual = props.manual
      var _note = useState(''), note = _note[0], setNote = _note[1]
      var _asking = useState(null), asking = _asking[0], setAsking = _asking[1]
      // The strip's 退回 asks for this card's note box directly. The parent
      // clears its request as soon as it is consumed, so clicking 退回 again
      // later re-opens it.
      useEffect(function () {
        if (props.autoAsk !== true) return
        setAsking('reject')
        setNote('')
        if (typeof props.onAskConsumed === 'function') props.onAskConsumed()
      }, [props.autoAsk])
      var canApprove = t.status === 'awaiting'
      var canReject = t.status === 'awaiting' || t.status === 'approved'
      var canClose = t.status !== 'closed'
      var ask = function (kind) { setAsking(kind); setNote('') }
      var submit = function (kind) {
        setAsking(null)
        if (kind === 'reject') props.onReject(t.id, note)
        else props.onClose(t.id, note)
        setNote('')
      }
      return h('div', { style: styles.ticket, 'data-gc-ticket': t.id },
        h('div', { style: styles.ticketHead },
          h('span', { style: styles.ticketId }, t.id),
          h('span', {
            style: Object.assign({}, styles.ticketStatus, {
              color: state.color,
              background: 'color-mix(in srgb, ' + state.color + ' 16%, transparent)',
            }),
            'data-gc-ticket-status': t.status,
          }, state.label),
          t.strikes > 0
            ? h('span', { style: { fontSize: '10px', color: DANGER_COLOR } }, '群管理被拦过 ' + t.strikes + ' 次')
            : null,
          h('span', { style: styles.ticketTime }, fmtTime(t.at) + (t.at ? ' · ' + fmtAgo(t.at) : ''))),
        h('p', { style: styles.ticketField },
          h('span', { style: styles.ticketLabel }, '你的原话'),
          h('span', { style: styles.ticketValue }, t.raw)),
        t.goal
          ? h('p', { style: styles.ticketField },
              h('span', { style: styles.ticketLabel }, '目标'),
              h('span', { style: styles.ticketValue }, t.goal))
          : null,
        (t.acceptance || []).length > 0
          ? h('div', { style: styles.ticketField },
              h('span', { style: styles.ticketLabel }, '验收标准'),
              h('ol', { style: styles.ticketList },
                t.acceptance.map(function (item, i) { return h('li', { key: i }, item) })))
          : null,
        (t.constraints || []).length > 0
          ? h('div', { style: styles.ticketField },
              h('span', { style: styles.ticketLabel }, '限制'),
              h('ul', { style: styles.ticketList },
                t.constraints.map(function (item, i) { return h('li', { key: i }, item) })))
          : null,
        t.deliverable
          ? h('p', { style: styles.ticketField },
              h('span', { style: styles.ticketLabel }, '交付物'),
              h('span', { style: styles.ticketValue }, t.deliverable))
          : null,
        t.rejected
          ? h('p', { style: Object.assign({}, styles.ticketField, { opacity: 0.6 }) },
              h('span', { style: styles.ticketLabel }, '上次被退回'),
              h('span', { style: styles.ticketValue },
                (t.rejected.goal ? '「' + t.rejected.goal + '」' : '') + (t.rejected.note ? ' —— ' + t.rejected.note : '')))
          : null,
        h('div', { style: styles.ticketActions },
          canApprove
            ? h('button', {
                style: styles.reqApprove,
                title: manual ? '手工认可：只有点这里才算通过' : '直接通过（自动模式下你回一句话也会通过）',
                onClick: function () { props.onApprove(t.id) },
              }, '认可')
            : null,
          canReject && asking !== 'reject'
            ? h('button', { style: styles.panelBtn, onClick: function () { ask('reject') } }, '退回重做')
            : null,
          canClose && asking !== 'close'
            ? h('button', { style: styles.panelBtn, onClick: function () { ask('close') } }, '关闭')
            : null,
          t.status === 'new'
            ? h('span', { style: { fontSize: '11px', opacity: 0.5 } }, '等群管理转化')
            : null,
          t.status === 'approved'
            ? h('span', { style: { fontSize: '11px', opacity: 0.5 } }, '已放行，群管理可以派活')
            : null),
        asking === null
          ? null
          : h('div', { style: styles.noteRow },
              h('input', {
                style: styles.noteInput,
                autoFocus: true,
                placeholder: asking === 'reject' ? '哪里不对？（会并进需求原话）' : '为什么不做了？（可留空）',
                value: note,
                onChange: function (e) { setNote(e.target.value) },
                onKeyDown: function (e) {
                  if (e.key === 'Enter' && !e.nativeEvent.isComposing) submit(asking)
                  if (e.key === 'Escape') setAsking(null)
                },
              }),
              h('button', { style: styles.panelBtn, onClick: function () { submit(asking) } }, '确认'),
              h('button', { style: styles.panelBtn, onClick: function () { setAsking(null) } }, '取消')))
    }

    function BoardView(props) {
      var g = props.group
      var manual = g.approvalMode === 'manual'
      var off = g.supervision === 'off'
      var tickets = (g.requirements || []).slice().reverse()
      return h('div', { style: styles.boardWrap },
        h('div', { style: styles.stageBox },
          h('p', { style: styles.stageBoxTitle }, '两个开关'),
          h('div', { style: styles.switchRow },
            h('span', { style: styles.switchLabel }, '认可方式'),
            h('button', {
              style: manual ? styles.switchBtn : styles.switchBtnOn,
              onClick: function () { props.onApprovalMode('auto') },
            }, '自动（读你的回复）'),
            h('button', {
              style: manual ? styles.switchBtnOn : styles.switchBtn,
              onClick: function () { props.onApprovalMode('manual') },
            }, '手工（只认按钮）')),
          h('p', { style: styles.stageNote },
            manual
              ? '手工：群管理把需求贴出来后，只有你点「认可」才算通过 —— 它再聪明也读不出你的意思。'
              : '自动：你回一句「行 / 就这么干」就算认可；拿不准时它会再问一次，不会擅自开工。'),
          g.global
            ? null
            : h('div', { style: Object.assign({}, styles.switchRow, { marginTop: '10px' }) },
                h('span', { style: styles.switchLabel }, '群管理'),
                h('button', {
                  style: off ? styles.switchBtn : styles.switchBtnOn,
                  onClick: function () { props.onSupervision('on') },
                }, '开工（每条消息都叫它）'),
                h('button', {
                  style: off ? styles.switchBtnOn : styles.switchBtn,
                  onClick: function () { props.onSupervision('off') },
                }, '暂停（只当通报板）')),
          g.global || !off
            ? null
            : h('p', { style: styles.stageNote },
                '已暂停：消息照常发给在线成员，但不判需求、不自动叫醒群管理（省 token）。想让它干活就直接 @群管理。')),
        h('div', { style: styles.stageBox },
          h('p', { style: styles.stageBoxTitle }, '流程：一句人话怎么变成干完的活'),
          h('div', { style: styles.explain },
            PIPELINE.map(function (step, i) {
              return h('div', { key: i, style: styles.explainStep },
                h('p', { style: styles.explainNum }, String(i + 1)),
                h('p', { style: styles.explainTitle }, step.title),
                h('p', { style: styles.explainBody }, step.body))
            }))),
        tickets.length === 0
          ? h('p', { style: styles.panelEmpty }, '还没有需求单。你说一句要做事的话，这里就会出现一张。')
          : tickets.map(function (t) {
              return h(TicketCard, {
                key: t.id,
                ticket: t,
                manual: manual,
                autoAsk: props.pendingReject === t.id,
                onAskConsumed: props.onAskConsumed,
                onApprove: props.onApprove,
                onReject: props.onReject,
                onClose: props.onClose,
              })
            }))
    }

    // --------------------------------------------------------- member panel

    function MemberPanel(props) {
      var g = props.group
      var data = props.data
      var members = g.members || []
      var online = members.filter(function (m) { return m.online !== false })
      var offline = members.filter(function (m) { return m.online === false })
      var memberNicks = {}
      members.forEach(function (m) { memberNicks[m.nick] = true })
      var pool = g.global === true ? (data.allMentionables || []) : ((data.mentionables || {})[g.key] || [])
      var candidates = pool.filter(function (c) { return !memberNicks[c.nick] })
      var row = function (m, key, actions) {
        return h('div', {
          key: key,
          style: Object.assign({}, styles.panelRow, props.speaker === m.nick ? styles.panelRowActive : {}),
          'data-gc-member': m.nick,
        },
          h(StateDot, { online: m.online !== false, busy: m.busy === true }),
          h('span', {
            style: styles.panelNick,
            title: '点它：切到这个会话',
            onClick: function () { if (m.id) openMemberSession(m) },
          }, m.nick),
          m.role === 'supervisor' ? h('span', { style: styles.chipRole }, '管理') : null,
          h('span', { style: styles.panelState },
            m.online === false ? '离线' : (m.busy ? '在跑' : '空闲')),
          actions)
      }
      return h('div', { style: styles.panel },
        h('div', { style: styles.panelHead },
          h('span', { style: styles.panelTitle }, '成员'),
          h('span', { style: styles.sideCount }, online.length + ' 在线'),
          h('span', { style: { flex: 1 } }),
          h('button', {
            style: styles.toggleBtn,
            title: '收起成员面板',
            onClick: props.onToggle,
          }, PanelIconRight())),
        h('div', { style: styles.panelBody },
          members.length === 0
            ? h('p', { style: styles.panelEmpty }, g.global
                ? '还没有人。下面的会话里点「拉入」就能加人。'
                : '还没有成员 —— 有会话在这个工程里跑起来就会自动进群。')
            : null,
          online.length > 0 ? h('p', { style: styles.panelSection }, '在群里') : null,
          online.map(function (m) {
            return row(m, m.id || m.nick, h('button', {
              style: styles.panelBtn,
              title: '在输入框里 @ 它',
              onClick: function () { props.onMention(m.nick) },
            }, '@'))
          }),
          offline.length > 0 ? h('p', { style: styles.panelSection }, '在群里但不在线') : null,
          offline.map(function (m) {
            return row(m, m.id || m.nick, h('button', {
              style: styles.panelBtn,
              title: '在输入框里 @ 它（会把它叫醒）',
              onClick: function () { props.onMention(m.nick) },
            }, '@'))
          }),
          candidates.length > 0
            ? h('p', { style: styles.panelSection }, g.global ? '可拉入的会话' : '不在线、可以叫醒')
            : null,
          candidates.map(function (c, index) {
            return h('div', { key: 'c:' + c.nick + '#' + index, style: styles.panelRow, 'data-gc-candidate': c.nick },
              // The host says whether a candidate is running somewhere else, and
              // in the global group that is the normal case — a hardcoded grey
              // dot here contradicts the footer ("灰点不在线") and hides the
              // difference between "asleep" and "busy in another project".
              h(StateDot, { online: c.online === true, busy: c.busy === true }),
              h('span', { style: styles.panelNick, title: c.project || '' }, c.nick),
              g.global || !c.project ? null : h('span', { style: styles.panelState }, c.project),
              h('button', {
                style: styles.panelBtn,
                title: g.global ? '拉进全局群聊（不唤醒）' : '叫醒它并拉回群里',
                onClick: function () { g.global ? props.onAdd(c.nick) : props.onWake(c.nick) },
              }, g.global ? '拉入' : '叫醒'))
          }),
          g.global && members.length > 0
            ? h('p', { style: styles.panelSection }, '移出')
            : null,
          g.global
            ? members.map(function (m) {
                return h('div', { key: 'rm:' + m.id, style: styles.panelRow },
                  h('span', { style: styles.panelNick }, m.nick),
                  h('button', {
                    style: styles.panelBtn,
                    title: '从全局群聊里移出（不动它的会话）',
                    onClick: function () { props.onRemove(m.id) },
                  }, '移出'))
              })
            : null),
        h('div', { style: styles.panelFoot },
          '成员 = 正在这个工程里运行的会话。灰点不在线，@ 它就会被叫醒。'))
    }

    // -------------------------------------------------------------- sidebar

    function Sidebar(props) {
      var data = props.data
      var query = props.query
      var selected = props.selected
      var needle = query.trim().toLowerCase()
      var globalGroup = (data ? data.groups : []).find(function (g) { return g.global === true }) || null
      var projectGroups = (data ? data.groups : []).filter(function (g) { return g.global !== true })
      var shownGroups = projectGroups.filter(function (g) {
        if (needle === '') return true
        if (String(g.name).toLowerCase().indexOf(needle) !== -1) return true
        var nicks = g.members.map(function (m) { return String(m.nick) })
        var candidates = ((data.mentionables || {})[g.key] || []).map(function (m) { return String(m.nick) })
        return nicks.concat(candidates).some(function (n) { return n.toLowerCase().indexOf(needle) !== -1 })
      })
      // The global group's whole point is pulling people in from other
      // workspaces, so its candidates count as searchable — otherwise typing
      // the name of somebody who has NOT joined yet hides the very row you
      // would use to invite them.
      var globalCandidates = data ? (data.allMentionables || []).map(function (c) { return String(c.nick) }) : []
      var showGlobal = globalGroup !== null && (needle === '' ||
        String(globalGroup.name).toLowerCase().indexOf(needle) !== -1 ||
        globalGroup.members.some(function (m) { return String(m.nick).toLowerCase().indexOf(needle) !== -1 }) ||
        globalCandidates.some(function (n) { return n.toLowerCase().indexOf(needle) !== -1 }))
      var lastOf = function (g) {
        return g.messages.filter(function (m) { return m.kind !== 'system' }).slice(-1)[0]
      }
      return h('div', { style: styles.sidebar },
        h('div', { style: styles.searchWrap },
          h('input', {
            type: 'search',
            style: styles.searchInput,
            placeholder: '搜索群 / 会话名',
            value: query,
            onChange: function (e) { props.onQuery(e.target.value) },
            onKeyDown: function (e) { if (e.key === 'Escape') { props.onQuery('') } },
          })),
        h('div', { style: styles.sideList },
          h('p', { style: Object.assign({}, styles.sideTitle, query === '' ? {} : { display: 'flex', alignItems: 'baseline' }) },
            '群（按项目）',
            query === ''
              ? null
              : h('span', { style: styles.sideCount }, shownGroups.length + '/' + projectGroups.length)),
          data === null
            ? h('p', { style: styles.groupPreview }, '读取中…')
            : projectGroups.length === 0
              ? h('p', { style: styles.groupPreview }, '还没有群 —— 有会话跑起来就会自动建。')
              : shownGroups.length === 0
                ? h('p', { style: styles.groupPreview }, '没有匹配「' + query + '」的群。')
                : shownGroups.map(function (g) {
                  var last = lastOf(g)
                  var online = g.members.filter(function (m) { return m.online !== false }).length
                  var open = (g.requirements || []).filter(ticketOpen).length
                  return h('div', {
                    key: g.key,
                    'data-gc-group': g.key,
                    style: Object.assign({}, styles.groupItem, g.key === selected ? styles.groupItemActive : {}, g.dormant ? { opacity: 0.55 } : {}),
                    onClick: function () { props.onSelect(g.key) },
                  },
                    h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '6px' } },
                      h('span', { style: styles.groupName }, g.name),
                      online > 0
                        ? h('span', { style: styles.onlineBadge }, online + ' 在线')
                        : h('span', { style: { fontSize: '11px', opacity: 0.55 } }, '休眠')),
                    h('p', { style: styles.groupPreview },
                      last ? last.name + ': ' + last.text : (g.dormant ? '全员下线，消息保留' : '还没有消息')),
                    open > 0
                      ? h('p', { style: Object.assign({}, styles.groupPreview, { color: WAIT_COLOR, opacity: 0.9 }) },
                          '需求 ' + (g.requirements.filter(ticketOpen).slice(-1)[0].id) + ' 待处理')
                      : null)
                })),
        showGlobal
          ? h('div', { style: styles.globalWrap },
              h('div', {
                style: Object.assign({}, styles.groupItem, styles.globalItem,
                  globalGroup.key === selected ? styles.groupItemActive : {},
                  globalGroup.members.length === 0 ? { opacity: 0.6 } : {}),
                'data-gc-group': globalGroup.key,
                onClick: function () { props.onSelect(globalGroup.key) },
              },
                h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '6px' } },
                  h('span', { style: styles.groupName }, globalGroup.name),
                  globalGroup.members.length > 0
                    ? h('span', { style: styles.onlineBadge }, globalGroup.members.length + ' 人')
                    : h('span', { style: { fontSize: '11px', opacity: 0.55 } }, '空')),
                h('p', { style: styles.groupPreview },
                  globalGroup.members.length === 0
                    ? '跨工作区 · 右侧面板拉人进来'
                    : '跨工作区 · 只能用户拉人')))
          : null,
        props.modelRow,
        props.updateRow)
    }

    // ----------------------------------------------------------------- root

    function GroupchatView() {
      var _data = useState(null), data = _data[0], setData = _data[1]
      var _sel = useState(null), selected = _sel[0], setSelected = _sel[1]
      var _draft = useState(''), draft = _draft[0], setDraft = _draft[1]
      var _renaming = useState(false), renaming = _renaming[0], setRenaming = _renaming[1]
      var _renameVal = useState(''), renameVal = _renameVal[0], setRenameVal = _renameVal[1]
      var _err = useState(''), error = _err[0], setError = _err[1]
      var feedRef = useRef(null)
      // `uninstalled` is a REF on purpose: it gates the poll, which must stop
      // the instant the route 404s and must not restart because a render
      // happened. The visible notice is driven by `gone` (state) instead —
      // mutating a ref alone would not re-render, and the panel would stay
      // frozen on whatever it was showing. Two values, two jobs.
      var uninstalled = useRef(false)
      var _gone = useState(false), gone = _gone[0], setGone = _gone[1]
      var pollTimer = useRef(null)
      var stickBottom = useRef(true)
      var _collapsed = useState(readCollapsed), collapsed = _collapsed[0], setCollapsed = _collapsed[1]
      var _panelOff = useState(readPanelCollapsed), panelOff = _panelOff[0], setPanelOff = _panelOff[1]
      var _mode = useState(readMode), mode = _mode[0], setMode = _mode[1]
      var _modelOpen = useState(false), modelOpen = _modelOpen[0], setModelOpen = _modelOpen[1]
      var _modelPane = useState('root'), modelPane = _modelPane[0], setModelPane = _modelPane[1]
      var _query = useState(''), query = _query[0], setQuery = _query[1]
      // Filter typed INSIDE the @ popup. The list of candidate sessions grows
      // with every workspace the user has, and a dropdown tall enough to hold
      // them all would cover the feed — this keeps it short instead.
      var _pick = useState(''), pickFilter = _pick[0], setPickFilter = _pick[1]
      var _pickIndex = useState(0), pickIndex = _pickIndex[0], setPickIndex = _pickIndex[1]
      var _updateOpen = useState(false), updateOpen = _updateOpen[0], setUpdateOpen = _updateOpen[1]
      var _copied = useState(false), copied = _copied[0], setCopied = _copied[1]
      var _copyFail = useState(false), copyFailed = _copyFail[0], setCopyFailed = _copyFail[1]
      var _live = useState(false), live = _live[0], setLive = _live[1]
      var _feedQuery = useState(''), feedQuery = _feedQuery[0], setFeedQuery = _feedQuery[1]
      var _speaker = useState(null), speaker = _speaker[0], setSpeaker = _speaker[1]
      var _focusMsg = useState(null), focusMsg = _focusMsg[0], setFocusMsg = _focusMsg[1]
      var _clearing = useState(false), clearing = _clearing[0], setClearing = _clearing[1]
      // A ticket the strip asked to send back: the board opens with that card's
      // note box already showing, so "退回" never depends on a hint banner the
      // next poll would wipe.
      var _pendingReject = useState(null), pendingReject = _pendingReject[0], setPendingReject = _pendingReject[1]
      var _onboardOff = useState(false), onboardOff = _onboardOff[0], setOnboardOff = _onboardOff[1]
      var rootRef = useRef(null)
      var _narrow = useState(false), narrow = _narrow[0], setNarrow = _narrow[1]
      // Refs that callbacks must read at CALL time, not at render time.
      var composerRef = useRef(null)
      var selectedRef = useRef(null)
      var scrolledTo = useRef(null)
      var copyTimer = useRef(null)
      var streamRef = useRef(null)
      // Which kind of error the banner currently shows: a failed ACTION stays up
      // until the user dismisses it or the next action succeeds, while a failed
      // POLL clears itself on the next good payload.
      var errorKind = useRef('poll')

      function toggleSidebar() {
        var next = !collapsed
        rememberCollapsed(next)
        setCollapsed(next)
      }

      function togglePanel() {
        var next = !panelOff
        rememberPanelCollapsed(next)
        setPanelOff(next)
      }

      function pickMode(next) {
        setMode(next)
        rememberMode(next)
      }

      /** Set the composer text AND remember it for the current group. */
      function updateDraft(next) {
        setDraft(next)
        writeDraft(selected, next)
      }

      /** Every human action goes through here, so error handling is one place. */
      function act(body, onOk) {
        return fetch('/groupchat', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        })
          .then(function (r) { return r.json().then(function (v) { return { status: r.status, v: v } }) })
          .then(function (res) {
            if (res.v && res.v.ok === false) {
              errorKind.current = 'action'
              setError(String(res.v.error || '操作失败'))
              return res
            }
            errorKind.current = 'poll'
            setError('')
            if (typeof onOk === 'function') onOk(res.v)
            refresh()
            return res
          })
          .catch(function (e) {
            errorKind.current = 'action'
            setError(String(e && e.message || e))
          })
      }

      /** Pin the model a future `@创建成员` builds with (null model = follow the default). */
      function chooseModel(provider, model, reasoningEffort) {
        setModelPane('root')
        setModelOpen(false)
        act({
          action: 'new-member-model',
          provider: provider,
          model: model,
          ...(reasoningEffort === undefined ? {} : { reasoningEffort: reasoningEffort }),
        })
      }

      /**
       * Bottom-of-sidebar row: which model a new member gets. This mirrors DSH's
       * own `ModelSelect` — the trigger chip (model · effort) opens a two-level
       * menu: a root pane of 模型 / 推理等级 cells, each drilling into its own
       * list; models are grouped by provider because two providers can offer the
       * same model name. Fed by the host's `sessionController.modelCatalog()`,
       * so the tab and the host never disagree.
       */
      function renderModelRow() {
        var groups = (data && data.modelGroups) || []
        if (groups.length === 0) return null
        var defaultSel = data.defaultSelection || null
        var picked = data.newMemberModel || null
        var effective = picked || defaultSel
        var found = null
        for (var gi = 0; gi < groups.length && found === null; gi++) {
          if (groups[gi].id !== (effective || {}).provider) continue
          for (var mi = 0; mi < groups[gi].models.length; mi++) {
            if (groups[gi].models[mi].id === (effective || {}).model) { found = groups[gi].models[mi]; break }
          }
        }
        var reasoning = found && found.reasoning
        var effortId = (effective || {}).reasoningEffort ?? (reasoning ? reasoning.defaultEffort : undefined)
        var effortLabel = reasoning === undefined || reasoning === null
          ? undefined
          : effortId === undefined
            ? '默认'
            : (reasoning.efforts.filter(function (e) { return e.id === effortId })[0] || { name: effortId }).name
        var modelLabel = found ? found.name : (effective ? effective.provider + '/' + effective.model : '选择模型')

        var trigger = h('button', {
          style: styles.modelTrigger,
          title: '新建群成员时使用的模型（只影响 @创建成员，不改全局默认）',
          onClick: function () { setModelPane('root'); setModelOpen(!modelOpen) },
        },
          h('span', { style: styles.modelTriggerLabel }, modelLabel),
          effortLabel === undefined ? null : h('span', { style: styles.modelTriggerEffort }, '· ' + effortLabel),
          h('span', { style: Object.assign({}, styles.modelChevron, modelOpen ? styles.modelChevronOpen : {}) }, '▾'))

        // The label sits OUTSIDE the card, so what this control is for is
        // readable without opening anything.
        var label = h('p', { style: styles.sideTitle }, '设置新成员模型')
        if (!modelOpen) return h('div', { style: styles.modelRowWrap }, label, trigger)

        var panes = []
        if (modelPane === 'model') {
          // Just the catalog, grouped by provider — the effective model already
          // shows what an un-picked install uses, so no "follow default" row.
          var blocks = groups.map(function (group) {
            return h('div', { key: group.id },
              h('div', { style: styles.modelGroupTitle }, group.name),
              group.models.map(function (m) {
                var selected = effective !== null && effective.provider === group.id && effective.model === m.id
                return h('button', {
                  key: group.id + '/' + m.id,
                  style: styles.modelOption,
                  title: m.description || m.name,
                  onMouseDown: function (e) { e.preventDefault(); chooseModel(group.id, m.id, undefined) },
                },
                  h('span', { style: styles.modelOptionName }, m.name),
                  h('span', { style: styles.modelCheck }, selected ? '✓' : ''))
              }))
          })
          panes.push(h('div', { style: styles.modelScroll, key: 'models' }, blocks))
        } else if (modelPane === 'effort') {
          var levels = reasoning === undefined || reasoning === null
            ? []
            : (reasoning.defaultEffort === undefined
              ? [{ id: undefined, name: '默认' }].concat(reasoning.efforts)
              : reasoning.efforts)
          panes.push(h('div', { style: styles.modelScroll, key: 'efforts' },
            levels.length === 0
              ? h('div', { style: styles.modelCellValue, key: 'none' }, '这个模型没有可选档位')
              : levels.map(function (level) {
                var selected = level.id === effortId
                return h('button', {
                  key: level.id || '__default__',
                  style: styles.modelOption,
                  onMouseDown: function (e) {
                    e.preventDefault()
                    chooseModel(effective.provider, effective.model, level.id)
                  },
                },
                  h('span', { style: styles.modelOptionName }, level.name),
                  h('span', { style: styles.modelCheck }, selected ? '✓' : ''))
              })))
        } else {
          panes.push(h('div', { key: 'root' },
            h('button', { style: styles.modelCell, onClick: function () { setModelPane('model') } },
              h('span', { style: styles.modelCellLabel }, '模型'),
              h('span', { style: styles.modelCellValue }, modelLabel),
              h('span', { style: styles.modelCellChevron }, '›')),
            reasoning === undefined || reasoning === null ? null : h('button', { style: styles.modelCell, onClick: function () { setModelPane('effort') } },
              h('span', { style: styles.modelCellLabel }, '推理等级'),
              h('span', { style: styles.modelCellValue }, effortLabel === undefined ? '默认' : effortLabel),
              h('span', { style: styles.modelCellChevron }, '›')),
            h('p', { style: styles.modelNote },
              picked === null
                ? '跟随部署默认模型。'
                : '只有 @创建成员 新建的成员用它。',
              picked === null
                ? null
                : h('span', { style: styles.modelReset, onMouseDown: function (e) { e.preventDefault(); chooseModel('', '', undefined) } }, '恢复默认'))))
        }
        return h('div', { style: styles.modelRowWrap },
          label,
          h('div', { style: styles.modelCard }, panes),
          trigger)
      }

      /**
       * Copy the install address, through DSH's own clipboard helper.
       *
       * This one comes straight from the official implementation
       * (`packages/client/ui-primitives/src/clipboard.ts` → `writeClipboard`),
       * which is the same code path the host's own copy buttons use. It lives in
       * the shell's PLATFORM_MODULES baseline (`client/web/src/seed.ts`), so a
       * plugin can require it directly and share the shell's single instance —
       * no `dsh.client.external` entry needed.
       *
       * Two hand-rolled versions of this each took the panel down, because both
       * reached into the shared document:
       *   1. textarea + select() into the page.
       *   2. createRange() + selectNodeContents() + addRange() — replacing the
       *      document's selection, which cleared the host's rendered content.
       * `writeClipboard` touches none of that: async Clipboard API first, its own
       * off-screen textarea for the execCommand fallback, and a plain `false` on
       * refusal. We only map its boolean onto the button label.
       */
      function copyInstallUrl() {
        var url = (data && data.installUrl) || ''
        if (url === '') return
        if (typeof primitives.writeClipboard !== 'function') {
          // Should not happen: the module ships in the platform baseline. If a
          // future DSH drops it, degrade to the same visible failure as a
          // refused write instead of throwing inside the click handler.
          flashFailed()
          return
        }
        var request
        try {
          request = primitives.writeClipboard(url)
        } catch (error) {
          flashFailed()
          return
        }
        // Guard the shape as well: an older/odd build could return a non-promise.
        if (request === undefined || request === null || typeof request.then !== 'function') {
          flashFailed()
          return
        }
        request.then(function (ok) {
          if (ok === true) flashCopied()
          else flashFailed()
        }, flashFailed)
      }

      function flashCopied() {
        // One timer, restarted: two clicks must not let the first one's timeout
        // clear the second one's "已复制" a second early.
        if (copyTimer.current !== null) clearTimeout(copyTimer.current)
        setCopyState('ok')
        copyTimer.current = setTimeout(function () { copyTimer.current = null; setCopyState('idle') }, 1800)
      }

      /** Clipboard refused (no permission, not a secure context, …). Say so; touch nothing. */
      function flashFailed() {
        if (copyTimer.current !== null) clearTimeout(copyTimer.current)
        setCopyState('fail')
        copyTimer.current = setTimeout(function () { copyTimer.current = null; setCopyState('idle') }, 2600)
      }

      function setCopyState(next) {
        setCopied(next === 'ok')
        setCopyFailed(next === 'fail')
      }

      /**
       * Bottom-of-sidebar update notice. The host already decided there IS an
       * update (it compares versions; the tab never does), so this only has to
       * report it and explain the one supported upgrade path: copy the address,
       * uninstall, reinstall. Nothing is applied in-process — replacing a
       * running plugin's own files is not something a chat tab may do to itself.
       */
      function renderUpdateRow() {
        if (data === null) return null
        var latest = data.latestVersion
        if (typeof latest !== 'string' || latest === '') return null
        // Compare against what DSH has ON DISK, not against the version baked
        // into the running code. DSH does not hot-reload plugins, so right
        // after a reinstall the loaded constant is still the old one and
        // comparing against it kept the prompt up for a plugin the user had
        // already updated — it only cleared on the next restart.
        //
        // There is deliberately NO fallback to data.currentVersion here. That
        // fallback was the 0.4.7 bug: the host answered installedVersion: null
        // (it read the manager through the wrong cordis API), this fell back to
        // the loaded constant, and the constant — still the pre-update code,
        // because DSH never hot-reloads — beat the newer published version, so
        // the prompt stayed up for an install that had already happened.
        // No disk reading means no evidence of being behind, so say nothing.
        var installed = data.installedVersion
        if (typeof installed !== 'string' || installed === '') return null
        if (!isNewerVersion(latest, installed)) return null
        // Reached only when the disk really is behind the published version.
        // If the running code lags the disk, an update was already applied and
        // only a restart is missing — say that instead of implying the install
        // did not take.
        var restartNeeded = installed !== data.currentVersion

        var bar = h('button', {
          style: styles.updateBar,
          title: '磁盘上已是 ' + installed + '，仓库最新 ' + latest + '（需要重启 DSH 才会换代码）',
          onClick: function () { setUpdateOpen(!updateOpen); setCopied(false) },
        },
          h('span', { style: styles.updateBarLabel }, restartNeeded ? '已是 ' + installed + '，重启后生效' : '发现新版本 ' + latest),
          h('span', { style: styles.updateBarAction }, updateOpen ? '收起' : '查看'))
        if (!updateOpen) return h('div', { style: styles.updateRow }, bar)

        var step = function (index, body, note) {
          return h('li', { key: index, style: styles.updateStep },
            h('span', { style: styles.updateStepNum }, String(index)),
            h('span', { style: styles.updateStepBody }, body,
              note ? h('span', { style: styles.updateStepNote }, note) : null))
        }

        return h('div', { style: styles.updateRow },
          h('div', { style: styles.updateCard },
            h('h4', { style: styles.updateCardTitle },
              '更新到 ' + latest,
              h('button', {
                style: styles.updateClose,
                title: '关闭',
                onClick: function () { setUpdateOpen(false); setCopied(false) },
              }, '✕')),
            h('ol', { style: styles.updateSteps },
              step(1, '复制下载网址',
                'gitee 直连，github.com 在国内常连不上'),
              step(2, '在 DSH 设置页卸载本插件',
                '插件管理 → 群聊 → 卸载'),
              step(3, '用刚才复制的网址重新安装，再重启 DSH',
                '磁盘上已是 ' + installed + (restartNeeded ? '，但 DSH 不热重载 —— 必须重启才会换成新代码' : '，装完即为 ' + latest))),
            h('div', { style: styles.updateUrlRow },
              h('span', {
                style: styles.updateUrl,
                title: data.installUrl || '',
              }, data.installUrl || ''),
              h('button', {
                style: copyFailed
                  ? Object.assign({}, styles.updateCopy, styles.updateCopyFail)
                  : copied
                    ? Object.assign({}, styles.updateCopy, styles.updateCopyDone)
                    : styles.updateCopy,
                onClick: copyInstallUrl,
              }, copyFailed ? '复制失败' : copied ? '已复制' : '复制')),
            h('p', { style: styles.updateFoot },
              '本插件只在进程内运行，替换文件必须走卸载重装；不做自动更新，以免装到一半留下坏文件。')),
          bar)
      }

      /**
       * The plugin's own route is the liveness signal. When the plugin is
       * uninstalled the host tears the route down, and the poll below then gets
       * a 404 (or a body that is not our JSON) — which used to surface as a
       * permanent error banner over a dead panel, i.e. the greyed-out tab the
       * user reported. Treat "the route is gone" as its own state: say so once,
       * stop polling, and leave the user with an explanation instead of a
       * panel that looks broken.
       */
      var refresh = function () {
        if (uninstalled.current) return
        fetch('/groupchat', { cache: 'no-store' })
          .then(function (r) {
            if (r.status === 404) { markUninstalled(); return null }
            return r.json()
          })
          .then(function (payload) {
            if (payload === null) return
            if (!payload || payload.ok !== true) throw new Error('bad payload')
            // `active` is the bundle's own switch as DSH sees it on disk.
            // Disabling or uninstalling a bundle only rewrites the profile
            // manifest — the fiber is NOT disposed and this route keeps
            // answering — so a 404 never arrives and the tab used to sit greyed
            // until a restart. The flag is the honest signal.
            if (payload.active === false) { markUninstalled(); return }
            setData(payload)
            // 人正看着群聊页 —— 这就是「已读」的定义：水位推平，红点熄灭。
            notePayload(payload, true)
            // Only a POLL's own failure clears itself here. A failed action's
            // message has to survive the next 5s poll, or the user never gets to
            // read what went wrong.
            if (errorKind.current === 'poll') setError('')
            setSelected(function (prev) {
              if (prev !== null && payload.groups.some(function (g) { return g.key === prev })) return prev
              var stored = recalledGroup()
              if (stored !== null && payload.groups.some(function (g) { return g.key === stored })) return stored
              var first = payload.groups[0]
              return first ? first.key : null
            })
          })
          .catch(function (e) {
            errorKind.current = 'poll'
            setError(String(e && e.message || e))
          })
      }

      /** Latch the gone state and halt the poll. */
      function markUninstalled() {
        if (uninstalled.current) return
        uninstalled.current = true
        if (pollTimer.current !== null) {
          clearInterval(pollTimer.current)
          pollTimer.current = null
        }
        // The stream too: the component stays mounted on the "已停用" notice, so
        // the effect cleanup never runs and the browser would keep reconnecting
        // to a route that is gone.
        if (streamRef.current !== null) {
          try { streamRef.current.close() } catch (error) { /* already closed */ }
          streamRef.current = null
        }
        setData(null)
        setError('')
        setGone(true)
      }

      useEffect(function () {
        // 视图挂载 = 用户进了群聊页：接管轮询，未读红点立刻熄灭。卸载时把这个
        // 职责交还给模块级巡检（startWatch）——标签切走后红点还得有人管。
        viewMounted = true
        stopWatch(false)
        setUnread(false)
        refresh()
        pollTimer.current = setInterval(refresh, POLL_MS)

        // Live updates over server-sent events. Renaming a Workspace in DSH's
        // own sidebar used to take up to POLL_MS to show up here, which read as
        // "the two names disagree for a few seconds"; the host now pushes the
        // frame the moment it changes anything, and this refetches at once.
        // The interval above stays as the safety net: EventSource reconnects
        // on its own, but a dropped stream must not stop the tab updating.
        var stream = null
        if (typeof EventSource === 'function') {
          try {
            stream = new EventSource('/groupchat?events=1')
            streamRef.current = stream
            stream.addEventListener('open', function () { setLive(true) })
            stream.addEventListener('changed', function () { refresh() })
            stream.addEventListener('error', function () { setLive(false) })
          } catch (error) {
            stream = null
          }
        }

        return function () {
          if (pollTimer.current !== null) clearInterval(pollTimer.current)
          pollTimer.current = null
          if (stream !== null) { try { stream.close() } catch (error) { /* already closed */ } }
          streamRef.current = null
          if (copyTimer.current !== null) {
            clearTimeout(copyTimer.current)
            copyTimer.current = null
          }
          viewMounted = false
          startWatch()
        }
      }, [])

      // Keep the feed pinned to the bottom unless the user scrolled up.
      useEffect(function () {
        var el = feedRef.current
        if (el && stickBottom.current) el.scrollTop = el.scrollHeight
      }, [data, selected, mode])

      // A jump from the timeline: bring that message into view and mark it.
      //
      // ONCE per jump. `data` is a fresh object on every poll, so scrolling on
      // every render would yank the view back to the old message seconds after
      // the user scrolled away — and would keep re-asserting "not pinned to the
      // bottom", which silently killed auto-scroll for new messages.
      useEffect(function () {
        if (focusMsg === null) { scrolledTo.current = null; return }
        if (scrolledTo.current === focusMsg) return
        var el = feedRef.current
        if (el === null) return
        var target = el.querySelector('[data-gc-msg="' + focusMsg + '"]')
        if (target === null) return
        scrolledTo.current = focusMsg
        if (typeof target.scrollIntoView === 'function') {
          stickBottom.current = false
          target.scrollIntoView({ block: 'center' })
        }
      }, [focusMsg, mode, data])

      // Restore this group's own draft when the selection changes — mount, tab
      // switch and group switch all land here. Writing is done by
      // `updateDraft`, so the text survives the view unmounting entirely.
      // The popup filter is per-popup state and must not leak across groups,
      // and neither does a speaker filter or a jump target.
      useEffect(function () {
        setDraft(readDraft(selected))
        setPickFilter('')
        setSpeaker(null)
        setFocusMsg(null)
        setClearing(false)
      }, [selected])

      // Callbacks that must see the CURRENT group (not the one captured when
      // they were created) read this ref.
      useEffect(function () { selectedRef.current = selected }, [selected])

      // The member panel needs ~230px to be worth showing; below that the chat
      // wins and the panel folds itself away (the user can still open it).
      useEffect(function () {
        var el = rootRef.current
        if (el === null || typeof ResizeObserver !== 'function') return
        var observer = new ResizeObserver(function (entries) {
          var width = entries[0] && entries[0].contentRect ? entries[0].contentRect.width : 0
          setNarrow(width > 0 && width < 860)
        })
        observer.observe(el)
        return function () { observer.disconnect() }
      }, [])

      var group = data && data.groups.find(function (g) { return g.key === selected }) || null
      // The global group invites from EVERY workspace, so its candidate list is
      // the flat one the host builds for it; project groups stay scoped to
      // their own directory. Both feed the same popup.
      var candidates = (data && group)
        ? (group.global ? (data.allMentionables || []) : ((data.mentionables || {})[group.key] || []))
        : []
      // Members are deliberately NOT filtered out of the candidates. @ means
      // "call someone": an existing member is addressed (online) or woken
      // (offline), and anyone not in the group yet is additionally pulled in.
      // This used to hide members — back when @ meant INVITE only — which made
      // every member addressable exactly once: the moment they joined, their
      // name vanished from the popup for good.
      // Does this group already have a supervisor? Read off the roster rather
      // than a separate flag: the supervisor is deliberately kept as a member
      // even when idle, so `members` is the reliable place to look.
      var hasSupervisor = group !== null && group.members.some(function (m) {
        return m.role === 'supervisor'
      })
      // …and because it IS a member, it would otherwise show up among the
      // ordinary candidates too. It gets its own always-present entry below, so
      // drop it here to avoid listing the same name twice.
      if (group && group.global !== true) {
        candidates = candidates.filter(function (c) { return String(c.nick) !== SUPERVISOR_NAME })
      }
      // Everything addressable in this group, for the @-highlighter. It has to be
      // the same set the host parses with — roster plus known sessions in scope —
      // or a name with spaces gets highlighted here and missed there (or worse,
      // the other way round). Built once per render, cheap, and only used when a
      // message actually contains an `@`.
      var nickList = (function () {
        var out = []
        var seen = {}
        function add(n) {
          var s = String(n)
          if (s === '' || seen[s] === true) return
          seen[s] = true
          out.push(s)
        }
        if (group !== null) {
          group.members.forEach(function (m) { add(m.nick) })
          if (group.global === true) {
            ;(data.allMentionables || []).forEach(function (c) { add(c.nick) })
          } else {
            ;((data.mentionables || {})[group.key] || []).forEach(function (c) { add(c.nick) })
          }
        }
        return out
      })()

      // The @-fragment at the caret end of the draft drives the popup. The
      // filter box inside it narrows the same list further, so a project with
      // dozens of sessions stays usable without a wall of rows.
      var atMatch = draft.match(/@([^\s@，,。；;：:]*)$/)
      var fragment = atMatch !== null ? atMatch[1] : ''
      var pick = pickFilter.trim().toLowerCase()
      var popupItems = atMatch !== null
        ? candidates.filter(function (c) {
            var nick = String(c.nick).toLowerCase()
            // Matches the @-fragment AND the filter box. The filter also looks at
            // the workspace, so "dsh" finds everything in that project.
            var where = String(c.project || '').toLowerCase()
            var byFragment = nick.indexOf(fragment.toLowerCase()) !== -1
            var byPick = pick === '' || nick.indexOf(pick) !== -1 || where.indexOf(pick) !== -1
            return byFragment && byPick
          })
        : []
      // A filter change can shrink the list under the cursor; clamp instead of
      // pointing at a row that no longer exists.
      var activePick = popupItems.length === 0 ? 0 : Math.min(pickIndex, popupItems.length - 1)

      // A freshly opened popup starts at the top. An index left over from a
      // closed one highlights a row the user never moved to — and when it
      // exceeds the new list, ↓ looks broken because it is already clamped.
      useEffect(function () { setPickIndex(0) }, [atMatch !== null, fragment])

      function send() {
        var text = draft.trim()
        if (text === '' || !group) return
        var key = group.key
        act({ action: 'post', group: key, text: text }, function () {
          // Clear the draft of the group we posted to, and only touch the
          // composer's text when the user is still looking at that group:
          // reading `selected` from this closure would wipe a DIFFERENT group's
          // draft if they switched groups while the POST was in flight.
          writeDraft(key, '')
          if (selectedRef.current === key) setDraft('')
          stickBottom.current = true
        })
      }

      /**
       * Rename the group. The host renames the DSH Workspace first and only
       * moves the group once that landed, so a refusal (name already taken by
       * another project) leaves BOTH names untouched — in which case the reply
       * is a non-2xx and the editor stays open with the text intact, so the
       * user can just pick a different name.
       */
      function submitRename() {
        var name = renameVal.trim()
        if (name === '' || !group) { setRenaming(false); return }
        act({ action: 'rename', group: group.key, name: name }, function () {
          setRenaming(false)
        })
      }

      function pickCandidate(nick) {
        // A replacer FUNCTION, not a replacement string: a nick is a session
        // title and can contain `$&` / `$'`, which `String.replace` would expand
        // as a replacement pattern and turn into a mangled @.
        updateDraft(draft.replace(/@([^\s@，,。；;：:]*)$/, function () { return '@' + nick + ' ' }))
        setPickFilter('')
        setPickIndex(0)
      }

      /** Put an @nick into the composer (from the panel, the stage or a chip). */
      function mention(nick) {
        if (group === null) return
        var next = draft === '' || /\s$/.test(draft) ? draft + '@' + nick + ' ' : draft + ' @' + nick + ' '
        updateDraft(next)
        pickMode('chat')
        // The composer is where the next keystroke belongs.
        if (composerRef.current !== null && typeof composerRef.current.focus === 'function') {
          composerRef.current.focus()
        }
      }

      function jumpToMessage(id) {
        // A speaker filter or a search would hide the very message we are
        // jumping to, and the click would silently do nothing.
        setSpeaker(null)
        setFeedQuery('')
        setFocusMsg(id)
        pickMode('chat')
      }

      // ------------------------------------------------------------- render

      // Plugin gone: the host tore down our route. Render one honest notice
      // instead of a sidebar of "读取中…" that never resolves — the greyed-out
      // tab the user reported was exactly that, plus an error banner on top.
      if (gone) {
        return h('div', { style: styles.root, 'data-groupchat-root': '1' },
          h('div', { style: styles.gone },
            h('p', { style: styles.goneTitle }, '群聊插件已停用'),
            h('p', { style: styles.goneBody },
              '它已经被 DSH 停用或卸载，这个标签页随之失效。重新启用插件并重启 DSH 就会恢复。')))
      }

      var textCap = (data && data.caps && data.caps.textCap) || DEFAULT_TEXT_CAP
      var messageCap = (data && data.caps && data.caps.messageCap) || 200
      var openTickets = group === null ? [] : (group.requirements || []).filter(ticketOpen)

      // What the transcript shows: everything, or what the search / speaker
      // filter leaves. System lines stay unless a speaker filter is on (a
      // system line has no speaker, so it would be noise under one).
      var visibleMessages = (function () {
        if (group === null) return []
        var needle = feedQuery.trim().toLowerCase()
        return group.messages.filter(function (msg) {
          if (speaker !== null) {
            if (msg.kind === 'system') return false
            if (String(msg.name) !== speaker) return false
          }
          if (needle !== '' && String(msg.text).toLowerCase().indexOf(needle) === -1) return false
          return true
        })
      })()

      var feedNodes = []
      var lastDay = ''
      visibleMessages.forEach(function (msg) {
        var day = fmtDay(msg.at)
        if (day !== lastDay) {
          lastDay = day
          feedNodes.push(h('div', { key: 'day:' + day + ':' + msg.id, style: styles.dayLine },
            h('span', { style: styles.dayRule }),
            h('span', null, day),
            h('span', { style: styles.dayRule })))
        }
        if (msg.kind === 'system') {
          feedNodes.push(h('p', { key: msg.id, style: styles.sysLine }, '— ' + msg.text + ' —'))
          return
        }
        feedNodes.push(h(MessageBubble, {
          key: msg.id,
          msg: msg,
          nicks: nickList,
          focus: focusMsg === msg.id,
          onOpenBoard: group.global ? null : function () { pickMode('board') },
        }))
      })

      var showOnboarding = group !== null && !onboardOff
        && group.messages.length === 0 && group.members.length === 0

      var memberChips = (function () {
        if (group === null) return null
        var chips = []
        function memberChip(m, key) {
          var isSupervisor = m.role === 'supervisor'
          var base = isSupervisor ? Object.assign({}, styles.chip, styles.chipSupervisor) : styles.chip
          return h('span', {
            key: key === undefined ? m.nick : key,
            title: '点它：切到这个成员的会话（在底部输入框直接跟它说话）',
            onClick: function () { openMemberSession(m) },
            style: Object.assign({}, base, styles.chipClickable),
          },
            h(StateDot, { online: m.online !== false, busy: m.busy === true }),
            m.nick,
            isSupervisor ? h('span', { style: styles.chipRole }, '管理') : null)
        }
        if (group.global !== true) {
          return group.members.map(function (m) { return memberChip(m) })
        }
        // The workspace name comes off the member's own candidate entry, which
        // is keyed by nick; a member missing from that list still gets a chip,
        // just without a heading (better an unlabelled chip than a dropped one).
        var whereByNick = {}
        ;(data.allMentionables || []).forEach(function (c) { whereByNick[c.nick] = c.project || '' })
        var order = []
        var byWhere = {}
        group.members.forEach(function (m) {
          var where = whereByNick[m.nick] || ''
          if (byWhere[where] === undefined) { byWhere[where] = []; order.push(where) }
          byWhere[where].push(m)
        })
        order.forEach(function (where) {
          chips.push(h('span', { key: 'w:' + where, style: styles.chipGroup }, where || '未知工作区'))
          byWhere[where].forEach(function (m) {
            chips.push(memberChip(m, where + '/' + m.nick))
          })
        })
        return chips
      })()

      return h('div', { style: styles.root, 'data-groupchat-root': '1', ref: rootRef },
        // ---------------------------------------------------------- sidebar
        collapsed
          ? null
          : h(Sidebar, {
              data: data,
              query: query,
              selected: selected,
              onQuery: setQuery,
              onSelect: function (key) { setSelected(key); rememberGroup(key) },
              modelRow: renderModelRow(),
              updateRow: renderUpdateRow(),
            }),

        // ------------------------------------------------------------- main
        h('div', { style: styles.main },
          group === null
            ? h('div', { style: styles.gone },
                data === null && error !== ''
                  ? [
                      h('p', { key: 't', style: styles.goneTitle }, '群聊加载失败'),
                      h('p', { key: 'b', style: styles.goneBody }, error),
                      h('p', { key: 'r', style: styles.goneBody }, '正在自动重试；若持续失败，把这条信息发给插件作者。'),
                    ]
                  : h('p', { style: styles.goneBody }, data === null ? '读取群聊…' : (collapsed ? '群列表已收起 —— 点左上角的按钮展开，或等一个会话跑起来。' : '左侧选一个群，或等一个会话跑起来。')))
            : [
              h('div', { key: 'head', style: styles.head },
                h('div', { style: styles.headRow },
                  h('button', {
                    style: Object.assign({}, styles.toggleBtn, collapsed ? { opacity: 1 } : {}),
                    title: collapsed ? '展开群列表' : '收起群列表',
                    onClick: toggleSidebar,
                  }, PanelIcon()),
                  renaming
                    ? h('input', {
                        style: Object.assign({}, styles.input, { flex: '0 1 220px', minHeight: '26px' }),
                        value: renameVal,
                        autoFocus: true,
                        onChange: function (e) { setRenameVal(e.target.value) },
                        onKeyDown: function (e) {
                          if (e.key === 'Enter') submitRename()
                          if (e.key === 'Escape') setRenaming(false)
                        },
                        onBlur: submitRename,
                      })
                    : h('span', { style: styles.groupTitle }, group.name),
                  // Renaming is tied to a Workspace, and the global group has
                  // none — there is nothing to keep in sync.
                  renaming || group.global
                    ? null
                    : h('button', {
                        style: styles.renameBtn,
                        title: '改名（会同时改工作区名，让侧栏和这里保持一致）',
                        onClick: function () { setRenameVal(group.name); setRenaming(true) },
                      }, '改名'),
                  h('span', { style: { flex: 1 } }),
                  h('div', { style: styles.tabs, role: 'tablist' },
                    h('button', {
                      role: 'tab',
                      'data-gc-tab': 'chat',
                      'aria-selected': mode === 'chat',
                      style: mode === 'chat' ? styles.tabActive : styles.tab,
                      onClick: function () { pickMode('chat') },
                    }, '聊天'),
                    h('button', {
                      role: 'tab',
                      'data-gc-tab': 'stage',
                      'aria-selected': mode === 'stage',
                      style: mode === 'stage' ? styles.tabActive : styles.tab,
                      onClick: function () { pickMode('stage') },
                    }, '现场'),
                    h('button', {
                      role: 'tab',
                      'data-gc-tab': 'board',
                      'aria-selected': mode === 'board',
                      style: mode === 'board' ? styles.tabActive : styles.tab,
                      onClick: function () { pickMode('board') },
                    },
                      '需求',
                      openTickets.length > 0
                        ? h('span', { style: styles.tabCount }, String(openTickets.length))
                        : null)),
                  h('span', { style: styles.live, title: live ? '实时推送已连上' : '实时推送断开，靠 5 秒轮询' },
                    h('i', { style: Object.assign({}, styles.dot, { background: live ? ONLINE_COLOR : OFFLINE_COLOR }) }),
                    live ? '实时' : '轮询'),
                  panelOff
                    ? h('button', {
                        style: Object.assign({}, styles.toggleBtn, { opacity: 1 }),
                        title: '展开成员面板',
                        onClick: togglePanel,
                      }, PanelIconRight())
                    : null),
                h('div', { style: styles.chips },
                  h('span', { style: Object.assign({}, styles.chip, { opacity: 0.65 }) }, '用户（人 · 界面发言）'),
                  memberChips),
                // What the HEADER tells the human is how to operate this page.
                // The group's cross-agent etiquette (`GROUP_PURPOSE`) is written
                // for agents and is injected into their context — showing it
                // here as well just puts internal wording in front of the user.
                h('p', { style: styles.headHint }, group.global
                  ? '跨所有工作区，成员只能由你拉入（右侧面板）'
                  : '成员 = 正在运行的会话，上下线全自动；@名字 可唤醒不在线的会话；@创建成员 新建；点「现场」看谁在跟谁说话')),

              error === ''
                ? null
                : h('div', { key: 'banner', style: styles.banner },
                    h('span', null, error),
                    h('button', { style: styles.bannerClose, onClick: function () { setError('') } }, '知道了')),

              group.global ? null : h(RequirementStrip, {
                key: 'strip',
                group: group,
                onOpenBoard: function () { pickMode('board') },
                onApprove: function (id) { act({ action: 'approve', group: group.key, ticket: id }) },
                onReject: function (id) { setPendingReject(id); pickMode('board') },
                onClose: function (id) { act({ action: 'close', group: group.key, ticket: id }) },
                onApprovalMode: function (next) { act({ action: 'approval-mode', group: group.key, mode: next }) },
              }),

              mode === 'stage'
                ? h(StageView, {
                    key: 'stage',
                    group: group,
                    data: data,
                    onMention: mention,
                    onWake: function (nick) { act({ action: 'wake', group: group.key, nick: nick }) },
                    onOpenBoard: function () { pickMode('board') },
                    onJump: jumpToMessage,
                    onFilterSpeaker: function (nick) { setSpeaker(nick); pickMode('chat') },
                  })
                : mode === 'board'
                  ? h(BoardView, {
                      key: 'board',
                      group: group,
                      pendingReject: pendingReject,
                      onAskConsumed: function () { setPendingReject(null) },
                      onApprovalMode: function (next) { act({ action: 'approval-mode', group: group.key, mode: next }) },
                      onSupervision: function (next) { act({ action: 'supervision', group: group.key, mode: next }) },
                      onApprove: function (id) { act({ action: 'approve', group: group.key, ticket: id }) },
                      onReject: function (id, note) { act({ action: 'reject', group: group.key, ticket: id, note: note }) },
                      onClose: function (id, note) { act({ action: 'close', group: group.key, ticket: id, note: note }) },
                    })
                  : h('div', { key: 'chat', style: styles.modeBody },
                      h('div', { style: styles.feedBar },
                        h('input', {
                          type: 'search',
                          style: styles.feedSearch,
                          placeholder: '在这个群里搜…',
                          value: feedQuery,
                          onChange: function (e) { setFeedQuery(e.target.value) },
                          onKeyDown: function (e) { if (e.key === 'Escape') setFeedQuery('') },
                        }),
                        speaker === null
                          ? null
                          : h('button', {
                              style: styles.filterChip,
                              title: '取消只看这个人',
                              onClick: function () { setSpeaker(null) },
                            },
                              h('i', { style: Object.assign({}, styles.dot, { background: speakerColorOf(speaker) }) }),
                              '只看 ' + speaker + ' ✕'),
                        feedQuery === '' && speaker === null
                          ? null
                          : h('button', { style: styles.filterChip, onClick: function () { setFeedQuery(''); setSpeaker(null) } }, '清除筛选'),
                        h('span', { style: styles.feedCount },
                          (feedQuery === '' && speaker === null
                            ? group.messages.length + ' 条'
                            : visibleMessages.length + '/' + group.messages.length + ' 条')
                          + ' · 内存保留 ' + messageCap + ' 条'),
                        h('button', {
                          style: styles.filterChip,
                          title: '清空这个群的消息（只在内存里，重启本来就没了）',
                          onClick: function () {
                            if (!clearing) { setClearing(true); return }
                            setClearing(false)
                            act({ action: 'clear', group: group.key })
                          },
                        }, clearing ? '再点一次确认清空' : '清屏')),
                      h('div', {
                        style: styles.feed,
                        ref: feedRef,
                        onScroll: function (e) {
                          var el = e.currentTarget
                          stickBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40
                        },
                      },
                        showOnboarding
                          ? h(Onboarding, { group: group, onDismiss: function () { setOnboardOff(true) } })
                          : visibleMessages.length === 0
                            ? h('p', { style: styles.sysLine },
                                group.messages.length === 0
                                  ? '还没有消息。你发的每条消息都会注入在线成员的下一轮调用。'
                                  : '没有匹配的消息。')
                            : feedNodes),
                      h('div', { key: 'composer', style: styles.composer },
                        atMatch !== null
                          ? h('div', { style: styles.popup },
                              // No title row: the scope ("all workspaces" vs this project)
                              // lives in the placeholder, so the box stays one line tall.
                              h('div', { style: styles.popupHead },
                                h('input', {
                                  type: 'search',
                                  style: styles.popupFilter,
                                  placeholder: group.global
                                    ? '筛选名字 / 工作区 —— @ 成员，或拉人进群'
                                    : '筛选名字 —— @ 本群成员',
                                  value: pickFilter,
                                  // Deliberately NO autoFocus: stealing focus from
                                  // the composer turned the `@` fragment into dead
                                  // text (the draft stopped changing, so the popup
                                  // could never narrow) and dropped focus on <body>
                                  // after a pick. Typing stays in the composer; this
                                  // box is for narrowing by workspace when clicked.
                                  onChange: function (e) { setPickFilter(e.target.value); setPickIndex(0) },
                                  onKeyDown: function (e) {
                                    // Enter picks the highlighted row; with a
                                    // single match that is "type three letters,
                                    // hit Enter".
                                    if (e.key === 'Enter' && popupItems.length > 0) {
                                      e.preventDefault()
                                      pickCandidate(popupItems[activePick].nick)
                                    }
                                    if (e.key === 'ArrowDown') {
                                      e.preventDefault()
                                      setPickIndex(Math.min(activePick + 1, Math.max(0, popupItems.length - 1)))
                                    }
                                    if (e.key === 'ArrowUp') {
                                      e.preventDefault()
                                      setPickIndex(Math.max(activePick - 1, 0))
                                    }
                                    if (e.key === 'Escape') setPickFilter('')
                                  },
                                })),
                              h('div', { style: styles.popupList },
                                popupItems.length === 0
                                  ? h('p', { style: styles.popupEmpty },
                                      candidates.length === 0
                                        ? '没有可 @ 的会话。'
                                        : '没有匹配的名字。')
                                  : popupItems.map(function (c, index) {
                                      return h('div', {
                                        // Two sessions in one project can carry the
                                        // same title; a bare nick would then be a
                                        // duplicate React key and the highlight
                                        // could land on the wrong row.
                                        key: c.nick + '#' + index,
                                        style: index === activePick
                                          ? Object.assign({}, styles.popupItem, styles.popupItemActive)
                                          : styles.popupItem,
                                        onMouseDown: function (e) { e.preventDefault(); pickCandidate(c.nick) },
                                      },
                                        h(StateDot, { online: c.online === true, busy: c.busy === true }),
                                        c.nick,
                                        c.project
                                          ? h('span', { style: styles.popupWhere }, c.project)
                                          : null)
                                    })),
                              // One note for the whole list instead of repeating
                              // "offline" on every row — only the count is worth saying.
                              // No claim about what an @ does: that sentence ("@ 会唤醒
                              // 它") is true for the human and a lie for an agent, and
                              // nobody reading the popup needs it.
                              (function () {
                                var off = popupItems.filter(function (c) { return !c.online }).length
                                var msg = group.global
                                  ? '灰点不在线；没进群的一并拉进来'
                                  : '灰点不在线'
                                if (off > 0) msg = off + ' 个不在线 —— ' + msg
                                return h('p', { style: styles.popupNote }, msg)
                              })(),
                              // Creating a session needs a directory to create it in.
                              // The global group spans workspaces, so it has none — the
                              // host refuses there too, this just hides the affordance.
                              group.global
                                ? null
                                : h('div', {
                                    key: '__create__',
                                    style: Object.assign({}, styles.popupItem, styles.popupCreate),
                                    onMouseDown: function (e) { e.preventDefault(); pickCandidate(CREATE_MEMBER_COMMAND) },
                                  },
                                    '＋ 创建成员',
                                    h('span', { style: styles.popupWhere }, '发送后新建一个会话进本群')),
                              // The supervisor's entry, ALWAYS present in a project group.
                              // The host creates the session on demand (and re-attaches
                              // the stored one on a fresh boot), so the entry never
                              // disappears and there is never a second 群管理. Only the
                              // hint changes with the state.
                              group.global
                                ? null
                                : h('div', {
                                    key: '__supervisor__',
                                    style: Object.assign({}, styles.popupItem, styles.popupCreate),
                                    onMouseDown: function (e) { e.preventDefault(); pickCandidate(SUPERVISOR_NAME) },
                                  },
                                    SUPERVISOR_NAME,
                                    h('span', { style: styles.popupWhere },
                                      hasSupervisor ? '已在群里 —— 点它把它叫过来' : '还没有 —— 发送后自动创建')))
                          : null,
                        // The quick row: the two commands and the roster, so the
                        // common case never needs the @ popup at all.
                        h('div', { style: styles.quickRow },
                          group.global
                            ? null
                            : h('button', { style: styles.quickChipAccent, onClick: function () { mention(CREATE_MEMBER_COMMAND) } }, '＋ 创建成员'),
                          // Always there for a project group, paused or not: an
                          // explicit @群管理 still reaches the manager while
                          // supervision is off, so hiding the chip would remove
                          // the only one-click way to call it.
                          group.global
                            ? null
                            : h('button', {
                                style: styles.quickChipAccent,
                                title: group.supervision === 'off'
                                  ? '监督已暂停 —— 直接 @ 它仍然叫得动'
                                  : (hasSupervisor ? '把它叫过来' : '发送后自动创建'),
                                onClick: function () { mention(SUPERVISOR_NAME) },
                              }, '@' + SUPERVISOR_NAME),
                          // The supervisor already has its own accent chip above.
                          // It is also an ordinary member, so listing it here too
                          // put two identical @群管理 buttons in one row.
                          group.members
                            .filter(function (m) { return m.role !== 'supervisor' && String(m.nick) !== SUPERVISOR_NAME })
                            .map(function (m) {
                              return h('button', {
                                key: 'q:' + m.id,
                                style: styles.quickChip,
                                title: '在输入框里 @ 它',
                                onClick: function () { mention(m.nick) },
                              }, '@' + m.nick)
                            })),
                        h('div', { style: styles.composerRow },
                          h('textarea', {
                            style: styles.input,
                            ref: composerRef,
                            rows: 1,
                            maxLength: textCap,
                            placeholder: group.global
                              ? '通报给 ' + group.members.length + ' 个成员（@名字 拉人进来，每条最多 ' + textCap + ' 字）'
                              : '发言给 ' + group.members.length + ' 个在线成员…（@名字 点名，每条最多 ' + textCap + ' 字，Shift+Enter 换行）',
                            value: draft,
                            onChange: function (e) {
                              updateDraft(e.target.value)
                              // Leaving the @-popup resets its filter, so the next one
                              // opens whole rather than pre-narrowed by a stale value.
                              if (!/@([^\s@，,。；;：:]*)$/.test(e.target.value)) setPickFilter('')
                            },
                            onKeyDown: function (e) {
                              if (e.nativeEvent.isComposing) return
                              // The @ popup is open and the composer still has the
                              // focus, so the composer's keys drive the list.
                              if (atMatch !== null && popupItems.length > 0) {
                                if (e.key === 'ArrowDown') {
                                  e.preventDefault()
                                  setPickIndex(Math.min(activePick + 1, popupItems.length - 1))
                                  return
                                }
                                if (e.key === 'ArrowUp') {
                                  e.preventDefault()
                                  setPickIndex(Math.max(activePick - 1, 0))
                                  return
                                }
                                if (e.key === 'Enter' || e.key === 'Tab') {
                                  e.preventDefault()
                                  pickCandidate(popupItems[activePick].nick)
                                  return
                                }
                              }
                              if (atMatch !== null && e.key === 'Escape') {
                                e.preventDefault()
                                // The popup is derived from the draft, so closing
                                // it means dropping the @ fragment.
                                updateDraft(draft.replace(/@([^\s@，,。；;：:]*)$/, ''))
                                return
                              }
                              if (e.key === 'Enter' && !e.shiftKey) {
                                e.preventDefault()
                                send()
                              }
                            },
                          }),
                          h('button', { style: styles.sendBtn, onClick: send }, '发送')),
                        h('p', { style: styles.counter }, codePoints(draft) + ' / ' + textCap))),
            ]),

        // ---------------------------------------------------- member panel
        group === null || panelOff || (narrow && mode !== 'chat')
          ? null
          : h(MemberPanel, {
              group: group,
              data: data,
              speaker: speaker,
              onToggle: togglePanel,
              onMention: mention,
              onWake: function (nick) { act({ action: 'wake', group: group.key, nick: nick }) },
              onAdd: function (nick) { act({ action: 'add-member', group: group.key, nick: nick }) },
              onRemove: function (sessionId) { act({ action: 'remove-member', group: group.key, sessionId: sessionId }) },
            }))
    }

    var exports = {}
    exports.inject = ['slots']
    exports.apply = function (ctx) {
      // Clicking a member chip hands the session id to the app's own navigation
      // service — the same call a sidebar row makes. Deferred injection on
      // purpose: on a build without ui-workspace the tab must still load, just
      // with chips that do nothing.
      try {
        ctx.inject(['uiWorkspace'], function (scoped) {
          workspaceNav = scoped.uiWorkspace ?? null
        })
      } catch (error) {
        workspaceNav = null
      }
      // If the service is already mounted, take it now — `inject` only fires
      // when it appears later, and on a normal boot it is already there.
      try {
        if (ctx.uiWorkspace !== undefined) workspaceNav = ctx.uiWorkspace
      } catch (error) {
        // No ui-workspace in this build: chips stay inert.
      }
      ctx.slots.inject('conversation.view', function () {
        return ctx.slots.register({
          name: 'conversation.view',
          id: 'groupchat',
          order: 30,
          label: function () { return '群聊' },
        }, GroupchatView)
      })
      // 未读巡检从模块加载就启动：用户可能一直待在别的标签页，标签栏上的
      // 红点得有人盯着。群聊视图一旦挂载，接管方换成它（见 groupchat 视图）。
      startWatch()
    }
    return exports
  },
})

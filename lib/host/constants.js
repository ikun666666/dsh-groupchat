/**
 * dsh-groupchat — every tunable number, reserved name and fixed string.
 *
 * Kept in one file because two of these are duplicated on purpose in places
 * that cannot import from here: `SUPERVISOR_NAME` and the message caps are
 * mirrored in lib/client.js (the browser half is served as a standalone
 * bundle), and `CURRENT_VERSION` must equal package.json's version (scripts/
 * smoke.mjs fails the build when they drift).
 */

/** Route pathname owned by this plugin (exact match). */
export const ROUTE_PATH = '/groupchat'

/** Per-group retained message count. */
export const MESSAGE_CAP = 200

/**
 * Hard cap on one group message, in code points.
 *
 * The hard cut is deliberately HIGHER than the number we quote to the models
 * (TEXT_BUDGET): they aim for the budget, and the slack in between means a
 * slightly-over answer still arrives whole instead of being sliced mid-word.
 * Clipping still happens past this — a dropped message is silent data loss, a
 * clipped one still shows who was talking and tells the sender it was cut.
 */
export const TEXT_CAP = 400

/** What the models are TOLD to stay under. Keep it below TEXT_CAP on purpose. */
export const TEXT_BUDGET = 300

/** Preview cap injected into member conversations; full text stays behind groupchat_read. */
export const SNIPPET_CAP = 10

/** Requirement cards are documents, not chat lines — see `postMessage`. */
export const REVIEW_CARD_CAP = 2000

/** How many requirement tickets ride along on one GET payload. */
export const REQUIREMENT_PAYLOAD_CAP = 20

/**
 * The one group that is not tied to a working directory. It is the SAME
 * structure as a project group — same messages, same members, same tools,
 * same injection — the only differences are on the human's side:
 *
 *  1. Membership is by invitation only. Nothing joins automatically, and
 *     nobody can be created into it; the human @-adds existing sessions
 *     from any workspace.
 *  2. `@创建成员` is refused (there is no project directory to create one
 *     in, and that is the point of this group).
 *
 * The `__` prefix keeps it out of the way of real directory keys, which are
 * lowercased basenames and therefore never contain underscores at the ends.
 */
export const GLOBAL_KEY = '__global__'
export const GLOBAL_NAME = '全局群聊'

/**
 * The one member that is not an ordinary worker.
 *
 * The name is FIXED and reserved: `@群管理` has to resolve to exactly one
 * session, and a second session holding that nick would make every @
 * ambiguous. Creation and addressing therefore share the same word — the
 * command is `@创建群管理`, and once it exists it is simply `@群管理`.
 */
export const SUPERVISOR_NAME = '群管理'

/**
 * The voice that posts requirement conversions.
 *
 * It is deliberately NOT the manager: a conversion is a review artifact ("this
 * is what I understood you to ask for"), and attributing it to the manager
 * makes it read as its own claim — the user then argues with the messenger.
 * This identity has no session, is not a member, and cannot be @-ed.
 */
export const REVIEWER_NAME = '需求评审'

/**
 * The role's OLD name, kept as an alias instead of being dropped.
 *
 * A manager created before the rename is a session titled 验收官. Without
 * this alias the first `@群管理` on an upgraded install would build a SECOND
 * session and leave the old one in the sidebar as an ordinary member — the
 * exact "two supervisors" mess `adoptSupervisor` exists to prevent. Every
 * spelling stays reserved as well, so no member can take the alias and make
 * `@验收官` ambiguous.
 */
export const SUPERVISOR_LEGACY_NAMES = ['验收官']

/** Every nick that resolves to the manager, current spelling first. */
export const SUPERVISOR_NAMES = [SUPERVISOR_NAME, ...SUPERVISOR_LEGACY_NAMES]

/** Every @-command that resolves to the manager, bare or `创建…`. */
export const SUPERVISOR_ALIASES = new Set(SUPERVISOR_NAMES.flatMap(name => [name, `创建${name}`]))

/** Marks the member entry so the tab can badge it. */
export const SUPERVISOR_ROLE = 'supervisor'

/** The human's own names — an @ on these addresses nobody. */
export const HUMAN_NAMES = ['用户', '我']

/** The command that creates a member session in a project group. */
export const CREATE_MEMBER_COMMAND = '创建成员'

/**
 * What every member is told about what a group IS, prefixed once per message
 * so it is never missed. This exists because a group chat among agents is not
 * a team: they are independent workers that happen to share one directory,
 * and without being told, agents assume the people talking to them are
 * collaborators and start editing the same files.
 *
 * One line only: it rides on EVERY injected message, so a paragraph would
 * cost tokens on every single one — and the point fits in a sentence anyway.
 */
export const GROUP_PURPOSE =
  '（群聊是**避免撞车的通报板，不是协作**：其他成员默认与你各自独立，' +
  '发言只为让对方知道你正在动什么，与当前任务无关的可忽略。）'

// ------------------------------------------------------- update checking

/** This package's own name, the key DSH lists it under. */
export const PACKAGE_NAME = 'dsh-groupchat'

/**
 * The installed version, kept in step with package.json by hand — and
 * verified by scripts/smoke.mjs, which fails when the two disagree. Doubles as
 * the left side of the update comparison: a mismatch here is the only way a
 * "no update available" answer can be wrong.
 */
export const CURRENT_VERSION = '0.11.0'

/**
 * Where an update is fetched from, in order. The gitee mirror comes first
 * because a direct GitHub fetch fails outright on a mainland connection, and
 * the tab must not sit there silently for a minute before falling back.
 * Both addresses are the ones the README tells users to install from; the
 * `.git` suffix on gitee is REQUIRED (pnpm treats a bare non-GitHub URL as a
 * tarball and fails with ERR_PNPM_TARBALL_EXTRACT).
 */
export const INSTALL_URL = 'https://gitee.com/jaxleon/dsh-groupchat.git'
export const REMOTE_MANIFESTS = [
  'https://gitee.com/jaxleon/dsh-groupchat/raw/main/package.json',
  'https://raw.githubusercontent.com/ikun666666/dsh-groupchat/main/package.json',
]

/** How long a fetched answer stays fresh. The tab polls every 5s. */
export const UPDATE_TTL_MS = 30 * 60 * 1000

/**
 * How long a FAILED attempt is remembered. Deliberately far shorter than
 * UPDATE_TTL_MS: gitee's raw door redirects to a signed
 * raw.giteeusercontent.com URL whose signature lives ~10 minutes, so the
 * door is not the stable thing it looks like. A 30-minute failure cache
 * would turn a 1-minute wobble into half an hour of update blindness.
 */
export const UPDATE_FAIL_TTL_MS = 3 * 60 * 1000

/** Per-request ceiling; a hung socket must not hold up the whole payload. */
export const UPDATE_TIMEOUT_MS = 6000

/**
 * Hosts a raw redirect is allowed to land on. gitee's raw door answers 302
 * into raw.giteeusercontent.com with a signed, ~10-minute URL; the mirror
 * serves GitHub's own CDN. Anything else means the door changed shape, and
 * trusting an unknown host with a fetch is not worth the convenience.
 */
export const ALLOWED_REDIRECT_HOSTS = new Set([
  'gitee.com',
  'raw.giteeusercontent.com',
  'raw.githubusercontent.com',
])

// ------------------------------------------------------------- the judge

/** One judge call's ceiling. A hung provider must not hold up a turn. */
export const JUDGE_TIMEOUT_MS = 20000

// ----------------------------------------------------------- supervision

/**
 * Per-group switch for the whole requirement machinery.
 *
 *   'on'  — every message is judged, tickets are opened, the manager is
 *           called and gated (the default, and what the README describes).
 *   'off' — the group is a plain notice board: messages are still injected
 *           into online members, but nothing is judged, no ticket is opened
 *           and the manager is not called (an explicit `@群管理` still
 *           reaches it, because that is the user asking for it by name).
 *
 * It exists because forced supervision costs a round per message, and a group
 * used purely for "who is touching what" has no use for a requirement flow.
 */
export const SUPERVISION_ON = 'on'
export const SUPERVISION_OFF = 'off'

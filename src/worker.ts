// The plugin worker: aggregates live Orca data into the canvas scene and runs every canvas
// action through Orca's own CLI/host surfaces (doc §5: the canvas is a window, not a ledger).
// The panel asks through orca.panels.handle; events push a rebuilt scene with canvas.changed.
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { mkdir, readFile, readdir, unlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import type { OrcaWorkerApi } from 'orca/worker'
import { orcaCli, type CliResult } from './cli.ts'
import { buildScene, createsCycle, type AutomationRow, type BotRow, type GateRow, type HostRow, type PsWorktree } from './scene.ts'
import type { AuditEntry, CanvasEdge, CanvasFrame, CanvasGroup, CanvasNode, CanvasStatePayload, CanvasTemplate, ChatEntry, CreateMeta, FlowMember, LayoutMap, NodeView, PendingBot, SessionUsage, Snapshot, StepItem, UserTemplate } from './model.ts'
import { STATE_META } from './states.ts'

// ---- storage keys ----
const K_UPDATE = 'updateSeen'
/** Storage key holding the panel-visible bot mascot set (base64 webp), synced from Orca. */
const K_BOT_MASCOTS = 'botMascots'
/** Storage key holding the synced Orca agent icon set (inline SVG markup), synced from Orca. */
const K_MODEL_ICONS = 'modelIcons'
/** Storage key holding the avatar map (bot name → avatar field) refreshed from bot.json files. */
const K_AVATARS = 'botAvatars'
const K_LAYOUT = 'layout'
const K_EDGES = 'edges'
const K_GROUPS = 'groups'
/** 画布发起的 Bot 创建意图（按板存）：官方「新建 bot」窗口由 worker 自动打开并预填，
 *  用户在窗口里亲手点「创建」（宿主规定）；真 bot 出现后意图消失、绑定/布局跟着迁移。 */
const K_PENDING = 'pendingBots'
/** 意图有效期：30 分钟没创建=用户放弃了（关掉窗口），连同预置一起忘掉（旧代发时代
 *  对死卡也是 30 分钟放弃跟踪）；期间同名 bot 出现（含用户稍后手动建）仍按落点上画布。 */
const PENDING_TTL_MS = 30 * 60_000
/** `orca agent installed` 的短缓存（一次 CLI ~530ms；装卸 Agent 是低频事件）。 */
let agentsCache: { at: number; ids: string[] } | null = null
/** bot 名 → 头像字段（`mascot:<KEY>`）：syncBotAvatars 扫 ~/.orca/bots 维护的内存映射，
 *  build() 直接读——worktree 型 Bot 节点的头像就靠它（bot list 没有 avatar 字段，
 *  而 bot.json 的目录名可能 ≠ bot.name，按名拼路径会扑空）。 */
let botAvatarMap: Record<string, string> = {}
let botAvatarJson = ''
const K_AUDIT = 'audit'
const K_FLOWS = 'flows'
const K_VIEWS = 'views'
const K_NOTES = 'notes'
const K_STEPS = 'steps'

const K_HIDDEN = 'hidden'
const K_USER_TPLS = 'userTemplates'
const K_ROUTING = 'routing'
/** 项目/群聊 big boxes (ComfyUI-style group frame): name, rect, kind, bound project. */
const K_FRAMES = 'frames'
/** Board file the full-page canvas opens. It is only the entry: layout/edges live in this
 *  worker's storage, keyed by `boardId`. The filename doubles as the tab title (Orca shows the
 *  file name on the editor tab), so boards are named friendly: 无限画布.agentcanvas,
 *  模板-代码审查.agentcanvas, … */
const BOARD_EXT = '.agentcanvas'
const BOARD_NAME = `无限画布${BOARD_EXT}`
const MAIN_BOARD_ID = 'main'
/** Storage key of the boardId → fileName registry (shared across worker sessions). */
const K_BOARDS = 'boards'
/** Storage key of the node id → template id registry, for template-board node filtering. */
const K_NODE_TEMPLATES = 'nodeTemplates'
/** 被删除的内置模板 id（内置模板不可真删，删除=从列表隐藏；全局键，不分画布）。 */
const K_HIDDEN_TPLS = 'hiddenTemplates'
/** 绑定表：只有绑定过的 Orca 节点才出现在画布上。'canvas:<id>'=画布创建的（自动绑定），
 *  '<id>'=从 Orca 侧「接入」的。来源是 Orca 的节点没绑定 → 不上画布（需求：双向隔离）。 */
const K_BINDINGS = 'nodeBindings'
/** Board file content: the boardId rides in the file itself so the editor frame (which cannot
 *  see its own file path) can read it back through orca.document and ask for its own board. */
function boardFileText(boardId: string): string {
  return JSON.stringify({ kind: 'orca-agent-canvas-board', version: 1, boardId }) + '\n'
}

// Templates (doc §3): preset bot roles. Drop-in prefills the create form and carries a
// checklist the person ticks as work proceeds — never a fake progress bar (doc §9).
const TEMPLATES: CanvasTemplate[] = [
  { id: 'pr-review', kind: 'builtin', name: '代码审查', purpose: '审查指定分支/PR 的改动，按严重度列出问题与建议', steps: ['拉取目标改动', '静态检查与测试', '逐条给出问题与建议', '输出审查报告'] },
  { id: 'bug-hunt', kind: 'builtin', name: '缺陷排查', purpose: '复现并定位缺陷，给出根因与修复方案', steps: ['复现路径', '定位根因', '最小修复', '回归验证'] },
  { id: 'dep-upgrade', kind: 'builtin', name: '依赖升级', purpose: '升级依赖并保证构建与测试通过', steps: ['列出现存依赖差距', '逐项升级', '跑测试', '汇总变更与风险'] },
  { id: 'security-check', kind: 'builtin', name: '安全检查', purpose: '扫描依赖与代码中的安全风险，给出修复建议', steps: ['依赖漏洞扫描', '高危模式扫描', '配置检查', '给出修复优先级'] },
]

export type Deps = {
  /** Every mutating CLI call goes through here so tests never touch the real Orca. */
  run: <T>(args: string[], timeoutMs?: number) => Promise<CliResult<T>>
  /** The update channel's only network call; tests swap it so nothing leaves the process. */
  fetchJson: (url: string, timeoutMs?: number) => Promise<unknown>
  /** This install's own version + repository (from the manifest beside the worker code). */
  ownManifest: () => Promise<OwnManifest | null>
  worktreePs: () => Promise<PsWorktree[] | null>
  botList: () => Promise<BotRow[] | null>
  hostList: () => Promise<HostRow[] | null>
  automations: () => Promise<AutomationRow[] | null>
  pendingGates: () => Promise<GateRow[]>
  agentsInstalled: () => Promise<string[]>
  projects: () => Promise<{ id: string; name: string }[]>
}

// Tests swap these; Orca always uses the real ones. `resetCaches` keeps module-level caches
// from leaking between tests; `waitGuiChain` waits for the background official-dialog chain.
export const testHooks: { deps: Deps; resetCaches: () => void; waitGuiChain: () => Promise<void>; setBotAvatars: (map: Record<string, string>) => void } = {
  deps: realDeps(),
  resetCaches: () => { botAvatarMap = {}; botAvatarJson = ''; guiWarmPlus = null },
  waitGuiChain: guiChainIdle,
  setBotAvatars: (map) => { botAvatarMap = map },
}

/** Orca sidebars this plugin hid for canvas fullscreen and has not restored yet. Module-level
 *  so `deactivate` can undo them even if the panel vanished first. */
let hiddenChrome: string[] = []
let workerApi: OrcaWorkerApi | null = null

// ---- 官方「新建 bot」窗口：只借控件，不借用户的鼠标键盘 ----
// 宿主没有建 bot 的编程接口（HostMethods/commands.run 白名单、深链、CLI 全部实查无此口；CLI
// 原文甚至写明 "A bot can't create a bot"，`--offer` 又硬要 bot 会话身份 callerSessionId，插件
// 进程拿不到）。唯一通道是 Orca 自身的无障碍树自动化（`orca computer`）。权责就切在这里：
// 画布只做「把官方窗口拉出来」（带名字的创建再顺手把名称/职责写进控件），机器、智能体、以及
// 最后那下「创建」全部归官方窗口——所以表单里连名称/职责/机器/Agent 都不再让用户填第二遍。
//
// 实测（1.4.x 本机，前台是记事本、Orca 在后台时逐步取证）这条链只用控件自带的模式就够了：
//   ＋ 钮的 Expand 辅助动作 → 菜单项的 Invoke → 名称/身份的 SetValue，全部 ok:true。
// 反过来，两个会"接管鼠标键盘"的东西一个都不许用：
//   · `--restore-window`——Orca 自己的帮助写着"takes over the user's screen"；
//   · `type-text`——往当前焦点敲字，焦点在用户手里时就是往别处打字。
// 取证结果：全程 GetCursorPos 读数一次没变（指针不动），不产生任何键盘输入；唯一的可见副作用
// 是 Orca 窗口被抬到前台（弹出菜单需要窗口可用，UIA 层绕不过去）——那正是用户要的"直接跳出来"，
// 和 computer use 那种"鼠标自己动起来替你点"是两回事。「创建」永远留给人亲手按；连窗口都开不成
// 时按 Escape 收场（实测它直接关掉这个对话框，而对话框自己的「关闭」钮会连带触发整窗关闭确认）。
// 耗时：全树遍历是大头（实测 2.5~5s，--query/--max-elements/--window-index 都省不掉，成本在
// UIA 遍历不在文本）。所以 ＋ 钮的索引攒成进程内热缓存（见 guiWarmPlus）：冷路读一次全树把索引
// 记下（3 次调用 ≈4~6s），热路改用 0.27s 的定向读验身 + Expand + 点（实测 ≈2s），验身不过就回退
// 冷路重读——慢但绝不拿没验过的索引点。每个动作的响应都自带快照，索引就地可用；带名字的创建再
// 补两次 SetValue（≈ +1.5s）。

/** 控件标签的多语言候选：优先从 Orca 自带语言包现读（升级也不脱钩），失败退回内置三语。
 *  createMenu=侧边栏 ＋ 钮；menu=菜单里的「新建 bot」项；dialog=对话框标题；
 *  fieldName/fieldIdentity=表单两个输入框的标签。 */
type GuiLabels = { createMenu: string[]; menu: string[]; dialog: string[]; fieldName: string[]; fieldIdentity: string[] }
const GUI_FALLBACK_LABELS: GuiLabels = {
  createMenu: ['新建 bot、群聊或文件夹', '新增 bot、群組聊天或資料夾', 'New bot, group chat or folder'],
  menu: ['新建 bot', '新 bot', 'New bot'],
  dialog: ['新建 bot', '新 bot', 'New bot'],
  fieldName: ['名称', '名稱', 'Name'],
  fieldIdentity: ['身份', '身分', 'Identity'],
}
const GUI_LOCALE_PATHS = [
  join('resources', 'app.asar.unpacked', 'out', 'main', 'chunks'),
  join('resources', 'app.asar.unpacked', 'out', 'renderer', 'assets'),
]
function guiLabelCandidates(): GuiLabels {
  if (guiLabelsCache) return guiLabelsCache
  const out: GuiLabels = { createMenu: [], menu: [], dialog: [], fieldName: [], fieldIdentity: [] }
  const push = (arr: string[], v: unknown) => {
    if (typeof v === 'string' && v.trim() && !arr.includes(v)) arr.push(v)
  }
  const root = process.execPath ? dirname(process.execPath) : ''
  if (!root) return (guiLabelsCache = GUI_FALLBACK_LABELS)
  for (const dir of GUI_LOCALE_PATHS) {
    let names: string[] = []
    try {
      names = readdirSync(join(root, dir)).filter((n) => n.endsWith('.json'))
    } catch {
      continue
    }
    for (const name of names) {
      let j: unknown
      try {
        j = JSON.parse(readFileSync(join(root, dir, name), 'utf8'))
      } catch {
        continue
      }
      const bots = (j as { bots?: Record<string, Record<string, unknown>> })?.bots
      if (!bots?.new) continue
      push(out.createMenu, bots.folders?.createMenu)
      push(out.menu, bots.section?.newBot)
      push(out.dialog, bots.new?.title)
      push(out.fieldName, bots.new?.name)
      push(out.fieldIdentity, bots.new?.purposeLabel)
    }
  }
  const merged = { ...GUI_FALLBACK_LABELS }
  for (const key of Object.keys(out) as (keyof GuiLabels)[]) {
    merged[key] = [...out[key], ...GUI_FALLBACK_LABELS[key]]
  }
  guiLabelsCache = merged
  return merged
}
let guiLabelsCache: GuiLabels | null = null

/** `orca computer get-app-state` 的无障碍树一行：`  41 按钮 名称…, Secondary Actions: …`。
 *  找「角色 + 标签」精确结尾的行（标签后只允许紧跟 `,`/`（` 或行尾），避免把
 *  「新建 bot、群聊或文件夹」的 ＋ 钮当成「新建 bot」菜单项。角色词用于区分
 *  菜单项/对话框标题/同名文本。 */
function guiLineIdx(tree: string, labels: string[], roleWords?: string[]): number | null {
  for (const label of labels) {
    for (const line of tree.split('\n')) {
      const m = line.match(/^\s*(\d+)\s+(.+)$/)
      if (!m || !m[2].includes(label)) continue
      const i = m[2].indexOf(label)
      const role = m[2].slice(0, i).trim().toLowerCase()
      const after = m[2].slice(i + label.length)
      if (after && !/^[,，（(]/.test(after)) continue
      if (roleWords && !roleWords.some((w) => role.includes(w))) continue
      return Number(m[1])
    }
  }
  return null
}

/** 官方窗口链的 `--session` 命名空间**固定一个、且跨重启恒定**：`--element-index` 解析的
 *  是该命名空间在 **Orca 宿主侧**缓存的 UIA 元素（实测：新命名空间直接报
 *  "needs a get-app-state snapshot of this app/window first"；而换一个 CLI 进程、同命名
 *  空间，0.30s 定向读照样命中——快照活在宿主里，不随 worker/CLI 进程死）。命名空间恒定
 *  + 索引写进 storage（guiPlusIdx），worker 重启后第一次开窗也走热路（0.1.91 之前重启
 *  必然冷一次）。索引会随界面重排漂移，所以热路动手前必做一次 0.27s 定向读验明标签，
 *  对不上就回退全树冷路——绝不拿没验过的索引点。 */
const GUI_SID = 'cnxl-agent-canvas-gui'
/** ＋ 钮索引的热缓存（内存镜像；storage 里的 guiPlusIdx 是它的持久体，见上）。 */
let guiWarmPlus: number | null = null
/** 从 storage 复活热缓存（只在 GUI 操作真要用的时候、且内存里还没有时读一次；不放
 *  ensureLoaded——那里每次刷新都会跑，会把上一个 worker 会话存的索引漏进下一个会话）。
 *  GUI_SID 恒定 → 宿主侧的 UIA 快照跨 worker 重启仍可定向读（实测 0.30s 命中），
 *  所以插件重启/更新后的第一次开窗也不用冷读。 */
async function restoreGuiPlus(): Promise<void> {
  if (guiWarmPlus != null) return
  try {
    const warm = await workerApi?.storage.get('guiPlusIdx')
    if (typeof warm === 'number' && Number.isInteger(warm) && warm >= 0) guiWarmPlus = warm
  } catch { /* 读不到就走冷路 */ }
}
/** 索引落盘（全局键，不进板的命名空间——它是界面坐标不是画布数据）。失败无所谓：
 *  丢了只退回"worker 启动后第一次冷路"，不影响正确性。 */
async function saveGuiPlus(idx: number): Promise<void> {
  guiWarmPlus = idx
  try {
    await workerApi?.storage.set('guiPlusIdx', idx)
  } catch { /* 尽力而为 */ }
}
/** 定向读一个缓存元素（实测 0.26~0.32s，对比全树 2.5~3.5s）。索引已失效、命名空间没
 *  有快照、或 ＋ 被模态窗挡住时返回 null——热路把它当"缓存不可信"的信号用。 */
async function guiReadElement(index: number): Promise<string | null> {
  const { err, tree } = await guiRun(['computer', 'get-app-state', '--app', 'Orca', '--session', GUI_SID, '--element-index', String(index), '--no-screenshot'], 8_000)
  return err || !tree ? null : tree
}

/** 跑一次 `orca computer` 动作。返回失败原因（null=成功）与响应自带的界面快照——实测每个
 *  动作都回自己的 treeText，索引就地可用，所以顺利路径一次快照都不多取。 */
async function guiRun(args: string[], timeoutMs = 20_000): Promise<{ err: string | null; tree: string | null }> {
  const r = await testHooks.deps.run<{ snapshot?: { treeText?: string } }>(args, timeoutMs)
  if (!r.ok) return { err: r.message || r.code, tree: null }
  const text = r.result?.snapshot?.treeText ?? ''
  return { err: null, tree: text && !text.includes('No change detected') ? text : null }
}

/** 只在"动作响应里没等到目标控件"时兜底轮询（同一 sid，界面没变会命中 "No change"）。 */
async function guiPollIdx(sid: string, labels: string[], roleWords: string[] | undefined, timeoutMs: number): Promise<number | null> {
  const until = Date.now() + timeoutMs
  for (;;) {
    const { tree } = await guiRun(['computer', 'get-app-state', '--app', 'Orca', '--session', sid, '--max-elements', '6000', '--no-screenshot'], 30_000)
    if (tree) {
      const idx = guiLineIdx(tree, labels, roleWords)
      if (idx != null) return idx
    }
    if (Date.now() >= until) return null
    await new Promise((r) => setTimeout(r, 400))
  }
}

/** 关掉已确认开着的官方对话框：实测 Escape 直接关掉它；它的「关闭」按钮反而连带触发整窗
 *  关闭确认，所以永远不去点。只在"对话框确实在屏幕上"时按——Escape 落到的是应用当前焦点，
 *  窗口没开时它会落到主窗口（画布整页模式的 Esc＝退出全屏），那是凭空添乱。 */
async function guiEscape(sid: string): Promise<void> {
  await guiRun(['computer', 'press-key', '--app', 'Orca', '--session', sid, '--key', 'Escape', '--no-screenshot'])
}

/** 后台预热身：新建卡一打开（canvas.catalog 被调用）就把 ＋ 索引读出来存好——用户挑
 *  Bot/挪鼠标的这几秒足够读完，点「创建全新 Bot」时直接热路。只读树不动任何控件，
 *  排队走 queueGui：用户手快时创建链排在预读后面，总耗时=预读+Expand+点，不比冷路慢。 */
function guiPrime(): void {
  void queueGui(async () => {
    await restoreGuiPlus()
    if (guiWarmPlus != null) return
    const L = guiLabelCandidates()
    const { err, tree } = await guiRun(['computer', 'get-app-state', '--app', 'Orca', '--session', GUI_SID, '--max-elements', '6000', '--no-screenshot'], 30_000)
    if (err || !tree) return
    const plus = guiLineIdx(tree, L.createMenu)
    if (plus != null && guiLineIdx(tree, L.dialog, ['对话框', 'dialog']) == null) await saveGuiPlus(plus)
  }).catch(() => undefined)
}

/** 拉起官方「新建 bot」窗口，到此为止：名称/职责/机器/智能体/「创建」全归官方窗口。
 *  只用控件自带的 Expand/Invoke 模式，绝不带 `--restore-window`、绝不用 `type-text`
 *  （见模块顶部取证的两个"绝不"）。
 *  冷路（首次/缓存失效）：取树 → Expand ＋ → 点菜单项，3 次调用（实测 3.4~5.0+0.8+0.9）。
 *  热路（＋ 索引已攒热，见 guiWarmPlus）：定向读验身 → Expand → 点菜单项，实测
 *  0.25+0.75+0.85 ≈ 2.0s——全树遍历（实测 2.5~5s、占大头、--query/--max-elements/
 *  --window-index 都省不掉）整个跳过；验身失败自动落回冷路，慢但永远不拿没验过的索引点。
 *  带名字时（复制节点/模板/流程成员）再补两次 SetValue，索引来自点菜单项的响应快照。 */
async function openOfficialBotDialog(name: string, purpose: string): Promise<{ ok: true } | { ok: false; reason: string }> {
  const L = guiLabelCandidates()
  const fail = (reason: string) => ({ ok: false as const, reason })
  const sid = GUI_SID
  await restoreGuiPlus()
  let plus: number | null = null
  if (guiWarmPlus != null) {
    // 热路验身（实测 4/4 轮开合后索引仍在、标签仍对）：定向读回的元素子树里没有 ＋ 的
    // 标签就作废。模态窗挡路时 ＋ 读不出内容，同样落到这里 → 回退冷路去报"已开着窗口"。
    const hot = await guiReadElement(guiWarmPlus)
    if (hot && L.createMenu.some((label) => hot.includes(label))) plus = guiWarmPlus
    else guiWarmPlus = null
  }
  if (plus == null) {
    const first = await guiRun(['computer', 'get-app-state', '--app', 'Orca', '--session', sid, '--max-elements', '6000', '--no-screenshot'], 30_000)
    if (first.err || first.tree == null) return fail('无法读取 Orca 界面（computer 自动化不可用）')
    if (guiLineIdx(first.tree, L.dialog, ['对话框', 'dialog']) != null) return fail('Orca 已经开着一个「新建 bot」窗口：先完成或关闭它再试')
    plus = guiLineIdx(first.tree, L.createMenu)
    if (plus == null) return fail('没找到侧边栏 Bots 区的「新建 bot」按钮（侧边栏可能被折叠）')
    await saveGuiPlus(plus)
  }
  // ＋ 是 ExpandCollapse 控件：走它自带的 Expand 辅助动作开菜单（实测有效）。
  const expanded = await guiRun(['computer', 'perform-secondary-action', '--app', 'Orca', '--session', sid, '--element-index', String(plus), '--action', 'Expand', '--no-screenshot'])
  if (expanded.err) {
    if (guiWarmPlus != null) {
      // 热索引过了验身却在 Expand 上翻车（界面刚好在动的窗口期）：作废缓存、重读一次树
      // 再走一遍，用户只多等一次读，不必失败重试。
      guiWarmPlus = null
      const first = await guiRun(['computer', 'get-app-state', '--app', 'Orca', '--session', sid, '--max-elements', '6000', '--no-screenshot'], 30_000)
      plus = first.err || !first.tree ? null : guiLineIdx(first.tree, L.createMenu)
      if (plus == null) return fail(`展开「新建 bot」菜单失败：${expanded.err}`)
      await saveGuiPlus(plus)
      const retry = await guiRun(['computer', 'perform-secondary-action', '--app', 'Orca', '--session', sid, '--element-index', String(plus), '--action', 'Expand', '--no-screenshot'])
      if (retry.err) return fail(`展开「新建 bot」菜单失败：${retry.err}`)
      return openMenuAndFill(sid, L, retry, name, purpose)
    }
    return fail(`展开「新建 bot」菜单失败：${expanded.err}`)
  }
  return openMenuAndFill(sid, L, expanded, name, purpose)
}

/** ＋ 已展开之后：点「新建 bot」菜单项，然后（仅带名字的创建）预填名称/职责。 */
async function openMenuAndFill(
  sid: string,
  L: GuiLabels,
  expanded: { err: string | null; tree: string | null },
  name: string,
  purpose: string
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const fail = (reason: string) => ({ ok: false as const, reason })
  const menu = guiLineIdx(expanded.tree ?? '', L.menu, ['菜单项', '菜单', 'menu']) ?? (await guiPollIdx(sid, L.menu, ['菜单项', '菜单', 'menu'], 4000))
  if (menu == null) return fail('「新建 bot」菜单没有弹出（可能被其他窗口打断）')
  const opened = await guiRun(['computer', 'click', '--app', 'Orca', '--session', sid, '--element-index', String(menu), '--no-screenshot'])
  if (opened.err) return fail(`点击「新建 bot」菜单项失败：${opened.err}`)
  if (!name) return { ok: true } // 盲开：窗口里有什么就是什么，一次 SetValue 都不发
  const nameIdx = guiLineIdx(opened.tree ?? '', L.fieldName, ['编辑', 'edit', 'text']) ?? (await guiPollIdx(sid, L.fieldName, ['编辑', 'edit', 'text'], 6000))
  if (nameIdx == null) return fail('官方「新建 bot」窗口没有出现')
  const filled = await guiRun(['computer', 'set-value', '--app', 'Orca', '--session', sid, '--element-index', String(nameIdx), '--value', name, '--no-screenshot'])
  if (filled.err) {
    // 到这一步窗口确实在屏幕上：按 Escape 收掉它，别留一个名字都填不进的空窗口给用户。
    await guiEscape(sid)
    return fail(`名称预填失败：${filled.err}`)
  }
  if (purpose) {
    // 职责框的索引优先用写名称那次响应的快照，退回首屏快照；写不进去只是少预填一项
    //（人在窗口里自己写），不值得为此撤掉已开好的窗口。
    const idIdx = guiLineIdx(filled.tree ?? '', L.fieldIdentity, ['编辑', 'edit', 'text']) ?? guiLineIdx(opened.tree ?? '', L.fieldIdentity, ['编辑', 'edit', 'text'])
    if (idIdx != null) await guiRun(['computer', 'set-value', '--app', 'Orca', '--session', sid, '--element-index', String(idIdx), '--value', purpose, '--no-screenshot'])
  }
  return { ok: true }
}

/** 官方对话框链串行执行（同板连点/流程整组放下时防两次自动化互相踩）。 */
let guiChain: Promise<unknown> = Promise.resolve()
let guiPending = 0
function queueGui<T>(fn: () => Promise<T>): Promise<T> {
  const run = guiChain.then(fn, fn)
  guiChain = run.then(
    () => undefined,
    () => undefined
  )
  guiPending++
  void run.then(
    () => guiPending--,
    () => guiPending--
  )
  return run
}
async function guiChainIdle(): Promise<void> {
  while (guiPending > 0) await new Promise((r) => setTimeout(r, 50))
}

/** 待创建 bot 的看守：官方窗口里出现同名 bot 就重建画布（build 负责迁移绑定/布局）。
 *  2s 一轮（一轮只花一次 `bot list`，实测 0.13s）：人从点「创建」到看见节点的等待
 *  由 ≤5s 压到 ≤2s。main() 装填 tick 回调（它要读 main 作用域的 store/refresh）；deactivate 撤表。 */
let pendingTimer: CanvasInterval | null = null
let pendingWatcherTick: (() => Promise<boolean>) | null = null
function ensurePendingWatcher(): void {
  if (pendingTimer) return
  pendingTimer = setInterval(() => {
    void (async () => {
      if (!(await pendingWatcherTick?.())) return
      clearInterval(pendingTimer)
      pendingTimer = null
    })().catch(() => undefined)
  }, 2_000)
  pendingTimer.unref?.()
}

function realDeps(): Deps {
  const cliOff = () => process.env.ORCA_CANVAS_DISABLE_CLI === '1'
  return {
    run: <T,>(args: string[], timeoutMs?: number) => orcaCli<T>(args, timeoutMs),
    ownManifest: () => {
      ownManifestCache ??= findOwnManifest()
      return ownManifestCache
    },
    fetchJson: async (url: string, timeoutMs = 8_000) => {
      try {
        const res = await fetch(url, {
          headers: { accept: 'application/vnd.github+json', 'user-agent': 'orca-agent-canvas' },
          signal: AbortSignal.timeout(timeoutMs),
        })
        return res.ok ? await res.json() : null
      } catch {
        return null
      }
    },
    worktreePs: async () => {
      if (cliOff()) return []
      const r = await testHooks.deps.run<{ worktrees?: PsWorktree[] }>(['worktree', 'ps'], 20_000)
      return r.ok ? (r.result.worktrees ?? []) : null
    },
    botList: async () => {
      if (cliOff()) return []
      const r = await testHooks.deps.run<{ bots?: BotRow[] }>(['bot', 'list'], 20_000)
      return r.ok ? (r.result.bots ?? []) : null
    },
    hostList: async () => {
      if (cliOff()) return []
      const r = await testHooks.deps.run<{ hosts?: HostRow[] }>(['host', 'list'], 10_000)
      return r.ok ? (r.result.hosts ?? []) : null
    },
    automations: async () => {
      if (cliOff()) return []
      // 宿主原生通道（进程内，免 spawn CLI ~160ms）；worker 尚未挂载时才退回 CLI。
      if (workerApi) {
        try {
          const r = await workerApi.host.call('automation.list')
          return (r.automations ?? []) as unknown as AutomationRow[]
        } catch {
          /* older Orca (host API <1.8): fall through to the CLI */
        }
      }
      const r = await testHooks.deps.run<{ automations?: AutomationRow[] }>(['automations', 'list'], 10_000)
      return r.ok ? (r.result.automations ?? []) : null
    },
    pendingGates: async () => {
      if (cliOff()) return []
      const runs = await testHooks.deps.run<{ runs?: { id: string }[] }>(['orchestration', 'run-list', '--limit', '12'], 10_000)
      if (!runs.ok) return []
      // 每次 CLI 都要拉起一个 Orca 运行时连接（~150ms）：逐个 run 串行 gate-list
      // 会累计到秒级，直接 Promise.all 并发掉。
      const perRun = await Promise.all((runs.result.runs ?? []).map(async (run) => {
        const g = await testHooks.deps.run<{ gates?: GateRow[] }>(['orchestration', 'gate-list', '--run', run.id], 8_000)
        return g.ok ? (g.result.gates ?? []).map((gate) => ({ ...gate, runId: run.id })) : []
      }))
      const seen = new Set<string>()
      const gates: GateRow[] = []
      for (const list of perRun) {
        for (const gate of list) {
          if ((gate.status ?? 'pending') !== 'pending' || seen.has(gate.id)) continue
          seen.add(gate.id)
          gates.push(gate)
        }
      }
      return gates
    },
    // 实测 529ms：装/卸 Agent 是分钟级的事，而每次打开新建表单都要它。缓存 60 秒
    // （比一次会话短，新装的 Agent 下一分钟照常出现，Orca 的"实时"规则不受影响）。
    agentsInstalled: async () => {
      if (cliOff()) return []
      if (agentsCache && Date.now() - agentsCache.at < 60_000) return agentsCache.ids
      const r = await testHooks.deps.run<{ agents?: { id: string }[] }>(['agent', 'installed'], 10_000)
      if (!r.ok) return agentsCache?.ids ?? []
      agentsCache = { at: Date.now(), ids: (r.result.agents ?? []).map((a) => a.id) }
      return agentsCache.ids
    },
    projects: async () => {
      if (cliOff()) return []
      // 必须走 CLI：host project.list 回裸 uuid，而 `orca worktree create --project`
      // 只认 project list 的 `github:`/`repo:` 前缀 id（实测裸 uuid 报 no ready setup），
      // 换通道会让创建表单选了项目也建不出工作区。
      const r = await testHooks.deps.run<{ projects?: { id: string; displayName?: string; name?: string; hidden?: boolean }[] }>(['project', 'list'], 10_000)
      if (!r.ok) return []
      return (r.result.projects ?? [])
        .filter((p) => !p.hidden)
        .map((p) => ({ id: p.id, name: p.displayName ?? p.name ?? p.id }))
    },
  }
}

/** Orca's storage, posts and request answers are strict JSON: drop undefined-valued keys. */
function jsonSafe<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

/** Own manifest, read once: the update channel needs the installed version plus which repository
 *  to ask, and both come from the folder this worker was loaded from (it never moves at runtime). */
type OwnManifest = { version: string; tagsApi: string; releasesPage: string }
let ownManifestCache: Promise<OwnManifest | null> | undefined

async function findOwnManifest(): Promise<OwnManifest | null> {
  for (let dir = dirname(fileURLToPath(import.meta.url)); ; dir = dirname(dir)) {
    try {
      const raw = JSON.parse(await readFile(`${dir}/orca-plugin.json`, 'utf8')) as { version?: unknown; repository?: unknown }
      const version = typeof raw.version === 'string' ? raw.version : ''
      const repo = /^https?:\/\/github\.com\/([^/]+\/[^/#?]+?)(?:\.git)?(?:[/?#].*)?$/i.exec(String(raw.repository ?? ''))?.[1]
      if (version && repo) {
        return { version, tagsApi: `https://api.github.com/repos/${repo}/tags`, releasesPage: `https://github.com/${repo}/releases` }
      }
      return null
    } catch {
      if (dirname(dir) === dir) return null
    }
  }
}

/** Numeric semver order over `x.y.z` strings; negative when a < b. */
function compareSemver(a: string, b: string): number {
  const x = a.split('.').map(Number)
  const y = b.split('.').map(Number)
  for (let i = 0; i < 3; i++) {
    if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) - (y[i] ?? 0)
  }
  return 0
}

function errorMessage(error: unknown): string {
  if (typeof error === 'object' && error !== null && 'message' in error && typeof error.message === 'string') return error.message
  return String(error)
}

async function loadLayout(orca: OrcaWorkerApi, key: string): Promise<LayoutMap> {
  const v = await orca.storage.get(key)
  return v && typeof v === 'object' ? (v as LayoutMap) : {}
}
async function loadCustomEdges(orca: OrcaWorkerApi, key: string): Promise<CanvasEdge[]> {
  const v = await orca.storage.get(key)
  return Array.isArray(v) ? (v as CanvasEdge[]) : []
}
async function loadGroups(orca: OrcaWorkerApi, key: string): Promise<CanvasGroup[]> {
  const v = await orca.storage.get(key)
  return Array.isArray(v) ? (v as CanvasGroup[]) : []
}
async function loadPendingBots(orca: OrcaWorkerApi, key: string): Promise<PendingBot[]> {
  const v = await orca.storage.get(key)
  // 带名字的（name）与盲开的（seen 基线）都是合法意图；其余（旧代发的残渣）丢弃。
  return Array.isArray(v) ? (v as PendingBot[]).filter((p) => typeof p?.key === 'string' && (typeof p?.name === 'string' || Array.isArray(p?.seen))) : []
}
async function loadAudit(orca: OrcaWorkerApi, key: string): Promise<AuditEntry[]> {
  const v = await orca.storage.get(key)
  return Array.isArray(v) ? (v as AuditEntry[]) : []
}
async function loadFlows(orca: OrcaWorkerApi, key: string): Promise<CanvasTemplate[]> {
  const v = await orca.storage.get(key)
  return Array.isArray(v) ? (v as CanvasTemplate[]) : []
}
async function loadRecord<T>(orca: OrcaWorkerApi, key: string): Promise<Record<string, T>> {
  const v = await orca.storage.get(key)
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, T>) : {}
}
async function loadArray<T>(orca: OrcaWorkerApi, key: string): Promise<T[]> {
  const v = await orca.storage.get(key)
  return Array.isArray(v) ? (v as T[]) : []
}

/** Chinese one-liner the node shows as its body text. Built only from real fields, so the
 *  canvas reads in the person's language instead of echoing an English agent line (需求 4). */
function zhDetail(node: {
  state: string
  agent?: string | null
  host: string
  todoCount: number
  nextWakeAt?: number | null
  terminalCount?: number
  links?: string[]
  taskTitle?: string | null
}): string {
  const STATE_ZH: Record<string, string> = {
    idle: '空闲：已创建，暂无运行中的任务',
    running: '运行中：Agent 正在执行',
    waiting: '等待外部：等依赖或外部事件，不需要你',
    attention: '需要你处理：有待确认事项',
    failed: '失败：需要重跑或修复',
    done: '已完成：任务成功收尾',
    offline: '失联：所在机器当前不可达',
  }
  const parts = [STATE_ZH[node.state] ?? node.state]
  if (node.agent) parts.push(`Agent ${node.agent}`)
  if (node.host && node.host !== 'local') parts.push(`机器 ${node.host}`)
  if (node.todoCount > 0) parts.push(`${node.todoCount} 项待办`)
  if (node.terminalCount) parts.push(`${node.terminalCount} 个终端`)
  if (node.links?.length) parts.push(`${node.links.length} 个产物链接`)
  if (node.nextWakeAt) parts.push(`下次唤醒 ${new Date(node.nextWakeAt).toLocaleString('zh-CN')}`)
  if (node.taskTitle) parts.push(`任务：${node.taskTitle}`)
  return parts.join(' · ')
}

/** Locate Orca's renderer AgentIcon chunk: unpacked files sit beside app.asar, so read those
 *  directly (asar offsets are meaningless for unpacked entries). */
async function readOrcaIconChunk(): Promise<string | null> {
  const localAppData = process.env.LOCALAPPDATA
  if (!localAppData || process.platform !== 'win32') return null
  const dir = `${localAppData}\\Programs\\orca\\resources\\app.asar.unpacked\\out\\renderer\\assets`
  try {
    const names = (await readdir(dir)) ?? []
    const name = names.find((n: string) => /^AgentIcon-.*\.js$/.test(n))
    if (name) return await readFile(`${dir}\\${name}`, 'utf8')
  } catch {
    /* missing: fall through */
  }
  return null
}

/** Extract the official agent icon SVG paths from Orca's renderer chunk. Returns agent→svg markup.
 *  Used as the sync source when Orca updates; failures fall back to the bundled snapshot. */
async function syncOrcaIcons(): Promise<Record<string, string> | null> {
  const chunk = await readOrcaIconChunk().catch(() => null)
  if (!chunk) return null
  const paths = new Map<string, string>()
  const re = /function ([A-Za-z_$]+)\(e\)\{/g
  let m: RegExpExecArray | null
  while ((m = re.exec(chunk)) !== null) {
    const seg = chunk.slice(m.index, m.index + 2600)
    const d = /d:`([^`]+)`/.exec(seg)?.[1]
    const vb = /viewBox:`([^`]+)`/.exec(seg)?.[1]
    if (d && vb) paths.set(m[1], d)
  }
  const branch = (name: string): string | undefined => {
    const re2 = new RegExp(`n===\`${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\`[^{]*\\{let e;return [^{}]*?jsx\\(([A-Za-z_$]+),`)
    const hit = re2.exec(chunk)
    return hit ? paths.get(hit[1]) : undefined
  }
  const out: Record<string, string> = {}
  const claude = branch('claude')
  if (claude) out.claude = `<svg viewBox="0 0 24 24" fill="#D97757" aria-hidden="true"><path d="${claude}"/></svg>`
  const codex = branch('codex')
  if (codex) out.codex = `<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="${codex}"/></svg>`
  const omp = paths.get('m')
  if (omp) out.omp = `<svg viewBox="0 0 64 64" aria-hidden="true"><defs><linearGradient id="ompIconGrad" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="oklch(0.7 0.24 340)"/><stop offset=".5" stop-color="oklch(0.62 0.21 295)"/><stop offset="1" stop-color="oklch(0.81 0.14 200)"/></linearGradient></defs><path fill="url(#ompIconGrad)" d="${omp}"/></svg>`
  // pi 有两条 path（evenodd 外框 + 内块），单独抓 function p 的两个 d。
  const piSeg = chunk.slice(chunk.indexOf('function p(e){'), chunk.indexOf('function p(e){') + 1500)
  const piPaths = [...piSeg.matchAll(/d:`([^`]+)`/g)].map((x) => x[1])
  if (piPaths[0]) {
    out.pi =
      `<svg viewBox="0 0 800 800" fill="currentColor" aria-hidden="true">` +
      `<path fill-rule="evenodd" d="${piPaths[0]}"/>` +
      (piPaths[1] ? `<path d="${piPaths[1]}"/>` : '') +
      `</svg>`
  }
  // openclaw/dsh/zcode 没有 SVG 路径，Orca 用内嵌 PNG data URI；照抄进 storage。
  const pngRe = /([a-z-]+):`data:image\/png;base64,([^`]+)`/g
  let pm: RegExpExecArray | null
  while ((pm = pngRe.exec(chunk)) !== null) {
    if (['openclaw', 'dsh', 'zcode'].includes(pm[1])) out[pm[1]] = `data:image/png;base64,${pm[2]}`
  }
  return Object.keys(out).length > 0 ? out : null
}

/** Keep the panel's icon store synced with the installed Orca: when the renderer chunk changes
 *  (Orca update), re-read the official icon paths and overwrite storage. Failure keeps the last. */
async function syncIconsToStorage(): Promise<void> {
  try {
    const icons = await syncOrcaIcons()
    if (!icons) return
    await workerApi?.storage.set(K_MODEL_ICONS, icons)
  } catch {
    /* icon sync is best-effort: the bundled snapshot stays usable */
  }
}

/** Sync the official bot mascot webp set (bot-mascots/<KEY>.webp) into storage, keyed by mascot
 *  key (A1…T1). Orca keeps them unpacked beside app.asar; base64 rides in storage for the panel. */
async function syncBotMascots(): Promise<void> {
  try {
    const localAppData = process.env.LOCALAPPDATA
    if (!localAppData || process.platform !== 'win32') return
    const dir = `${localAppData}\\Programs\\orca\\resources\\app.asar.unpacked\\out\\renderer\\assets`
    const names = (await readdir(dir)) ?? []
    const out: Record<string, string> = {}
    for (const key of ['A1', 'B1', 'D1', 'E1', 'F1', 'G1', 'H1', 'H2', 'I1', 'J1', 'K2', 'L2', 'M1', 'N1', 'O1', 'P3', 'Q1', 'R3', 'S2', 'T1']) {
      const hit = names.find((n: string) => n.startsWith(`${key}-`) && !n.includes('cut') && !n.includes('rim') && !n.includes('large'))
      if (!hit) continue
      const bytes = await readFile(`${dir}\\${hit}`)
      out[key] = bytes.toString('base64')
    }
    if (Object.keys(out).length > 0) await workerApi?.storage.set(K_BOT_MASCOTS, out)
  } catch {
    /* best-effort: the bundled snapshot stays usable */
  }
}

/** Read every bot's avatar field straight from ~/.orca/bots/<name>/bot.json (the folder name
 *  may differ from the bot's display name; bot.json's own `name` wins). Keeps the in-memory
 *  botAvatarMap fresh for build(); pushes to storage only on actual change — an unconditional
 *  write every 30s used to re-trigger onDidChange → a full scene rebuild while idle. */
async function syncBotAvatars(): Promise<void> {
  try {
    const home = process.env.USERPROFILE ?? process.env.HOME ?? ''
    if (!home) return
    const dir = `${home}\\.orca\\bots`
    const names = (await readdir(dir)) ?? []
    const out: Record<string, string> = {}
    for (const name of names) {
      try {
        const parsed = JSON.parse(await readFile(`${dir}\\${name}\\bot.json`, 'utf8')) as { name?: unknown; avatar?: unknown }
        const avatar = typeof parsed.avatar === 'string' ? parsed.avatar : ''
        // Key by BOTH the folder name (= `orca bot list` name = worktree.bot, what the canvas
        // nodes actually carry) and bot.json's display name — they differ for bots created with
        // a Chinese name in an ASCII folder (实测: 目录 swf-control ↔ 显示名「软件控制(配置/变更)」).
        out[name] = avatar
        if (typeof parsed.name === 'string' && parsed.name !== name) out[parsed.name] = avatar
      } catch {
        /* unreadable bot folder: skip */
      }
    }
    botAvatarMap = out
    const json = JSON.stringify(out)
    if (json === botAvatarJson) return
    botAvatarJson = json
    await workerApi?.storage.set(K_AVATARS, out)
  } catch {
    /* best-effort */
  }
}

export default function activate(orca: OrcaWorkerApi): void {
  let lastSnapshot: Snapshot | null = null
  let lastAttention = new Set<string>()
  let inFlight: { promise: Promise<CanvasStatePayload> } | null = null
  let inFlightBoard: string | null = null
  let dirtyTimer: number | undefined
  let refreshCount = 0
  /** Set once the sidebar panel auto-opened the full-page board this worker session. */


  const store = {
    layout: {} as LayoutMap,
    edges: [] as CanvasEdge[],
    groups: [] as CanvasGroup[],
    pending: [] as PendingBot[],
    flows: [] as CanvasTemplate[],
    audit: [] as AuditEntry[],
    views: {} as Record<string, NodeView>,
    notes: {} as Record<string, string>,
    stepLists: {} as Record<string, StepItem[]>,
    hidden: [] as string[],
    userTpls: [] as UserTemplate[],
    routing: 'pcb' as 'pcb' | 'bezier',
    frames: [] as CanvasFrame[],
    loaded: false,
    /** Create-form options are cached once fetched (doc P1-8 fills the same fields as Orca). */
    createMeta: null as CreateMeta | null,
    /** The board this worker session is serving: every canvas.state/layout/... call names it,
     *  so each `.agentcanvas` file shows only its own nodes (template boards are isolated). */
    boardId: MAIN_BOARD_ID,
    /** boardId → file name, shared through storage so a template board reopens its own file. */
    boards: {} as Record<string, string>,
    /** node id → template board id, so a template board shows only the nodes it created. */
    nodeTemplates: {} as Record<string, string>,
    /** 被删除的内置模板 id：内置删不掉，删除=隐藏，可一键恢复。 */
    hiddenTpls: [] as string[],
    /** node id → 'canvas' | 'adopt' | 'legacy'。null=本画布还没种子过（首次运行）。
     *  只有绑定过的 Orca 节点出现在画布上；画布创建的节点自动绑定。 */
    bindings: null as Record<string, string> | null,
  }

  async function audit(action: string, detail: string): Promise<void> {
    store.audit.unshift({ at: Date.now(), action, detail })
    store.audit = store.audit.slice(0, 200)
    await orca.storage.set(k(K_AUDIT), jsonSafe(store.audit))
  }

  /** Namespaced storage key: the main board keeps the old flat key (old installs read them back),
 *  every template board gets its own so its nodes never leak into another board's canvas. */
function k(base: string): string {
    return store.boardId === MAIN_BOARD_ID ? base : `${store.boardId}:${base}`
  }

  async function ensureLoaded(): Promise<void> {
    store.layout = await loadLayout(orca, k(K_LAYOUT))
    store.edges = await loadCustomEdges(orca, k(K_EDGES))
    store.groups = await loadGroups(orca, K_GROUPS)
    store.pending = await loadPendingBots(orca, k(K_PENDING))
    // 0.1.87 及更早的代发机器留下的存储（创建卡 offers、坏会话拉黑表）已无人再读：
    // 升级后一次性删除，不留幽灵数据（拉黑表会把老用户永久卡在旧故障上）。
    if ((await orca.storage.get(k('offers'))) != null) await orca.storage.delete(k('offers'))
    if ((await orca.storage.get('proxyFailures')) != null) await orca.storage.delete('proxyFailures')
    store.flows = await loadFlows(orca, K_FLOWS)
    store.audit = await loadAudit(orca, k(K_AUDIT))
    store.views = await loadRecord<NodeView>(orca, k(K_VIEWS))
    store.notes = await loadRecord<string>(orca, k(K_NOTES))
    store.stepLists = await loadRecord<StepItem[]>(orca, k(K_STEPS))
    store.hidden = await loadArray<string>(orca, k(K_HIDDEN))
    store.userTpls = await loadArray<UserTemplate>(orca, K_USER_TPLS)
    const routing = await orca.storage.get(k(K_ROUTING))
    store.routing = routing === 'bezier' ? 'bezier' : 'pcb'
    store.frames = await loadArray<CanvasFrame>(orca, k(K_FRAMES))
    const boards = await orca.storage.get(K_BOARDS)
    store.boards = boards && typeof boards === 'object' && !Array.isArray(boards) ? (boards as Record<string, string>) : {}
    const nt = await orca.storage.get(K_NODE_TEMPLATES)
    store.nodeTemplates = nt && typeof nt === 'object' && !Array.isArray(nt) ? (nt as Record<string, string>) : {}
    store.hiddenTpls = await loadArray<string>(orca, K_HIDDEN_TPLS)
    const rb = await orca.storage.get(k(K_BINDINGS))
    store.bindings = rb && typeof rb === 'object' && !Array.isArray(rb) ? (rb as Record<string, string>) : null
    await mergeStrandedCatalogEntries()
  }

  /** 绑定表落盘（按画布键）。 */
  async function persistBindings(): Promise<void> {
    await orca.storage.set(k(K_BINDINGS), jsonSafe(store.bindings ?? {}))
  }

  /** 绑定一个节点（画布创建=自动调用；Orca 侧节点走 node.bind「接入」）。 */
  async function bindNode(nodeId: string, kind: 'canvas' | 'adopt'): Promise<void> {
    store.bindings ??= {}
    if (store.bindings[nodeId] != null) return
    store.bindings[nodeId] = kind
    await persistBindings()
  }

  /** One merge per worker session: 模板/流程/分组 used to be board-namespaced (a bug — the
   *  catalog is global). Entries saved while a template board was open live under
   *  `<boardId>:userTemplates` etc.; fold them into the global keys and drop the strays,
   *  so templates the person thought were "lost" come back on the main board. */
  let catalogMerged = false
  async function mergeStrandedCatalogEntries(): Promise<void> {
    if (catalogMerged) return
    catalogMerged = true
    // best-effort: an older host without storage.keys() simply skips the merge.
    if (typeof orca.storage.keys !== 'function') return
    let all: string[] = []
    try {
      all = (await orca.storage.keys()) ?? []
    } catch {
      return
    }
    const touched = new Set<string>()
    for (const key of all) {
      // Namespaced keys are `${boardId}:${base}`; board ids themselves carry colons
      // (tpl-user:xyz) → match on the segment after the LAST colon.
      const base = key.slice(key.lastIndexOf(':') + 1)
      if (!key.includes(':')) continue
      if (base !== K_USER_TPLS && base !== K_FLOWS && base !== K_GROUPS) continue
      const stray = await orca.storage.get(key)
      if (!Array.isArray(stray) || stray.length === 0) {
        await orca.storage.delete(key).catch(() => undefined)
        continue
      }
      if (base === K_USER_TPLS) mergeById(store.userTpls, stray as UserTemplate[])
      else if (base === K_FLOWS) mergeById(store.flows, stray as CanvasTemplate[])
      else mergeById(store.groups, stray as CanvasGroup[])
      touched.add(base)
      await orca.storage.delete(key).catch(() => undefined)
    }
    if (touched.has(K_USER_TPLS)) await orca.storage.set(K_USER_TPLS, jsonSafe(store.userTpls))
    if (touched.has(K_FLOWS)) await orca.storage.set(K_FLOWS, jsonSafe(store.flows))
    if (touched.has(K_GROUPS)) await orca.storage.set(K_GROUPS, jsonSafe(store.groups))
  }

  /** Append entries whose id isn't in `target` yet（按 id 去重合并）. */
  function mergeById<T extends { id: string }>(target: T[], incoming: T[]): void {
    const have = new Set(target.map((x) => x.id))
    for (const item of incoming) if (item && !have.has(item.id)) target.push(item)
  }

  async function build(): Promise<CanvasStatePayload> {
    await ensureLoaded()
    const deps = testHooks.deps
    const wantCreateMeta = store.createMeta === null
    const [ps, bots, hosts, autos, gates, agents, projects] = await Promise.all([
      deps.worktreePs(),
      deps.botList(),
      deps.hostList(),
      deps.automations(),
      deps.pendingGates(),
      wantCreateMeta ? deps.agentsInstalled() : Promise.resolve(store.createMeta!.agents),
      wantCreateMeta ? deps.projects() : Promise.resolve(store.createMeta!.projects),
    ])
    if (wantCreateMeta && (agents.length > 0 || projects.length > 0)) {
      store.createMeta = { agents, projects }
    }
    const warnings: string[] = []
    if (ps === null) warnings.push('worktree ps 不可用：节点状态可能缺失')
    if (hosts === null) warnings.push('host list 不可用：失联状态可能无法判定')

    // Gate → node: match the run's task titles / conversation names against question text.
    const gateNodeIds: Record<string, string> = {}
    if (gates.length > 0 && ps) {
      const titles: [string, string][] = []
      for (const wt of ps) {
        for (const a of wt.agents ?? []) {
          if (a.taskTitle) titles.push([a.taskTitle, wt.worktreeId])
          if (a.conversationName) titles.push([a.conversationName, wt.worktreeId])
        }
        if (wt.displayName) titles.push([wt.displayName, wt.worktreeId])
      }
      for (const g of gates) {
        const q = (g.question ?? '').trim()
        for (const [title, nodeId] of titles) {
          if (title.length > 1 && q.includes(title)) {
            gateNodeIds[g.id] = nodeId
            break
          }
        }
      }
    }

    const aliveNames = new Set((bots ?? []).map((b) => b.name))
    // 盲开意图认领：开窗基线（seen）之外新出现的第一只 bot 就是刚在官方窗口建出来的
    // 那只；写上名字后走下面同一套迁移（落点/连线/模板/清单从 pending:<key> 迁到真节点）。
    let blindClaimed = false
    {
      const taken = new Set<string>()
      for (const p of store.pending) {
        if (p.name || !Array.isArray(p.seen)) continue
        const fresh = (bots ?? []).map((b) => b.name).find((n) => !p.seen!.includes(n) && !taken.has(n))
        if (!fresh) continue
        taken.add(fresh)
        p.name = fresh
        delete p.seen
        blindClaimed = true
        void audit('bot.create-claim', `「${fresh}」按开窗基线认领，接入 ${p.key}`)
      }
      if (blindClaimed) await orca.storage.set(k(K_PENDING), jsonSafe(store.pending))
    }
    await prunePending()
    // 待创建的 bot 在官方窗口里被点「创建」后：意图消失，创建时预置的绑定/布局/模板归属/
    // 清单/连线全部迁移到真 bot 节点上（画布"点了创建就出现在落点"的体验由这里兑现）。
    // 迁移必须赶在 buildScene 之前：snapshot.edges 是 store.edges 的拷贝，改晚了这一轮
    // 的快照就带着被剪掉的 pending: 连线（拖线→建 bot 的连线当场消失，实测）。
    // 只处理名字已定的意图（盲开的在上面认领块里已补上名字）。
    const pendingAlive = store.pending.filter((p): p is PendingBot & { name: string } => typeof p.name === 'string' && aliveNames.has(p.name))
    if (pendingAlive.length > 0) {
      const boundFor = store.bindings ?? {}
      let edgesMoved = false
      let tplTouched = false
      let stepsTouched = false
      for (const p of pendingAlive) {
        // 有家目录的 Bot，画布节点其实是它的工作区（id=folder:…，buildScene 里 bot:<名>
        // 只给没有家目录的 Bot 建节点）。预置必须直接搬到真 id 上：搬到 bot:<名> 的话，
        // 模板归属进不了模板板过滤器（节点建好当轮就被滤掉，实测「测试」建完哪块板都不
        // 显示），清单一落盘就对不上号。
        const ghost = `bot:${p.name}`
        const botId = (ps ?? []).find((w) => w.botHome && w.bot === p.name)?.worktreeId ?? ghost
        const pendingId = `pending:${p.key}`
        // 兼容旧代发的占位 id：0.1.87 前留下的 offer: 意图/坐标/连线一并治愈迁移。
        const legacyId = `offer:${p.key}`
        if (boundFor[botId] == null && boundFor[pendingId] != null) {
          boundFor[botId] = boundFor[pendingId]
          delete boundFor[pendingId]
        }
        if (boundFor[botId] == null && boundFor[legacyId] != null) {
          boundFor[botId] = boundFor[legacyId]
          delete boundFor[legacyId]
        }
        const ghostPos = store.layout[pendingId] ?? store.layout[legacyId]
        if (ghostPos && store.layout[botId] == null) store.layout[botId] = ghostPos
        delete store.layout[pendingId]
        delete store.layout[legacyId]
        for (const e of store.edges) {
          if (e.from === pendingId || e.from === legacyId) {
            e.from = botId
            edgesMoved = true
          }
          if (e.to === pendingId || e.to === legacyId) {
            e.to = botId
            edgesMoved = true
          }
        }
        let tpl = store.nodeTemplates[pendingId] ?? store.nodeTemplates[legacyId]
        // node.create 按名字预写的清单/模板归属挂在 bot:<名> 上——Bot 有家目录时那也是
        // 幽灵键，一并搬到真 id，不然进度条和模板板归属都找不到节点。
        if (botId !== ghost) {
          if (store.nodeTemplates[ghost] != null) {
            tpl = tpl ?? store.nodeTemplates[ghost]
            tplTouched = true // 就算真 id 已有归属，孤儿键本身也要落盘删掉
          }
          if (store.stepLists[ghost]?.length) {
            if (store.stepLists[botId] == null) store.stepLists[botId] = store.stepLists[ghost]
            stepsTouched = true
          }
          delete store.stepLists[ghost]
          delete store.nodeTemplates[ghost]
        }
        if (tpl && store.nodeTemplates[botId] == null) {
          store.nodeTemplates[botId] = tpl
          tplTouched = true
        }
        delete store.nodeTemplates[pendingId]
        delete store.nodeTemplates[legacyId]
        if (p.steps?.length && store.stepLists[botId] == null) store.stepLists[botId] = p.steps
      }
      store.pending = store.pending.filter((p) => !p.name || !aliveNames.has(p.name))
      await orca.storage.set(k(K_PENDING), jsonSafe(store.pending))
      await orca.storage.set(k(K_LAYOUT), jsonSafe(store.layout))
      if (edgesMoved) {
        store.edges = store.edges.filter((e, i, a) => a.findIndex((x) => x.id === e.id) === i && e.from !== e.to)
        await orca.storage.set(k(K_EDGES), jsonSafe(store.edges))
      }
      if (tplTouched) await orca.storage.set(K_NODE_TEMPLATES, jsonSafe(store.nodeTemplates))
      if (stepsTouched) await orca.storage.set(k(K_STEPS), jsonSafe(store.stepLists))
      store.bindings = boundFor
      await persistBindings()
      void audit('bot.created', pendingAlive.map((p) => p.name).join('、') + '（官方窗口创建完成，已接入画布）')
    }

    // 幽灵键治愈（必须在 buildScene 之前）：有家目录的 Bot，画布节点其实是它的工作区
    //（id=folder:…），而旧版本的迁移/预写把模板归属和清单挂在 bot:<名> 上——那个 id 对
    // 有家目录的 Bot 根本不存在节点。buildScene 按真 id 查 template，孤儿键永远配不上 →
    // 模板板上刚建好的节点当轮就被板过滤器杀掉（实测：「测试」在官方窗口建好、审计也写了
    // bot.created，两块板却都不显示）。搬回真 id 再建场景，这一轮就能显示。
    {
      let ghostTplFixed = false
      let ghostStepsFixed = false
      for (const bot of bots ?? []) {
        const ghost = `bot:${bot.name}`
        if (store.nodeTemplates[ghost] == null && !store.stepLists[ghost]?.length) continue
        const home = (ps ?? []).find((w) => w.botHome && w.bot === bot.name)?.worktreeId
        if (!home) continue
        if (store.nodeTemplates[ghost] != null) {
          if (store.nodeTemplates[home] == null) store.nodeTemplates[home] = store.nodeTemplates[ghost]
          delete store.nodeTemplates[ghost]
          ghostTplFixed = true
        }
        if (store.stepLists[ghost]?.length) {
          if (store.stepLists[home] == null) store.stepLists[home] = store.stepLists[ghost]
          delete store.stepLists[ghost]
          ghostStepsFixed = true
        }
      }
      if (ghostTplFixed) await orca.storage.set(K_NODE_TEMPLATES, jsonSafe(store.nodeTemplates))
      if (ghostStepsFixed) await orca.storage.set(k(K_STEPS), jsonSafe(store.stepLists))
    }

    const snapshot = buildScene({
      psWorktrees: ps ?? [],
      bots: bots ?? [],
      hosts: hosts ?? [],
      automations: autos ?? [],
      pendingGates: gates,
      gateNodeIds,
      customEdges: store.edges,
      customGroups: store.groups,
      nodeTemplates: store.nodeTemplates,
      botAvatars: botAvatarMap,
      warnings,
    })
    if (agents.length > 0) snapshot.agents = agents
    if (projects.length > 0) snapshot.projects = projects

    lastSnapshot = snapshot
    refreshCount++

    const attention = snapshot.nodes.filter((n) => n.state === 'attention')
    const ids = new Set(attention.map((n) => n.id))
    try {
      if (attention.length > 0) {
        await orca.host.call('statusBar.update', { id: 'attention', text: `${attention.length} 项待处理`, tone: 'warning', visible: true })
        const settings = await orca.settings.get()
        if (settings.notifyOnAttention !== false) {
          const meta = STATE_META.attention
          for (const n of attention) {
            if (lastAttention.has(n.id)) continue
            void orca.host.call('notifications.show', { title: `${meta.icon} ${meta.zh}：${n.name}`, body: n.summary ?? '' }).catch(() => undefined)
          }
        }
      } else {
        await orca.host.call('statusBar.update', { id: 'attention', text: '画布无待办', tone: 'neutral', visible: true })
      }
    } catch {
      /* status bar and notifications are best-effort */
    }
    lastAttention = ids

    const hidden = new Set(store.hidden)

    // 双向同步·自动归框: a node the person never placed, whose repo matches a 项目框, lands
    // inside that box (grid fill, first free cell) — new Orca sessions show up grouped（新会话
    // 自动出节点并归框）.
    if (store.frames.length > 0) {
      const byProject = new Map<string, CanvasFrame>()
      for (const f of store.frames) {
        if (f.kind === 'project' && f.project) byProject.set(f.project.toLowerCase(), f)
      }
      if (byProject.size > 0) {
        const CELL_W = 210
        const CELL_H = 130
        for (const node of snapshot.nodes) {
          if (store.layout[node.id] != null || !node.repo) continue
          const frame = byProject.get(node.repo.toLowerCase())
          if (!frame) continue
          const cols = Math.max(1, Math.floor((frame.w - 24) / CELL_W))
          const rows = Math.max(1, Math.floor((frame.h - 24) / CELL_H))
          const taken = new Set(
            snapshot.nodes
              .filter((n) => store.layout[n.id] != null)
              .filter((n) => {
                const p = store.layout[n.id]
                return p.x >= frame.x && p.x <= frame.x + frame.w && p.y >= frame.y && p.y <= frame.y + frame.h
              })
              .map((n) => {
                const p = store.layout[n.id]
                return `${Math.floor((p.x - frame.x - 12) / CELL_W)},${Math.floor((p.y - frame.y - 12) / CELL_H)}`
              })
          )
          let spot: { x: number; y: number } | null = null
          outer: for (let r = 0; r < rows; r++) {
            for (let c = 0; c < cols; c++) {
              if (!taken.has(`${c},${r}`)) {
                spot = { x: frame.x + 12 + c * CELL_W, y: frame.y + 12 + r * CELL_H }
                break outer
              }
            }
          }
          if (spot) {
            // The next node re-reads store.layout, so the filled cell counts as taken.
            store.layout[node.id] = spot
            void orca.storage.set(k(K_LAYOUT), jsonSafe(store.layout))
          }
        }
      }
    }

    for (const node of snapshot.nodes) {
      node.detail = store.notes[node.id] || zhDetail(node)
      if (store.stepLists[node.id]?.length) node.steps = store.stepLists[node.id]
    }
    snapshot.nodes = snapshot.nodes.filter((n) => !hidden.has(n.id))
    // Each template board shows only the nodes it created: a node whose template matches this
    // board's id stays; everything else is hidden here (it lives on the main board).
    if (store.boardId !== MAIN_BOARD_ID) {
      snapshot.nodes = snapshot.nodes.filter((n) => n.template === store.boardId)
    }
    // 绑定模型（需求）：画布只显示「绑定过」的节点。首次运行把当时显示着的种子为 legacy
    // （老画布不清空）；此后 Orca 侧新建的会话不再自动上画布，画布创建的节点自动绑定。
    if (store.bindings === null) {
      const seed: Record<string, string> = {}
      for (const n of snapshot.nodes) seed[n.id] = 'legacy'
      store.bindings = seed
      await persistBindings()
    } else {
      const bound = store.bindings
      let rebound = false
      // 幽灵绑定治愈：早期「从已创建中选取」给有 bot-home 工作区的 bot 记了 `bot:<名>`,
      // 但那种 bot 的画布节点其实是它的工作区（id=worktreeId），`bot:<名>` 永远渲染不出节点
      // （实测：接入提示成功、画布空空）。把旧绑定搬到真节点上，删幽灵，坐标一并带走。
      for (const bot of bots ?? []) {
        const ghost = `bot:${bot.name}`
        const home = (ps ?? []).find((w) => w.botHome && w.bot === bot.name)?.worktreeId
        if (home && bound[ghost] != null && bound[home] == null) {
          bound[home] = bound[ghost]
          delete bound[ghost]
          if (store.layout[ghost] && store.layout[home] == null) store.layout[home] = store.layout[ghost]
          if (store.layout[ghost] != null) {
            delete store.layout[ghost]
            await orca.storage.set(k(K_LAYOUT), jsonSafe(store.layout))
          }
          rebound = true
        }
      }
      if (rebound) await persistBindings()
      snapshot.nodes = snapshot.nodes.filter((n) => bound[n.id] != null)
    }
    const liveIds = new Set(snapshot.nodes.map((n) => n.id))
    snapshot.edges = snapshot.edges.filter((e) => liveIds.has(e.from) && liveIds.has(e.to))

    return jsonSafe({
      snapshot,
      boardId: store.boardId,
      groups: store.groups,
      layout: store.layout,
      audit: store.audit,
      views: store.views,
      notes: store.notes,
      stepLists: store.stepLists,
      routing: store.routing,
      hidden: store.hidden,
      frames: store.frames,
    }) as CanvasStatePayload
  }

  async function refresh(push: boolean): Promise<CanvasStatePayload> {
    // 在跑的构建属于哪块板？切板时绝不能把另一块板的快照当作答案返回（实测：切到
    // 模板板的首个请求拿到主画布的构建结果，节点"凭空消失"）。
    if (inFlight && inFlightBoard === store.boardId) return inFlight.promise
    const promise = build()
    const board = store.boardId
    inFlight = { promise }
    inFlightBoard = board
    try {
      const payload = await promise
      if (push && board === store.boardId) orca.panels.post('canvas.changed', payload)
      return payload
    } finally {
      if (inFlight?.promise === promise) inFlight = null
      if (inFlightBoard === board) inFlightBoard = null
    }
  }

  function scheduleRefresh(): void {
    clearTimeout(dirtyTimer)
    dirtyTimer = setTimeout(() => {
      dirtyTimer = undefined
      void refresh(true).catch((error) => orca.log(`refresh failed: ${errorMessage(error)}`))
    }, 700)
  }

  // Live status changes arrive from Orca; the canvas repaints without polling (doc §7 实时).
  orca.events.on('agent.status.changed', scheduleRefresh)
  orca.events.on('workspace.created', scheduleRefresh)
  orca.events.on('workspace.removed', scheduleRefresh)
  // Bot avatar changes land in ~/.orca/bots/<name>/bot.json — watch the store key so the canvas
  // repaints the moment a person picks a different mascot in Orca's own bot settings.
  orca.storage.onDidChange(({ key }) => {
    if (key === K_AVATARS || key === K_MODEL_ICONS || key === K_BOT_MASCOTS) scheduleRefresh()
  })

  orca.commands.register('agent-canvas.refresh', async () => {
    const payload = await refresh(true)
    return `无限画布：${payload.snapshot.nodes.length} 个节点，${payload.snapshot.todos.length} 项待办（第 ${refreshCount} 次刷新）`
  })

  // 左下角状态栏的常驻入口：一键在工作区打开整页画布标签（市场安装即可用，不依赖任何宿主补丁）。
  orca.commands.register('agent-canvas.openPage', async () => {
    const answer = await openBoardFile()
    if (!answer.ok) return `无限画布：无法打开整页画布 —— ${answer.reason ?? '未知原因'}`
    return answer.created
      ? `无限画布：已在编辑区打开整页画布，并新建入口文件 ${BOARD_NAME}`
      : '无限画布：已在编辑区打开整页画布'
  })

  /** The board file for one board: friendly-named `.agentcanvas` written at the workspace root
   *  (editor.open only accepts relative paths inside the workspace), carrying its boardId so
   *  the editor frame reads it back through orca.document. Nodes/layout/edges live in worker
   *  storage keyed by board; the file is only the entry that hosts the canvas tab. */
  async function openBoardFile(boardId = MAIN_BOARD_ID, fileName?: string): Promise<{ ok: boolean; path?: string; created?: boolean; reason?: string }> {
    const list = await orca.host.call('workspace.list').catch(() => null)
    const workspaces = list?.workspaces ?? []
    const focused = await orca.host.call('workspace.readContext').catch(() => null)
    const picked =
      (focused?.workspaceId ? workspaces.find((w) => w.id === focused.workspaceId) : undefined) ??
      workspaces.find((w) => w.path)
    if (!picked?.path) {
      return { ok: false, reason: '还没有打开的工作区：先在 Orca 里打开一个项目，再试' }
    }
    const root = picked.path.replace(/[\\/]+$/, '')
    const name = fileName ?? store.boards[boardId] ?? (boardId === MAIN_BOARD_ID ? BOARD_NAME : `模板-${boardId}${BOARD_EXT}`)
    const file = `${root}/${name}`
    let created = false
    if (!existsSync(file)) {
      try {
        await writeFile(file, boardFileText(boardId), 'utf8')
        created = true
      } catch (error) {
        return { ok: false, reason: `无法在工作区创建 ${name}：${errorMessage(error)}` }
      }
    } else {
      // 自愈：入口文件里的 boardId 必须与要打开的板一致。模板删旧建新后旧文件仍带着
      // 已删模板的 id（实测：「模板-测试」文件锁死旧 id，打开读出的全是上代僵尸占位卡）。
      try {
        const raw = await readFile(file, 'utf8')
        if (String(JSON.parse(raw).boardId ?? '') !== boardId) await writeFile(file, boardFileText(boardId), 'utf8')
      } catch {
        // 文件被外部改成非 JSON：按新建语义写回，入口坏了不如重建。
        try {
          await writeFile(file, boardFileText(boardId), 'utf8')
        } catch {
          /* 只读文件：打开照常，面板读文件失败会走自己的兜底 */
        }
      }
    }
    store.boards[boardId] = name
    await orca.storage.set(K_BOARDS, jsonSafe(store.boards))
    try {
      await orca.host.call('editor.open', { workspaceId: picked.id, path: name })
    } catch (error) {
      return { ok: false, reason: errorMessage(error) }
    }
    return { ok: true, path: file, created }
  }

  /** 超时意图=用户放弃创建：连同预置的绑定/落点/模板归属/清单一起忘掉。返回是否清掉过。 */
  const prunePending = async (): Promise<boolean> => {
    const now = Date.now()
    const expired = store.pending.filter((p) => now - p.createdAt >= PENDING_TTL_MS)
    if (expired.length === 0) return false
    store.pending = store.pending.filter((p) => now - p.createdAt < PENDING_TTL_MS)
    let edgesCut = false
    for (const p of expired) {
      // 带名字的预置在 bot:<名>、盲开的在 pending:<key>；拖线边（带名字的也有！）挂在
      // pending:<key> 上等认领迁移。超时=放弃：三处一起清，否则留下永远接不通的悬空预置。
      const ids = [p.name ? `bot:${p.name}` : '', `pending:${p.key}`].filter(Boolean)
      for (const id of ids) {
        if (store.bindings?.[id] === 'canvas') delete store.bindings[id]
        delete store.layout[id]
        delete store.nodeTemplates[id]
        delete store.stepLists[id]
      }
      const before = store.edges.length
      store.edges = store.edges.filter((e) => !ids.includes(e.from) && !ids.includes(e.to))
      if (store.edges.length !== before) edgesCut = true
    }
    await orca.storage.set(k(K_PENDING), jsonSafe(store.pending))
    if (edgesCut) await orca.storage.set(k(K_EDGES), jsonSafe(store.edges))
    await persistBindings()
    await orca.storage.set(k(K_LAYOUT), jsonSafe(store.layout))
    await orca.storage.set(K_NODE_TEMPLATES, jsonSafe(store.nodeTemplates))
    await orca.storage.set(k(K_STEPS), jsonSafe(store.stepLists))
    return true
  }

  /** 记下待创建意图：绑定/落点/模板归属预置到真 bot 的节点 id 上，watcher 盯着 bot 出现，
   *  build 把意图销掉、预置兑现（"官方窗口里点了创建→节点出现在落点"）。写当前板数据；
   *  调用方保证 store.boardId 就是要落的板（node.create/flow.drop 都在当前板上操作）。 */
  const registerPendingBot = async (botName: string, botPurpose: string, x?: number, y?: number, template?: string, from?: string, seen?: string[]): Promise<void> => {
    const blind = !botName
    if (!blind) store.pending = store.pending.filter((p) => p.name !== botName)
    const key = `pb_${Date.now().toString(36)}`
    // 盲开（「创建全新 Bot」：画布一个字段都不填）：名字要等 bot 出现才知道，意图记
    // seen 基线，预置全挂 pending:<key>，认领后由 build 的迁移块搬到真节点。
    store.pending.push({ key, createdAt: Date.now(), ...(blind ? { seen: seen ?? [] } : { name: botName, purpose: botPurpose }) })
    await orca.storage.set(k(K_PENDING), jsonSafe(store.pending))
    const host = blind ? `pending:${key}` : `bot:${botName}`
    // 拖线→就地新建 Bot：源节点先连到意图上，bot 出现后 build 把这条边改挂到真节点
    //（迁移块认 pending: 端点）。真节点还不存在，循环检查无从谈起——只能尽力而为。
    if (from && from !== host && !store.edges.some((e) => e.from === from && e.to === `pending:${key}`)) {
      store.edges.push({ id: `manual:${from}->pending:${key}`, from, to: `pending:${key}`, kind: 'manual', builtin: false })
      await orca.storage.set(k(K_EDGES), jsonSafe(store.edges))
    }
    await bindNode(host, 'canvas')
    if (x != null && y != null) {
      store.layout[host] = { x, y }
      await orca.storage.set(k(K_LAYOUT), jsonSafe(store.layout))
    }
    // 模板板上建的节点归属当前板（和 worktree 分支同一规则），模板表单建的记模板 id。
    const tplFor = template ? `tpl-${template}` : store.boardId !== MAIN_BOARD_ID ? store.boardId : null
    if (tplFor) {
      store.nodeTemplates[host] = tplFor
      await orca.storage.set(K_NODE_TEMPLATES, jsonSafe(store.nodeTemplates))
    }
    ensurePendingWatcher()
    void refresh(true)
  }

  /** 画布发起 Bot 创建：拉起 Orca 官方「新建 bot」窗口并预填（宿主无建 bot 接口，GUI 自动化
   *  是唯一通道；见模块顶部注释）。窗口打开后才记意图——失败就不留幽灵；真 bot 出现后
   *  watcher/build 把它接上画布落点。x/y=就地连线/放下的落点（没有就按列表自然位置出现）。 */
  const createBotViaOfficialDialog = async (botName: string, botPurpose: string, x?: number, y?: number, template?: string, from?: string): Promise<{ ok: boolean; reason?: string }> => {
    if (botName && (await testHooks.deps.botList())?.some((b) => b.name === botName)) {
      return { ok: false, reason: `Bot「${botName}」已存在：可在 Orca 里打开它，或换个名字` }
    }
    const opened = await queueGui(() => openOfficialBotDialog(botName, botPurpose))
    if (!opened.ok) {
      return { ok: false, reason: `${opened.reason}；可在 Orca 侧边栏 Bots 的 ＋ 手动新建${botName ? `（名称「${botName}」）` : ''}` }
    }
    // 盲开：窗口已经开着（人还没点创建），此刻的 bot 名单就是"开窗前基线"。放在开窗
    // 之后取：不多花用户一秒（窗口弹出后总有十几秒填写时间），名单里也不会混进刚建的它。
    const seen = botName ? undefined : (await testHooks.deps.botList())?.map((b) => b.name) ?? []
    await registerPendingBot(botName, botPurpose, x, y, template, from, seen)
    return { ok: true }
  }

  /** Switch to another board: a template card opens that template's own tab (its own isolated
   *  canvas); every later canvas.state/... call reads that board's storage. */
  orca.panels.handle('canvas.openBoard', async ({ fileName, boardId }) => {
    const id = typeof boardId === 'string' && boardId ? boardId : MAIN_BOARD_ID
    const answer = await openBoardFile(id, typeof fileName === 'string' && fileName ? fileName : undefined)
    if (!answer.ok) return answer
    store.boardId = id
    store.loaded = false // next state request re-reads this board's storage
    return answer
  })

  // ---- panel request handlers ----
  orca.panels.handle('canvas.state', async (input) => {
    const id = typeof input?.boardId === 'string' && input.boardId ? input.boardId : MAIN_BOARD_ID
    if (id !== store.boardId) {
      store.boardId = id
      store.loaded = false
    }
    return refresh(false)
  })

  orca.panels.handle('canvas.layout', async ({ layout, members }) => {
    await ensureLoaded()
    store.layout = layout
    // Frame membership is geometric (panel computes the rect test); persist what it saw so
    // frame menus/broadcasts work even before the next panel render.
    if (members && store.frames.length > 0) {
      let changed = false
      for (const f of store.frames) {
        const next = members[f.id]
        if (Array.isArray(next) && next.join('|') !== (f.members ?? []).join('|')) {
          f.members = next
          changed = true
        }
      }
      if (changed) await orca.storage.set(k(K_FRAMES), jsonSafe(store.frames))
    }
    await orca.storage.set(k(K_LAYOUT), jsonSafe(layout))
    return { ok: true } as const
  })

  orca.panels.handle('canvas.edgeAdd', async ({ from, to, label }) => {
    await ensureLoaded()
    if (!lastSnapshot) await build()
    const nodes = new Set((lastSnapshot?.nodes ?? []).map((n) => n.id))
    if (!nodes.has(from) || !nodes.has(to)) return { ok: false, reason: '连线端点不存在，可能已被删除，请刷新后重试' }
    if (from === to) return { ok: false, reason: '不允许指向自己' }
    if (store.edges.some((e) => e.from === from && e.to === to)) return { ok: false, reason: '这条连线已经存在' }
    if (store.edges.some((e) => e.from === to && e.to === from)) return { ok: false, reason: '反向连线已存在；循环依赖没有明确用途，已拒绝' }
    if (createsCycle(lastSnapshot?.edges ?? [], from, to)) {
      return { ok: false, reason: '这条连线会形成循环依赖：下游产物无法回流给上游。如确需互相唤醒，请改为两条各自说明用途的连线，或合并为一个流程分组' }
    }
    store.edges.push({ id: `manual:${from}->${to}`, from, to, kind: 'manual', label: label?.trim() || undefined, builtin: false })
    await orca.storage.set(k(K_EDGES), jsonSafe(store.edges))
    await audit('edge.add', `${from} → ${to}${label ? `（${label}）` : ''}`)
    void refresh(true)
    return { ok: true }
  })

  orca.panels.handle('canvas.edgeDelete', async ({ id }) => {
    await ensureLoaded()
    const before = store.edges.length
    store.edges = store.edges.filter((e) => e.id !== id)
    if (store.edges.length !== before) {
      await orca.storage.set(k(K_EDGES), jsonSafe(store.edges))
      await audit('edge.delete', id)
    }
    void refresh(true)
    return { ok: true }
  })

  // Rewrite what flows along a manual edge. The label is the point of the edge, so an empty
  // one is refused rather than silently stored (需求 5).
  orca.panels.handle('canvas.edgeLabel', async ({ id, label }) => {
    await ensureLoaded()
    const edge = store.edges.find((e) => e.id === id)
    if (!edge) return { ok: false, reason: '连线不存在，可能已被删除' }
    const text = String(label ?? '').trim()
    if (!text) return { ok: false, reason: '连线内容不能为空' }
    edge.label = text
    await orca.storage.set(k(K_EDGES), jsonSafe(store.edges))
    await audit('edge.label', `${edge.from} → ${edge.to}：${text.slice(0, 60)}`)
    void refresh(true)
    return { ok: true }
  })

  // Per-node view state (size / font scale / expanded). Purely visual, so no audit trail.
  orca.panels.handle('canvas.view', async ({ nodeId, view }) => {
    await ensureLoaded()
    const next: NodeView = { ...store.views[nodeId] }
    for (const key of ['w', 'h', 'font'] as const) {
      const value = view[key]
      if (typeof value === 'number' && Number.isFinite(value)) next[key] = value
    }
    if (typeof view.expanded === 'boolean') next.expanded = view.expanded
    store.views[nodeId] = next
    await orca.storage.set(k(K_VIEWS), jsonSafe(store.views))
    return { ok: true } as const
  })

  orca.panels.handle('canvas.note', async ({ nodeId, text }) => {
    await ensureLoaded()
    const trimmed = String(text ?? '').trim()
    if (trimmed) store.notes[nodeId] = trimmed
    else delete store.notes[nodeId]
    await orca.storage.set(k(K_NOTES), jsonSafe(store.notes))
    void refresh(true)
    return { ok: true } as const
  })

  // The execution checklist is the only progress source (需求 4, 选择 C): ticks are the person's,
  // never an estimate. An empty list means "no progress bar", which the panel honors.
  orca.panels.handle('canvas.steps', async ({ nodeId, steps }) => {
    await ensureLoaded()
    const list = (Array.isArray(steps) ? steps : [])
      .map((s) => ({ text: String(s?.text ?? '').trim(), done: Boolean(s?.done) }))
      .filter((s) => s.text.length > 0)
      .slice(0, 40)
    if (list.length > 0) store.stepLists[nodeId] = list
    else delete store.stepLists[nodeId]
    await orca.storage.set(k(K_STEPS), jsonSafe(store.stepLists))
    void refresh(true)
    return { ok: true } as const
  })

  orca.panels.handle('canvas.routing', async ({ mode }) => {
    await ensureLoaded()
    store.routing = mode === 'bezier' ? 'bezier' : 'pcb'
    await orca.storage.set(k(K_ROUTING), store.routing)
    void refresh(true)
    return { ok: true } as const
  })

  // Hiding is a canvas-view concern only: the task keeps running in Orca (需求 2 的删除安全边界).
  orca.panels.handle('node.hide', async ({ nodeId, hidden }) => {
    await ensureLoaded()
    const set = new Set(store.hidden)
    if (hidden) set.add(nodeId)
    else set.delete(nodeId)
    store.hidden = [...set]
    await orca.storage.set(k(K_HIDDEN), jsonSafe(store.hidden))
    await audit('node.hide', `${hidden ? '隐藏' : '显示'} ${nodeId}`)
    void refresh(true)
    return { ok: true, hidden: store.hidden }
  })

  /** Real deletion, per node kind: a worktree goes through Orca's own `worktree rm`, which
   *  refuses (without --force) when work is uncommitted; bots stay Orca-managed. Shared by the
   *  per-node menu and the template's 连带删除 sweep; the panel confirms the name first. */
  async function deleteCanvasNode(nodeId: string): Promise<{ ok: boolean; reason?: string }> {
    // 每次重建快照再找节点：lastSnapshot 可能是上一次刷新时另一块画布的（切板后删
    // 模板板节点曾报"节点不存在"，实测），陈旧快照绝不能用来裁决删除。
    await build()
    const node = lastSnapshot?.nodes.find((n) => n.id === nodeId)
    if (!node) return { ok: false, reason: '节点不存在，可能已被删除' }
    if (!node.worktreeId) return { ok: false, reason: '该 Bot 由 Orca 管理，请在 Orca 的 Bot 管理里删除' }
    const r = await testHooks.deps.run(['worktree', 'rm', '--worktree', node.worktreeId], 60_000)
    if (!r.ok) {
      const hint = r.code === 'worktree_uncommitted_changes' || /uncommitted|未提交/.test(r.message ?? '') ? '（有未提交改动：请先处理，或在 Orca 里强制删除）' : ''
      return { ok: false, reason: `Orca 拒绝删除：${r.message || r.code}${hint}` }
    }
    store.edges = store.edges.filter((e) => e.from !== nodeId && e.to !== nodeId)
    delete store.layout[nodeId]
    delete store.views[nodeId]
    delete store.notes[nodeId]
    delete store.nodeTemplates[nodeId]
    if (store.bindings && store.bindings[nodeId] != null) {
      delete store.bindings[nodeId]
      await persistBindings()
    }
    store.groups = store.groups.map((g) => ({ ...g, members: g.members.filter((m) => m !== nodeId) }))
    for (const f of store.frames) f.members = (f.members ?? []).filter((m) => m !== nodeId)
    await orca.storage.set(k(K_EDGES), jsonSafe(store.edges))
    await orca.storage.set(k(K_LAYOUT), jsonSafe(store.layout))
    await orca.storage.set(k(K_VIEWS), jsonSafe(store.views))
    await orca.storage.set(k(K_NOTES), jsonSafe(store.notes))
    await orca.storage.set(K_NODE_TEMPLATES, jsonSafe(store.nodeTemplates))
    await orca.storage.set(K_GROUPS, jsonSafe(store.groups))
    await orca.storage.set(k(K_FRAMES), jsonSafe(store.frames))
    await audit('node.delete', `工作区 ${node.name} 已由 Orca 删除`)
    return { ok: true }
  }

  orca.panels.handle('node.delete', async ({ nodeId }) => {
    await ensureLoaded()
    const answer = await deleteCanvasNode(nodeId)
    void refresh(true)
    return answer
  })

  // ---- preset templates made by the person (需求 6) ----
  orca.panels.handle('canvas.templateSave', async ({ name, purpose, steps }) => {
    await ensureLoaded()
    const title = String(name ?? '').trim()
    if (!title) return { ok: false, reason: '模板名称不能为空' }
    const id = `user:${Date.now().toString(36)}`
    store.userTpls.push({
      id,
      name: title,
      purpose: String(purpose ?? '').trim(),
      steps: (Array.isArray(steps) ? steps : []).map((s) => String(s).trim()).filter(Boolean).slice(0, 40),
      createdAt: Date.now(),
    })
    await orca.storage.set(K_USER_TPLS, jsonSafe(store.userTpls))
    await audit('template.save', title)
    return { ok: true, id }
  })

  /** Remove a template board's footprint: its file in the workspace, its namespaced storage
   *  (layout/edges/…), and its registry entry. The nodes themselves stay on the main board. */
  async function purgeTemplateBoard(boardId: string): Promise<void> {
    const fileName = store.boards[boardId]
    if (fileName) {
      const list = await orca.host.call('workspace.list').catch(() => null)
      const root = (list?.workspaces ?? []).find((w: { path?: string }) => w.path)?.path?.replace(/[\\/]+$/, '')
      if (root) await unlink(`${root}/${fileName}`).catch(() => undefined)
      delete store.boards[boardId]
      await orca.storage.set(K_BOARDS, jsonSafe(store.boards))
    }
    const prefix = `${boardId}:`
    const keys = await orca.storage.keys().catch(() => [])
    for (const key of keys) if (key.startsWith(prefix)) await orca.storage.delete(key).catch(() => undefined)
  }

  /** Every node bound to this template (node.create recorded it): keys hold the plain id
   *  (older builds) or the template board id (`tpl-<id>`, what the board filter matches). */
  function boundTemplateNodeIds(id: string): string[] {
    const boardId = `tpl-${id}`
    return Object.entries(store.nodeTemplates)
      .filter(([, tpl]) => tpl === id || tpl === boardId)
      .map(([nodeId]) => nodeId)
  }

  /** Delete ANY template (需求: 所有模板都能删除). mode 'canvas' (default): only the entry and
   *  the template's own board file/data go away — nodes, 群聊, 项目 stay. mode 'full': the
   *  nodes created from it are deleted for real too (worktree rm → 群聊/项目随节点消失).
   *  Builtins can't be unshipped: they're hidden and can be restored. */
  orca.panels.handle('canvas.templateDelete', async ({ id, mode }) => {
    await ensureLoaded()
    if (!id) return { ok: false, reason: '缺少模板 id' }
    const full = mode === 'full'
    const builtin = TEMPLATES.find((t) => t.id === id)
    const user = store.userTpls.find((t) => t.id === id)
    const flow = store.flows.find((f) => f.id === id)
    const group = store.groups.find((g) => g.id === id)
    if (!builtin && !user && !flow && !group) {
      return { ok: false, reason: store.hiddenTpls.includes(id) ? '该内置模板已删除，可在列表底部「恢复内置模板」找回' : '模板不存在，可能已被删除' }
    }
    const name = builtin?.name ?? user?.name ?? flow?.name ?? group?.name ?? id
    if (builtin) {
      if (!store.hiddenTpls.includes(id)) store.hiddenTpls.push(id)
      await orca.storage.set(K_HIDDEN_TPLS, jsonSafe(store.hiddenTpls))
    } else if (user) {
      store.userTpls = store.userTpls.filter((t) => t.id !== id)
      await orca.storage.set(K_USER_TPLS, jsonSafe(store.userTpls))
    } else if (flow) {
      store.flows = store.flows.filter((f) => f.id !== id)
      await orca.storage.set(K_FLOWS, jsonSafe(store.flows))
    } else if (group) {
      store.groups = store.groups.filter((g) => g.id !== id)
      await orca.storage.set(K_GROUPS, jsonSafe(store.groups))
    }
    // 绑定的节点：full=真删（worktree rm），canvas=只解除绑定。群分组模板的成员也算绑定。
    const bound = new Set(boundTemplateNodeIds(id))
    if (group) for (const m of group.members) bound.add(m)
    const failed: string[] = []
    for (const nodeId of bound) {
      if (full) {
        const r = await deleteCanvasNode(nodeId)
        if (!r.ok) failed.push(nodeId)
      }
      delete store.nodeTemplates[nodeId]
    }
    await orca.storage.set(K_NODE_TEMPLATES, jsonSafe(store.nodeTemplates))
    await purgeTemplateBoard(`tpl-${id}`)
    await audit('template.delete', `${name}（${full ? '连带节点' : '仅模板'}${failed.length ? `，${failed.length} 个节点未删成功` : ''}）`)
    void refresh(true)
    return failed.length ? { ok: true, reason: `${failed.length} 个绑定节点未能删除（可能被 Orca 拒绝）` } : { ok: true }
  })

  /** 内置模板删除=隐藏；这里恢复。id 传 '*' 恢复全部。 */
  orca.panels.handle('canvas.templateRestore', async ({ id }) => {
    await ensureLoaded()
    if (!store.hiddenTpls.length) return { ok: false, reason: '没有被删除的内置模板' }
    store.hiddenTpls = id === '*' ? [] : store.hiddenTpls.filter((x) => x !== id)
    await orca.storage.set(K_HIDDEN_TPLS, jsonSafe(store.hiddenTpls))
    await audit('template.restore', id === '*' ? '全部内置模板' : id)
    return { ok: true }
  })

  orca.panels.handle('canvas.groupSave', async ({ id, name, members }) => {
    await ensureLoaded()
    const saved = id && store.groups.some((g) => g.id === id) ? id : `group:${Date.now().toString(36)}`
    if (store.groups.some((g) => g.id === saved)) {
      store.groups = store.groups.map((g) => (g.id === saved ? { ...g, name, members } : g))
    } else {
      store.groups.push({ id: saved, name, members })
    }
    await orca.storage.set(K_GROUPS, jsonSafe(store.groups))
    await audit(id ? 'group.update' : 'group.save', `${name}（${members.length} 个节点）`)
    void refresh(true)
    return { ok: true, id: saved } as const
  })

  orca.panels.handle('canvas.groupDelete', async ({ id }) => {
    await ensureLoaded()
    const g = store.groups.find((x) => x.id === id)
    store.groups = store.groups.filter((x) => x.id !== id)
    await orca.storage.set(K_GROUPS, jsonSafe(store.groups))
    if (g) await audit('group.delete', g.name)
    void refresh(true)
    return { ok: true } as const
  })

  orca.panels.handle('todo.resolve', async ({ id, resolution }) => {
    const gateId = id.startsWith('gate:') ? id.slice(5) : id
    const r = await testHooks.deps.run(['orchestration', 'gate-resolve', '--id', gateId, '--resolution', resolution], 15_000)
    if (!r.ok) return { ok: false, reason: r.message || r.code }
    await audit('todo.resolve', `${gateId}：${resolution}`)
    scheduleRefresh()
    return { ok: true }
  })

  orca.panels.handle('todo.reply', async ({ nodeId, text }) => {
    if (!lastSnapshot) await build()
    const node = lastSnapshot?.nodes.find((n) => n.id === nodeId)
    if (!node) return { ok: false, reason: '节点不存在，请刷新' }
    if (!node.sessionId) {
      return { ok: false, reason: '该节点是终端 Agent：画布不替代终端，请用“打开工作区”在终端里回复' }
    }
    const r = await testHooks.deps.run(['agent', 'send', node.sessionId, text], 15_000)
    if (!r.ok) return { ok: false, reason: r.message || r.code }
    await audit('todo.reply', `${node.name}：${text.slice(0, 60)}`)
    scheduleRefresh()
    return { ok: true }
  })

  orca.panels.handle('node.focus', async ({ nodeId }) => {
    if (!lastSnapshot) await build()
    const node = lastSnapshot?.nodes.find((n) => n.id === nodeId)
    if (!node) return { ok: false, reason: '节点不存在' }
    if (!node.worktreeId) return { ok: false, reason: '该 Bot 还没有工作区；接受创建卡片后即可打开' }
    try {
      await orca.host.call('workspace.open', { workspaceId: node.worktreeId })
      return { ok: true }
    } catch (error) {
      // Older/remote hosts: ask the owning host to wake the worktree instead.
      const r = await testHooks.deps.run(['worktree', 'activate', '--worktree', node.worktreeId], 20_000)
      if (r.ok) return { ok: true }
      return { ok: false, reason: errorMessage(error) }
    }
  })

  // ---- direct chat with the node's agent (需求: 节点里就能像会话里一样交互) ----
  // Deliver one message to a node: an existing session gets `agent send`; a workspace node
  // without a session yet (有项目/群聊但还没开始会话) is *started* — `agent launch --prompt`
  // opens its first session with this message. Bots without a worktree can't be launched from
  // here (they answer wakes/chats in Orca).
  async function deliver(node: CanvasNode, text: string, now = false): Promise<CliResult<unknown>> {
    if (node.sessionId) {
      const args = ['agent', 'send', node.sessionId, text]
      if (now) args.push('--now')
      return testHooks.deps.run(args, 15_000)
    }
    if (!node.worktreeId) return { ok: false, code: 'no_session', message: '该 Bot 由 Orca 管理，请在 Orca 里与它对话' }
    const agent = node.agent ?? (await testHooks.deps.agentsInstalled())[0] ?? 'omp'
    // 宿主原生 agent.launch（与 node.rerun 同通道）：免 spawn CLI。宿主 agent 枚举比
    // 实装列表窄（如 openclaw 不在列），失败一律退回 CLI 同一入口兜底。
    try {
      await workerApi?.host.call('agent.launch', { workspaceId: node.worktreeId, agent, prompt: text })
      return { ok: true, result: {} }
    } catch {
      /* fall through to the CLI, which relays the real failure */
    }
    return testHooks.deps.run(['agent', 'launch', '--agent', agent, '--worktree', node.worktreeId, '--prompt', text], 60_000)
  }

  orca.panels.handle('node.send', async ({ nodeId, text, now }) => {
    if (!lastSnapshot) await build()
    const node = lastSnapshot?.nodes.find((n) => n.id === nodeId)
    if (!node) return { ok: false, reason: '节点不存在' }
    const trimmed = text.trim()
    if (!trimmed) return { ok: false, reason: '消息不能为空' }
    const started = !node.sessionId && !!node.worktreeId
    const r = await deliver(node, trimmed, now)
    if (!r.ok) return { ok: false, reason: r.message || r.code }
    await audit('node.send', `${started ? '启动会话' : '发送'} ${node.name}：${trimmed.slice(0, 60)}`)
    scheduleRefresh()
    return { ok: true, started }
  })

  // Transcript + usage for the detail panel's chat tab. `agent read` gives the recent entries;
  // host `agent.listSessions` (history:read) adds message/token counts — the context/length bar.
  orca.panels.handle('node.chat', async ({ nodeId, limit }) => {
    if (!lastSnapshot) await build()
    const node = lastSnapshot?.nodes.find((n) => n.id === nodeId)
    if (!node) return { ok: false, reason: '节点不存在' }
    // A workspace node whose first session hasn't started yet: an empty transcript, not an
    // error — the chat box stays open and its first send starts the session.
    if (!node.sessionId) return { ok: true, entries: [], usage: null, agent: node.agent ?? null, state: null }
    const r = await testHooks.deps.run<{ entries?: ChatEntry[]; state?: string; agent?: string }>(
      ['agent', 'read', node.sessionId, '--limit', String(Math.min(Math.max(limit ?? 30, 1), 100))],
      15_000
    )
    if (!r.ok) return { ok: false, reason: r.message || r.code }
    let usage: SessionUsage | null = null
    try {
      const sessions = await orca.host.call('agent.listSessions', { limit: 200 })
      const hit = (sessions?.sessions ?? []).find((s) => s.sessionId === node.sessionId)
      if (hit) usage = { messageCount: hit.messageCount, totalTokens: hit.totalTokens, updatedAt: hit.updatedAt }
    } catch {
      /* usage bar is best-effort: history may not list this session */
    }
    return { ok: true, entries: r.result.entries ?? [], usage, agent: r.result.agent ?? node.agent ?? null, state: r.result.state ?? null }
  })

  // Attachment path Orca allows: no upload API exists, but an agent reads any file by path.
  // Copy the person's file into the node's workspace, then send a message pointing at it.
  orca.panels.handle('node.attach', async ({ nodeId, name, data, text }) => {
    if (!lastSnapshot) await build()
    const node = lastSnapshot?.nodes.find((n) => n.id === nodeId)
    if (!node) return { ok: false, reason: '节点不存在' }
    if (!node.path) return { ok: false, reason: '该节点还没有工作区，无法放附件' }
    const safe = name.replace(/[\\/:*?"<>|]/g, '_').slice(0, 120) || '附件'
    const dir = `${node.path.replace(/[\\/]+$/, '')}/.agent-canvas-uploads`
    const target = `${dir}/${Date.now().toString(36)}-${safe}`
    try {
      await mkdir(dir, { recursive: true })
      await writeFile(target, Buffer.from(data, 'base64'))
    } catch (error) {
      return { ok: false, reason: `无法写入附件：${errorMessage(error)}` }
    }
    const note = (text ?? '').trim()
    const message = `【画布附件】${note ? note + '\n' : ''}文件已放在：${target}（请读取它）`
    const r = await deliver(node, message)
    if (!r.ok) return { ok: false, reason: `附件已放但消息未送达：${r.message || r.code}`, path: target }
    await audit('node.attach', `${node.name}：${safe}`)
    scheduleRefresh()
    return { ok: true, path: target }
  })

  // The file already sits on disk somewhere the person can name: just reference it.
  orca.panels.handle('node.attachPath', async ({ nodeId, path, text }) => {
    if (!lastSnapshot) await build()
    const node = lastSnapshot?.nodes.find((n) => n.id === nodeId)
    if (!node) return { ok: false, reason: '节点不存在' }
    if (!existsSync(path)) return { ok: false, reason: `文件不存在：${path}` }
    const note = (text ?? '').trim()
    const message = `【画布附件】${note ? note + '\n' : ''}文件在：${path}（请读取它）`
    const r = await deliver(node, message)
    if (!r.ok) return { ok: false, reason: r.message || r.code }
    await audit('node.attachPath', `${node.name}：${path}`)
    scheduleRefresh()
    return { ok: true }
  })

  // ---- 项目/群聊 大框（ComfyUI 式容器） ----
  orca.panels.handle('frame.save', async ({ frame }) => {
    await ensureLoaded()
    if (!frame || !frame.id || !frame.name.trim()) return { ok: false, reason: '大框需要名称' }
    const rect = { x: Math.round(frame.x), y: Math.round(frame.y), w: Math.max(240, Math.round(frame.w)), h: Math.max(160, Math.round(frame.h)) }
    const clean: CanvasFrame = {
      id: frame.id,
      kind: frame.kind === 'group' ? 'group' : 'project',
      name: frame.name.trim().slice(0, 60),
      ...rect,
      project: frame.project ?? null,
      members: Array.isArray(frame.members) ? frame.members : [],
    }
    const at = store.frames.findIndex((f) => f.id === clean.id)
    if (at >= 0) store.frames[at] = clean
    else store.frames.push(clean)
    await orca.storage.set(k(K_FRAMES), jsonSafe(store.frames))
    return { ok: true, frame: clean }
  })

  orca.panels.handle('frame.delete', async ({ id }) => {
    await ensureLoaded()
    store.frames = store.frames.filter((f) => f.id !== id)
    await orca.storage.set(k(K_FRAMES), jsonSafe(store.frames))
    return { ok: true }
  })

  // 群聊框广播: one message into every chatting agent currently inside the box. Members are
  // geometric (kept fresh by canvas.layout); only nodes with a live session get a send.
  orca.panels.handle('frame.broadcast', async ({ id, text }) => {
    await ensureLoaded()
    const frame = store.frames.find((f) => f.id === id)
    if (!frame) return { ok: false, reason: '大框不存在' }
    const trimmed = text.trim()
    if (!trimmed) return { ok: false, reason: '消息不能为空' }
    if (!lastSnapshot) await build()
    let sent = 0
    for (const nodeId of frame.members ?? []) {
      const node = lastSnapshot?.nodes.find((n) => n.id === nodeId)
      if (!node?.sessionId) continue
      const r = await testHooks.deps.run(['agent', 'send', node.sessionId, trimmed], 15_000)
      if (r.ok) sent++
    }
    if (sent === 0) return { ok: false, reason: '框内没有可对话的 Agent 节点' }
    await audit('frame.broadcast', `${frame.name}：${sent} 个 Agent，${trimmed.slice(0, 40)}`)
    scheduleRefresh()
    return { ok: true, sent }
  })

  // 群聊框跳转：真正的群聊归 Orca 自己管（宿主未暴露创建口），框只引导到它的任务页。
  orca.panels.handle('frame.jump', async ({ id }) => {
    const frame = store.frames.find((f) => f.id === id)
    if (!frame) return { ok: false, reason: '大框不存在' }
    const r = await orca.host.call('commands.run', { action: 'view.tasks' }).catch(() => null)
    if (!r) return { ok: false, reason: 'Orca 未接受跳转命令' }
    return { ok: true }
  })

  // A 项目框 can create a real Orca project: register an existing folder, or clone a URL.
  orca.panels.handle('frame.addProject', async ({ name, path, cloneUrl }) => {
    if (path) {
      const r = await testHooks.deps.run<{ repoId?: string }>(['repo', 'add', '--path', path], 20_000)
      if (!r.ok) return { ok: false, reason: r.message || r.code }
      await audit('frame.addProject', `登记项目 ${name} ← ${path}`)
      return { ok: true, name }
    }
    if (cloneUrl) {
      const r = await testHooks.deps.run<{ project?: { id?: string } }>(
        ['project', 'setup-clone', '--project', name, '--host', 'local', '--url', cloneUrl],
        60_000
      )
      if (!r.ok) return { ok: false, reason: r.message || r.code }
      await audit('frame.addProject', `克隆项目 ${name} ← ${cloneUrl}`)
      return { ok: true, name }
    }
    return { ok: false, reason: '需要提供本地路径或 Git 地址' }
  })

  orca.panels.handle('node.create', async ({ kind, name, purpose, agent, projectId, hostId, template, x, y, from }) => {
    await ensureLoaded()
    if (kind === 'bot') {
      // Bot 创建只走 Orca 官方窗口（宿主没有任何建 bot 的编程接口——实测 HostMethods、
      // commands.run 白名单、深链、CLI 四通道全无，CLI 原文 "A bot can't create a bot"）：
      // worker 用无障碍树自动化把官方「新建 bot」对话框拉起来，点「创建」的仍是人。
      // 名称/职责只有复制节点、模板这类带名字的创建才有；「创建全新 Bot」不填任何东西
      //（botName 为空=盲开）：叫什么、干什么全在官方窗口里定，画布只记落点与连线意图。
      const botName = (name ?? '').replace(/\s*\n\s*/g, ' ').trim()
      const botPurpose = (purpose ?? '').replace(/\s*\n\s*/g, ' ').trim()
      const opened = await createBotViaOfficialDialog(botName, botPurpose, x, y, template, from)
      if (!opened.ok) return opened
      // 模板带的执行清单预先挂到真 bot 节点上（创建完成迁入 stepLists，进度条照常）。
      const tplSteps = TEMPLATES.find((t) => t.id === template)?.steps ?? store.userTpls.find((t) => t.id === template)?.steps
      if (tplSteps?.length && botName) {
        store.stepLists[`bot:${botName}`] = tplSteps.map((s) => ({ text: s, done: false }))
        await orca.storage.set(k(K_STEPS), jsonSafe(store.stepLists))
      }
      await audit('bot.create-official', `${botName || '（未命名）'}（已拉起官方新建 bot 窗口，等待创建）`)
      return { ok: true, openedDialog: true }
    }
    // Git 任务没有官方窗口兜底：名称/职责/项目必须在这里填齐。
    if (!name) return { ok: false, reason: '名称不能为空' }
    if (!projectId) return { ok: false, reason: '请选择项目（Git worktree 需要一个项目）' }
    // 建工作区必须走 CLI：host workspace.create 回 `identity:wt2:…` 命名空间的 id，
    // 而节点/layout/绑定全 keyed on `worktree ps` 的 `repoId::path`（实测同一工作区两个
    // id 对不上，节点会丢布局和绑定）；CLI 回 ps 格式 id，且本身就是 Orca 官方入口。
    const args = ['worktree', 'create', '--name', name, '--project', projectId]
    if (hostId) args.push('--host', hostId)
    if (agent) args.push('--agent', agent)
    if (purpose) args.push('--prompt', purpose)
    const r = await testHooks.deps.run<{ worktree?: { id?: string }; workspaceId?: string }>(args, 90_000)
    if (!r.ok) return { ok: false, reason: r.message || r.code }
    // 真机实测：`orca worktree create --json` 回 result.worktree.id ——旧代码读
    // workspaceId 拿到空串：worktree 建了但 layout/绑定全没记，节点永不上画布。
    const worktreeId = r.result.worktree?.id ?? r.result.workspaceId ?? ''
    if (worktreeId && x != null && y != null) {
      store.layout[worktreeId] = { x, y }
      await orca.storage.set(k(K_LAYOUT), jsonSafe(store.layout))
    }
    const tplForWt = template ? `tpl-${template}` : store.boardId !== MAIN_BOARD_ID ? store.boardId : null
    if (tplForWt && worktreeId) {
      store.nodeTemplates[worktreeId] = tplForWt
      await orca.storage.set(K_NODE_TEMPLATES, jsonSafe(store.nodeTemplates))
    }
    // 画布建的 Git 任务自动绑定：Orca 里对应的会话就此出现在画布上。
    if (worktreeId) await bindNode(worktreeId, 'canvas')
    await audit('worktree.create', `${name}${agent ? ` @ ${agent}` : ''}`)
    scheduleRefresh()
    return { ok: true, worktreeId }
  })

  orca.panels.handle('node.rerun', async ({ nodeId, mode }) => {
    if (!lastSnapshot) await build()
    const snapshot = lastSnapshot
    if (!snapshot) return { ok: false, reason: '请先刷新' }
    const targets = mode === 'self' ? [nodeId] : downstreamOf(snapshot, nodeId)
    const queued: string[] = []
    for (const id of targets) {
      const node = snapshot.nodes.find((n) => n.id === id)
      if (!node?.worktreeId || !node.agent) continue
      if (node.state === 'running') continue // never stack a second run on a live agent
      try {
        await orca.host.call('agent.launch', { workspaceId: node.worktreeId, agent: node.agent })
        queued.push(node.name)
      } catch (error) {
        orca.panels.post('canvas.error', { action: 'node.rerun', reason: `${node.name}: ${errorMessage(error)}` })
      }
    }
    await audit('node.rerun', `${mode === 'self' ? '重跑' : '重跑下游'} ${nodeId} → ${queued.join('、') || '无'}`)
    scheduleRefresh()
    return { ok: queued.length > 0, reason: queued.length ? undefined : '没有可重跑的节点（可能正在运行或缺少 Agent）', queued }
  })

  orca.panels.handle('node.trigger', async ({ nodeId, schedule, name }) => {
    if (!lastSnapshot) await build()
    const node = lastSnapshot?.nodes.find((n) => n.id === nodeId)
    if (!node?.worktreeId) return { ok: false, reason: '定时触发需要一个工作区；Bot 占位节点无法设置' }
    if (schedule === null) {
      const list = await orca.host.call('automation.list').catch(() => null)
      if (!list) return { ok: false, reason: '无法读取自动化列表' }
      for (const a of list.automations) {
        if (a.workspaceId === node.worktreeId && a.createdByThisPlugin) {
          await orca.host.call('automation.delete', { automationId: a.id }).catch(() => undefined)
        }
      }
      await audit('node.trigger', `清除 ${node.name} 的画布定时触发`)
      scheduleRefresh()
      return { ok: true }
    }
    if (!node.agent) return { ok: false, reason: '节点没有可启动的 Agent，无法定时唤醒' }
    const automationName = name ?? `画布定时 · ${node.name}`
    try {
      await orca.host.call('automation.create', {
        name: automationName,
        prompt: `按你的职责继续推进当前任务（画布定时触发：${automationName}）。`,
        agent: node.agent,
        workspaceId: node.worktreeId,
        schedule,
      })
    } catch (error) {
      return { ok: false, reason: errorMessage(error) }
    }
    await audit('node.trigger', `${node.name} 定时 ${schedule}`)
    scheduleRefresh()
    return { ok: true }
  })

  orca.panels.handle('canvas.templates', async () => {
    await ensureLoaded()
    // A saved group drops back onto the canvas to re-create its nodes (doc P1-14).
    const fromGroups: CanvasTemplate[] = store.groups.map((g) => ({
      id: g.id,
      kind: 'group' as const,
      name: `流程：${g.name}`,
      purpose: `可复用流程分组，含 ${g.members.length} 个节点`,
      steps: g.members,
      members: g.members.map((nodeId) => {
        const live = lastSnapshot?.nodes.find((n) => n.id === nodeId)
        return { name: live?.name ?? nodeId, purpose: live?.purpose, agent: live?.agent ?? null }
      }),
    }))
    const fromUser: CanvasTemplate[] = store.userTpls.map((t) => ({
      id: t.id,
      kind: 'user' as const,
      name: t.name,
      purpose: t.purpose,
      steps: t.steps,
    }))
    const hidden = new Set(store.hiddenTpls)
    // jsonSafe: a member whose node left the snapshot carries purpose: undefined, and the host
    // rejects a non-JSON response — the panel then sees no templates at all.
    return jsonSafe({
      templates: [...TEMPLATES.filter((t) => !hidden.has(t.id)), ...fromGroups, ...store.flows, ...fromUser],
      // 被删除的内置模板：面板给一个恢复入口，删掉的内置并不是永久消失。
      hiddenBuiltins: TEMPLATES.filter((t) => hidden.has(t.id)).map((t) => ({ id: t.id, name: t.name })),
    })
  })


  // ---- model / effort (Orca exposes these; the panel asks for them) ----
  type ModelRow = { id: string; label?: string; description?: string; isDefault?: boolean; efforts?: { value: string; label: string }[]; effortsKnown?: boolean; defaultEffort?: string }
  /** Strip undefined fields: the host validates the response as a JsonValue and undefined fails it. */
  function modelRows(rows: ModelRow[] | undefined): ModelRow[] {
    return (rows ?? []).map((m) => {
      const out: ModelRow = { id: m.id }
      if (m.label !== undefined) out.label = m.label
      if (m.description !== undefined) out.description = m.description
      if (m.isDefault !== undefined) out.isDefault = m.isDefault
      if (m.efforts !== undefined) out.efforts = m.efforts
      if (m.effortsKnown !== undefined) out.effortsKnown = m.effortsKnown
      if (m.defaultEffort !== undefined) out.defaultEffort = m.defaultEffort
      return out
    })
  }

  // Orca rejects `agent models --agent <x>` for agents without a model dimension
  // (capability_unsupported). The picker must keep showing that agent and let the user
  // proceed without a model choice, so the CLI error is swallowed here.
  orca.panels.handle('agent.models.soft', async ({ agent }) => {
    const args = ['agent', 'models']
    if (agent) args.push('--agent', agent)
    const r = await orcaCli<{ models?: ModelRow[] }>(args, 30_000)
    if (!r.ok) return { ok: true, models: [], reason: r.message }
    return { ok: true, models: modelRows(r.result.models) }
  })

  // The agents actually installed on this machine, so the picker only offers what can run
  // (Orca updates or a new install change the list; every open re-reads it).
  orca.panels.handle('agent.installed', async () => {
    const agents = await testHooks.deps.agentsInstalled()
    return { ok: true, agents }
  })

  /** 从已创建中选取的目录：Orca 侧的 Bot 与会话（agent.listSessions 按 workspace 归并），
   *  每条带 bound 标记（已绑定=已在画布上）。绑定模型下，未绑定的 Orca 会话不上画布，
   *  要显式接入（node.bind）才出现。读的是 Orca 实时数据，不是画布节点列表。 */
  orca.panels.handle('canvas.catalog', async () => {
    await ensureLoaded()
    // 新建卡正在打开：后台把 ＋ 索引预热好（见 guiPrime），用户挑选项的功夫读完树，
    // 点「创建全新 Bot」就不用现场遍历了。不 await——名册不能被一次树读拖慢。
    guiPrime()
    const bound = store.bindings ?? {}
    // 三路数据互不依赖：串行实测 ~1.1s（botList 158ms + listSessions + worktree ps 240ms
    // 各自都要起 Orca 连接），并行后一个 round-trip。
    type SessionRow = { sessionId: string; agent: string; title: string; workspaceId: string | null; updatedAt: number; running: boolean }
    const [bots, sessionsR, ps] = await Promise.all([
      testHooks.deps.botList(),
      orca.host.call('agent.listSessions', { limit: 200 }).catch(() => null), // 老宿主/无权限：目录只剩 Bot 一项可接入
      testHooks.deps.worktreePs(),
    ])
    if (bots === null) return jsonSafe({ ok: false, reason: 'orca bot list 不可用', bots: [], sessions: [] })
    // 会话按 workspace 归并：一个工作区一个可接入节点（id 就是画布节点 id）。
    const byWs = new Map<string, SessionRow>()
    for (const s of sessionsR?.sessions ?? []) {
      if (!s.workspaceId) continue
      const cur = byWs.get(s.workspaceId)
      if (!cur || s.updatedAt > cur.updatedAt) byWs.set(s.workspaceId, s)
    }
    // A bot that owns a bot-home worktree IS that worktree's node on the canvas (id =
    // worktreeId), NOT `bot:<name>` — mirroring buildScene step 2. Offering `bot:<name>` for
    // such a bot creates a binding that never renders (实测: 「已接入」toast 成功、画布无节点，
    // 自动排布也不动它). Give the real id so the pick actually shows a node.
    const homeOf = new Map<string, string>()
    for (const wt of ps ?? []) if (wt.botHome && wt.bot) homeOf.set(wt.bot, wt.worktreeId)
    const seen = new Set<string>()
    const botRows = bots.map((b) => {
      const id = homeOf.get(b.name) ?? `bot:${b.name}`
      seen.add(id)
      return { id, name: b.name, agent: b.agent ?? null, specialty: (b.specialty ?? '').slice(0, 80), bound: bound[id] != null }
    })
    return jsonSafe({
      ok: true,
      bots: botRows,
      // 会话去重：bot-home 工作区已由上面的 bot 条目代表，别在「会话」里再列一遍同一节点。
      sessions: [...byWs.values()].filter((s) => !seen.has(s.workspaceId!)).map((s) => ({
        id: s.workspaceId as string,
        name: s.title || s.workspaceId!,
        agent: s.agent,
        updatedAt: s.updatedAt,
        running: s.running,
        bound: bound[s.workspaceId!] != null,
      })),
    })
  })

  /** 把 Orca 侧的 Bot/会话接入画布（=绑定）。已绑定的直接返回 ok（幂等）。
   *  id 是画布节点 id（bot:<名> 或 <workspaceId>）；存在性由调用方的 canvas.catalog 保证。 */
  orca.panels.handle('node.bind', async ({ id, x, y }) => {
    await ensureLoaded()
    if (!id) return { ok: false, reason: '缺少节点 id' }
    if ((store.bindings ?? {})[id] == null) {
      await bindNode(id, 'adopt')
      if (x != null && y != null) {
        store.layout[id] = { x, y }
        await orca.storage.set(k(K_LAYOUT), jsonSafe(store.layout))
      }
      await audit('node.bind', `接入 ${id}`)
      scheduleRefresh()
    }
    return { ok: true }
  })

  /** 解除绑定：节点从画布消失，Orca 里的会话/Bot 原样保留。 */
  orca.panels.handle('node.unbind', async ({ id }) => {
    await ensureLoaded()
    if ((store.bindings ?? {})[id] == null) return { ok: false, reason: '该节点没有绑定记录' }
    delete (store.bindings ?? {})[id]
    delete store.layout[id]
    // 以后再绑回来不该被旧的"隐藏"状态挡住。
    store.hidden = store.hidden.filter((h) => h !== id)
    await persistBindings()
    await orca.storage.set(k(K_LAYOUT), jsonSafe(store.layout))
    await orca.storage.set(k(K_HIDDEN), jsonSafe(store.hidden))
    await audit('node.unbind', `解绑 ${id}（Orca 侧不受影响）`)
    scheduleRefresh()
    return { ok: true }
  })

  // The model / effort actually saved for a bot: Orca stages the pick on the bot's session
  // record (agent_session_records.stagedTargetSelection.options) until the next chat turn.
  // bot list / bot.json only carry the agent, so read the session record directly. The record
  // is keyed by workspaceId (location.workspaceId), which equals the node's worktreeId.
  orca.panels.handle('agent.current', async ({ nodeId }) => {
    if (!lastSnapshot) await refresh(false)
    const node = lastSnapshot?.nodes.find((n) => n.id === nodeId)
    if (!node?.bot || !node.worktreeId) return { ok: true }
    const home = process.env.USERPROFILE ?? process.env.HOME ?? ''
    const dbPath = `${home}\\AppData\\Roaming\\orca\\agent-session-domain.db`
    try {
      const db = new DatabaseSync(dbPath, { readOnly: true })
      try {
        const rows = db.prepare('select record_json from agent_session_records').all()
        for (const row of rows) {
          const rec = JSON.parse(String(row.record_json)) as { location?: { workspaceId?: string }; stagedTargetSelection?: { options?: { model?: string; effort?: string } } }
          if (rec.location?.workspaceId !== node.worktreeId) continue
          const opts = rec.stagedTargetSelection?.options
          if (!opts) continue
          return { ok: true, ...(opts.model ? { model: opts.model } : {}), ...(opts.effort ? { effort: opts.effort } : {}) }
        }
      } finally {
        db.close()
      }
    } catch {
      /* best-effort: the picker falls back to the agent's default model */
    }
    return { ok: true }
  })

  orca.panels.handle('agent.modelSet', async ({ nodeId, model, effort, agent }) => {
    if (!lastSnapshot) await refresh(false)
    const node = lastSnapshot?.nodes.find((n) => n.id === nodeId)
    if (!node) return { ok: false, reason: '节点不存在' }
    if (node.bot) {
      const args = ['bot', 'set', '--bot', node.bot]
      if (agent) args.push('--agent', agent)
      if (model) args.push('--model', model)
      // Orca: --effort requires --model; a choice left out keeps its current value.
      if (model && effort) args.push('--effort', effort)
      const r = await orcaCli(args, 30_000)
      if (!r.ok) return { ok: false, reason: r.message }
      await audit('bot.set', `${node.bot} → ${agent ?? node.agent ?? '默认'} / ${model ?? '默认模型'}${model && effort ? `/${effort}` : ''}`)
      scheduleRefresh()
      return { ok: true }
    }
    if (!node.worktreeId) return { ok: false, reason: '该节点还没有工作区，无法切换模型' }
    const args = ['agent', 'launch', '--agent', agent ?? node.agent ?? 'omp', '--worktree', node.worktreeId]
    if (model) {
      args.push('--model', model)
      // Orca: --effort requires --model.
      if (effort) args.push('--effort', effort)
    }
    const r = await orcaCli(args, 60_000)
    if (!r.ok) return { ok: false, reason: r.message }
    await audit('agent.relaunch', `${node.name} → ${agent ?? node.agent ?? '默认'} / ${model ?? '默认模型'}${model && effort ? `/${effort}` : ''}`)
    scheduleRefresh()
    return { ok: true }
  })

  // Import a flow file (from 导出流程): stored as a reusable flow template, no nodes created yet.
  orca.panels.handle('flow.import', async ({ name, members, edges }) => {
    await ensureLoaded()
    if (!name || members.length === 0) return { ok: false, reason: '导入内容缺少名称或节点' }
    const id = `flow:${Date.now().toString(36)}`
    store.flows.push({
      id,
      kind: 'flow',
      name,
      purpose: `导入的流程，含 ${members.length} 个节点`,
      steps: members.map((m) => m.name),
      members,
      flowEdges: edges,
    })
    await orca.storage.set(K_FLOWS, jsonSafe(store.flows))
    await audit('flow.import', `${name}（${members.length} 个节点）`)
    return { ok: true, id }
  })

  // Drop a flow template: existing bots land on the grid immediately (bound + placed); missing
  // bots go through the SAME official-dialog path as node.create — but the official window is
  // one-at-a-time human confirmation, so only the first missing member's dialog is opened and
  // the rest are returned for the person to repeat (the canvas cannot drive N confirm dialogs).
  orca.panels.handle('flow.drop', async ({ id, x, y }) => {
    await ensureLoaded()
    const flow: CanvasTemplate | undefined = store.flows.find((f) => f.id === id) ?? store.groups.map(groupAsFlow).find((f) => f.id === id)
    if (!flow?.members || flow.members.length === 0) return { ok: false, created: 0, reason: '该流程没有可创建的节点' }
    const bots = await testHooks.deps.botList()
    const alive = new Set((bots ?? []).map((b) => b.name))
    let placed = 0
    const missing: string[] = []
    for (let i = 0; i < flow.members.length; i++) {
      const member: FlowMember = flow.members[i]
      const spot = { x: x + (i % 3) * 260, y: y + Math.floor(i / 3) * 170 }
      const purpose = member.purpose ?? flow.purpose
      if (alive.has(member.name)) {
        // 已存在的 bot：直接接入画布并按网格摆位（它的节点本就来自 Orca 列表）。
        const botId = `bot:${member.name}`
        await bindNode(botId, 'canvas')
        store.layout[botId] = spot
        placed++
      } else {
        missing.push(member.name)
      }
    }
    if (placed > 0) await orca.storage.set(k(K_LAYOUT), jsonSafe(store.layout))
    let openedDialog = false
    let dialogReason = ''
    const registered: string[] = []
    if (missing.length > 0) {
      // 官方窗口一次只能确认一个：给首个缺失成员拉窗预填；它的意图记成后，其余成员登记
      // 待创建意图（同样预置网格落点，用户在窗口里逐个创建后自动上画布）。一窗未开就
      // 一个意图都不记——没有窗口可确认的"待创建"只会造成幽灵等待。
      for (let i = 0; i < flow.members.length; i++) {
        const member = flow.members[i]
        if (alive.has(member.name)) continue
        const spot = { x: x + (i % 3) * 260, y: y + Math.floor(i / 3) * 170 }
        const purpose = member.purpose ?? flow.purpose
        if (!openedDialog) {
          const opened = await createBotViaOfficialDialog(member.name, purpose, spot.x, spot.y)
          if (!opened.ok) {
            dialogReason = opened.reason ?? '官方新建 bot 窗口未能打开'
            continue
          }
          openedDialog = true
          registered.push(member.name)
        } else {
          await registerPendingBot(member.name, purpose, spot.x, spot.y)
          registered.push(member.name)
        }
      }
    }
    if (placed === 0 && registered.length === 0) {
      return { ok: false, created: 0, reason: dialogReason || '未能创建任何节点：确认 Orca 侧边栏 Bots 区可见后重试' }
    }
    await audit('flow.drop', `${flow.name} → ${placed} 个已接入${registered.length ? `，${registered.length} 个待创建（官方窗口逐个确认）` : ''}`)
    void refresh(true)
    return { ok: true, created: placed + registered.length, openedDialog, missing: registered, reason: dialogReason || undefined }
  })

  function groupAsFlow(g: CanvasGroup): CanvasTemplate {
    return {
      id: g.id,
      kind: 'group',
      name: `流程：${g.name}`,
      purpose: `可复用流程分组，含 ${g.members.length} 个节点`,
      steps: g.members,
      members: g.members.map((nodeId) => {
        const live = lastSnapshot?.nodes.find((n) => n.id === nodeId)
        return { name: live?.name ?? nodeId, purpose: live?.purpose, agent: live?.agent ?? null }
      }),
    }
  }



  // Log overview: the workspace's terminals, newest tail of each (bounded, doc P0-3).
  orca.panels.handle('node.log', async ({ nodeId, maxLines = 40 }) => {
    if (!lastSnapshot) await build()
    const node = lastSnapshot?.nodes.find((n) => n.id === nodeId)
    if (!node?.worktreeId) return { lines: [], reason: '该节点没有工作区终端' }
    try {
      const listing = await orca.host.call('terminal.list', { workspaceId: node.worktreeId })
      const tails = await Promise.all(
        listing.terminals.slice(0, 3).map(async (t) => {
          try {
            const out = await orca.host.call('terminal.read', { terminalId: t.id, maxLines })
            return `── ${t.title ?? t.id} ──\n${out.lines.join('\n')}`
          } catch {
            return ''
          }
        })
      )
      const lines = tails.filter((x) => x).join('\n').split('\n')
      return { lines: lines.slice(-maxLines * 3) }
    } catch (error) {
      return { lines: [], reason: errorMessage(error) }
    }
  })

  // 项目接入画布: `orca repo add --path` 注册现有目录为项目（Orca 自己的登记通道）。
  orca.panels.handle('project.add', async ({ path }) => {
    const p = String(path ?? '').trim()
    if (!p) return { ok: false, reason: '请填写项目路径' }
    const r = await testHooks.deps.run<{ repo?: { displayName?: string; name?: string } }>(
      ['repo', 'add', '--path', p, '--json'],
      60_000,
    )
    if (!r.ok) return { ok: false, reason: r.message || r.code }
    // `orca repo add --json` answers { result: { repo: { displayName, ... } } }.
    const name = r.result?.repo?.displayName ?? r.result?.repo?.name ?? p
    await audit('project.add', p)
    scheduleRefresh()
    return { ok: true, name }
  })

  // ---- 更新渠道 ----
  // 只汇报、不安装：比对已装版本与仓库 tag，交给面板提示；真正的更新由 Orca 自己完成
  // （orca plugin update / 重装）。没有新增能力，批准清单里的权限一项不变。
  // A periodic check sends no input, and Orca hands the handler `null` for that, so the params
  // are read off a fallback rather than destructured (`= {}` would not catch null).
  orca.panels.handle('plugin.updateCheck', async (params) => {
    const { force, dismiss } = params ?? {}
    if (dismiss) {
      await orca.storage.set(K_UPDATE, dismiss)
      return { ok: true }
    }
    const channel = String((await orca.settings.get()).updateChannel ?? 'stable')
    if (channel === 'off') return { ok: true, channel, latest: null }
    const own = await testHooks.deps.ownManifest()
    if (!own) return { ok: false, channel, reason: '读不到本插件的版本与仓库' }
    const seen = await orca.storage.get(K_UPDATE)
    const raw = await testHooks.deps.fetchJson(own.tagsApi)
    if (!Array.isArray(raw)) return { ok: false, channel, current: own.version, reason: '更新源不可达' }
    const tags = raw as { name?: unknown }[]
    const [maj, min] = own.version.split('.').map(Number)
    // 稳定渠道只收同主同次的补丁版；体验渠道收同主版的任意更新。
    const wanted = tags
      .map((t) => (typeof t?.name === 'string' ? t.name.replace(/^v/, '') : ''))
      .filter((v) => /^\d+\.\d+\.\d+$/.test(v))
      .filter((v) => {
        const [a, b] = v.split('.').map(Number)
        return channel === 'beta' ? a === maj : a === maj && b === min
      })
      .filter((v) => compareSemver(v, own.version) > 0)
      .sort(compareSemver)
    const latest = wanted.length ? wanted[wanted.length - 1] : null
    if (!latest || (!force && seen === latest)) return { ok: true, channel, current: own.version, latest: null }
    const key = `${new URL(own.tagsApi).pathname.split('/').filter(Boolean)[1]}.agent-canvas`
    return { ok: true, channel, current: own.version, latest, url: own.releasesPage, command: `orca plugin update ${key}` }
  })

  // A bot's own files are the source of truth for duty and memory (doc §3: no second ledger).
  // The worker runs on the desktop as the user, so it reads and writes Orca's bot folder.
  orca.panels.handle('bot.file', async ({ bot, file, text }) => {
    const node = lastSnapshot?.nodes.find((n) => n.bot === bot)
    const dir = node?.path
    if (!dir) return { ok: false, reason: '找不到该 Bot 的目录（需要 Bot 的工作区节点）' }
    const target = `${dir}/${file}.md`
    if (text === undefined) {
      try {
        return { ok: true, text: await readFile(target, 'utf8') }
      } catch (error) {
        return { ok: false, reason: errorMessage(error) }
      }
    }
    try {
      await writeFile(target, text, 'utf8')
    } catch (error) {
      return { ok: false, reason: errorMessage(error) }
    }
    await audit('bot.file', `${bot}/${file}.md 已更新`)
    scheduleRefresh()
    return { ok: true }
  })

  orca.panels.handle('canvas.patch', async ({ layout, edges, groups }) => {
    await ensureLoaded()
    if (layout) {
      store.layout = layout
      await orca.storage.set(k(K_LAYOUT), jsonSafe(store.layout))
    }
    if (edges) {
      store.edges = edges
      await orca.storage.set(k(K_EDGES), jsonSafe(edges))
    }
    if (groups) {
      store.groups = groups
      await orca.storage.set(K_GROUPS, jsonSafe(groups))
    }
    void refresh(true)
    return { ok: true } as const
  })

  // Canvas fullscreen borrows Orca's own chrome toggle (host API `commands.run`): the person
  // pointed at the left sidebar and asked for it gone. Left only — `toggle` flips whatever
  // state a sidebar is in, so touching one they had already closed would open it instead.
  const CHROME_TOGGLES = ['sidebar.left.toggle'] as const

  orca.panels.handle('canvas.chrome', async ({ hide }) => {
    if (hide) {
      if (hiddenChrome.length > 0) return { ok: true } as const
      const ran: string[] = []
      for (const action of CHROME_TOGGLES) {
        const r = await orca.host.call('commands.run', { action }).catch(() => null)
        if (r) ran.push(action)
      }
      hiddenChrome = ran
      if (ran.length === 0) return { ok: false, reason: 'Orca 未接受隐藏侧边栏的命令' }
      return { ok: true } as const
    }
    const restore = [...hiddenChrome].reverse()
    hiddenChrome = []
    for (const action of restore) {
      await orca.host.call('commands.run', { action: action as (typeof CHROME_TOGGLES)[number] }).catch(() => undefined)
    }
    return { ok: true } as const
  })

  workerApi = orca

  // Keep the panel's icon/mascot stores synced with the installed Orca (Orca update → new assets).
  void syncIconsToStorage().catch(() => undefined)
  void syncBotMascots().catch(() => undefined)
  // Bot folders are plain files Orca writes on its own schedule; poll them so avatar/name
  // changes made outside the canvas still land here (Orca exposes no bot-changed event).
  void syncBotAvatars().catch(() => undefined)
  // Unref'd so the poll never keeps a test process alive.
  setInterval(() => void syncBotAvatars().catch(() => undefined), 30_000).unref?.()
  // 待创建 bot 的看守回调：bot 在官方窗口被创建出来后返回 true（build 顺带销意图），
  // 意图清空同样返回 true（撤表）。
  pendingWatcherTick = async () => {
    if (await prunePending()) await refresh(true)
    if (store.pending.length === 0) return true
    const bots = await testHooks.deps.botList()
    if (!bots) return false
    // 带名字的看它出现没有；盲开的看基线名单外有没有新名字（认领在 build 里做）。
    const names = new Set(bots.map((b) => b.name))
    if (!store.pending.some((p) => (p.name ? names.has(p.name) : bots.some((b) => !p.seen?.includes(b.name))))) return false
    await refresh(true)
    return store.pending.length === 0
  }
  // 上一次会话没跑完的待创建意图（worker 中途被卸）：这里补看一次，已存在的立即接入。
  void (async () => {
    if (store.pending.length === 0) return
    const bots = await testHooks.deps.botList()
    const names = new Set((bots ?? []).map((b) => b.name))
    if (bots && store.pending.some((p) => (p.name ? names.has(p.name) : bots.some((b) => !p.seen?.includes(b.name))))) await refresh(true)
    else ensurePendingWatcher()
  })().catch(() => undefined)

  // First paint: warm the snapshot so the panel's first request answers fast.
  void refresh(false).catch((error) => orca.log(`first refresh failed: ${errorMessage(error)}`))
}

/** Orca awaits this (≤2s) before unloading the worker: never leave its sidebars hidden. */
export async function deactivate(): Promise<void> {
  clearInterval(pendingTimer)
  pendingTimer = null
  pendingWatcherTick = null
  const orca = workerApi
  const restore = [...hiddenChrome].reverse()
  hiddenChrome = []
  if (!orca) return
  for (const action of restore) {
    await orca.host.call('commands.run', { action: action as 'sidebar.left.toggle' }).catch(() => undefined)
  }
}

function downstreamOf(snapshot: Snapshot, startId: string): string[] {
  const out = new Map<string, string[]>()
  for (const e of snapshot.edges) {
    const list = out.get(e.from)
    if (list) list.push(e.to)
    else out.set(e.from, [e.to])
  }
  const seen = new Set<string>([startId])
  const stack = [startId]
  while (stack.length) {
    for (const next of out.get(stack.pop() as string) ?? []) {
      if (!seen.has(next)) {
        seen.add(next)
        stack.push(next)
      }
    }
  }
  seen.delete(startId)
  return [...seen]
}

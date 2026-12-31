// 入口：接线 Orca 帧事件、数据流、工具栏、键盘快捷键与全屏。
/* global orca */
'use strict'
import { ask, board, cam, live, nodeSize, persistEdits, persistFrames, persistView, pushHistory, redo, sel, STATES, ui, undo, view, toast, clearCssCache } from './state.js'
import { centerOn, computeBounds, draw, fitView, focusRect, nodePosOf, resize, worldToScreen } from './render.js'
import { layoutMenuItems, applyI18n, askChoice, askConfirm, askText, buildCtxMenu, closeDrawer, hideCtxMenu, openCreate, openDrawer, openEdgeDetail, openFlowImport, openLinkDropMenu, openModelPicker, promptEdgeLabel, readAsBase64, renderGroups, renderInbox, renderTemplates } from './ui.js'
import { fitFramesToMembers, layoutVertical, otherFrameNodeIds, relayoutFrame, scopeBounds, smartLayout } from './layout.js'
import { iconUri } from './model-icons.js'

const $ = (id) => document.getElementById(id)
const app = $('app')
const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)')
ui.reduceMotion = reduceMotion.matches
document.documentElement.classList.toggle('reduce-motion', reduceMotion.matches)
reduceMotion.addEventListener('change', (e) => {
  ui.reduceMotion = e.matches
  document.documentElement.classList.toggle('reduce-motion', e.matches)
})

// ---------- data flow ----------
function ingest(payload) {
  if (!payload) return
  if (payload.boardId && payload.boardId !== board.id) {
    // The worker answered for another board (a template switch landed first): adopt it and
    // re-read, so this frame never mixes two boards' nodes.
    board.id = payload.boardId
    void refresh()
    return
  }
  const snapshot = payload.snapshot
  const nextOrder = []
  const seen = new Set()
  for (const node of snapshot.nodes) {
    const prev = live.nodes.get(node.id)
    live.nodes.set(node.id, prev ? Object.assign(prev, node) : node)
    nextOrder.push(node.id)
    seen.add(node.id)
  }
  for (const id of [...live.nodes.keys()]) {
    if (!seen.has(id)) live.nodes.delete(id)
  }
  // Stable order: keep existing positions, append new nodes; sort only on first fill.
  live.order = nextOrder
  live.edges = snapshot.edges
  live.todos = snapshot.todos
  live.groups = payload.groups ?? live.groups
  live.hosts = snapshot.hosts
  live.agents = snapshot.agents ?? live.agents
  live.projects = snapshot.projects ?? live.projects
  live.warnings = snapshot.warnings ?? []
  live.audit = payload.audit ?? live.audit
  live.generatedAt = snapshot.generatedAt
  live.routing = payload.routing ?? live.routing
  live.hidden = payload.hidden ?? live.hidden
  live.frames = payload.frames ?? live.frames
  // notes ride on the node objects; the worker merges them into `detail` for display.
  for (const node of snapshot.nodes) node.note = payload.notes?.[node.id]
  live.offerSteps = {}
  for (const node of snapshot.nodes) {
    if (node.source === 'offer') live.offerSteps[node.id] = node.steps
  }

  // The panel owns positions while dragging; adopt stored ones only when we have none of our
  // own or already agree, so a slow reply can never clobber an in-flight drag.
  if (payload.layout && !ui.dragging) {
    for (const [id, pos] of Object.entries(payload.layout)) {
      const local = live.layout.get(id)
      const same = local && Math.abs(local.x - pos.x) < 0.5 && Math.abs(local.y - pos.y) < 0.5
      if (!local || same) live.layout.set(id, pos)
    }
  }
  if (payload.views) {
    for (const [id, v] of Object.entries(payload.views)) {
      if (ui.viewDirty.has(id)) continue // our own edits are authoritative until they land
      const local = live.views[id]
      const same = local && local.w === v.w && local.h === v.h && local.font === v.font && local.expanded === v.expanded
      if (!local || same) live.views[id] = v
    }
  }
  if (placeUnpositioned()) void ask('canvas.layout', { layout: Object.fromEntries(live.layout) }).catch?.(() => undefined)

  for (const [id, node] of live.nodes) node._hidden = !visible(node)
  $('warnbar').hidden = live.warnings.length === 0
  $('warnbar').textContent = live.warnings.join(' · ')
  $('empty').hidden = live.order.length > 0
  renderInbox()
  renderGroups()
  buildFilters()
  if (ui.drawer && live.nodes.has(ui.drawer)) openDrawer(ui.drawer)
  draw()
}

/** Fresh nodes get a slot in the current viewport grid; returns true when any was placed.
 *  A pile of nodes at one point reads as a broken canvas, so this must never collapse. */
function placeUnpositioned() {
  const missing = live.order.filter((id) => !live.layout.has(id))
  if (missing.length === 0) return false
  const rect = $('view').getBoundingClientRect()
  const center = { x: (-cam.x + rect.width / 2) / cam.scale, y: (-cam.y + rect.height / 2) / cam.scale }
  const columns = Math.max(3, Math.min(6, Math.ceil(Math.sqrt(missing.length))))
  const existing = live.order.length - missing.length
  missing.forEach((id, i) => {
    const slot = existing + i
    live.layout.set(id, { x: center.x + (slot % columns) * 300 - (columns * 300) / 2 + 150, y: center.y + Math.floor(slot / columns) * 190 - 190 })
  })
  return true
}

let filterTimer
function visible(node) {
  const state = $('filterState').value
  const host = $('filterHost').value
  const agent = $('filterAgent').value
  if (state && node.state !== state) return false
  if (host && node.host !== host) return false
  if (agent && node.agent !== agent) return false
  const q = $('search').value.trim().toLowerCase()
  if (q && !`${node.name} ${node.purpose ?? ''} ${node.bot ?? ''} ${node.summary ?? ''}`.toLowerCase().includes(q)) return false
  return true
}

function reapplyFilter() {
  clearTimeout(filterTimer)
  filterTimer = setTimeout(() => {
    for (const [id, node] of live.nodes) node._hidden = !visible(node)
    let shown = 0
    for (const id of live.order) if (!live.nodes.get(id)._hidden) shown++
    draw()
    if ($('search').value.trim()) toast(view.t('matchCount', shown))
  }, 200)
}

function buildFilters() {
  syncOptions($('filterState'), [...new Set([...live.nodes.values()].map((n) => n.state))].map((s) => [s, view.stateLabel(s)]), view.t('allStates'))
  syncOptions($('filterHost'), live.hosts.map((h) => [h.id, h.name || h.id]), view.t('allHosts'))
  syncOptions($('filterAgent'), [...new Set([...live.nodes.values()].map((n) => n.agent).filter(Boolean))].map((a) => [a, a]), view.t('allAgents'))
}

function syncOptions(select, entries, firstLabel) {
  const current = select.value
  select.innerHTML = ''
  const first = document.createElement('option')
  first.value = ''
  first.textContent = firstLabel
  select.append(first)
  for (const [value, label] of entries) {
    const option = document.createElement('option')
    option.value = value
    option.textContent = label
    select.append(option)
  }
  if (current && [...select.options].some((o) => o.value === current)) select.value = current
}

async function loadTemplates() {
  const answer = await ask('canvas.templates', {})
  if (answer?.templates) {
    live.templates = answer.templates
    live.hiddenBuiltins = answer.hiddenBuiltins ?? []
    renderTemplates()
  }
}
window.__canvasReloadTemplates = loadTemplates
// 新建节点对话框里的「群聊」直接开一个群聊大框（对话框没有 ctxActions 的作用域）。
window.__canvasNewFrame = (kind, x, y) => ctxActions().newFrame(kind, x, y)
// 新建项目成功后立刻重取快照，让项目下拉与画布看到新项目。
window.__canvasRefresh = () => refresh()

async function refresh() {
  const payload = await ask('canvas.state', { boardId: board.id })
  if (payload) ingest(payload)
}

orca.plugin.on('canvas.changed', (payload) => ingest(payload))
orca.plugin.on('canvas.error', ({ action, reason }) => toast(`${action}: ${reason}`, true))
// 后台代发把卡片送出去了才提示"去点确认"：点击本身早已秒回（占位先上画布）。
orca.plugin.on('canvas.offerSent', ({ name, bot, chatOpened }) =>
  toast(`「${name}」的创建卡片已发出：${chatOpened ? view.t('createdChatOpened', bot) : view.t('createdViaBot', bot)}`)
)
orca.on('theme', () => {
  clearCssCache()
  draw()
})

// ---------- toolbar ----------
$('search').addEventListener('input', reapplyFilter)
$('filterState').addEventListener('change', reapplyFilter)
$('filterHost').addEventListener('change', reapplyFilter)
$('filterAgent').addEventListener('change', reapplyFilter)
$('btnUndo').addEventListener('click', () => {
  if (!undo()) toast('—')
})
$('btnRedo').addEventListener('click', () => {
  if (!redo()) toast('—')
})
$('btnLayout').addEventListener('click', () => autoLayout({ scope: 'all' }))
$('btnNew').addEventListener('click', () => openCreate(null))
$('btnRefresh').addEventListener('click', async () => {
  $('btnRefresh').disabled = true
  await refresh()
  await loadTemplates()
  void checkUpdate(true)
  $('btnRefresh').disabled = false
})
$('btnHelp').addEventListener('click', showHelp)
$('helpClose').addEventListener('click', hideHelp)
$('emptyCreate').addEventListener('click', () => openCreate(null))

// Sidebar: a column on wide panels, a slide-over under 760 px. One button drives both modes.
const NARROW = 760
function sideOpen() {
  return window.innerWidth < NARROW ? app.classList.contains('side-open') : !app.classList.contains('side-hidden')
}
function applySideState() {
  $('btnSide').setAttribute('aria-expanded', String(sideOpen()))
}
$('btnSide').addEventListener('click', () => {
  if (window.innerWidth < NARROW) {
    app.classList.toggle('side-open')
  } else {
    app.classList.toggle('side-hidden')
    // The stage fills the freed width: re-measure and refit.
    resize()
    draw()
  }
  applySideState()
})

// ---------- page mode: the canvas owns the whole window ----------
// Orca gives the frame no mount-placement signal: neither `orca.document` (present on panel
// mounts too) nor the plugin page's own full-width layout can tell the mounts apart. So the
// width test stays the only heuristic — the full-page host mounts it at window width, while the
// right-sidebar panel stays far narrower. In-frame maximize (⤢) and canvas fullscreen (⛶) only
// shrink chrome that is already gone there, so hide both. Esc (the host's) leaves for Orca.
const isPageFull = () => window.innerWidth >= Math.max(900, (window.screen?.width || 1920) * 0.7)
function applyPageMode() {
  const full = isPageFull()
  $('btnMax').hidden = full
  if (full) $('btnFull').hidden = true
}
window.addEventListener('resize', applyPageMode)
applyPageMode()

// ---------- maximize (in-frame) + fullscreen (window) ----------
$('btnMax').addEventListener('click', () => {
  app.classList.toggle('maximized')
  $('side').hidden = false
  $('btnMax').textContent = app.classList.contains('maximized') ? '⤡' : '⤢'
  $('btnMax').title = view.t(app.classList.contains('maximized') ? 'exitMaximize' : 'maximize')
  requestAnimationFrame(() => {
    resize()
    fitView()
  })
})

const fullscreenSupported = typeof document.documentElement.requestFullscreen === 'function' || typeof document.documentElement.webkitRequestFullscreen === 'function'

/* Fullscreen. The person asked for the canvas to fill the whole screen: Orca's own sidebar
 * (host `commands.run('sidebar.left.toggle')`), the plugin toolbar, everything. Orca also
 * injects `disableHtmlFullscreenWindowResize` into every plugin frame, so a plugin page cannot
 * itself own the screen — that part is asked for, measured, and only claimed when the frame
 * really grew; otherwise the toast says what Orca refused and the canvas still takes every
 * pixel the frame does have. */
const isRealFullscreen = () => Boolean(document.fullscreenElement ?? document.webkitFullscreenElement)
const isCanvasFull = () => app.classList.contains('canvas-full')
const settle = (ms = 260) => new Promise((done) => setTimeout(done, ms))

function setCanvasFull(on) {
  app.classList.toggle('canvas-full', on)
  $('immersiveBar').hidden = !on
  $('btnFull').textContent = on ? '⤡' : '⛶'
  $('btnFull').title = view.t(on ? 'exitFullscreen' : 'fullscreen')
  if (on) app.classList.remove('maximized', 'side-hidden')
  // Orca hides its sidebars asynchronously and the toolbar hides with a class: both reflow
  // without a window resize event, so re-measure once the layout has settled.
  requestAnimationFrame(() => {
    resize()
    if (live.order.length > 0) fitView()
  })
}

async function enterCanvasFull() {
  // Step 1: Orca's own chrome steps out (the red-boxed sidebar in the person's screenshot).
  const chrome = await ask('canvas.chrome', { hide: true })
  setCanvasFull(true)
  await settle()
  resize()
  if (live.order.length > 0) fitView()
  if (chrome && chrome.ok === false) toast(String(chrome.reason ?? ''), true)
  // Step 2: ask for the screen itself. Measure against the post-chrome size, not the old one.
  const before = { w: innerWidth, h: innerHeight }
  const doc = document
  try {
    if (doc.documentElement.requestFullscreen) await doc.documentElement.requestFullscreen({ navigationUI: 'hide' })
    else if (doc.documentElement.webkitRequestFullscreen) doc.documentElement.webkitRequestFullscreen()
    else throw new Error('fullscreen unsupported')
  } catch {
    return toast(view.t('windowFullscreenDenied'), true)
  }
  const grew = await new Promise((done) => setTimeout(() => done(innerWidth > before.w + 8 || innerHeight > before.h + 8), 350))
  if (!grew) {
    try {
      await (doc.exitFullscreen ?? doc.webkitExitFullscreen)?.call(doc)
    } catch {
      /* nothing to exit */
    }
    return toast(view.t('windowFullscreenDenied'), true)
  }
  toast(view.t('canvasFullscreenHint'))
}

async function toggleFullscreen() {
  if (isCanvasFull()) {
    setCanvasFull(false)
    await ask('canvas.chrome', { hide: false })
    await settle()
    resize()
    if (live.order.length > 0) fitView()
    return toast(view.t('exitFullscreen'))
  }
  if (isRealFullscreen()) {
    const exit = document.exitFullscreen ?? document.webkitExitFullscreen
    try {
      if (exit) await exit.call(document)
    } catch {
      /* already out */
    }
    return
  }
  await enterCanvasFull()
}
$('btnFull').addEventListener('click', () => void toggleFullscreen())
$('immExit').addEventListener('click', () => void toggleFullscreen())
// Closing or hiding the panel mid-fullscreen must not leave Orca's sidebars hidden.
window.addEventListener('pagehide', () => {
  if (isCanvasFull()) void ask('canvas.chrome', { hide: false })
})
$('immSide').addEventListener('click', () => {
  app.classList.toggle('side-open')
  applySideState()
})
document.addEventListener('fullscreenchange', () => {
  if (!isRealFullscreen() && !isCanvasFull()) return
  requestAnimationFrame(() => {
    resize()
    if (live.order.length > 0) fitView()
  })
})
$('btnFull').hidden = !fullscreenSupported || isPageFull()

// ---------- help ----------
function showHelp() {
  const help = $('help')
  help.hidden = false
  const list = $('helpList')
  list.innerHTML = ''
  for (const [key, label] of view.t('helpKeys')) {
    const li = document.createElement('li')
    li.innerHTML = `<kbd>${key}</kbd> ${label}`
    list.append(li)
  }
}
function hideHelp() {
  $('help').hidden = true
}

// ---------- keyboard (doc §5 快捷键 + 键盘可达) ----------
window.addEventListener('keydown', (event) => {
  const target = event.target
  const typing = target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement
  const mod = event.ctrlKey || event.metaKey

  // Space 按住=平移模式（左键拖动默认是框选）。按钮获得焦点时别抢走空格的激活行为。
  const onButton = target instanceof HTMLButtonElement
  if (event.code === 'Space' && !typing && !onButton) {
    if (!$('modal').hidden) return // 对话框里别抢空格
    ui.space = true
    event.preventDefault()
    return
  }

  if (event.key === 'Escape') {
    if (!$('ctxmenu').hidden) return hideCtxMenu()
    if (!$('help').hidden) return hideHelp()
    if (!$('modal').hidden) return ($('modal').hidden = true)
    if (isCanvasFull() && !app.classList.contains('side-open')) {
      // Full path out: Orca's sidebars come back too, exactly as they were before.
      return void toggleFullscreen()
    }
    if (app.classList.contains('side-open')) {
      app.classList.remove('side-open')
      return applySideState()
    }
    if (!$('drawer').hidden) return closeDrawer()
    if (ui.linkFrom) return ((ui.linkFrom = null), draw())
    sel.nodes.clear()
    sel.edges.clear()
    sel.frames.clear()
    return draw()
  }
  if (event.key === 'F1') {
    event.preventDefault()
    return showHelp()
  }
  if (event.key === '?' && !typing) {
    event.preventDefault()
    return showHelp()
  }
  // Orca has no window-fullscreen accelerator of its own (no setFullScreen in the main
  // process), so no F11 handling is added here either: a plugin frame cannot own the screen.
  if (mod && event.shiftKey && (event.key === 'F' || event.key === 'f')) {
    event.preventDefault()
    return void toggleFullscreen()
  }
  if (mod && (event.key === 'z' || event.key === 'Z')) {
    event.preventDefault()
    return void (event.shiftKey ? redo() : undo())
  }
  if (mod && (event.key === 'y' || event.key === 'Y')) {
    event.preventDefault()
    return void redo()
  }
  if (mod && (event.key === 'f' || event.key === 'F')) {
    event.preventDefault()
    return $('search').focus()
  }
  if (mod && event.key === '0') {
    event.preventDefault()
    cam.scale = 1
    return fitView()
  }
  if (mod && (event.key === 'a' || event.key === 'A') && !typing) {
    event.preventDefault()
    for (const id of live.order) if (!live.nodes.get(id)._hidden) sel.nodes.add(id)
    sel.frames = new Set(live.frames.map((f) => f.id))
    window.dispatchEvent(new Event('selection:changed'))
    return draw()
  }
  if (typing) return
  if (event.key === 'n' || event.key === 'N') {
    event.preventDefault()
    return openCreate(null)
  }
  if (event.key === 'l' || event.key === 'L') {
    event.preventDefault()
    return autoLayout()
  }
  if (event.key === 'f' || event.key === 'F') {
    const only = [...sel.nodes][0]
    if (only) {
      event.preventDefault()
      return centerOn(only, 1)
    }
  }
  if (event.key === 'Enter') {
    const only = [...sel.nodes][0]
    if (only) {
      event.preventDefault()
      return openDrawer(only)
    }
  }
  if (event.key === 'Delete' || event.key === 'Backspace') {
    if (sel.edges.size > 0) {
      event.preventDefault()
      pushHistory()
      const ids = [...sel.edges]
      for (const id of ids) {
        const edge = live.edges.find((e) => e.id === id)
        if (edge && !edge.builtin) {
          live.edges = live.edges.filter((e) => e.id !== id)
          void ask('canvas.edgeDelete', { id })
        }
      }
      sel.edges.clear()
      persistEdits()
      return draw()
    }
  }
  if (event.key.startsWith('Arrow')) {
    event.preventDefault()
    return moveSelection(event.key)
  }
})
window.addEventListener('keyup', (event) => {
  if (event.code === 'Space') ui.space = false
})
window.addEventListener('blur', () => {
  ui.space = false
})

function moveSelection(key) {
  const ids = live.order.filter((id) => !live.nodes.get(id)._hidden)
  if (ids.length === 0) return
  // 已选中的节点被过滤隐藏时不算"当前"：否则 Enter/重跑会打到看不见的第一节点
  // （实测：过滤搜索后按方向键，抽屉开在隐藏的已拉黑 bot 上，消息误发给它）。
  const current = [...sel.nodes][0]
  const curNode = current && !live.nodes.get(current)?._hidden ? live.nodes.get(current) : null
  if (!curNode) {
    sel.nodes = new Set([ids[0]])
    centerOn(ids[0])
    return draw()
  }
  const dir = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[key]
  const from = nodePosOf(current)
  let best = null
  let bestScore = Infinity
  for (const id of ids) {
    if (id === current) continue
    const p = nodePosOf(id)
    const dx = p.x - from.x
    const dy = p.y - from.y
    const along = dx * dir[0] + dy * dir[1]
    if (along <= 12) continue
    const cross = Math.abs(dx * dir[1] - dy * dir[0])
    const score = along + cross * 2
    if (score < bestScore) {
      bestScore = score
      best = id
    }
  }
  if (best) {
    sel.nodes = new Set([best])
    centerOn(best)
    draw()
  }
}

// ---------- drag & drop templates onto the canvas ----------
const stage = $('stage')
stage.addEventListener('dragover', (e) => {
  if (e.dataTransfer.types.includes('text/template-id')) {
    e.preventDefault()
    e.dataTransfer.dropEffect = 'copy'
  }
})
stage.addEventListener('drop', async (e) => {
  const id = e.dataTransfer.getData('text/template-id')
  if (!id) return
  e.preventDefault()
  const template = live.templates.find((t) => t.id === id)
  if (!template) return
  const rect = $('view').getBoundingClientRect()
  const at = { x: (e.clientX - rect.left - cam.x) / cam.scale - 104, y: (e.clientY - rect.top - cam.y) / cam.scale - 48 }
  if (template.members) {
    const answer = await ask('flow.drop', { id: template.id, x: at.x, y: at.y })
    if (answer?.ok) toast(`${answer.created}${view.lang === 'zh' ? ' 张卡片' : ' cards'}${answer.sending ? ' — ' + view.t('createdSending') : ''}`)
    else if (answer?.reason) toast(String(answer.reason), true)
    return
  }
  openCreate(template, at) // P1-9: drop fills the create form with the template's inputs
})

// ---------- context menu (需求 1、2、3) ----------
/** Ask for the edge content right after a wire lands（需求 5：内容必填）. */
async function openLabelForEdge(from, to) {
  const id = `manual:${from}->${to}`
  const edge = live.edges.find((e) => e.id === id) ?? { id, from, to, kind: 'manual', builtin: false }
  if (edge.label) return
  const text = await promptEdgeLabel(edge)
  if (text === null) toast(view.t('edgeNoLabel'), true)
}

window.addEventListener('canvas:context', (event) => {
  buildCtxMenu(event.detail, ctxActions())
})

// 拖线松手落在空白处：弹出与右键空白画布同款「新建四项」，选完就地建节点并自动从源节点连线。
window.addEventListener('canvas:linkdrop', (event) => {
  openLinkDropMenu(event.detail, ctxActions())
})

/** Pack nodes into a frame's interior in a left-to-right, top-to-bottom grid（装框=几何入框，
 *  membership 是几何的，摆进去即成为成员）. */
function placeNodesIntoFrame(frame, ids) {
  const pad = 26
  const gap = 18
  const items = []
  for (const id of ids) {
    const node = live.nodes.get(id)
    const p = nodePosOf(id)
    if (!node || !p) continue
    const s = nodeSize(node)
    items.push({ id, p, w: Math.min(s.w, frame.w - pad * 2), h: s.h })
  }
  items.sort((a, b) => a.p.y - b.p.y || a.p.x - b.p.x)
  let x = frame.x + pad
  let y = frame.y + pad
  let rowH = 0
  for (const it of items) {
    if (x > frame.x + pad && x + it.w > frame.x + frame.w - pad) {
      x = frame.x + pad
      y += rowH + gap
      rowH = 0
    }
    live.layout.set(it.id, { x: Math.round(x), y: Math.round(y) })
    x += it.w + gap
    rowH = Math.max(rowH, it.h)
  }
}

// 框选后右键：加入项目大框 / 加入群聊大框。对话框只列同类型现有框，末尾一项就地新建。
async function addToBoxSelection(kind) {
  const ids = [...sel.nodes]
  if (ids.length === 0) return
  const sameKind = live.frames.filter((f) => (f.kind === 'group' ? 'group' : 'project') === kind)
  const newLabel = kind === 'group' ? view.t('frameNewGroup') : view.t('frameNewProject')
  const options = [...sameKind.map((f) => f.name), newLabel]
  const pick = await askChoice({ title: view.t('framePickTitle'), hint: sameKind.length === 0 ? view.t('framePickNone') : '', options })
  if (pick === null) return
  if (pick === options.length - 1) return newBoxFromSelection(ids, kind)
  const frame = sameKind[pick]
  if (!frame) return
  pushHistory()
  placeNodesIntoFrame(frame, ids)
  persistEdits()
  persistFrames()
  toast(view.t('framePicked', ids.length, frame.name))
  draw()
}

/** New box sized to the selection, snapped tight around it（新建大框并放入所选节点）. */
async function newBoxFromSelection(ids, kind = 'project') {
  const zh = view.lang === 'zh'
  if (ids.length === 0) return
  const name = await askText({ title: zh ? '大框名称' : 'box name', value: kind === 'group' ? (zh ? '群聊' : 'Group') : (zh ? '项目' : 'Box') })
  if (name === null) return
  let x0 = Infinity
  let y0 = Infinity
  let x1 = -Infinity
  let y1 = -Infinity
  for (const id of ids) {
    const p = nodePosOf(id)
    const node = live.nodes.get(id)
    if (!p || !node) continue
    const s = nodeSize(node)
    x0 = Math.min(x0, p.x)
    y0 = Math.min(y0, p.y)
    x1 = Math.max(x1, p.x + s.w)
    y1 = Math.max(y1, p.y + s.h)
  }
  if (!Number.isFinite(x0)) return
  const pad = 40
  const frame = {
    id: `fr_${Date.now().toString(36)}`,
    kind,
    name: name || (kind === 'group' ? (zh ? '群聊' : 'Group') : (zh ? '项目' : 'Box')),
    x: Math.round(x0 - pad),
    y: Math.round(y0 - pad),
    w: Math.max(240, Math.round(x1 - x0 + pad * 2)),
    h: Math.max(160, Math.round(y1 - y0 + pad * 2)),
    project: null,
    members: ids,
  }
  live.frames.push(frame)
  const answer = await ask('frame.save', { frame })
  if (answer?.ok) toast(view.t('framePicked', ids.length, frame.name))
  else if (answer?.reason) toast(String(answer.reason), true)
  draw()
}

function ctxActions() {
  return {
    create: (kind, x, y) => openCreate(null, { x, y }, kind),
    autoLayout: (opts) => autoLayout(opts ?? { scope: 'all' }),
    relayoutFrame: (frame) => {
      const members = (live._frameMembers?.[frame.id] ?? frame.members ?? []).filter((id) => live.nodes.get(id) && !live.nodes.get(id)._hidden)
      if (members.length === 0) {
        toast(view.t('layoutNothing'), true)
        return
      }
      pushHistory()
      relayoutFrame(frame)
      persistEdits()
      persistFrames()
      draw()
      toast(view.t('layoutFrameDone', frame.name))
    },
    fit: () => fitView(),
    toggleRouting: async () => {
      live.routing = live.routing === 'pcb' ? 'bezier' : 'pcb'
      await ask('canvas.routing', { mode: live.routing })
      draw()
    },
    showHidden: async () => {
      const ids = [...live.hidden]
      live.hidden = [] // optimistic: every node returns now; each worker reply echoes the shrinking set
      for (const id of ids) await ask('node.hide', { nodeId: id, hidden: false })
      await refreshSoon()
    },
    focus: async (id) => {
      const answer = await ask('node.focus', { nodeId: id })
      if (answer && !answer.ok && answer.reason) toast(String(answer.reason), true)
    },
    font: (id, delta) => {
      const cur = live.views[id]?.font ?? 1
      const next = Math.max(0.7, Math.min(2.2, Math.round((cur + delta * 0.15) * 100) / 100))
      persistView(id, { font: next })
      draw()
    },
    copy: (id) => {
      const node = live.nodes.get(id)
      if (!node) return
      openCreate(null, undefined, node.bot ? 'bot' : 'worktree', { name: `${node.name}${view.lang === 'zh' ? ' 副本' : ' copy'}`, purpose: node.purpose ?? node.detail ?? '' })
    },
    remove: async (id) => {
      const node = live.nodes.get(id)
      if (!node) return
      // A real Orca task is only removed from the canvas view by default（不伪装、不误删）.
      const answer = await ask('node.hide', { nodeId: id, hidden: true })
      if (answer?.ok) {
        live.hidden = answer.hidden ?? [...live.hidden, id]
        draw()
        toast(view.t('hideConfirm', node.name), true)
      } else if (answer?.reason) toast(String(answer.reason), true)
    },
    // 彻底删除：真的删掉 Orca 侧的任务（工作区走 worktree rm），不是只藏起来。
    purge: async (id) => {
      const node = live.nodes.get(id)
      if (!node) return
      const yes = await askConfirm({
        title: view.t('purgeConfirmTitle', node.name),
        message: view.t('purgeConfirmBody'),
        okLabel: view.t('purgeOk'),
      })
      if (!yes) return
      const answer = await ask('node.delete', { nodeId: id })
      if (answer?.ok) {
        toast(view.t('purgeDone', node.name))
        await window.__canvasRefresh?.()
      } else if (answer?.reason) toast(String(answer.reason), true)
    },
    // 解绑：节点离开画布（连绑定表一起删），Orca 里的会话/Bot 原样保留。
    unbind: async (id) => {
      const node = live.nodes.get(id)
      if (!node) return
      const answer = await ask('node.unbind', { id })
      if (answer?.ok) {
        toast(view.t('unbindDone', node.name))
        await window.__canvasRefresh?.()
      } else if (answer?.reason) toast(String(answer.reason), true)
    },
    deleteEdge: async () => {
      const ids = [...sel.edges]
      if (ids.length === 0) return
      pushHistory()
      for (const id of ids) {
        live.edges = live.edges.filter((e) => e.id !== id)
        await ask('canvas.edgeDelete', { id })
      }
      sel.edges.clear()
      persistEdits()
      draw()
    },
    // ---- 大框（项目/群聊容器）----
    newFrame: async (kind, x, y) => {
      const zh = view.lang === 'zh'
      const label = kind === 'project' ? (zh ? '项目框名称（可留空稍后改）' : 'project box name') : (zh ? '群聊框名称' : 'group box name')
      const name = await askText({ title: label })
      if (name === null) return
      let project = null
      if (kind === 'project') {
        const pick = await askText({ title: zh ? '绑定的项目名（可留空；留空则只作为区域框）' : 'bound project name (optional)', value: name.trim() })
        if (pick === null) return
        project = pick || null
      }
      const frame = { id: `fr_${Date.now().toString(36)}`, kind, name: name || (zh ? (kind === 'project' ? '项目' : '群聊') : kind), x: Math.round(x), y: Math.round(y), w: 620, h: 420, project, members: [] }
      live.frames.push(frame)
      const answer = await ask('frame.save', { frame })
      if (answer?.ok) {
        toast(zh ? '大框已创建：拖动节点靠近即可吸附入框' : 'Box created: drag a node near it to snap in')
        draw()
      } else if (answer?.reason) toast(String(answer.reason), true)
    },
    addToProjectBox: () => addToBoxSelection('project'),
    addToGroupBox: () => addToBoxSelection('group'),
    frameNewTask: (frame) => {
      // 项目框里建任务: the create form opens with this box's project preselected（框内建任务）.
      openCreate(null, { x: frame.x + 24, y: frame.y + 24 }, 'worktree', { projectName: frame.project ?? undefined })
    },
    frameAddProject: async (frame) => {
      const zh = view.lang === 'zh'
      const pick = await askChoice({
        title: zh ? '给大框绑定项目' : 'bind a project',
        options: [zh ? '登记已有文件夹' : 'add an existing folder', zh ? '克隆 Git 地址' : 'clone a git url'],
      })
      if (pick !== 0 && pick !== 1) return
      if (pick === 0) {
        const path = await askText({ title: zh ? '文件夹完整路径' : 'full folder path' })
        if (!path) return
        const answer = await ask('frame.addProject', { name: frame.name, path })
        if (answer?.ok) {
          frame.project = answer.name ?? frame.name
          await ask('frame.save', { frame })
          toast(`${view.t('projectAdded', answer.name ?? path)}`)
          await refreshSoon()
        } else if (answer?.reason) toast(String(answer.reason), true)
        return
      }
      const url = await askText({ title: zh ? 'Git 仓库地址' : 'git repository url' })
      if (!url) return
      const answer = await ask('frame.addProject', { name: frame.name, cloneUrl: url })
      if (answer?.ok) {
        frame.project = answer.name ?? frame.name
        await ask('frame.save', { frame })
        toast(zh ? '项目已克隆并绑定到本框' : 'project cloned and bound to this box')
        await refreshSoon()
      } else if (answer?.reason) toast(String(answer.reason), true)
    },
    frameBroadcast: async (frame) => {
      const zh = view.lang === 'zh'
      const text = await askText({ title: zh ? '同时发给框内所有 Agent：' : 'send to every agent in the box:', multiline: true })
      if (!text) return
      const answer = await ask('frame.broadcast', { id: frame.id, text })
      if (answer?.ok) toast(zh ? `已发送到 ${answer.sent} 个 Agent` : `sent to ${answer.sent} agents`)
      else if (answer?.reason) toast(String(answer.reason), true)
    },
    frameJump: async (frame) => {
      const answer = await ask('frame.jump', { id: frame.id })
      if (answer && !answer.ok && answer.reason) toast(String(answer.reason), true)
    },
    frameRename: async (frame) => {
      const name = await askText({ title: view.t('frameRename'), value: frame.name })
      if (!name || name === frame.name) return
      frame.name = name
      await ask('frame.save', { frame })
      draw()
    },
    frameSelectMembers: (frame) => {
      const members = live._frameMembers?.[frame.id] ?? frame.members ?? []
      sel.nodes = new Set(members)
      sel.edges.clear()
      window.dispatchEvent(new Event('selection:changed'))
      draw()
    },
    frameDelete: async (frame) => {
      const zh = view.lang === 'zh'
      const yes = await askConfirm({
        title: view.t('frameDelete'),
        message: zh ? `解组大框「${frame.name}」？框内节点与任务不受影响，只是不再被框住。` : `Ungroup "${frame.name}"? Its nodes keep running; they just leave the box.`,
      })
      if (!yes) return
      live.frames = live.frames.filter((f) => f.id !== frame.id)
      await ask('frame.delete', { id: frame.id })
      draw()
    },
  }
}

async function refreshSoon() {
  const payload = await ask('canvas.state', { boardId: board.id })
  if (payload) ingest(payload)
}

// A wire that landed on a node must still be described（需求 5）.
window.addEventListener('edge:created', (event) => {
  const { from, to } = event.detail
  void openLabelForEdge(from, to)
})

// Click anywhere outside the menu closes it（二级菜单 #ctxsub 也算「菜单内部」）.
window.addEventListener('pointerdown', (event) => {
  const menu = $('ctxmenu')
  const sub = $('ctxsub')
  if (!menu.hidden && !menu.contains(event.target) && !(sub && sub.contains(event.target))) hideCtxMenu()
})

// 小节点轻交互：选中一个可对话的节点时，其下方浮现「输入+发送」条（状态灯=会话状态）。
// 有会话的节点直接发消息；有工作区但还没开始会话的节点（有项目没会话）也出条——
// 首条消息会启动该工作区的第一个会话（worker: agent launch --prompt）。
function syncNodeBar() {
  const bar = $('nodebar')
  if (!bar) return
  const id = sel.nodes.size === 1 ? [...sel.nodes][0] : null
  const node = id ? live.nodes.get(id) : null
  if (!node || (!node.sessionId && !node.worktreeId) || ui.drawer) {
    bar.hidden = true
    return
  }
  const p = nodePosOf(node.id)
  const s = nodeSize(node)
  const a = worldToScreen(p.x, p.y + s.h)
  const b = worldToScreen(p.x + s.w, p.y + s.h)
  bar.hidden = false
  if (bar.classList.contains('nodebar-big')) {
    // 全屏模式：位置/尺寸由 CSS 控制，清掉跟随节点的内联定位，否则内联样式会覆盖 inset 把面板压回小条。
    bar.style.left = bar.style.top = bar.style.width = ''
  } else {
    const nodeW = b.x - a.x
    // Bigger and wider than the node: the bar may cover other nodes (user asked for this).
    const w = Math.min(Math.max(nodeW + 200, 560), 960)
    const top = worldToScreen(p.x, p.y + s.h).y
    bar.style.left = `${Math.max(4, Math.min(window.innerWidth - w - 4, a.x + nodeW / 2 - w / 2))}px`
    bar.style.top = `${top + 8}px`
    bar.style.width = `${w}px`
  }
  const dot = $('nodebarDot')
  const meta = STATES[node.state] ?? STATES.idle
  dot.style.background = `var(${meta.color})`
  dot.title = view.stateLabel(node.state)
  const model = $('nodebarModel')
  model.querySelector('.name').textContent = node.agent ?? view.t('none')
  model.title = view.t('changeModelHint')
  model.onclick = () => void openModelPicker(node)
  void iconUri(node.agent).then((uri) => {
    const g = model.querySelector('.glyph')
    if (g && uri) {
      if (uri.startsWith('<svg')) g.innerHTML = uri
      else {
        const img = document.createElement('img')
        img.src = uri
        img.alt = ''
        g.append(img)
      }
    }
  })
  $('nodebarInput').dataset.node = node.id
}
$('nodebarMic').addEventListener('click', () => toast(view.t('micUnavailable'), true))
function sendFromBar() {
  const input = $('nodebarInput')
  const nodeId = input.dataset.node
  const text = input.value.trim()
  if (!nodeId || !text) return
  input.value = ''
  void ask('node.send', { nodeId, text }).then((answer) => {
    if (answer?.ok) toast(answer.started ? view.t('chatStarted') : view.t('chatSent'))
    else if (answer?.reason) toast(String(answer.reason), true)
  })
}
window.addEventListener('selection:changed', syncNodeBar)
window.addEventListener('canvas:rendered', syncNodeBar)
$('nodebarSend').addEventListener('click', sendFromBar)
// Enter = 换行（用户要求）；Ctrl+Enter = 发送。
$('nodebarInput').addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
    event.preventDefault()
    sendFromBar()
  }
})
$('nodebarOpen').addEventListener('click', () => {
  const nodeId = $('nodebarInput').dataset.node
  if (nodeId) openDrawer(nodeId)
})
// FLIP 动画：先量当前矩形 → 切 CSS 状态 → 从旧矩形补间到新矩形。
// 连点时 cancel 上一次动画并从当前画面位置接着飞，方向反转不跳变。
let nodebarAnim = null
$('nodebarFull').addEventListener('click', () => {
  const bar = $('nodebar')
  const sr = $('stage').getBoundingClientRect()
  const rel = () => {
    const r = bar.getBoundingClientRect()
    // WAAPI 的 length 属性必须带单位：裸数字会被当无效值静默丢弃,动画不生效。
    return { left: `${r.left - sr.left}px`, top: `${r.top - sr.top}px`, width: `${r.width}px`, height: `${r.height}px`, borderRadius: getComputedStyle(bar).borderRadius }
  }
  const from = rel()
  // 先撤掉上一次补间：否则下面量到的"目标"仍是旧动画的中间值（连点会飞错位置）。
  nodebarAnim?.cancel()
  nodebarAnim = null
  const big = bar.classList.toggle('nodebar-big')
  // 立即切换尺寸：进入全屏清掉内联定位（CSS inset 生效），退出时按节点重新定位。
  if (big) bar.style.left = bar.style.top = bar.style.width = ''
  else syncNodeBar()
  const to = rel()
  $('nodebarFull').textContent = big ? '⤡' : '⛶'
  $('nodebarFull').title = big ? view.t('chatFullscreenExit') : view.t('chatFullscreen')
  if (ui.reduceMotion) return
  // 飞行途中 textarea 高度已按新状态就位：裁剪掉溢出，落地再放开。
  bar.style.overflow = 'hidden'
  const anim = bar.animate([from, to], { duration: 340, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' })
  nodebarAnim = anim
  // 只清理"还是自己"的状态：被连点接管时旧回调不得清掉新动画的裁剪。
  anim.finished.catch(() => undefined).then(() => {
    if (nodebarAnim !== anim) return
    nodebarAnim = null
    bar.style.overflow = ''
  })
})
$('nodebarAttach').addEventListener('click', () => {
  $('nodebarFile').value = ''
  $('nodebarFile').click()
})
$('nodebarFile').addEventListener('change', async () => {
  const nodeId = $('nodebarInput').dataset.node
  const picked = $('nodebarFile').files?.[0]
  if (!nodeId || !picked) return
  const data = await readAsBase64(picked)
  const answer = await ask('node.attach', { nodeId, name: picked.name, data, text: $('nodebarInput').value.trim() })
  $('nodebarFile').value = ''
  if (answer?.ok) {
    $('nodebarInput').value = ''
    toast(`${view.t('chatAttach')} ✓ ${answer.path ?? ''}`)
  } else if (answer?.reason) toast(String(answer.reason), true)
})
window.addEventListener('node:open', (event) => {
  openDrawer(event.detail)
  syncNodeBar() // 抽屉打开后输入条让位（交互页签接管）
})
// 单击节点=会话框（用户要求）：可对话节点弹下方输入条并聚焦；不可对话的给原因，
// 不再误开详情面板（⤢/Enter 才开详情抽屉，那里会话区也已置顶）。
window.addEventListener('canvas:nodeclick', (event) => {
  const node = live.nodes.get(event.detail)
  if (!node) return
  if (!$('drawer').hidden) {
    openDrawer(event.detail) // 抽屉开着时点别的节点 = 切到它的会话（会话区在抽屉顶部）
    return
  }
  if (node.sessionId || node.worktreeId) {
    syncNodeBar()
    const bar = $('nodebar')
    if (!bar.hidden) {
      const box = $('nodebarInput')
      box.focus()
      box.setSelectionRange(box.value.length, box.value.length)
    }
    return
  }
  if (node.source === 'offer') {
    // 占位卡=创建卡片还没在 Orca 点确认（宿主权限：卡片只能由主人亲手接受）。
    // 一键打开代发它的 Bot 会话，省去满列表找卡片。
    void askChoice({ title: view.t('chatPendingCard'), hint: view.t('pendingCardHint'), options: [view.t('goConfirm'), view.t('gotIt')] }).then(async (i) => {
      if (i !== 0) return
      const answer = await ask('offer.openCard', { key: node.id.slice(6) })
      if (answer?.ok) toast(`${view.t('goConfirm')} ✓ ${view.t('pendingCardClickIn').replace('{bot}', answer.bot ?? '')}`)
      else if (answer?.reason) toast(String(answer.reason), true)
    })
    return
  }
  toast(view.t('chatNoWorkspace'), true)
})
window.addEventListener('edge:open', (event) => openEdgeDetail(event.detail))
window.addEventListener('canvas:changed', () => {
  computeBounds()
  draw()
})

/** 排布入口。
 *  mode 'smart'：整块装箱——大框连同框内成员当成一个块、自适应尺寸，块与块之间互不重叠；
 *  mode 'vertical'：保留的旧式依赖分层竖排（只动节点）。
 *  scope 'all' 排画布上的一切；scope 'selection' 只排框选到的节点与大框，框外的原样不动。 */
function autoLayout({ mode = 'smart', scope = 'all' } = {}) {
  const frameSel = sel.frames.size > 0
  const nodeSel = sel.nodes.size > 0
  if (scope === 'selection' && !frameSel && !nodeSel) {
    toast(view.t('layoutNeedSel'), true)
    return
  }
  const members = live._frameMembers ?? {}
  const frames = live.frames.filter((f) => scope !== 'selection' || sel.frames.has(f.id))
  // 未选中的大框：成员留在原地，不能被局部排布搬走（否则等于拆了别人的分组）。
  const others = scope === 'selection' ? otherFrameNodeIds(frames) : new Set()
  // 选中的框连带其成员一起排（成员随框走）；节点选择集并入范围。
  const picked = new Set(sel.nodes)
  for (const f of frames) for (const id of members[f.id] ?? []) picked.add(id)
  const visible = (id) => Boolean(live.nodes.get(id)) && !live.nodes.get(id)._hidden && !others.has(id)
  const skipped = scope === 'selection' ? live.order.filter((id) => picked.has(id) && others.has(id)).length : 0
  const ids = (scope === 'selection' ? live.order.filter((id) => picked.has(id)) : live.order).filter(visible)
  if (ids.length === 0 && frames.length === 0) {
    toast(skipped > 0 ? view.t('layoutAllInOtherFrame', skipped) : view.t('layoutNothing'), true)
    return
  }
  pushHistory()
  const box = scope === 'selection' ? scopeBounds(ids, frames) : null
  const origin = box ? { x: box.x0, y: box.y0 } : { x: 0, y: 0 }
  if (mode === 'vertical') {
    layoutVertical(ids, origin)
    // 竖向只动节点：选中的框重新贴合自己的成员，归属不丢。
    fitFramesToMembers(frames)
  } else {
    smartLayout({ frameIds: scope === 'selection' ? new Set(frames.map((f) => f.id)) : null, nodeIds: scope === 'selection' ? new Set(ids) : null, origin })
  }
  persistEdits()
  persistFrames()
  draw()
  // 局部排布只看排完的那块；全量排布才缩放到整个画布。
  if (box) focusRect(box.x0, box.y0, box.x1, box.y1)
  else fitView()
  toast(skipped > 0 ? view.t('layoutDoneSkipped', ids.length, frames.length, skipped) : view.t('layoutDone', ids.length, frames.length))
}

// ---------- update channel ----------
// The worker compares the installed version with the repository's tags; this only shows what
// it found and links out. Installing stays Orca's job (`orca plugin update`), never ours.
let updateCheckedAt = 0
async function checkUpdate(force = false) {
  if (!force && Date.now() - updateCheckedAt < 30 * 60_000) return
  updateCheckedAt = Date.now()
  const info = await ask('plugin.updateCheck', force ? { force: true } : undefined)
  if (!info?.latest) {
    $('updateBar').hidden = true
    return
  }
  $('updateText').textContent = view.t('updateFound', info.latest)
  $('updateBar').title = `${info.current} → ${info.latest}\n${info.command ?? ''}`
  $('updateOpen').textContent = view.t('updateOpen')
  $('updateLater').textContent = view.t('updateLater')
  $('updateOpen').onclick = () => {
    if (info.url) void orca.shell?.openExternal(info.url)
  }
  $('updateLater').onclick = async () => {
    $('updateBar').hidden = true
    await ask('plugin.updateCheck', { dismiss: info.latest })
  }
  $('updateBar').hidden = false
}

/** Read this frame's boardId from the .agentcanvas file content. The editor frame cannot see
 *  its own file path, so the id rides in the file itself; no document means the sidebar panel,
 *  which is always the main board. */
async function readBoardId() {
  if (!orca.document) return
  try {
    const doc = await orca.document.get()
    if (doc?.content?.kind !== 'text') return
    const parsed = JSON.parse(doc.content.text)
    if (typeof parsed?.boardId === 'string' && parsed.boardId) board.id = parsed.boardId
  } catch {
    /* a non-JSON .agentcanvas file: fall back to the main board */
  }
}

// ---------- boot ----------
async function boot() {
  if (ui.booted) return
  ui.booted = true
  await readBoardId()
  if (typeof orca?.locale === 'string' && orca.locale) {
    view.lang = orca.locale.toLowerCase().startsWith('zh') ? 'zh' : 'en'
  }
  applyI18n()
  resize()
  await refresh()
  await loadTemplates()
  if (live.order.length > 0) fitView()
  applySideState()
  // Update channel: one check at boot, then throttled inside the same slow heartbeat.
  void checkUpdate()
  // Orca pushes canvas.changed on every live change; keep a slow heartbeat only as a
  // backstop for host reconnections — never a fast poll that would flicker (doc §7).
  setInterval(() => {
    if (document.visibilityState !== 'hidden') {
      void refresh()
      void checkUpdate()
    }
  }, 45_000)
}
boot().catch((error) => {
  console.error('canvas boot failed:', error)
  toast(String(error?.message ?? error), true)
})
window.addEventListener('focus', () => {
  if (ui.booted && live.generatedAt && Date.now() - live.generatedAt > 20_000) void refresh()
})

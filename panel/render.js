// 画布渲染与指针交互：Canvas 2D 绘制（doc §7 200 节点流畅），信息密度随缩放变化。
/* global orca */
'use strict'
import { cam, live, sel, ui, view, MIN_W, MIN_H, MAX_W, MAX_H, LOD_FAR, LOD_MID, GRID, STATES, toast, cssVar, ask, persistEdits, persistFrames, pushHistory, nodeSize, nodeProgress, persistView } from './state.js'
import { mascotAvatar } from './mascots.js'

const avatarCache = new Map()

/** Draw-time image for a bot avatar field (`mascot:<KEY>`); resolved once per key. */
function nodeAvatarImg(avatar) {
  const hit = avatarCache.get(avatar)
  if (hit !== undefined) return hit
  avatarCache.set(avatar, null)
  void mascotAvatar(avatar).then((uri) => {
    if (!uri) return
    const img = new Image()
    img.onload = () => {
      avatarCache.set(avatar, img)
      draw()
    }
    img.src = uri
  })
  return null
}

export const canvas = document.getElementById('view')
export const ctx = canvas.getContext('2d')
const minimap = document.getElementById('minimap')
const mctx = minimap.getContext('2d')

let dpr = 1
let hoverNode = null
let hoverEdge = null
let hoverHandle = false
let drag = null // {mode:'pan'|'node'|'marquee'|'link'|'minimap', ...}
let bounds = { minX: 0, minY: 0, maxX: 1000, maxY: 700 }

// ---------- helpers ----------
export function screenToWorld(px, py) {
  return { x: (px - cam.x) / cam.scale, y: (py - cam.y) / cam.scale }
}
export function worldToScreen(x, y) {
  return { x: x * cam.scale + cam.x, y: y * cam.scale + cam.y }
}

function nodePos(node) {
  const p = live.layout.get(node.id)
  if (p) return p
  return { x: node._fx ?? 0, y: node._fy ?? 0 }
}

function nodeAt(wx, wy) {
  for (let i = live.order.length - 1; i >= 0; i--) {
    const node = live.nodes.get(live.order[i])
    if (!node || node._hidden) continue
    const p = nodePos(node)
    const s = nodeSize(node)
    if (wx >= p.x && wx <= p.x + s.w && wy >= p.y && wy <= p.y + s.h) return node
  }
  return null
}

/** Where the out-port lives for this node's current size. */
function portWorld(node) {
  const p = nodePos(node)
  const s = nodeSize(node)
  return { x: p.x + s.w, y: p.y + s.h / 2 }
}

/** Hit-test a polyline in world space. */
function nearPolyline(points, wx, wy, tol) {
  for (let i = 0; i + 1 < points.length; i++) {
    const a = points[i]
    const b = points[i + 1]
    const dx = b.x - a.x
    const dy = b.y - a.y
    const len2 = dx * dx + dy * dy
    if (len2 < 0.01) continue
    let t = ((wx - a.x) * dx + (wy - a.y) * dy) / len2
    t = Math.max(0, Math.min(1, t))
    if (Math.hypot(wx - (a.x + dx * t), wy - (a.y + dy * t)) <= tol) return true
  }
  return false
}

function edgeAt(wx, wy) {
  const tol = 9 / cam.scale
  for (const edge of live.edges) {
    const a = live.nodes.get(edge.from)
    const b = live.nodes.get(edge.to)
    if (!a || !b || a._hidden || b._hidden) continue
    if (nearPolyline(edgeRoute(edge), wx, wy, tol)) return edge
  }
  return null
}

function portAt(node, px, py) {
  // The out-port sits at the node's right-middle; 14px, and 20px right of the whole
  // edge band counts too — grabbing near the port should start a wire, not fight a drag（需求 3）.
  const port = worldToScreen(portWorld(node).x, portWorld(node).y)
  return Math.hypot(px - port.x, py - port.y) <= 18
}

/** Bottom-right resize handle: 14px screen band inside the node corner. */
function resizeAt(node, px, py) {
  const p = nodePos(node)
  const s = nodeSize(node)
  const corner = worldToScreen(p.x + s.w, p.y + s.h)
  return px >= corner.x - 16 && px <= corner.x + 4 && py >= corner.y - 16 && py <= corner.y + 4
}

// ---------- layout of the frame ----------
function resize() {
  dpr = Math.min(window.devicePixelRatio || 1, 2)
  const rect = canvas.getBoundingClientRect()
  canvas.width = Math.max(1, Math.round(rect.width * dpr))
  canvas.height = Math.max(1, Math.round(rect.height * dpr))
  minimap.width = 200 * dpr
  minimap.height = 132 * dpr
  draw()
}
window.addEventListener('resize', resize)
// Hiding the toolbar or entering canvas fullscreen reflows the grid without any window
// resize event; only an observer of the element itself keeps the backing store honest.
if (typeof ResizeObserver === 'function') new ResizeObserver(() => resize()).observe(canvas)

// ---------- fit + focus ----------
export function computeBounds() {
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (const id of live.order) {
    const node = live.nodes.get(id)
    if (!node || node._hidden) continue
    const p = nodePos(node)
    const s = nodeSize(node)
    minX = Math.min(minX, p.x)
    minY = Math.min(minY, p.y)
    maxX = Math.max(maxX, p.x + s.w)
    maxY = Math.max(maxY, p.y + s.h)
  }
  if (!Number.isFinite(minX)) {
    minX = 0
    minY = 0
    maxX = 1000
    maxY = 700
  }
  bounds = { minX, minY, maxX, maxY }
  return bounds
}

export function fitView() {
  const b = computeBounds()
  const rect = canvas.getBoundingClientRect()
  const pad = 60
  const w = Math.max(b.maxX - b.minX + pad * 2, 400)
  const h = Math.max(b.maxY - b.minY + pad * 2, 300)
  cam.scale = Math.min(rect.width / w, rect.height / h, 1.2)
  cam.x = (rect.width - (b.maxX - b.minX) * cam.scale) / 2 - b.minX * cam.scale
  cam.y = (rect.height - (b.maxY - b.minY) * cam.scale) / 2 - b.minY * cam.scale
  draw()
}

/** 把视口对准一个世界矩形（局部排布后只看排完的那块，不缩到全画布）。 */
export function focusRect(x0, y0, x1, y1) {
  const rect = canvas.getBoundingClientRect()
  const pad = 80
  const s = Math.min((rect.width - pad * 2) / Math.max(1, x1 - x0), (rect.height - pad * 2) / Math.max(1, y1 - y0), cam.scale, 1.4)
  cam.scale = Math.max(0.12, s)
  cam.x = rect.width / 2 - ((x0 + x1) / 2) * cam.scale
  cam.y = rect.height / 2 - ((y0 + y1) / 2) * cam.scale
}

export function centerOn(nodeId, scale) {
  const node = live.nodes.get(nodeId)
  if (!node) return
  const rect = canvas.getBoundingClientRect()
  if (scale) cam.scale = Math.max(0.4, Math.min(1.6, scale))
  const p = nodePos(node)
  const s = nodeSize(node)
  cam.x = rect.width / 2 - (p.x + s.w / 2) * cam.scale
  cam.y = rect.height / 2 - (p.y + s.h / 2) * cam.scale
  draw()
}

// ---------- draw ----------
let raf = 0
export function draw() {
  if (raf) return
  raf = requestAnimationFrame(() => {
    raf = 0
    render()
  })
}

function render() {
  const rect = canvas.getBoundingClientRect()
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.clearRect(0, 0, rect.width, rect.height)
  const far = cam.scale < LOD_FAR
  const mid = cam.scale < LOD_MID

  drawGrid(rect)
  drawFrames()
  drawGroups()
  drawEdges(far)
  for (const id of live.order) {
    const node = live.nodes.get(id)
    if (node && !node._hidden) drawNode(node, far, mid)
  }
  if (ui.linkFrom) drawPendingLink()
  if (drag && drag.mode === 'marquee') drawMarquee()
  drawOffscreenMarkers(rect)
  computeBounds()
  drawMinimap(rect)
  // 输入条跟着画面走：每帧渲染后同步一次位置。
  window.dispatchEvent(new Event('canvas:rendered'))
}

function drawGrid(rect) {
  const step = GRID * cam.scale
  if (step < 9) return
  ctx.strokeStyle = cssVar('--orca-border') || '#333'
  ctx.globalAlpha = 0.35
  ctx.lineWidth = 1
  const ox = cam.x % step
  const oy = cam.y % step
  ctx.beginPath()
  for (let x = ox; x < rect.width; x += step) {
    ctx.moveTo(Math.round(x) + 0.5, 0)
    ctx.lineTo(Math.round(x) + 0.5, rect.height)
  }
  for (let y = oy; y < rect.height; y += step) {
    ctx.moveTo(0, Math.round(y) + 0.5)
    ctx.lineTo(rect.width, Math.round(y) + 0.5)
  }
  ctx.stroke()
  ctx.globalAlpha = 1
}

// ---- 项目/群聊 大框（ComfyUI 式容器）----
const FRAME_TITLE = 30
const FRAME_MIN_W = 240
const FRAME_MIN_H = 160

/** Frame membership is geometric: a node belongs to the smallest frame holding its center,
 *  innermost wins. Recomputed every render so drags re-group live. */
export function frameMembership() {
  const out = {}
  for (const f of live.frames) out[f.id] = []
  for (const id of live.order) {
    const node = live.nodes.get(id)
    if (!node || node._hidden) continue
    const p = nodePos(node)
    const s = nodeSize(node)
    const cx = p.x + s.w / 2
    const cy = p.y + s.h / 2
    let best = null
    for (const f of live.frames) {
      if (cx >= f.x && cx <= f.x + f.w && cy >= f.y && cy <= f.y + f.h) {
        if (!best || f.w * f.h < best.w * best.h) best = f
      }
    }
    if (best) out[best.id].push(id)
  }
  return out
}

function drawFrames() {
  const members = frameMembership()
  live._frameMembers = members
  for (const f of live.frames) {
    const a = worldToScreen(f.x, f.y)
    const b = worldToScreen(f.x + f.w, f.y + f.h)
    const w = b.x - a.x
    const h = b.y - a.y
    if (b.x < 0 || a.x > canvas.width || b.y < 0 || a.y > canvas.height) continue
    const isProject = f.kind !== 'group'
    const accent = isProject ? (cssVar('--orca-primary') || '#6aa3ff') : (cssVar('--orca-muted-foreground') || '#9aa')
    ctx.save()
    ctx.fillStyle = isProject ? 'rgba(106,163,255,0.05)' : 'rgba(154,170,170,0.05)'
    ctx.fillRect(a.x, a.y, w, h)
    ctx.strokeStyle = ui.snapFrame === f.id ? (cssVar('--orca-primary') || '#6aa3ff') : accent
    ctx.lineWidth = ui.frameDrag === f.id || ui.frameHover === f.id || ui.snapFrame === f.id ? 2.4 : 1.2
    if (!isProject) ctx.setLineDash([8, 5])
    ctx.strokeRect(a.x + 0.5, a.y + 0.5, w, h)
    ctx.setLineDash([])
    // Title bar: name + kind + member count; drag it to move the whole box.
    const label = `${isProject ? '📁' : '💬'} ${f.name}` + (members[f.id]?.length ? ` · ${members[f.id].length}` : '')
    ctx.font = `${Math.max(11, 13 * Math.min(1.15, cam.scale))}px ${cssVar('--orca-font-sans') || 'sans-serif'}`
    const tw = Math.min(ctx.measureText(label).width + 18, w)
    ctx.fillStyle = accent
    ctx.globalAlpha = 0.9
    ctx.fillRect(a.x, a.y - FRAME_TITLE * Math.min(1, cam.scale), tw, FRAME_TITLE * Math.min(1, cam.scale))
    ctx.globalAlpha = 1
    ctx.fillStyle = cssVar('--orca-background') || '#fff'
    ctx.fillText(label, a.x + 8, a.y - 9 * Math.min(1, cam.scale))
    ctx.restore()
  }
}

/** Grab zones: the title band above the box, or a thin band along the border. Interior blank
 *  stays canvas (nodes/wires still work inside); so frame right-click ≠ blank right-click. */
function frameTitleAt(wx, wy) {
  for (let i = live.frames.length - 1; i >= 0; i--) {
    const f = live.frames[i]
    if (wx >= f.x && wx <= f.x + f.w && wy >= f.y - FRAME_TITLE && wy <= f.y) return f
  }
  return null
}
const FRAME_EDGE = 7
function frameBorderAt(wx, wy) {
  for (let i = live.frames.length - 1; i >= 0; i--) {
    const f = live.frames[i]
    const inX = wx >= f.x - FRAME_EDGE && wx <= f.x + f.w + FRAME_EDGE
    const inY = wy >= f.y - FRAME_EDGE && wy <= f.y + f.h + FRAME_EDGE
    const inInner = wx > f.x + FRAME_EDGE && wx < f.x + f.w - FRAME_EDGE && wy > f.y + FRAME_EDGE && wy < f.y + f.h - FRAME_EDGE
    if (inX && inY && !inInner) return f
  }
  return null
}
export function frameAt(wx, wy) {
  return frameTitleAt(wx, wy) ?? frameBorderAt(wx, wy)
}

/** 8-way resize handles on the border band; corner = diagonal, mid-edge = axis. */
function frameHandle(f, wx, wy) {
  const near = (v, t) => Math.abs(v - t) <= FRAME_EDGE + 2
  const l = near(wx, f.x)
  const r = near(wx, f.x + f.w)
  const t = near(wy, f.y)
  const b = near(wy, f.y + f.h)
  if (l && t) return 'nw'
  if (r && t) return 'ne'
  if (l && b) return 'sw'
  if (r && b) return 'se'
  if (t) return 'n'
  if (b) return 's'
  if (l) return 'w'
  if (r) return 'e'
  return null
}

function drawGroups() {
  if (cam.scale < 0.3) return
  for (const group of live.groups) {
    const members = group.members.filter((m) => live.nodes.has(m) && !live.nodes.get(m)._hidden)
    if (members.length < 2) continue
    let minX = Infinity
    let minY = Infinity
    let maxX = -Infinity
    let maxY = -Infinity
    for (const m of members) {
      const p = nodePos(live.nodes.get(m))
      const s = nodeSize(live.nodes.get(m))
      minX = Math.min(minX, p.x)
      minY = Math.min(minY, p.y)
      maxX = Math.max(maxX, p.x + s.w)
      maxY = Math.max(maxY, p.y + s.h)
    }
    const a = worldToScreen(minX - 14, minY - 26)
    const b = worldToScreen(maxX + 14, maxY + 14)
    const active = members.some((m) => sel.nodes.has(m))
    ctx.save()
    ctx.setLineDash([6, 4])
    ctx.strokeStyle = active ? cssVar('--orca-primary') || '#888' : cssVar('--orca-border') || '#555'
    ctx.lineWidth = active ? 1.6 : 1
    ctx.strokeRect(a.x, a.y, b.x - a.x, b.y - a.y)
    ctx.setLineDash([])
    ctx.fillStyle = cssVar('--orca-muted-foreground') || '#888'
    ctx.font = `${Math.max(10, 12 * Math.min(1, cam.scale))}px ${cssVar('--orca-font-sans') || 'sans-serif'}`
    ctx.fillText(group.name, a.x + 6, a.y + 16)
    ctx.restore()
  }
}

/** One routing module for everything edge-related: drawing, hit-testing, the pending wire.
 *  PCB mode walks right-angle segments (H→V→H through the channel between the boxes); the
 *  old mode is a bezier. Points are world-space; the same function feeds both styles（需求 3）. */
export function edgeRoute(edge) {
  const a = nodePos(live.nodes.get(edge.from))
  const b = nodePos(live.nodes.get(edge.to))
  const sa = nodeSize(live.nodes.get(edge.from))
  const sb = nodeSize(live.nodes.get(edge.to))
  const x1 = a.x + sa.w
  const y1 = a.y + sa.h / 2
  const x2 = b.x
  const y2 = b.y + sb.h / 2
  if (live.routing !== 'pcb') {
    const mx = Math.max(40, Math.abs(x2 - x1) * 0.45)
    return { mode: 'bezier', pts: [{ x: x1, y: y1 }, { x: x1 + mx, y: y1 }, { x: x2 - mx, y: y2 }, { x: x2, y: y2 }] }
  }
  const gap = 22
  const midX = x2 > x1 ? (x1 + x2) / 2 : Math.max(x1, b.x + sb.w) + gap
  const pts = [{ x: x1, y: y1 }]
  if (Math.abs(y2 - y1) < 1) pts.push({ x: x2, y: y2 })
  else {
    pts.push({ x: midX, y: y1 }, { x: midX, y: y2 }, { x: x2, y: y2 })
  }
  return { mode: 'pcb', pts }
}

/** Trace a route in screen space with rounded corners for the PCB walk. */
function traceRoute(route) {
  const pts = route.pts.map((p) => worldToScreen(p.x, p.y))
  ctx.beginPath()
  ctx.moveTo(pts[0].x, pts[0].y)
  if (route.mode === 'bezier' && pts.length === 4) {
    ctx.bezierCurveTo(pts[1].x, pts[1].y, pts[2].x, pts[2].y, pts[3].x, pts[3].y)
    return
  }
  const r = 8
  for (let i = 1; i < pts.length - 1; i++) {
    const prev = pts[i - 1]
    const cur = pts[i]
    const next = pts[i + 1]
    const d1 = Math.hypot(cur.x - prev.x, cur.y - prev.y)
    const d2 = Math.hypot(next.x - cur.x, next.y - cur.y)
    const rr = Math.min(r, d1 / 2, d2 / 2)
    const inX = cur.x - ((cur.x - prev.x) / (d1 || 1)) * rr
    const inY = cur.y - ((cur.y - prev.y) / (d1 || 1)) * rr
    const outX = cur.x + ((next.x - cur.x) / (d2 || 1)) * rr
    const outY = cur.y + ((next.y - cur.y) / (d2 || 1)) * rr
    ctx.lineTo(inX, inY)
    ctx.quadraticCurveTo(cur.x, cur.y, outX, outY)
  }
  const last = pts[pts.length - 1]
  ctx.lineTo(last.x, last.y)
}

function drawEdges(far) {
  for (const edge of live.edges) {
    const a = live.nodes.get(edge.from)
    const b = live.nodes.get(edge.to)
    if (!a || !b || a._hidden || b._hidden) continue
    const route = edgeRoute(edge)
    const pts = route.pts.map((p) => worldToScreen(p.x, p.y))
    const from = pts[0]
    const to = pts[pts.length - 1]
    const hot = sel.edges.has(edge.id) || hoverEdge === edge
    ctx.save()
    ctx.lineJoin = 'round'
    ctx.lineWidth = hot ? 2.4 : edge.kind === 'manual' ? 1.8 : 1.4
    ctx.strokeStyle = hot
      ? cssVar('--orca-primary') || '#7aa2ff'
      : edge.kind === 'manual'
        ? cssVar('--orca-foreground') || '#bbb'
        : cssVar('--orca-muted-foreground') || '#777'
    if (edge.kind !== 'manual') ctx.setLineDash([7, 5])
    traceRoute(route)
    ctx.stroke()
    ctx.setLineDash([])
    // Direction arrow at the head (doc P0-6: direction must be readable).
    const prev = pts[pts.length - 2]
    const ang = Math.atan2(to.y - prev.y, to.x - prev.x)
    const ah = 7
    ctx.beginPath()
    ctx.moveTo(to.x, to.y)
    ctx.lineTo(to.x - ah * Math.cos(ang - 0.42), to.y - ah * Math.sin(ang - 0.42))
    ctx.lineTo(to.x - ah * Math.cos(ang + 0.42), to.y - ah * Math.sin(ang + 0.42))
    ctx.closePath()
    ctx.fillStyle = ctx.strokeStyle
    ctx.fill()
    // The label is the contract of the edge（需求 5）: manual edges always show it, and an
    // unwritten one is called out as 未说明 instead of silently blank.
    if (!far && (hot || edge.label || edge.kind === 'manual')) {
      // Sit the chip on the middle segment of the actual route, not the endpoint midpoint
      // (a back-going PCB walk would otherwise float off the wire).
      const m1 = pts[Math.floor((pts.length - 1) / 2)]
      const m2 = pts[Math.ceil((pts.length - 1) / 2)]
      const midx = (m1.x + m2.x) / 2
      const midy = (m1.y + m2.y) / 2
      const raw = edge.label || (edge.kind === 'manual' ? view.t('edgeNoLabel') : view.lang === 'zh' ? '派生/子任务' : 'derived/subtask')
      const fontPx = Math.max(9, 11 * Math.min(1, cam.scale))
      ctx.font = `${edge.kind === 'manual' && !edge.label ? 'italic ' : ''}${fontPx}px ${cssVar('--orca-font-sans') || 'sans-serif'}`
      const shown = raw.length > 42 ? `${raw.slice(0, 42)}…` : raw
      const w = ctx.measureText(shown).width + 10
      ctx.fillStyle = cssVar('--orca-popover') || '#222'
      ctx.globalAlpha = hot ? 1 : 0.85
      roundRect(ctx, midx - w / 2, midy - 9, w, 18, 4)
      ctx.fill()
      if (edge.kind === 'manual' && !edge.label) {
        ctx.strokeStyle = cssVar('--state-attention') || '#d97706'
        ctx.lineWidth = 1
        roundRect(ctx, midx - w / 2, midy - 9, w, 18, 4)
        ctx.stroke()
      }
      ctx.fillStyle = cssVar('--orca-popover-foreground') || '#ddd'
      ctx.textAlign = 'center'
      ctx.textBaseline = 'middle'
      ctx.fillText(shown, midx, midy)
      ctx.textAlign = 'left'
      ctx.textBaseline = 'alphabetic'
      ctx.globalAlpha = 1
    }
    ctx.restore()
  }
}

function drawPendingLink() {
  const node = live.nodes.get(ui.linkFrom)
  if (!node) return
  const origin = portWorld(node)
  const target = screenToWorld(ui.pointer.x, ui.pointer.y)
  const gap = 22
  let pts
  if (live.routing === 'pcb') {
    const back = target.x < origin.x
    const midX = back ? origin.x + gap : (origin.x + target.x) / 2
    pts = [origin, { x: midX, y: origin.y }, { x: midX, y: target.y }, target]
  } else {
    pts = [origin, target]
  }
  const s0 = worldToScreen(pts[0].x, pts[0].y)
  const s3 = worldToScreen(target.x, target.y)
  ctx.save()
  ctx.setLineDash([5, 4])
  ctx.lineJoin = 'round'
  ctx.strokeStyle = cssVar('--orca-primary') || '#7aa2ff'
  ctx.lineWidth = 1.8
  ctx.beginPath()
  ctx.moveTo(s0.x, s0.y)
  if (live.routing === 'pcb') {
    for (const p of pts.slice(1)) {
      const sp = worldToScreen(p.x, p.y)
      ctx.lineTo(sp.x, sp.y)
    }
  } else {
    ctx.bezierCurveTo(s0.x + 60, s0.y, s3.x - 60, s3.y, s3.x, s3.y)
  }
  ctx.stroke()
  ctx.restore()
}

function drawMarquee() {
  const a = worldToScreen(drag.wx0, drag.wy0)
  const b = worldToScreen(drag.wx1, drag.wy1)
  ctx.save()
  ctx.strokeStyle = cssVar('--orca-primary') || '#7aa2ff'
  ctx.fillStyle = cssVar('--orca-primary') || '#7aa2ff'
  ctx.globalAlpha = 0.12
  ctx.fillRect(a.x, a.y, b.x - a.x, b.y - a.y)
  ctx.globalAlpha = 0.9
  ctx.setLineDash([4, 3])
  ctx.strokeRect(a.x, a.y, b.x - a.x, b.y - a.y)
  ctx.restore()
}

/** 视口外提醒（doc P0-5）：视野外的待办/失联节点在画面边缘画指示标记。 */
function drawOffscreenMarkers(rect) {
  const pad = 16
  for (const id of live.order) {
    const node = live.nodes.get(id)
    if (!node || node._hidden) continue
    if (node.state !== 'attention' && node.state !== 'offline' && node.state !== 'failed') continue
    const p = nodePos(node)
    const s = nodeSize(node)
    const c = worldToScreen(p.x + s.w / 2, p.y + s.h / 2)
    const inside = c.x >= 0 && c.x <= rect.width && c.y >= 0 && c.y <= rect.height
    if (inside) continue
    const x = Math.max(pad, Math.min(rect.width - pad, c.x))
    const y = Math.max(pad, Math.min(rect.height - pad, c.y))
    const meta = STATES[node.state]
    ctx.save()
    ctx.translate(x, y)
    ctx.fillStyle = cssVar(meta.color) || '#d97706'
    ctx.beginPath()
    ctx.arc(0, 0, 11, 0, Math.PI * 2)
    ctx.fill()
    ctx.fillStyle = node.state === 'failed' ? '#fff' : cssVar('--orca-background') || '#111'
    ctx.font = 'bold 12px sans-serif'
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.fillText(meta.icon, 0, 1)
    if (node.todoCount > 0 && node.state === 'attention') {
      ctx.fillStyle = cssVar('--orca-popover') || '#222'
      ctx.beginPath()
      ctx.arc(9, -9, 7, 0, Math.PI * 2)
      ctx.fill()
      ctx.fillStyle = cssVar('--orca-popover-foreground') || '#fff'
      ctx.font = 'bold 9px sans-serif'
      ctx.fillText(String(node.todoCount), 9, 0)
    }
    ctx.restore()
  }
}

function roundRect(g, x, y, w, h, r) {
  g.beginPath()
  g.moveTo(x + r, y)
  g.arcTo(x + w, y, x + w, y + h, r)
  g.arcTo(x + w, y + h, x, y + h, r)
  g.arcTo(x, y + h, x, y, r)
  g.arcTo(x, y, x + w, y, r)
  g.closePath()
}

/** Everything a box can tell the renderer: position, effective size, font scale, expanded（需求 4）. */
function boxOf(node) {
  const p = nodePos(node)
  const s = nodeSize(node)
  return { x: p.x, y: p.y, w: s.w, h: s.h, font: s.font, expanded: s.expanded }
}

function drawNode(node, far, mid) {
  const box = boxOf(node)
  const p = { x: box.x, y: box.y }
  const a = worldToScreen(p.x, p.y)
  const w = box.w * cam.scale
  const h = box.h * cam.scale
  const fs = box.font
  const meta = STATES[node.state] || STATES.idle
  const color = cssVar(meta.color) || '#888'
  const selected = sel.nodes.has(node.id)
  const hovered = hoverNode === node

  ctx.save()
  // card
  ctx.fillStyle = cssVar('--orca-card') || '#1e1e1e'
  roundRect(ctx, a.x, a.y, w, h, 8 * Math.min(1, cam.scale))
  ctx.fill()
  ctx.lineWidth = selected ? 2.4 : hovered ? 1.6 : 1
  ctx.strokeStyle = selected ? cssVar('--orca-primary') || '#7aa2ff' : cssVar('--orca-border') || '#444'
  ctx.stroke()

  if (node.state === 'offline') {
    // 失联：斜纹底 + 状态文字，节点不消失（doc §6）。
    ctx.save()
    roundRect(ctx, a.x, a.y, w, h, 8)
    ctx.clip()
    ctx.strokeStyle = color
    ctx.globalAlpha = 0.22
    ctx.lineWidth = 1
    for (let x = -h; x < w; x += 8) {
      ctx.beginPath()
      ctx.moveTo(a.x + x, a.y + h)
      ctx.lineTo(a.x + x + h, a.y)
      ctx.stroke()
    }
    ctx.restore()
  } else if (node.state === 'running' && !ui.reduceMotion) {
    // 运行中：呼吸描边（不只靠颜色，图标与文字同时在）。
    const t = (Date.now() % 1600) / 1600
    ctx.save()
    ctx.globalAlpha = 0.25 + 0.35 * Math.sin(t * Math.PI * 2)
    ctx.strokeStyle = color
    ctx.lineWidth = 3
    roundRect(ctx, a.x, a.y, w, h, 8)
    ctx.stroke()
    ctx.restore()
  }

  // state rail
  ctx.fillStyle = color
  ctx.fillRect(a.x, a.y + 4, 3.5 * Math.min(1, cam.scale), h - 8)

  const padX = 10 * cam.scale
  // 字号可调（需求 4）：每节点一个 font 倍率，作用于卡内所有文字。
  const font = (size, bold) => `${bold ? 'bold ' : ''}${Math.max(8, size * fs * Math.min(1.15, cam.scale))}px ${cssVar('--orca-font-sans') || 'sans-serif'}`

  if (far) {
    // zoomed out: title only, centered（收起态=只有标题，需求 5）
    ctx.fillStyle = cssVar('--orca-card-foreground') || '#eee'
    ctx.font = font(13, true)
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.fillText(clip(ctx, node.name, w - 16), a.x + w / 2, a.y + h / 2)
    ctx.textAlign = 'left'
    ctx.textBaseline = 'alphabetic'
    drawPortAndHandle(node, a, w, h)
    ctx.restore()
    return
  }

  const expanded = box.expanded
  const inner = w - padX * 2 - 8
  let cy = a.y + 10 * cam.scale * fs

  // Bot 节点左上角：官方吉祥物头像（bot.json 的 mascot:<KEY>，worker 已同步到 storage）。
  if (node.bot && node.avatar) {
    const size = 18 * Math.min(1, cam.scale)
    const img = nodeAvatarImg(node.avatar)
    if (img) ctx.drawImage(img, a.x + 6 * cam.scale, a.y + 6 * cam.scale, size, size)
    else {
      ctx.fillStyle = cssVar('--orca-primary') || '#7aa2ff'
      ctx.font = font(11, true)
      ctx.fillText('●', a.x + 6 * cam.scale, a.y + 6 * cam.scale + size)
    }
  }

  // title: centered（需求 5：标题在上、居中）
  ctx.textAlign = 'center'
  ctx.textBaseline = 'top'
  ctx.fillStyle = cssVar('--orca-card-foreground') || '#eee'
  ctx.font = font(13, true)
  ctx.fillText(clip(ctx, node.name, inner), a.x + w / 2, cy)
  cy += 17 * fs * cam.scale

  // state chip: icon + text, never color alone (doc §5)
  ctx.font = font(11)
  {
    const label = view.stateLabel(node.state)
    const chipW = ctx.measureText(`${meta.icon} ${label}`).width + 10
    ctx.fillStyle = color
    ctx.globalAlpha = 0.18
    roundRect(ctx, a.x + w / 2 - chipW / 2, cy, chipW, 15 * Math.min(1, cam.scale) + 2, 7)
    ctx.fill()
    ctx.globalAlpha = 1
    ctx.fillStyle = color
    ctx.fillText(`${meta.icon} ${label}`, a.x + w / 2, cy + 2 * cam.scale)
    cy += 20 * fs * cam.scale
  }

  if (node.todoCount > 0) {
    const bx = a.x + w - 16 * cam.scale
    const by = a.y + 14 * cam.scale
    ctx.fillStyle = cssVar('--state-attention') || '#d97706'
    ctx.beginPath()
    ctx.arc(bx, by, 8 * Math.min(1, cam.scale), 0, Math.PI * 2)
    ctx.fill()
    ctx.fillStyle = '#fff'
    ctx.font = `bold ${Math.max(8, 10 * cam.scale)}px sans-serif`
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.fillText(String(node.todoCount), bx, by + 0.5)
    ctx.textAlign = 'center'
    ctx.textBaseline = 'top'
  }

  if (!mid && !expanded) {
    ctx.font = font(10.5)
    ctx.fillStyle = cssVar('--orca-muted-foreground') || '#999'
    ctx.fillText(clip(ctx, node.bot ? `Bot · ${node.bot}` : `${node.agent || 'agent'} · ${node.host}`, inner), a.x + w / 2, cy)
    cy += 14 * fs * cam.scale
  }

  // 内容：收起只显示标题（状态徽标/进度条保留）；展开才显示中文详情，居中（需求 5）。
  const bodyText = expanded ? node.detail || node.summary || node.purpose || '' : ''
  if (!far && bodyText) {
    ctx.font = font(expanded ? 11.5 : 10.5)
    ctx.fillStyle = cssVar('--orca-muted-foreground') || '#aaa'
    const avail = a.y + h - 12 * cam.scale - cy
    const lineH = (expanded ? 16 : 13) * fs * cam.scale
    const maxLines = Math.max(1, Math.floor(avail / lineH))
    const lines = wrapClip(ctx, bodyText, inner, expanded ? maxLines : Math.min(2, maxLines))
    for (const line of lines) {
      if (cy + lineH > a.y + h - 6 * cam.scale) break
      ctx.fillText(line, a.x + w / 2, cy)
      cy += lineH
    }
  }

  // 进度条（需求 4，选择 C）：长度 = 清单完成数 / 总数；勾满即 100%。没有清单就不画。
  const prog = nodeProgress(node)
  if (prog && !far) {
    const barW = inner
    const barH = 7 * Math.min(1.15, cam.scale) * Math.max(1, fs * 0.9)
    const bx = a.x + w / 2 - barW / 2
    const by = a.y + h - barH - 9 * cam.scale
    ctx.fillStyle = cssVar('--orca-input') || '#3a3a3a'
    roundRect(ctx, bx, by, barW, barH, barH / 2)
    ctx.fill()
    if (prog.done > 0) {
      ctx.fillStyle = prog.done === prog.total ? cssVar('--state-done') || '#22c55e' : color
      roundRect(ctx, bx, by, Math.max(barH, (barW * prog.done) / prog.total), barH, barH / 2)
      ctx.fill()
    }
    ctx.font = font(9)
    ctx.fillStyle = cssVar('--orca-muted-foreground') || '#888'
    ctx.fillText(`${view.t('progressLabel', prog.done, prog.total)} · ${prog.pct}%`, a.x + w / 2, by - 11 * cam.scale)
  } else if (!mid && node.nextWakeAt) {
    // 触发方式（doc P1-12）：下次唤醒时间近看可见。
    ctx.font = font(9.5)
    ctx.fillStyle = cssVar('--orca-muted-foreground') || '#888'
    ctx.fillText(`⏰ ${new Date(node.nextWakeAt).toLocaleString()}`, a.x + w / 2, a.y + h - 14 * cam.scale)
  }

  ctx.textAlign = 'left'
  ctx.textBaseline = 'alphabetic'
  drawPortAndHandle(node, a, w, h)
  ctx.restore()
}

/** Out-port at right-middle plus the bottom-right resize grip（需求 4：自由调整大小）. */
function drawPortAndHandle(node, a, w, h) {
  ctx.fillStyle = cssVar('--orca-input') || '#555'
  ctx.beginPath()
  ctx.arc(a.x + w, a.y + h / 2, 5 * Math.min(1, cam.scale), 0, Math.PI * 2)
  ctx.fill()
  ctx.strokeStyle = cssVar('--orca-border') || '#666'
  ctx.lineWidth = 1
  ctx.stroke()
  ctx.save()
  ctx.strokeStyle = cssVar('--orca-muted-foreground') || '#888'
  ctx.lineWidth = 1.4
  const g = 4 * cam.scale
  for (let i = 0; i < 2; i++) {
    const off = (i + 1) * 4 * Math.min(1.2, cam.scale)
    ctx.beginPath()
    ctx.moveTo(a.x + w - g - off + g, a.y + h - g - off)
    ctx.lineTo(a.x + w - g - off, a.y + h - g - off + g)
    ctx.stroke()
  }
  ctx.restore()
}

function clip(g, text, max) {
  if (!text) return ''
  if (g.measureText(text).width <= max) return text
  let out = text
  while (out.length > 1 && g.measureText(`${out}…`).width > max) out = out.slice(0, -1)
  return `${out}…`
}

function wrapClip(g, text, max, maxLines) {
  if (!text) return []
  const lines = []
  let rest = text
  while (rest && lines.length < maxLines) {
    const cut = clip(g, rest, max)
    lines.push(cut)
    if (cut === rest) break
    rest = rest.slice(cut.length).trim()
  }
  return lines
}

// ---------- minimap ----------
function drawMinimap(rect) {
  const b = bounds
  mctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  mctx.clearRect(0, 0, 200, 132)
  mctx.fillStyle = cssVar('--orca-background') || '#111'
  mctx.fillRect(0, 0, 200, 132)
  const pad = 6
  const sx = (200 - pad * 2) / Math.max(b.maxX - b.minX, 1)
  const sy = (132 - pad * 2) / Math.max(b.maxY - b.minY, 1)
  const s = Math.min(sx, sy)
  const ox = pad + ((200 - pad * 2) - (b.maxX - b.minX) * s) / 2
  const oy = pad + ((132 - pad * 2) - (b.maxY - b.minY) * s) / 2
  live._mini = { s, ox, oy, b }
  for (const id of live.order) {
    const node = live.nodes.get(id)
    if (!node || node._hidden) continue
    const p = nodePos(node)
    const sz = nodeSize(node)
    mctx.fillStyle = cssVar((STATES[node.state] || STATES.idle).color) || '#888'
    mctx.fillRect(ox + (p.x - b.minX) * s, oy + (p.y - b.minY) * s, Math.max(2, sz.w * s), Math.max(1.5, sz.h * s))
  }
  // viewport
  const vx = ox + (-cam.x / cam.scale - b.minX) * s
  const vy = oy + (-cam.y / cam.scale - b.minY) * s
  mctx.strokeStyle = cssVar('--orca-primary') || '#7aa2ff'
  mctx.lineWidth = 1.2
  mctx.strokeRect(vx, vy, (rect.width / cam.scale) * s, (rect.height / cam.scale) * s)
}

minimap.addEventListener('pointerdown', (event) => {
  const info = live._mini
  if (!info) return
  const rect = minimap.getBoundingClientRect()
  const mx = event.clientX - rect.left
  const my = event.clientY - rect.top
  const wx = info.b.minX + (mx - info.ox) / info.s
  const wy = info.b.minY + (my - info.oy) / info.s
  const stage = canvas.getBoundingClientRect()
  cam.x = stage.width / 2 - wx * cam.scale
  cam.y = stage.height / 2 - wy * cam.scale
  draw()
  drag = { mode: 'minimap' }
  minimap.setPointerCapture(event.pointerId)
})

// ---------- pointer ----------
// 中键=平移：拦掉 Chromium 的中键自动滚动，否则按下中键会弹 autoscroll。
canvas.addEventListener('mousedown', (event) => {
  if (event.button === 1) event.preventDefault()
})
canvas.addEventListener('pointerdown', (event) => {
  canvas.focus()
  const rect = canvas.getBoundingClientRect()
  const px = event.clientX - rect.left
  const py = event.clientY - rect.top
  const w = screenToWorld(px, py)
  canvas.setPointerCapture(event.pointerId)
  const node = nodeAt(w.x, w.y)

  if (event.button === 2) return // the context menu owns right-click（需求 1、2）

  // Frame chrome first: its title bar moves the box, its border resizes it. Blank interior
  // stays the canvas, so a box never swallows node or wire interaction（大框不挡操作）.
  if (event.button === 0) {
    const frame = frameTitleAt(w.x, w.y)
    if (frame) {
      if (!sel.frames.has(frame.id)) sel.frames = new Set([frame.id])
      drag = { mode: 'frame', id: frame.id, ox: w.x, oy: w.y, x0: frame.x, y0: frame.y, moved: false }
      ui.frameDrag = frame.id
      draw()
      return
    }
    const edgeFrame = frameBorderAt(w.x, w.y)
    const handle = edgeFrame ? frameHandle(edgeFrame, w.x, w.y) : null
    if (edgeFrame && handle) {
      if (!sel.frames.has(edgeFrame.id)) sel.frames = new Set([edgeFrame.id])
      drag = { mode: 'frameResize', id: edgeFrame.id, handle, ox: w.x, oy: w.y, x0: edgeFrame.x, y0: edgeFrame.y, w0: edgeFrame.w, h0: edgeFrame.h }
      ui.frameDrag = edgeFrame.id
      draw()
      return
    }
  }

  if (node && portAt(node, px, py)) {
    ui.linkFrom = node.id
    canvas.classList.add('linking')
    drag = { mode: 'link' }
    return
  }
  // Bottom-right grip: free resize（需求 4）. Checked before the drag branch so grabbing the
  // corner never moves the node.
  if (node && event.button === 0 && resizeAt(node, px, py)) {
    const s = nodeSize(node)
    drag = { mode: 'resize', id: node.id, w0: s.w, h0: s.h, ox: w.x, oy: w.y }
    draw()
    return
  }
  if (node) {
    if (event.shiftKey || event.ctrlKey || event.metaKey) {
      if (sel.nodes.has(node.id)) sel.nodes.delete(node.id)
      else sel.nodes.add(node.id)
    } else if (!sel.nodes.has(node.id)) {
      sel.nodes = new Set([node.id])
    }
    sel.edges.clear()
    // 点节点=只选节点：上一右键选中的大框不再算入「选中」。
    sel.frames.clear()
    pushHistory()
    drag = {
      mode: 'node',
      ids: [...sel.nodes],
      ox: w.x,
      oy: w.y,
      start: new Map([...sel.nodes].map((id) => [id, { ...(live.layout.get(id) ?? nodePos(live.nodes.get(id))) }])),
      moved: false,
      // 纯左键（无修饰键）才允许单击开会话框；加减选不算"点开"。
      plain: event.button === 0 && !event.shiftKey && !event.ctrlKey && !event.metaKey,
    }
    ui.dragging = true
    draw()
    return
  }
  const edge = edgeAt(w.x, w.y)
  if (edge) {
    sel.edges = new Set([edge.id])
    sel.nodes.clear()
    window.dispatchEvent(new CustomEvent('edge:open', { detail: { edge, from: live.nodes.get(edge.from)?.name, to: live.nodes.get(edge.to)?.name } }))
    draw()
    return
  }
  // 左键空白=框选（用户要求）；平移改为 Space+左键 / 中键。
  const wantPan = event.button === 1 || ui.space
  if (event.button === 1) event.preventDefault()
  if (!event.shiftKey && !wantPan) {
    sel.nodes.clear()
    sel.edges.clear()
    window.dispatchEvent(new Event('selection:changed'))
  }
  drag = {
    mode: wantPan ? 'pan' : 'marquee',
    px0: px, py0: py,
    wx0: w.x, wy0: w.y, wx1: w.x, wy1: w.y,
    cam0: { x: cam.x, y: cam.y },
    // Shift 框选是追加：记住基线，每次 move 在基线上重算命中。
    base: event.shiftKey && !wantPan ? new Set(sel.nodes) : new Set(),
    baseFrames: event.shiftKey && !wantPan ? new Set(sel.frames) : new Set(),
  }
  if (drag.mode === 'pan') canvas.classList.add('panning')
  draw()
})

canvas.addEventListener('pointermove', (event) => {
  const rect = canvas.getBoundingClientRect()
  const px = event.clientX - rect.left
  const py = event.clientY - rect.top
  ui.pointer = { x: px, y: py }
  const w = screenToWorld(px, py)

  if (drag && drag.mode === 'pan') {
    cam.x = drag.cam0.x + (px - drag.px0)
    cam.y = drag.cam0.y + (py - drag.py0)
    draw()
    return
  }
  if (drag && drag.mode === 'minimap') {
    const info = live._mini
    if (info) {
      const m = minimap.getBoundingClientRect()
      const wx = info.b.minX + (event.clientX - m.left - info.ox) / info.s
      const wy = info.b.minY + (event.clientY - m.top - info.oy) / info.s
      cam.x = rect.width / 2 - wx * cam.scale
      cam.y = rect.height / 2 - wy * cam.scale
      draw()
    }
    return
  }
  if (drag && drag.mode === 'node') {
    const dx = w.x - drag.ox
    const dy = w.y - drag.oy
    if (Math.abs(dx) > 1 || Math.abs(dy) > 1) drag.moved = true
    for (const id of drag.ids) {
      const base = drag.start.get(id)
      if (base) live.layout.set(id, { x: base.x + dx, y: base.y + dy })
    }
    // 吸附预览: the frame the dragged node is entering glows（拖到框附近即吸附）.
    ui.snapFrame = nearestFrame(drag.ids)
    draw()
    return
  }
  if (drag && drag.mode === 'frame') {
    const dx = w.x - drag.ox
    const dy = w.y - drag.oy
    if (Math.abs(dx) > 1 || Math.abs(dy) > 1) drag.moved = true
    const f = live.frames.find((x) => x.id === drag.id)
    if (f) {
      f.x = Math.round(drag.x0 + dx)
      f.y = Math.round(drag.y0 + dy)
    }
    draw()
    return
  }
  if (drag && drag.mode === 'frameResize') {
    const dx = w.x - drag.ox
    const dy = w.y - drag.oy
    const f = live.frames.find((x) => x.id === drag.id)
    if (f) resizeFrame(f, drag, dx, dy)
    draw()
    return
  }
  if (drag && drag.mode === 'marquee') {
    drag.wx1 = w.x
    drag.wy1 = w.y
    const x0 = Math.min(drag.wx0, drag.wx1)
    const x1 = Math.max(drag.wx0, drag.wx1)
    const y0 = Math.min(drag.wy0, drag.wy1)
    const y1 = Math.max(drag.wy0, drag.wy1)
    sel.nodes = new Set(drag.base ?? [])
    for (const id of live.order) {
      const node = live.nodes.get(id)
      if (!node || node._hidden) continue
      const p = nodePos(node)
      const s = nodeSize(node)
      if (p.x + s.w > x0 && p.x < x1 && p.y + s.h > y0 && p.y < y1) sel.nodes.add(id)
    }
    // 大框整体被 marquee 包住才算选中（局部排布时整框随成员一起走）。
    sel.frames = new Set([...(drag.baseFrames ?? [])].filter((id) => live.frames.some((f) => f.id === id)))
    for (const f of live.frames) {
      if (f.x >= x0 && f.x + f.w <= x1 && f.y >= y0 && f.y + f.h <= y1) sel.frames.add(f.id)
    }
    window.dispatchEvent(new Event('selection:changed'))
    draw()
    return
  }
  if (drag && drag.mode === 'link') {
    draw()
    return
  }
  if (drag && drag.mode === 'resize') {
    const s = live.views[drag.id] ?? {}
    live.views[drag.id] = {
      ...s,
      w: Math.max(MIN_W, Math.min(MAX_W, Math.round(drag.w0 + (w.x - drag.ox)))),
      h: Math.max(MIN_H, Math.min(MAX_H, Math.round(drag.h0 + (w.y - drag.oy)))),
    }
    draw()
    return
  }
  const node = nodeAt(w.x, w.y)
  const edge = node ? null : edgeAt(w.x, w.y)
  const overHandle = node ? resizeAt(node, px, py) : false
  const frame = node ? null : frameAt(w.x, w.y)
  const frameHandleName = frame && !frameTitleAt(w.x, w.y) ? frameHandle(frame, w.x, w.y) : null
  const nextHover = frame ? frame.id : null
  if (node !== hoverNode || edge !== hoverEdge || overHandle !== hoverHandle || nextHover !== ui.frameHover) {
    hoverNode = node
    hoverEdge = edge
    hoverHandle = overHandle
    ui.frameHover = nextHover
    canvas.style.cursor = frameCursor(frame, frameHandleName) ?? (overHandle ? 'nwse-resize' : node ? (portAt(node, px, py) ? 'crosshair' : 'pointer') : edge ? 'pointer' : 'crosshair')
    draw()
  }
})

/** Cursor tells the box apart from the canvas: move on the title, 8-way on the border. */
function frameCursor(frame, handle) {
  if (!frame) return null
  if (!handle) return 'move'
  return { n: 'ns-resize', s: 'ns-resize', w: 'ew-resize', e: 'ew-resize', nw: 'nwse-resize', se: 'nwse-resize', ne: 'nesw-resize', sw: 'nesw-resize' }[handle] ?? 'move'
}

/** Apply a border drag: the handle's side(s) follow the pointer, clamped to the minimum. */
function resizeFrame(f, drag, dx, dy) {
  const h = drag.handle
  let x = drag.x0
  let y = drag.y0
  let w2 = drag.w0
  let h2 = drag.h0
  if (h.includes('w')) {
    w2 = Math.max(FRAME_MIN_W, drag.w0 - dx)
    x = drag.x0 + (drag.w0 - w2)
  }
  if (h.includes('e')) w2 = Math.max(FRAME_MIN_W, drag.w0 + dx)
  if (h.includes('n')) {
    h2 = Math.max(FRAME_MIN_H, drag.h0 - dy)
    y = drag.y0 + (drag.h0 - h2)
  }
  if (h.includes('s')) h2 = Math.max(FRAME_MIN_H, drag.h0 + dy)
  f.x = Math.round(x)
  f.y = Math.round(y)
  f.w = Math.round(w2)
  f.h = Math.round(h2)
}

/** Which frame the dragged nodes would join: the one whose rect they are nearest the centre
 *  of, within a snap distance. Membership is geometric, so "snap" means nudge them inside. */
function nearestFrame(ids) {
  if (live.frames.length === 0) return null
  let cx = 0
  let cy = 0
  let n = 0
  for (const id of ids) {
    const p = live.layout.get(id)
    if (!p) continue
    const node = live.nodes.get(id)
    const s = nodeSize(node)
    cx += p.x + s.w / 2
    cy += p.y + s.h / 2
    n++
  }
  if (n === 0) return null
  cx /= n
  cy /= n
  let best = null
  let bestD = Infinity
  for (const f of live.frames) {
    const fx = f.x + f.w / 2
    const fy = f.y + f.h / 2
    const dx = Math.max(0, Math.abs(cx - fx) - f.w / 2)
    const dy = Math.max(0, Math.abs(cy - fy) - f.h / 2)
    const d = Math.hypot(dx, dy)
    if (d < bestD) {
      bestD = d
      best = f
    }
  }
  return best && bestD <= 90 ? best.id : null
}

/** Pull the selection into a frame's padding band so membership becomes intentional（吸附入框）. */
function snapIntoFrame(frameId, ids) {
  const f = live.frames.find((x) => x.id === frameId)
  if (!f) return
  let inside = 0
  for (const id of ids) {
    const node = live.nodes.get(id)
    const p = live.layout.get(id)
    if (!node || !p) continue
    const s = nodeSize(node)
    const cx = p.x + s.w / 2
    const cy = p.y + s.h / 2
    if (cx >= f.x && cx <= f.x + f.w && cy >= f.y && cy <= f.y + f.h) inside++
  }
  if (inside > 0) return // already a member: no nudge needed
  let cx = 0
  let cy = 0
  let n = 0
  for (const id of ids) {
    const p = live.layout.get(id)
    const node = live.nodes.get(id)
    if (!p || !node) continue
    const s = nodeSize(node)
    cx += p.x + s.w / 2
    cy += p.y + s.h / 2
    n++
  }
  if (n === 0) return
  cx /= n
  cy /= n
  const tx = f.x + Math.min(f.w / 2, Math.max(60, f.w - 60))
  const ty = f.y + Math.min(f.h / 2, Math.max(50, f.h - 50))
  for (const id of ids) {
    const p = live.layout.get(id)
    const node = live.nodes.get(id)
    if (!p || !node) continue
    const s = nodeSize(node)
    live.layout.set(id, { x: Math.round(p.x + (tx - cx)), y: Math.round(p.y + (ty - cy)) })
  }
}

canvas.addEventListener('pointerup', async (event) => {
  const rect = canvas.getBoundingClientRect()
  const px = event.clientX - rect.left
  const py = event.clientY - rect.top
  const w = screenToWorld(px, py)
  canvas.classList.remove('panning', 'linking')
  if (drag && drag.mode === 'link' && ui.linkFrom) {
    const target = nodeAt(w.x, w.y)
    const from = ui.linkFrom
    ui.linkFrom = null
    if (target && target.id !== from) await addEdge(from, target.id)
    // Released over empty canvas: the wire asks what to build there — the same four
    // create entries as the blank-canvas menu; the chosen node then wires itself to the
    // source（拖线落空白=就地新建并自动连线，用户要求）.
    else if (!target) {
      window.dispatchEvent(new CustomEvent('canvas:linkdrop', { detail: { from, x: w.x, y: w.y, clientX: event.clientX, clientY: event.clientY } }))
      draw()
    } else draw()
  } else if (drag && drag.mode === 'resize') {
    const s = live.views[drag.id]
    if (s) persistView(drag.id, { w: s.w, h: s.h })
    draw()
  } else if (drag && drag.mode === 'node') {
    if (drag.moved) {
      // Releasing near a frame commits the snap（拖近框边=吸附入框）.
      if (ui.snapFrame) snapIntoFrame(ui.snapFrame, drag.ids)
      persistEdits()
      persistFrames()
    } else if (drag.plain && sel.nodes.size === 1 && ui.drawer !== [...sel.nodes][0]) {
      // 单击（没拖动）= 打开该节点的会话抽屉（用户要求：点节点弹会话框）；
      // 已开着的再点不重渲染（双击展开时不闪）。
      window.dispatchEvent(new CustomEvent('node:open', { detail: [...sel.nodes][0] }))
    }
    window.dispatchEvent(new Event('selection:changed'))
  } else if (drag && drag.mode === 'marquee') {
    window.dispatchEvent(new Event('selection:changed'))
  } else if ((drag && drag.mode === 'frame') || (drag && drag.mode === 'frameResize')) {
    if (drag.moved !== false) persistFrames()
  }
  if (drag && drag.mode === 'minimap') minimap.releasePointerCapture?.(event.pointerId)
  ui.frameDrag = null
  ui.snapFrame = null
  drag = null
  ui.dragging = false
  draw()
})

// Double-click opens and closes the node's content in place（需求 5：点开在节点上居中展开）.
// Details move to the context menu / Enter, because expanding must not need a side panel.
canvas.addEventListener('dblclick', (event) => {
  const rect = canvas.getBoundingClientRect()
  const w = screenToWorld(event.clientX - rect.left, event.clientY - rect.top)
  const node = nodeAt(w.x, w.y)
  if (node) toggleExpand(node.id)
})

/** Toggle expand, growing the box to fit the content the first time it opens. */
export function toggleExpand(nodeId) {
  const node = live.nodes.get(nodeId)
  if (!node) return
  const s = nodeSize(node)
  if (s.expanded) {
    persistView(nodeId, { expanded: false })
  } else {
    persistView(nodeId, { expanded: true, h: Math.max(s.h, expandedHeight(node, s.w)) })
  }
  draw()
  window.dispatchEvent(new Event('canvas:changed'))
}

/** Rough content height so an expanded node actually shows its text (需求 4/5). */
function expandedHeight(node, w) {
  const text = node.detail || node.summary || node.purpose || ''
  const padX = 20
  const perLine = Math.max(8, Math.floor((w - padX) / (11.5 * nodeSize(node).font)))
  const lines = Math.max(2, Math.ceil(text.length / perLine))
  const header = 96
  const bar = nodeProgress(node) ? 34 : 12
  return Math.min(MAX_H, header + lines * 17 + bar)
}

canvas.addEventListener('wheel', (event) => {
  event.preventDefault()
  const rect = canvas.getBoundingClientRect()
  const px = event.clientX - rect.left
  const py = event.clientY - rect.top
  const before = screenToWorld(px, py)
  const factor = Math.exp(-event.deltaY * 0.0016)
  cam.scale = Math.max(0.12, Math.min(2.4, cam.scale * factor))
  cam.x = px - before.x * cam.scale
  cam.y = py - before.y * cam.scale
  draw()
})

canvas.addEventListener('contextmenu', (event) => {
  event.preventDefault()
  const rect = canvas.getBoundingClientRect()
  const w = screenToWorld(event.clientX - rect.left, event.clientY - rect.top)
  const node = nodeAt(w.x, w.y)
  const edge = node ? null : edgeAt(w.x, w.y)
  // A box's own chrome gets the 大框 menu; its blank interior is still plain canvas（框内空白
  // 可继续操作节点，框的菜单挂在标题栏/边线上）.
  const frame = node || edge ? null : frameAt(w.x, w.y)
  // 右键未选中的节点 = 先单选它：菜单永远作用于「所右键的东西」，而不是旧选择。
  if (node && !sel.nodes.has(node.id)) {
    sel.nodes = new Set([node.id])
    sel.edges.clear()
    window.dispatchEvent(new Event('selection:changed'))
  }
  if (edge) sel.edges = new Set([edge.id])
  window.dispatchEvent(new CustomEvent('canvas:context', { detail: { node: node?.id ?? null, edge: edge?.id ?? null, frame: frame?.id ?? null, wx: w.x, wy: w.y, clientX: event.clientX, clientY: event.clientY } }))
  draw()
})

export async function addEdge(from, to) {
  const answer = await ask('canvas.edgeAdd', { from, to })
  if (answer && answer.ok) {
    toast(view.t('edgeAdded'))
    // The person must still say what flows along it（需求 5：内容必填）.
    window.dispatchEvent(new CustomEvent('edge:created', { detail: { from, to } }))
  } else if (answer && answer.reason) {
    toast(`${view.t('edgeBlocked')}：${answer.reason}`, true) // doc P1-11: refusal names a reason
  }
}

/** Animate the viewport to a node when an edge indicator is clicked (doc P0-5). */
export function flyTo(nodeId) {
  const b = computeBounds()
  void b
  const rect = canvas.getBoundingClientRect()
  const start = { ...cam }
  const node = live.nodes.get(nodeId)
  if (!node) return
  const p = nodePos(node)
  const s = nodeSize(node)
  const target = {
    scale: Math.max(0.75, Math.min(1.1, cam.scale)),
    x: rect.width / 2 - (p.x + s.w / 2) * cam.scale,
    y: rect.height / 2 - (p.y + s.h / 2) * cam.scale,
  }
  if (ui.reduceMotion) {
    cam.scale = target.scale
    cam.x = target.x
    cam.y = target.y
    draw()
    return
  }
  const t0 = performance.now()
  const step = (now) => {
    const k = Math.min(1, (now - t0) / 320)
    const e = 1 - Math.pow(1 - k, 3)
    cam.x = start.x + (target.x - start.x) * e
    cam.y = start.y + (target.y - start.y) * e
    cam.scale = start.scale + (target.scale - start.scale) * e
    draw()
    if (k < 1) requestAnimationFrame(step)
  }
  requestAnimationFrame(step)
}

export function nodePosOf(id) {
  const node = live.nodes.get(id)
  return node ? nodePos(node) : null
}

export { resize }

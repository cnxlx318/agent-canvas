// 排布引擎：把选中/全部的节点与大框排成互不遮挡、规整自然的布局。
// 智能=按依赖分层 + 块级 shelf 装箱（大框连同框内成员成一个块、自适应尺寸；块与块之间数学上不重叠）。
// 竖向=保留的旧式依赖分层竖排（只动节点，不动大框）。
// 这里只改内存状态（live.layout / live.frames）；历史、持久化、重绘由调用方（app.js）负责。
import { live, nodeSize } from './state.js'
import { nodePosOf } from './render.js'

const BLOCK_GAP = 48 // 装箱块间距
const FRAME_PAD_X = 24
const FRAME_PAD_TOP = 44
const FRAME_PAD_BOTTOM = 20
const FRAME_MIN_W = 240
const FRAME_MIN_H = 160
const GAP_MAIN_H = 72 // 智能：主轴（依赖方向）层间距
const GAP_CROSS_H = 44 // 智能：交叉轴层内间距
const GAP_MAIN_V = 64 // 竖向：主轴（自上而下）间距
const GAP_CROSS_V = 56

function boxOf(id) {
  const p = nodePosOf(id) ?? { x: 0, y: 0 }
  const s = nodeSize(live.nodes.get(id) ?? { id })
  return { x: p.x, y: p.y, w: s.w, h: s.h }
}

/** 依赖分层（depth=最长父链，有环按访问栈截断）→ 相对坐标（左上角=0,0）+ 包围盒。
 *  axis 'h'：深度自左向右；'v'：深度自上而下。同层保持现有顺序、各层沿交叉轴居中。
 *  层内顺序排开 + 层间按最大主轴尺寸推进 → 同一层内任何两个元素不重叠。 */
function layerNodes(ids, axis) {
  const horiz = axis === 'h'
  const gMain = horiz ? GAP_MAIN_H : GAP_MAIN_V
  const gCross = horiz ? GAP_CROSS_H : GAP_CROSS_V
  const inSet = new Set(ids)
  const depth = new Map()
  const visit = (id, guard) => {
    if (depth.has(id)) return depth.get(id)
    if (guard.has(id)) return 0
    guard.add(id)
    const parents = live.edges.filter((e) => e.to === id && inSet.has(e.from)).map((e) => e.from)
    const d = parents.length === 0 ? 0 : Math.max(...parents.map((p) => visit(p, guard))) + 1
    depth.set(id, d)
    return d
  }
  for (const id of ids) visit(id, new Set())
  const layers = new Map()
  for (const id of ids) {
    const d = depth.get(id) ?? 0
    if (!layers.has(d)) layers.set(d, [])
    layers.get(d).push(id)
  }
  const axisOf = (id) => (horiz ? boxOf(id).y : boxOf(id).x)
  for (const list of layers.values()) list.sort((a, b) => axisOf(a) - axisOf(b))
  const cols = []
  let main = 0
  let maxCross = 0
  for (const d of [...layers.keys()].sort((a, b) => a - b)) {
    let cross = 0
    let layerMain = 0
    const col = []
    for (const id of layers.get(d)) {
      const b = boxOf(id)
      const m = horiz ? b.w : b.h
      const c = horiz ? b.h : b.w
      // 同层共享主轴坐标、只沿交叉轴排开：主轴推进取层内最大主轴尺寸。
      col.push({ id, cross })
      layerMain = Math.max(layerMain, m)
      cross += c + gCross
    }
    const layerCross = Math.max(0, cross - gCross)
    maxCross = Math.max(maxCross, layerCross)
    cols.push({ mainOffset: main, layerCross, col })
    main += Math.max(0, layerMain - gMain) + gMain
  }
  const mainTotal = Math.max(0, main - gMain)
  const pos = new Map()
  for (const { mainOffset, layerCross, col } of cols) {
    const base = (maxCross - layerCross) / 2
    for (const it of col) {
      const m = Math.round(mainOffset)
      const c = Math.round(base + it.cross)
      pos.set(it.id, horiz ? { x: m, y: c } : { x: c, y: m })
    }
  }
  return { pos, w: horiz ? mainTotal : maxCross, h: horiz ? maxCross : mainTotal }
}

/** 无向连通分量（边只在给定集合内部统计）：一张关系网 = 一个装箱块。 */
function components(ids) {
  const inSet = new Set(ids)
  const adj = new Map()
  for (const id of ids) adj.set(id, [])
  for (const e of live.edges) {
    if (!inSet.has(e.from) || !inSet.has(e.to) || e.from === e.to) continue
    adj.get(e.from).push(e.to)
    adj.get(e.to).push(e.from)
  }
  const seen = new Set()
  const out = []
  for (const id of ids) {
    if (seen.has(id)) continue
    seen.add(id)
    const stack = [id]
    const comp = []
    while (stack.length) {
      const cur = stack.pop()
      comp.push(cur)
      for (const nxt of adj.get(cur)) if (!seen.has(nxt)) (seen.add(nxt), stack.push(nxt))
    }
    out.push(comp)
  }
  return out
}

/** 智能核心：大框（连同成员）与连通分量各成一个块 → shelf 装箱。
 *  块按主轴尺寸降序逐行排放、行满换行：块矩形互不重叠 ⇒ 元素互不遮挡。
 *  框内成员按新框位置重排，成员中心始终落在框内 ⇒ 框与节点不遮挡、归属不丢。 */
function buildSmart(frames, nodeIds, origin) {
  const members = live._frameMembers ?? {}
  const blocks = []
  const consumed = new Set()
  let nodeCount = 0
  for (const f of frames) {
    const mem = (members[f.id] ?? []).filter((id) => live.nodes.has(id) && !live.nodes.get(id)._hidden)
    let w = Math.max(FRAME_MIN_W, f.w)
    let h = Math.max(FRAME_MIN_H, f.h)
    let lay = null
    if (mem.length > 0) {
      lay = layerNodes(mem, 'h')
      w = Math.max(FRAME_MIN_W, Math.ceil(lay.w + FRAME_PAD_X * 2))
      h = Math.max(FRAME_MIN_H, Math.ceil(lay.h + FRAME_PAD_TOP + FRAME_PAD_BOTTOM))
      nodeCount += mem.length
    }
    for (const id of mem) consumed.add(id)
    blocks.push({ f, mem, lay, w, h })
  }
  for (const comp of components(nodeIds.filter((id) => !consumed.has(id)))) {
    const lay = layerNodes(comp, 'h')
    nodeCount += comp.length
    blocks.push({ lay, w: Math.ceil(lay.w), h: Math.ceil(lay.h) })
  }
  const area = blocks.reduce((a, b) => a + (b.w + BLOCK_GAP) * (b.h + BLOCK_GAP), 0)
  const widest = blocks.reduce((a, b) => Math.max(a, b.w), 0)
  const targetW = Math.max(widest, Math.round(Math.sqrt(area * 1.5)))
  let x = origin.x
  let y = origin.y
  let rowH = 0
  for (const b of [...blocks].sort((p, q) => Math.max(q.w, q.h) - Math.max(p.w, p.h))) {
    if (x > origin.x && x - origin.x + b.w > targetW) {
      x = origin.x
      y += rowH + BLOCK_GAP
      rowH = 0
    }
    const bx = Math.round(x)
    const by = Math.round(y)
    if (b.f) {
      b.f.x = bx
      b.f.y = by
      b.f.w = b.w
      b.f.h = b.h
      if (b.lay) for (const [id, p] of b.lay.pos) live.layout.set(id, { x: Math.round(bx + FRAME_PAD_X + p.x), y: Math.round(by + FRAME_PAD_TOP + p.y) })
    } else {
      for (const [id, p] of b.lay.pos) live.layout.set(id, { x: Math.round(bx + p.x), y: Math.round(by + p.y) })
    }
    x += b.w + BLOCK_GAP
    rowH = Math.max(rowH, b.h)
  }
  return { nodes: nodeCount, blocks: blocks.length }
}

/** 智能排布入口。frameIds/nodeIds 省略=全部；给出则只动这些（框成员随框走，自动包含）。 */
export function smartLayout({ frameIds = null, nodeIds = null, origin }) {
  const frames = live.frames.filter((f) => !frameIds || frameIds.has(f.id))
  const members = live._frameMembers ?? {}
  const consumed = new Set()
  for (const f of frames) for (const id of members[f.id] ?? []) consumed.add(id)
  // 没被选中的大框：其成员留在原地——把「框里挑出的几个节点」搬走会拆散别人的分组。
  const inOtherFrame = new Set()
  for (const f of live.frames) {
    if (frames.includes(f)) continue
    for (const id of members[f.id] ?? []) inOtherFrame.add(id)
  }
  const nodes = live.order.filter(
    (id) => live.nodes.get(id) && !live.nodes.get(id)._hidden && !consumed.has(id) && !inOtherFrame.has(id) && (!nodeIds || nodeIds.has(id))
  )
  return buildSmart(frames, nodes, origin)
}

/** 竖向排布（保留的旧式行为）：依赖深度→列、列内自上而下，只动节点、不动大框。 */
export function layoutVertical(ids, origin) {
  const inSet = new Set(ids)
  const depth = new Map()
  const visit = (id, guard) => {
    if (depth.has(id)) return depth.get(id)
    if (guard.has(id)) return 0
    guard.add(id)
    const parents = live.edges.filter((e) => e.to === id && inSet.has(e.from)).map((e) => e.from)
    const d = parents.length === 0 ? 0 : Math.max(...parents.map((p) => visit(p, guard))) + 1
    depth.set(id, d)
    return d
  }
  for (const id of ids) visit(id, new Set())
  const columns = new Map()
  for (const id of ids) {
    const d = depth.get(id) ?? 0
    if (!columns.has(d)) columns.set(d, [])
    columns.get(d).push(id)
  }
  for (const d of [...columns.keys()].sort((a, b) => a - b)) {
    columns.get(d).forEach((id, index) => live.layout.set(id, { x: Math.round(origin.x + d * 280), y: Math.round(origin.y + index * 150) }))
  }
}

/** 只整理某个大框内部：成员按智能分层重排，框自适应收缩到贴合内容（框位置不动）。 */
export function relayoutFrame(f) {
  const members = (live._frameMembers?.[f.id] ?? f.members ?? []).filter((id) => live.nodes.get(id) && !live.nodes.get(id)._hidden)
  if (members.length === 0) return false
  const lay = layerNodes(members, 'h')
  f.w = Math.max(FRAME_MIN_W, Math.ceil(lay.w + FRAME_PAD_X * 2))
  f.h = Math.max(FRAME_MIN_H, Math.ceil(lay.h + FRAME_PAD_TOP + FRAME_PAD_BOTTOM))
  for (const [id, p] of lay.pos) live.layout.set(id, { x: Math.round(f.x + FRAME_PAD_X + p.x), y: Math.round(f.y + FRAME_PAD_TOP + p.y) })
  return true
}

/** 属于「未选中大框」的节点：局部排布不动它们（搬走会拆散别人的分组）。 */
export function otherFrameNodeIds(frames) {
  const picked = new Set(frames.map((f) => f.id))
  const members = live._frameMembers ?? {}
  const out = new Set()
  for (const f of live.frames) {
    if (picked.has(f.id)) continue
    for (const id of members[f.id] ?? []) out.add(id)
  }
  return out
}

/** 竖向排布只动节点：给选中的大框按成员新位置重新贴合（框位置取成员外接框），归属不丢。 */
export function fitFramesToMembers(frames) {
  const members = live._frameMembers ?? {}
  for (const f of frames) {
    const mem = (members[f.id] ?? []).filter((id) => live.nodes.has(id) && !live.nodes.get(id)._hidden)
    if (mem.length === 0) continue
    let x0 = Infinity
    let y0 = Infinity
    let x1 = -Infinity
    let y1 = -Infinity
    for (const id of mem) {
      const b = boxOf(id)
      x0 = Math.min(x0, b.x)
      y0 = Math.min(y0, b.y)
      x1 = Math.max(x1, b.x + b.w)
      y1 = Math.max(y1, b.y + b.h)
    }
    f.x = Math.round(x0 - FRAME_PAD_X)
    f.y = Math.round(y0 - FRAME_PAD_TOP)
    f.w = Math.max(FRAME_MIN_W, Math.round(x1 - x0 + FRAME_PAD_X * 2))
    f.h = Math.max(FRAME_MIN_H, Math.round(y1 - y0 + FRAME_PAD_TOP + FRAME_PAD_BOTTOM))
  }
}

/** 选中范围的外接矩形：局部排布的锚点（左上角）与完成后的视口目标。 */
export function scopeBounds(nodeIds, frames) {
  let x0 = Infinity
  let y0 = Infinity
  let x1 = -Infinity
  let y1 = -Infinity
  for (const id of nodeIds) {
    if (!live.nodes.has(id)) continue
    const b = boxOf(id)
    x0 = Math.min(x0, b.x)
    y0 = Math.min(y0, b.y)
    x1 = Math.max(x1, b.x + b.w)
    y1 = Math.max(y1, b.y + b.h)
  }
  for (const f of frames) {
    x0 = Math.min(x0, f.x)
    y0 = Math.min(y0, f.y)
    x1 = Math.max(x1, f.x + f.w)
    y1 = Math.max(y1, f.y + f.h)
  }
  return Number.isFinite(x0) ? { x0, y0, x1, y1 } : { x0: 0, y0: 0, x1: 0, y1: 0 }
}


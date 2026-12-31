// Shared canvas scene model. The worker builds CanvasNode/CanvasEdge/CanvasTodo from live
// Orca data; the panel renders them and edits only layout (positions, edges, groups).
import type { CanvasState } from './states.ts'

export type TodoKind = 'gate' | 'ask' | 'blocked'

export type CanvasTodo = {
  id: string // stable: "<kind>:<id>"
  kind: TodoKind
  nodeId: string // '' when the item cannot be tied to a node yet (kept, never dropped)
  question: string // what needs the person
  detail?: string
  options?: string[] // gate choices when known
  createdAt?: number
}

export type CanvasNode = {
  id: string // worktreeId, "bot:<name>", or "offer:<key>" for a pending create card
  name: string
  /** The template this node was created from, when it came from one. Template boards filter
   *  their nodes by this, so each template shows only what it made. */
  template?: string | null
  purpose?: string // specialty / SOUL.md first paragraph / task spec
  host: string // hostId, e.g. local, ssh:…, runtime:…
  hostConnected: boolean
  agent?: string | null
  state: CanvasState
  summary?: string // most recent overview line (last assistant message / prompt / comment)
  taskTitle?: string | null
  sessionId?: string | null // chat agent session, for replying (agent.send)
  todoCount: number
  bot?: string | null
  botHome?: boolean
  worktreeId?: string | null
  path?: string | null
  branch?: string | null
  repo?: string | null
  lastActivityAt?: number | null
  nextWakeAt?: number | null // automation next run bound to this node, when set
  /** Linked reviews/issues/refs shown as the node's in/out products (doc P0-3). */
  links?: string[]
  terminalCount?: number
  /** Execution checklist carried by a pending create card (doc P1-9). */
  steps?: StepItem[]
  /** Chinese detail line the worker composes from live fields (state/agent/host/todos). */
  detail?: string
  /** Person's own content text for the node (editable; shown expanded). */
  note?: string
  /** The bot's Orca avatar field (`mascot:<KEY>`), read from ~/.orca/bots/<name>/bot.json. */
  avatar?: string | null
  source: 'worktree' | 'bot' | 'offer'
}

export type EdgeKind = 'orchestration' | 'manual'

export type CanvasEdge = {
  id: string
  from: string
  to: string
  kind: EdgeKind
  /** What flows along the edge, shown when the edge is clicked (doc P0-6). */
  label?: string
  builtin: boolean // derived from Orca data; only manual edges are freely deletable
}

export type CanvasGroup = {
  id: string
  name: string
  members: string[] // node ids
}

/** Big container (ComfyUI-style group box): a 项目 or 群聊 drawn around its nodes.
 *  Membership is geometric (node center inside the rect); `project` is the bound repo name,
 *  so new worktrees of that project auto-place inside. `kind:'group'` boxes are canvas-side
 *  chat containers: Orca has no plugin API to create a real 群聊, so the box groups nodes and
 *  its menu jumps to Orca's own surfaces. */
export type CanvasFrame = {
  id: string
  kind: 'project' | 'group'
  name: string
  x: number
  y: number
  w: number
  h: number
  /** Bound repo / project name (kind 'project'); matching nodes auto-place inside. */
  project?: string | null
  /** Node ids last seen inside the rect (worker keeps it fresh on layout saves). */
  members?: string[]
}

/** One transcript line read back from a running agent session (`agent read`). */
export type ChatEntry = {
  kind: string // 'message' | 'tool' | …
  role?: string // 'user' | 'assistant' when kind === 'message'
  text?: string
  name?: string // tool name when kind === 'tool'
  state?: string // tool state
}

/** Usage bar for a session (host `agent.listSessions` row matched by sessionId). */
export type SessionUsage = {
  messageCount: number
  totalTokens: number
  updatedAt: number
}

export type StepItem = { text: string; done: boolean }

export type FlowMember = { name: string; purpose?: string; agent?: string | null }

export type CanvasTemplate = {
  id: string
  kind: 'builtin' | 'group' | 'flow' | 'user'
  name: string
  purpose: string
  steps: string[] // execution checklist shown after drop (doc P1-9)
  /** Flow templates carry what to recreate when dropped on the canvas (doc P1-14). */
  members?: FlowMember[]
  flowEdges?: { from: number; to: number }[] // indices into members
}

/** 代发建卡收单后的"待复核"凭据：慢死会话的 error 晚 30 秒+ 才落账（真机实测），
 *  同步窗口分辨不了"排队"与"慢死"——收单时记下它，后台定期用 wait 回执复查定性。 */
export type ProxyCheck = { bot: string; sid: string; rid: string | null; marker: string; at: number }

export type OfferRow = {
  key: string
  name: string
  purpose: string
  agent?: string | null
  template?: string | null
  steps?: StepItem[]
  createdAt: number
  accepted?: boolean
  /** 借 Bot 会话代发且尚未复核出结果时挂在这里；复核判坏=撤占位，判好=清空。 */
  proxyCheck?: ProxyCheck | null
  /** 占位已上画布、代发链还在后台跑（send→wait→转写核验 ~8s）；完成/失败由后台收尾改写。 */
  sending?: boolean
  /** 代发落点（哪只 Bot 的哪个会话）：占位「去确认」直达，不用扫各 Bot 找 marker。 */
  via?: { bot: string; sid: string } | null
}

export type AuditEntry = { at: number; action: string; detail: string }

/** Create-form options: the same agents and projects Orca's own create flow offers. */
export type CreateMeta = { agents: string[]; projects: { id: string; name: string }[] }

export type Snapshot = {
  nodes: CanvasNode[]
  edges: CanvasEdge[]
  todos: CanvasTodo[]
  hosts: { id: string; name: string; connected: boolean }[]
  generatedAt: number
  warnings: string[]
  /** Agent CLIs installed on this host, for the create form. */
  agents?: string[]
  /** Git projects available for worktree creation. */
  projects?: { id: string; name: string }[]
}

export type CanvasStatePayload = {
  snapshot: Snapshot
  /** The board this payload belongs to; the panel adopts it and re-filters its node set. */
  boardId: string
  groups: CanvasGroup[]
  /** Persisted node positions; the panel keeps its own drag state on top of these. */
  layout: LayoutMap
  audit: AuditEntry[]
  /** Per-node view state: size, font scale, expanded content. */
  views: Record<string, NodeView>
  /** Person's content notes keyed by node id. */
  notes: Record<string, string>
  /** Execution checklists keyed by node id; the only progress source (person's choice C). */
  stepLists: Record<string, StepItem[]>
  /** Edge routing style: PCB orthogonal walk or the old bezier curve. */
  routing: 'pcb' | 'bezier'
  /** Nodes removed from the canvas view only; the tasks keep running in Orca. */
  hidden: string[]
  /** 项目/群聊 big boxes, membership included. */
  frames: CanvasFrame[]
}

/** Size/font/expand overrides for one node. */
export type NodeView = { w?: number; h?: number; font?: number; expanded?: boolean }

/** A preset template the person created (deletable; builtin templates are not). */
export type UserTemplate = {
  id: string
  name: string
  purpose: string
  steps: string[]
  createdAt: number
}

export type LayoutMap = Record<string, { x: number; y: number }>

// Builds the canvas scene from live Orca data. One place decides how Orca concepts become
// nodes/edges/todos so nothing is invented: node = a task instance (worktree / bot),
// edge = dependency & context flow, todo = an approval/answer the person owes.
import type { Snapshot, CanvasNode, CanvasEdge, CanvasTodo, CanvasGroup } from './model.ts'
import { fromAgentState, fromAgentOutcome } from './states.ts'

// ---- CLI shapes (only the fields we read) ----
export type PsAgent = {
  paneKey?: string
  orcaSessionId?: string
  address?: string
  state?: string
  agentType?: string
  prompt?: string
  taskTitle?: string | null
  conversationName?: string | null
  lastAssistantMessage?: string | null
  mainAgent?: { state?: string; outcome?: string | null; stateStartedAt?: number } | null
  children?: PsAgent[]
}
export type PsWorktree = {
  worktreeId: string
  hostId: string | null
  repo?: string | null
  path?: string | null
  branch?: string | null
  displayName?: string | null
  bot?: string | null
  botHome?: boolean
  parentWorktreeId?: string | null
  childWorktreeIds?: string[]
  workspaceStatus?: string
  status?: string
  lastActivityAt?: number | null
  comment?: string
  agents?: PsAgent[]
  liveTerminalCount?: number
  unverifiableTerminalCount?: number
  linkedIssue?: string | null
  linkedPR?: string | null
  linkedLinearIssue?: string | null
  linkedGitLabMR?: string | null
  linkedGitLabIssue?: string | null
  linkedItems?: { kind?: string; url?: string; label?: string }[]
}
export type BotRow = { id: string; name: string; agent?: string | null; paused?: boolean; specialty?: string; linked?: unknown[]; chats?: { count?: number; home?: boolean } }
export type HostRow = { id: string; name: string; kind?: string; connected?: boolean; machineName?: string }
export type AutomationRow = { id: string; name: string; workspaceId?: string | null; projectId?: string | null; schedule?: string | null; nextRunAt?: number | null; enabled?: boolean; hostId?: string | null }
export type GateRow = { id: string; task?: string | null; question?: string; options?: string[]; createdAt?: number; status?: string; runId?: string | null }

export type SceneInput = {
  psWorktrees: PsWorktree[]
  bots: BotRow[]
  hosts: HostRow[]
  automations: AutomationRow[]
  /** Pending gates already joined to the run's task titles. */
  pendingGates: GateRow[]
  /** gate id → node id, resolved by the worker via task titles. */
  gateNodeIds: Record<string, string>
  customEdges: CanvasEdge[]
  customGroups: CanvasGroup[]
  /** node id → template id, recorded by the worker when a node was created from a template.
   *  Template boards keep only their own nodes (each template is its own canvas). */
  nodeTemplates?: Record<string, string>
  /** bot 名 → 头像字段（`mascot:<KEY>`），worker 扫 ~/.orca/bots 各 bot.json 出来的全量
   *  映射（bot list 没有 avatar 字段；按名字直接拼路径读会在目录名≠显示名时扑空）。 */
  botAvatars?: Record<string, string>
  warnings?: string[]
}

/** A worktree's attached reviews/issues are its visible in/out products (doc P0-3). */
function nodeLinks(wt: PsWorktree): string[] {
  const links: string[] = []
  for (const value of [wt.linkedIssue, wt.linkedPR, wt.linkedLinearIssue, wt.linkedGitLabMR, wt.linkedGitLabIssue]) {
    if (value) links.push(String(value))
  }
  for (const item of wt.linkedItems ?? []) {
    const label = item.url ?? item.label
    if (label) links.push(String(label))
  }
  return links
}

function flattenAgents(agents: PsAgent[] | undefined): PsAgent[] {
  if (!agents || agents.length === 0) return []
  const out: PsAgent[] = []
  const walk = (list: PsAgent[]) => {
    for (const a of list) {
      out.push(a)
      if (a.children && a.children.length) walk(a.children)
    }
  }
  walk(agents)
  return out
}

/** The agent that best represents a worktree: a live one wins, else the first. */
export function primaryAgent(agents: PsAgent[]): PsAgent | undefined {
  const live = agents.find((a) => a.state === 'working' || a.state === 'blocked' || a.state === 'waiting')
  return live ?? agents[0]
}

export function firstLine(text?: string | null): string | undefined {
  if (!text) return undefined
  const line = text.replace(/\s+/g, ' ').trim()
  if (!line) return undefined
  return line.length > 220 ? `${line.slice(0, 220)}…` : line
}

export function buildScene(input: SceneInput): Snapshot {
  const warnings: string[] = [...(input.warnings ?? [])]
  const nodes: CanvasNode[] = []
  const edges: CanvasEdge[] = []
  const todos: CanvasTodo[] = []
  const byId = new Map<string, CanvasNode>()

  const connectedHostIds = new Set(input.hosts.filter((h) => h.kind === 'local' || h.connected !== false).map((h) => h.id))
  const hostConnected = (hostId: string | null): boolean => !hostId || hostId === 'local' || connectedHostIds.has(hostId)

  const botDefaultAgent = new Map<string, string>()
  for (const b of input.bots) if (b.agent) botDefaultAgent.set(b.name, b.agent)
  // 头像统一从 botAvatars 取（worker 扫描 bot.json 的映射）：worktree 节点与 Bot 节点共用。

  // 1. Worktrees → nodes. A worktree is the doc's "task instance with its own workspace/session".
  for (const wt of input.psWorktrees) {
    const agents = flattenAgents(wt.agents)
    const primary = primaryAgent(agents)
    let state = fromAgentState(primary?.state ?? primary?.mainAgent?.state)
    state = fromAgentOutcome(state, primary?.mainAgent?.outcome)
    const connected = hostConnected(wt.hostId)
    // 失联 (doc §6): host down → keep the node, mark it offline. Recovery restores the state
    // naturally because the next snapshot re-derives from live data.
    if (!connected) state = 'offline'

    const summary = firstLine(primary?.lastAssistantMessage) ?? firstLine(primary?.prompt) ?? firstLine(wt.comment)
    const node: CanvasNode = {
      id: wt.worktreeId,
      name: wt.displayName || wt.bot || wt.repo || wt.worktreeId,
      template: input.nodeTemplates?.[wt.worktreeId] ?? null,
      purpose: firstLine(wt.comment),
      host: wt.hostId ?? 'local',
      hostConnected: connected,
      // Bot nodes show the bot's default agent (what bot set changes), not the session's agentType
      // (which stays on the old agent until the session is restarted).
      agent: wt.bot ? botDefaultAgent.get(wt.bot) ?? primary?.agentType ?? null : primary?.agentType ?? null,
      state,
      summary,
      taskTitle: primary?.taskTitle ?? null,
      sessionId: primary?.orcaSessionId ?? null,
      todoCount: 0,
      bot: wt.bot ?? null,
      botHome: wt.botHome ?? false,
      avatar: (wt.bot ? (input.botAvatars?.[wt.bot] || null) : null),
      worktreeId: wt.worktreeId,
      path: wt.path ?? null,
      branch: wt.branch ?? null,
      repo: wt.repo ?? null,
      lastActivityAt: wt.lastActivityAt ?? null,
      nextWakeAt: null,
      links: nodeLinks(wt),
      terminalCount: wt.liveTerminalCount ?? 0,
      source: 'worktree',
    }
    nodes.push(node)
    byId.set(node.id, node)
  }

  // 2. Bots without a bot-home worktree still appear (created-but-unstarted bots).
  for (const bot of input.bots) {
    if (input.psWorktrees.some((w) => w.bot === bot.name && w.botHome)) continue
    const id = `bot:${bot.name}`
    if (byId.has(id)) continue
    const node: CanvasNode = {
      id,
      name: bot.name,
      template: input.nodeTemplates?.[id] ?? null,
      purpose: firstLine(bot.specialty),
      host: 'local',
      hostConnected: true,
      agent: bot.agent ?? null,
      state: 'idle',
      summary: firstLine(bot.specialty),
      todoCount: 0,
      bot: bot.name,
      botHome: true,
      avatar: input.botAvatars?.[bot.name] ?? null,
      worktreeId: null,
      source: 'bot',
    }
    nodes.push(node)
    byId.set(id, node)
  }

  // 3. Worktree parent/child → directed dependency edges (upstream output feeds downstream).
  for (const wt of input.psWorktrees) {
    const parent = wt.parentWorktreeId
    if (parent && byId.has(parent) && byId.has(wt.worktreeId) && parent !== wt.worktreeId) {
      const id = `orchestration:${parent}->${wt.worktreeId}`
      if (!edges.some((e) => e.id === id)) {
        edges.push({ id, from: parent, to: wt.worktreeId, kind: 'orchestration', label: '派生任务：上游产物供下游使用', builtin: true })
      }
    }
  }

  // 4. Automation next-run bound to a workspace → node.nextWakeAt (doc P1-12 trigger view).
  for (const auto of input.automations) {
    if (auto.enabled === false || auto.nextRunAt == null || !auto.workspaceId) continue
    const node = byId.get(auto.workspaceId)
    if (node && (node.nextWakeAt == null || auto.nextRunAt < node.nextWakeAt)) node.nextWakeAt = auto.nextRunAt
  }

  // 5. Pending decision gates → 需要你处理 (doc P0-2/P0-4). A gate whose task can't be tied to
  // a worktree still lands in the inbox with an empty nodeId; it is never dropped.
  for (const gate of input.pendingGates) {
    const nodeId = input.gateNodeIds[gate.id] ?? ''
    todos.push({
      id: `gate:${gate.id}`,
      kind: 'gate',
      nodeId,
      question: gate.question || '需要你的决定',
      options: gate.options,
      createdAt: gate.createdAt,
    })
    const node = nodeId ? byId.get(nodeId) : undefined
    if (node) {
      node.todoCount++
      node.state = 'attention'
    }
  }

  // 6. A blocked agent is an ask the person owes: the node carries the marker and the inbox
  // lists it. Replying goes through Orca's own chat, never a second approval flow (doc §6).
  for (const wt of input.psWorktrees) {
    const node = byId.get(wt.worktreeId)
    if (!node || node.state === 'offline') continue
    const pending = flattenAgents(wt.agents).find((a) => a.state === 'blocked' || a.state === 'waiting')
    if (!pending) continue
    if (pending.state === 'blocked') {
      node.state = 'attention'
      node.todoCount++
      todos.push({
        id: `blocked:${wt.worktreeId}`,
        kind: 'blocked',
        nodeId: wt.worktreeId,
        question: `${node.name} 在等待你的回复`,
        detail: firstLine(pending.lastAssistantMessage),
      })
    } else if (node.todoCount === 0) {
      // No gate or ask owed: an agent merely waiting on the outside is 等待外部, not 需要你处理.
      node.state = 'waiting'
    }
  }

  // 7. Custom edges ride along here; the worker prunes ones whose ends no longer exist AFTER
  //    it has added the pending-offer placeholder nodes (an edge drawn to a pending card would
  //    otherwise vanish here — the scene cannot know those ids yet). Cycles stay refused on add.
  for (const e of input.customEdges) {
    if (e.from !== e.to) edges.push({ ...e, builtin: false })
  }

  return {
    nodes,
    edges,
    todos,
    hosts: input.hosts.map((h) => ({ id: h.id, name: h.name || h.id, connected: h.kind === 'local' ? true : h.connected !== false })),
    generatedAt: Date.now(),
    warnings,
  }
}

/** Cycle check for manual edges (doc §6: directed edges, no meaningless cycles). */
export function createsCycle(edges: { from: string; to: string }[], from: string, to: string): boolean {
  const out = new Map<string, string[]>()
  for (const e of edges) {
    const list = out.get(e.from)
    if (list) list.push(e.to)
    else out.set(e.from, [e.to])
  }
  const seen = new Set<string>()
  const stack = [to]
  while (stack.length) {
    const cur = stack.pop() as string
    if (cur === from) return true
    if (seen.has(cur)) continue
    seen.add(cur)
    for (const next of out.get(cur) ?? []) stack.push(next)
  }
  return false
}

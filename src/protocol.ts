// The panel <-> worker contract, declared once: src/worker.ts and the panel both read it.
// The panel is plain HTML, so it uses window.orca.plugin.request with these names.
import type { AuditEntry, CanvasEdge, CanvasGroup, CanvasStatePayload, CanvasTemplate, FlowMember, LayoutMap, NodeView } from './model.ts'

declare module 'orca' {
  interface PluginRequests {
    /** Full canvas scene: nodes, edges, todos, hosts + persisted layout/groups. */
    'canvas.state': { output: CanvasStatePayload }
    /** Persist node positions (debounced by the panel). */
    'canvas.layout': { input: { layout: LayoutMap }; output: { ok: true } }
    /** One node's view state: size, font scale, expanded content. */
    'canvas.view': { input: { nodeId: string; view: NodeView }; output: { ok: true } }
    /** The person's own content text for a node (shown expanded). */
    'canvas.note': { input: { nodeId: string; text: string }; output: { ok: true } }
    /** Execution checklist for any node; ticks are the only progress bar source (choice C). */
    'canvas.steps': { input: { nodeId: string; steps: { text: string; done: boolean }[] }; output: { ok: true } }
    /** Edge routing style: PCB orthogonal walk vs bezier. */
    'canvas.routing': { input: { mode: 'pcb' | 'bezier' }; output: { ok: true } }
    /** A canvas-local draft node: empty until the person fills it; never fakes a task. */
    'node.draftAdd': { input: { name: string; content?: string; x: number; y: number }; output: { ok: boolean; id?: string; reason?: string } }
    /** Turn a draft into a real Orca create card (same flow as 新建 Bot). */
    'node.draftConvert': { input: { id: string }; output: { ok: boolean; reason?: string } }
    /** Remove a node from the canvas view only (task keeps running in Orca). */
    'node.hide': { input: { nodeId: string; hidden: boolean }; output: { ok: boolean; hidden?: string[] } }
    /** Delete a node for real: drafts/offers vanish, worktrees go through Orca's own rm. */
    'node.delete': { input: { nodeId: string }; output: { ok: boolean; reason?: string } }
    /** Save/delete a preset template the person made (builtin ones refuse deletion). */
    'canvas.templateSave': { input: { name: string; purpose: string; steps: string[] }; output: { ok: boolean; id?: string; reason?: string } }
    'canvas.templateDelete': { input: { id: string }; output: { ok: boolean; reason?: string } }
    /**
     * Hide Orca's own sidebars for canvas fullscreen and restore them on exit. The host exposes
     * only toggles, so the worker counts what it toggled and reverses exactly that on exit —
     * a sidebar the person opened by hand mid-fullscreen is left alone on the way back.
     */
    'canvas.chrome': { input: { hide: boolean }; output: { ok: boolean; reason?: string } }
    /** Open (creating it if needed) a `.agentcanvas` board file in Orca's editor area: the
     *  full-page canvas. */
    'canvas.openBoard': { input: Record<string, never>; output: { ok: boolean; path?: string; created?: boolean; reason?: string } }
    /** Save a manual dependency edge; the worker re-validates direction and cycles. */
    'canvas.edgeAdd': { input: { from: string; to: string; label?: string }; output: { ok: boolean; reason?: string } }
    'canvas.edgeDelete': { input: { id: string }; output: { ok: boolean } }
    /** Rewrite what flows along a manual edge; the label is required by design. */
    'canvas.edgeLabel': { input: { id: string; label: string }; output: { ok: boolean; reason?: string } }
    /** Groups: save a reusable flow, delete one, list them. */
    'canvas.groupSave': { input: { id?: string; name: string; members: string[] }; output: { ok: true; id: string } }
    'canvas.groupDelete': { input: { id: string }; output: { ok: true } }
    /** Resolve a pending decision gate with the person's answer (Orca's own approval path). */
    'todo.resolve': { input: { id: string; resolution: string }; output: { ok: boolean; reason?: string } }
    /** Answer a blocked chat agent: the message is queued while its turn runs. */
    'todo.reply': { input: { nodeId: string; text: string }; output: { ok: boolean; reason?: string } }
    /** Jump to a node: show its workspace, and focus its agent terminal when there is one. */
    'node.focus': { input: { nodeId: string }; output: { ok: boolean; reason?: string } }
    /**
     * Create a task instance from the canvas. Bot creation stays inside Orca's own flow: the
     * worker posts the create card through `orca bot create --offer`, and Orca creates the bot
     * only when the person accepts that card. A git worktree is created directly.
     */
    'node.create': {
      input: {
        kind: 'bot' | 'worktree'
        name: string
        purpose: string
        agent?: string
        projectId?: string
        hostId?: string
        template?: string
        x?: number
        y?: number
      }
      output: { ok: boolean; reason?: string; worktreeId?: string; pendingCard?: boolean; key?: string }
    }
    /** Re-run a node: resume its last session, or start a fresh agent turn in its workspace. */
    'node.rerun': { input: { nodeId: string; mode: 'self' | 'downstream' }; output: { ok: boolean; reason?: string; queued?: string[] } }
    /** P1-12 trigger editor: schedule an automation for the node's workspace (Orca Automations). */
    'node.trigger': { input: { nodeId: string; schedule: string | null; name?: string }; output: { ok: boolean; reason?: string } }
    /** Templates available for drag-in (built-ins plus flows saved as groups). */
    'canvas.templates': { output: { templates: CanvasTemplate[] } }
    /** Canvas edit trail (doc §6: everything traceable). */
    'canvas.audit': { output: { audit: AuditEntry[] } }
    /** Bulk-persist an undo/redo step or a whole canvas edit batch. */
    'canvas.patch': {
      input: { layout?: LayoutMap; edges?: CanvasEdge[]; groups?: CanvasGroup[] }
      output: { ok: true }
    }
    /** Recent terminal output of the node's workspace, bounded tail (doc P0-3 log overview). */
    'node.log': { input: { nodeId: string; maxLines?: number }; output: { lines: string[]; reason?: string } }
    /** Register an existing folder as an Orca project (`orca repo add --path`). */
    'project.add': { input: { path: string }; output: { ok: boolean; name?: string; reason?: string } }
    /** Update channel: compare this install's manifest version with the repository's tags.
     *  The worker only reports (never installs); `dismiss` mutes one version until a newer one. */
    'plugin.updateCheck': {
      input: { force?: boolean; dismiss?: string }
      output: {
        ok: boolean
        current?: string
        latest?: string | null
        channel?: string
        url?: string | null
        command?: string | null
        reason?: string
      }
    }
    /** Read/rewrite a bot's own SOUL.md or MEMORY.md (doc P1-10: edit in Orca's own files,
     *  with the diff previewed in the panel before the write lands). */
    'bot.file': {
      input: { bot: string; file: 'SOUL' | 'MEMORY'; text?: string }
      output: { ok: boolean; text?: string; reason?: string }
    }
    /** Tick a pending create card's execution steps (doc P1-9 checklist). */
    'offer.steps': { input: { key: string; done: number[] }; output: { ok: boolean } }
    /** Import a flow file exported by 导出流程: stored as a reusable flow template. */
    'flow.import': {
      input: { name: string; members: FlowMember[]; edges: { from: number; to: number }[] }
      output: { ok: boolean; id?: string; reason?: string }
    }
    /** Drop a flow template: one create card per member, laid out around the drop point. */
    'flow.drop': { input: { id: string; x: number; y: number }; output: { ok: boolean; created: number; reason?: string } }
  }

  interface PluginPanelEvents {
    /** Pushed after every live change: agents, worktrees, hosts, automations, gates. */
    'canvas.changed': CanvasStatePayload
    /** A CLI action failed; the panel shows the reason rather than guessing. */
    'canvas.error': { action: string; reason: string }
  }
}

export {}

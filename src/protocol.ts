// The panel <-> worker contract, declared once: src/worker.ts and the panel both read it.
// The panel is plain HTML, so it uses window.orca.plugin.request with these names.
import type { AuditEntry, CanvasEdge, CanvasFrame, CanvasGroup, CanvasStatePayload, CanvasTemplate, ChatEntry, FlowMember, LayoutMap, NodeView, SessionUsage } from './model.ts'

declare module 'orca' {
  interface PluginRequests {
    /** Full canvas scene: nodes, edges, todos, hosts + persisted layout/groups. `boardId` selects
     *  which isolated board to serve (one per template); the panel reads it back from the file. */
    'canvas.state': { input: { boardId?: string }; output: CanvasStatePayload }
    /** Persist node positions (debounced by the panel); `members` is the panel's geometric
     *  frame membership, kept so the worker's menus/broadcasts know what sits in each box. */
    'canvas.layout': { input: { layout: LayoutMap; members?: Record<string, string[]> }; output: { ok: true } }
    /** One node's view state: size, font scale, expanded content. */
    'canvas.view': { input: { nodeId: string; view: NodeView }; output: { ok: true } }
    /** The person's own content text for a node (shown expanded). */
    'canvas.note': { input: { nodeId: string; text: string }; output: { ok: true } }
    /** Execution checklist for any node; ticks are the only progress bar source (choice C). */
    'canvas.steps': { input: { nodeId: string; steps: { text: string; done: boolean }[] }; output: { ok: true } }
    /** Edge routing style: PCB orthogonal walk vs bezier. */
    'canvas.routing': { input: { mode: 'pcb' | 'bezier' }; output: { ok: true } }
    /** Remove a node from the canvas view only (task keeps running in Orca). */
    'node.hide': { input: { nodeId: string; hidden: boolean }; output: { ok: boolean; hidden?: string[] } }
    /** Delete a node for real: worktrees go through Orca's own rm; bots stay Orca-managed. */
    'node.delete': { input: { nodeId: string }; output: { ok: boolean; reason?: string } }
    /** Save/delete any preset template; builtins are deleted as hidden (restorable), and every
     *  kind takes a mode: 'canvas' drops only the entry, 'full' deletes its bound nodes too. */
    'canvas.templateSave': { input: { name: string; purpose: string; steps: string[] }; output: { ok: boolean; id?: string; reason?: string } }
    'canvas.templateDelete': { input: { id: string; mode?: 'canvas' | 'full' }; output: { ok: boolean; reason?: string } }
    /** Restore a hidden builtin template; `id` '*' restores all. */
    'canvas.templateRestore': { input: { id: string }; output: { ok: boolean; reason?: string } }
    /**
     * Hide Orca's own sidebars for canvas fullscreen and restore them on exit. The host exposes
     * only toggles, so the worker counts what it toggled and reverses exactly that on exit —
     * a sidebar the person opened by hand mid-fullscreen is left alone on the way back.
     */
    'canvas.chrome': { input: { hide: boolean }; output: { ok: boolean; reason?: string } }
    /** Switch to another board: `boardId` names the isolated board (one per template) and the
     *  board's friendly-named `.agentcanvas` file is opened as its tab; every later request
     *  reads that board's own storage. */
    'canvas.openBoard': { input: { fileName?: string; boardId?: string }; output: { ok: boolean; path?: string; created?: boolean; reason?: string } }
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
    /** Direct chat with the node's agent: queue (or with `now`, steer) a message into its
     *  live session. Same channel the todo reply uses — the person talks, the agent answers
     *  back into the same Orca conversation. */
    'node.send': { input: { nodeId: string; text: string; now?: boolean }; output: { ok: boolean; started?: boolean; reason?: string } }
    /** Recent transcript of the node's agent session, for the detail panel's chat tab.
     *  `entries` come from `agent read`; `usage` from host `agent.listSessions` when found. */
    'node.chat': {
      input: { nodeId: string; limit?: number }
      output: { ok: boolean; entries?: ChatEntry[]; usage?: SessionUsage | null; agent?: string | null; state?: string | null; reason?: string }
    }
    /** Copy the person's file into the node's workspace and reference its path in the message
     *  — the attachment path Orca allows (no upload API exists; agents read files by path). */
    'node.attach': { input: { nodeId: string; name: string; data: string; text?: string }; output: { ok: boolean; path?: string; reason?: string } }
    /** Same as attach, but the file already lives at a local path: only reference it. */
    'node.attachPath': { input: { nodeId: string; path: string; text?: string }; output: { ok: boolean; reason?: string } }
    /** Create a real Orca project from the 大框 menu: `path` registers an existing folder
     *  (`repo add`), `cloneUrl` clones one (`project setup-clone`). */
    'frame.addProject': { input: { name: string; path?: string; cloneUrl?: string }; output: { ok: boolean; name?: string; reason?: string } }
    /** Save/delete a 项目/群聊 big box; positions/sizes persist, membership is geometric. */
    'frame.save': { input: { frame: CanvasFrame }; output: { ok: boolean; frame?: CanvasFrame } }
    'frame.delete': { input: { id: string }; output: { ok: boolean } }
    /** Send the same message into every chatting agent inside a frame (群聊框广播). */
    'frame.broadcast': { input: { id: string; text: string }; output: { ok: boolean; sent?: number; reason?: string } }
    /** 群聊框跳转：打开 Orca 自己的任务视图（真群聊在那里管理，框只引导）。 */
    'frame.jump': { input: { id: string }; output: { ok: boolean; reason?: string } }
    /**
     * Create a task instance from the canvas. Bot creation goes through Orca's own official
     * dialog: the worker opens the "新建 bot" window (accessibility automation — the host has
     * no bot-creation API at all) and the person presses 创建 there. The chain runs on UIA
     * invoke patterns only, never the flags that bring Orca forward or type into its focus,
     * so the person's mouse and keyboard stay free. Name/duty are optional: leaving them out
     * (「创建全新 Bot」) opens the window with nothing prefilled — one less thing for the
     * person to delete, and two fewer automation calls — and the canvas claims the bot that
     * appears afterwards by diffing against the bot list taken when the window opened.
     * Passing a name (复制节点/模板/流程成员) keeps the old prefilled behaviour.
     * Once the bot shows up in Orca's list the canvas binds it at the drop point.
     * A git worktree is created directly (name/purpose required there).
     */
    'node.create': {
      input: {
        kind: 'bot' | 'worktree'
        name?: string
        purpose?: string
        agent?: string
        projectId?: string
        hostId?: string
        template?: string
        x?: number
        y?: number
        /** 拖线落空白→就地新建：源节点 id；worker 把连线先挂到待创建意图上，
         *  bot 出现时自动改挂到真节点。 */
        from?: string
      }
      /** openedDialog=true：官方「新建 bot」窗口已在后台拉起，等人亲手点「创建」。 */
      output: { ok: boolean; reason?: string; worktreeId?: string; openedDialog?: boolean }
    }
    /** 绑定目录：Orca 侧的 Bot 与会话（按 workspace 归并），每条带 bound（已绑定=在画布上）。
     *  绑定模型：画布创建的自动绑定；Orca 侧创建的默认不上画布，须 node.bind 接入。 */
    'canvas.catalog': {
      input: Record<string, never>
      output: {
        ok: boolean
        reason?: string
        bots: { id: string; name: string; agent: string | null; specialty: string; bound: boolean }[]
        sessions: { id: string; name: string; agent: string; updatedAt: number; running: boolean; bound: boolean }[]
      }
    }
    /** 把 Orca 侧的 Bot/会话接入画布（绑定）；id=画布节点 id（bot:<名> 或 <workspaceId>）。 */
    'node.bind': { input: { id: string; x?: number; y?: number }; output: { ok: boolean; reason?: string } }
    /** 解绑：节点从画布消失，Orca 侧会话/Bot 保留。 */
    'node.unbind': { input: { id: string }; output: { ok: boolean; reason?: string } }
    /** Re-run a node: resume its last session, or start a fresh agent turn in its workspace. */
    'node.rerun': { input: { nodeId: string; mode: 'self' | 'downstream' }; output: { ok: boolean; reason?: string; queued?: string[] } }
    /** P1-12 trigger editor: schedule an automation for the node's workspace (Orca Automations). */
    'node.trigger': { input: { nodeId: string; schedule: string | null; name?: string }; output: { ok: boolean; reason?: string } }
    /** Templates available for drag-in (built-ins plus flows saved as groups). */
    'canvas.templates': { output: { templates: CanvasTemplate[]; hiddenBuiltins?: { id: string; name: string }[] } }
    // 审计轨迹（doc §6: everything traceable）随 canvas.state 快照下发，不单独开口。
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
    /** Models a provider offers for an agent, for the panel's model picker. An agent without a
     *  model dimension answers { ok, models: [] } instead of an error, so the picker keeps
     *  showing the agent. */
    'agent.models.soft': { input: { agent?: string }; output: { ok: boolean; models?: { id: string; label?: string; description?: string; isDefault?: boolean; efforts?: { value: string; label: string }[]; effortsKnown?: boolean; defaultEffort?: string }[]; reason?: string } }
    /** The model / effort actually saved for a bot (live read of its session record). */
    'agent.current': { input: { nodeId: string }; output: { ok: boolean; model?: string; effort?: string; reason?: string } }
    /** Agents installed on this machine (live read; the picker offers exactly these). */
    'agent.installed': { input: Record<string, never>; output: { ok: boolean; agents: string[]; reason?: string } }
    /** Change the model / effort: Bot uses `bot set` (future chats + automations, chats switch
     *  on their next turn); a plain agent is relaunched with the new model. */
    'agent.modelSet': { input: { nodeId: string; model?: string; effort?: string; agent?: string }; output: { ok: boolean; reason?: string } }
    /** Import a flow file exported by 导出流程: stored as a reusable flow template. */
    'flow.import': {
      input: { name: string; members: FlowMember[]; edges: { from: number; to: number }[] }
      output: { ok: boolean; id?: string; reason?: string }
    }
    /** Drop a flow template: existing bots land on the grid; missing ones go through the
     *  official "新建 bot" dialog — only the first missing member's dialog opens (one
     *  human-confirmed window at a time), the rest are registered as pending and appear on
     *  the canvas as the person creates them. */
    'flow.drop': {
      input: { id: string; x: number; y: number }
      output: { ok: boolean; created: number; reason?: string; openedDialog?: boolean; missing?: string[] }
    }
  }

  interface PluginPanelEvents {
    /** Pushed after every live change: agents, worktrees, hosts, automations, gates. */
    'canvas.changed': CanvasStatePayload
    /** A CLI action failed; the panel shows the reason rather than guessing. */
    'canvas.error': { action: string; reason: string }
  }
}

export {}

// The worker's activate() runs against a mock host with fixture data: the scene must come out
// right without ever touching the real Orca (deps are swapped through testHooks).
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'

import type { CliResult } from './cli.ts'
import * as main from './worker.ts'
import type { CanvasStatePayload } from './model.ts'

/** A workspace mock: one worktree rooted at `path`, nothing focused. */
function workspacesAt(path: string) {
  return {
    'workspace.readContext': null,
    'workspace.list': {
      workspaces: [{ id: 'wt-1', kind: 'worktree' as const, name: 'demo', path, branch: 'main', hostId: 'local' }],
      truncated: false,
    },
  }
}

function host(extraStorage?: Record<string, unknown>) {
  return mockHost({
    storage: { layout: {}, edges: [], groups: [], pendingBots: [], audit: [], flows: [], ...extraStorage },
    settings: { notifyOnAttention: false },
  })
}

function fixture() {
  main.testHooks.resetCaches()
  main.testHooks.deps = {
    run: async () => ({ ok: false, code: 'cli_missing', message: 'mock: 无 CLI' }),
    fetchJson: async () => null,
    ownManifest: async () => ({ version: '0.1.0', tagsApi: 'https://api.github.com/repos/x/agent-canvas/tags', releasesPage: 'https://github.com/x/agent-canvas/releases' }),
    worktreePs: async () => [
      {
        worktreeId: 'wt-1',
        hostId: 'local',
        displayName: '上游任务',
        repo: 'demo',
        path: 'C:/demo',
        branch: 'main',
        agents: [{ state: 'done', agentType: 'omp', lastAssistantMessage: '做完了', mainAgent: { state: 'done', outcome: 'success' } }],
        linkedPR: 'https://github.com/demo/demo/pull/7',
      },
      {
        worktreeId: 'wt-2',
        hostId: 'local',
        displayName: '下游任务',
        parentWorktreeId: 'wt-1',
        agents: [{ state: 'blocked', agentType: 'omp', lastAssistantMessage: '需要确认方案 A 还是 B', orcaSessionId: 'e1', conversationName: '下游任务' }],
      },
      {
        worktreeId: 'wt-3',
        hostId: 'ssh:far',
        displayName: '远程任务',
        agents: [{ state: 'working', agentType: 'codex' }],
      },
    ],
    botList: async () => [{ id: 'b1', name: '审查员', agent: 'claude', specialty: '审查代码' }],
    hostList: async () => [
      { id: 'local', name: '本机', kind: 'local', connected: true },
      { id: 'ssh:far', name: 'far', kind: 'ssh', connected: false },
    ],
    automations: async () => [{ id: 'a1', name: '每天', workspaceId: 'wt-1', nextRunAt: 123, enabled: true }],
    pendingGates: async () => [],
    agentsInstalled: async () => ['omp', 'claude'],
    projects: async () => [{ id: 'p1', name: 'demo' }],
  }
}

async function state(worker: Awaited<ReturnType<typeof mountWorker>>, boardId?: string): Promise<CanvasStatePayload> {
  return (await worker.request('canvas.state', boardId ? { boardId } : undefined)) as CanvasStatePayload
}

test('worktrees become nodes with parent edges, offline marks, and a blocked todo', async () => {
  fixture()
  const worker = await mountWorker(main, { host: host() })
  const payload = await state(worker)
  const nodes = new Map(payload.snapshot.nodes.map((n) => [n.id, n]))
  assert.equal(nodes.size, 4, 'three worktrees + one bot without a worktree')
  const upstream = nodes.get('wt-1')
  assert.equal(upstream?.state, 'done')
  assert.equal(upstream?.nextWakeAt, 123, 'the automation wakes this workspace')
  assert.deepEqual(upstream?.links, ['https://github.com/demo/demo/pull/7'])
  const downstream = nodes.get('wt-2')
  assert.equal(downstream?.state, 'attention', 'a blocked agent needs the person')
  assert.equal(downstream?.todoCount, 1)
  const remote = nodes.get('wt-3')
  assert.equal(remote?.state, 'offline', 'a disconnected host marks the node offline, never removes it')
  const bot = nodes.get('bot:审查员')
  assert.equal(bot?.source, 'bot')
  const edge = payload.snapshot.edges.find((e) => e.from === 'wt-1' && e.to === 'wt-2')
  assert.equal(edge?.kind, 'orchestration')
  assert.equal(payload.snapshot.todos.length, 1)
  assert.equal(payload.snapshot.todos[0]?.nodeId, 'wt-2')
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('bot nodes paint the avatar from the scanned bot.json map (worktree bots too)', async () => {
  // 断链修复：worktree 型 Bot 节点（bot list 没有 avatar 字段）的头像来自 syncBotAvatars
  // 扫出的映射；映射按「bot.json 显示名」和「目录名(=wt.bot)」双键注入。
  fixture()
  main.testHooks.deps = {
    ...main.testHooks.deps,
    worktreePs: async () => [{ worktreeId: 'wt-bot', hostId: 'local', bot: 'swf-control', botHome: true, displayName: '软件控制(配置/变更)', agents: [] }],
  }
  // 目录名（swf-control=wt.bot 携带的）与 bot.json 显示名（画布标题）键都能命中。
  main.testHooks.setBotAvatars({ 'swf-control': 'mascot:J1', '软件控制(配置/变更)': 'mascot:J1', 审查员: 'mascot:F1' })
  const worker = await mountWorker(main, { host: host() })
  const payload = await state(worker)
  const nodes = new Map(payload.snapshot.nodes.map((n) => [n.id, n]))
  assert.equal(nodes.get('wt-bot')?.avatar, 'mascot:J1', 'worktree 型 Bot 节点必须从映射拿到头像')
  assert.equal(nodes.get('bot:审查员')?.avatar, 'mascot:F1', '无工作区的 Bot 节点同样走映射（bot.avatar 字段已删）')
  await worker.deactivate()
})

test('manual edges are refused when they would close a cycle', async () => {
  fixture()
  const worker = await mountWorker(main, { host: host() })
  await state(worker)
  const ok = await worker.request('canvas.edgeAdd', { from: 'wt-1', to: 'wt-3' })
  assert.equal(ok.ok, true)
  const back = await worker.request('canvas.edgeAdd', { from: 'wt-3', to: 'wt-1' })
  assert.equal(back.ok, false, 'reverse of an existing edge is a cycle')
  assert.ok(String(back.reason).length > 4, 'the refusal names a reason the person can act on')
  const self = await worker.request('canvas.edgeAdd', { from: 'wt-1', to: 'wt-1' })
  assert.equal(self.ok, false)
  const missing = await worker.request('canvas.edgeAdd', { from: 'wt-1', to: 'gone' })
  assert.equal(missing.ok, false)
  await worker.deactivate()
})

test('layout and groups persist so a reopen restores positions', async () => {
  fixture()
  const h = host()
  const worker = await mountWorker(main, { host: h })
  await state(worker)
  await worker.request('canvas.layout', { layout: { 'wt-1': { x: 40, y: 90 } } })
  const second = await mountWorker(main, { host: h })
  const payload = await state(second)
  assert.deepEqual(payload.layout['wt-1'], { x: 40, y: 90 })
  await worker.deactivate()
  await second.deactivate()
})

/** 无障碍树桩：模拟官方「新建 bot」链（＋钮 → 菜单项 → 对话框两个字段），记录点击与预填。 */
function guiStub() {
  const calls: string[][] = []
  let stage: 'closed' | 'menu' | 'dialog' = 'closed'
  let prefilledName = ''
  let typedPurpose = ''
  main.testHooks.deps.run = async <T>(args: string[]): Promise<CliResult<T>> => {
    calls.push(args)
    if (args[0] !== 'computer') return { ok: true, result: {} as T }
    if (args[1] === 'get-app-state') {
      const lines = ['0 window Orca']
      if (stage !== 'dialog') lines.push('41 按钮 新建 bot、群聊或文件夹, Secondary Actions: Expand')
      if (stage === 'menu') lines.push('53 菜单项 新建 bot', '54 菜单项 新建群聊')
      if (stage === 'dialog') {
        lines.push('52 对话框 新建 bot', `57 编辑 名称${prefilledName ? `, Value: ${prefilledName}` : ''}`, '59 编辑 身份', '69 按钮 创建', '90 按钮 关闭')
      }
      return { ok: true, result: { snapshot: { treeText: lines.join('\n') } } as T }
    }
    if (args[1] === 'click') {
      const idx = args[args.indexOf('--element-index') + 1]
      if (idx === '41') stage = 'menu'
      else if (idx === '53') stage = 'dialog'
      else if (idx === '59') stage = 'dialog'
      else return { ok: false, code: 'clicked_forbidden', message: `测试桩只认新建链的索引，点到 ${idx}` } as { ok: false; code: string; message: string } & CliResult<T>
      return { ok: true, result: {} as T }
    }
    if (args[1] === 'set-value') {
      prefilledName = args[args.indexOf('--value') + 1] ?? ''
      return { ok: true, result: {} as T }
    }
    if (args[1] === 'type-text') {
      typedPurpose = args[args.indexOf('--text') + 1] ?? ''
      return { ok: true, result: {} as T }
    }
    return { ok: true, result: {} as T }
  }
  return {
    calls,
    prefilled: () => prefilledName,
    typed: () => typedPurpose,
    clicked: (idx: string) => calls.some((a) => a[0] === 'computer' && a[1] === 'click' && a[a.indexOf('--element-index') + 1] === idx),
  }
}

test('bot creation opens the official dialog prefilled and never presses 创建', async () => {
  fixture()
  const gui = guiStub()
  main.testHooks.deps.botList = async () => [{ id: 'b1', name: '审查员', agent: 'claude' }]
  const worker = await mountWorker(main, { host: host() })
  await state(worker)
  const created = await worker.request('node.create', { kind: 'bot', name: '新员工', purpose: '做测试', x: 10, y: 20 })
  assert.equal(created.ok, true, `拉官方窗口必须成功，实际: ${created.reason}`)
  assert.equal(created.openedDialog, true)
  assert.ok(gui.clicked('41'), '第一步点侧边栏 Bots 的 ＋')
  assert.ok(gui.clicked('53'), '第二步点菜单项「新建 bot」（不是 54 新建群聊）')
  assert.equal(gui.prefilled(), '新员工', '名称用 set-value 预填')
  assert.equal(gui.typed(), '做测试', '身份是 textarea：点进去再敲字')
  assert.ok(!gui.clicked('69'), '绝不代点「创建」——那是人的确认动作')
  assert.ok(!gui.clicked('90'), '绝不碰「关闭」（实测它触发整窗关闭确认）')
  // bot 还没被创建：画布上不该出现它的节点（意图只挂在待创建表上）。
  const before = await state(worker)
  assert.ok(!before.snapshot.nodes.some((n) => n.id === 'bot:新员工'), '窗口没点创建前不上画布')
  // 用户在官方窗口点了创建 → bot 出现在 Orca 列表 → 重建时意图兑现：节点落在预置坐标。
  main.testHooks.deps.botList = async () => [
    { id: 'b1', name: '审查员', agent: 'claude' },
    { id: 'b2', name: '新员工', agent: 'omp' },
  ]
  const after = await state(worker)
  assert.ok(after.snapshot.nodes.some((n) => n.id === 'bot:新员工'), '创建完成后自动接入画布')
  assert.deepEqual(after.layout['bot:新员工'], { x: 10, y: 20 }, '按点新建时的落点出现')
  await worker.deactivate()
})

test('drag-line-to-create keeps the edge: it rides the pending intent onto the real bot', async () => {
  fixture()
  guiStub()
  main.testHooks.deps.botList = async () => [{ id: 'b1', name: '审查员', agent: 'claude' }]
  const worker = await mountWorker(main, { host: host() })
  await state(worker)
  const created = await worker.request('node.create', { kind: 'bot', name: '新员工', purpose: '接上游', x: 400, y: 50, from: 'wt-1' })
  assert.equal(created.ok, true, String(created.reason))
  main.testHooks.deps.botList = async () => [
    { id: 'b1', name: '审查员', agent: 'claude' },
    { id: 'b2', name: '新员工', agent: 'omp' },
  ]
  const after = await state(worker)
  const edge = after.snapshot.edges.find((e) => e.to === 'bot:新员工')
  assert.equal(edge?.from, 'wt-1', '源节点→待创建意图的连线，bot 出现后改挂到真节点')
  await worker.deactivate()
})

test('abandoned create intents expire and their preset placement is forgotten', async () => {
  fixture()
  // 复现"用户关了官方窗口没创建"：一条 1 小时前的意图带着预置躺在存储里。
  const h = host({
    pendingBots: [{ key: 'pb_old', name: '放弃创建者', purpose: '没点创建', createdAt: Date.now() - 3_600_000 }],
    layout: { 'bot:放弃创建者': { x: 111, y: 222 } },
    nodeBindings: { 'bot:放弃创建者': 'canvas' },
    // 旧代发的幽灵存储：升级加载时必须一并删除。
    offers: [{ key: 'of_old', name: '老代发卡', createdAt: 1 }],
    proxyFailures: { 坏会话: { reason: '旧故障', until: 2 } },
  })
  const worker = await mountWorker(main, { host: h })
  const st = await state(worker)
  assert.equal(st.layout['bot:放弃创建者'], undefined, '过期意图的预置坐标必须忘掉')
  assert.deepEqual(h.data().storage.pendingBots, [], '过期意图必须清出存储')
  assert.equal('offers' in h.data().storage, false, '旧 offers 键必须被升级清理')
  assert.equal('proxyFailures' in h.data().storage, false, '旧拉黑表必须被升级清理')
  await worker.deactivate()
})

test('bot create reports a way out when the official window cannot open', async () => {
  fixture()
  main.testHooks.deps.run = async <T>(args: string[]): Promise<CliResult<T>> =>
    args[0] === 'computer'
      ? ({ ok: false, code: 'computer_unavailable', message: 'mock: 自动化不可用' } as { ok: false; code: string; message: string } & CliResult<T>)
      : ({ ok: true, result: {} } as { ok: true; result: unknown } & CliResult<T>)
  const worker = await mountWorker(main, { host: host() })
  await state(worker)
  const created = await worker.request('node.create', { kind: 'bot', name: '新员工', purpose: '做测试' })
  assert.equal(created.ok, false)
  assert.ok(String(created.reason).includes('手动新建'), `失败必须给出手动兜底路径：${created.reason}`)
  await worker.deactivate()
})

test('flow drop places existing bots and registers missing ones via the official dialog', async () => {
  fixture()
  const gui = guiStub()
  main.testHooks.deps.botList = async () => [{ id: 'b1', name: '审查员', agent: 'claude' }]
  const worker = await mountWorker(main, { host: host() })
  await state(worker)
  const flow = await worker.request('flow.import', {
    name: '双人流程',
    members: [
      { name: '审查员', purpose: '看代码' },
      { name: '新员工', purpose: '做测试' },
    ],
    edges: [{ from: 0, to: 1 }],
  })
  assert.equal(flow.ok, true)
  const dropped = await worker.request('flow.drop', { id: String(flow.id), x: 100, y: 100 })
  assert.equal(dropped.ok, true, String(dropped.reason))
  assert.equal(dropped.openedDialog, true, '缺失成员的首只拉起官方窗口')
  assert.deepEqual(dropped.missing, ['新员工'], '只登记未创建的那只')
  assert.equal(gui.prefilled(), '新员工', '拉窗预填的是缺失成员')
  const st = await state(worker)
  assert.ok(st.snapshot.nodes.some((n) => n.id === 'bot:审查员'), '已存在的成员直接接入画布')
  assert.ok(!st.snapshot.nodes.some((n) => n.id === 'bot:新员工'), '未创建的先不上画布')
  // 用户逐个在官方窗口点创建：第二只出现后自动落位到网格第二格。
  main.testHooks.deps.botList = async () => [
    { id: 'b1', name: '审查员', agent: 'claude' },
    { id: 'b2', name: '新员工', agent: 'omp' },
  ]
  const after = await state(worker)
  assert.deepEqual(after.layout['bot:新员工'], { x: 360, y: 100 }, '缺失成员按网格落点出现')
  await worker.deactivate()
})

test('the update channel reports a newer patch tag and stays silent once dismissed', async () => {
  fixture()
  main.testHooks.deps.fetchJson = async () => [{ name: 'v0.1.3' }, { name: 'v0.2.0' }, { name: 'not-a-version' }]
  const worker = await mountWorker(main, { host: host() })
  const found = await worker.request('plugin.updateCheck', { force: true })
  // Stable channel on 0.1.0: only same-major-minor patches count, so 0.2.0 is held back.
  assert.equal(found.latest, '0.1.3')
  assert.equal(found.current, '0.1.0')
  assert.equal(found.command, 'orca plugin update x.agent-canvas')
  assert.equal(found.url, 'https://github.com/x/agent-canvas/releases')

  await worker.request('plugin.updateCheck', { dismiss: '0.1.3' })
  const muted = await worker.request('plugin.updateCheck')
  assert.equal(muted.latest, null)
  // A force check ignores the dismissal, which is what the refresh button does.
  assert.equal((await worker.request('plugin.updateCheck', { force: true })).latest, '0.1.3')
  await worker.deactivate()
})

test('the update channel follows its channel setting and network failures', async () => {
  fixture()
  main.testHooks.deps.fetchJson = async () => [{ name: 'v0.2.0' }]
  const beta = await mountWorker(main, { host: mockHost({ storage: {}, settings: { updateChannel: 'beta' } }) })
  assert.equal((await beta.request('plugin.updateCheck')).latest, '0.2.0')
  await beta.deactivate()

  const off = await mountWorker(main, { host: mockHost({ storage: {}, settings: { updateChannel: 'off' } }) })
  const offResult = await off.request('plugin.updateCheck')
  assert.equal(offResult.latest, null)
  assert.equal(offResult.ok, true)
  await off.deactivate()

  // Unreachable update source is a soft failure: nothing to show, no throw.
  main.testHooks.deps.fetchJson = async () => null
  const offline = await mountWorker(main, { host: host() })
  const failed = await offline.request('plugin.updateCheck')
  assert.equal(failed.ok, false)
  assert.equal(failed.latest, undefined)
  await offline.deactivate()
})

test('a gate lands in the inbox even when no node matches', async () => {
  main.testHooks.deps = {
    run: async () => ({ ok: false, code: 'cli_missing', message: 'mock: 无 CLI' }),
    fetchJson: async () => null,
    ownManifest: async () => ({ version: '0.1.0', tagsApi: 'https://api.github.com/repos/x/agent-canvas/tags', releasesPage: 'https://github.com/x/agent-canvas/releases' }),
    worktreePs: async () => [{ worktreeId: 'wt-1', hostId: 'local', displayName: '甲', agents: [] }],
    botList: async () => [],
    hostList: async () => [{ id: 'local', name: '本机', kind: 'local', connected: true }],
    automations: async () => [],
    pendingGates: async () => [{ id: 'g1', question: '要不要发布？', options: ['发', '不发'], runId: 'run_1' }],
    agentsInstalled: async () => [],
    projects: async () => [],
  }
  const worker = await mountWorker(main, { host: host() })
  const payload = await state(worker)
  const todo = payload.snapshot.todos.find((t) => t.id === 'gate:g1')
  assert.equal(todo?.kind, 'gate')
  assert.deepEqual(todo?.options, ['发', '不发'])
  await worker.deactivate()
})

test('the refresh command reports the canvas without throwing when the CLI is absent', async () => {
  fixture()
  const worker = await mountWorker(main, { host: host() })
  const text = await worker.command('agent-canvas.refresh', undefined)
  assert.match(String(text), /个节点/)
  await worker.deactivate()
})

test('a chatting node sends into its session; a sessionless workspace node is started', async () => {
  const calls: string[][] = []
  fixture()
  main.testHooks.deps.run = async <T>(args: string[]) => {
    calls.push(args)
    return { ok: true, result: {} as T }
  }
  const worker = await mountWorker(main, { host: host() })
  await state(worker)
  // wt-2 carries orcaSessionId 'e1' — the canvas talks to that very conversation.
  const sent = await worker.request('node.send', { nodeId: 'wt-2', text: '换个方案 B' })
  assert.equal(sent.ok, true)
  assert.equal(sent.started, false, 'an existing session is a plain send, not a start')
  assert.deepEqual(calls.at(-1)?.slice(0, 3), ['agent', 'send', 'e1'])
  assert.equal(calls.at(-1)?.[3], '换个方案 B')

  const steered = await worker.request('node.send', { nodeId: 'wt-2', text: '停', now: true })
  assert.equal(steered.ok, true)
  assert.equal(calls.at(-1)?.includes('--now'), true, '插话必须走 --now')

  // wt-1 is a workspace with no session yet: the first message starts one via `agent launch --prompt`.
  const started = await worker.request('node.send', { nodeId: 'wt-1', text: '在吗' })
  assert.equal(started.ok, true)
  assert.equal(started.started, true, 'a fresh workspace node reports that it just started')
  assert.deepEqual(calls.at(-1)?.slice(0, 2), ['agent', 'launch'], '启动走 agent launch')
  assert.equal(calls.at(-1)?.includes('--worktree'), true)
  assert.ok(calls.at(-1)?.includes('在吗'), '首条消息作为 --prompt 传入')
  await worker.deactivate()
})

test('the chat tab reads the transcript back and reports usage counts', async () => {
  fixture()
  main.testHooks.deps.run = async <T>(args: string[]) =>
    args[0] === 'agent' && args[1] === 'read'
      ? ({ ok: true, result: { entries: [{ kind: 'message', role: 'assistant', text: '方案已定' }], agent: 'omp', state: 'done' } as T })
      : ({ ok: true, result: {} as T })
  const h = mockHost({
    storage: {},
    settings: { notifyOnAttention: false },
    results: { 'agent.listSessions': () => ({ sessions: [{ sessionId: 'e1', agent: 'omp', title: '下游任务', workspaceId: 'wt-2', hostId: 'local', branch: null, createdAt: 1, updatedAt: 5, messageCount: 12, totalTokens: 4200, running: false }], truncated: false }) },
  })
  const worker = await mountWorker(main, { host: h })
  await state(worker)
  const chat = await worker.request('node.chat', { nodeId: 'wt-2' })
  assert.equal(chat.ok, true)
  assert.equal(chat.entries?.[0]?.text, '方案已定')
  assert.deepEqual(h.refusals.map((r) => r.method + ':' + r.code), [], '宿主调用不该被拒')
  assert.equal(chat.usage?.messageCount, 12, '上下文条靠宿主的历史计数')
  assert.equal(chat.usage?.totalTokens, 4200)

  // a workspace without a session yet: empty transcript, not an error (the box stays usable)
  const noSession = await worker.request('node.chat', { nodeId: 'wt-1' })
  assert.equal(noSession.ok, true)
  assert.deepEqual(noSession.entries, [], '还没开始会话的节点给空时间线')
  await worker.deactivate()
})

test('big boxes persist, snap a new node of their project inside, and broadcast to members', async () => {
  const calls: string[][] = []
  fixture()
  main.testHooks.deps.run = async <T>(args: string[]) => {
    calls.push(args)
    return { ok: true, result: {} as T }
  }
  const h = host()
  const worker = await mountWorker(main, { host: h })
  await state(worker)

  const saved = await worker.request('frame.save', { frame: { id: 'fr_a', kind: 'project', name: 'demo 项目', x: 0, y: 0, w: 700, h: 500, project: 'demo' } })
  assert.equal(saved.ok, true)
  const withFrame = await state(worker)
  assert.equal(withFrame.frames.length, 1)
  // 自动归框: wt-1 (repo demo, never placed) lands inside the box; wt-3 (no repo) stays out.
  const placed = withFrame.layout['wt-1']
  assert.ok(placed, '新项目工作树自动进框')
  assert.ok(placed.x >= 0 && placed.x < 700 && placed.y >= 0 && placed.y < 500)
  assert.equal(withFrame.layout['wt-3'], undefined, '没有 repo 的节点不自动归框')

  // Membership arrives with the layout save, so the box knows who is inside.
  await worker.request('canvas.layout', { layout: withFrame.layout, members: { fr_a: ['wt-1', 'wt-2'] } })
  const broadcast = await worker.request('frame.broadcast', { id: 'fr_a', text: '统一改口径' })
  assert.equal(broadcast.ok, true)
  assert.equal(broadcast.sent, 1, '只有带会话的 wt-2 收得到')
  assert.deepEqual(calls.at(-1)?.slice(0, 3), ['agent', 'send', 'e1'])

  const emptied = await worker.request('frame.broadcast', { id: 'fr_a', text: '' })
  assert.equal(emptied.ok, false, '空消息不发')

  const removed = await worker.request('frame.delete', { id: 'fr_a' })
  assert.equal(removed.ok, true)
  assert.equal((await state(worker)).frames.length, 0)
  await worker.deactivate()
})

test('a project box registers a folder or a clone through Orca', async () => {
  const calls: string[][] = []
  fixture()
  main.testHooks.deps.run = async <T>(args: string[]) => {
    calls.push(args)
    return args[0] === 'repo' ? { ok: true, result: { repoId: 'r1' } as never } : { ok: true, result: {} as never }
  }
  const worker = await mountWorker(main, { host: host() })
  const added = await worker.request('frame.addProject', { name: '新项目', path: 'C:/code/new' })
  assert.equal(added.ok, true)
  assert.deepEqual(calls.at(-1), ['repo', 'add', '--path', 'C:/code/new'])

  const cloned = await worker.request('frame.addProject', { name: '克隆', cloneUrl: 'https://github.com/a/b.git' })
  assert.equal(cloned.ok, true)
  assert.deepEqual(calls.at(-1), ['project', 'setup-clone', '--project', '克隆', '--host', 'local', '--url', 'https://github.com/a/b.git'])

  const nothing = await worker.request('frame.addProject', { name: '空' })
  assert.equal(nothing.ok, false)
  await worker.deactivate()
})

test('manual edges refuse an empty label and keep the written one', async () => {
  fixture()
  const worker = await mountWorker(main, { host: host() })
  await state(worker)
  const added = await worker.request('canvas.edgeAdd', { from: 'wt-3', to: 'bot:审查员' })
  assert.equal(added.ok, true)
  const empty = await worker.request('canvas.edgeLabel', { id: 'manual:wt-3->bot:审查员', label: '   ' })
  assert.equal(empty.ok, false, 'the edge must not silently exist without content')
  const saved = await worker.request('canvas.edgeLabel', { id: 'manual:wt-3->bot:审查员', label: '把审查结论交给下游' })
  assert.equal(saved.ok, true)
  const payload = await state(worker)
  const edge = payload.snapshot.edges.find((e) => e.id === 'manual:wt-3->bot:审查员')
  assert.equal(edge?.label, '把审查结论交给下游')
  await worker.deactivate()
})

test('project.add registers a path through orca repo add --path', async () => {
  fixture()
  const calls: string[][] = []
  main.testHooks.deps.run = async (args: string[]) => {
    calls.push(args)
    // the real CLI shape: { result: { repo: { displayName } } }
    return { ok: true, result: { repo: { displayName: 'my-app' } } } as never
  }
  const worker = await mountWorker(main, { host: host() })
  await state(worker)
  const empty = await worker.request('project.add', { path: '  ' })
  assert.equal(empty.ok, false, 'a blank path is refused before touching the CLI')
  assert.equal(calls.length, 0)
  const added = await worker.request('project.add', { path: 'C:/repos/my-app' })
  assert.equal(added.ok, true)
  assert.equal(added.name, 'my-app')
  assert.deepEqual(calls.at(-1), ['repo', 'add', '--path', 'C:/repos/my-app', '--json'])
  await worker.deactivate()
})

test('project.add reports the CLI refusal instead of pretending success', async () => {
  fixture()
  const worker = await mountWorker(main, { host: host() })
  await state(worker)
  const added = await worker.request('project.add', { path: 'C:/nope' })
  assert.equal(added.ok, false, 'the fixture CLI always fails; the reason must surface')
  assert.ok(String(added.reason).length > 0)
  await worker.deactivate()
})
test('checklist ticks drive the progress and persist across reloads', async () => {
  fixture()
  const h = host()
  const worker = await mountWorker(main, { host: h })
  await state(worker)
  await worker.request('canvas.steps', { nodeId: 'wt-1', steps: [{ text: '步骤一', done: false }, { text: '步骤二', done: true }] })
  const payload = await state(worker)
  assert.deepEqual(payload.stepLists['wt-1'], [{ text: '步骤一', done: false }, { text: '步骤二', done: true }])
  const second = await mountWorker(main, { host: h })
  const reloaded = await state(second)
  assert.equal(reloaded.snapshot.nodes.find((n) => n.id === 'wt-1')?.steps?.filter((s) => s.done).length, 1)
  await worker.deactivate()
  await second.deactivate()
})

test('templates saved on a template board by an older build are merged back on load', async () => {
  fixture()
  const stranded = [{ id: 'user:stranded', name: '丢失的模板', purpose: '旧版存在模板板上', steps: ['找回'], createdAt: 1 }]
  const h = mockHost({
    storage: { 'tpl-user:old:userTemplates': stranded },
    settings: { notifyOnAttention: false },
  })
  const worker = await mountWorker(main, { host: h })
  await state(worker)
  const list = await worker.request('canvas.templates')
  assert.ok(list.templates.some((t) => t.id === 'user:stranded'), '旧版遗留在模板板键里的模板必须并回主画布')
  await worker.deactivate()
})

test('templates are a global catalog: saved on a template board, visible on the main board', async () => {
  fixture()
  const worker = await mountWorker(main, { host: host() })
  // 打开一个模板画布（board 切换会把存储键加前缀）；在这里保存模板。
  await state(worker, 'tpl-user:demo')
  const saved = await worker.request('canvas.templateSave', { name: '模板板里存的', purpose: '全局目录', steps: ['一'] })
  assert.equal(saved.ok, true)
  // 切回主画布：目录必须看得见这条（曾经的 bug：写进了 tpl-user:demo:userTemplates，主画布永远看不到）。
  await state(worker)
  const list = await worker.request('canvas.templates')
  assert.ok(list.templates.some((t) => t.id === String(saved.id)), '模板保存后主画布必须可见')
  const gone = await worker.request('canvas.templateDelete', { id: String(saved.id) })
  assert.equal(gone.ok, true, '主画布里删除必须命中')
  await worker.deactivate()
})

test('user templates save and delete; builtin ones refuse deletion', async () => {
  fixture()
  const worker = await mountWorker(main, { host: host() })
  await state(worker)
  const saved = await worker.request('canvas.templateSave', { name: '我的流程', purpose: '回归测试', steps: ['跑测试', '归档'] })
  assert.equal(saved.ok, true)
  const tplId = String(saved.id)
  const list = await worker.request('canvas.templates')
  const mine = list.templates.find((t) => t.id === tplId)
  assert.equal(mine?.kind, 'user')
  assert.deepEqual(mine?.steps, ['跑测试', '归档'])
  const gone = await worker.request('canvas.templateDelete', { id: tplId })
  assert.equal(gone.ok, true)
  const after = await worker.request('canvas.templates')
  assert.ok(!after.templates.some((t) => t.id === tplId))
  await worker.deactivate()
})

test('built-in templates delete as hidden and restore; any template takes a delete mode', async () => {
  const calls: string[][] = []
  fixture()
  main.testHooks.deps.run = async <T>(args: string[]): Promise<CliResult<T>> => {
    calls.push(args)
    return { ok: true, result: {} as T }
  }
  const worker = await mountWorker(main, { host: host() })
  await state(worker)
  // 内置模板：删除=从列表隐藏（不再报"内置模板不可删除"）。
  const hide = await worker.request('canvas.templateDelete', { id: 'pr-review' })
  assert.equal(hide.ok, true)
  const list = await worker.request('canvas.templates')
  assert.ok(!list.templates.some((t) => t.id === 'pr-review'), '删除后内置模板不出现在列表')
  assert.ok(list.hiddenBuiltins?.some((t) => t.id === 'pr-review'), '被删内置模板列进可恢复清单')
  // 恢复。
  const rest = await worker.request('canvas.templateRestore', { id: '*' })
  assert.equal(rest.ok, true)
  const back = await worker.request('canvas.templates')
  assert.ok(back.templates.some((t) => t.id === 'pr-review'), '恢复后内置模板回来')
  // full 模式：群分组模板的成员节点被真删（worktree rm）。
  const grp = await worker.request('canvas.groupSave', { name: '全删测试组', members: ['wt-1'] })
  assert.equal(grp.ok, true)
  const full = await worker.request('canvas.templateDelete', { id: String(grp.id), mode: 'full' })
  assert.equal(full.ok, true)
  assert.ok(!full.reason, `绑定节点删除不该有失败项: ${full.reason ?? ''}`)
  assert.ok(calls.some((a) => a[0] === 'worktree' && a[1] === 'rm' && a.includes('wt-1')), 'full 模式必须走 orca worktree rm')
  const after = await worker.request('canvas.templates')
  assert.ok(!after.templates.some((t) => t.id === String(grp.id)), '分组模板条目已删')
  await worker.deactivate()
})

test('canvas.catalog lists Orca bots and sessions with bound flags, from Orca not the canvas', async () => {
  fixture()
  const worker = await mountWorker(main, {
    host: mockHost({
      storage: {},
      settings: { notifyOnAttention: false },
      results: { 'agent.listSessions': { sessions: [
        { sessionId: 's1', agent: 'omp', title: '下游任务', workspaceId: 'wt-2', hostId: 'local', branch: null, createdAt: 1, updatedAt: 5, messageCount: 3, totalTokens: 10, running: true },
        { sessionId: 's0', agent: 'omp', title: '旧会话', workspaceId: 'wt-2', hostId: 'local', branch: null, createdAt: 0, updatedAt: 1, messageCount: 1, totalTokens: 2, running: false },
      ], truncated: false } },
    }),
  })
  // 新画布：一个节点都没摆过；「从已创建中选取」必须直接拿到 Orca 的 Bot 名册与会话。
  const cat = await worker.request('canvas.catalog', {})
  assert.equal(cat.ok, true)
  assert.deepEqual(cat.bots.map((b) => b.id), ['bot:审查员'], '名册来自 orca bot list，不来自画布节点')
  assert.equal(cat.bots[0].bound, false)
  assert.deepEqual(cat.sessions.map((s) => s.id), ['wt-2'], '会话按 workspace 归并，一个工作区一条')
  await worker.deactivate()
})

test('binding model: unbind takes an Orca node off the canvas (Orca untouched); rebind brings it back', async () => {
  fixture()
  const worker = await mountWorker(main, { host: host() })
  const first = await state(worker)
  const seeded = first.snapshot.nodes.map((n) => n.id).sort()
  assert.ok(seeded.includes('wt-3'), 'first run seeds the visible nodes as legacy-bound (old boards keep their nodes)')
  // 解绑：画布消失。mock CLI 是 no-op 失败桩，若解绑试图删 Orca 会留下失败调用痕迹。
  const unbound = await worker.request('node.unbind', { id: 'wt-3' })
  assert.equal(unbound.ok, true)
  const after = await state(worker)
  assert.ok(!after.snapshot.nodes.some((n) => n.id === 'wt-3'), '解绑后从画布消失')
  assert.equal(after.snapshot.nodes.length, seeded.length - 1, '其余节点不受影响')
  const again = await worker.request('node.unbind', { id: 'wt-3' })
  assert.equal(again.ok, false, '重复解绑给出理由而不是假装成功')
  // 重新接入：绑定后回到画布，位置按接入点记。
  const bound = await worker.request('node.bind', { id: 'wt-3', x: 5, y: 6 })
  assert.equal(bound.ok, true)
  const withBound = await state(worker)
  assert.ok(withBound.snapshot.nodes.some((n) => n.id === 'wt-3'), '绑定后节点回到画布')
  assert.deepEqual(withBound.layout['wt-3'], { x: 5, y: 6 }, '接入位置被记住')
  assert.deepEqual(withBound.snapshot.nodes.map((n) => n.id).sort(), seeded, '往返后节点集与初始一致')
  await worker.deactivate()
})

test('catalog gives bot-home bots their real node id; a ghost bot: binding heals onto the worktree node', async () => {
  fixture()
  main.testHooks.deps.worktreePs = async () => [
    { worktreeId: 'wt-home', hostId: 'local', displayName: '审查员', bot: '审查员', botHome: true, agents: [] },
  ]
  const worker = await mountWorker(main, {
    host: mockHost({
      storage: {
        nodeBindings: { 'bot:审查员': 'adopt' },
        layout: { 'bot:审查员': { x: 7, y: 9 } },
        edges: [], groups: [], offers: [], audit: [], flows: [],
      },
      settings: { notifyOnAttention: false },
      results: { 'agent.listSessions': { sessions: [
        { sessionId: 'sh', agent: 'omp', title: 'Home', workspaceId: 'wt-home', hostId: 'local', branch: null, createdAt: 1, updatedAt: 5, messageCount: 2, totalTokens: 5, running: false },
      ], truncated: false } },
    }),
  })
  // 目录：bot-home bot 的 id 必须是它的工作区节点 id（绑了才画得出节点）。
  const cat = await worker.request('canvas.catalog', {})
  assert.equal(cat.ok, true)
  assert.deepEqual(cat.bots.map((b: { id: string }) => b.id), ['wt-home'], 'bot-home bot 给出真实节点 id，而不是画不出的 bot:名')
  assert.equal(cat.bots[0].bound, false, '旧的 bot:名 幽灵绑定不算这个真节点的绑定')
  assert.deepEqual(cat.sessions.map((s: { id: string }) => s.id), [], 'bot-home 工作区不再作为会话重复出现')
  // build：幽灵绑定治愈——搬到真节点、删幽灵、坐标跟着走。
  const payload = await state(worker)
  assert.ok(payload.snapshot.nodes.some((n: { id: string }) => n.id === 'wt-home'), '幽灵绑定治愈后真节点上画布')
  assert.deepEqual(payload.layout['wt-home'], { x: 7, y: 9 }, '接入坐标一并迁移')
  assert.ok(!('bot:审查员' in payload.layout), '幽灵坐标清掉')
  await worker.deactivate()
})

// ---------- full-page canvas entry ----------
test('the full-page entry writes the board file into the workspace and opens it', async () => {
  fixture()
  const dir = mkdtempSync(join(tmpdir(), 'canvas-board-'))
  try {
    const worker = await mountWorker(main, {
      host: mockHost({ results: { ...workspacesAt(dir), 'editor.open': { opened: true } } }),
    })
    const r = await worker.request('canvas.openBoard', {})
    assert.equal(r.ok, true)
    assert.equal(r.created, true, 'a fresh workspace gets its own entry file')
    // The file must be valid for the custom editor: it carries the boardId the frame reads.
    const written = JSON.parse(readFileSync(join(dir, '无限画布.agentcanvas'), 'utf8'))
    assert.equal(written.kind, 'orca-agent-canvas-board')
    assert.equal(written.boardId, 'main', 'the entry file carries its boardId so the frame can read it')
    // Orca only accepts a path relative to and inside the workspace (absolute paths are refused),
    // so the workspace-root filename is what has to be sent. The friendly name doubles as the tab title.
    const opened = worker.host.callsOf('editor.open') as { workspaceId: string; path: string }[]
    assert.equal(opened.length, 1)
    assert.equal(opened[0]?.workspaceId, 'wt-1')
    assert.equal(opened[0]?.path, '无限画布.agentcanvas')

    // Second press reuses the file: the canvas data lives in storage, not this file.
    const again = await worker.request('canvas.openBoard', {})
    assert.equal(again.ok, true)
    assert.equal(again.created, false, 'the entry file is not rewritten on every press')
    assert.equal((worker.host.callsOf('editor.open') as unknown[]).length, 2)
    await worker.deactivate()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a template board is its own isolated canvas: only its own nodes show', async () => {
  fixture()
  const dir = mkdtempSync(join(tmpdir(), 'canvas-tpl-'))
  try {
    const worker = await mountWorker(main, {
      host: mockHost({
        // The node→template registry is global: this one claims wt-1 for tpl-pr-review.
        storage: { layout: {}, edges: [], groups: [], offers: [], audit: [], flows: [], nodeTemplates: { 'wt-1': 'tpl-pr-review' } },
        results: { ...workspacesAt(dir), 'editor.open': { opened: true } },
      }),
    })
    // Switch to a template board: a friendly-named file carrying its boardId.
    const opened = await worker.request('canvas.openBoard', { fileName: '模板-代码审查.agentcanvas', boardId: 'tpl-pr-review' })
    assert.equal(opened.ok, true)
    assert.equal(opened.created, true)
    const tplPayload = await state(worker, 'tpl-pr-review')
    assert.equal(tplPayload.boardId, 'tpl-pr-review')
    assert.deepEqual(tplPayload.layout, {}, 'a fresh template board starts empty')
    // This template board shows only the nodes it created (wt-1 here); the main board shows all.
    const tplNodes = await state(worker, 'tpl-pr-review')
    assert.deepEqual(tplNodes.snapshot.nodes.map((n) => n.id), ['wt-1'], 'a template board shows only its own nodes')
    const mainPayload = await state(worker, 'main')
    assert.ok(mainPayload.snapshot.nodes.some((n) => n.name === '审查员'), 'the main board shows all nodes')
    // The friendly template file carries its boardId.
    const tplFile = JSON.parse(readFileSync(join(dir, '模板-代码审查.agentcanvas'), 'utf8'))
    assert.equal(tplFile.boardId, 'tpl-pr-review')
    await worker.deactivate()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the full-page entry says so when no workspace is open, and survives a refused open', async () => {
  fixture()
  const noWorkspace = await mountWorker(main, {
    host: mockHost({ results: { 'workspace.readContext': null, 'workspace.list': { workspaces: [], truncated: false } } }),
  })
  const empty = await noWorkspace.request('canvas.openBoard', {})
  assert.equal(empty.ok, false)
  assert.match(String(empty.reason), /工作区|workspace/)
  assert.equal(noWorkspace.host.callsOf('editor.open').length, 0)
  await noWorkspace.deactivate()

  // Orca rejecting the open must not throw into the panel: the reason comes back instead.
  const dir = mkdtempSync(join(tmpdir(), 'canvas-board-'))
  try {
    const refused = await mountWorker(main, {
      host: mockHost({ results: workspacesAt(dir) }),
    })
    const r = await refused.request('canvas.openBoard', {})
    assert.equal(r.ok, false, 'an unmocked editor.open is refused; the handler reports it')
    assert.ok(String(r.reason).length > 0)
    await refused.deactivate()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})


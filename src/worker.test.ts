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

function host() {
  return mockHost({
    storage: { layout: {}, edges: [], groups: [], offers: [], audit: [], flows: [] },
    settings: { notifyOnAttention: false },
  })
}

function fixture() {
  main.testHooks.resetProxyCache()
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

test('bot creation goes through Orca and shows a pending offer until it exists', async () => {
  fixture()
  const worker = await mountWorker(main, { host: host() })
  await state(worker)
  const created = await worker.request('node.create', { kind: 'bot', name: '新员工', purpose: '做测试', x: 10, y: 20 })
  // The CLI is not available inside the mock host test: the request must fail with a reason,
  // never invent a node. Orca itself answers ok with a create card.
  assert.equal(created.ok, false)
  assert.ok(String(created.reason).length > 0)
  await worker.deactivate()
})

test('bot create gated by host → the card goes out through an existing bot chat', async () => {
  const calls: string[][] = []
  fixture()
  // 宿主门复现：直连 bot create --offer 被拒（插件不是 Bot 会话），代理链必须接管。
  // gate 卡住后台链第一跳，好验证"占位先上画布、发送进行中"的中间态。
  const gate = Promise.withResolvers<void>()
  const release = gate.resolve
  main.testHooks.deps.run = async <T>(args: string[]): Promise<CliResult<T>> => {
    calls.push(args)
    if (args[0] === 'bot' && args[1] === 'create') return { ok: false, code: 'invalid_argument', message: "Run this from a bot's chat." }
    if (args[0] === 'bot' && args[1] === 'chats') {
      await gate.promise
      return { ok: true, result: { chats: [{ id: 'sess-home', title: 'Home' }] } as T }
    }
    if (args[0] === 'agent' && args[1] === 'send') return { ok: true, result: { receipt: { requestId: 'req-1' } } as T }
    // 健康会话：wait 到 done/success（真机实测），核验第一步就收单。
    if (args[0] === 'agent' && args[1] === 'wait') return { ok: true, result: { status: 'done', outcome: 'success' } as T }
    return { ok: true, result: {} as T }
  }
  const worker = await mountWorker(main, { host: host() })
  await state(worker)
  // 点击秒回：占位先上画布（sending 态），代发链在后台排队跑完才出确认会话。
  const created = await worker.request('node.create', { kind: 'bot', name: '新员工', purpose: '做测试', x: 10, y: 20 })
  assert.equal(created.ok, true, `代发起必须成功，实际: ${created.reason}`)
  assert.equal(created.sending, true, '点击秒回：卡片转后台代发')
  assert.ok(created.pendingCard, '画布上挂等待确认的占位节点')
  const midState = await state(worker)
  assert.equal(midState.snapshot.nodes.find((n) => n.id === `offer:${created.key}`)?.summary, '正在通过 Bot 会话发出创建卡片…', '后台发送中占位显示"正在发出"')
  release()
  await main.testHooks.proxyIdle()
  // 后台代发完成：秒开发卡片的 Bot 会话（用户只剩在卡片上点 Create bot）。
  assert.ok(calls.some((a) => a[0] === 'bot' && a[1] === 'chats' && a[2] === 'open' && a[4] === '--bot' && a[5] === '审查员'), 'open 的是代发 Bot 的会话')
  const send = calls.find((a) => a[0] === 'agent' && a[1] === 'send')
  assert.ok(String(send?.[3] ?? '').includes('orca bot create --offer'), '代发内容含完整建卡命令')
  // wait 确认 done/success 的收单：占位正常显示"等待确认"（不带复核标记）。
  const st = await state(worker)
  const offerNode = st.snapshot.nodes.find((n) => n.id === `offer:${created.key}`)
  assert.equal(offerNode?.summary, '等待在 Orca 卡片中确认创建')
  // 代理也失败时：占位已上画布（秒回 ok），后台链负责撤卡+报因。
  main.testHooks.deps.run = async <T>(args: string[]): Promise<CliResult<T>> => {
    if (args[0] === 'bot' && args[1] === 'create') return { ok: false, code: 'invalid_argument', message: "Run this from a bot's chat." }
    return { ok: true, result: { chats: [] } as T }
  }
  const dead = await worker.request('node.create', { kind: 'bot', name: '另一个人', purpose: '没会话' })
  assert.equal(dead.ok, true)
  assert.equal(dead.sending, true)
  await main.testHooks.proxyIdle()
  const afterDead = await state(worker)
  assert.ok(!afterDead.snapshot.nodes.some((n) => n.id === `offer:${dead.key}`), '代发失败的占位必须被后台撤掉')
  const errPost = worker.posts.find((p) => p.event === 'canvas.error') as { payload?: { reason?: string } } | undefined
  assert.ok(String(errPost?.payload?.reason ?? '').includes('没有可用的 Bot 会话'), `失败原因要经推送说清：${errPost?.payload?.reason}`)
  await worker.deactivate()
})

test('proxy bot chat dies (broken model) → it gets banned and the next bot is used', async () => {
  fixture()
  // 复现线上故障：第一只 Bot 会话模型已失效——转写里 marker 之后立刻落 error。
  main.testHooks.deps.botList = async () => [
    { id: 'b1', name: '坏助手', agent: 'claude' },
    { id: 'b2', name: '好助手', agent: 'omp' },
  ]
  const calls: string[][] = []
  main.testHooks.deps.run = async <T>(args: string[]): Promise<CliResult<T>> => {
    calls.push(args)
    if (args[0] === 'bot' && args[1] === 'create') return { ok: false, code: 'invalid_argument', message: "Run this from a bot's chat." }
    if (args[0] === 'bot' && args[1] === 'chats') return { ok: true, result: { chats: [{ id: `sess-${args[3] === '坏助手' ? 'bad' : 'good'}`, title: 'Home' }] } as T }
    if (args[0] === 'agent' && args[1] === 'send') return { ok: true, result: { receipt: { requestId: args[2] === 'sess-bad' ? 'req-bad' : 'req-good' } } as T }
    // 真机实测：坏会话的 wait 秒回 done/failure；健康会话 done/success。
    if (args[0] === 'agent' && args[1] === 'wait') {
      if (args[2] === 'req-bad') return { ok: true, result: { status: 'done', outcome: 'failure' } as T }
      return { ok: true, result: { status: 'done', outcome: 'success' } as T }
    }
    return { ok: true, result: {} as T }
  }
  const worker = await mountWorker(main, { host: host() })
  await state(worker)
  await worker.request('node.create', { kind: 'bot', name: '新员工', purpose: '做测试' })
  await main.testHooks.proxyIdle()
  // 后台链里：坏助手 wait=done/failure 被拉黑，好助手接手代发成功。
  assert.ok(calls.some((a) => a[0] === 'agent' && a[1] === 'send' && a[2] === 'sess-good'), '坏助手拉黑后必须由好助手代发')
  // 再来一次：坏助手已被拉黑，不再碰它（不重复给坏会话投毒、不重复弹失败窗）。
  calls.length = 0
  const again = await worker.request('node.create', { kind: 'bot', name: '另一个人', purpose: '再看拉黑' })
  assert.equal(again.ok, true)
  await main.testHooks.proxyIdle()
  assert.ok(!calls.some((a) => a[0] === 'agent' && a[1] === 'send' && a[2] === 'sess-bad'), '拉黑的 Bot 不该再被投消息')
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

// 慢死回归（线上故障复现）：代发时 wait 回 timed_out（同步窗口分辨不了排队与慢死），
// 复核轮 wait 回 done/failure → 占位必须被撤、代发 Bot 拉黑、canvas.error 通知面板。
test('a proxy card whose session dies late: recheck bans the bot and removes the placeholder', async () => {
  fixture()
  main.testHooks.deps.botList = async () => [{ id: 'b1', name: '慢死助手', agent: 'omp' }]
  const calls: string[][] = []
  let waitRound = 0
  main.testHooks.deps.run = async <T>(args: string[]): Promise<CliResult<T>> => {
    calls.push(args)
    if (args[0] === 'bot' && args[1] === 'create') return { ok: false, code: 'invalid_argument', message: "Run this from a bot's chat." }
    if (args[0] === 'bot' && args[1] === 'chats') return { ok: true, result: { chats: [{ id: 'sess-slow', title: 'Home' }] } as T }
    if (args[0] === 'agent' && args[1] === 'send') return { ok: true, result: { receipt: { requestId: 'req-slow' } } as T }
    if (args[0] === 'agent' && args[1] === 'wait') {
      waitRound++
      // 收单时：还在排队；复核时：整轮失败（真机 30 秒+ 后的实测行为）。
      return { ok: true, result: (waitRound === 1 ? { status: 'timed_out' } : { status: 'done', outcome: 'failure' }) as T }
    }
    if (args[0] === 'agent' && args[1] === 'read') return { ok: true, result: { entries: [] } as T }
    return { ok: true, result: {} as T }
  }
  const worker = await mountWorker(main, { host: host() })
  await state(worker)
  const created = await worker.request('node.create', { kind: 'bot', name: '慢死卡', purpose: '测试' })
  assert.equal(created.ok, true, `占位必须先上画布（后台代发），实际: ${created.reason}`)
  await main.testHooks.proxyIdle()
  const st1 = await state(worker)
  const ph = st1.snapshot.nodes.find((n) => n.id === `offer:${created.key}`)
  assert.ok(String(ph?.summary).includes('正在核验'), '收单待复核的占位要说"正在核验"')
  // 复核轮：慢死实锤 → 撤占位 + 拉黑（下一次代发不再碰这只 Bot）。
  await main.testHooks.recheckProxyPending(() => undefined)
  const st2 = await state(worker)
  assert.ok(!st2.snapshot.nodes.some((n) => n.id === `offer:${created.key}`), '复核判坏必须撤掉占位节点')
  const errPost = worker.posts.find((p) => p.event === 'canvas.error') as { payload?: { reason?: string } } | undefined
  assert.ok(String(errPost?.payload?.reason).includes('慢死助手'), '面板必须收到代发失败的 toast 事件')
  const again = await worker.request('node.create', { kind: 'bot', name: '下一张', purpose: '测试拉黑' })
  assert.equal(again.ok, true, '占位仍先上画布；拉黑后的失败由后台链判出并撤卡')
  await main.testHooks.proxyIdle()
  assert.ok(!calls.slice(calls.length - 2).some((a) => a[0] === 'agent' && a[1] === 'send' && a[2] === 'sess-slow'), '拉黑的会话不得再被投消息')
  const st3 = await state(worker)
  assert.ok(!st3.snapshot.nodes.some((n) => n.id === `offer:${again.key}`), '拉黑导致无可用 Bot 时占位也要撤掉')
  await worker.deactivate()
})

// 竞态回归（线上故障复现）：坏会话的 wait 回 done/failure，绝不能再被"转写里没有
// error"判成健康；健康判定之后必须真的换一只 Bot 发出去。
test('verification reads the wait outcome: a done/failure session never counts as healthy', async () => {
  fixture()
  main.testHooks.deps.botList = async () => [
    { id: 'b1', name: '坏助手', agent: 'claude' },
    { id: 'b2', name: '好助手', agent: 'omp' },
  ]
  const calls: string[][] = []
  main.testHooks.deps.run = async <T>(args: string[]): Promise<CliResult<T>> => {
    calls.push(args)
    if (args[0] === 'bot' && args[1] === 'create') return { ok: false, code: 'invalid_argument', message: "Run this from a bot's chat." }
    if (args[0] === 'bot' && args[1] === 'chats') return { ok: true, result: { chats: [{ id: `sess-${args[3] === '坏助手' ? 'bad' : 'good'}`, title: 'Home' }] } as T }
    if (args[0] === 'agent' && args[1] === 'send') return { ok: true, result: { receipt: { requestId: 'req-1' } } as T }
    // 坏助手：wait 回 timed_out（排队假象）→ 必须落到转写轮询；好助手：wait done/success。
    if (args[0] === 'agent' && args[1] === 'wait') {
      const toBad = calls.some((a) => a[0] === 'agent' && a[1] === 'send' && a[2] === 'sess-bad')
      return { ok: true, result: (toBad ? { status: 'timed_out' } : { status: 'done', outcome: 'success' }) as T }
    }
    if (args[0] === 'agent' && args[1] === 'read') {
      const sendToBad = calls.find((a) => a[0] === 'agent' && a[1] === 'send' && a[2] === 'sess-bad')
      if (sendToBad && args[2] === 'sess-bad') {
        // 第一轮：marker 已落账、after 为空；之后 error 才落账。
        const reads = calls.filter((a) => a[0] === 'agent' && a[1] === 'read').length
        if (reads <= 1) return { ok: true, result: { entries: [{ kind: 'message', role: 'user', text: String(sendToBad[3]) }] } as T }
        return { ok: true, result: { entries: [
          { kind: 'message', role: 'user', text: String(sendToBad[3]) },
          { kind: 'error', text: "Claude couldn't use claude-opus-5-6. Pick another model and send again." },
        ] } as T }
      }
      const good = calls.filter((a) => a[0] === 'agent' && a[1] === 'send' && a[2] === 'sess-good').pop()
      return { ok: true, result: { entries: [{ kind: 'message', role: 'user', text: String(good?.[3] ?? '【无限画布建卡请求 ok】') }] } as T }
    }
    return { ok: true, result: {} as T }
  }
  const worker = await mountWorker(main, { host: host() })
  await state(worker)
  await worker.request('node.create', { kind: 'bot', name: '新员工', purpose: '做测试' })
  await main.testHooks.proxyIdle()
  // 后台链里：坏助手转写判死被拉黑，好助手接手代发。
  assert.ok(calls.some((a) => a[0] === 'agent' && a[1] === 'send' && a[2] === 'sess-good'), `坏助手被判死后必须由好助手代发：${JSON.stringify(calls.map((a) => a.slice(0, 3)))}`)
  // 坏助手进了拉黑表：再建一次不碰它的会话。
  calls.length = 0
  main.testHooks.resetProxyCache()
  const again = await worker.request('node.create', { kind: 'bot', name: '再验证', purpose: '拉黑生效' })
  assert.equal(again.ok, true)
  await main.testHooks.proxyIdle()
  assert.ok(!calls.some((a) => a[0] === 'agent' && a[1] === 'send' && a[2] === 'sess-bad'), '被拉黑的 Bot 不得再被投消息')
  await worker.deactivate()
})

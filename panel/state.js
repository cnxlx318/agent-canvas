// 共享状态、i18n 与 worker 调用层。画布是观察与操作窗口（doc §0.5）：
// 数据与动作全部经过插件 worker → Orca 原生 CLI/host，这里只存视图状态。
/* global orca */
'use strict'

export const NODE_W = 208
export const NODE_H = 96
export const LOD_FAR = 0.55 // 低于此缩放：只画名称与状态（doc §5 信息密度随缩放变化）
export const LOD_MID = 0.85 // 低于此：加一行概要
export const GRID = 40

// 七态的全局定义在 src/states.ts；面板用同一套文案与图标（doc §6 不允许各处自行解释）。
export const STATES = {
  idle: { icon: '○', color: '--state-idle', zh: '空闲', en: 'Idle' },
  running: { icon: '▶', color: '--state-running', zh: '运行中', en: 'Running' },
  waiting: { icon: '⏳', color: '--state-waiting', zh: '等待外部', en: 'Waiting' },
  attention: { icon: '✋', color: '--state-attention', zh: '需要你处理', en: 'Needs you' },
  failed: { icon: '✕', color: '--state-failed', zh: '失败', en: 'Failed' },
  done: { icon: '✓', color: '--state-done', zh: '已完成', en: 'Done' },
  offline: { icon: '⚡', color: '--state-offline', zh: '失联', en: 'Offline' },
}

const STRINGS = {
  zh: {
    brand: '⬡ 无限画布',
    search: '搜索节点…',
    allStates: '全部状态',
    allHosts: '全部机器',
    allAgents: '全部 Agent',
    undo: '撤销',
    redo: '重做',
    autoLayout: '自动排布',
    layoutSmart: '智能排布（全部）',
    layoutSmartHint: '互不遮挡',
    layoutVertical: '竖向排布（全部）',
    layoutSel: '智能排布（选中）',
    layoutSelVertical: '竖向排布（选中）',
    layoutDone: (n, f) => `已排布 ${n} 个节点、${f} 个大框`,
    layoutDoneSkipped: (n, f, s) => `已排布 ${n} 个节点、${f} 个大框（${s} 个在别的框里，未动）`,
    layoutNeedSel: '先框选要排布的内容',
    layoutNothing: '没有可排布的内容',
    layoutAllInOtherFrame: (s) => `选中的 ${s} 个节点都在未选中的大框里——先选中那个框再排`,
    layoutFrameDone: (name) => `已重排「${name}」内部`,
    frameRelayout: '重排框内节点',
    create: '新建',
    refresh: '刷新',
    help: '快捷键',

    maximize: '最大化',
    exitMaximize: '退出最大化',
    fullscreen: '全屏',
    exitFullscreen: '退出全屏',
    canvasFullscreenHint: '画布已全屏（Orca 侧边栏已收起）；Esc 退出并还原',
    windowFullscreenDenied: 'Orca 不让插件面板独占屏幕：已收起左侧栏并把画布铺满面板。整窗全屏请用 Orca 菜单「窗口 → 切换全屏」（F11，菜单隐藏时先按 Alt）；Esc 退出画布全屏',
    inbox: '待办',
    templates: '模板',
    groups: '流程分组',
    batch: '批量处理',
    selectAllTodos: '全选待办',
    noTodos: '暂无需要你处理的事项',
    emptyTitle: '开始使用画布',
    emptyCreate: '创建第一个节点',
    loading: '正在读取 Orca 数据…',
    openWorkspace: '打开工作区',
    rerun: '重跑本节点',
    rerunDown: '重跑下游',
    addLink: '连线',
    deleteLink: '删除连线',
    saveGroup: '存为流程分组',
    exportGroup: '导出流程',
    more: '更多',
    importFlow: '导入流程',
    trigger: '定时触发',
    triggerClear: '清除定时',
    duty: '职责',
    memory: '记忆',
    edit: '编辑',
    save: '保存',
    cancel: '取消',
    compare: '变更对比',
    approve: '批准',
    deny: '拒绝',
    reply: '回复',
    locate: '定位',
    logs: '近期日志',
    products: '输入/输出产物',
    steps: '执行步骤',
    detailTitle: '节点详情',
    host: '机器',
    agent: 'Agent',
    state: '状态',
    session: '会话',
    lastMsg: '最近概要',
    nextWake: '下次唤醒',
    none: '无',
    created: '创建卡片已发出',
    createdHint: '请在 Orca 的 Bot 会话卡片中确认创建（权限沿用 Orca 原有确认机制）',
    createdSending: '节点已上画布，创建卡片正在后台代发（发出后自动打开确认会话）',
    createdViaBot: (b) => `创建卡片已由「${b}」的会话代发，去它的聊天里点「创建 Bot」确认`,
    createdChatOpened: (b) => `已打开「${b}」的会话——在卡片上点「创建 Bot」即完成创建`,
    wtCreated: '任务节点已创建',
    edgeAdded: '连线已建立',
    edgeBlocked: '连线被拒绝',
    groupSaved: '流程分组已保存',
    resolved: '已处理',
    offlineWarn: '机器失联：节点保留并标注，恢复后自动回到原状态',
    needYou: '需要你处理',
    focusMissing: '该节点还没有工作区，接受创建卡片后即可打开',
    terminalReplyHint: '该节点是终端 Agent：画布不替代终端，请用“打开工作区”在终端里回复',
    helpKeys: [
      ['N', '新建节点'],
      ['右键空白处', '菜单：新建 Bot/Git 任务/大框'],
      ['左键拖动空白处', '框选多个节点'],
      ['Space+左键 / 中键拖动', '平移画布'],
      ['右键已选节点', '菜单：加入大框/打开/复制/字号'],
      ['双击节点', '展开/收起内容'],
      ['拖节点右下角', '调整节点大小'],
      ['Delete', '删除选中的手动连线'],
      ['Ctrl+A', '全选'],
      ['Enter', '打开选中节点详情'],
      ['方向键', '在节点间移动选择'],
      ['L', '自动排布'],
      ['Ctrl+Z / Ctrl+Y', '撤销 / 重做'],
      ['Ctrl+F', '搜索定位'],
      ['F / 双击', '聚焦节点（居中）'],
      ['Ctrl+0', '重置缩放'],
      ['⛶ / Ctrl+Shift+F', '画布全屏（Esc 退出）'],
      ['Esc', '取消选择/关闭面板'],
      ['?', '本帮助'],
    ],
    stepCreate: '创建 Bot',
    stepLink: '建立依赖',
    stepTodo: '处理待办',
    stepCreateBody: '右键空白处或点“＋ 新建”，在画布上直接发起创建。',
    stepLinkBody: '从节点右侧端口拖出连线，指定“谁的结果给谁用”。',
    stepTodoBody: '左侧“待办”列出需要你处理的事项，可就地批准或回复。',
    createTitle: '新建节点',
    kindBot: 'Bot 任务',
    kindWorktree: 'Git 任务（工作区）',
    kindProject: '项目',
    kindChat: '群聊',
    fPath: '项目路径',
    chatNeedsDesktop: '群聊请去 Orca 桌面端创建：插件与 CLI 都没有建群权限',
    kindChatHint: '在画布上放一个群聊大框：把节点拖进去即为一个群聊容器',
    projectAdded: (p) => `项目已添加：${p}`,
    updateFound: (v) => `发现新版本 ${v}`,
    updateOpen: '查看更新',
    updateLater: '以后再说',
    fName: '名称',
    fPurpose: '一句话职责',
    fHost: '运行机器',
    fAgent: 'Agent',
    fProject: '项目',
    fAuth: '授权方式',
    authDefault: '沿用 Orca 原有确认（推荐）',
    localFirst: '本机优先',
    tplStepsHint: '拖入模板会自动补齐所需输入并给出执行步骤清单。',
    flowImportHint: '粘贴由“导出流程”生成的 JSON。',
    groupMembers: '成员节点',
    dragTplHint: '拖到画布上即可放置；也可点“放到画布中央”。',
    noNodesYet: '还没有节点',
    matchCount: (n) => `${n} 个匹配`,
    // 右键菜单 / 空节点 / 走线 / 模板（需求 1、2、3、5、6）
    menuNewBot: '新建 Bot 任务',
    menuNewWt: '新建 Git 任务（工作区）',
    menuNewProjectFrame: '新建项目大框',
    menuNewGroupFrame: '新建群聊大框',
    frameNewTask: '框内新建任务',
    frameBroadcast: '框内广播消息',
    frameRename: '重命名大框',
    frameAddProject: '绑定/新建项目',
    frameJumpTasks: '跳到 Orca 任务页',
    frameSelectMembers: '选中框内节点',
    frameDelete: '解组',
    chatTab: '交互',
    chatSend: '发送',
    ok: '确定',
    frameAddToProject: '加入项目大框',
    frameAddToGroup: '加入群聊大框',
    framePickTitle: '加入哪个大框',
    framePickNone: '暂无大框，请选「新建并放入」',
    frameNewProject: '＋ 新建项目大框并放入',
    frameNewGroup: '＋ 新建群聊大框并放入',
    framePicked: (n, name) => `${n} 个节点已加入「${name}」`,
    chatSteer: '插话',
    chatSteerHint: '运行中直接插话（--now），不等本轮结束',
    chatAttach: '附件',
    chatAttachHint: '复制文件进工作区并发路径给 Agent（宿主无上传口）',
    chatBack: '回到会话',
    chatBackHint: '打开该任务在 Orca 里的会话',
    chatPathPlaceholder: '或直接输入本机文件完整路径后回车',
    chatPlaceholder: '输入消息，Enter 发送；Ctrl+Enter 插话（运行中立即插话）',
    chatMe: '我',
    chatEmpty: '暂无消息记录',
    chatSent: '已发送',
    chatStarted: '已启动会话，首条消息已发出',
    chatPendingCard: '该节点还在等待 Orca 卡片确认创建，Bot 建好后即可对话',
    pendingCardHint: '创建卡片在代发它的 Bot 聊天里，点「Create bot」即建；宿主规定卡片必须由你亲手确认，画布无法代点',
    pendingCardClickIn: '已打开「{bot}」的会话，在卡片上点 Create bot',
    goConfirm: '去确认',
    gotIt: '知道了',
    chatNoWorkspace: '该 Bot 由 Orca 管理、没有独立工作区，请在 Orca 的 Bot 会话里与它对话',
    chatSteered: '已插话',
    chatUsage: (m, t) => `对话 ${m} 条 · 约 ${t >= 1000 ? `${(t / 1000).toFixed(1)}k` : t} tokens`,
    chatUsageNone: '用量：宿主未列出该会话的历史计数',
    chatReadonlyHint: '模型/思考强度可随时切换（点右侧「切换模型」）',
    micUnavailable: '语音输入：Orca 宿主暂无此能力，请用文字消息',
    changeModel: '切换模型',
    changeModelHint: 'Bot：保存后用于之后的会话与自动化，进行中的会话下一轮切换。普通 Agent：用新模型重新启动。',
    fontSize: '字号',
    fontSizeHint: '调整会话文字大小',
    botSource: 'Bot 来源',
    pickExisting: '从已创建中选取',
    pickNew: '创建全新 Bot',
    pickBot: '选择已有 Bot',
    noBotsYet: '（还没有可接入的）',
    botAdopted: (b) => `已把「${b}」接入画布`,
    bindFilterUnbound: '未绑定（可接入）',
    bindFilterBound: '已绑定（在画布上）',
    bindGroupBots: 'Bot',
    bindGroupSessions: '会话',
    bindNoneUnbound: '（没有未绑定的：Orca 侧的都已接入）',
    bindNoneBound: '（还没有绑定的节点）',
    boundTag: '· 在画布',
    unbindMenu: '从画布解绑（Orca 保留）',
    unbindDone: (n) => `已解绑「${n}」，Orca 里不受影响`,
    menuPurge: '彻底删除（含 Orca 任务）',
    purgeConfirmTitle: (n) => `彻底删除「${n}」？`,
    purgeConfirmBody: '这会真的删掉 Orca 侧的任务（工作区连同 worktree 一起删，不可恢复）。只想从画布上收起来请用「移除」，保留 Orca 会话请用「解绑」。',
    purgeOk: '彻底删除',
    purgeDone: (n) => `「${n}」连同 Orca 任务已删除`,
    chatFullscreen: '全屏',
    chatFullscreenExit: '退出全屏',
    chatFullscreenHint: '会话框扩大到占屏 70% 以上，方便通读',
    fModel: '模型',
    fEffort: '思考强度',
    effortDefault: '',
    modelDefault: '',
    modelChanged: '模型设置已保存',
    menuAutoLayout: '自动排布',
    menuFit: '适应视图',
    menuRoutingPcb: '连线：PCB 直角走线',
    menuRoutingBezier: '连线：曲线走线',
    menuOpenDetail: '打开详情',
    menuFocus: '在 Orca 中打开',
    menuCopy: '复制节点',
    menuExpand: '展开内容',
    menuCollapse: '收起内容',
    menuFontUp: '字号放大',
    menuFontDown: '字号缩小',
    menuEditNote: '编辑节点内容',
    menuDelete: '删除节点',
    menuHide: '从画布移除（不删任务）',
    menuShowHidden: `显示已移除节点`,
    menuEdgeLabel: '编辑连线内容',
    menuEdgeDelete: '删除连线',
    hideConfirm: (name) => `“${name}”仅从画布移除，任务仍在 Orca 中运行。要显示回来：右键空白处 → 显示已移除节点。`,
    edgeLabelTitle: '这条连线要传递什么',
    edgeLabelHint: '写清楚上游交给下游具体要做什么（必填，会显示在连线上）',
    edgeNoLabel: '未说明',
    noteTitle: '节点内容',
    noteHint: '内容会在节点展开时居中显示；收起后只显示标题。',
    stepsEdit: '执行清单',
    stepsEditHint: '进度条只按这份清单的完成数计算（不打勾就没有进度条）。',
    addStep: '添加步骤',
    stepText: '步骤内容',
    progressLabel: (a, b) => `进度 ${a}/${b}`,
    newTemplate: '＋ 新建模板',
    tplMenuUse: '使用此模板',
    tplMenuPlace: '放到画布中央',
    tplMenuDuplicate: '复制模板',
    tplDuplicated: (name) => `已复制为「${name}」`,
    tplName: '模板名称',
    tplPurpose: '模板用途',
    tplSteps: '执行步骤（每行一条）',
    tplSaved: '模板已保存',
    tplDeleteConfirm: (name) => `删除模板“${name}”？`,
    tplDelete: '删除模板',
    tplDeleteModeTitle: (name) => `删除「${name}」——怎么删？`,
    tplDeleteCanvasOnly: '仅删除模板（绑定的节点、群聊、项目全部保留）',
    tplDeleteWithNodes: '连同绑定的节点一并删除（工作区会被 Orca 删除，不可恢复）',
    tplDeleteBuiltinNote: '内置模板删除=从列表隐藏，随时可在模板列表底部恢复。',
    tplRestoreBuiltins: (n) => `↺ 恢复已删除的内置模板（${n}）`,
    tplRestored: '内置模板已恢复',
    todoCountLabel: (n) => `${n} 项`,
    selectedCount: (n) => `已选 ${n} 个节点`,
  },
  en: {
    brand: '⬡ Agent Canvas',
    search: 'Search nodes…',
    allStates: 'All states',
    allHosts: 'All hosts',
    allAgents: 'All agents',
    undo: 'Undo',
    redo: 'Redo',
    autoLayout: 'Auto layout',
    layoutSmart: 'Smart layout (all)',
    layoutSmartHint: 'no overlap',
    layoutVertical: 'Vertical layout (all)',
    layoutSel: 'Smart layout (selection)',
    layoutSelVertical: 'Vertical layout (selection)',
    layoutDone: (n, f) => `Laid out ${n} nodes, ${f} boxes`,
    layoutDoneSkipped: (n, f, s) => `Laid out ${n} nodes, ${f} boxes (${s} inside other boxes left alone)`,
    layoutNeedSel: 'Select something to lay out first',
    layoutNothing: 'Nothing to lay out',
    layoutAllInOtherFrame: (s) => `All ${s} selected nodes sit inside unselected boxes — select the box first`,
    layoutFrameDone: (name) => `Relaid out “${name}”`,
    frameRelayout: 'Relayout nodes in box',
    create: 'New',
    refresh: 'Refresh',
    help: 'Shortcuts',

    maximize: 'Maximize',
    exitMaximize: 'Exit maximize',
    fullscreen: 'Fullscreen',
    exitFullscreen: 'Exit fullscreen',
    canvasFullscreenHint: 'Canvas is fullscreen (Orca sidebar tucked away); Esc exits and restores it',
    windowFullscreenDenied: 'Orca does not let a plugin frame own the screen: the left sidebar is hidden and the canvas fills the panel. Use Orca\'s own Window → Toggle Full Screen (F11; press Alt first if the menu bar is hidden). Esc exits canvas fullscreen.',
    inbox: 'Inbox',
    templates: 'Templates',
    groups: 'Flow groups',
    batch: 'Batch',
    selectAllTodos: 'Select all',
    noTodos: 'Nothing needs you',
    emptyTitle: 'Get started',
    emptyCreate: 'Create your first node',
    loading: 'Reading Orca data…',
    openWorkspace: 'Open workspace',
    rerun: 'Rerun node',
    rerunDown: 'Rerun downstream',
    addLink: 'Connect',
    deleteLink: 'Delete edge',
    saveGroup: 'Save as flow',
    exportGroup: 'Export flow',
    more: 'More',
    importFlow: 'Import flow',
    trigger: 'Schedule',
    triggerClear: 'Clear schedule',
    duty: 'Duty',
    memory: 'Memory',
    edit: 'Edit',
    save: 'Save',
    cancel: 'Cancel',
    compare: 'Diff',
    approve: 'Approve',
    deny: 'Deny',
    reply: 'Reply',
    locate: 'Locate',
    logs: 'Recent log',
    products: 'Inputs / outputs',
    steps: 'Steps',
    detailTitle: 'Node detail',
    host: 'Host',
    agent: 'Agent',
    state: 'State',
    session: 'Session',
    lastMsg: 'Latest',
    nextWake: 'Next wake',
    none: 'none',
    created: 'Create card sent',
    createdHint: 'Confirm it on the bot’s chat card in Orca (permissions follow Orca’s own flow)',
    createdSending: 'Node added — the create card is being sent in the background (its chat opens when it lands)',
    createdViaBot: (b) => `Create card sent through “${b}”’s chat — open it and press Create bot`,
    createdChatOpened: (b) => `Opened the chat of "{b}" — press Create bot on the card to finish`,
    wtCreated: 'Task node created',
    edgeAdded: 'Edge added',
    edgeBlocked: 'Edge refused',
    groupSaved: 'Flow saved',
    resolved: 'Handled',
    offlineWarn: 'Host offline: the node stays and is marked; it returns to its state on reconnect',
    needYou: 'Needs you',
    focusMissing: 'No workspace yet — accept the create card first',
    terminalReplyHint: 'Terminal agent: the canvas does not replace the terminal — reply in its workspace',
    helpKeys: [
      ['N', 'New node'],
      ['Right-click canvas', 'Menu: new Bot / Git task / box'],
      ['Left-drag on blank canvas', 'Marquee-select nodes'],
      ['Space+drag / middle-drag', 'Pan the canvas'],
      ['Right-click a selection', 'Menu: add to box / open / copy / font'],
      ['Double-click node', 'Expand / collapse content'],
      ['Drag node corner', 'Resize the node'],
      ['Delete', 'Delete selected manual edge'],
      ['Ctrl+A', 'Select all'],
      ['Enter', 'Open detail of selection'],
      ['Arrows', 'Move selection'],
      ['L', 'Auto layout'],
      ['Ctrl+Z / Ctrl+Y', 'Undo / redo'],
      ['Ctrl+F', 'Search'],
      ['F / double-click', 'Focus node'],
      ['Ctrl+0', 'Reset zoom'],
      ['⛶ / Ctrl+Shift+F', 'Canvas fullscreen (Esc exits)'],
      ['Esc', 'Clear selection / close'],
      ['?', 'This help'],
    ],
    stepCreate: 'Create a bot',
    stepLink: 'Wire dependencies',
    stepTodo: 'Handle the inbox',
    stepCreateBody: 'Right-click empty space or press “＋ New” to start a creation here.',
    stepLinkBody: 'Drag from a node’s right port to say whose output feeds whom.',
    stepTodoBody: 'The inbox lists items that need you; approve or reply right here.',
    createTitle: 'New node',
    kindBot: 'Bot task',
    kindWorktree: 'Git task (workspace)',
    kindProject: 'Project',
    kindChat: 'Group chat',
    fPath: 'Project path',
    chatNeedsDesktop: 'Create group chats in the Orca desktop app: plugins and the CLI have no permission to open one',
    kindChatHint: 'Drop a group-chat box onto the canvas: drag nodes in to group them',
    projectAdded: (p) => `Project added: ${p}`,
    updateFound: (v) => `New version ${v} available`,
    updateOpen: 'View update',
    updateLater: 'Later',
    fName: 'Name',
    fPurpose: 'One-line duty',
    fHost: 'Host',
    fAgent: 'Agent',
    fProject: 'Project',
    fAuth: 'Authorization',
    authDefault: 'Orca’s own confirmation (recommended)',
    localFirst: 'This machine',
    tplStepsHint: 'Dropping a template fills the inputs and adds an execution checklist.',
    flowImportHint: 'Paste the JSON produced by “Export flow”.',
    groupMembers: 'Members',
    dragTplHint: 'Drop it on the canvas, or press “Place in the middle”.',
    noNodesYet: 'No nodes yet',
    menuNewBot: 'New Bot task',
    menuNewWt: 'New Git task (workspace)',
    menuNewProjectFrame: 'New project box',
    menuNewGroupFrame: 'New group-chat box',
    frameNewTask: 'New task in this box',
    frameBroadcast: 'Broadcast to the box',
    frameRename: 'Rename box',
    frameAddProject: 'Bind / create project',
    frameJumpTasks: 'Open Orca tasks view',
    frameSelectMembers: 'Select nodes in box',
    frameDelete: 'Ungroup',
    chatTab: 'Chat',
    chatSend: 'Send',
    ok: 'OK',
    frameAddToProject: 'Add to a project box',
    frameAddToGroup: 'Add to a group-chat box',
    framePickTitle: 'Which box',
    framePickNone: 'No boxes yet — choose “New box and add”',
    frameNewProject: '＋ New project box and add',
    frameNewGroup: '＋ New group box and add',
    framePicked: (n, name) => `${n} nodes added to “${name}”`,
    chatSteer: 'Steer',
    chatSteerHint: 'Interject while it runs (--now), without waiting for the turn',
    chatAttach: 'Attach',
    chatAttachHint: 'Copy the file into the workspace and send its path (no upload API exists)',
    chatBack: 'Back to session',
    chatBackHint: 'Open this task in Orca',
    chatPathPlaceholder: 'or type a local file path and press Enter',
    chatPlaceholder: 'Message — Enter sends; Ctrl+Enter interjects while running',
    chatMe: 'Me',
    chatEmpty: 'No messages yet',
    chatSent: 'Sent',
    chatStarted: 'Session started — first message sent',
    chatPendingCard: 'This node is waiting for the Orca create-card confirmation; chat once the bot exists',
    pendingCardHint: 'The create card sits in the proxying bot’s chat — click Create bot there. Orca only lets you accept the card yourself; the canvas can’t click it for you',
    pendingCardClickIn: 'Opened the chat of “{bot}” — click Create bot on the card',
    goConfirm: 'Go confirm',
    gotIt: 'Got it',
    chatNoWorkspace: 'This bot is managed by Orca without a workspace; talk to it in its Orca bot chat',
    chatSteered: 'Interjected',
    chatUsage: (m, t) => `${m} messages · ~${t >= 1000 ? `${(t / 1000).toFixed(1)}k` : t} tokens`,
    chatUsageNone: 'Usage: this session is not in the history counts',
    chatReadonlyHint: 'Model/effort can be changed anytime (use Change model)',
    micUnavailable: 'Voice input: Orca does not expose this; use text messages',
    changeModel: 'Change model',
    changeModelHint: 'Bot: saved for later chats and automations; the running chat switches on its next turn. Plain agent: relaunched with the new model.',
    fontSize: 'Font size',
    fontSizeHint: 'Adjust chat text size',
    botSource: 'Bot source',
    pickExisting: 'Pick an existing bot',
    pickNew: 'Create a brand-new bot',
    pickBot: 'Pick an existing bot',
    noBotsYet: '(nothing to attach)',
    botAdopted: (b) => `Brought "${b}" into the canvas`,
    bindFilterUnbound: 'Unbound (attachable)',
    bindFilterBound: 'Bound (on canvas)',
    bindGroupBots: 'Bots',
    bindGroupSessions: 'Sessions',
    bindNoneUnbound: '(nothing unbound — every Orca item is already attached)',
    bindNoneBound: '(nothing bound yet)',
    boundTag: '· on canvas',
    unbindMenu: 'Unbind from canvas (keep in Orca)',
    unbindDone: (n) => `Unbound “${n}” — untouched in Orca`,
    menuPurge: 'Delete permanently (with Orca task)',
    purgeConfirmTitle: (n) => `Permanently delete “${n}”?`,
    purgeConfirmBody: 'This really deletes the Orca task (a worktree is removed together with its worktree — unrecoverable). Use “Remove” to only hide it from the canvas, or “Unbind” to keep the Orca session.',
    purgeOk: 'Delete permanently',
    purgeDone: (n) => `“${n}” and its Orca task were deleted`,
    chatFullscreen: 'Fullscreen',
    chatFullscreenExit: 'Exit fullscreen',
    chatFullscreenHint: 'Grow this chat to 70%+ of the screen',
    fModel: 'Model',
    fEffort: 'Reasoning effort',
    effortDefault: '',
    modelDefault: '',
    modelChanged: 'Model setting saved',
    menuAutoLayout: 'Auto layout',
    menuFit: 'Fit view',
    menuRoutingPcb: 'Edges: PCB orthogonal',
    menuRoutingBezier: 'Edges: bezier curves',
    menuOpenDetail: 'Open details',
    menuFocus: 'Open in Orca',
    menuCopy: 'Duplicate node',
    menuExpand: 'Expand content',
    menuCollapse: 'Collapse content',
    menuFontUp: 'Increase font',
    menuFontDown: 'Decrease font',
    menuEditNote: 'Edit node content',
    menuDelete: 'Delete node',
    menuHide: 'Remove from canvas (keep task)',
    menuShowHidden: 'Show removed nodes',
    menuEdgeLabel: 'Edit edge content',
    menuEdgeDelete: 'Delete edge',
    hideConfirm: (name) => `“${name}” leaves the canvas only; the task keeps running in Orca. Restore it via right-click → Show removed nodes.`,
    edgeLabelTitle: 'What does this edge carry',
    edgeLabelHint: 'Describe what the upstream hands to the downstream (required, shown on the edge)',
    edgeNoLabel: 'no description',
    noteTitle: 'Node content',
    noteHint: 'Shown centered while the node is expanded; collapsed shows only the title.',
    stepsEdit: 'Checklist',
    stepsEditHint: 'The progress bar counts only these ticks (no ticks, no bar).',
    addStep: 'Add step',
    stepText: 'Step text',
    progressLabel: (a, b) => `Progress ${a}/${b}`,
    newTemplate: 'New template',
    tplMenuUse: 'Use this template',
    tplMenuPlace: 'Place on canvas center',
    tplMenuDuplicate: 'Duplicate template',
    tplDuplicated: (name) => `Duplicated as “${name}”`,
    tplName: 'Template name',
    tplPurpose: 'Purpose',
    tplSteps: 'Steps (one per line)',
    tplSaved: 'Template saved',
    tplDeleteConfirm: (name) => `Delete template “${name}”?`,
    tplDelete: 'Delete template',
    tplDeleteModeTitle: (name) => `Delete “${name}” — how?`,
    tplDeleteCanvasOnly: 'Template only (keep bound nodes, group chats, projects)',
    tplDeleteWithNodes: 'Also delete bound nodes (Orca deletes the worktrees — irreversible)',
    tplDeleteBuiltinNote: 'Built-in templates are hidden, never lost — restore them at the bottom of the list.',
    tplRestoreBuiltins: (n) => `↺ Restore deleted built-ins (${n})`,
    tplRestored: 'Built-in templates restored',
    matchCount: (n) => `${n} matched`,
    todoCountLabel: (n) => `${n}`,
    selectedCount: (n) => `${n} selected`,
  },
}

export const view = {
  lang: (navigator.language || 'zh').toLowerCase().startsWith('zh') ? 'zh' : 'en',
  // Orca's own UI language wins when the frame can read it (doc §7 语言接入现有机制).
  t(key, ...args) {
    const table = STRINGS[this.lang] || STRINGS.zh
    const value = table[key] ?? STRINGS.zh[key]
    return typeof value === 'function' ? value(...args) : value
  },
  stateLabel(state) {
    const meta = STATES[state] || STATES.idle
    return this.lang === 'zh' ? meta.zh : meta.en
  },
}

// ---- live state ----
export const live = {
  nodes: new Map(),
  order: [],
  edges: [],
  todos: [],
  groups: [],
  hosts: [],
  agents: [],
  projects: [],
  warnings: [],
  layout: new Map(), // id -> {x,y}
  views: {}, // id -> {w,h,font,expanded}：尺寸/字号/展开（需求 4、5）
  routing: 'pcb', // 'pcb' 直角走线 | 'bezier' 曲线（需求 3）
  hidden: [], // 仅从画布移除的节点 id（任务仍在 Orca）
  frames: [], // 项目/群聊大框：{id,kind,name,x,y,w,h,project,members}
  audit: [],
  templates: [],
  hiddenBuiltins: [], // 被删除的内置模板（可恢复）
  generatedAt: 0,
}

// 节点尺寸/字号：全局默认 + 每节点覆盖；展开高度随内容在 drawNode 里再算。
export const MIN_W = 150
export const MIN_H = 64
export const MAX_W = 900
export const MAX_H = 1200

/** Effective box of a node: per-node view override, else the default card size. */
export function nodeSize(node) {
  const v = live.views[node.id]
  return {
    w: v?.w ?? NODE_W,
    h: v?.h ?? NODE_H,
    font: v?.font ?? 1,
    expanded: Boolean(v?.expanded),
  }
}

/** Checklist ticks are the only progress source (choice C): no list → no bar. */
export function nodeProgress(node) {
  const steps = node.steps
  if (!Array.isArray(steps) || steps.length === 0) return null
  const done = steps.filter((s) => s.done).length
  return { done, total: steps.length, pct: Math.round((done / steps.length) * 100) }
}

export const cam = { x: 0, y: 0, scale: 1 }
export const sel = { nodes: new Set(), edges: new Set(), todos: new Set(), frames: new Set() }
export const ui = { drawer: null, modal: null, linkFrom: null, pointer: { x: 0, y: 0 }, dragging: false, booted: false, reduceMotion: false, viewDirty: new Set(), frameDrag: null, frameHover: null, snapFrame: null, space: false }

/** This frame's board: read from the .agentcanvas file content by the editor frame (each
 *  template is its own isolated board), 'main' when there is no document (sidebar panel). */
export const board = { id: 'main' }

let framesTimer
/** Persist 项目/群聊 boxes plus the panel's geometric membership, debounced like layout edits. */
export function persistFrames() {
  clearTimeout(framesTimer)
  framesTimer = setTimeout(() => {
    const members = live._frameMembers ?? {}
    for (const f of live.frames) void ask('frame.save', { frame: { ...f, members: members[f.id] ?? f.members ?? [] } })
  }, 400)
}

const viewTimers = new Map()
/** Persist one node's view state (size/font/expand), debounced per node like layout edits. */
export function persistView(nodeId, patch) {
  const cur = live.views[nodeId] ?? {}
  live.views[nodeId] = { ...cur, ...patch }
  ui.viewDirty.add(nodeId) // the panel's own edits win over the worker echo until reload
  clearTimeout(viewTimers.get(nodeId))
  viewTimers.set(
    nodeId,
    setTimeout(() => {
      viewTimers.delete(nodeId)
      void ask('canvas.view', { nodeId, view: live.views[nodeId] })
    }, 350)
  )
}

// ---- worker round-trips ----
/** Requests that already carry a boardId of their own (the board switch itself). */
const SELF_BOARD = new Set(['canvas.openBoard'])

export async function ask(name, input) {
  let payload = input && !SELF_BOARD.has(name) ? { ...input, boardId: board.id } : input
  if (payload && typeof payload === 'object') {
    for (const key of Object.keys(payload)) if (payload[key] === undefined) delete payload[key]
  }
  try {
    return await orca.plugin.request(name, payload)
  } catch (error) {
    const code = error && error.code ? error.code : 'action_failed'
    toast(`${name} 失败：${code}${error.message ? ` — ${error.message}` : ''}`, true)
    return null
  }
}

let toastTimer
export function toast(text, isErr) {
  const el = document.getElementById('toast')
  el.textContent = text
  el.classList.toggle('err', Boolean(isErr))
  el.classList.add('show')
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => el.classList.remove('show'), isErr ? 5200 : 2600)
}

// Reading computed styles per draw call would thrash layout; cache and refresh on `theme`.
const cssCache = new Map()
export function cssVar(name) {
  let value = cssCache.get(name)
  if (value === undefined) {
    value = getComputedStyle(document.documentElement).getPropertyValue(name).trim()
    cssCache.set(name, value)
  }
  return value
}
export function clearCssCache() {
  cssCache.clear()
}

// ---- history (doc §5: every edit undoable/redoable) ----
const undoStack = []
const redoStack = []

export function snapshotEdits() {
  return {
    layout: Object.fromEntries(live.layout),
    edges: live.edges.filter((e) => !e.builtin).map((e) => ({ ...e })),
    groups: live.groups.map((g) => ({ ...g, members: [...g.members] })),
    // 排布会同时改大框位置/尺寸，undo 必须一起回退，否则节点回去了框还留在新位置。
    frames: live.frames.map((f) => ({ ...f })),
  }
}

export function pushHistory() {
  undoStack.push(snapshotEdits())
  if (undoStack.length > 60) undoStack.shift()
  redoStack.length = 0
  refreshHistoryButtons()
}

function applyEdits(snap) {
  live.layout = new Map(Object.entries(snap.layout))
  live.edges = [...live.edges.filter((e) => e.builtin), ...snap.edges.map((e) => ({ ...e }))]
  live.groups = snap.groups.map((g) => ({ ...g, members: [...g.members] }))
  // 只回退大框的几何（位置/尺寸）：框的增删有自己的流程，不该被一次排布的 undo 复活或吞掉。
  // Older history entries (before frames were tracked) keep the current frames untouched.
  if (snap.frames) {
    for (const sf of snap.frames) {
      const cur = live.frames.find((f) => f.id === sf.id)
      if (cur) Object.assign(cur, { x: sf.x, y: sf.y, w: sf.w, h: sf.h })
    }
  }
  persistEdits()
  persistFrames()
  window.dispatchEvent(new Event('canvas:changed'))
}

export function undo() {
  const current = snapshotEdits()
  const prev = undoStack.pop()
  if (!prev) return false
  redoStack.push(current)
  applyEdits(prev)
  refreshHistoryButtons()
  return true
}

export function redo() {
  const current = snapshotEdits()
  const next = redoStack.pop()
  if (!next) return false
  undoStack.push(current)
  applyEdits(next)
  refreshHistoryButtons()
  return true
}

function refreshHistoryButtons() {
  const u = document.getElementById('btnUndo')
  const r = document.getElementById('btnRedo')
  if (u) u.disabled = undoStack.length === 0
  if (r) r.disabled = redoStack.length === 0
}

let persistTimer
export function persistEdits() {
  clearTimeout(persistTimer)
  persistTimer = setTimeout(() => {
    void ask('canvas.patch', {
      layout: Object.fromEntries(live.layout),
      edges: live.edges.filter((e) => !e.builtin),
      groups: live.groups,
    })
  }, 600)
}

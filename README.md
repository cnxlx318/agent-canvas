# 无限画布（agent-canvas）

Orca 插件：把 Bot / 工作区任务铺在一张无限画布上——节点是任务实例，连线是依赖与上下文流向，
待办是"此刻需要这个人处理"的事项。画布是 Orca 真实数据的观察与操作窗口，不是第二套台账：
所有创建、审批、回复、连线、编辑都落到 Orca 既有的 Bot / 工作区 / 编排 / 自动化接口上。

- 插件标识：`cnxlx318.agent-canvas`（市场安装）；本地开发目录加载时为 `local.agent-canvas`
- 安装：Orca → Settings → Plugins → Add plugin → From a Git URL…，填
  `https://github.com/cnxlx318/agent-canvas#v0.1.0`。社区目录每 30 分钟同步一次带
  `orca-plugin` 主题的仓库，列出后可直接在插件市场里搜「无限画布」
- 开发加载：`orca plugin dev load .`，再按提示批准内容指纹
- 执行方式：`trusted-worker`（worker 在桌面端以当前用户身份运行，经 `orca` CLI + Host API 读写真实数据）
- 面板：HTML `<canvas>` 面板（`panel/index.html`），隐藏时保留（`whenHidden: keep`）

## 目录结构

```
orca-plugin.json     清单（能力、面板、命令、快捷键、状态栏、设置）
src/
  states.ts          七种节点状态的唯一定义（图标/颜色/中英文案）
  model.ts           数据模型（节点/边/待办/分组/模板/快照）
  scene.ts           快照 → 画布场景的映射与连线校验（成环检测）
  cli.ts             orca CLI 封装（候选路径探测 + {ok,result,error} 解析）
  worker.ts          事件驱动的聚合刷新、全部变更操作、审计
  protocol.ts        面板 ↔ worker 的请求/事件类型
  worker.test.ts     基于 mock host 的 worker 行为测试
panel/               零构建的原生 ES 模块面板（state/render/ui/app + css）
```

## 状态规则（全局统一，doc §6）

| 状态 | 含义 | 图标 |
| --- | --- | --- |
| 空闲 idle | 已创建、无运行中任务 | ○ |
| 运行中 running | 至少一个 agent 在工作 | ▶ |
| 等待外部 waiting | 等外部事件/依赖，无需人 | ◷ |
| 需要你处理 attention | 有门禁/提问/阻塞等人 | ⚠ |
| 失败 failed | 明确失败或异常退出 | ✕ |
| 已完成 done | 任务成功收尾 | ✓ |
| 失联 offline | 所在机器断连 | ⌷（斜纹，永不移除） |

所有状态同时以 图标 + 文字 + 颜色 三重编码（不只靠颜色）；失联节点保留并画斜纹底。

## 数据来源（全部实时，不缓存成第二套账）

- `orca worktree ps --json` — 工作区/任务节点、agent 状态、父子依赖、PR/Issue 链接
- `orca bot list --json` — Bot 目录（无工作区的 Bot 也是节点）
- `orca host list --json` — 机器连接状态（决定"失联"）
- `orca automations list --json` — 触发方式与下一次唤醒时间
- `orca orchestration run-list` + `gate-list` — 待人工决策的门禁
- Host API 事件（`agent.status.changed` / `workspace.created` / `workspace.removed`）驱动 700ms
  防抖重聚合；面板只有一个 45 秒兜底心跳，无高频轮询。

## 功能对照需求文档

### P0（全部实现）

| # | 需求 | 实现位置 |
| --- | --- | --- |
| 1 | 平移/缩放/框选/小地图/位置持久化 | `render.js`（滚轮以光标为锚缩放、中键/空格平移、Marquee 框选、小地图拖拽视口）；位置经 `canvas.layout` 存 worker 存储，重启还原 |
| 2 | 七态可视化 + 进度 + 最近概要 | 状态角标（图标+色）、LOD 分级文字、`lastAssistantMessage` 概要；待办数角标 |
| 3 | 节点详情（职责/机器/Agent/日志/产物） | 右栏抽屉：名称/职责（Bot 读 SOUL.md）、host、agent、`terminal.read` 日志尾部、PR/Issue 链接 |
| 4 | 待办就地批准/拒绝/回复 + 批量 | 左侧收件箱：门禁走 `orca orchestration gate-resolve`；agent 提问走 `orca agent send`（仅会话型 agent，终端型明确拒绝并指引去工作区）；批量通过/拒绝 |
| 5 | 视口外提醒标记 | 边缘三角标记（attention 橙 / failed 红 / offline 灰纹），点击 `flyTo` 定位 |
| 6 | 依赖连线：方向 + 类型 + 点击详情 | orchestration（父子）/ manual（手动画）/ flow 分组；箭头与流向动画；点击边看类型与说明 |
| 7 | 状态/机器/Agent 过滤 + 搜索定位 | 顶栏三个过滤下拉 + 搜索框（名称/职责），Enter 定位到首个匹配并选中 |

### P1（全部实现）

| # | 需求 | 实现位置 |
| --- | --- | --- |
| 8 | 画布内创建 Bot | 空白处右键/`N`：Git 任务直接 `orca worktree create`（选项目/机器/Agent）；**「创建全新 Bot」不填任何字段，点了就拉起 Orca 官方「新建 bot」窗口**（宿主没有任何建 Bot 接口，官方窗口是唯一创建入口；全程不抢焦点、不动鼠标，见「已知限制」）——名字、职责、机器、智能体和最后的「创建」全归官方窗口，你点完创建，Bot 自动出现在你点的位置；表单里剩下的只有「接入画布」（把 Orca 里已有的 Bot/会话拉到画布上，不新建、不改它）；只有"复制节点"这类带名字的创建才在画布上填名称+职责并预填进官方窗口；"项目"分段走 `orca repo add --path` 直接登记现有目录；"群聊"分段就地建群聊大框——Orca 拒绝任何非桌面端入口建群 |
| 9 | 模板拖入即用 | 模板面板（内置 + 自定义），拖到画布批量生成节点并自动带出执行步骤清单（可勾选，进度持久化）；流程模板缺失的成员走官方窗口逐个确认 |
| 10 | 职责/记忆可编辑 + diff + 撤销 | 抽屉内编辑 `SOUL.md` / `MEMORY.md`，保存前显示逐行 diff，写入走 `node.bot.file`，画布内编辑（位置/连线/分组）全部可撤销重做 |
| 11 | 连线可编辑 + 兼容性校验 | 端口拖拽建线、边删除（Delete）；worker 校验：不允许自环、端点缺失、反向重复；**成环拒绝并给出可读原因与替代做法**（doc §6） |
| 12 | 触发可视化 | 节点上显示"下一次唤醒"时间与触发名；host 不可用时节点转失联并提示 |
| 13 | 失败处置 | 失败节点显示原因概要，抽屉内"重跑本节点/重跑下游"（`agent.launch`） |
| 14 | 流程分组复用 | 框选存为分组；分组可命名、导出 JSON、导入再放入画布（自动错位避免叠放） |

### P2（本轮未做，见"未实现项"）

### 体验（doc §5）

- 视觉全部取 `--orca-*` 主题变量（暗/亮随宿主，无需自行切换）
- Bot 节点左上角显示官方吉祥物头像（Orca bot.json 的 `mascot:<KEY>`，与 Orca 自己选的头像
  实时同步：worker 扫 `~/.orca/bots` 各 bot.json，30 秒内跟上改动；图优先用 Orca 安装目录的
  原图、打包快照兜底；没选吉祥物的 Bot 显示单色圆点占位）
- LOD：`scale<0.55` 只见色块与名称；`0.55-0.85` 加状态图标与徽标；`>0.85` 显示概要/链接/快捷按钮
- 撤销/重做（`Ctrl+Z` / `Ctrl+Y`）覆盖移动、连线、分组、模板落布
- `prefers-reduced-motion`：关闭全部过渡与流光动画
- 全局快捷键：`Ctrl+Alt+J` 刷新画布、`Ctrl+Alt+F` 打开整页画布（Orca 设置里的快捷键面板可改）。
- 状态栏常驻入口：左下角「六边形+跳转角」按钮，按一下 = 打开整页画布（等同 `Ctrl+Alt+F`，
  由 Orca 官方 `statusBarItems.command` 驱动，任何安装方式都有）。
  两把键都刻意避开 Orca 内置键位：`Ctrl+Alt+C` 在 Windows/macOS 是内置「Copy Context」，实测按它
  只会触发内置命令，所以刷新键换成了未占用的 `Ctrl+Alt+J`；`Ctrl+Alt+F` 只在 macOS 用于 Replace，
  Windows/Linux 上归本插件。
- 画布内快捷键：`N` 新建、`Delete` 删除选中连线、`Ctrl+A` 全选、`Enter` 聚焦详情、`L` 自动排布、
  `方向键` 就近选择、`Esc` 逐级取消、`F1/?` 帮助（帮助弹层内可查全表）
- 首次进入（0 节点）显示三步引导：创建 Bot → 建立依赖 → 处理待办
- 键盘可达：画布 `role="application"`，方向键选节点、Enter 开抽屉，所有控件有 aria-label

### 全屏（专项要求）

实测结论（本机 Orca 1.4.321）：**插件面板无法独占屏幕**。Orca 主进程在 `will-attach-webview`
里给插件分区的 guest 强制注入 `disableHtmlFullscreenWindowResize: true`，并会在 Escape 时对
guest 执行 `document.exitFullscreen()`——这是有意设计，插件帧拿不到整块屏幕。

因此 `⛶`（或 `Ctrl+Shift+F`）的行为是**先试、实测、再说实话**：

1. **收起 Orca 自己的左侧栏**——用宿主官方通道 `commands.run('sidebar.left.toggle')`
   （截图里圈红的那一块）。worker 记录自己切换了什么，退出时原样还原；面板被隐藏/关闭、
   插件被卸载（`deactivate`）时也会还原，绝不把 Orca 的侧栏留在收起状态。
2. 面板内部进入"画布全屏"：工具栏与顶栏让位，画布铺满整个面板，右上角浮动退出条
   （☰ 唤出待办 / ✕ 或 `Esc` 退出并还原侧栏）。
3. 再试一次真正的 `requestFullscreen()`，350ms 后**实测面板尺寸是否真的变大**：
   变大了才保持真全屏；被拒绝或没变大就退出那个假的全屏状态，toast 说明
   "Orca 不让插件面板独占屏幕：已收起左侧栏并把画布铺满面板"。

绝不伪造全屏：只在尺寸真的变了才声称进入了真全屏。插件帧被注入
`disableHtmlFullscreenWindowResize=true`（`browser-guest-web-preferences` chunk），帧内
`requestFullscreen()` 会抛 `Permissions check failed`；而**窗口本身**的全屏是 Orca 主进程的能力
（窗口菜单 role `togglefullscreen`，Windows 默认 accelerator 为 F11，菜单栏 `autoHideMenuBar`，
按 Alt 可唤出）。所以真全屏走 Orca 自己的菜单/F11，面板故意不抢这个键。
`⤢` 是独立的"面板最大化"（填满所在视图）。

## 整页画布：官方 custom editor（推荐）与导航栏入口

画布有两种挂载方式，功能完全相同（同一份 `panel/index.html`、同一个 worker 通道、同一份数据）：

| 方式 | 怎么打开 | 宽度 |
| --- | --- | --- |
| **整页画布**（默认，自动） | 打开右侧栏的插件面板即自动转为整页标签（无需手动点按钮）；也可用 `Ctrl+Alt+F`、状态栏「⬡↗」、命令面板「无限画布：在编辑区打开整页画布」，或双击 `.agentcanvas` 文件 | 主编辑区全宽 |
| 右侧栏面板 | 导航栏「插件」页唤出的插件面板（首次打开会自动跳整页，见上） | 侧栏宽度 |

一键那三个入口都走同一条官方链路：worker 在当前工作区根写一个 `canvas.agentcanvas`（已存在就不重写），
再调宿主 `editor.open` 把它开成编辑器标签——`.agentcanvas` 被本插件的 custom editor 认领，所以
**开这个文件就是整页画布**，不需要改 Orca 的包。`editor.open` 的 `path` 由 Orca 校验为"工作区内相对
路径"（绝对路径、`..`、盘符都会被拒），所以文件固定写在根目录、只送文件名。

`.agentcanvas` 是空壳 JSON（`kind: orca-agent-canvas-board`），只负责"开一个整页画布标签"：
节点、布局、连线仍由 worker 从 Orca 真实数据构建、存进插件自己的 storage，因此**两个入口看到的是
同一张画布**，文件可以随项目仓库提交、多人共用同一个入口。

导航栏那个一键按钮仍然需要 `canvas-installer`：`contributes` 是 `.strict()` schema，可声明项只有
（Orca 官方文档 `plugin-manifest.md` 确认；官方 PR #75151 的 `orca-pages.json` 方案尚未合并）
`panels / commands / keybindings / statusBarItems / settings / events / hooks / customEditors /
fonts / newFiles / vmRecipes / mcpServers / themes…`，**没有导航栏目的地**；导航栏本身是 Orca
渲染包内的封闭枚举（`workspaces/activity/tasks/automations/artifacts/skills/plugins/mobile/
customize/more/…`），可见性、设置键、点击动作三张表都写死在包里。宿主动作表（`commands.run`，
13 个动作）里也没有整窗全屏或把面板弹成独立窗口的动作——`popout` 只服务实验性的 Agent 看板。
所以导航栏按钮只能改 Orca 自己的包（需退出 Orca 后运行，卸载即反向改名；Orca 自更新会覆盖）。

清单还声明了 `newFiles`（`新建无限画布看板`）：本机实测宿主侧 `readNewFileTemplate` 能取到我们的模板
内容、`getInstalledManifest` 回显完整。它出现在 Orca 哪个「+ 新建」入口未逐一截图确认（Bots 旁的那个
「+」菜单里没有，它属于项目/资源管理器视图）。日常用上面三个一键入口即可，不依赖这一项。

验证（本机全部实测）：
- 一键整页：面板点「⬡↗ 整页」→ 无报错 → 工作区根出现 `canvas.agentcanvas` → 编辑区出现同名标签与
  插件帧（1249×938），帧内 `requestAnimationFrame` 正常、画布 29481 个非空像素（真绘制出节点）。
  第二次按不再重写文件（`created:false`），只重开标签。
- 状态栏入口（0.1.8）：真实点击左下状态栏「⬡↗」→ worker 在工作区根建 `canvas.agentcanvas` 并
  `editor.open`，命令返回"已在编辑区打开整页画布"。
- 导航栏入口（canvas-installer 补丁版）：真实点击导航栏「无限画布」→ 整窗挂载画布帧（1872×970）；
  图标是六边形节点板 SVG（path `M12 2 L20.6 7…`），与「插件」拼图图标不再相同。
  同一份 path 也是右侧活动栏的面板图标（manifest `panels[0].icon` 内联 SVG，Orca 直接绘制）。
- 命令入口走宿主真实通道 `window.api.plugins.invokeCommand`：返回"已在编辑区打开整页画布，并新建
  入口文件 canvas.agentcanvas"，工作区根确实出现该文件、编辑区出现整页标签（1249×938、30347 个
  非空像素）。快捷键由 Orca 注册（`plugins.list` 回显 `when: global`，`keybindings.get()` 无冲突
  诊断）；按键本身只在真键盘下生效，CDP 合成按键进不到宿主全局键位层，未据此声称已验证。
- `canvas.chrome` 经 `orca plugin dev request` 触发隐藏/还原均 `ok:true`；对隐藏前后的
  窗口截图做像素带对比，x=48..608 变化、画布内容整体左移约 250px——左侧栏确实消失。
- 面板自检走真实按钮路径：`requestFullscreen` 抛出 `Permissions check failed` 后画布尺寸
  909×888 → 1159×932（backing store 同步为 1159×932，退出条可见），退出后恢复 909×888。
- 整块屏幕的最后一段路是 Orca 的硬限制（上面两条注入），任何插件都绕不过；
  要"任务栏+标题栏都没了"的效果，按 F11 让 Orca 窗口自身全屏即可，画布全屏照常工作。

## 六项交互升级（第二轮需求）

| # | 需求 | 实现 |
| --- | --- | --- |
| 1 | 右键空白处弹菜单，不再直接开创建框 | `#ctxmenu`（`role="menu"`）：新建 Bot 任务 / 新建 Git 任务 / 新建空节点 / 自动排布 / 适应视图 / 走线模式切换 / 显示已移除节点。创建动作从菜单进入，位置就是右键处 |
| 2 | 右键节点弹菜单 | 打开详情 / 在 Orca 中打开（无工作区时禁用并给出原因）/ 展开·收起内容 / 编辑节点内容 / 字号放大·缩小 / 复制节点 / 克隆空节点 / 删除（草稿=真删；真实任务=仅从画布移除并提示可还原，绝不在画布偷删 Orca 数据）|
| 3 | 连线更快 + PCB 走线 + 落空白建节点 | 端口命中半径 14→18px；`edgeRoute()` 单一走线模块同时供绘制/命中/拖拽预览——PCB=直角折线（8px 圆角，H→V→H 走中间通道），bezier=原曲线，右键菜单一键切换且持久化（`canvas.routing`）；连线松手落在空白 → 菜单"在这里创建节点并连线" |
| 4 | 中文详情、自由大小、进度条、字号 | worker 端 `zhDetail()` 用真实字段拼中文状态句（状态/Agent/机器/待办/终端/产物/下次唤醒），用户的"节点内容"覆盖它；右下角拖拽手柄自由改宽高（`canvas.view` 持久化）；菜单"字号放大/缩小"按节点存倍率；**进度条=执行清单完成度（选择 C）**：长度=已勾步骤/全部步骤，勾满即 100%，没有清单就不画，绝不伪造进度 |
| 5 | 连线内容必填可编辑；节点收起=标题，展开=居中内容 | 建线成功立刻弹"这条连线要传递什么"（必填，`canvas.edgeLabel` 拒空）；未写内容的手动连线在画布上标"未说明"橙框提示；边详情/右键菜单随时可改；双击节点就地展开/收起，展开后内容居中显示并自动加高 |
| 6 | 模板可新建、删除、复用 | 模板面板"＋ 新建模板"（名称/用途/步骤清单），本人模板带 ✎/✕；worker `canvas.templateSave`/`canvas.templateDelete` 持久化，内置模板拒绝删除；用户模板的清单会随新建节点带出，之后驱动进度条 |

实现要点：
- 视图状态（大小/字号/展开）与内容、清单分开存储、分别防抖持久化；拖拽/缩放进行中不会被 worker 回声覆盖。
- 全部新请求在 `src/protocol.ts` 声明；worker 端 CRUD 均有测试（草稿增删、边标签必填、清单持久化、模板增删）。

## 更新渠道

设置项 `updateChannel`（默认「稳定」）决定画布顶部是否提示新版：

| 渠道 | 依据 |
| --- | --- |
| 稳定（stable） | 只提示与当前版本**同主版同次版**的补丁版（如 0.1.2 → 0.1.3） |
| 体验（beta） | 提示**同主版**的任意更新（0.1.x → 0.2.0） |
| 关闭（off） | 不检查、不提示 |

- 版本来源：本插件清单的 `version` ↔ 仓库 `repository` 对应的 GitHub **tag**（社区目录也按 tag 收录，最新 `vX.Y.Z` 即最新版）。启动时查一次，之后随心跳约 30 分钟一次；点「⟳ 刷新」可强制检查。
- 提示可「以后再说」，被忽略的那个版本不再提示，直到出现更新的版本。
- **插件只汇报、不安装**：横幅给出 `orca plugin update cnxlx318.agent-canvas` 与发布页链接，实际更新由 Orca 完成。检查用的能力全部在既有批准清单内（trusted-worker 的主机访问），因此加这个功能不会要求重新批准。

发布新版（同步到市场端）：改代码 → `orca-plugin.json` 递增 `version` → 提交 → `git tag vX.Y.Z && git push origin vX.Y.Z`；社区目录索引器每 30 分钟同步一次，之后 `orca plugin update` 就能取到。

## 如何验证（照着做）

```bash
cd <插件目录>
npx -y -p typescript@5.6 tsc -p .          # 类型检查，应无输出退出 0
orca plugin test . --json                   # worker 测试：42 pass
orca plugin validate . --json               # 清单校验：valid true
orca plugin check . --json                  # 装载检查：errors []
```

加载与肉眼验证（首次需要审批指纹；改动同目录代码后不再询问）：

```bash
orca plugin dev watch . --check --shot ./.orca/shots --json
# 首次会返回 approval_required；确认后：
orca plugin dev watch . --check --json --approve <指纹>
orca plugin open local.agent-canvas --panel canvas
orca plugin shot local.agent-canvas --panel canvas --out ./shot.png
```

画布内的手工验收路径（对应文档 §8）：

1. 打开画布 → 节点与 `orca worktree ps` 的列表一一对应（状态、机器、Agent）。
2. 起一个会提问的任务 → 节点 1s 内出现 ⚠ 角标与待办；滚出视野后边缘出现橙色标记，点击跳回；
   在收件箱点"通过/拒绝/回复"后状态即时更新。
3. 空白处 `N` 建 Git 任务（选项目）→ 节点落在点击处，`orca worktree ps` 里能查到同一实体。
4. 拖一个模板进画布 → 成组节点 + 可勾选步骤清单出现。
5. 把下游连回上游 → 被拒绝并弹出可读原因（循环依赖）。
6. 断开一台 SSH 机器 → 其上节点变灰加斜纹"失联"，不消失；重连后恢复。
7. 画布上的动作都在 worker 审计里（抽屉底部"操作记录"），并落 Orca 自身 CLI 记录。

## 已知限制与未实现项

- **Bot 创建必过官方窗口，但全程在后台**：宿主没有任何建 Bot 的编程接口——`HostMethods`、
  `commands.run` 白名单、深链、CLI 四条通道逐一实测全无，CLI 原文甚至写着 "A bot can't create a
  bot"，`bot create --offer` 又硬要 bot 会话身份（`callerSessionId`），插件进程拿不到。唯一通道是
  Orca 自身的无障碍树自动化（`orca computer`）：worker 展开侧边栏 Bots 的 ＋（控件自带的 Expand
  辅助动作）→ 点菜单项「新建 bot」，然后**停手**——「创建」必须由人在官方窗口里亲手按（画布绝不
  代点，也不碰那个会连带触发"关闭窗口？"的关闭钮）。**「创建全新 Bot」到此为止**；带名字的创建
  （复制节点/模板/流程成员）再补两次 `set-value` 预填名称与职责。**权责：画布只负责"把官方窗口
  拉出来"，名字/职责/机器/智能体/创建全归官方窗口**，所以表单里既不填名称也不填机器，一个字段
  都不让你填第二遍。整条链只用控件的 Invoke/Value 模式，
  **绝不带 `--restore-window`、绝不用 `type-text`**——那两个才会把 Orca 拉到前台并接管鼠标键盘
  （实测：不带它们时 Orca 在后台甚至窗口在屏幕外都能开窗口、填值，鼠标一下不碰）。窗口里点创建后
  画布怎么知道是哪只：开窗那一刻记下 `bot list` 基线，名单外新出现的那只就是刚建的，于是兑现预置
  的落点/绑定/连线/清单，节点出现在你点「新建」的位置；30 分钟没创建=放弃，预置与连线一并忘掉。
  自动化不可用时（无 CLI / 侧边栏折叠 / 已开着一个新建窗口）返回可读原因并给出手动入口。
  **能不能不展开菜单、"背地里"直接点「新建 bot」？——不能**：菜单项在菜单没展开前根本不在
  无障碍树里（实测：收起时树里只有那个 ＋ 钮，`菜单项 新建 bot` 只在 Expand 之后出现，Escape
  之后又消失），没有可点的东西；Orca 的 462 条命令与快捷键表里也没有任何"新建 bot"命令
  （`keybindings.group.bots` 只有 botItemNext/Previous/Back），没有深链、没有 RPC。所以那次
  Expand 是省不掉的门。真正的大头是**首屏取树**（实测 2.5–5.0s 随界面负载波动；`--query`、
  `--max-elements`、`--window-index` 都省不掉，因为耗时在 UIA 遍历而不在返回文本）。画布对此
  做了三层提速：
  1. **开卡预热**——新建卡一打开就在后台读一次树把 ＋ 索引存好（只读、不碰任何控件），你挑选项
     的几秒它早读完了；点「创建全新 Bot」时**第一次就是热路**。
  2. **热路只花 0.27s 验身**——`--element-index` 定向读只回那个控件的子树（实测 0.25–0.32s），
     验明索引还指着 ＋ 就直接 Expand → 点，整棵不读：实测 0.25+0.75+0.85 ≈ **1.8–2.2s**
     （连开合 4 轮全部命中），比冷路快 2.5~4s。
  3. **索引跨重启存活**——宿主侧的快照缓存在固定命名空间里、不随 worker 进程死（实测换一个
     CLI 进程 0.30s 仍命中），索引也写进插件存储，插件更新/重启后第一次开窗也不冷。
  索引过期（界面重排、侧边栏折叠、模态窗挡路）时验身读不回 ＋ 的标签，自动回退冷路重读一次树，
  **绝不拿没验过的索引点东西**；`No change` 增量缓存在聊天流下从不命中（实测连续 4 次全树都
  3.4s），指望不上。官方窗口里点「创建」后，画布每 2s 对一次 `bot list`（实测 0.13s/轮），
  **≤2s 内**把 Bot 落到你的点位上。
- **门禁→节点映射是启发式**：用门禁问题文本与工作区的任务名/会话名匹配；匹配不到的待办
  仍会完整出现在收件箱（nodeId 为空），只是不能跳转定位。
- **审批动作走 CLI**：门禁批准/拒绝经 `orca orchestration gate-resolve`，与 Orca 卡片同源；
  如果 Orca 未来给门禁加了更严格的确认 UI，画布会透传其错误信息而不是静默放行。
- **回复仅限会话型 agent**（有 `orcaSessionId` 的）；纯终端 agent 的回复在画布内明确拒绝并
  提示去对应工作区，避免往不存在的会话里发消息。
- 200 节点流畅度：按 LOD + 单 canvas 绘制实现，实测当前 24 节点无压力；200+ 场景未做过
  真机压测（可用"导入流程"批量造节点自测）。
- 用量视角（P2-16）、任务拆分自动可视化（P2-15）、共享/接力（P2-17）未做。
- 浅色主题自动跟随宿主，本轮截图环境窗口可见时拒绝强制换主题，未能留图（逻辑上无主题分支，
  全部走 `--orca-*` 变量）。

## §10 开放问题的回答

1. **上下文传递边界**：当前连线只表达"依赖与产物引用"（PR/Issue 链接、工作区父子），不搬运
   文件内容；这样天然规避大小与敏感内容问题。真要传内容，建议复用 Orca 的工作区机制而非画布自建通道。
2. **任务拆分成熟度**：只做展示与手动触发——父子工作区与编排运行记录如实呈现，不自动拆。
3. **移动端**：未做；若做建议只读 + 审批（收件箱是纯数据投影，成本低）。
4. **与列表视图关系**：建议并列视图。画布擅长依赖与全局态势，列表擅长密集检索；插件形态
   天然是并列的。
5. **多画布**：当前是单画布（全量 + 过滤）。分组已能承担"按需求圈一块"的需求；要做多画布，
   建议节点可属多个分组、视图 = 分组投影，而不是复制节点。

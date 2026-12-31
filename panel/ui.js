// 侧栏（待办/模板/分组）、节点详情抽屉、创建与导入对话框。
// 所有写操作都转发给 worker → Orca 原生能力；这里不保存任何业务数据（doc §0.5）。
/* global orca */
'use strict'
import { ask, board, cam, live, sel, STATES, toast, ui, view, pushHistory, persistEdits, nodeSize } from './state.js'
import { addEdge, draw, flyTo, toggleExpand } from './render.js'
import { iconUri } from './model-icons.js'
import { mascotAvatar } from './mascots.js'

const $ = (id) => document.getElementById(id)

function esc(text) {
  return String(text ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])
}

export function applyI18n() {
  document.documentElement.lang = view.lang === 'zh' ? 'zh' : 'en'
  $('brand').textContent = view.t('brand')
  $('search').placeholder = view.t('search')
  $('filterState').options[0].text = view.t('allStates')
  $('filterHost').options[0].text = view.t('allHosts')
  $('filterAgent').options[0].text = view.t('allAgents')
  $('btnUndo').title = `${view.t('undo')} Ctrl+Z`
  $('btnRedo').title = `${view.t('redo')} Ctrl+Y`
  $('btnLayout').title = `${view.t('autoLayout')} L`
  $('btnNew').textContent = `＋ ${view.t('create')}`
  $('btnRefresh').title = `${view.t('refresh')} F5`
  $('btnHelp').title = `${view.t('help')} ?`
  $('btnMax').title = view.t('maximize')
  const fullOn = document.getElementById('app')?.classList.contains('canvas-full')
  $('btnFull').title = view.t(fullOn ? 'exitFullscreen' : 'fullscreen')
  $('lblInbox').textContent = view.t('inbox')
  $('lblTemplates').textContent = view.t('templates')
  $('lblGroups').textContent = view.t('groups')
  $('btnBatch').textContent = view.t('batch')
  $('btnInboxAll').textContent = view.t('selectAllTodos')
  $('emptyTitle').textContent = view.t('emptyTitle')
  $('emptyStep1').innerHTML = `<b>${esc(view.t('stepCreate'))}</b>：${esc(view.t('stepCreateBody'))}`
  $('emptyStep2').innerHTML = `<b>${esc(view.t('stepLink'))}</b>：${esc(view.t('stepLinkBody'))}`
  $('emptyStep3').innerHTML = `<b>${esc(view.t('stepTodo'))}</b>：${esc(view.t('stepTodoBody'))}`
  $('emptyCreate').textContent = view.t('emptyCreate')
  const nbInput = $('nodebarInput')
  if (nbInput) {
    nbInput.placeholder = view.lang === 'zh' ? '给该 Agent 发消息…' : 'Message this agent…'
    $('nodebarSend').title = view.t('chatSend')
    $('nodebarOpen').title = view.t('chatTab')
  }
  renderInbox()
  renderTemplates()
  renderGroups()
  if (ui.drawer) openDrawer(ui.drawer)
}

// ---------- inbox (doc P0-4: handle todos in place, batch supported) ----------
export function renderInbox() {
  const box = $('inbox')
  const count = $('todoCount')
  box.innerHTML = ''
  const todos = live.todos
  count.textContent = String(todos.length)
  count.classList.toggle('hot', todos.length > 0)
  if (todos.length === 0) {
    const empty = document.createElement('div')
    empty.className = 'todo'
    empty.style.borderLeftColor = 'var(--orca-border)'
    empty.textContent = view.t('noTodos')
    box.append(empty)
    $('btnBatch').disabled = true
    return
  }
  for (const todo of todos) {
    const node = todo.nodeId ? live.nodes.get(todo.nodeId) : null
    const card = document.createElement('div')
    card.className = 'todo'
    const checked = sel.todos.has(todo.id)
    card.innerHTML = `
      <div class="todo-row">
        <input type="checkbox" aria-label="${esc(todo.question)}" ${checked ? 'checked' : ''} />
        <div style="flex:1">
          <q>${esc(todo.question)}</q>
          ${node ? `<small>${esc(node.name)}</small>` : '<small>—</small>'}
          ${todo.detail ? `<small>${esc(todo.detail)}</small>` : ''}
        </div>
      </div>`
    const btns = document.createElement('div')
    btns.className = 'todo-btns'
    if (todo.nodeId) {
      const locate = document.createElement('button')
      locate.className = 'ghost small'
      locate.textContent = view.t('locate')
      locate.addEventListener('click', () => flyTo(todo.nodeId))
      btns.append(locate)
    }
    if (todo.kind === 'gate') {
      const approve = document.createElement('button')
      approve.className = 'primary small'
      approve.textContent = view.t('approve')
      approve.addEventListener('click', () => resolveTodo(todo, 'approve'))
      const deny = document.createElement('button')
      deny.className = 'danger small'
      deny.textContent = view.t('deny')
      deny.addEventListener('click', () => resolveTodo(todo, 'deny'))
      btns.append(approve, deny)
      if (todo.options?.length) {
        const sel2 = document.createElement('select')
        sel2.setAttribute('aria-label', view.t('reply'))
        for (const option of todo.options) {
          const o = document.createElement('option')
          o.value = option
          o.textContent = option
          sel2.append(o)
        }
        const pick = document.createElement('button')
        pick.className = 'ghost small'
        pick.textContent = view.t('reply')
        pick.addEventListener('click', () => resolveTodo(todo, sel2.value))
        btns.append(sel2, pick)
      }
    } else {
      const input = document.createElement('input')
      input.placeholder = view.t('reply')
      input.setAttribute('aria-label', `${view.t('reply')} — ${todo.question}`)
      const send = document.createElement('button')
      send.className = 'primary small'
      send.textContent = view.t('reply')
      const submit = () => resolveTodo(todo, input.value || (view.lang === 'zh' ? '继续' : 'continue'))
      send.addEventListener('click', submit)
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') submit()
      })
      btns.append(input, send)
    }
    card.append(btns)
    card.querySelector('input[type=checkbox]').addEventListener('change', (e) => {
      if (e.target.checked) sel.todos.add(todo.id)
      else sel.todos.delete(todo.id)
      $('btnBatch').disabled = sel.todos.size === 0
    })
    box.append(card)
  }
  $('btnBatch').disabled = sel.todos.size === 0
}

async function resolveTodo(todo, resolution) {
  const lower = String(resolution).toLowerCase()
  const isDeny = lower === 'deny'
  const text = isDeny ? (view.lang === 'zh' ? '拒绝：由画布操作人拒绝' : 'denied from canvas') : resolution
  if (todo.kind === 'gate') {
    const answer = await ask('todo.resolve', { id: todo.id, resolution: text })
    if (answer?.ok) toast(`${view.t('resolved')}：${todo.question}`)
    else if (answer?.reason) toast(String(answer.reason), true)
  } else {
    const answer = await ask('todo.reply', { nodeId: todo.nodeId, text })
    if (answer?.ok) toast(`${view.t('resolved')}：${todo.question}`)
    else if (answer?.reason) toast(String(answer.reason), true)
  }
}

$('btnInboxAll')?.addEventListener('click', () => {
  sel.todos = new Set(live.todos.map((t) => t.id))
  renderInbox()
})

$('btnBatch')?.addEventListener('click', async () => {
  const targets = live.todos.filter((t) => sel.todos.has(t.id))
  let done = 0
  for (const todo of targets) {
    if (todo.kind === 'gate') {
      const answer = await ask('todo.resolve', { id: todo.id, resolution: view.lang === 'zh' ? '批量批准' : 'approved in batch' })
      if (answer?.ok) done++
    } else {
      const answer = await ask('todo.reply', { nodeId: todo.nodeId, text: view.lang === 'zh' ? '继续推进' : 'please continue' })
      if (answer?.ok) done++
    }
  }
  sel.todos.clear()
  renderInbox()
  toast(`${view.t('resolved')} ${done}/${targets.length}`)
})

// ---------- templates (doc P1-9: drop-in ready; 需求 6: user-made, deletable) ----------
export function renderTemplates() {
  const box = $('templates')
  box.innerHTML = ''
  const add = document.createElement('button')
  add.className = 'ghost small tpl-add'
  add.textContent = view.t('newTemplate')
  add.addEventListener('click', () => openTemplateEditor())
  box.append(add)
  const hint = document.createElement('div')
  hint.className = 'tpl'
  hint.style.cursor = 'default'
  hint.innerHTML = `<span>${esc(view.t('tplStepsHint'))}</span>`
  box.append(hint)
  for (const template of live.templates) {
    const card = document.createElement('div')
    card.className = 'tpl'
    card.draggable = true
    card.tabIndex = 0
    card.setAttribute('role', 'button')
    card.setAttribute('aria-label', `${view.t('templates')}: ${template.name}`)
    card.innerHTML = `<b>${esc(template.name)}</b><span>${esc(template.purpose)}</span>`
    // 所有模板都有删除按钮；用户模板多一个编辑。内置删除=隐藏，可恢复。
    {
      const tools = document.createElement('span')
      tools.className = 'tpl-tools'
      if (template.kind === 'user') {
        const edit = document.createElement('button')
        edit.className = 'ghost small'
        edit.textContent = '✎'
        edit.title = view.t('edit')
        edit.addEventListener('click', (e) => {
          e.stopPropagation()
          openTemplateEditor(template)
        })
        tools.append(edit)
      }
      const del = document.createElement('button')
      del.className = 'ghost small'
      del.textContent = '✕'
      del.title = view.t('tplDelete')
      del.addEventListener('click', (e) => {
        e.stopPropagation()
        void deleteTemplate(template)
      })
      tools.append(del)
      card.append(tools)
    }
    // 右键模板 → 编辑菜单（使用/编辑/复制/放到画布/删除，按类型给项）。
    card.addEventListener('contextmenu', (e) => {
      e.preventDefault()
      e.stopPropagation()
      const editable = template.kind === 'user'
      const builtinHint = view.lang === 'zh' ? '内置模板不可编辑，可复制后修改' : 'built-ins are read-only; duplicate to edit'
      const items = [
        { label: view.t('tplMenuUse'), run: () => useTemplate(template) },
        { label: view.t('tplMenuPlace'), run: () => placeTemplateCenter(template) },
        null,
        { label: view.t('edit'), run: () => openTemplateEditor(template), disabled: !editable, hintTitle: builtinHint },
        { label: view.t('tplMenuDuplicate'), run: () => duplicateTemplate(template) },
        null,
        { label: view.t('tplDelete'), danger: true, run: () => deleteTemplate(template) },
      ]
      showCtxMenu(e.clientX, e.clientY, items)
    })
    card.addEventListener('dragstart', (e) => {
      e.dataTransfer.setData('text/template-id', template.id)
      e.dataTransfer.effectAllowed = 'copy'
    })
    card.addEventListener('click', () => void useTemplate(template))
    card.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault()
        void useTemplate(template)
      }
    })
    box.append(card)
  }
  // 被删除的内置模板不是真没了：列表底部给恢复入口。
  if ((live.hiddenBuiltins?.length ?? 0) > 0) {
    const restore = document.createElement('button')
    restore.className = 'ghost small tpl-add'
    restore.textContent = view.t('tplRestoreBuiltins', live.hiddenBuiltins.length)
    restore.addEventListener('click', () => void restoreBuiltinTemplates())
    box.append(restore)
  }
}

/** Each template is its own isolated canvas: switch to its board file (friendly-named, so the
 *  tab title reads 模板-<名>), then open the create form for it. */
async function useTemplate(template) {
  const boardId = `tpl-${template.id}`
  const fileName = `模板-${template.name.replace(/[\\/:*?"<>|]/g, '-')}.agentcanvas`
  const r = await ask('canvas.openBoard', { fileName, boardId })
  if (r && r.ok === false) {
    toast(String(r.reason ?? ''), true)
    return
  }
  board.id = boardId
  await window.__canvasRefresh?.()
  openCreate(template)
}

// ---------- 模板右键菜单的三条操作 ----------
/** 删除任意模板：先让用户选删除方式——只删模板，还是连同绑定节点（工作区/群聊/项目）一起删。 */
async function deleteTemplate(template) {
  const options = [view.t('tplDeleteCanvasOnly')]
  if (template.kind !== 'builtin') options.push(view.t('tplDeleteWithNodes'))
  const pick = await askChoice({
    title: view.t('tplDeleteModeTitle', template.name),
    hint: template.kind === 'builtin' ? view.t('tplDeleteBuiltinNote') : '',
    options,
  })
  if (pick === null) return
  // 第二项=full：连带删除；内置模板永远走 canvas（只是隐藏）。
  const mode = pick === 1 && template.kind !== 'builtin' ? 'full' : 'canvas'
  const answer = await ask('canvas.templateDelete', { id: template.id, mode })
  if (answer?.ok) {
    live.templates = live.templates.filter((t) => t.id !== template.id)
    await window.__canvasReloadTemplates?.()
    toast(view.t('tplDelete') + ' ✓')
    if (answer.reason) toast(String(answer.reason), true)
  } else if (answer?.reason) toast(String(answer.reason), true)
}

/** 恢复被删除的内置模板（一次全部恢复）。 */
async function restoreBuiltinTemplates() {
  const answer = await ask('canvas.templateRestore', { id: '*' })
  if (answer?.ok) {
    await window.__canvasReloadTemplates?.()
    toast(view.t('tplRestored') + ' ✓')
  } else if (answer?.reason) toast(String(answer.reason), true)
}

/** 复制模板：用户模板直接另存一份；内置/流程/分组复制成一个新的用户模板。 */
async function duplicateTemplate(template) {
  const name = `${template.name}${view.lang === 'zh' ? ' 副本' : ' copy'}`
  const answer = await ask('canvas.templateSave', { name, purpose: template.purpose, steps: template.steps })
  if (answer?.ok) {
    await window.__canvasReloadTemplates?.()
    toast(view.t('tplDuplicated', name))
  } else if (answer?.reason) toast(String(answer.reason), true)
}

/** 放到画布中央：当前画布直接出创建卡/流程节点，不切模板画布。 */
async function placeTemplateCenter(template) {
  const rect = $('view').getBoundingClientRect()
  const at = { x: (rect.width / 2 - cam.x) / cam.scale - 104, y: (rect.height / 2 - cam.y) / cam.scale - 48 }
  if (template.members) {
    const answer = await ask('flow.drop', { id: template.id, x: at.x, y: at.y })
    if (answer?.ok) toast(`${answer.created}${view.lang === 'zh' ? ' 张卡片' : ' cards'}${answer.sending ? ' — ' + view.t('createdSending') : ''}`)
    else if (answer?.reason) toast(String(answer.reason), true)
    return
  }
  openCreate(template, at)
}

/** Create/edit a preset template; user templates carry the checklist that later drives the
 *  progress bar when the created card ticks its steps (需求 6). */
export function openTemplateEditor(template) {
  const modal = $('modal')
  const card = $('modalCard')
  modal.hidden = false
  card.innerHTML = `
    <h3>${esc(template ? view.t('edit') : view.t('newTemplate'))}</h3>
    <label>${esc(view.t('tplName'))}</label>
    <input id="tplName" value="${esc(template?.name ?? '')}" />
    <label>${esc(view.t('tplPurpose'))}</label>
    <input id="tplPurpose" value="${esc(template?.purpose ?? '')}" />
    <label>${esc(view.t('tplSteps'))}</label>
    <textarea id="tplSteps" rows="6">${esc((template?.steps ?? []).join('\n'))}</textarea>
    <div class="modal-actions">
      <button class="ghost" id="fCancel">${esc(view.t('cancel'))}</button>
      <button class="primary" id="fOk">${esc(view.t('save'))}</button>
    </div>`
  const close = () => {
    modal.hidden = true
  }
  card.querySelector('#fCancel').addEventListener('click', close)
  modal.onclick = (e) => {
    if (e.target === modal) close()
  }
  card.querySelector('#fOk').addEventListener('click', async () => {
    const name = card.querySelector('#tplName').value.trim()
    const purpose = card.querySelector('#tplPurpose').value.trim()
    const steps = card.querySelector('#tplSteps').value.split('\n').map((s) => s.trim()).filter(Boolean)
    if (!name) {
      toast(view.t('tplName'), true)
      return
    }
    // Editing an existing user template = delete + save (small personal store, no id drift).
    if (template && template.kind === 'user') await ask('canvas.templateDelete', { id: template.id })
    const answer = await ask('canvas.templateSave', { name, purpose, steps })
    if (answer?.ok) {
      close()
      await window.__canvasReloadTemplates?.()
      toast(view.t('tplSaved'))
    } else if (answer?.reason) toast(String(answer.reason), true)
  })
  card.querySelector('#tplName').focus()
}

// ---------- flow groups (doc P1-14) ----------
export function renderGroups() {
  const box = $('groups')
  const count = $('groupCount')
  box.innerHTML = ''
  count.textContent = String(live.groups.length)
  if (live.groups.length === 0) {
    const empty = document.createElement('div')
    empty.style.color = 'var(--orca-muted-foreground)'
    empty.textContent = view.t('noNodesYet')
    box.append(empty)
    return
  }
  for (const group of live.groups) {
    const row = document.createElement('div')
    row.className = 'grp'
    row.tabIndex = 0
    row.innerHTML = `<span>${esc(group.name)}</span>`
    const drop = document.createElement('button')
    drop.className = 'ghost small'
    drop.textContent = '⤓'
    drop.title = view.t('create')
    drop.addEventListener('click', async (e) => {
      e.stopPropagation()
      const rect = document.getElementById('view').getBoundingClientRect()
      const w = { x: (-cam.x + rect.width / 2) / cam.scale, y: (-cam.y + rect.height / 2) / cam.scale }
      const answer = await ask('flow.drop', { id: group.id, x: w.x - 260, y: w.y - 120 })
      if (answer?.ok) toast(`${answer.created}${view.lang === 'zh' ? ' 张卡片' : ' cards'}${answer.sending ? ' — ' + view.t('createdSending') : ''}`)
      else if (answer?.reason) toast(String(answer.reason), true)
    })
    const del = document.createElement('button')
    del.className = 'ghost small'
    del.textContent = '✕'
    del.setAttribute('aria-label', `${view.t('deleteLink')}: ${group.name}`)
    del.addEventListener('click', async (e) => {
      e.stopPropagation()
      pushHistory()
      live.groups = live.groups.filter((g) => g.id !== group.id)
      persistEdits()
      renderGroups()
      draw()
      await ask('canvas.groupDelete', { id: group.id })
    })
    row.append(drop, del)
    row.addEventListener('click', () => {
      const first = group.members.find((m) => live.nodes.has(m))
      if (first) flyTo(first)
    })
    box.append(row)
  }
}

// ---------- node drawer (doc P0-3) ----------
export function openDrawer(nodeId) {
  const node = live.nodes.get(nodeId)
  if (!node) return
  ui.drawer = nodeId
  const drawer = $('drawer')
  drawer.hidden = false
  const meta = STATES[node.state] || STATES.idle
  drawer.innerHTML = ''
  const head = document.createElement('h3')
  head.textContent = node.name
  const close = document.createElement('button')
  close.className = 'ghost small'
  close.style.float = 'right'
  close.textContent = '✕'
  close.setAttribute('aria-label', 'Esc')
  close.addEventListener('click', closeDrawer)
  head.append(close)
  drawer.append(head)

  if (!node.hostConnected) {
    const warn = document.createElement('div')
    warn.className = 'offline-note'
    warn.textContent = `⚡ ${view.t('offlineWarn')}`
    drawer.append(warn)
  }

  // 交互页签放最前（用户要求：点开节点先见会话，不是状态详情）：画布里直接和这个
  // Agent 对话（发送/追加指示/读回复/上下文条/附件）。有工作区但还没开始会话的节点
  // 也显示——空时间线，发第一条即启动会话。
  if (node.sessionId || node.worktreeId) drawer.append(chatSection(node))

  const dl = document.createElement('dl')
  const rows = [
    [view.t('state'), `${meta.icon} ${view.stateLabel(node.state)}`],
    [view.t('host'), node.host + (node.hostConnected ? '' : ' · ' + view.stateLabel('offline'))],
    [view.t('agent'), node.agent || view.t('none')],
    [view.t('session'), node.sessionId || view.t('none')],
    [view.t('lastMsg'), node.summary || view.t('none')],
    [view.t('nextWake'), node.nextWakeAt ? new Date(node.nextWakeAt).toLocaleString() : view.t('none')],
  ]
  if (node.branch) rows.push(['branch', node.branch])
  if (node.path) rows.push(['path', node.path])
  for (const [k, v] of rows) {
    const dt = document.createElement('dt')
    dt.textContent = k
    const dd = document.createElement('dd')
    dd.textContent = v
    dl.append(dt, dd)
  }
  drawer.append(dl)

  // 核心操作放前面（傻瓜式：常用四步不用滚动），低频功能收进「更多」折叠区。
  const btns = document.createElement('div')
  btns.className = 'btns'
  const action = (label, cls, fn, disabled) => {
    const b = document.createElement('button')
    b.className = cls
    b.textContent = label
    b.disabled = Boolean(disabled)
    b.addEventListener('click', fn)
    btns.append(b)
    return b
  }
  action(view.t('openWorkspace'), 'primary', async () => {
    const answer = await ask('node.focus', { nodeId: node.id })
    if (answer && !answer.ok && answer.reason) toast(String(answer.reason), true)
  })
  action(view.t('rerun'), 'ghost', async () => {
    const answer = await ask('node.rerun', { nodeId: node.id, mode: 'self' })
    if (answer?.reason) toast(String(answer.reason), answer.ok ? false : true)
  })
  action(view.t('rerunDown'), 'ghost', async () => {
    const answer = await ask('node.rerun', { nodeId: node.id, mode: 'downstream' })
    if (answer?.reason) toast(String(answer.reason), answer.ok ? false : true)
  })
  action(view.t('addLink'), 'ghost', () => {
    ui.linkFrom = node.id
    toast('从节点右侧端口拖出连线到目标节点')
    closeDrawer()
  })
  drawer.append(btns)

  const more = document.createElement('details')
  more.className = 'more'
  const moreSum = document.createElement('summary')
  moreSum.textContent = view.t('more')
  more.append(moreSum)
  drawer.append(more)

  if (node.links?.length) {
    const sect = document.createElement('div')
    sect.className = 'sect'
    sect.innerHTML = `<h4>${esc(view.t('products'))}</h4>`
    const list = document.createElement('ul')
    for (const link of node.links) {
      const li = document.createElement('li')
      li.textContent = link
      list.append(li)
    }
    sect.append(list)
    more.append(sect)
  }

  // steps checklist for pending create cards (doc P1-9)
  if (node.source === 'offer') {
    const sect = document.createElement('div')
    sect.className = 'sect'
    sect.innerHTML = `<h4>${esc(view.t('steps'))}</h4><p style="color:var(--orca-muted-foreground)">${esc(view.t('createdHint'))}</p>`
    const offer = live.offerSteps?.[node.id]
    if (offer?.length) {
      const list = document.createElement('ul')
      list.className = 'checklist'
      offer.forEach((step, index) => {
        const li = document.createElement('li')
        li.innerHTML = `<label><input type="checkbox" ${step.done ? 'checked' : ''}/> <span>${esc(step.text)}</span></label>`
        li.querySelector('input').addEventListener('change', async (e) => {
          const done = [...list.querySelectorAll('input')].map((i2) => i2.checked)
          const key = node.id.slice(6)
          await ask('offer.steps', { key, done: done.map((d, i2) => (d ? i2 : -1)).filter((i2) => i2 >= 0) })
        })
        list.append(li)
      })
      sect.append(list)
    }
    more.append(sect)
  }

  // 节点内容（需求 4/5）：编辑后写回，展开时居中显示在节点上。
  {
    const sect = document.createElement('div')
    sect.className = 'sect'
    sect.innerHTML = `<h4>${esc(view.t('noteTitle'))}</h4><p style="color:var(--orca-muted-foreground)">${esc(view.t('noteHint'))}</p>`
    const area = document.createElement('textarea')
    area.rows = 4
    // `note` is what the person wrote (from the payload's notes map); `detail` may be the
    // worker's generated Chinese line — the editor only ever shows their own text.
    area.value = node.note ?? ''
    area.setAttribute('aria-label', view.t('noteTitle'))
    const saveBtn = document.createElement('button')
    saveBtn.className = 'ghost small'
    saveBtn.style.marginTop = '6px'
    saveBtn.textContent = view.t('save')
    saveBtn.addEventListener('click', async () => {
      const answer = await ask('canvas.note', { nodeId: node.id, text: area.value })
      if (answer?.ok) {
        node.note = area.value.trim() || undefined
        node.detail = area.value.trim() || node.detail
        toast(`${view.t('save')} ✓`)
        draw()
      } else if (answer?.reason) toast(String(answer.reason), true)
    })
    sect.append(area, saveBtn)
    more.append(sect)
  }

  // 执行清单（需求 4，选择 C）：勾选数就是进度条，全部勾完 100%。
  // 创建卡片已有自己的清单编辑（offer.steps），不再重复一份。
  if (node.source !== 'offer') {
    const sect = document.createElement('div')
    sect.className = 'sect'
    sect.innerHTML = `<h4>${esc(view.t('stepsEdit'))}</h4><p style="color:var(--orca-muted-foreground)">${esc(view.t('stepsEditHint'))}</p>`
    const list = document.createElement('ul')
    list.className = 'checklist'
    const steps = (node.steps ?? []).map((s) => ({ ...s }))
    const render = () => {
      list.innerHTML = ''
      steps.forEach((step, i) => {
        const li = document.createElement('li')
        const label = document.createElement('label')
        const cb = document.createElement('input')
        cb.type = 'checkbox'
        cb.checked = step.done
        cb.addEventListener('change', async () => {
          steps[i].done = cb.checked
          node.steps = steps.map((s) => ({ ...s }))
          await ask('canvas.steps', { nodeId: node.id, steps })
          toast(view.t('progressLabel', steps.filter((s) => s.done).length, steps.length))
          draw()
        })
        const span = document.createElement('span')
        span.textContent = step.text
        label.append(cb, span)
        li.append(label)
        list.append(li)
      })
    }
    render()
    const row = document.createElement('div')
    row.className = 'kv-actions'
    const input = document.createElement('input')
    input.placeholder = view.t('stepText')
    input.setAttribute('aria-label', view.t('stepText'))
    const addBtn = document.createElement('button')
    addBtn.className = 'ghost small'
    addBtn.textContent = view.t('addStep')
    addBtn.addEventListener('click', async () => {
      const text = input.value.trim()
      if (!text) return
      steps.push({ text, done: false })
      input.value = ''
      node.steps = steps.map((s) => ({ ...s }))
      await ask('canvas.steps', { nodeId: node.id, steps })
      render()
      draw()
    })
    row.append(input, addBtn)
    sect.append(list, row)
    more.append(sect)
  }

  // duty / memory editing with diff preview (doc P1-10)
  if (node.bot) {
    const sect = document.createElement('div')
    sect.className = 'sect'
    sect.innerHTML = `<h4>${esc(view.t('duty'))} / ${esc(view.t('memory'))}</h4>`
    for (const file of ['SOUL', 'MEMORY']) {
      const row = document.createElement('div')
      row.className = 'kv-actions'
      const label = document.createElement('button')
      label.className = 'ghost small'
      label.textContent = `${view.t('edit')} ${file === 'SOUL' ? view.t('duty') : view.t('memory')}`
      label.addEventListener('click', () => editBotFile(node.bot, file, drawer))
      row.append(label)
      sect.append(row)
    }
    more.append(sect)
  }

  // recent log (doc P0-3)
  if (node.worktreeId) {
    const sect = document.createElement('div')
    sect.className = 'sect'
    const headLog = document.createElement('h4')
    headLog.textContent = view.t('logs')
    const reload = document.createElement('button')
    reload.className = 'ghost small'
    reload.style.marginLeft = '8px'
    reload.textContent = view.t('refresh')
    headLog.append(reload)
    const pre = document.createElement('div')
    pre.className = 'diff'
    pre.textContent = '…'
    const load = async () => {
      pre.textContent = '…'
      const answer = await ask('node.log', { nodeId: node.id, maxLines: 30 })
      pre.textContent = answer?.lines?.length ? answer.lines.join('\n') : answer?.reason || view.t('none')
    }
    reload.addEventListener('click', load)
    sect.append(headLog, pre)
    more.append(sect)
    void load()
  }

  // 更多区里的低频操作：保存分组 / 导出 / 触发器。
  const extraBtns = document.createElement('div')
  extraBtns.className = 'btns'
  const extra = (label, cls, fn) => {
    const b = document.createElement('button')
    b.className = cls
    b.textContent = label
    b.addEventListener('click', fn)
    extraBtns.append(b)
    return b
  }
  extra(view.t('saveGroup'), 'ghost', async () => {
    const members = sel.nodes.has(node.id) && sel.nodes.size > 1 ? [...sel.nodes] : [node.id]
    const name = await askText({ title: view.t('saveGroup'), value: node.name })
    if (!name) return
    pushHistory()
    const answer = await ask('canvas.groupSave', { name, members })
    if (answer?.ok) {
      live.groups.push({ id: answer.id, name, members })
      persistEdits()
      renderGroups()
      toast(view.t('groupSaved'))
    }
  })
  extra(view.t('exportGroup'), 'ghost', async () => {
    const members = sel.nodes.has(node.id) && sel.nodes.size > 1 ? [...sel.nodes] : [node.id]
    const nodes = members.map((id) => live.nodes.get(id)).filter(Boolean)
    const edges = live.edges
      .filter((e) => members.includes(e.from) && members.includes(e.to))
      .map((e) => ({ from: members.indexOf(e.from), to: members.indexOf(e.to) }))
    const payload = { name: node.name, members: nodes.map((n) => ({ name: n.name, purpose: n.purpose, agent: n.agent })), edges }
    const text = JSON.stringify(payload, null, 2)
    if (orca.files?.saveAs) {
      const res = await orca.files.saveAs({ suggestedName: `${node.name}.canvas-flow.json`, mimeType: 'application/json', data: text })
      if (res.status !== 'saved') copyText(text)
    } else copyText(text)
  })
  // trigger editor (doc P1-12)
  const trig = document.createElement('span')
  trig.className = 'kv-actions'
  const input = document.createElement('input')
  input.placeholder = '0 9 * * 1-5'
  input.setAttribute('aria-label', view.t('trigger'))
  input.style.width = '110px'
  const setBtn = document.createElement('button')
  setBtn.className = 'ghost small'
  setBtn.textContent = view.t('trigger')
  setBtn.addEventListener('click', async () => {
    const answer = await ask('node.trigger', { nodeId: node.id, schedule: input.value.trim() || '0 9 * * 1-5' })
    if (answer?.ok) toast(`${view.t('trigger')} ✓`)
    else if (answer?.reason) toast(String(answer.reason), true)
  })
  const clrBtn = document.createElement('button')
  clrBtn.className = 'ghost small'
  clrBtn.textContent = view.t('triggerClear')
  clrBtn.addEventListener('click', async () => {
    const answer = await ask('node.trigger', { nodeId: node.id, schedule: null })
    if (answer?.ok) toast(`${view.t('triggerClear')} ✓`)
    else if (answer?.reason) toast(String(answer.reason), true)
  })
  trig.append(input, setBtn, clrBtn)
  more.append(extraBtns)
}

/** The chat tab: transcript stream + input (Enter 发送 / Ctrl+Enter 追加指示) + attachment
 *  + usage bar + read-only badges (model/effort are fixed while a session runs). */
export function chatSection(node) {
  const sect = document.createElement('div')
  sect.className = 'sect chat'
  const head = document.createElement('h4')
  head.className = 'chat-head'
  head.textContent = view.t('chatTab')
  const reload = document.createElement('button')
  reload.className = 'ghost tiny'
  reload.textContent = view.t('refresh')
  reload.title = view.t('refresh')
  head.append(reload)
  const fontBtn = document.createElement('button')
  fontBtn.className = 'ghost tiny'
  fontBtn.textContent = view.t('fontSize')
  fontBtn.title = view.t('fontSizeHint')
  head.append(fontBtn)
  const fullBtn = document.createElement('button')
  fullBtn.className = 'ghost tiny'
  fullBtn.textContent = view.t('chatFullscreen')
  fullBtn.title = view.t('chatFullscreenHint')
  fullBtn.setAttribute('aria-label', view.t('chatFullscreen'))
  fullBtn.addEventListener('click', () => {
    sect.classList.toggle('chat-big')
    const on = sect.classList.contains('chat-big')
    fullBtn.textContent = on ? view.t('chatFullscreenExit') : view.t('chatFullscreen')
    fullBtn.setAttribute('aria-label', on ? view.t('chatFullscreenExit') : view.t('chatFullscreen'))
  })
  head.append(fullBtn)

  // 上下文/长度条：消息数与 token 数（宿主只给计数，不给额度，已确认的边界）。
  const usage = document.createElement('div')
  usage.className = 'chat-usage'
  // 模型徽标：可点，切换模型/思考强度（Bot=bot.set 下一轮生效；普通 Agent=按新模型重启）。
  const badges = document.createElement('div')
  badges.className = 'chat-badges'
  const modelBtn = document.createElement('button')
  modelBtn.className = 'model-pill'
  modelBtn.innerHTML = `<span class="glyph"></span><span class="name">${esc(node.agent ?? view.t('none'))}</span><span class="chev">▾</span>`
  modelBtn.title = view.t('changeModelHint')
  modelBtn.addEventListener('click', () => void openModelPicker(node))
  badges.append(modelBtn)
  void iconUri(node.agent).then((uri) => {
    const g = modelBtn.querySelector('.glyph')
    if (g && uri) {
      if (uri.startsWith('<svg')) g.innerHTML = uri
      else {
        const img = document.createElement('img')
        img.src = uri
        img.alt = ''
        g.append(img)
      }
    }
  })
  // Bot 节点在抽屉里也显示官方吉祥物头像（和 nodebar、画布节点同一套 storage 同步）。
  if (node.bot && node.avatar) {
    const av = document.createElement('img')
    av.className = 'bot-avatar'
    av.alt = ''
    void mascotAvatar(node.avatar).then((uri) => {
      if (uri) av.src = uri
    })
    badges.prepend(av)
  }

  const stream = document.createElement('div')
  stream.className = 'chat-stream'
  stream.textContent = '…'

  const input = document.createElement('textarea')
  input.rows = 2
  input.placeholder = view.t('chatPlaceholder')
  input.setAttribute('aria-label', view.t('chatTab'))

  const row = document.createElement('div')
  row.className = 'chat-row'
  const send = document.createElement('button')
  send.className = 'primary small'
  send.textContent = view.t('chatSend')
  const steer = document.createElement('button')
  steer.className = 'ghost small'
  steer.textContent = view.t('chatSteer')
  steer.title = view.t('chatSteerHint')
  const attachBtn = document.createElement('button')
  attachBtn.className = 'ghost small'
  attachBtn.textContent = view.t('chatAttach')
  attachBtn.title = view.t('chatAttachHint')
  const backBtn = document.createElement('button')
  backBtn.className = 'ghost small'
  backBtn.textContent = view.t('chatBack')
  backBtn.title = view.t('chatBackHint')
  row.append(attachBtn, backBtn, send, steer)

  const file = document.createElement('input')
  file.type = 'file'
  file.hidden = true
  const pathBox = document.createElement('input')
  pathBox.type = 'text'
  pathBox.placeholder = view.t('chatPathPlaceholder')
  pathBox.hidden = true

  async function load() {
    const answer = await ask('node.chat', { nodeId: node.id, limit: 40 })
    if (!answer?.ok) {
      stream.textContent = answer?.reason || view.t('none')
      return
    }
    stream.innerHTML = ''
    const entries = answer.entries ?? []
    if (entries.length === 0) stream.textContent = view.t('chatEmpty')
    for (const e of entries) {
      const line = document.createElement('div')
      if (e.kind === 'tool') {
        line.className = 'chat-line tool'
        line.textContent = `⚙ ${e.name ?? 'tool'}${e.state ? ` · ${e.state}` : ''}`
      } else {
        const mine = e.role === 'user'
        line.className = `chat-line ${mine ? 'user' : 'agent'}`
        const who = document.createElement('b')
        who.textContent = mine ? view.t('chatMe') : (answer.agent ?? 'agent')
        const body = document.createElement('span')
        body.textContent = e.text ?? ''
        line.append(who, body)
      }
      stream.append(line)
    }
    stream.scrollTop = stream.scrollHeight
    const u = answer.usage
    usage.textContent = u
      ? view.t('chatUsage', u.messageCount, u.totalTokens)
      : view.t('chatUsageNone')
  }

  async function sendIt(now) {
    const text = input.value.trim()
    if (!text) return
    send.disabled = true
    const answer = await ask('node.send', { nodeId: node.id, text, now })
    send.disabled = false
    if (answer?.ok) {
      input.value = ''
      toast(answer.started ? view.t('chatStarted') : now ? view.t('chatSteered') : view.t('chatSent'))
      await load()
    } else if (answer?.reason) toast(String(answer.reason), true)
  }

  send.addEventListener('click', () => void sendIt(false))
  steer.addEventListener('click', () => void sendIt(true))
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault()
      void sendIt(event.ctrlKey || event.altKey)
    }
  })
  reload.addEventListener('click', () => void load())
  backBtn.addEventListener('click', async () => {
    const answer = await ask('node.focus', { nodeId: node.id })
    if (answer && !answer.ok && answer.reason) toast(String(answer.reason), true)
  })
  attachBtn.addEventListener('click', () => {
    // Prefer the real picker; some webviews block it, so a path box is the fallback（附件=复制进工作区）.
    if (typeof file.click === 'function') file.click()
    pathBox.hidden = !pathBox.hidden
    if (!pathBox.hidden) pathBox.focus()
  })
  file.addEventListener('change', async () => {
    const picked = file.files?.[0]
    if (!picked) return
    const data = await readAsBase64(picked)
    const answer = await ask('node.attach', { nodeId: node.id, name: picked.name, data, text: input.value.trim() })
    file.value = ''
    if (answer?.ok) {
      input.value = ''
      toast(`${view.t('chatAttach')} ✓ ${answer.path ?? ''}`)
      await load()
    } else if (answer?.reason) toast(String(answer.reason), true)
  })
  pathBox.addEventListener('keydown', async (event) => {
    if (event.key !== 'Enter') return
    const p = pathBox.value.trim()
    if (!p) return
    const answer = await ask('node.attachPath', { nodeId: node.id, path: p, text: input.value.trim() })
    if (answer?.ok) {
      pathBox.value = ''
      pathBox.hidden = true
      input.value = ''
      toast(`${view.t('chatAttach')} ✓`)
      await load()
    } else if (answer?.reason) toast(String(answer.reason), true)
  })

  fontBtn.addEventListener('click', () => void fontPicker(stream))

  sect.append(head, usage, badges, stream, input, row, file, pathBox)
  void load()
  return sect
}

/** Free font-size picker for one chat stream: −/＋ buttons plus a range, applied live. */
function fontPicker(stream) {
  const bar = document.createElement('div')
  bar.className = 'chat-font'
  const apply = (px) => {
    stream.style.fontSize = `${px}px`
  }
  const minus = document.createElement('button')
  minus.className = 'ghost tiny'
  minus.textContent = 'A−'
  const plus = document.createElement('button')
  plus.className = 'ghost tiny'
  plus.textContent = 'A＋'
  const range = document.createElement('input')
  range.type = 'range'
  range.min = '10'
  range.max = '24'
  range.value = String(parseInt(getComputedStyle(stream).fontSize, 10) || 13)
  range.setAttribute('aria-label', view.t('fontSize'))
  minus.addEventListener('click', () => {
    range.value = String(Math.max(10, Number(range.value) - 1))
    apply(Number(range.value))
  })
  plus.addEventListener('click', () => {
    range.value = String(Math.min(24, Number(range.value) + 1))
    apply(Number(range.value))
  })
  range.addEventListener('input', () => apply(Number(range.value)))
  bar.append(minus, range, plus)
  stream.before(bar)
}

/** Pick a model/effort for a node: models come from `agent.models`, the write goes through
 *  `agent.modelSet` (Bot: bot.set for future chats; plain agent: relaunch with --model). */
export async function openModelPicker(node) {
  const modal = $('modal')
  const card = $('modalCard')
  modal.hidden = false
  card.innerHTML = `
    <h3>${esc(node.name)} · ${esc(view.t('changeModel'))}</h3>
    <p style="color:var(--orca-muted-foreground);font-size:12px">${esc(view.t('changeModelHint'))}</p>
    <label>${esc(view.t('fAgent'))}</label>
    <div class="agent-row"><span id="agentPick"></span><select id="selAgent"></select></div>
    <label>${esc(view.t('fModel'))}</label>
    <select id="selModel"></select>
    <label>${esc(view.t('fEffort'))}</label>
    <div id="effortWrap" class="effort-wrap" hidden>
      <span id="effortLabel" class="effort-label"></span>
      <div class="effort-slider">
        <div id="effortTrack" class="effort-track" role="slider" tabindex="0" aria-orientation="horizontal" aria-valuemin="0" aria-valuemax="0" aria-valuenow="0">
          <div id="effortRange" class="effort-range"></div>
          <div id="effortDots" class="effort-dots"></div>
          <div id="effortThumb" class="effort-thumb"></div>
        </div>
        <div id="effortNames" class="effort-names"></div>
      </div>
    </div>
    <select id="selEffort" hidden></select>
    <div class="modal-actions">
      <button class="ghost" id="fCancel">${esc(view.t('cancel'))}</button>
      <button class="primary" id="fOk">${esc(view.t('save'))}</button>
    </div>`
  const close = () => {
    modal.hidden = true
    modal.onclick = null
  }
  card.querySelector('#fCancel').addEventListener('click', close)
  modal.onclick = (e) => {
    if (e.target === modal) close()
  }
  const selAgent = card.querySelector('#selAgent')
  const selModel = card.querySelector('#selModel')
  const selEffort = card.querySelector('#selEffort')
  // 原生 <select> 的 <option> 不支持内嵌 SVG/img（浏览器只渲染纯文本），
  // 图标放在下拉左侧的独立 span 里，随选中值联动。
  const agentPick = card.querySelector('#agentPick')
  const setAgentPick = async (agent) => {
    const uri = await iconUri(agent)
    if (!uri) {
      agentPick.innerHTML = ''
      return
    }
    agentPick.innerHTML = uri.startsWith('<svg') ? uri : `<img src="${uri}" alt="">`
  }
  // Only agents that are actually installed can be picked — same rule Orca's own picker uses.
  const installed = await ask('agent.installed', {})
  const agents = installed?.ok && installed.agents.length > 0 ? installed.agents : ['omp']
  for (const a of agents) {
    const opt = document.createElement('option')
    opt.value = a
    opt.textContent = a
    selAgent.append(opt)
  }
  selAgent.value = agents.includes(node.agent) ? node.agent : agents[0]
  void setAgentPick(selAgent.value)
  selAgent.addEventListener('change', () => void setAgentPick(selAgent.value))
  let currentModels = []
  const effortWrap = card.querySelector('#effortWrap')
  const effortLabel = card.querySelector('#effortLabel')
  const effortTrack = card.querySelector('#effortTrack')
  const effortRange = card.querySelector('#effortRange')
  const effortThumb = card.querySelector('#effortThumb')
  const effortDots = card.querySelector('#effortDots')
  const effortNames = card.querySelector('#effortNames')
  let effortStops = []
  let effortIndex = 0
  // Stops sit at the track edges (0% / 100%) — dots and thumb are centered on the ends.
  const applyEffort = () => {
    const e = effortStops[effortIndex]
    if (!e) return
    effortLabel.textContent = e.label
    selEffort.value = e.value
    const pct = effortStops.length > 1 ? (effortIndex / (effortStops.length - 1)) * 100 : 0
    effortRange.style.width = `${pct}%`
    effortThumb.style.left = `${pct}%`
    effortTrack.setAttribute('aria-valuemax', String(effortStops.length - 1))
    effortTrack.setAttribute('aria-valuenow', String(effortIndex))
    effortTrack.setAttribute('aria-valuetext', e.label)
    // Highlight the reached dot and its name; dim the rest.
    const dots = effortDots.children
    for (let i = 0; i < dots.length; i++) dots[i].classList.toggle('on', i <= effortIndex)
    const names = effortNames.children
    for (let i = 0; i < names.length; i++) names[i].classList.toggle('on', i === effortIndex)
  }
  const setEffortIndex = (i) => {
    if (i < 0 || i >= effortStops.length || i === effortIndex) return
    effortIndex = i
    applyEffort()
  }
  const fillEfforts = () => {
    const hit = currentModels.find((m) => m.id === selModel.value)
    effortStops = hit?.efforts ?? []
    selEffort.innerHTML = ''
    for (const e of effortStops) {
      const opt = document.createElement('option')
      opt.value = e.value
      opt.textContent = e.label
      selEffort.append(opt)
    }
    // One dot + name per stop, evenly spaced; the thumb snaps to these.
    effortDots.innerHTML = ''
    effortNames.innerHTML = ''
    const n = effortStops.length
    effortStops.forEach((e, i) => {
      const pct = n > 1 ? (i / (n - 1)) * 100 : 0
      const dot = document.createElement('span')
      dot.className = 'effort-dot'
      dot.style.left = `${pct}%`
      effortDots.append(dot)
      const name = document.createElement('span')
      name.className = 'effort-name'
      name.textContent = e.label
      name.style.left = `${pct}%`
      // Keep edge labels inside the row instead of half-hanging off it.
      name.style.transform = pct <= 0 ? 'translateX(0)' : pct >= 100 ? 'translateX(-100%)' : 'translateX(-50%)'
      effortNames.append(name)
    })
    // Preselect the model's real default effort (e.g. medium/off), not an invented "默认".
    const def = hit?.defaultEffort
    const defIdx = effortStops.findIndex((e) => e.value === def)
    effortIndex = defIdx >= 0 ? defIdx : 0
    effortWrap.hidden = effortStops.length === 0
    selEffort.hidden = effortStops.length > 0
    if (effortStops.length > 0) applyEffort()
  }
  // Drag the thumb along the track (same interaction as Orca's effort slider).
  effortTrack.addEventListener('pointerdown', (ev) => {
    if (effortStops.length < 2) return
    ev.preventDefault()
    effortTrack.setPointerCapture(ev.pointerId)
    const move = (e) => {
      const rect = effortTrack.getBoundingClientRect()
      const ratio = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width))
      setEffortIndex(Math.round(ratio * (effortStops.length - 1)))
    }
    const up = () => {
      effortTrack.removeEventListener('pointermove', move)
      effortTrack.removeEventListener('pointerup', up)
      effortTrack.removeEventListener('pointercancel', up)
    }
    effortTrack.addEventListener('pointermove', move)
    effortTrack.addEventListener('pointerup', up)
    effortTrack.addEventListener('pointercancel', up)
    move(ev)
  })
  effortTrack.addEventListener('keydown', (ev) => {
    if (ev.key === 'ArrowRight' || ev.key === 'ArrowUp') { ev.preventDefault(); setEffortIndex(effortIndex + 1) }
    else if (ev.key === 'ArrowLeft' || ev.key === 'ArrowDown') { ev.preventDefault(); setEffortIndex(effortIndex - 1) }
    else if (ev.key === 'Home') { ev.preventDefault(); setEffortIndex(0) }
    else if (ev.key === 'End') { ev.preventDefault(); setEffortIndex(effortStops.length - 1) }
  })
  const fillModels = async () => {
    const models = await ask('agent.models.soft', { agent: selAgent.value })
    currentModels = models?.ok ? models.models ?? [] : []
    selModel.innerHTML = ''
    for (const m of currentModels) {
      const opt = document.createElement('option')
      opt.value = m.id
      opt.textContent = m.label && m.label !== m.id ? `${m.label} (${m.id})` : m.id
      selModel.append(opt)
    }
    // Preselect what is actually saved for this node (fetched once on open), else Orca's default.
    const saved = currentModels.find((m) => m.id === savedModel)
    const def = saved ?? currentModels.find((m) => m.isDefault)
    if (def) selModel.value = def.id
    fillEfforts()
  }
  // Fetch the saved model/effort once, before the first fill, so reopening the picker shows
  // what was last saved instead of guessing the default.
  const savedPick = await ask('agent.current', { nodeId: node.id })
  const savedModel = savedPick?.ok ? savedPick.model : undefined
  const savedEffort = savedPick?.ok ? savedPick.effort : undefined
  await fillModels()
  if (savedEffort) {
    const idx = effortStops.findIndex((e) => e.value === savedEffort)
    if (idx >= 0) { effortIndex = idx; applyEffort() }
  }
  selAgent.addEventListener('change', () => void fillModels())
  selModel.addEventListener('change', fillEfforts)
  card.querySelector('#fOk').addEventListener('click', async () => {
    const model = selModel.value || undefined
    const effort = selEffort.value || undefined
    const answer = await ask('agent.modelSet', { nodeId: node.id, model, effort, agent: selAgent.value })
    if (answer?.ok) {
      close()
      toast(view.t('modelChanged'))
    } else if (answer?.reason) toast(String(answer.reason), true)
  })
}

/** FileReader → base64 without the data: prefix (the worker decodes it back to bytes). */
export function readAsBase64(file) {
  return new Promise((resolve, reject) => {
    const fr = new FileReader()
    fr.onload = () => resolve(String(fr.result).split(',')[1] ?? '')
    fr.onerror = () => reject(fr.error)
    fr.readAsDataURL(file)
  })
}

export function openEdgeDetail(detail) {
  const drawer = $('drawer')
  ui.drawer = null
  drawer.hidden = false
  drawer.innerHTML = `
    <h3>${esc(detail.from)} → ${esc(detail.to)}</h3>
    <dl>
      <dt>${esc(view.t('products'))}</dt>
      <dd>${esc(detail.edge.label || (detail.edge.kind === 'manual' ? view.t('edgeNoLabel') : view.lang === 'zh' ? '派生任务：上游产物供下游使用' : 'derived task: upstream output feeds downstream'))}</dd>
      <dt>${esc(view.t('state'))}</dt>
      <dd>${detail.edge.builtin ? 'Orca' : view.lang === 'zh' ? '画布手动' : 'canvas manual'}</dd>
    </dl>`
  const btns = document.createElement('div')
  btns.className = 'btns'
  if (!detail.edge.builtin) {
    const edit = document.createElement('button')
    edit.className = 'primary'
    edit.textContent = view.t('menuEdgeLabel')
    edit.addEventListener('click', async () => {
      const text = await promptEdgeLabel(detail.edge)
      if (text !== null) closeDrawer()
    })
    btns.append(edit)
    const del = document.createElement('button')
    del.className = 'danger'
    del.textContent = view.t('deleteLink')
    del.addEventListener('click', async () => {
      pushHistory()
      live.edges = live.edges.filter((e) => e.id !== detail.edge.id)
      persistEdits()
      draw()
      closeDrawer()
      await ask('canvas.edgeDelete', { id: detail.edge.id })
    })
    btns.append(del)
  }
  const close = document.createElement('button')
  close.className = 'ghost'
  close.textContent = view.t('cancel')
  close.addEventListener('click', closeDrawer)
  btns.append(close)
  drawer.append(btns)
}

/** In-panel text input（Orca 的 webview 屏蔽了 window.prompt，必须自绘对话框）.
 *  Resolves to the trimmed text, or null on cancel. */
export function askText({ title, hint = '', value = '', placeholder = '', okLabel, multiline = false }) {
  return new Promise((resolve) => {
    const modal = $('modal')
    const card = $('modalCard')
    modal.hidden = false
    const field = multiline
      ? `<textarea id="askText" rows="4" placeholder="${esc(placeholder)}">${esc(value)}</textarea>`
      : `<input id="askText" type="text" placeholder="${esc(placeholder)}" value="${esc(value)}" />`
    card.innerHTML = `
      <h3>${esc(title)}</h3>
      ${hint ? `<p style="color:var(--orca-muted-foreground);font-size:12px">${esc(hint)}</p>` : ''}
      ${field}
      <div class="modal-actions">
        <button class="ghost" id="fCancel">${esc(view.t('cancel'))}</button>
        <button class="primary" id="fOk">${esc(okLabel ?? view.t('ok'))}</button>
      </div>`
    const done = (v) => {
      modal.hidden = true
      modal.onclick = null
      resolve(v)
    }
    card.querySelector('#fCancel').addEventListener('click', () => done(null))
    modal.onclick = (e) => {
      if (e.target === modal) done(null)
    }
    const input = card.querySelector('#askText')
    card.querySelector('#fOk').addEventListener('click', () => done(input.value.trim()))
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !multiline) done(input.value.trim())
    })
    input.focus()
    input.select?.()
  })
}

/** In-panel choice list（同 askText：原生对话框在 webview 里不可用）.
 *  Resolves to the picked index, or null on cancel. */
export function askChoice({ title, hint = '', options }) {
  return new Promise((resolve) => {
    const modal = $('modal')
    const card = $('modalCard')
    modal.hidden = false
    card.innerHTML = `
      <h3>${esc(title)}</h3>
      ${hint ? `<p style="color:var(--orca-muted-foreground);font-size:12px">${esc(hint)}</p>` : ''}
      <div class="ask-choices"></div>
      <div class="modal-actions"><button class="ghost" id="fCancel">${esc(view.t('cancel'))}</button></div>`
    const done = (i) => {
      modal.hidden = true
      modal.onclick = null
      resolve(i)
    }
    const wrap = card.querySelector('.ask-choices')
    options.forEach((opt, i) => {
      const b = document.createElement('button')
      b.className = i === 0 ? 'primary' : 'ghost'
      b.textContent = opt
      b.addEventListener('click', () => done(i))
      wrap.append(b)
    })
    card.querySelector('#fCancel').addEventListener('click', () => done(null))
    modal.onclick = (e) => {
      if (e.target === modal) done(null)
    }
  })
}

/** In-panel confirm（webview 里 confirm 同样可能被屏蔽，一律自绘）. */
export function askConfirm({ title, message, okLabel }) {
  return new Promise((resolve) => {
    const modal = $('modal')
    const card = $('modalCard')
    modal.hidden = false
    card.innerHTML = `
      <h3>${esc(title)}</h3>
      <p style="color:var(--orca-muted-foreground);font-size:12px">${esc(message)}</p>
      <div class="modal-actions">
        <button class="ghost" id="fCancel">${esc(view.t('cancel'))}</button>
        <button class="primary danger" id="fOk">${esc(okLabel ?? view.t('ok'))}</button>
      </div>`
    const done = (v) => {
      modal.hidden = true
      modal.onclick = null
      resolve(v)
    }
    card.querySelector('#fCancel').addEventListener('click', () => done(false))
    card.querySelector('#fOk').addEventListener('click', () => done(true))
    modal.onclick = (e) => {
      if (e.target === modal) done(false)
    }
  })
}

/** Required-content prompt for an edge（需求 5）. Resolves to the saved text, or null on cancel. */
export function promptEdgeLabel(edge) {
  return new Promise((resolve) => {
    const modal = $('modal')
    const card = $('modalCard')
    modal.hidden = false
    card.innerHTML = `
      <h3>${esc(view.t('edgeLabelTitle'))}</h3>
      <p style="color:var(--orca-muted-foreground);font-size:12px">${esc(view.t('edgeLabelHint'))}</p>
      <textarea id="edgeLabel" rows="3" required>${esc(edge.label ?? '')}</textarea>
      <div class="modal-actions">
        <button class="ghost" id="fCancel">${esc(view.t('cancel'))}</button>
        <button class="primary" id="fOk">${esc(view.t('save'))}</button>
      </div>`
    const done = (value) => {
      modal.hidden = true
      modal.onclick = null
      resolve(value)
    }
    card.querySelector('#fCancel').addEventListener('click', () => done(null))
    modal.onclick = (e) => {
      if (e.target === modal) done(null)
    }
    card.querySelector('#fOk').addEventListener('click', async () => {
      const text = card.querySelector('#edgeLabel').value.trim()
      if (!text) {
        toast(view.t('edgeLabelHint'), true)
        return
      }
      const answer = await ask('canvas.edgeLabel', { id: edge.id, label: text })
      if (answer?.ok) {
        edge.label = text
        draw()
        toast(`${view.t('save')} ✓`)
        done(text)
      } else if (answer?.reason) toast(String(answer.reason), true)
    })
    card.querySelector('#edgeLabel').focus()
  })
}

// ---------- context menu (需求 1、2、3) ----------
/** 排布二级菜单项：智能/竖向 × 全部/选中；空白处与多选节点共用同一份。
 *  没有框选时不列选中项（局部排布需要先有选择）。 */
export function layoutMenuItems(actions) {
  const sub = []
  if (sel.nodes.size > 0 || sel.frames.size > 0) {
    sub.push({ label: view.t('layoutSel'), run: () => actions.autoLayout({ scope: 'selection' }) })
    sub.push({ label: view.t('layoutSelVertical'), run: () => actions.autoLayout({ mode: 'vertical', scope: 'selection' }) })
    sub.push(null)
  }
  sub.push({ label: view.t('layoutSmart'), hint: view.t('layoutSmartHint'), run: () => actions.autoLayout({ scope: 'all' }) })
  sub.push({ label: view.t('layoutVertical'), run: () => actions.autoLayout({ mode: 'vertical', scope: 'all' }) })
  return { label: view.t('menuAutoLayout'), sub }
}

/** Build and show the right-click menu. `items` = [{label, run, danger, disabled, hint, sub}].
 *  带 sub 的项渲染成带 ▸ 的入口，点击/悬停展开右侧二级菜单（#ctxsub）。 */
let subTimer = 0
const hideSub = () => {
  clearTimeout(subTimer)
  subTimer = setTimeout(() => {
    const s = $('ctxsub')
    if (s) s.hidden = true
  }, 140)
}
export function showCtxMenu(clientX, clientY, items) {
  const menu = $('ctxmenu')
  const sub = $('ctxsub')
  sub.hidden = true
  menu.innerHTML = ''
  if (!sub._wired) {
    sub._wired = true
    sub.addEventListener('mouseenter', () => clearTimeout(subTimer))
    sub.addEventListener('mouseleave', hideSub)
  }
  const showSub = (btn, subItems) => {
    clearTimeout(subTimer)
    sub.innerHTML = ''
    fillMenu(sub, subItems)
    sub.hidden = false
    const br = btn.getBoundingClientRect()
    const sr = sub.getBoundingClientRect()
    // 默认贴在右侧；放不下就翻到左侧。
    const left = br.right + sr.width + 8 > window.innerWidth ? Math.max(4, br.left - sr.width - 4) : br.right + 2
    const top = Math.min(br.top - 4, window.innerHeight - sr.height - 8)
    sub.style.left = `${left}px`
    sub.style.top = `${Math.max(4, top)}px`
  }
  for (const item of items) {
    if (item === null) {
      const sep = document.createElement('div')
      sep.className = 'ctx-sep'
      menu.append(sep)
      continue
    }
    const btn = document.createElement('button')
    btn.className = item.danger ? 'ctx-item danger' : 'ctx-item'
    btn.setAttribute('role', 'menuitem')
    btn.textContent = item.label
    if (item.hint) {
      const hint = document.createElement('span')
      hint.className = 'ctx-hint'
      hint.textContent = item.hint
      btn.append(hint)
    }
    if (item.sub) {
      const caret = document.createElement('span')
      caret.className = 'ctx-caret'
      caret.textContent = '▸'
      btn.append(caret)
      btn.addEventListener('mouseenter', () => showSub(btn, item.sub))
      btn.addEventListener('mouseleave', hideSub)
      btn.addEventListener('click', () => showSub(btn, item.sub))
      menu.append(btn)
      continue
    }
    btn.addEventListener('mouseenter', () => {
      clearTimeout(subTimer)
      sub.hidden = true
    })
    btn.disabled = Boolean(item.disabled)
    if (item.disabled && item.hintTitle) btn.title = item.hintTitle
    btn.addEventListener('click', async () => {
      hideCtxMenu()
      await item.run?.()
    })
    menu.append(btn)
  }
  menu.hidden = false
  const rect = menu.getBoundingClientRect()
  menu.style.left = `${Math.min(clientX, window.innerWidth - rect.width - 8)}px`
  menu.style.top = `${Math.min(clientY, window.innerHeight - rect.height - 8)}px`
  menu.querySelector('button:not([disabled])')?.focus()
}

/** 二级菜单内容（复用同一套 .ctx-item）。 */
function fillMenu(container, items) {
  for (const item of items) {
    if (item === null) {
      const sep = document.createElement('div')
      sep.className = 'ctx-sep'
      container.append(sep)
      continue
    }
    const btn = document.createElement('button')
    btn.className = item.danger ? 'ctx-item danger' : 'ctx-item'
    btn.setAttribute('role', 'menuitem')
    btn.textContent = item.label
    if (item.hint) {
      const hint = document.createElement('span')
      hint.className = 'ctx-hint'
      hint.textContent = item.hint
      btn.append(hint)
    }
    btn.addEventListener('click', async () => {
      hideCtxMenu()
      await item.run?.()
    })
    container.append(btn)
  }
}

export function hideCtxMenu() {
  const menu = $('ctxmenu')
  if (menu) menu.hidden = true
  const sub = $('ctxsub')
  if (sub) sub.hidden = true
}

/** The three menus in one place: blank canvas, node, edge. */
export function buildCtxMenu(detail, actions) {
  const { node: nodeId, edge: edgeId, frame: frameId, wx, wy, clientX, clientY } = detail
  const items = []
  if (frameId) {
    const frame = live.frames.find((f) => f.id === frameId)
    if (!frame) return
    const isProject = frame.kind !== 'group'
    // 右键未选中的大框 = 单选它（和节点右键同规则）：局部排布立刻作用于「所右键的框」。
    if (!sel.frames.has(frame.id)) {
      sel.frames = new Set([frame.id])
      sel.nodes.clear()
      sel.edges.clear()
    }
    items.push(
      isProject
        ? { label: view.t('frameNewTask'), run: () => actions.frameNewTask(frame) }
        : { label: view.t('frameBroadcast'), run: () => actions.frameBroadcast(frame) },
      { label: view.t('frameRename'), run: () => actions.frameRename(frame) },
      isProject
        ? { label: view.t('frameAddProject'), run: () => actions.frameAddProject(frame) }
        : { label: view.t('frameJumpTasks'), run: () => actions.frameJump(frame) },
      { label: view.t('frameSelectMembers'), run: () => actions.frameSelectMembers(frame) },
      null,
      { label: view.t('frameRelayout'), run: () => actions.relayoutFrame(frame) },
      layoutMenuItems(actions),
      null,
      { label: view.t('frameDelete'), danger: true, run: () => actions.frameDelete(frame) }
    )
    showCtxMenu(clientX, clientY, items)
    return
  }
  if (edgeId) {
    const edge = live.edges.find((e) => e.id === edgeId)
    if (edge && !edge.builtin) {
      items.push({ label: view.t('menuEdgeLabel'), run: () => promptEdgeLabel(edge) })
      items.push({ label: view.t('menuEdgeDelete'), danger: true, run: actions.deleteEdge })
    } else if (edge) {
      items.push({ label: view.t('menuEdgeLabel'), disabled: true, hintTitle: 'Orca' })
    }
    showCtxMenu(clientX, clientY, items)
    return
  }
  if (nodeId) {
    const node = live.nodes.get(nodeId)
    if (!node) return
    const s = nodeSize(node)
    items.push(
      { label: view.t('menuOpenDetail'), run: () => openDrawer(nodeId) },
      { label: view.t('menuFocus'), run: () => actions.focus(nodeId), disabled: !node.worktreeId, hintTitle: node.worktreeId ? '' : view.t('focusMissing') },
      { label: s.expanded ? view.t('menuCollapse') : view.t('menuExpand'), run: () => toggleExpand(nodeId) },
      { label: view.t('menuEditNote'), run: () => openNoteEditor(nodeId) },
      null,
      { label: view.t('menuFontUp'), run: () => actions.font(nodeId, 1) },
      { label: view.t('menuFontDown'), run: () => actions.font(nodeId, -1) },
      { label: view.t('menuCopy'), run: () => actions.copy(nodeId) },
      null,
      { label: view.t('menuHide'), run: () => actions.remove(nodeId) },
      // 绑定模型：解绑=从画布移除，Orca 里的会话原样保留（区别于隐藏/删除）。
      { label: view.t('unbindMenu'), run: () => actions.unbind(nodeId) },
      // 真删除：工作区走 orca worktree rm（连带 Orca 任务）；占位只清记录；Bot 交回 Orca 删。
      { label: view.t('menuPurge'), danger: true, run: () => actions.purge(nodeId) }
    )
    // 多选（框选）时：整组装进项目框或群聊框；也能只对选中做局部排布。
    if (sel.nodes.size > 1) items.push(null,
      { label: view.t('frameAddToProject'), run: () => actions.addToProjectBox() },
      { label: view.t('frameAddToGroup'), run: () => actions.addToGroupBox() },
      layoutMenuItems(actions))
    showCtxMenu(clientX, clientY, items)
    return
  }
  // blank canvas（需求 1）: the menu leads, creation follows from it.
  if (sel.nodes.size > 0) {
    // 框选了节点 → 菜单顶部先给「加入大框」两项（对话框里挑同类型现有框，或就地新建）。
    items.push(
      { label: view.t('frameAddToProject'), run: () => actions.addToProjectBox() },
      { label: view.t('frameAddToGroup'), run: () => actions.addToGroupBox() },
      null
    )
  }
  items.push(
    { label: view.t('menuNewBot'), run: () => actions.create('bot', wx, wy) },
    { label: view.t('menuNewWt'), run: () => actions.create('worktree', wx, wy) },
    null,
    // 大框：项目容器 / 群聊容器（ComfyUI 式，框住节点、专属右键菜单）。
    { label: view.t('menuNewProjectFrame'), run: () => actions.newFrame('project', wx, wy) },
    { label: view.t('menuNewGroupFrame'), run: () => actions.newFrame('group', wx, wy) }
  )
  items.push(null,
    // 排布：二级菜单（智能/竖向 × 全部/选中）；框选后自动多出「选中」两项。
    layoutMenuItems(actions),
    { label: view.t('menuFit'), run: actions.fit },
    { label: live.routing === 'pcb' ? view.t('menuRoutingBezier') : view.t('menuRoutingPcb'), run: actions.toggleRouting })
  if (live.hidden.length > 0) {
    items.push({ label: `${view.t('menuShowHidden')} (${live.hidden.length})`, run: actions.showHidden })
  }
  showCtxMenu(clientX, clientY, items)
}

/** Standalone content editor for a node（菜单「编辑节点内容」）. */
export function openNoteEditor(nodeId) {
  const node = live.nodes.get(nodeId)
  if (!node) return
  const modal = $('modal')
  const card = $('modalCard')
  modal.hidden = false
  card.innerHTML = `
    <h3>${esc(node.name)} · ${esc(view.t('noteTitle'))}</h3>
    <p style="color:var(--orca-muted-foreground);font-size:12px">${esc(view.t('noteHint'))}</p>
    <textarea id="noteText" rows="6">${esc(node.note ?? '')}</textarea>
    <div class="modal-actions">
      <button class="ghost" id="fCancel">${esc(view.t('cancel'))}</button>
      <button class="primary" id="fOk">${esc(view.t('save'))}</button>
    </div>`
  const close = () => {
    modal.hidden = true
    modal.onclick = null
  }
  card.querySelector('#fCancel').addEventListener('click', close)
  modal.onclick = (e) => {
    if (e.target === modal) close()
  }
  card.querySelector('#fOk').addEventListener('click', async () => {
    const text = card.querySelector('#noteText').value
    const answer = await ask('canvas.note', { nodeId, text })
    if (answer?.ok) {
      node.note = text.trim() || undefined
      if (text.trim()) node.detail = text.trim()
      close()
      toast(`${view.t('save')} ✓`)
      draw()
    } else if (answer?.reason) toast(String(answer.reason), true)
  })
  card.querySelector('#noteText').focus()
}

function copyText(text) {
  navigator.clipboard?.writeText(text)
  toast(view.lang === 'zh' ? '流程 JSON 已复制到剪贴板' : 'Flow JSON copied to the clipboard')
}

async function editBotFile(bot, file, drawer) {
  const current = await ask('bot.file', { bot, file })
  if (!current?.ok) {
    toast(String(current?.reason || 'read failed'), true)
    return
  }
  const before = current.text ?? ''
  const sect = document.createElement('div')
  sect.className = 'sect'
  const area = document.createElement('textarea')
  area.rows = 10
  area.value = before
  area.setAttribute('aria-label', `${file}.md`)
  const diff = document.createElement('div')
  diff.className = 'diff'
  diff.hidden = true
  const btnRow = document.createElement('div')
  btnRow.className = 'btns'
  const cmp = document.createElement('button')
  cmp.className = 'ghost'
  cmp.textContent = view.t('compare')
  cmp.addEventListener('click', () => {
    diff.hidden = false
    diff.innerHTML = renderDiff(before, area.value)
  })
  const save = document.createElement('button')
  save.className = 'primary'
  save.textContent = view.t('save')
  save.addEventListener('click', async () => {
    const answer = await ask('bot.file', { bot, file, text: area.value })
    if (answer?.ok) {
      toast(`${view.t('save')} ✓`)
      openDrawer(ui.drawer)
    } else toast(String(answer?.reason || 'write failed'), true)
  })
  const cancel = document.createElement('button')
  cancel.className = 'ghost'
  cancel.textContent = view.t('cancel')
  cancel.addEventListener('click', () => sect.remove())
  btnRow.append(cmp, save, cancel)
  const title = document.createElement('h4')
  title.textContent = `${file}.md`
  sect.append(title, area, diff, btnRow)
  drawer.append(sect)
}

export function closeDrawer() {
  ui.drawer = null
  $('drawer').hidden = true
  // 关掉抽屉后小节点的快捷输入条可以回来（交互页签让位给它）。
  window.dispatchEvent(new Event('selection:changed'))
}

/** Small line diff so an edit shows what changes before it lands (doc P1-10). */
function renderDiff(before, after) {
  const a = before.split('\n')
  const b = after.split('\n')
  const out = []
  let i = 0
  let j = 0
  while (i < a.length || j < b.length) {
    if (a[i] === b[j]) {
      out.push(`  ${esc(a[i])}`)
      i++
      j++
    } else if (b.indexOf(a[i]) === -1 || j < b.length) {
      out.push(`<span class="del">- ${esc(a[i] ?? '')}</span>`)
      i++
      out.push(`<span class="add">+ ${esc(b[j] ?? '')}</span>`)
      j++
    }
    if (out.length > 400) break
  }
  return out.join('\n')
}

/** 新节点落点：与任何可见节点的卡片矩形相交就向右下步进一格（30px 错位可辨），
 *  最多 12 步后放弃（自动排布随时能收拾）。只避让视口中心连建重叠，拖放落点(at)不干预。 */
function nextFreeSpot(p) {
  const W = nodeSize({}).w + 24
  const H = nodeSize({}).h + 24
  const taken = [...live.order]
    .map((id) => live.layout.get(id) ?? (live.nodes.get(id)?._fx != null ? { x: live.nodes.get(id)._fx, y: live.nodes.get(id)._fy } : null))
    .filter(Boolean)
  let { x, y } = p
  for (let i = 0; i < 12 && taken.some((t) => Math.abs(t.x - x) < W && Math.abs(t.y - y) < H); i++) {
    x += 30
    y += 30
  }
  return { x, y }
}

// ---------- create dialog (doc P1-8: same fields as Orca's own create flow) ----------
/** `kind` preselects the segment (menu 新建 Bot/Git 任务); `prefill` fills name+purpose (复制节点). */
export async function openCreate(template, at, kind, prefill, linkFrom) {
  const modal = $('modal')
  const card = $('modalCard')
  modal.hidden = false
  // 键盘 N / 工具栏入口没有落点=视口中心：连开两次会把第二个节点叠在第一个正上
  // 面（实测：两 Bot 同坐标，后建的"凭空消失"）。往右下步进躲开已有节点。
  const positions = at ?? nextFreeSpot({ x: (-cam.x + window.innerWidth / 2) / cam.scale, y: (-cam.y + window.innerHeight / 2) / cam.scale })
  // The agent list is read live so a newly installed agent shows up here too (Orca's own rule).
  // 目录与 Agent 清单互不依赖：并行拉（串行两次 worker 往返 ~1.6s，是"点新建半天才出表单"
  // 的大头），表单先渲染、Bot 下拉稍后填。
  const installedR = ask('agent.installed', {})
  const catalogR = ask('canvas.catalog', {})
  const installed = await installedR
  const agentList = installed?.ok && installed.agents.length > 0 ? installed.agents : ['claude', 'codex', 'omp']
  card.innerHTML = `
    <h3>${esc(view.t('createTitle'))}</h3>
    <div class="seg" role="group" aria-label="${esc(view.t('createTitle'))}">
      <button data-kind="bot" aria-pressed="true">${esc(view.t('kindBot'))}</button>
      <button data-kind="worktree" aria-pressed="false">${esc(view.t('kindWorktree'))}</button>
      <button data-kind="project" aria-pressed="false">${esc(view.t('kindProject'))}</button>
      <button data-kind="chat" aria-pressed="false" title="${esc(view.t('kindChatHint'))}">${esc(view.t('kindChat'))}</button>
    </div>
    <div class="seg" id="botPickSeg" role="group" aria-label="${esc(view.t('botSource'))}">
      <button data-src="existing" aria-pressed="true">${esc(view.t('pickExisting'))}</button>
      <button data-src="new" aria-pressed="false">${esc(view.t('pickNew'))}</button>
    </div>
    <div id="rowBotPick" hidden>
      <div class="seg" id="bindScopeSeg" role="group">
        <button data-scope="unbound" aria-pressed="true">${esc(view.t('bindFilterUnbound'))}</button>
        <button data-scope="bound" aria-pressed="false">${esc(view.t('bindFilterBound'))}</button>
      </div>
      <label>${esc(view.t('pickBot'))}</label>
      <select id="fBotPick"></select>
    </div>
    <div id="rowName"><label>${esc(view.t('fName'))}</label>
    <input id="fName" value="${esc(prefill?.name ?? (template && !template.members ? template.name : ''))}" /></div>
    <div id="rowPurpose"><label>${esc(view.t('fPurpose'))}</label>
    <textarea id="fPurpose" rows="2">${esc(prefill?.purpose ?? template?.purpose ?? '')}</textarea></div>
    <div id="rowHost"><label>${esc(view.t('fHost'))}</label>
    <select id="fHost">${live.hosts.map((h) => `<option value="${esc(h.id)}">${esc(h.name || h.id)}</option>`).join('') || `<option value="local">${esc(view.t('localFirst'))}</option>`}</select></div>
    <div id="rowAgent"><label>${esc(view.t('fAgent'))}</label>
    <select id="fAgent">${agentList.map((a) => `<option value="${esc(a)}">${esc(a)}</option>`).join('')}</select></div>
    <div id="projRow" hidden>
      <label>${esc(view.t('fProject'))}</label>
      <select id="fProject">${live.projects.map((p) => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join('')}</select>
    </div>
    <div id="pathRow" hidden>
      <label>${esc(view.t('fPath'))}</label>
      <input id="fPath" placeholder="C:\\repos\\my-app" />
    </div>
    <div id="authRow"><label>${esc(view.t('fAuth'))}</label>
    <select id="fAuth"><option>${esc(view.t('authDefault'))}</option></select></div>
    <p style="color:var(--orca-muted-foreground);font-size:12px">${esc(view.t('createdHint'))}</p>
    <div class="modal-actions">
      <button class="ghost" id="fCancel">${esc(view.t('cancel'))}</button>
      <button class="primary" id="fOk">${esc(view.t('create'))}</button>
    </div>`
  kind = kind ?? 'bot'
  const seg = card.querySelectorAll('[data-kind]')
  // 目录直接读 Orca（canvas.catalog：Bot+会话，带 bound 标记）：绑定模型下未绑定的
  // Orca 会话不上画布，要在这里选「未绑定」视图接入；「已绑定」视图看已在画布上的。
  const cat = await catalogR
  if (cat && !cat.ok && cat.reason) toast(String(cat.reason), true)
  const catalog = cat?.ok ? cat : { bots: [], sessions: [] }
  const rows = {
    name: card.querySelector('#rowName'),
    purpose: card.querySelector('#rowPurpose'),
    host: card.querySelector('#rowHost'),
    agent: card.querySelector('#rowAgent'),
    project: card.querySelector('#projRow'),
    path: card.querySelector('#pathRow'),
    auth: card.querySelector('#authRow'),
    botPick: card.querySelector('#rowBotPick'),
    botSeg: card.querySelector('#botPickSeg'),
  }
  // 名册为空 → 直接进「创建全新 Bot」，别让空下拉挡路。
  let botSource = catalog.bots.length + catalog.sessions.length > 0 ? 'existing' : 'new'
  let bindScope = 'unbound'
  const botPick = card.querySelector('#fBotPick')
  const fillPick = () => {
    const want = bindScope === 'unbound'
    const bots = catalog.bots.filter((b) => want ? !b.bound : b.bound)
    const sessions = catalog.sessions.filter((s) => want ? !s.bound : s.bound)
    const groups = []
    if (bots.length) groups.push(`<optgroup label="${esc(view.t('bindGroupBots'))}">${bots
      .map((b) => `<option value="${esc(b.id)}" data-kind="bot" data-name="${esc(b.name)}">${esc(b.name)}${b.agent ? ` — ${esc(b.agent)}` : ''}${bindScope === 'bound' ? ' ' + esc(view.t('boundTag')) : ''}</option>`).join('')}</optgroup>`)
    if (sessions.length) groups.push(`<optgroup label="${esc(view.t('bindGroupSessions'))}">${sessions
      .map((s) => `<option value="${esc(s.id)}" data-kind="session" data-name="${esc(s.name)}">${esc(s.name)} — ${esc(s.agent)}${s.running ? ' ●' : ''}${bindScope === 'bound' ? ' ' + esc(view.t('boundTag')) : ''}</option>`).join('')}</optgroup>`)
    botPick.innerHTML = groups.length
      ? groups.join('')
      : `<option value="">${esc(view.t(bindScope === 'unbound' ? 'bindNoneUnbound' : 'bindNoneBound'))}</option>`
  }
  card.querySelectorAll('#bindScopeSeg [data-scope]').forEach((b) => b.addEventListener('click', () => {
    bindScope = b.dataset.scope
    card.querySelectorAll('#bindScopeSeg [data-scope]').forEach((x) => x.setAttribute('aria-pressed', String(x === b)))
    fillPick()
  }))
  fillPick()
  const sync = () => {
    seg.forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.kind === kind)))
    // 来源切换的高亮也要跟着走：以前点了「创建全新 Bot」高亮永远卡在「从已创建中选取」，看着像按钮坏了。
    card.querySelectorAll('#botPickSeg [data-src]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.src === botSource)))
    const isBot = kind === 'bot'
    rows.botSeg.hidden = !isBot
    rows.botPick.hidden = !isBot || botSource !== 'existing'
    rows.name.hidden = rows.purpose.hidden = kind === 'project' || (isBot && botSource === 'existing')
    rows.host.hidden = rows.agent.hidden = rows.auth.hidden = kind === 'project' || (isBot && botSource === 'existing')
    rows.project.hidden = kind !== 'worktree'
    rows.path.hidden = kind !== 'project'
  }
  seg.forEach((b) => b.addEventListener('click', () => {
    // 群聊：CLI/插件都没有建群权限，但画布自己有群聊大框——点了就地建框，不再只是弹提示。
    if (b.dataset.kind === 'chat') {
      close()
      void window.__canvasNewFrame?.('group', positions.x, positions.y)
      return
    }
    kind = b.dataset.kind
    sync()
  }))
  card.querySelectorAll('#botPickSeg [data-src]').forEach((b) => b.addEventListener('click', () => {
    botSource = b.dataset.src
    sync()
  }))
  sync()
  const close = () => {
    modal.hidden = true
  }
  card.querySelector('#fCancel').addEventListener('click', close)
  modal.onclick = (e) => {
    if (e.target === modal) close()
  }
  card.querySelector('#fOk').addEventListener('click', async () => {
    const okBtn = card.querySelector('#fOk')
    if (kind === 'project') {
      const path = card.querySelector('#fPath').value.trim()
      if (!path) {
        toast(view.lang === 'zh' ? '请填写项目路径' : 'a project path is required', true)
        return
      }
      okBtn.disabled = true
      okBtn.textContent = '…'
      const added = await ask('project.add', { path })
      okBtn.disabled = false
      okBtn.textContent = view.t('create')
      if (added?.ok) {
        close()
        toast(view.t('projectAdded', added.name || path))
        await window.__canvasRefresh?.()
      } else if (added?.reason) toast(String(added.reason), true)
      return
    }
    const name = card.querySelector('#fName').value.trim()
    const purpose = card.querySelector('#fPurpose').value.trim()
    if (kind === 'bot' && botSource === 'existing') {
      const opt = card.querySelector('#fBotPick').selectedOptions[0]
      const picked = opt?.value
      if (!picked) {
        toast(view.lang === 'zh' ? '请选择要接入画布的 Bot 或会话' : 'pick a bot or session to bring into the canvas', true)
        return
      }
      const label = opt.dataset.name || picked
      const okBtn2 = card.querySelector('#fOk')
      okBtn2.disabled = true
      okBtn2.textContent = '…'
      // 接入=绑定：id 已是画布节点 id（bot:<名> 或 <workspaceId>），worker 落绑定表后刷新即出现。
      const adopted = await ask('node.bind', { id: picked, x: positions.x, y: positions.y })
      okBtn2.disabled = false
      okBtn2.textContent = view.t('create')
      if (adopted?.ok) {
        close()
        toast(view.t('botAdopted', label))
        await window.__canvasRefresh?.()
        // 拖线落空白→接入一个现有 Bot：接入成功后从源节点自动接一条线（用户要求）。
        if (linkFrom && picked && picked !== linkFrom) await addEdge(linkFrom, picked)
      } else if (adopted?.reason) toast(String(adopted.reason), true)
      return
    }
    if (!name || !purpose) {
      toast(view.lang === 'zh' ? '名称与职责都要填写' : 'name and duty are both required', true)
      return
    }
    const input = {
      kind,
      name,
      purpose,
      agent: card.querySelector('#fAgent').value || undefined,
      hostId: card.querySelector('#fHost').value || undefined,
      x: positions.x,
      y: positions.y,
    }
    if (kind === 'worktree' && prefill?.projectName) {
      // A 项目框 opens the create form already pointed at its own project（框里建任务）.
      const sel2 = card.querySelector('#fProject')
      const hit = [...(sel2?.options ?? [])].find((o) => o.text.trim() === prefill.projectName.trim())
      if (hit) sel2.value = hit.value
    }
    if (kind === 'worktree') {
      input.projectId = card.querySelector('#fProject')?.value || undefined
      if (!input.projectId) {
        toast(view.lang === 'zh' ? '请选择项目' : 'pick a project', true)
        return
      }
    }
    if (template && !template.members) input.template = template.id
    const ok = card.querySelector('#fOk')
    ok.disabled = true
    ok.textContent = '…'
    const answer = await ask('node.create', input)
    ok.disabled = false
    ok.textContent = view.t('create')
    if (answer?.ok) {
      close()
      // 秒回：sending=卡片在后台代发（canvas.offerSent 推送时再报确认会话），
      // 不再把整条代发链 (~2-10s) 挡在按钮上。
      toast(
        answer.sending
          ? view.t('createdSending')
          : answer.pendingCard
            ? `${view.t('created')} — ${view.t('createdHint')}`
            : view.t('wtCreated')
      )
      // 拖线落空白→就地新建：刷新让新节点先出现在画布上，再从源节点接一条线过去。
      // 占位卡节点 id = offer:<key>，Git 任务节点 id = worktreeId（worker.node.create 返回）。
      if (linkFrom) {
        const nid = answer.worktreeId ?? (answer.key ? `offer:${answer.key}` : null)
        if (nid && nid !== linkFrom) {
          await window.__canvasRefresh?.()
          await addEdge(linkFrom, nid)
        }
      }
    } else if (answer?.reason) {
      toast(String(answer.reason), true)
    }
  })
  card.querySelector('#fName').focus()
}

/** 拖线松手落在空白处的菜单：与右键空白画布同款的「新建四项」，选完就地建节点并自动连线。 */
export function openLinkDropMenu(detail, actions) {
  const { from, x, y, clientX, clientY } = detail
  const items = [
    { label: view.t('menuNewBot'), run: () => openCreate(null, { x, y }, 'bot', undefined, from) },
    { label: view.t('menuNewWt'), run: () => openCreate(null, { x, y }, 'worktree', undefined, from) },
    null,
    { label: view.t('menuNewProjectFrame'), run: () => actions.newFrame('project', x, y) },
    { label: view.t('menuNewGroupFrame'), run: () => actions.newFrame('group', x, y) },
  ]
  showCtxMenu(clientX, clientY, items)
}

// ---------- flow import (doc P1-14) ----------
export function openFlowImport() {
  const modal = $('modal')
  const card = $('modalCard')
  modal.hidden = false
  card.innerHTML = `
    <h3>${esc(view.t('importFlow'))}</h3>
    <p style="color:var(--orca-muted-foreground);font-size:12px">${esc(view.t('flowImportHint'))}</p>
    <textarea id="flowJson" rows="8" aria-label="${esc(view.t('importFlow'))}"></textarea>
    <div class="modal-actions">
      <button class="ghost" id="fCancel">${esc(view.t('cancel'))}</button>
      <button class="primary" id="fOk">${esc(view.t('save'))}</button>
    </div>`
  const close = () => {
    modal.hidden = true
  }
  card.querySelector('#fCancel').addEventListener('click', close)
  card.querySelector('#fOk').addEventListener('click', async () => {
    let payload
    try {
      payload = JSON.parse(card.querySelector('#flowJson').value)
    } catch {
      toast('JSON parse error', true)
      return
    }
    const answer = await ask('flow.import', { name: payload.name ?? 'flow', members: payload.members ?? [], edges: payload.edges ?? [] })
    if (answer?.ok) {
      close()
      await window.__canvasReloadTemplates?.()
      toast(view.t('groupSaved'))
    } else if (answer?.reason) toast(String(answer.reason), true)
  })
}

// Offline UI contract tests. The VM gets a minimal in-memory DOM and an API stub.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'

const file = (name) => readFileSync(new URL('../public/' + name, import.meta.url), 'utf8')
const app = file('app.js').split('boot().catch(')[0]
const neon = { provider: 'agy', account: 'default', model: 'gemini-4-neon-high', effort: 'high' }

function fixture({
  onSettings,
  onReadState,
  onQuotaRefresh,
  onConfirm,
  onReply,
  onAnswer,
  onAccept,
  onReview,
  priorVisit,
  compact = false,
  viewPrefs,
} = {}) {
  const nodes = new Map()
  const storage = new Map()
  if (viewPrefs) storage.set('ad.taskView', JSON.stringify(viewPrefs))
  if (priorVisit) storage.set('ad.overview.v1', priorVisit)
  const $ = (id) => {
    if (!nodes.has(id))
      nodes.set(id, {
        dataset: {},
        style: {},
        value: '',
        innerHTML: '',
        scrollTop: 0,
        scrollHeight: 200,
        clientHeight: 75,
        classList: { add() {}, remove() {} },
        addEventListener() {},
        focus() {},
        querySelector() {
          return null
        },
        showModal() {
          this.open = true
        },
        close() {
          this.open = false
        },
        insertAdjacentHTML(_, value) {
          this.innerHTML = value + this.innerHTML
        },
      })
    return nodes.get(id)
  }
  const dev = { kind: 'ssh', id: 'dev', alias: 'dev', name: '云端', path: '/srv/demo' }
  const wsl = { kind: 'wsl', id: 'local', alias: 'Ubuntu', name: '本机 Ubuntu', path: '' }
  const item = {
    hostId: 'dev',
    id: 'ext-4',
    title: '远端菜单检查',
    path: dev.path,
    tool: 'codex',
    source: 'vscode',
    pid: 123,
    tty: 'pts/9',
    bridgeReady: true,
    historyRef: 'H8',
    historyTitle: '修复菜单',
    historyCount: 9,
    status: 'running',
    external: true,
  }
  const localItem = {
    ...item,
    id: 'ext-9',
    hostId: 'local',
    source: 'ssh',
    tool: 'antigravity',
    title: '本机文档检查',
    tty: 'pts/2',
    pid: 129,
    historyRef: 'H9',
    historyTitle: '整理文档',
    bridgeReady: false,
  }
  const nativeSessions = []
  const externalTask = (t) => ({
    id: 'external:' + t.hostId + '/' + t.id,
    title: t.historyTitle,
    hostId: t.hostId,
    path: t.path,
    tool: t.tool,
    status: 'connected',
    updated: new Date().toISOString(),
    terminals: [
      {
        hostId: t.hostId,
        id: t.id,
        tool: t.tool,
        role: 'external',
        external: true,
        status: 'connected',
        tty: t.tty,
        historyRef: t.historyRef,
        title: t.title,
        memberKey: t.hostId + '/' + t.id,
      },
    ],
  })
  const db = {
    naming: {},
    managerStatus: { ok: true, model: 'gemini-4-neon-high' },
    settings: { managerHostId: 'local', approval: false, manager: { ...neon } },
    hosts: [wsl, dev],
    tasks: [],
    messages: [],
    terminals: [item, localItem],
    taskView: [externalTask(item), externalTask(localItem)],
    history: {
      version: 1,
      records: 1,
      readable: 1,
      messages: 9,
      running: [],
      sources: [{ id: 'ssh:dev', name: '云端', hostId: 'dev' }],
    },
  }
  const row = {
    ref: 'H8',
    title: '<b>菜单</b>',
    path: dev.path,
    origin: 'ssh:dev',
    tool: 'codex',
    count: 9,
    messages: [{ seq: 1, role: 'user', text: '<script>' }],
    more: false,
  }
  const catalog = {
    providers: [
      {
        id: 'agy',
        name: 'AGY',
        accounts: [
          { id: 'default', name: '默认账号', configured: true },
          { id: 'alternate', name: '备用账号 · 本机 WSL', configured: false },
        ],
        models: [
          { id: 'gemini-4-neon-high', name: 'Gemini Neon (High)', efforts: ['high'] },
          { id: 'gemini-4-neon-medium', name: 'Gemini Neon (Medium)', efforts: ['medium'] },
          { id: 'gemini-other', name: 'Gemini Other', efforts: ['low', 'medium'] },
        ],
      },
      {
        id: 'codex',
        name: 'Codex',
        accounts: [{ id: 'default', name: '当前登录账号', configured: true }],
        models: [{ id: 'gpt-test', name: 'GPT Test', efforts: ['low', 'medium', 'high', 'xhigh'] }],
      },
    ],
  }
  const sends = [],
    logins = [],
    settings = []
  const fetch = async (url, request) => {
    const op = url.split('/').at(-1),
      p = JSON.parse(request.body)
    let response = {}
    if (op === 'state') {
      response = structuredClone(db)
      await onReadState?.(response)
    } else if (op === 'answerDecision' && onAnswer) response = await onAnswer(p, db)
    else if (op === 'acceptDelivery' && onAccept) response = await onAccept(p, db)
    else if (onReview && ['retryTask', 'reviewSettings', 'reviewTest'].includes(op)) response = await onReview(op, p, db)
    else if (op === 'sessions')
      response = structuredClone([...db.terminals, ...nativeSessions].filter((t) => t.hostId === p.id))
    else if (op === 'output') response = { text: 'sample' }
    else if (op === 'send') {
      sends.push(p)
      db.messages.push({ role: 'user', text: p.text, at: Date.now() })
    } else if (onReply && ['sideRead', 'sideAsk', 'sideClear', 'askReply'].includes(op))
      response = await onReply(op, p, db)
    else if (op === 'historyRead') response = row
    else if (op === 'historyList') response = { rows: [row], more: false }
    else if (op === 'managerCatalog') response = structuredClone(catalog)
    else if (op === 'quotaRefresh') await onQuotaRefresh?.(db)
    else if (op === 'managerLogin') logins.push(p)
    else if (op === 'settings') {
      settings.push(p)
      const failure = await onSettings?.(p)
      if (failure) return { ok: false, status: 400, json: async () => ({ error: failure }) }
      Object.assign(db.settings, { approval: p.approval, manager: p.manager })
    } else throw Error('Unexpected API request ' + op)
    return { ok: true, status: 200, json: async () => response }
  }
  const events = {}
  const context = {
    URL,
    URLSearchParams,
    location: { hash: '' },
    window: {
      addEventListener(type, handler) {
        events[type] = handler
      },
    },
    localStorage: {
      getItem(key) {
        return storage.get(key) ?? null
      },
      setItem(key, value) {
        storage.set(key, String(value))
      },
      removeItem(key) {
        storage.delete(key)
      },
    },
    matchMedia() {
      return { matches: compact, addEventListener() {} }
    },
    document: {
      body: { classList: { remove() {} } },
      getElementById: $,
      querySelectorAll() {
        return []
      },
      addEventListener(type, handler) {
        events[type] = handler
      },
    },
    fetch,
    setTimeout() {},
    setInterval() {},
    clearTimeout() {},
    confirm(message) {
      if (onConfirm) return onConfirm(message)
      throw Error('Unexpected confirmation')
    },
  }
  runInNewContext(
    app +
      '\nthis.ui={boot,act,sync,switchPage,leave,resumeOverview,open:()=>{returnRequested=true;return sync()}}',
    context,
  )
  const send = async (text) => {
    if (text !== undefined) $('message').value = text
    $('message').oninput()
    await $('composer').onsubmit({ preventDefault() {} })
  }
  function change(id, value) {
    $(id).value = value
    $(id).onchange({ target: $(id) })
  }
  const save = async (checked = false) =>
    $('settingsForm').onsubmit({
      preventDefault() {},
      target: { elements: { approval: { checked } } },
    })
  return {
    ...context.ui,
    document: context.document,
    events,
    $,
    db,
    nativeSessions,
    send,
    sends,
    settings,
    catalog,
    logins,
    change,
    save,
    storage,
  }
}

const future = (minutes) => new Date(Date.now() + minutes * 60000).toISOString()

// Two environments share an external task. A managed task runs alongside it,
// while the raw inventory includes terminals that have no current task.
function taskFixture() {
  const ui = fixture(),
    { db, nativeSessions } = ui
  const group = {
    ...db.taskView[0],
    id: 'group:G7',
    groupId: 'G7',
    title: '菜单联调',
    terminals: db.taskView.flatMap((t) => t.terminals),
  }
  const work = {
    hostId: 'dev',
    id: 'work-1',
    path: '/srv/demo',
    tool: 'codex',
    title: '后台执行会话',
    status: 'running',
  }
  const managed = {
    id: 'T3',
    title: '执行接口测试',
    tool: 'codex',
    hostId: 'dev',
    path: work.path,
    status: 'executing',
    updated: future(-1),
    stages: [{ role: 'work', tool: 'codex', id: work.id, status: 'running' }],
  }
  db.tasks = [
    managed,
    { ...managed, id: 'T2', title: '已归档的接口检查', status: 'done', updated: future(-90), stages: [] },
  ]
  db.taskView = [
    group,
    {
      id: managed.id,
      taskId: managed.id,
      title: managed.title,
      hostId: managed.hostId,
      path: managed.path,
      tool: managed.tool,
      status: managed.status,
      updated: managed.updated,
      terminals: [{ ...work, role: 'work', external: false, status: 'connected' }],
    },
  ]
  db.terminals.push(
    {
      hostId: 'local',
      id: 'ext-4',
      path: '/srv/shell',
      title: '普通命令行',
      tty: 'pts/77',
      pid: 770,
      tool: 'shell',
      source: 'ssh',
      status: 'idle',
      external: true,
    },
    {
      hostId: 'dev',
      id: 'ext-stale',
      path: '/srv/old',
      title: '已断线会话',
      tty: 'pts/88',
      pid: 880,
      tool: 'codex',
      source: 'ssh',
      status: 'running',
      external: true,
      stale: true,
    },
  )
  nativeSessions.push(
    work,
    { ...work, id: 'other-1', title: '独立原生会话' },
    { ...work, id: 'old-1', title: '休眠原生会话', status: 'idle' },
  )
  return ui
}

test('task tree starts expanded across environments and folds only the requested task', async () => {
  const ui = taskFixture(),
    { $, db } = ui
  await ui.sync()
  const group = db.taskView[0]
  const tree = () => $('taskTree').innerHTML
  for (const part of [
    /菜单联调/,
    /执行接口测试/,
    /云端/,
    /本机 Ubuntu|WSL/,
    /Codex/,
    /AGY/,
    /pts\/9/,
    /pts\/2/,
  ])
    assert.match(tree(), part)
  assert.match(tree(), /data-a="external"[^>]*data-id="dev\/ext-4"/)
  assert.match(tree(), /data-a="external"[^>]*data-id="local\/ext-9"/)
  assert.doesNotMatch(tree(), /local\/ext-4|ext-stale|pts\/(77|88)|已归档的接口检查/)
  $('message').value = '保留这里的输入'
  await ui.act('foldTask', group.id)
  await ui.sync()
  assert.match(tree(), /菜单联调/)
  assert.match(tree(), /执行接口测试/)
  assert.doesNotMatch(tree(), /data-a="external"[^>]*data-id="dev\/ext-4"/)
  await ui.act('foldTask', group.id)
  assert.match(tree(), /data-a="external"[^>]*data-id="dev\/ext-4"/)
  group.title = '菜单回归检查'
  await ui.sync()
  assert.match(tree(), /菜单回归检查/)
  assert.doesNotMatch(tree(), /菜单联调/)
  await ui.act('external', 'dev/ext-4')
  assert.equal($('modal').open, true)
  assert.match($('modal').innerHTML, /pts\/9/)
  assert.equal($('message').value, '保留这里的输入')
})

test('manager home counts current tasks and their terminals; activity lists tasks without duplicating raw terminals', async () => {
  const ui = taskFixture(),
    { $ } = ui
  await ui.sync()
  const home = $('stream')
    .innerHTML.replace(/<[^>]*>/g, ' ')
    .replace(/\s+/g, ' ')
  assert.match(home, /2\s*个?\s*(?:当前|活跃|进行中)?任务|任务\s*[·：:]?\s*2/)
  assert.match(home, /3\s*个?\s*(?:在线|关联|工作|AI\s*)?终端|终端\s*[·：:]?\s*3/)
  assert.match(home, /汇总任务进展/)
  assert.doesNotMatch(home, /普通命令行|已断线会话|pts\/(77|88)/)
  await ui.act('activity')
  assert.match($('activity').innerHTML, /执行接口测试/)
  assert.doesNotMatch($('activity').innerHTML, /全部终端|data-a="external"|普通命令行|已断线会话/)
})

test('sidebar, search, and terminal details display the translated session separately from the task', async () => {
  const ui = fixture(),
    { $, db } = ui
  db.taskView[0].title = '适配移动端导航'
  db.taskView[0].terminals[0].title = '菜单的触控范围'
  db.terminals[0].historyTitle = 'Mobile menu <layout>'
  await ui.sync()
  const visible = $('taskTree').innerHTML.replace(/<[^>]*>/g, ' ')
  assert.match(visible, /适配移动端导航.*菜单的触控范围.*Codex.*云端.*pts\/9/)
  assert.doesNotMatch(visible, /Mobile menu/)
  ui.switchPage('tasks')
  for (const value of ['菜单的触控', 'mobile menu']) {
    $('search').oninput({ target: { value } })
    assert.match($('rows').innerHTML, /适配移动端导航/)
    assert.doesNotMatch($('rows').innerHTML, /整理文档/)
  }
  ui.switchPage('term')
  await new Promise((resolve) => setImmediate(resolve))
  assert.match($('rows').innerHTML, /菜单的触控范围/)
  await ui.act('external', 'dev/ext-4')
  assert.match($('modal').innerHTML, /菜单的触控范围.*Mobile menu &lt;layout&gt;/)
})

test('project overview shows every current group and task, keeps pending decisions first, and escapes progress', async () => {
  const ui = taskFixture(),
    { $, db } = ui
  db.taskView[0].progress = '已验证导航 <script> 与侧栏'
  db.taskView[1].progress = '核心接口已通过'
  for (const id of ['T4', 'T5', 'T6', 'T7']) {
    db.taskView.push({
      ...db.taskView[1],
      id,
      taskId: id,
      title: '接口回归 ' + id,
      progress: '',
      status: id === 'T7' ? 'review' : 'queued',
      updated: id === 'T7' ? future(-40) : '',
      terminals: [],
    })
  }
  await ui.sync()
  const home = () => $('stream').innerHTML
  assert.match(home(), /项目进度总览.*6 个任务.*3 个关联终端.*1 项待处理/)
  assert.equal(home().match(/class="brief"/g).length, 6)
  assert.match(
    home(),
    /接口回归 T7.*待确认方案.*菜单联调.*执行接口测试.*接口回归 T4.*接口回归 T5.*接口回归 T6/,
  )
  assert.match(home(), /data-a="groupInfo" data-id="group:G7".*已验证导航 &lt;script&gt; 与侧栏.*已连接/)
  assert.match(home(), /data-a="detail" data-id="T3".*核心接口已通过.*<time datetime="[^"]+".*更新.*执行中/)
  assert.match(home(), /暂无更新时间/)
  assert.doesNotMatch(home(), /<script>|专注|spotlight|已归档的接口检查/)
  db.taskView[0].progress = '导航已验收'
  db.tasks[0].connectionError = '掉线'
  await ui.sync()
  assert.match(home(), /2 项待处理.*执行接口测试.*未连接.*菜单联调.*导航已验收/)
  assert.doesNotMatch(home(), /执行中|已验证导航/)
  await ui.act('groupInfo', 'group:G7')
  assert.match($('modal').innerHTML, /菜单联调.*导航已验收.*远端菜单检查.*本机文档检查/)
  assert.equal(ui.sends.length, 0)
})

test('connected sessions do not imply execution, and an empty overview has useful next actions', async () => {
  const ui = fixture({ compact: true }),
    { $, db } = ui
  await ui.sync()
  assert.match($('stream').innerHTML, /项目进度总览.*暂无进展记录.*已连接/)
  assert.doesNotMatch($('stream').innerHTML, /执行中|运行中|专注/)
  db.taskView = []
  await ui.sync()
  assert.match($('stream').innerHTML, /项目进度总览.*暂无当前任务.*连接服务器/)
  assert.equal($('focusBar').hidden, true)
})

test('chat offers all projects and pending decisions without targeting a message or hiding quotas', async () => {
  const ui = taskFixture(),
    { $, db } = ui
  db.taskView.push({
    ...db.taskView[1],
    id: 'T4',
    taskId: 'T4',
    title: '待确认排版',
    status: 'review',
    terminals: [],
  })
  db.messages.push({ role: 'user', text: '在聊天中保留待处理入口', at: Date.now() })
  await ui.sync()
  const tree = () => $('taskTree').innerHTML
  assert.ok(tree().indexOf('待确认排版') < tree().indexOf('菜单联调'))
  assert.match($('focusBar').innerHTML, /待确认方案.*1 项待处理.*data-a="overview".*全部项目/)
  assert.match(tree(), /查看项目详情 · 菜单联调/)
  assert.doesNotMatch(tree(), /spotlight|专注/)
  $('message').value = '保留原始草稿'
  $('stream').scrollTop = 52
  await ui.act('overview')
  assert.match($('focusBar').innerHTML, /返回主对话/)
  assert.match($('stream').innerHTML, /项目进度总览.*待确认排版.*菜单联调/)
  db.taskView[0].progress = '移动端检查完毕'
  await ui.sync()
  assert.match($('stream').innerHTML, /移动端检查完毕/)
  await ui.act('overview')
  assert.match($('stream').innerHTML, /在聊天中保留待处理入口/)
  assert.equal($('stream').scrollTop, 52)
  await ui.act('page', 'tasks')
  assert.match($('rows').innerHTML, /待确认排版.*菜单联调.*移动端检查完毕.*执行接口测试/)
  ui.switchPage('chat')
  assert.equal($('inspector').hidden, false)
  assert.equal($('message').value, '保留原始草稿')
  await ui.act('attention')
  assert.match($('rows').innerHTML, /待确认排版/)
  assert.doesNotMatch($('rows').innerHTML, /菜单联调|执行接口测试/)
  ui.switchPage('chat')
  await ui.send()
  assert.deepEqual(ui.sends, [{ text: '保留原始草稿' }])
  db.taskView.pop()
  await ui.sync()
  assert.equal($('focusBar').hidden, false)
  assert.match($('focusBar').innerHTML, /全部项目 · 2/)
  assert.doesNotMatch($('focusBar').innerHTML, /待处理/)
  assert.match(tree(), /执行接口测试/)
  assert.equal($('quotas').hidden, false)
})

function returning(options) {
  const ui = fixture(options)
  const { db } = ui
  db.outcomes = []
  db.messages = [{ id: 'a', role: 'manager', text: '原主对话', at: future(-90) }]
  db.taskView.forEach((node, i) => {
    Object.assign(node, { trackKey: 'key' + i, revision: 'old', attention: '', progress: '初次记录' })
  })
  db.tasks = db.taskView.map((n, i) => ({
    id: 'T' + i,
    title: n.title,
    hostId: n.hostId,
    goal: '原目标',
    events: [],
    stages: [{ role: 'work', key: 'test', id: 's' + i, tool: 'codex' }],
    status: 'observing',
  }))
  db.taskView.forEach((n, i) => {
    n.taskId = db.tasks[i].id
  })
  return ui
}

test('return automatically shows changes and unresolved decisions without overwriting a target or draft', async () => {
  const ui = returning()
  const { db, $, storage } = ui
  const page = () => $('stream').innerHTML
  await ui.open()
  assert.match(page(), /项目进度总览.*首次查看/)
  await ui.act('overview')
  await ui.act('external', 'dev/ext-4')
  await ui.act('askTerminal', 'dev/ext-4')
  const context = $('context').innerHTML
  $('message').value = '不要覆盖草稿'
  $('stream').scrollTop = 49
  ui.leave()
  const saved = storage.get('ad.overview.v1')
  assert.doesNotMatch(saved, /草稿|初次记录|菜单|原目标|原主对话|H8|pts|dev|srv/)
  Object.assign(db.taskView[0], {
    status: 'review',
    attention: 'decision',
    revision: 'new',
    progress: '确认申请',
  })
  Object.assign(db.taskView[1], {
    status: 'observing',
    attention: 'verify',
    revision: 'wait',
    progress: '请核实',
  })
  await ui.sync()
  ui.leave()
  assert.equal(storage.get('ad.overview.v1'), saved)
  await ui.resumeOverview()
  assert.match(page(), /项目进度总览.*待决策 1.*待核实 1.*离开后.*2 项变化.*确认申请.*请核实/)
  assert.match($('taskTree').innerHTML, /待确认方案.*待核实/)
  assert.equal($('message').value, '不要覆盖草稿')
  assert.equal($('context').innerHTML, context)
  await ui.sync()
  assert.match(page(), /2 项变化/)
  await ui.act('markRead')
  assert.match(page(), /待决策 1.*待核实 1.*暂无新进展/)
  await ui.act('overview')
  assert.match(page(), /原主对话/)
  assert.equal($('stream').scrollTop, 49)
  assert.equal(ui.sends.length, 0)
})

test('first visit and reopening retain new delivery when the last active task leaves the tree', async () => {
  for (const reopen of [false, true]) {
    let ui = returning()
    ui.db.taskView.pop()
    await ui.open()
    if (reopen) {
      ui.leave()
      ui = returning({ priorVisit: ui.storage.get('ad.overview.v1') })
    }
    ui.db.taskView = []
    ui.db.outcomes = [
      { trackKey: 'key0', taskId: 'T0', revision: 'done', status: 'done', progress: '当前 <报告>' },
      {
        trackKey: 'older',
        taskId: 'T1',
        revision: 'older',
        updated: future(-300),
        status: 'done',
        progress: '以前的报告',
      },
    ]
    await ui.open()
    assert.match(ui.$('stream').innerHTML, /1 项变化.*1 项新交付.*当前 &lt;报告&gt;.*看报告/)
    assert.doesNotMatch(ui.$('stream').innerHTML, /以前的报告|<报告>/)
    await ui.act('markRead')
    assert.doesNotMatch(ui.$('stream').innerHTML, /当前 &lt;报告&gt;/)
    assert.equal(ui.sends.length, 0)
  }
})

test('only a page departure triggers the automatic overview, not a visible window blur', async () => {
  const ui = returning()
  const { events, document, $, storage } = ui
  await ui.boot()
  await ui.act('overview')
  const original = storage.get('ad.overview.v1')
  await events.blur?.()
  await events.focus?.()
  assert.equal(storage.get('ad.overview.v1'), original)
  assert.match($('stream').innerHTML, /原主对话/)
  document.hidden = true
  await events.visibilitychange()
  ui.db.taskView[1].revision = 'updated'
  document.hidden = false
  await events.visibilitychange()
  assert.match($('stream').innerHTML, /项目进度总览.*1 项变化/)
})

test('leaving twice keeps unread changes until they are explicitly acknowledged', async () => {
  const ui = returning()
  const { $, db, storage } = ui
  await ui.open()
  db.taskView[0].revision = 'first change'
  await ui.sync()
  ui.leave()
  await ui.resumeOverview()
  assert.match($('stream').innerHTML, /1 项变化/)
  const baseline = storage.get('ad.overview.v1')
  ui.leave()
  db.taskView[1].revision = 'second change'
  await ui.resumeOverview()
  assert.match($('stream').innerHTML, /2 项变化/)
  assert.equal(storage.get('ad.overview.v1'), baseline)
  await ui.act('markRead')
  assert.match($('stream').innerHTML, /暂无新进展/)
})

test('returning while editing keeps the main conversation and shows a way to inspect changes', async () => {
  const ui = returning()
  const { $, db } = ui
  await ui.sync()
  ui.document.activeElement = $('message')
  $('message').value = '正在编辑'
  ui.leave()
  db.taskView[0].revision = 'changed'
  await ui.resumeOverview()
  await ui.sync()
  assert.match($('stream').innerHTML, /原主对话/)
  assert.match($('focusBar').innerHTML, /1 项变化/)
  assert.equal($('message').value, '正在编辑')
  await ui.act('overview')
  assert.match($('stream').innerHTML, /1 项变化/)
})

test('the return strip preserves the transcript position across pages', async () => {
  const ui = returning()
  const { $, db } = ui
  await ui.sync()
  $('stream').scrollTop = 47
  ui.switchPage('tasks')
  $('stream').scrollTop = 0
  db.taskView[0].revision = 'new'
  await ui.sync()
  await ui.act('returnProjects')
  assert.match($('stream').innerHTML, /1 项变化/)
  await ui.act('overview')
  assert.match($('stream').innerHTML, /原主对话/)
  assert.equal($('stream').scrollTop, 47)
})

test('a successful submission followed by a failed poll cannot refill or resend the composer', async () => {
  let offline = false
  const ui = returning({
    onReadState() {
      if (offline) throw Error('offline')
    },
  })
  const { $, sends } = ui
  await ui.sync()
  await ui.act('external', 'dev/ext-4')
  await ui.act('askTerminal', 'dev/ext-4')
  offline = true
  await ui.send('只发一次')
  assert.equal($('message').value, '')
  assert.equal($('context').innerHTML, '')
  assert.match($('toast').textContent, /已提交.*不要重复/)
  await ui.send()
  assert.equal(sends.length, 1)
  offline = false
  await ui.sync()
  assert.match($('stream').innerHTML, /只发一次/)
})

test('task details refresh before the first stage exists and as it arrives', async () => {
  const ui = returning()
  const { db, $ } = ui
  const task = db.tasks[0]
  task.stages = []
  task.status = db.taskView[0].status = 'starting'
  await ui.sync()
  await ui.act('detail', 'T0')
  task.status = db.taskView[0].status = 'dispatchBlocked'
  task.dispatchIssue = { reason: '需要等待额度' }
  await ui.sync()
  assert.match($('modal').innerHTML, /需要等待额度.*重新派发/)
  task.status = db.taskView[0].status = 'executing'
  task.stages.push({ role: 'work', tool: 'codex', id: 's', output: '第一条输出' })
  await ui.sync()
  assert.match($('modal').innerHTML, /第一条输出/)
})

test('marking changes read preserves an unaccepted report, review is a draft and accepting only records this version', async () => {
  const accepted = []
  const ui = returning({
    onAccept(p, db) {
      accepted.push(p)
      delete db.outcomes[0].deliveryKey
      db.tasks[0].acceptedAt = new Date().toISOString()
      return { ok: true }
    },
  })
  const { db, $ } = ui
  await ui.open()
  ui.leave()
  db.tasks[0].status = 'done'
  db.taskView.shift()
  db.outcomes = [
    {
      trackKey: 'key0',
      taskId: 'T0',
      status: 'done',
      revision: 'new',
      deliveryKey: 'report1',
      progress: '回归通过',
    },
  ]
  await ui.resumeOverview()
  assert.match($('stream').innerHTML, /1 项待验收.*1 项新交付/)
  await ui.act('markRead')
  assert.match($('stream').innerHTML, /暂无新进展.*回归通过.*待验收/)
  await ui.act('detail', 'T0')
  assert.match($('modal').innerHTML, /起草独立审查.*确认验收/)
  await ui.act('draftReview', 'T0')
  assert.match($('message').value, /T0 另开一个 Codex 代码审查会话/)
  assert.deepEqual(accepted, [])
  await ui.act('detail', 'T0')
  await ui.act('acceptDelivery', 'T0', {})
  assert.deepEqual(accepted, [{ id: 'T0', key: 'report1' }])
  assert.equal(ui.sends.length, 0)
  assert.match($('message').value, /T0 另开/)
  await ui.send()
  assert.equal(ui.sends.length, 0)
})

test('review state, model rationale and explicit retry stay out of the main conversation', async () => {
  const calls = []
  const ui = returning({
    onReview: (op, p, db) => {
      calls.push([op, p])
      if (op === 'reviewSettings') db.reviewProvider = { enabled: true, configured: true }
    },
  })
  const { db, $ } = ui
  db.reviewProvider = { enabled: false, configured: false }
  const t = db.tasks[0]
  t.status = 'reviewBlocked'
  t.stages[0].selection = {
    model: 'gpt-6.2-sol',
    difficulty: 'simple',
    effort: 'medium',
    reason: '明确范围',
    quota: { source: 'local', week: 42 },
  }
  t.audit = {
    state: 'blocked',
    reason: '未配置',
    key: 'key-1',
    code: 'CONFIG',
    repairs: 1,
    limit: 3,
    rounds: [
      {
        selection: { model: 'deepseek-flash' },
        version: 'a1',
        verdict: 'fail',
        summary: '<script>',
        findings: [{ file: 'index.js', line: 1, issue: '缺边界处理', fix: '检查空值' }],
      },
    ],
  }
  Object.assign(db.taskView[0], { status: t.status, attention: 'verify', progress: t.audit.reason })
  await ui.open()
  assert.match($('stream').innerHTML, /审查暂停/)
  $('message').value = '原有草稿'
  await ui.act('detail', t.id)
  const content = $('modal').innerHTML
  assert.match(
    content,
    /&lt;script&gt;.*index.js.*缺边界处理.*gpt-6.2-sol.*本机同账号.*本周剩余 42%.*配置普通审查.*重试审查/,
  )
  assert.doesNotMatch(content, /确认验收|<script>/)
  await ui.act('reviewConfig', t.id)
  assert.match($('modal').innerHTML, /reviewEndpoint.*reviewModel.*type="password".*送审地址/)
  assert.equal($('reviewDestination').textContent, 'https://api.deepseek.com/chat/completions')
  $('reviewApiKey').value = 'sample-review-key'
  $('enableReview').checked = true
  await ui.act('saveReview', t.id, {})
  assert.equal($('reviewApiKey').value, '')
  await ui.act('retryTask', t.id, {})
  assert.deepEqual(calls, [
    [
      'reviewSettings',
      {
        key: 'sample-review-key',
        enabled: true,
        clear: false,
        client: 'direct',
        protocol: 'openai',
        endpoint: 'https://api.deepseek.com/chat/completions',
        model: 'deepseek-flash',
      },
    ],
    ['retryTask', { id: t.id, key: 'key-1', confirmCurrent: false }],
  ])
  assert.equal($('message').value, '原有草稿')
  assert.equal(ui.sends.length, 0)
})

test('custom review destination preview, key reset and model stay local to the settings dialog', async () => {
  const calls = []
  const ui = fixture({
    onReview(op, p, db) {
      calls.push([op, p])
      db.reviewProvider = { enabled: true, configured: true, endpoint: p.endpoint, model: p.model }
    },
  })
  const { db, $ } = ui
  db.reviewProvider = {
    enabled: true,
    configured: true,
    endpoint: 'https://gateway.invalid/review/v1/chat/completions',
    model: 'vendor/model:small',
  }
  await ui.open()
  await ui.act('reviewConfig', '')
  const addr = $('reviewEndpoint')
  assert.equal(addr.value, db.reviewProvider.endpoint)
  assert.equal($('reviewModel').value, db.reviewProvider.model)
  assert.equal($('reviewDestination').textContent, db.reviewProvider.endpoint)
  $('reviewApiKey').value = 'entered-for-old-target'
  addr.value = 'https://user:private@gateway.invalid/v1'
  addr.oninput()
  assert.equal($('reviewApiKey').value, '')
  assert.doesNotMatch($('reviewDestination').textContent, /private/)
  await assert.rejects(ui.act('saveReview', '', {}), /有效的送审地址/)
  addr.value = 'http://127.0.0.1:9900/team/v1/'
  addr.oninput()
  assert.equal($('reviewDestination').textContent, 'http://127.0.0.1:9900/team/v1/chat/completions')
  await assert.rejects(ui.act('saveReview', '', {}), /重新输入/)
  assert.deepEqual(calls, [])
  $('reviewApiKey').value = 'local-credential-1'
  $('reviewModel').value = 'local/review:fast'
  $('enableReview').checked = true
  await ui.act('saveReview', '', {})
  assert.deepEqual(calls, [
    [
      'reviewSettings',
      {
        key: 'local-credential-1',
        enabled: true,
        clear: false,
        client: 'direct',
        protocol: 'openai',
        endpoint: 'http://127.0.0.1:9900/team/v1/chat/completions',
        model: 'local/review:fast',
      },
    ],
  ])
  assert.equal($('reviewApiKey').value, '')
  assert.deepEqual(db.settings.manager, neon)
  assert.equal(ui.sends.length, 0)
  assert.equal(ui.settings.length, 0)
})

test('review protocols preview the exact direct destination and preserve unversioned full paths', async () => {
  const ui = fixture()
  const { $, db } = ui
  db.reviewProvider = { enabled: false, configured: false, endpoint: 'https://review.invalid/chat/completions' }
  await ui.open()
  await ui.act('reviewConfig', '')
  assert.match($('modal').innerHTML, /OpenAI Chat Completions.*OpenAI Responses.*Anthropic Messages.*本机直连/)
  assert.match($('modal').innerHTML, /低风险.*按钮文案.*登录权限.*Astra 深审.*网关的模型 ID.*关闭后.*暂停.*代码差异/)
  assert.equal($('reviewProtocol').value, 'openai')
  assert.equal($('reviewClient').value, 'direct')
  assert.equal($('reviewSuffix').textContent, '/v1/chat/completions')
  assert.equal($('reviewDestination').textContent, db.reviewProvider.endpoint)
  ui.change('reviewProtocol', 'anthropic')
  assert.equal($('reviewEndpoint').value, 'https://review.invalid/messages')
  ui.change('reviewProtocol', 'openai')
  assert.equal($('reviewDestination').textContent, db.reviewProvider.endpoint)
  for (const [protocol, suffix] of [
    ['openai', '/chat/completions'],
    ['responses', '/responses'],
    ['anthropic', '/messages'],
  ]) {
    ui.change('reviewProtocol', protocol)
    assert.equal($('reviewSuffix').textContent, '/v1' + suffix)
    for (const tail of ['', '/', '/v1/', '/v1/responses', '/v1/messages/', '/v1/chat/completions']) {
      $('reviewEndpoint').value = 'https://review.invalid/team' + tail
      $('reviewEndpoint').oninput()
      assert.equal($('reviewDestination').textContent, 'https://review.invalid/team/v1' + suffix)
    }
  }
  $('reviewEndpoint').value = 'http://external.invalid/'
  $('reviewEndpoint').oninput()
  assert.match($('reviewDestination').textContent, /无效/)
  assert.equal($('reviewApiKey').disabled, true)
})

test('only a committed change of review destination discards a draft key, and never reuses the stored key', async () => {
  const calls = []
  const ui = fixture({ onReview: (op, p) => calls.push([op, p]) })
  const { $, db } = ui
  db.reviewProvider = {
    enabled: true, configured: true, protocol: 'responses',
    endpoint: 'https://review.invalid/team/v1/responses', model: 'vendor/new-model',
  }
  await ui.open()
  await ui.act('reviewConfig', '')
  const key = $('reviewApiKey')
  const address = $('reviewEndpoint')
  assert.equal($('reviewProtocol').value, 'responses')
  key.value = 'typed-for-the-original-endpoint'
  key.oninput()
  address.value = 'https://review.invalid/team/v'
  address.oninput()
  address.value = 'https://review.invalid/team/v1/'
  address.oninput()
  address.onchange()
  assert.equal(key.value, 'typed-for-the-original-endpoint')
  ui.change('reviewProtocol', 'anthropic')
  assert.equal(key.value, '')
  assert.match($('reviewCredentialHint').textContent, /已清空/)
  await assert.rejects(ui.act('saveReview', '', {}), /重新输入/)
  key.value = 'for-anthropic-provider'
  key.oninput()
  address.value = 'https://another.invalid/v1'
  address.oninput()
  await assert.rejects(ui.act('saveReview', '', {}), /重新输入/)
  assert.equal(key.value, '')
  assert.deepEqual(calls, [])
})

test('saving just the address stays disabled and explicit enablement uses the saved protocol', async () => {
  const calls = []
  const ui = fixture({
    onReview(op, p, db) {
      calls.push([op, p])
      if (op === 'reviewTest')
        return { ok: true, model: db.reviewProvider.model, protocol: db.reviewProvider.protocol, elapsedMs: 72 }
      const { protocol, model, endpoint, enabled } = p
      db.reviewProvider = { protocol, model, endpoint, enabled, configured: !!p.key }
    },
  })
  const { $, db } = ui
  db.reviewProvider = { enabled: false, configured: false, endpoint: 'https://review.invalid/chat/completions' }
  await ui.open()
  await ui.act('reviewConfig', '')
  assert.equal($('reviewTest').disabled, true)
  assert.equal($('reviewSaveLabel').textContent, '仅保存设置')
  ui.change('reviewProtocol', 'anthropic')
  $('reviewEndpoint').value = 'https://review.invalid/team'
  $('reviewEndpoint').oninput()
  $('reviewModel').value = 'review-model'
  await ui.act('saveReview', '', {})
  const draft = { client: 'direct', protocol: 'anthropic', endpoint: 'https://review.invalid/team/v1/messages', model: 'review-model' }
  assert.deepEqual(calls[0], ['reviewSettings', { ...draft, key: '', clear: false, enabled: false }])
  assert.match($('toast').textContent, /已保存.*未启用/)
  await ui.act('reviewConfig', '')
  assert.equal($('reviewProtocol').value, 'anthropic')
  assert.equal($('reviewEndpoint').value, draft.endpoint)
  $('enableReview').checked = true
  $('enableReview').onchange()
  await assert.rejects(ui.act('saveReview', '', {}), /需要 API 密钥/)
  $('reviewApiKey').value = 'sample-review-key'
  $('reviewApiKey').oninput()
  assert.equal($('reviewSaveLabel').textContent, '保存并启用')
  await assert.rejects(ui.act('reviewTest', '', {}), /请先保存/)
  await ui.act('saveReview', '', {})
  assert.deepEqual(calls[1], ['reviewSettings', { ...draft, key: 'sample-review-key', clear: false, enabled: true }])
  assert.equal($('reviewApiKey').value, '')
  assert.equal($('reviewTest').disabled, false)
  assert.match($('reviewState').textContent, /已启用/)
  await ui.act('reviewTest', '', {})
  assert.deepEqual(calls[2], ['reviewTest', {}])
  assert.match($('reviewTestStatus').textContent, /连接成功.*review-model.*72 ms/)
  $('reviewModel').value = 'uncommitted'
  $('reviewModel').oninput()
  assert.equal($('reviewTest').disabled, true)
  await assert.rejects(ui.act('reviewTest', '', {}), /请先保存/)
  assert.equal(calls.length, 3)
  assert.equal(ui.sends.length, 0)
  assert.equal(ui.settings.length, 0)
})

test('a saved credential supports a connection test while ordinary reviews stay off', async () => {
  const calls = []
  const ui = fixture({
    onReview(op, p, db) {
      calls.push([op, p])
      if (op === 'reviewTest')
        return { ok: true, model: db.reviewProvider.model, protocol: db.reviewProvider.protocol, elapsedMs: 26 }
      const { protocol, model, endpoint, enabled } = p
      db.reviewProvider = { protocol, model, endpoint, enabled, configured: !!p.key }
    },
  })
  const { $, db } = ui
  db.reviewProvider = { enabled: false, configured: false, model: 'check-model' }
  await ui.open()
  await ui.act('reviewConfig', '')
  $('reviewApiKey').value = 'test-only-credential'
  $('reviewApiKey').oninput()
  await ui.act('saveReview', '', {})
  assert.equal($('modal').open, true)
  assert.equal($('enableReview').checked, false)
  assert.equal($('reviewApiKey').value, '')
  assert.equal($('reviewTest').disabled, false)
  assert.match($('reviewState').textContent, /密钥已保存.*未启用/)
  assert.match($('reviewTestStatus').textContent, /不含项目内容.*不改变启用状态/)
  await ui.act('reviewTest', '', {})
  assert.deepEqual(calls[1], ['reviewTest', {}])
  assert.match($('reviewTestStatus').textContent, /连接成功.*26 ms/)
  assert.equal(db.reviewProvider.enabled, false)
  assert.equal($('enableReview').checked, false)
  $('enableReview').checked = true
  $('enableReview').onchange()
  assert.equal($('reviewTest').disabled, false)
  assert.match($('reviewState').textContent, /保存后启用/)
  assert.equal(calls.length, 2)
  assert.equal(ui.sends.length, 0)
})

test('the OpenCode client keeps the destination and credential, and never changes the protocol implicitly', async () => {
  const calls = []
  const ui = fixture({
    onReview(op, p, db) {
      calls.push([op, p])
      if (op === 'reviewTest') return { ...db.reviewProvider, ok: true, elapsedMs: 37 }
      const { client, protocol, model, endpoint, enabled } = p
      db.reviewProvider = { client, protocol, model, endpoint, enabled, configured: true }
    },
  })
  const { $, db } = ui
  const endpoint = 'https://review.invalid/legacy/chat/completions'
  db.reviewProvider = { configured: true, enabled: false, endpoint, model: 'vendor/review' }
  await ui.open()
  await ui.act('reviewConfig', '')
  const key = $('reviewApiKey')
  key.value = 'draft-at-this-address'
  key.oninput()
  ui.change('reviewClient', 'opencode')
  assert.equal(key.value, 'draft-at-this-address')
  key.value = ''
  key.oninput()
  assert.match(key.placeholder, /沿用/)
  assert.match($('reviewClientHint').textContent, /本机 OpenCode CLI 仅支持 OpenAI Chat Completions/)
  assert.equal($('reviewDestination').textContent, endpoint)
  assert.equal($('reviewTest').disabled, true)
  await ui.act('saveReview', '', {})
  assert.deepEqual(calls[0], ['reviewSettings', {
    key: '', clear: false, client: 'opencode', protocol: 'openai', model: 'vendor/review', endpoint, enabled: false,
  }])
  assert.equal($('reviewClient').value, 'opencode')
  assert.equal($('reviewTest').disabled, false)
  await ui.act('reviewTest', '', {})
  assert.deepEqual(calls[1], ['reviewTest', {}])
  assert.match($('reviewTestStatus').textContent, /连接成功/)
  ui.change('reviewClient', 'direct')
  ui.change('reviewProtocol', 'responses')
  const before = $('reviewDestination').textContent
  ui.change('reviewClient', 'opencode')
  assert.equal($('reviewProtocol').value, 'responses')
  assert.equal($('reviewDestination').textContent, before)
  await assert.rejects(ui.act('saveReview', '', {}), /仅支持 OpenAI Chat Completions/)
  assert.equal(calls.length, 2)
})

test('a pending connection test is single-flight and cannot claim success for newly edited settings', async () => {
  const pending = Promise.withResolvers()
  let calls = 0
  const ui = fixture({
    onReview(op, p) {
      assert.equal(op, 'reviewTest')
      assert.deepEqual(p, {})
      if (++calls === 1) return pending.promise
      throw Error('请检查网络连接。')
    },
  })
  const { $, db } = ui
  db.reviewProvider = { enabled: true, configured: true, protocol: 'openai', model: 'example' }
  await ui.open()
  await ui.act('reviewConfig', '')
  const first = ui.act('reviewTest', '', {})
  await ui.act('reviewTest', '', {})
  assert.equal(calls, 1)
  ui.change('reviewProtocol', 'responses')
  pending.resolve({ ok: true, protocol: 'openai', model: 'example', elapsedMs: 38 })
  await first
  assert.doesNotMatch($('reviewTestStatus').textContent, /成功/)
  assert.equal($('reviewTest').disabled, true)
  ui.change('reviewProtocol', 'openai')
  await ui.act('reviewTest', '', {})
  assert.match($('reviewTestStatus').textContent, /失败.*请检查网络/)
  assert.equal($('reviewTest').disabled, false)
})

test('an explicit decision uses only the current question endpoint and leaves the conversation alone', async () => {
  const answers = []
  const ui = returning({
    onAnswer(p, db) {
      answers.push(p)
      Object.assign(db.taskView[0], { status: 'executing', decisionKey: '', attention: '' })
      db.tasks[0].status = 'executing'
      return { ok: true, pending: true }
    },
  })
  const { $, db } = ui
  db.tasks[0].status = 'waiting'
  Object.assign(db.taskView[0], {
    status: 'waiting',
    attention: 'decision',
    decisionKey: 'ask-1',
    question: '是否使用 <A>？',
  })
  await ui.open()
  $('message').value = '主线草稿'
  await ui.act('detail', 'T0')
  assert.match($('modal').innerHTML, /是否使用 &lt;A&gt;？.*答复原会话/)
  $('decisionText').value = '先使用 A 再核实'
  await ui.act('answerDecision', 'T0', {})
  assert.deepEqual(answers, [{ id: 'T0', key: 'ask-1', text: '先使用 A 再核实' }])
  assert.equal($('message').value, '主线草稿')
  assert.equal(ui.sends.length, 0)
})

test('a return with a modal open is not replayed by later polling', async () => {
  const ui = returning()
  await ui.sync()
  await ui.act('detail', 'T0')
  ui.leave()
  await ui.resumeOverview()
  ui.$('modal').close()
  await ui.sync()
  assert.match(ui.$('stream').innerHTML, /原主对话/)
})

test('a failed answer preflight unlocks the same question, never a changed question', async () => {
  let attempts = 0
  const ui = returning({
    onAnswer() {
      attempts++
      throw Error('无法核实')
    },
  })
  const { $, db } = ui
  db.tasks[0].status = 'waiting'
  const node = db.taskView[0]
  Object.assign(node, { status: 'waiting', attention: 'decision', decisionKey: 'ask1', question: '是否继续？' })
  await ui.sync()
  await ui.act('detail', 'T0')
  const button = {}
  $('modal').querySelector = (q) =>
    q === '[data-a="answerDecision"]' || (q === 'button:disabled' && button.disabled) ? button : null
  $('decisionText').value = '继续'
  await assert.rejects(ui.act('answerDecision', 'T0', button), /无法核实/)
  assert.equal(button.disabled, false)
  assert.equal($('decisionText').readOnly, false)
  node.decisionKey = ''
  await ui.sync()
  assert.equal(button.disabled, true)
  node.decisionKey = 'ask1'
  await ui.sync()
  assert.equal(button.disabled, false)
  assert.equal($('decisionText').value, '继续')
  node.decisionKey = 'ask2'
  node.question = '接受新方案？'
  await ui.sync()
  assert.equal(button.disabled, true)
  await ui.act('answerDecision', 'T0', button)
  assert.equal(attempts, 1)
  $('decisionText').value = ''
  await ui.sync()
  assert.match($('modal').innerHTML, /接受新方案？/)
})

function repliesFixture(options = {}) {
  const calls = []
  const saved = new Map()
  const ui = fixture({
    onConfirm: () => true,
    async onReply(op, p, db) {
      calls.push([op, p])
      const rounds = saved.get(p.id) || []
      if (op === 'sideAsk') {
        await options.onAsk?.(p)
        rounds.push({
          seq: rounds.length + 1,
          question: p.question,
          answer: '回答 <script>' + p.id,
          at: Date.now(),
        })
      }
      if (op === 'sideClear') rounds.length = 0
      saved.set(p.id, rounds)
      db.sideCounts = { ...db.sideCounts, [p.id]: rounds.length }
      if (op === 'askReply') {
        db.messages.push({ id: 'q2', role: 'user', replyTo: p.id, text: p.question, at: Date.now() })
        return {}
      }
      return { rounds: structuredClone(rounds), version: rounds.length, more: false }
    },
  })
  ui.db.messages = [
    { id: 'u', role: 'user', text: '两个项目进展如何？', at: Date.now() },
    { id: 'a', role: 'manager', text: '菜单已验收。', at: Date.now() },
    { id: 'b', role: 'manager', text: '文档待审核。', at: Date.now() },
  ]
  const input = (s) => {
    ui.$('sideInput').value = s
    ui.$('sideInput').oninput()
  }
  const submit = () => ui.$('sideComposer').onsubmit({ preventDefault() {} })
  return { ...ui, calls, input, submit }
}
test('a page return never takes the conversation away from an open side question', async () => {
  const ui = repliesFixture()
  await ui.sync()
  await ui.act('sideOpen', 'a')
  ui.input('还有哪些证据？')
  ui.leave()
  await ui.resumeOverview()
  await ui.sync()
  assert.match(ui.$('stream').innerHTML, /菜单已验收/)
  assert.equal(ui.$('sideInput').value, '还有哪些证据？')
})
test('side questions are tied to one reply and preserve the main draft, target, and quota view', async () => {
  const ui = repliesFixture()
  const { $, calls, db } = ui
  await ui.sync()
  assert.equal($('stream').innerHTML.match(/侧边对话/g).length, 2)
  await ui.act('external', 'dev/ext-4')
  await ui.act('askTerminal', 'dev/ext-4')
  $('message').value = '主线草稿'
  const attachment = $('context').innerHTML
  await ui.act('sideOpen', 'a')
  assert.equal($('inspector').hidden, true)
  assert.equal($('sideOriginal').textContent, '菜单已验收。')
  ui.input('验收依据？')
  await ui.submit()
  assert.match($('sideStream').innerHTML, /验收依据.*回答 &lt;script&gt;a/)
  assert.doesNotMatch($('stream').innerHTML, /验收依据|回答/)
  assert.deepEqual(calls[1], ['sideAsk', { id: 'a', version: 0, question: '验收依据？' }])
  ui.input('继续追问')
  await ui.act('sideOpen', 'b')
  assert.equal($('sideInput').value, '')
  assert.doesNotMatch($('sideStream').innerHTML, /验收依据/)
  ui.input('另一个草稿')
  await ui.act('sideClose')
  assert.equal($('inspector').hidden, false)
  assert.equal($('sidePanel').hidden, true)
  await ui.act('sideOpen', 'a')
  assert.equal($('sideInput').value, '继续追问')
  assert.match($('sideStream').innerHTML, /验收依据/)
  await ui.act('sideClear')
  assert.doesNotMatch($('sideStream').innerHTML, /验收依据/)
  await ui.act('sideOpen', 'b')
  assert.equal($('sideInput').value, '另一个草稿')
  await ui.act('quotas')
  assert.equal($('sidePanel').hidden, true)
  assert.equal($('inspector').hidden, false)
  assert.equal($('context').innerHTML, attachment)
  assert.equal($('message').value, '主线草稿')
  assert.equal(db.messages.length, 3)
  assert.deepEqual(ui.sends, [])
})
test('a delayed side answer cannot jump to a different source or duplicate on submit', async () => {
  let finish
  const ui = repliesFixture({
    onAsk: () =>
      new Promise((resolve) => {
        finish = resolve
      }),
  })
  await ui.sync()
  await ui.act('sideOpen', 'a')
  ui.input('测试追问')
  const result = ui.submit()
  await ui.submit()
  await ui.act('sideOpen', 'b')
  finish()
  await result
  assert.equal(ui.calls.filter(([op]) => op === 'sideAsk').length, 1)
  assert.doesNotMatch(ui.$('sideStream').innerHTML, /测试追问/)
  await ui.act('sideOpen', 'a')
  assert.match(ui.$('sideStream').innerHTML, /测试追问/)
})
test('a failed side request preserves the question and never falls back to the dispatcher', async () => {
  const ui = repliesFixture({
    onAsk: async () => {
      throw Error('暂时无法连接')
    },
  })
  await ui.sync()
  await ui.act('sideOpen', 'b')
  ui.input('如何审核？')
  await ui.submit()
  assert.equal(ui.$('sideInput').value, '如何审核？')
  assert.match(ui.$('sideStatus').innerHTML, /暂时无法连接/)
  assert.equal(ui.sends.length, 0)
})
test('main follow-up quotes the selected answer, bypasses dispatch and can be unpinned', async () => {
  const ui = repliesFixture()
  await ui.sync()
  await ui.act('replyMain', 'a')
  assert.match(ui.$('context').innerHTML, /引用回复.*菜单已验收/)
  await ui.send('是哪个版本？')
  assert.deepEqual(ui.calls, [['askReply', { id: 'a', question: '是哪个版本？' }]])
  assert.equal(ui.sends.length, 0)
  assert.match(ui.$('stream').innerHTML, /quoted-reply.*菜单已验收.*是哪个版本/)
  await ui.act('replyMain', 'b')
  await ui.act('unpin')
  await ui.send('新消息')
  assert.deepEqual(ui.sends, [{ text: '新消息' }])
})
test('legacy single-project preferences cannot hide tasks, folds and ordering survive reconnects', async () => {
  const ui = fixture({ viewPrefs: { solo: 'dev/ext-4', folded: ['dev/ext-4'] } }),
    { $, db } = ui
  await ui.sync()
  const [one, two] = db.taskView
  const tree = () => $('taskTree').innerHTML
  assert.match(tree(), /修复菜单.*整理文档/)
  assert.doesNotMatch(tree(), /远端菜单检查/)
  assert.equal($('quotas').hidden, false)
  db.taskView.reverse()
  one.id = 'reconnected'
  await ui.sync()
  assert.ok(tree().indexOf('修复菜单') < tree().indexOf('整理文档'))
  assert.doesNotMatch(tree(), /远端菜单检查/)
  await ui.act('foldAll')
  assert.doesNotMatch(tree(), /远端菜单检查|本机文档检查/)
  await ui.act('foldAll')
  assert.match(tree(), /远端菜单检查.*本机文档检查/)
  db.taskView = [two]
  await ui.sync()
  assert.match(tree(), /整理文档/)
  assert.equal($('focusBar').hidden, true)
  assert.equal($('quotas').hidden, false)
})

test('task list defaults to current tasks and only shows completed records with the history filter', async () => {
  const ui = taskFixture(),
    { $ } = ui
  await ui.sync()
  ui.switchPage('tasks')
  const rows = () => $('rows').innerHTML
  assert.match(rows(), /菜单联调/)
  assert.match(rows(), /执行接口测试/)
  assert.doesNotMatch(rows(), /已归档的接口检查/)
  const past = $('list').innerHTML.match(/<option[^>]*value="(past|done)"/)?.[1]
  assert.ok(past, 'the task filter offers completed records')
  ui.change('scope', past)
  assert.match(rows(), /已归档的接口检查/)
  assert.doesNotMatch(rows(), /菜单联调|执行接口测试/)
  ui.change('scope', 'all')
  assert.match(rows(), /菜单联调/)
  assert.doesNotMatch(rows(), /已归档的接口检查/)
})

test('session list defaults to task terminals and running native sessions; ordinary shells are opt-in', async () => {
  const ui = taskFixture(),
    { $ } = ui
  await ui.sync()
  ui.switchPage('term')
  await new Promise((resolve) => setImmediate(resolve))
  const rows = () => $('rows').innerHTML
  assert.match(rows(), /data-id="dev\/ext-4"/)
  assert.match(rows(), /data-id="local\/ext-9"/)
  assert.match(rows(), /独立原生会话/)
  assert.doesNotMatch(rows(), /休眠原生会话|local\/ext-4|ext-stale|pts\/(77|88)/)
  await ui.act('moreSessions')
  assert.match(rows(), /local\/ext-4|pts\/77/)
  await ui.act('moreSessions')
  assert.doesNotMatch(rows(), /local\/ext-4|pts\/77/)
  assert.match(rows(), /独立原生会话/)
})

test('organize opens a task title and terminal selection for new and existing groups without sending a task', async () => {
  const ui = taskFixture(),
    { $ } = ui
  await ui.sync()
  for (const id of ['', ui.db.taskView[0].groupId]) {
    await ui.act('organize', id)
    assert.equal($('modal').open, true)
    const html = $('modal').innerHTML
    assert.match(html, /id="groupTitle"/)
    assert.match(html, /type="checkbox"/)
    if (id) assert.match(html + ' ' + $('groupTitle').value, /菜单联调/)
    await ui.act('close')
  }
  assert.deepEqual(ui.sends, [])
})

const quotas = () => ({
  refreshing: false,
  accounts: [
    {
      provider: 'agy',
      account: 'default',
      period: '5h',
      name: 'sample-one',
      status: 'ok',
      remaining: 75,
      resetAt: future(73),
      updatedAt: future(-1),
      groupName: 'Gemini',
      weeklyRemaining: 62,
      weeklyResetAt: future(3850),
      groups: [
        { name: 'Gemini', remaining: 75, resetAt: future(73) },
        {
          name: 'Claude',
          remaining: 23,
          resetAt: future(41),
          weeklyRemaining: 18,
          weeklyResetAt: future(5300),
        },
      ],
    },
    {
      provider: 'agy',
      account: 'alternate',
      period: '5h',
      name: 'sample-two',
      status: 'ok',
      remaining: 0,
      resetAt: future(19),
      weeklyRemaining: 76,
      weeklyResetAt: future(3000),
      detail: '服务器额度 · 本机未登录',
      localSignedIn: false,
    },
    {
      provider: 'codex',
      account: 'default',
      period: 'week',
      name: 'sample-three',
      status: 'ok',
      remaining: 85.5,
      resetAt: future(1500),
    },
  ],
})
function quotaCard($, key) {
  return $('quotas').innerHTML.match(
    new RegExp('<article[^>]*data-account="' + key + '"[^>]*>[\\s\\S]*?</article>'),
  )[0]
}
function quotaMeters($, key) {
  return [...quotaCard($, key).matchAll(/<progress aria-label="([^"]+)" max="100" value="([^"]+)">/g)].map(
    ([, label, amount]) => [label, Number(amount)],
  )
}

test('quota rail shows both AGY time windows and only the weekly Codex window; manager names come from state', async () => {
  const ui = fixture(),
    { $ } = ui
  ui.db.quotas = quotas()
  await ui.sync()
  assert.equal($('inspector').hidden, false)
  assert.equal($('quotas').hidden, false)
  assert.match($('pageTitle').innerHTML, /本机 AGY · sample-one/)
  assert.match($('pageTitle').innerHTML, /切换到本机 AGY sample-two/)
  assert.equal($('quotas').innerHTML.match(/<article /g).length, 3)
  const primary = quotaCard($, 'agy-default')
  assert.match(primary, /sample-one.*当前.*75%/)
  assert.match(primary, /AGY · Gemini · 5 小时/)
  assert.match(primary, /后重置/)
  assert.match(primary, /周剩余 62%/)
  assert.deepEqual(quotaMeters($, 'agy-default'), [
    ['sample-one AGY · Gemini · 5 小时剩余', 75],
    ['sample-one AGY · Gemini · 每周剩余', 62],
  ])
  assert.match(primary, /更新/)
  assert.doesNotMatch(primary, /Claude/)
  const secondary = quotaCard($, 'agy-alternate')
  assert.match(secondary, /sample-two.*0%/)
  assert.deepEqual(quotaMeters($, 'agy-alternate'), [
    ['sample-two AGY · 5 小时剩余', 0],
    ['sample-two AGY · 每周剩余', 76],
  ])
  assert.match(secondary, /quota-card low.*quota-week normal/)
  assert.match(secondary, /服务器额度 · 本机未登录/)
  assert.doesNotMatch(secondary, /当前/)
  const codex = quotaCard($, 'codex-default')
  assert.match(codex, /sample-three.*85.5%.*Codex · 每周额度/)
  assert.doesNotMatch(codex, /5 小时|5h|周剩余/)
  assert.deepEqual(quotaMeters($, 'codex-default'), [['sample-three Codex · 每周额度剩余', 85.5]])
  await ui.act('quotaGroups', 'agy-default')
  await ui.sync()
  assert.match(quotaCard($, 'agy-default'), /Claude.*23%.*周剩余 18%/)
  assert.deepEqual(quotaMeters($, 'agy-default').slice(2), [
    ['sample-one AGY · Claude · 5 小时剩余', 23],
    ['sample-one AGY · Claude · 每周剩余', 18],
  ])
  assert.match(secondary, /data-a="quotaLogin" data-id="alternate"/)
  await ui.act('quotaLogin', 'alternate')
  assert.match($('managerAccount').innerHTML, /sample-one · Windows.*sample-two · 本机 WSL/)
  assert.doesNotMatch($('managerAccount').innerHTML, /默认账号|备用账号/)
  assert.equal($('managerAccount').value, 'alternate')
  assert.match($('managerLogin').textContent, /本机 WSL/)
  assert.equal(ui.logins.length, 0)
  assert.equal($('managerLogin').hidden, false)
  assert.equal($('settingsSave').disabled, true)
  await ui.act('close')
  ui.catalog.providers[0].accounts[1].configured = true
  ui.db.quotas.accounts[1].localSignedIn = true
  $('message').value = '继续写草稿'
  await ui.act('switchAccount')
  assert.match($('pageTitle').innerHTML, /本机 AGY · sample-two/)
  assert.match(quotaCard($, 'agy-alternate'), /当前/)
  assert.doesNotMatch(quotaCard($, 'agy-alternate'), /quotaLogin/)
  assert.doesNotMatch(quotaCard($, 'agy-default'), /当前/)
  assert.equal($('message').value, '继续写草稿')
  ui.db.settings.manager = { provider: 'codex', account: 'default', model: 'gpt-test', effort: 'high' }
  await ui.sync()
  assert.match(quotaCard($, 'codex-default'), /当前/)
  await ui.act('quotaLogin', 'default')
  assert.equal($('managerProvider').value, 'agy')
  assert.equal($('managerModel').value, 'gemini-4-neon')
  assert.equal(ui.db.settings.manager.provider, 'codex')
})

test('missing, mismatched, signed-out and stale accounts do not present fabricated or current values', async () => {
  const ui = fixture(),
    { $ } = ui
  await ui.sync()
  assert.match($('quotas').innerHTML, /暂无数据/)
  assert.doesNotMatch($('quotas').innerHTML, /%|<progress/)
  ui.db.quotas = quotas()
  const [first, second, third] = ui.db.quotas.accounts
  Object.assign(first, { status: 'mismatch', name: '<sample>', detail: '<message>' })
  Object.assign(second, { status: 'signed_out' })
  third.period = '5h'
  await ui.sync()
  assert.match($('quotas').innerHTML, /账号不匹配.*未登录.*暂无数据/)
  assert.doesNotMatch($('quotas').innerHTML, /%|<progress|<sample>|<message>/)
  assert.match($('pageTitle').innerHTML, /&lt;sample&gt;/)
  Object.assign(first, { status: 'ok', remaining: null, weeklyRemaining: null })
  Object.assign(second, { status: 'loading' })
  Object.assign(third, { period: 'week', status: 'stale', resetAt: future(-1) })
  await ui.sync()
  assert.doesNotMatch(quotaCard($, 'agy-default'), /%|<progress/)
  assert.match(quotaCard($, 'agy-alternate'), /读取中/)
  assert.match(quotaCard($, 'codex-default'), /上次.*85.5%.*待刷新/)
  Object.assign(first, {
    status: 'unavailable',
    remaining: null,
    resetAt: future(-2),
    weeklyRemaining: 26,
    weeklyResetAt: future(2200),
  })
  await ui.sync()
  assert.match(quotaCard($, 'agy-default'), /暂无数据.*周剩余 26%/)
  assert.deepEqual(quotaMeters($, 'agy-default'), [['&lt;sample&gt; AGY · Gemini · 每周剩余', 26]])
  first.weeklyResetAt = future(-1)
  await ui.sync()
  assert.doesNotMatch(quotaCard($, 'agy-default'), /26%/)
  assert.deepEqual(quotaMeters($, 'agy-default'), [])
})

test('each AGY window uses its own balance, freshness and warning color even in model details', async () => {
  const ui = fixture({ compact: true }),
    { $ } = ui
  ui.db.quotas = quotas()
  const account = ui.db.quotas.accounts[0]
  account.weeklyRemaining = 0
  const other = account.groups[1]
  Object.assign(other, { remaining: null, resetAt: future(-1), weeklyRemaining: 99.99 })
  await ui.sync()
  await ui.act('quotas')
  await ui.act('quotaGroups', 'agy-default')
  assert.match(quotaCard($, 'agy-default'), /quota-week low.*周剩余 0%.*周剩余 ＞99.9%/)
  assert.deepEqual(quotaMeters($, 'agy-default'), [
    ['sample-one AGY · Gemini · 5 小时剩余', 75],
    ['sample-one AGY · Gemini · 每周剩余', 0],
    ['sample-one AGY · Claude · 每周剩余', 99.99],
  ])
  account.status = 'stale'
  other.weeklyResetAt = future(-1)
  await ui.sync()
  assert.match(quotaCard($, 'agy-default'), /quota-week cached.*上次周剩余 0%/)
  assert.deepEqual(quotaMeters($, 'agy-default'), [
    ['sample-one AGY · Gemini · 5 小时上次剩余', 75],
    ['sample-one AGY · Gemini · 每周上次剩余', 0],
  ])
  account.status = 'ok'
  for (const value of [null, -1, 101, '20', NaN]) {
    account.weeklyRemaining = value
    await ui.sync()
    assert.deepEqual(quotaMeters($, 'agy-default'), [['sample-one AGY · Gemini · 5 小时剩余', 75]])
  }
})

test('refresh is deduplicated, the rail updates from polling, and the compact layout keeps tasks accessible', async () => {
  let requests = 0
  const ui = fixture({
      compact: true,
      onQuotaRefresh(db) {
        requests++
        db.quotas.refreshing = true
      },
    }),
    { $ } = ui
  ui.db.quotas = quotas()
  await ui.sync()
  assert.equal($('inspector').hidden, true)
  await ui.act('quotas')
  assert.equal($('quotas').hidden, false)
  await Promise.all([ui.act('quotaRefresh'), ui.act('quotaRefresh')])
  await ui.act('quotaRefresh')
  assert.equal(requests, 1)
  assert.match($('quotas').innerHTML, /刷新中/)
  ui.db.quotas.refreshing = false
  Object.assign(ui.db.quotas.accounts[0], { remaining: 33, groupName: 'Claude' })
  await ui.sync()
  assert.match(quotaCard($, 'agy-default'), /33%.*AGY · Claude/)
  assert.doesNotMatch($('quotas').innerHTML, /刷新中/)
  await ui.act('activity')
  assert.equal($('quotas').hidden, true)
  assert.equal($('activity').hidden, false)
  assert.match($('activity').innerHTML, /任务动态/)
  assert.doesNotMatch($('activity').innerHTML, /data-a="external"/)
  await ui.act('quotas')
  assert.equal($('activity').hidden, true)
  assert.equal($('quotas').hidden, false)
  await ui.act('quotas')
  assert.equal($('inspector').hidden, true)
})

test('opening, expanding and refreshing quotas keeps keyboard focus inside the visible controls', async () => {
  const ui = fixture({ compact: true }),
    { $ } = ui
  ui.db.quotas = quotas()
  await ui.sync()
  let active = null
  const focused = []
  $('quotas').querySelector = (selector) => {
    if (selector === 'button:focus') return active
    return { focus: () => focused.push(selector) }
  }
  await ui.act('quotas')
  assert.equal(focused.at(-1), '[data-a="quotaRefresh"]')
  active = { dataset: { a: 'quotaGroups', id: 'agy-default' } }
  await ui.act('quotaGroups', 'agy-default')
  ui.db.quotas.accounts[0].weeklyRemaining = 8
  await ui.sync()
  assert.deepEqual(focused.slice(1), Array(2).fill('[data-a="quotaGroups"][data-id="agy-default"]'))
  active = null
  ui.db.quotas.accounts[0].weeklyRemaining = 7
  await ui.sync()
  assert.equal(focused.length, 3)
})

test('the local global manager receives only text for ordinary messages', async () => {
  const ui = fixture(),
    { $ } = ui
  assert.doesNotMatch(file('index.html').match(/<form id="composer">[\s\S]*?<\/form>/)[0], /<select/)
  await ui.sync()
  assert.match($('pageTitle').innerHTML, /本机 AGY.*Gemini Neon.*推理高/)
  assert.doesNotMatch($('pageTitle').innerHTML, /Ubuntu/)
  assert.match($('stream').innerHTML, /汇总任务进展/)
  assert.match($('taskTree').innerHTML, /修复菜单/)
  assert.match($('taskTree').innerHTML, /本机 Ubuntu|WSL/)
  await ui.send('看看所有任务的进展')
  assert.deepEqual(ui.sends, [{ text: '看看所有任务的进展' }])
  await ui.act('activity')
  assert.match($('activity').innerHTML, /任务动态/)
  assert.doesNotMatch($('activity').innerHTML, /data-a="external"/)
  await ui.act('settings')
  assert.doesNotMatch($('modal').innerHTML, /API Key|baseUrl|managerHostId|planTool/)
  assert.match($('modal').innerHTML, /WSL 工作目录/)
  await ui.save(true)
  assert.deepEqual(ui.settings, [{ approval: true, manager: neon }])
})

test('naming control discloses usage and can be disabled independently of approval', async () => {
  const ui = fixture(),
    { $ } = ui
  await ui.sync()
  await ui.act('settings')
  assert.match($('modal').innerHTML, /name="autoTitles" checked.*概括任务.*会话名译成中文/)
  assert.match($('modal').innerHTML, /GPT-6\.1 Terra（低推理）批量处理.*只使用 Codex 额度.*不消耗 AGY 额度/)
  assert.doesNotMatch($('modal').innerHTML, /当前经理的额度|免费/)
  await $('settingsForm').onsubmit({
    preventDefault() {},
    target: { elements: { approval: { checked: true }, autoTitles: { checked: false } } },
  })
  assert.deepEqual(ui.settings, [{ approval: true, autoTitles: false, manager: neon }])
  assert.equal(ui.sends.length, 0)
})

test('manual naming keeps the Codex confirmation, pending guard and retry prompt', async () => {
  const prompts = []
  const ui = fixture({
    onConfirm(message) {
      prompts.push(message)
      return false
    },
  })
  const { $, db } = ui
  db.naming = { pending: true }
  await ui.sync()
  assert.match($('naming').textContent, /Codex.*批量/)
  await ui.act('renameTask', db.taskView[0].id)
  assert.match($('toast').textContent, /Codex.*稍后再试/)
  assert.equal(prompts.length, 0)
  db.naming = { failed: true }
  await ui.sync()
  assert.match($('naming').textContent, /任务视图重试/)
  await ui.act('renameTask', db.taskView[0].id)
  assert.equal(prompts.length, 1)
  assert.match(prompts[0], /Codex 额度.*手动设置的名称会保留/)
  assert.equal(ui.sends.length, 0)
})

test('AGY presents one model per family and submits the exact selected variant', async () => {
  const ui = fixture(),
    { $, change } = ui
  await ui.sync()
  await ui.act('settings')
  assert.equal($('managerModel').value, 'gemini-4-neon')
  assert.equal($('managerModel').innerHTML.match(/Gemini Neon/g).length, 1)
  assert.doesNotMatch($('managerModel').innerHTML, /\(Medium\)|\(High\)/)
  assert.equal($('managerEffort').value, 'high')
  assert.doesNotMatch($('managerEffort').innerHTML, /value="low"/)
  change('managerEffort', 'medium')
  assert.equal($('managerIdentifier').textContent, 'gemini-4-neon-medium')
  change('managerProvider', 'codex')
  assert.equal($('managerModel').value, 'gpt-test')
  change('managerProvider', 'agy')
  assert.equal($('managerEffort').value, 'medium')
  await ui.save()
  assert.deepEqual(ui.settings[0].manager, { ...neon, model: 'gemini-4-neon-medium', effort: 'medium' })
  assert.match($('pageTitle').innerHTML, /Gemini Neon.*推理中/)
  await ui.act('settings')
  change('managerModel', 'gemini-other')
  change('managerEffort', 'low')
  await ui.save()
  assert.deepEqual(ui.settings[1].manager, { ...neon, model: 'gemini-other', effort: 'low' })
})

test('quick switch changes only the local AGY account and leaves conversation, task and pending dispatch intact', async () => {
  const ui = fixture(),
    { $ } = ui
  ui.catalog.providers[0].accounts[1].configured = true
  const prior = { ...neon, model: 'gemini-other', effort: 'low' }
  const next = { ...prior, account: 'alternate' }
  Object.assign(ui.db.settings, { approval: true, manager: prior })
  ui.db.messages = [{ role: 'user', text: '上一条对话', at: Date.now() }]
  ui.db.tasks = [
    { id: 'T3', title: '执行中任务', hostId: 'dev', status: 'executing', stages: [{ tool: 'codex' }] },
  ]
  await ui.sync()
  assert.match($('pageTitle').innerHTML, /本机 AGY · 默认账号/)
  assert.match($('pageTitle').innerHTML, /data-a="switchAccount"/)
  await ui.act('external', 'dev/ext-4')
  await ui.act('original', 'dev/ext-4')
  $('message').value = '保留这条草稿'
  $('message').oninput()
  const feed = $('stream').innerHTML,
    context = $('context').innerHTML
  await ui.act('switchAccount')
  assert.deepEqual(ui.settings, [{ approval: true, manager: next, switchFrom: prior }])
  assert.match($('pageTitle').innerHTML, /本机 AGY · 备用账号/)
  assert.equal($('message').value, '保留这条草稿')
  assert.equal($('context').innerHTML, context)
  assert.equal($('stream').innerHTML, feed)
  assert.equal(ui.db.tasks[0].status, 'executing')
  assert.equal(ui.db.tasks[0].stages[0].tool, 'codex')
  assert.equal(ui.sends.length, 0)
  assert.equal(ui.logins.length, 0)
  assert.equal($('send').disabled, false)
  await ui.act('switchAccount')
  assert.deepEqual(ui.settings[1], { approval: true, manager: prior, switchFrom: next })
  await ui.send()
  assert.equal(ui.sends[0].text, '保留这条草稿')
  assert.equal(ui.sends[0].originalTerminal, 'ext-4')
  assert.equal(ui.sends[0].hostId, 'dev')
})

test('an in-flight switch blocks duplicate clicks and sending, permits editing, and ignores stale polls', async () => {
  let releaseSwitch,
    releasePoll,
    pollPending = false
  const ui = fixture({
      onSettings: () =>
        new Promise((resolve) => {
          releaseSwitch = resolve
        }),
      onReadState: () =>
        pollPending
          ? new Promise((resolve) => {
              pollPending = false
              releasePoll = resolve
            })
          : undefined,
    }),
    { $ } = ui
  await ui.sync()
  pollPending = true
  const oldRead = ui.sync()
  const request = ui.act('switchAccount')
  await ui.act('switchAccount')
  await ui.send('切换时仍可编辑')
  assert.match($('pageTitle').innerHTML, /data-a="switchAccount"[^>]*disabled/)
  assert.equal($('send').disabled, true)
  assert.equal(ui.sends.length, 0)
  assert.equal(ui.settings.length, 1)
  releaseSwitch()
  await request
  releasePoll()
  await oldRead
  assert.match($('pageTitle').innerHTML, /本机 AGY · 备用账号/)
  assert.equal($('send').disabled, false)
  assert.equal($('message').value, '切换时仍可编辑')
})

test('an unconfigured account opens login guidance without logging in or losing the draft', async () => {
  const ui = fixture({
      onSettings: (p) => (p.switchFrom ? '该账号尚未登录本机 AGY。请在设置中先完成登录。' : ''),
    }),
    { $ } = ui
  await ui.sync()
  $('message').value = '登录后发这条'
  await ui.act('switchAccount')
  assert.equal($('modal').open, true)
  assert.equal($('managerAccount').value, 'alternate')
  assert.equal($('managerLogin').hidden, false)
  assert.match($('accountInfo').textContent, /备用账号尚未登录/)
  assert.equal($('settingsSave').disabled, true)
  assert.equal(ui.db.settings.manager.account, 'default')
  assert.equal(ui.logins.length, 0)
  assert.equal($('message').value, '登录后发这条')
  await $('managerLogin').onclick()
  ui.catalog.providers[0].accounts[1].configured = true
  await $('catalogRefresh').onclick()
  await ui.save()
  assert.equal(ui.db.settings.manager.account, 'alternate')
  assert.equal($('message').value, '登录后发这条')
})

test('quick switch rejects busy and non-AGY contexts and keeps the current account on failure', async () => {
  const ui = fixture({ onSettings: () => '设置已被其他窗口更新' }),
    { $ } = ui
  ui.db.chatBusy = true
  await ui.sync()
  await ui.act('switchAccount')
  assert.equal(ui.settings.length, 0)
  ui.db.chatBusy = false
  await ui.sync()
  $('message').value = '不丢失'
  await ui.act('switchAccount')
  assert.equal(ui.settings.length, 1)
  assert.match($('toast').textContent, /设置已被其他窗口更新/)
  assert.match($('pageTitle').innerHTML, /本机 AGY · 默认账号/)
  assert.equal($('send').disabled, false)
  assert.equal($('message').value, '不丢失')
  ui.db.settings.manager = { provider: 'codex', account: 'default', model: 'gpt-test', effort: 'high' }
  await ui.sync()
  assert.doesNotMatch($('pageTitle').innerHTML, /switchAccount/)
  await ui.act('switchAccount')
  assert.equal(ui.settings.length, 1)
})

test('AGY alternate login is explicit and a refresh preserves the pending selection without saving', async () => {
  const ui = fixture(),
    { $, change } = ui
  await ui.sync()
  await ui.act('settings')
  assert.equal($('managerLogin').hidden, true)
  change('managerAccount', 'alternate')
  assert.deepEqual(ui.logins, [])
  assert.equal($('managerLogin').hidden, false)
  assert.equal($('settingsSave').disabled, true)
  await ui.save()
  await $('managerLogin').onclick()
  assert.deepEqual(ui.logins, [{ provider: 'agy', account: 'alternate' }])
  ui.catalog.providers[0].accounts[1].configured = true
  await $('catalogRefresh').onclick()
  assert.equal($('managerAccount').value, 'alternate')
  assert.equal($('managerLogin').hidden, true)
  assert.equal($('settingsSave').disabled, false)
  assert.deepEqual(ui.settings, [])
  await ui.save()
  assert.deepEqual(ui.settings[0].manager, { ...neon, account: 'alternate' })
  assert.match($('pageTitle').innerHTML, /AGY.*备用账号/)
})

test('Codex manager uses its own account, model, and reasoning levels without changing the composer', async () => {
  const ui = fixture(),
    { $, change } = ui
  await ui.sync()
  await ui.act('settings')
  change('managerAccount', 'alternate')
  change('managerProvider', 'codex')
  assert.equal($('managerAccount').value, 'default')
  assert.equal($('managerLogin').hidden, true)
  assert.match($('managerEffort').innerHTML, /xhigh/)
  change('managerEffort', 'xhigh')
  await ui.save()
  assert.deepEqual(ui.settings[0].manager, {
    provider: 'codex',
    account: 'default',
    model: 'gpt-test',
    effort: 'xhigh',
  })
  assert.match($('pageTitle').innerHTML, /本机 Codex.*GPT Test.*推理极高/)
  await ui.send('继续')
  assert.deepEqual(ui.sends, [{ text: '继续' }])
  await ui.act('settings')
  assert.doesNotMatch($('managerModel').innerHTML, /__custom__/)
  ui.catalog.providers[1].models = []
  await $('catalogRefresh').onclick()
  assert.equal($('settingsSave').disabled, true)
  assert.match($('managerIdentifier').textContent, /未找到可用模型/)
  change('managerProvider', 'agy')
  change('managerModel', '__custom__')
  assert.equal($('customIdLabel').hidden, false)
  $('customManagerId').value = '--bad argument'
  $('customManagerId').oninput()
  await ui.save()
  assert.equal(ui.settings.length, 1)
  $('customManagerId').value = 'my-model-2.1'
  $('customManagerId').oninput()
  await ui.save()
  assert.deepEqual(ui.settings[1].manager, { ...neon, model: 'my-model-2.1' })
})

test('a failed catalog refresh keeps the manager unchanged and permits a retry', async () => {
  const ui = fixture(),
    { $, change } = ui
  await ui.sync()
  await ui.act('settings')
  change('managerProvider', 'codex')
  change('managerEffort', 'low')
  const providers = ui.catalog.providers
  ui.catalog.providers = []
  await $('catalogRefresh').onclick()
  assert.equal($('managerFields').disabled, true)
  assert.equal($('settingsSave').disabled, true)
  assert.equal($('catalogRefresh').disabled, false)
  await ui.save()
  assert.deepEqual(ui.settings, [])
  ui.catalog.providers = providers
  await $('catalogRefresh').onclick()
  assert.equal($('managerProvider').value, 'codex')
  assert.equal($('managerEffort').value, 'low')
  assert.equal($('settingsSave').disabled, false)
})

test('manual AGY IDs with an explicit effort stay consistent with the submitted effort', async () => {
  const ui = fixture(),
    { $, change } = ui
  await ui.sync()
  await ui.act('settings')
  change('managerModel', '__custom__')
  $('customManagerId').value = 'my-variant-low'
  $('customManagerId').oninput()
  assert.equal($('managerEffort').value, 'low')
  assert.doesNotMatch($('managerEffort').innerHTML, /value="high"/)
  await ui.save()
  assert.deepEqual(ui.settings[0].manager, { ...neon, model: 'my-variant-low', effort: 'low' })
})

test('direct dispatch rechecks the terminal and preserves drafts without a browser prompt', async () => {
  const ui = fixture(),
    { $ } = ui
  await ui.sync()
  $('message').value = '继续核查'
  await ui.act('external', 'dev/ext-4')
  await ui.act('original', 'dev/ext-4')
  assert.match($('context').innerHTML, /直发原窗口/)
  ui.db.terminals[0].pid = 345
  await ui.sync()
  await ui.send()
  assert.equal(ui.sends.length, 0)
  ui.db.terminals[0].pid = 123
  await ui.sync()
  await ui.send()
  assert.deepEqual(ui.sends[0], {
    text: '继续核查',
    originalTerminal: 'ext-4',
    originalPid: 123,
    hostId: 'dev',
    tool: 'codex',
    historyRef: 'H8',
    historyAction: 'original',
  })
  await ui.send('还有什么需要关注？')
  assert.deepEqual(ui.sends[1], { text: '还有什么需要关注？' })
})

test('history and directory shortcuts use only their explicit target hints', async () => {
  const ui = fixture(),
    { $ } = ui
  await ui.sync()
  ui.switchPage('history')
  await new Promise((r) => setImmediate(r))
  assert.match($('historyRows').innerHTML, /&lt;b&gt;/)
  await ui.act('historyRead', 'H8')
  await new Promise((r) => setImmediate(r))
  assert.match($('historyMessages').innerHTML, /&lt;script&gt;/)
  await ui.act('handoffAgy', 'H8')
  await ui.send('继续这个项目')
  assert.deepEqual(ui.sends[0], {
    text: '继续这个项目',
    historyRef: 'H8',
    historyAction: 'handoff',
    tool: 'antigravity',
  })
  await ui.act('external', 'local/ext-9')
  await ui.act('newHere', 'local/ext-9')
  await ui.send('核对路径')
  assert.deepEqual(ui.sends[1], {
    text: '核对路径',
    hostId: 'local',
    terminalId: 'ext-9',
    terminalPath: '/srv/demo',
  })
  await ui.act('external', 'dev/ext-4')
  await ui.act('askTerminal', 'dev/ext-4')
  await ui.send('什么进展？')
  assert.deepEqual(ui.sends[2], { text: '什么进展？', historyRef: 'H8', historyAction: 'ask' })
})

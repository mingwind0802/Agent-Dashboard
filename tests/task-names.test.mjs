import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { HistoryStore } from '../lib/history.mjs'
import { TaskNames } from '../lib/task-names.mjs'
import { buildTaskView, saveTaskGroup } from '../lib/task-view.mjs'

const row = (n, overrides = {}) => ({
  id: 'ext-' + n + '-100',
  hostId: 'a',
  path: '/secret/project',
  source: 'vscode',
  status: 'running',
  tty: 'pts/' + n,
  tool: 'antigravity',
  binding: 'agy-presence',
  conversationId: '11111111-1111-1111-1111-' + String(n).padStart(12, '0'),
  historyRef: 'H' + n,
  historyTitle: 'Review invoice layout',
  historyCount: 3,
  ...overrides,
})
const reply = ({ id }) => ({ id, taskTitle: '修正发票排版', sessionTitle: '核对发票布局' })
function fixture(terminals = [row(1)]) {
  const db = {
    hosts: [
      { id: 'a', kind: 'ssh', alias: 'server' },
      { id: 'b', kind: 'ssh', alias: 'other' },
    ],
    tasks: [],
    settings: {},
  }
  const calls = [],
    reads = [],
    saves = []
  const manager = {
    config: { account: 'default' },
    async nameTasks(input) {
      calls.push(input)
      return input.map(reply)
    },
  }
  const history = {
    titleContext(ref) {
      reads.push(ref)
      return { first: '修复发票中的排版问题', latest: '检查 PDF' }
    },
  }
  const service = () => new TaskNames({ db, manager, history, save: () => saves.push(db.taskNames) })
  const names = service()
  const poll = (options, active = names) => {
    const nodes = buildTaskView({ db, terminals })
    return { nodes, status: active.decorate(nodes, terminals, options) }
  }
  return { db, manager, history, calls, reads, saves, service, names, poll }
}

test('titleContext reads only bounded first and last user messages from one conversation', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dashboard-titles-'))
  const store = new HistoryStore(home, { hosts: [] })
  t.after(() => {
    store.close()
    rmSync(home, { recursive: true, force: true })
  })
  const insert = (n, messages) =>
    store.ingest('ssh:test', {
      tool: 'agy',
      id: row(n).conversationId,
      revision: '1',
      messages,
    })
  const assistant = { role: 'assistant', text: '不应传给经理的回复' }
  const user = (text) => ({ role: 'user', text })
  const ref = insert(1, [
    assistant,
    user('起'.repeat(450)),
    assistant,
    user('中间消息'),
    user('末'.repeat(450)),
    assistant,
  ])
  const single = insert(2, [user('只提了一次问题'), assistant])
  const empty = insert(3, [assistant])
  assert.deepEqual(store.titleContext(ref), { first: '起'.repeat(400), latest: '末'.repeat(400) })
  assert.deepEqual(store.titleContext(single), { first: '只提了一次问题', latest: undefined })
  assert.deepEqual(store.titleContext(empty), { first: undefined, latest: undefined })
  const followup = insert(4, [
    user('继续往下优化'),
    user('优化扫码结账速度'),
    user('继续优化登录页'),
    assistant,
    user('没错继续进行下一步优化'),
    user('那继续优化吧'),
    user('# 项目经理转交 继续向下优化。'),
  ])
  assert.deepEqual(store.titleContext(followup), { first: undefined, latest: '继续优化登录页' })
  const vague = insert(5, [user('继续'), assistant, user('继续 Codex 会话')])
  assert.deepEqual(store.titleContext(vague), { first: undefined, latest: undefined })
  const recent = insert(6, [user('继续'), user('过期的无关目标'), ...Array(12).fill(user('继续'))])
  assert.deepEqual(store.titleContext(recent), { first: undefined, latest: undefined })
  assert.throws(() => store.titleContext('T1'), /历史编号/)
})

test('a generic Chinese thread keeps its original name but waits for a concrete goal before summarizing', async () => {
  const terminals = [row(1, { historyTitle: '继续 Codex 会话' })]
  const { history, names, poll, calls } = fixture(terminals)
  history.titleContext = () => ({})
  assert.equal(poll().status.pending, false)
  assert.equal(calls.length, 0)
  terminals[0].historyCount++
  history.titleContext = () => ({ latest: '检查发票中的间距' })
  poll()
  await names.pending
  terminals[0].historyCount++
  const [node] = poll().nodes
  assert.equal(node.title, '修正发票排版')
  assert.equal(node.terminals[0].title, '继续 Codex 会话')
  assert.equal(calls.length, 1)
  assert.equal(calls[0][0].latest, '检查发票中的间距')
})

test('two browser tabs share one naming job, preserving short Chinese session names and routing data', async () => {
  const terminals = [row(1), row(2, { historyTitle: '导出 PDF', tool: 'codex', binding: 'codex-rollout' })]
  const before = structuredClone(terminals)
  const { poll, calls, reads, saves, names, db, service } = fixture(terminals)
  assert.equal(poll({ busy: true }).status.pending, false)
  assert.equal(calls.length, 0)
  const first = poll()
  assert.equal(first.nodes[0].title, terminals[0].historyTitle)
  assert.equal(first.status.pending, true)
  assert.equal(poll().status.pending, true)
  assert.throws(() => poll({ refresh: first.nodes[0].id }), /正在处理/)
  await names.pending
  assert.equal(saves.length, 1)
  assert.equal(calls.length, 1)
  assert.deepEqual(
    calls[0].map((item) => item.title),
    ['Review invoice layout', '导出 PDF'],
  )
  const { nodes, status } = poll(undefined, service())
  assert.equal(status.pending, false)
  assert.ok(nodes.every((node) => node.title === '修正发票排版' && node.canRename))
  assert.deepEqual(
    nodes.map((node) => node.terminals[0].title),
    ['核对发票布局', '导出 PDF'],
  )
  assert.deepEqual(reads, ['H1', 'H2'])
  assert.deepEqual(terminals, before)
  assert.doesNotMatch(JSON.stringify(db.taskNames), /invoice|PDF|secret|server|11111111|H1/)
})

test('native tasks use the goal; copied history is never treated as the live session', async () => {
  const terminals = [row(1, { source: 'tmux', tmuxName: 'agentdeck_plan_1', historyTitle: '设计排版' })]
  const { db, names, calls, reads, poll } = fixture(terminals)
  db.tasks.push({
    id: 'T001',
    hostId: 'a',
    status: 'executing',
    title: '请安排处理下面的事项',
    goal: '请检查发票\npassword=abcdefg ' + '项目'.repeat(250),
    historyRef: 'H999',
    evidence: '私密交接材料',
    stages: [
      { id: 's1', tool: 'antigravity', role: 'plan', tmuxName: 'agentdeck_plan_1' },
      { id: 's2', tool: 'codex', role: 'work', output: '私密终端输出' },
    ],
  })
  const before = structuredClone(db.tasks)
  poll()
  await names.pending
  const [node] = poll().nodes
  assert.equal(node.title, '修正发票排版')
  assert.deepEqual(
    node.terminals.map((t) => t.title),
    ['设计排版', '核对发票布局'],
  )
  assert.equal(calls[0].length, 1)
  assert.match(calls[0][0].goal, /请检查发票.*已隐藏/)
  assert.ok(calls[0][0].goal.length <= 360)
  assert.doesNotMatch(JSON.stringify(calls), /abcdefg|H999|私密|secret|server/)
  assert.deepEqual(reads, [])
  assert.deepEqual(db.tasks, before)
})

test('explicit group names and notes survive and are never passed to the naming model', async () => {
  const terminals = [row(1), row(2, { historyTitle: '检查图表' }), row(3, { note: '我的备注' })]
  const { db, names, calls, reads, poll } = fixture(terminals)
  const members = buildTaskView({ db, terminals })
    .slice(0, 2)
    .map((n) => n.terminals[0].memberKey)
  saveTaskGroup({ db, terminals, title: '手工分组', members })
  const before = structuredClone(db.taskGroups)
  poll()
  await names.pending
  const { nodes } = poll()
  const group = nodes.find((n) => n.groupId)
  assert.equal(group.title, '手工分组')
  assert.deepEqual(
    group.terminals.map((t) => t.title),
    ['核对发票布局', '检查图表'],
  )
  const noted = nodes.find((n) => !n.groupId)
  assert.equal(noted.title, '我的备注')
  assert.equal(noted.terminals[0].title, '核对发票布局')
  assert.deepEqual(db.taskGroups, before)
  assert.equal(calls[0].length, 2)
  assert.doesNotMatch(JSON.stringify(calls), /手工分组|我的备注|检查图表/)
  assert.ok(!reads.includes('H2'))
})

test('a linked watcher names its verified conversation once without sending the copied title as a goal', async () => {
  const terminals = [row(1, { source: 'tmux', tmuxName: 'agentdeck_work_1' })]
  const { db, names, reads, calls, poll } = fixture(terminals)
  db.tasks.push({
    id: 'T001',
    hostId: 'a',
    status: 'observing',
    linked: true,
    goal: '关联时复制的终端标题',
    title: '关联时复制的终端标题',
    stages: [{ id: 's1', tool: 'antigravity', role: 'watch', tmuxName: 'agentdeck_work_1' }],
  })
  poll()
  await names.pending
  const [node] = poll().nodes
  assert.equal(node.title, '修正发票排版')
  assert.equal(node.terminals[0].title, '核对发票布局')
  assert.deepEqual(reads, ['H1'])
  assert.equal(calls.length, 1)
  assert.equal(calls[0].length, 1)
  assert.equal(calls[0][0].goal, undefined)
  assert.equal(calls[0][0].title, terminals[0].historyTitle)
})

test('a tracked task title and its live session translation use separate inputs and cache entries', async () => {
  const terminals = [row(1, { source: 'tmux', tmuxName: 'agentdeck_work_1' })]
  const { db, manager, names, reads, poll } = fixture(terminals)
  db.tasks.push({
    id: 'T001',
    hostId: 'a',
    status: 'executing',
    goal: '检查整套账单',
    stages: [{ id: 's1', tool: 'antigravity', role: 'work', tmuxName: 'agentdeck_work_1' }],
  })
  let inputs
  manager.nameTasks = async (batch) => {
    inputs = batch
    return batch
      .map((item) =>
        item.goal ? { id: item.id, taskTitle: '检查账单', sessionTitle: '账单核查' } : reply(item),
      )
      .reverse()
  }
  poll()
  await names.pending
  const [node] = poll().nodes
  assert.equal(node.title, '检查账单')
  assert.equal(node.terminals[0].title, '核对发票布局')
  assert.deepEqual(
    inputs.map((item) => item.goal || item.title),
    ['检查整套账单', 'Review invoice layout'],
  )
  assert.deepEqual(reads, [])
})

test('two terminal windows on one conversation share a translation without merging nodes', async () => {
  const terminals = [row(1), row(1, { id: 'ext-9-100', tty: 'pts/9' })]
  const { poll, names, calls } = fixture(terminals)
  poll()
  await names.pending
  const { nodes } = poll()
  assert.equal(calls.length, 1)
  assert.equal(calls[0].length, 1)
  assert.equal(nodes.length, 2)
  assert.ok(nodes.every((n) => n.terminals[0].title === '核对发票布局'))
})

test('an unverified resumed task cannot borrow another window’s conversation by history number', async () => {
  const { db, names, poll } = fixture([row(1, { hostId: 'b' })])
  db.tasks.push({
    id: 'T001',
    hostId: 'a',
    status: 'observing',
    resumedRef: 'H1',
    title: 'AGY · H1',
    stages: [{ id: 's1', tool: 'antigravity', role: 'watch', conversationId: row(2).conversationId }],
  })
  poll()
  await names.pending
  const [waiting, live] = poll().nodes
  assert.equal(waiting.title, 'AGY · H1')
  assert.equal(waiting.terminals[0].status, 'unknown')
  assert.equal(waiting.terminals[0].title, '已关联会话')
  assert.equal(live.title, '修正发票排版')
})

test('large inventories are processed in bounded batches and evict the oldest saved names', async () => {
  const terminals = Array.from({ length: 10 }, (_, i) => row(i + 1))
  const { db, names, poll, calls } = fixture(terminals)
  db.taskNames = Object.fromEntries(Array.from({ length: 512 }, (_, i) => ['old' + i, reply({})]))
  poll()
  await names.pending
  poll()
  await names.pending
  assert.equal(poll().status.pending, false)
  assert.deepEqual(
    calls.map((batch) => batch.length),
    [8, 2],
  )
  assert.equal(Object.keys(db.taskNames).length, 512)
  assert.ok(!db.taskNames.old9 && db.taskNames.old10)
})

test('empty conversations do not block later names and are reconsidered when a message arrives', async () => {
  const rows = Array.from({ length: 9 }, (_, i) => row(i + 1, { historyTitle: '', historyCount: 1 }))
  const { names, history, poll, calls } = fixture(rows)
  let read = 0
  history.titleContext = (ref) => {
    read++
    return ref === 'H9' || (ref === 'H1' && rows[0].historyCount > 1) ? { first: '检查发票' } : {}
  }
  poll()
  await names.pending
  assert.equal(poll().nodes[8].title, '修正发票排版')
  assert.equal(poll().status.pending, false)
  assert.equal(read, 9)
  rows[0].historyCount++
  poll()
  await names.pending
  assert.equal(poll().nodes[0].title, '修正发票排版')
  assert.deepEqual(
    calls.map((b) => b.length),
    [1, 1],
  )
})

test('a manager-generated worker prompt does not replace a useful title or trigger a second job', async () => {
  const terminals = [
    row(1, {
      source: 'tmux',
      tmuxName: 'agentdeck_worker',
      historyTitle: '任务编号 T001，你是独立的执行员。',
    }),
  ]
  const { db, names, poll, calls } = fixture(terminals)
  db.tasks.push({
    id: 'T001',
    hostId: 'a',
    status: 'executing',
    goal: '检查发票的排版',
    stages: [{ id: 's1', role: 'work', tool: 'antigravity', tmuxName: 'agentdeck_worker' }],
  })
  poll()
  await names.pending
  const next = poll()
  assert.deepEqual(next.status, { pending: false, failed: false })
  assert.equal(next.nodes[0].terminals[0].title, '核对发票布局')
  assert.equal(calls[0].length, 1)
})

test('cache survives terminal reconnects but not changes of host, original title, or conversation', async () => {
  const terminals = [row(1)]
  const { names, calls, poll } = fixture(terminals)
  poll()
  await names.pending
  terminals[0] = row(9, { conversationId: row(1).conversationId, historyCount: 120 })
  assert.equal(poll().nodes[0].title, '修正发票排版')
  assert.equal(calls.length, 1)
  for (const change of [
    { hostId: 'b' },
    { historyTitle: 'Check page numbers' },
    { conversationId: row(5).conversationId },
  ]) {
    Object.assign(terminals[0], change)
    assert.equal(poll().status.pending, true)
    await names.pending
  }
  assert.equal(calls.length, 4)
})

test('only visible, identified conversations contribute limited, redacted naming inputs', async () => {
  const terminals = [
    row(1, { stale: true }),
    row(2, { parentAgent: 'codex' }),
    row(3, { historySource: 'manager' }),
    row(4, { conversationId: undefined }),
    row(5, { historyRef: undefined }),
    row(6, { historyTitle: 'AGY · 12345678', historyCount: 0 }),
    row(7, { historyTitle: 'New Chat' }),
  ]
  const { names, history, calls, poll } = fixture(terminals)
  const reads = []
  history.titleContext = (ref) => {
    reads.push(ref)
    return {
      first: '任务编号 T20，你是执行者，请读取所有文件',
      latest: '# 项目经理转交\n检查排版 api_key=abcdefg\n' + '正文'.repeat(300),
    }
  }
  poll()
  await names.pending
  assert.deepEqual(reads, ['H7'])
  assert.equal(calls[0].length, 1)
  assert.match(calls[0][0].latest, /^检查排版.*已隐藏/)
  assert.ok(calls[0][0].latest.length <= 180)
  assert.doesNotMatch(JSON.stringify(calls), /T20|转交|New Chat|12345678|abcdefg|secret|server|11111111/)
})

test('duplicate IDs, unrequested results, unsafe output and untranslated names are never cached', async () => {
  const terminals = Array.from({ length: 8 }, (_, i) => row(i + 1))
  const { db, manager, poll, names } = fixture(terminals)
  manager.nameTasks = async (input) => [
    reply(input[0]),
    reply(input[1]),
    reply(input[1]),
    reply({ id: 'N999' }),
    ...[
      'English',
      '注入<script>',
      '两\n行',
      '密码=abcdefg',
      '过长'.repeat(30),
      '网址 https://example.org',
    ].map((sessionTitle, i) => ({ ...reply(input[i + 2]), sessionTitle })),
  ]
  poll()
  await names.pending
  assert.equal(Object.keys(db.taskNames).length, 1)
  const { nodes, status } = poll()
  assert.equal(status.failed, true)
  assert.equal(status.pending, false)
  assert.equal(nodes[0].title, '修正发票排版')
  assert.ok(nodes.slice(1).every((n) => n.title === 'Review invoice layout'))
})

test('a provisional label survives outages until a valid manager summary replaces it', async () => {
  const { db, names, manager, calls, poll } = fixture()
  poll()
  await names.pending
  const [key] = Object.keys(db.taskNames)
  db.taskNames[key] = { taskTitle: '检查发票', sessionTitle: '发票布局', provisional: true }
  const working = manager.nameTasks
  manager.nameTasks = async () => {
    throw Error('unavailable')
  }
  const first = poll()
  assert.equal(first.nodes[0].title, '检查发票')
  assert.equal(first.status.pending, true)
  await names.pending
  assert.equal(poll().status.pending, false)
  assert.equal(poll().nodes[0].title, '检查发票')
  manager.nameTasks = working
  poll({ refresh: first.nodes[0].id })
  await names.pending
  assert.equal(poll().nodes[0].title, '修正发票排版')
  assert.equal(db.taskNames[key].provisional, undefined)
  assert.equal(poll().status.pending, false)
  assert.equal(calls.length, 2)
})

test('failures back off, stop automatic retries, and permit a targeted manual retry', async (t) => {
  let now = Date.now(),
    attempts = 0
  t.mock.method(Date, 'now', () => now)
  const { manager, names, poll, calls } = fixture([row(1), row(2)])
  const working = manager.nameTasks
  manager.nameTasks = async () => {
    attempts++
    throw Error('unavailable')
  }
  const id = poll().nodes[0].id
  await names.pending
  assert.equal(poll().status.failed, true)
  assert.equal(attempts, 1)
  now += 11 * 60000
  poll()
  await names.pending
  now += 24 * 3600000
  assert.equal(poll().status.pending, false)
  assert.equal(attempts, 2)
  manager.nameTasks = working
  assert.throws(() => poll({ refresh: 'missing' }), /刷新/)
  assert.throws(() => poll({ refresh: id, busy: true }), /正在处理/)
  poll({ refresh: id })
  await names.pending
  assert.equal(calls[0].length, 1)
  assert.equal(poll().nodes[0].title, '修正发票排版')
  manager.config = { account: 'alternate' }
  assert.equal(poll().status.pending, false)
  assert.equal(poll().status.failed, true)
  assert.equal(calls.length, 1)
})

test('switching the chat manager preserves in-flight names but disabling naming discards replies', async () => {
  const { manager, db, names, poll, saves, calls, reads } = fixture()
  manager.disabled = true
  poll()
  manager.disabled = false
  db.settings.autoTitles = false
  poll()
  assert.deepEqual(reads, [])
  db.settings.autoTitles = true
  poll()
  manager.config = { account: 'alternate' }
  await names.pending
  assert.equal(saves.length, 1)
  assert.equal(poll().status.pending, false)
  assert.equal(poll().nodes[0].title, '修正发票排版')
  poll({ refresh: poll().nodes[0].id })
  db.settings.autoTitles = false
  await names.pending
  assert.equal(calls.length, 2)
  assert.equal(saves.length, 1)
  assert.equal(poll().nodes[0].title, '修正发票排版')
})

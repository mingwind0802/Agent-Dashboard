import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { HistoryStore } from '../lib/history.mjs'
import { buildTaskView, saveTaskGroup } from '../lib/task-view.mjs'
import { decorateProgress } from '../lib/task-progress.mjs'

const at = (n) => '2026-01-0' + n + 'T12:00:00.000Z'
const assistant = (text, day = 2) => ({ role: 'assistant', text, at: at(day) })
const user = { role: 'user', text: '不应展示的用户原文', at: at(1) }
const task = (fields) => ({
  id: 'T001',
  hostId: 'a',
  status: 'executing',
  title: '任务',
  stages: [],
  ...fields,
})
function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'dashboard-progress-'))
  const db = {
    hosts: [
      { id: 'a', kind: 'ssh', alias: 'one' },
      { id: 'b', kind: 'wsl', alias: 'Ubuntu' },
      { id: 'c', kind: 'ssh', alias: 'one' },
    ],
    tasks: [],
  }
  const history = new HistoryStore(home, db)
  t.after(() => {
    history.close()
    rmSync(home, { recursive: true, force: true })
  })
  const live = (n, messages, fields = {}) => {
    const meta = {
      id: '11111111-1111-1111-1111-' + String(n).padStart(12, '0'),
      tool: 'agy',
      revision: 'r1',
      updated: at(2),
      messages,
      ...fields,
    }
    const ref = history.ingest(fields.origin || 'ssh:one', meta)
    return {
      id: 'ext-' + n + '-123',
      hostId: fields.origin === 'wsl:Ubuntu' ? 'b' : 'a',
      tool: meta.tool === 'agy' ? 'antigravity' : 'codex',
      source: 'vscode',
      status: 'running',
      binding: meta.tool === 'agy' ? 'agy-presence' : 'codex-rollout',
      conversationId: meta.id,
      historyRef: ref,
      historyCount: messages.length,
      historyUpdated: meta.updated,
      tty: 'pts/' + n,
    }
  }
  const view = (terminals) => buildTaskView({ db, terminals })
  const decorate = (terminals, nodes = view(terminals)) => {
    decorateProgress({ db, nodes, terminals, history })
    return nodes
  }
  return { db, history, live, view, decorate }
}

test('a verified assistant reply is a short plain excerpt; no credentials, code, or delivery protocol', (t) => {
  const { db, history, live, view, decorate } = fixture(t)
  const body = [
    'DONE-a12345678900',
    '## **修复了** [报表](https://example.org/private)',
    '```js',
    'const hidden = 1',
    '```',
    'API_KEY=abcdef12345',
    'Authorization: Basic ABCD1234',
    'token=short',
    'sk-abcdefghijklmnop',
    '- 通过 `18` 项检查',
    'END-a12345678900',
  ].join('\n')
  const terminals = [live(1, [user, assistant(body)])]
  const nodes = view(terminals)
  nodes[0].title = '已生成的任务名'
  const original = structuredClone({ db, terminals, nodes })
  const before = history.version
  history.sql.exec('PRAGMA query_only=ON')
  decorate(terminals, nodes)
  assert.equal(nodes[0].progress, '修复了 报表 通过 18 项检查')
  assert.equal(history.version, before)
  delete nodes[0].progress
  assert.deepEqual({ db, terminals, nodes }, original)
})

test('only the final turn counts; a newer user request suppresses earlier replies without exposing its body', (t) => {
  const { live, history, decorate } = fixture(t)
  const row = live(1, [user, assistant('旧答复'), user])
  const last = history.progressTurn('ssh:one', row)
  assert.equal(last.role, 'user')
  assert.equal(last.text, null)
  assert.equal(decorate([row])[0].progress, '尚未同步到最新请求的回复')
  assert.equal(decorate([live(2, [])])[0].progress, '')
})

test('a cross-host group uses the latest actual reply time and limits the whole labeled excerpt', (t) => {
  const { live, db, view, decorate } = fixture(t)
  const a = live(1, [assistant('较早的回复', 1)], { updated: at(4) })
  const b = live(2, [assistant('检查完成' + '📌'.repeat(200), 3)], {
    tool: 'codex',
    source: 'cli',
    origin: 'wsl:Ubuntu',
    updated: at(3),
  })
  const terminals = [a, b]
  const members = view(terminals).map((node) => node.terminals[0].memberKey)
  saveTaskGroup({ db, terminals, title: '报表联调', members })
  const [group] = decorate(terminals)
  assert.equal(group.title, '报表联调')
  assert.match(group.progress, /^H2 · 检查完成📌+…$/u)
  assert.equal([...group.progress].length, 110)
})

test('stale, manual, mismatched, internal and ambiguous identities never contribute a reply', (t) => {
  const { live, view, decorate } = fixture(t)
  const row = live(1, [assistant('不要显示')])
  for (const change of [
    { stale: true },
    { status: 'idle' },
    { detached: true },
    { parentAgent: 'codex' },
    { historySource: 'manager' },
    { historySource: 'subagent' },
    { historySource: 'internal' },
    { binding: undefined },
    { binding: 'codex-rollout' },
    { hostId: 'b' },
    { historyRef: 'H99' },
    { historyUpdated: at(4) },
    { historyCount: 2 },
    { conversationId: undefined },
    { conversationId: row.conversationId.replace(/^1/, '9') },
    { id: 'ext-7-990' },
  ]) {
    assert.equal(decorate([{ ...row, ...change }], view([row]))[0].progress, '')
  }
  assert.equal(decorate([row, { ...row }])[0].progress, '')
  const internal = live(2, [assistant('内部消息')], { source: 'subagent' })
  assert.equal(decorate([internal])[0].progress, '')
  live(1, [assistant('第二个配置')], { profile: 'alternate' })
  assert.equal(decorate([row])[0].progress, '')
})

test('tracked tmux stages can match the same host under a second registration, never a copied history ref', (t) => {
  const { live, db, decorate } = fixture(t)
  const row = { ...live(1, [assistant('正在检查报表')]), source: 'tmux', tmuxName: 'agentdeck_work_123' }
  db.tasks.push(
    task({
      hostId: 'c',
      historyRef: row.historyRef,
      stages: [{ role: 'work', tool: row.tool, id: 's1', tmuxName: row.tmuxName, output: '原始输出' }],
    }),
  )
  assert.equal(decorate([row])[0].progress, '正在检查报表')
  assert.equal(decorate([])[0].progress, '')
  const event = { text: '追问已提交，等待回复', at: at(3) }
  db.tasks[0].events = [event]
  assert.equal(decorate([row])[0].progress, event.text)
})

test('a waiting session surfaces its question, but not the previous answer before a follow-up', (t) => {
  const { db, live, decorate } = fixture(t)
  const row = live(1, [user, assistant('报表需要包含上个月的数据吗？')])
  const stage = { id: row.id, tool: row.tool, role: 'work', at: at(1) }
  db.tasks.push(
    task({
      status: 'waiting',
      stages: [stage],
      events: [{ text: '等待回复或缺少交付标记', at: at(3) }],
    }),
  )
  assert.equal(decorate([row])[0].progress, '请核对会话 · 报表需要包含上个月的数据吗？')
  stage.at = at(3)
  assert.equal(decorate([row])[0].progress, '尚未收到完整交付，请查看会话是否需要回复')
})

test('a matching request marker identifies this turn even when the worker clock lags or leads', (t) => {
  const { db, live, decorate } = fixture(t)
  const key = 'ab1234cdef56'
  const row = live(1, [
    { ...user, text: '私密目标，末行写 END-' + key },
    assistant('本轮已运行测试'),
  ])
  const stage = { id: row.id, tool: row.tool, role: 'work', key, at: at(3) }
  const event = { text: '等待回复', at: at(3) }
  db.tasks.push(task({ stages: [stage], events: [event] }))
  assert.equal(decorate([row])[0].progress, '本轮已运行测试')
  stage.at = event.at = at(1)
  stage.key = '444455556666'
  assert.equal(decorate([row])[0].progress, '等待回复')
})

test('an existing VS Code conversation contributes only after the direct dispatch reaches its own turn', (t) => {
  const { db, live, decorate } = fixture(t)
  const key = 'ab1234cdef56ab1234cdef56'
  const old = live(1, [user, assistant('旧回复')])
  const work = task({ status: 'starting', vscodeDirect: true, direct: { target: old } })
  db.tasks.push(work)
  assert.match(decorate([old])[0].progress, /尚未投递/)
  work.status = 'executing'
  work.stages.push({ id: old.id, role: 'work', tool: old.tool, key, at: at(3) })
  work.events = [{ text: '等待回复', at: at(3) }]
  assert.equal(decorate([old])[0].progress, '等待回复')
  const current = live(1, [
    user, assistant('旧回复'),
    { ...user, text: '# 项目经理转交 新目标 完成标记' + key },
    assistant('已开始检查'),
  ])
  assert.equal(decorate([current])[0].progress, '已开始检查')
})

test('task decisions take priority; raw terminal snapshots and linked summaries never become progress', (t) => {
  const { db, history, live, decorate } = fixture(t)
  const row = live(1, [assistant('先前的工作')])
  const work = task({
    linked: true,
    status: 'observing',
    summary: '原始终端内容',
    stages: [{ id: row.id, tool: row.tool, role: 'watch', output: '原始终端内容' }],
  })
  db.tasks.push(work)
  const read = t.mock.method(history, 'progressTurn', () => {
    throw Error('isolated failure')
  })
  for (const [fields, expected] of [
    [{ connectionError: '连接失败 password=abcdef' }, '无法更新进度 · 连接失败'],
    [{ status: 'review', plan: '## 校验账单' }, '方案待确认 · 校验账单'],
    [{ status: 'error', held: true, error: '提交失败' }, '提交失败'],
    [{ status: 'queued', events: [{ text: '等待目录释放' }] }, '等待目录释放'],
  ]) {
    db.tasks[0] = { ...work, ...fields }
    assert.equal(decorate([row])[0].progress, expected)
  }
  assert.equal(read.mock.callCount(), 0)
  db.tasks[0] = work
  assert.equal(decorate([row])[0].progress, '')
  assert.equal(read.mock.callCount(), 1)
})

test('return overview', async (t) => {
  const { decorateOverview } = await import('../lib/task-progress.mjs')
  function setup(t) {
    const { db, history, live, view } = fixture(t)
    const overview = (terminals = []) => {
      const nodes = view(terminals)
      const outcomes = decorateOverview({ db, nodes, terminals, history })
      return { nodes, outcomes }
    }
    return { db, live, overview }
  }

  await t.test('completed tasks leave the live view and keep only sanitized outcomes', (t) => {
    const { db, overview } = setup(t)
    assert.deepEqual(overview(), { nodes: [], outcomes: [] })
    const work = task({ goal: user.text, path: 'private-path', updated: at(1) })
    db.tasks.push(work)
    const {
      nodes: [active],
      outcomes,
    } = overview()
    assert.deepEqual(outcomes, [])
    Object.assign(work, {
      status: 'done',
      updated: at(2),
      summary: '已完成 [检查](https://example.org/private)\n密码：sensitive\n~~~\n代码片段\n~~~',
      stages: [{ finished: at(2), output: '屏幕原文' }],
    })
    db.tasks.push(
      task({ id: 'T002', status: 'stopped', updated: at(3), summary: '屏幕原文' }),
      task({ id: 'T003', status: 'done', linked: true, summary: '屏幕原文' }),
    )
    const original = structuredClone(db)
    const result = overview()
    assert.deepEqual(result.nodes, [])
    assert.deepEqual(result.outcomes.map((o) => o.taskId).sort(), ['T001', 'T002'])
    const done = result.outcomes.find((o) => o.status === 'done')
    assert.equal(done.trackKey, active.trackKey)
    assert.notEqual(done.revision, active.revision)
    assert.equal(done.updated, at(2))
    assert.equal(done.progress, '已完成 检查')
    assert.match(result.outcomes.find((o) => o.status === 'stopped').progress, /原进程可能仍在运行/)
    assert.doesNotMatch(JSON.stringify(result), /private|原文|sensitive|代码片段|https:/)
    assert.deepEqual(overview(), result)
    assert.deepEqual(db, original)
  })

  await t.test('renaming, polling and raw pane changes do not count as work events', (t) => {
    const { db, overview } = setup(t)
    const stage = { id: 's1', role: 'work', tool: 'codex', last: at(1) }
    const work = task({ stages: [stage], events: [{ at: at(1), text: '正在验证' }] })
    db.tasks.push(work)
    const [before] = overview().nodes
    assert.ok(before.trackKey && before.revision)
    work.title = '新的中文名称'
    work.updated = at(2)
    Object.assign(stage, { last: at(2), output: '屏幕原文', pid: 42 })
    const [polled] = overview().nodes
    assert.equal(polled.trackKey, before.trackKey)
    assert.equal(polled.revision, before.revision)
    work.events.push({ at: at(3), text: '正在验证' })
    const [next] = overview().nodes
    assert.equal(next.trackKey, before.trackKey)
    assert.equal(next.progress, before.progress)
    assert.notEqual(next.revision, before.revision)
  })

  await t.test('only the current complete ASK envelope makes waiting a decision', (t) => {
    const { db, overview } = setup(t)
    const question = '需要保留上个月的数据吗？'
    const output = '屏幕原文\nASK-abc123\n' + question + '\nENDASK-abc123'
    const stage = { id: 's1', role: 'work', tool: 'codex', status: 'idle', key: 'abc123', output }
    const work = task({ status: 'waiting', stages: [stage] })
    db.tasks.push(work)
    const [ask] = overview().nodes
    assert.equal(ask.attention, 'decision')
    assert.equal(ask.progress, question)
    assert.equal(ask.questions, undefined)
    for (const change of [
      { output: question },
      { key: 'other' },
      { output: output + '\n新的输出' },
      { output: output.split('\nENDASK')[0] },
      { sendPending: true },
      { detached: true },
    ]) {
      work.stages = [{ ...stage, ...change }]
      const [uncertain] = overview().nodes
      assert.equal(uncertain.attention, 'verify')
      assert.notEqual(uncertain.revision, ask.revision)
      assert.doesNotMatch(uncertain.progress, /ASK|原文|上个月/)
    }
  })

  await t.test(
    'a bound conversation survives a terminal restart and a later user turn clears its hint',
    (t) => {
      const { live, overview } = setup(t)
      const reply = assistant('是否使用默认格式？', 3)
      const row = live(1, [reply])
      const [first] = overview([row]).nodes
      assert.equal(first.updated, at(3))
      assert.deepEqual(first.questions, [{ ref: row.historyRef, text: reply.text }])
      assert.equal(first.attention, '')
      const fresh = { ...row, id: 'ext-8-999', tty: 'pts/8', historyTitle: '另一显示名' }
      const [restarted] = overview([fresh]).nodes
      assert.equal(restarted.trackKey, first.trackKey)
      assert.equal(restarted.revision, first.revision)
      const answered = live(1, [reply, { ...user, at: at(4) }], { updated: at(4), revision: 'r2' })
      const [next] = overview([answered]).nodes
      assert.equal(next.trackKey, first.trackKey)
      assert.notEqual(next.revision, first.revision)
      assert.equal(next.questions, undefined)
      assert.doesNotMatch(JSON.stringify(next), /原文|默认格式/)
    },
  )

  await t.test('each group keeps its own member questions, even behind a more recent reply', (t) => {
    const { db, live, overview } = setup(t)
    const a = live(1, [assistant('是否导出报表？', 1)])
    const b = live(2, [assistant('需要补充备注吗？', 4)], { tool: 'codex', origin: 'wsl:Ubuntu' })
    const c = live(3, [assistant('选择哪种方案？', 3)])
    const d = live(4, [assistant('已核对数据。', 5)])
    const terminals = [a, b, c, d]
    const { nodes } = overview(terminals)
    for (const [title, rows] of [
      ['报表', [a, b]],
      ['数据', [c, d]],
    ]) {
      const members = rows.map((r) => nodes.find((n) => n.terminals[0].id === r.id).terminals[0].memberKey)
      saveTaskGroup({ db, terminals, title, members })
    }
    const groups = (rows) => Object.fromEntries(overview(rows).nodes.map((n) => [n.title, n]))
    const before = groups(terminals)
    assert.equal(before.报表.attention, '')
    assert.equal(before.报表.progress, b.historyRef + ' · 需要补充备注吗？')
    assert.deepEqual(before.数据.questions, [{ ref: c.historyRef, text: '选择哪种方案？' }])
    const replace = live(1, [assistant('正在整理。是否导出表格？', 2)], { revision: 'r2' })
    const after = groups([d, c, b, replace])
    assert.equal(after.报表.progress, before.报表.progress)
    assert.equal(after.报表.trackKey, before.报表.trackKey)
    assert.notEqual(after.报表.revision, before.报表.revision)
    assert.deepEqual(Object.fromEntries(after.报表.questions.map((q) => [q.ref, q.text])), {
      [a.historyRef]: '是否导出表格？',
      [b.historyRef]: '需要补充备注吗？',
    })
    assert.equal(after.数据.revision, before.数据.revision)
    assert.deepEqual(after.数据.questions, before.数据.questions)
  })

  await t.test('equal-time group replies stay stable when the next poll reverses the terminal order', (t) => {
    const { db, live, overview } = setup(t)
    const terminals = [live(1, [assistant('是否保留数据？')]), live(2, [assistant('需要重试吗？')])]
    const members = overview(terminals).nodes.map((n) => n.terminals[0].memberKey)
    saveTaskGroup({ db, terminals, title: '同步任务', members })
    const [first] = overview(terminals).nodes
    const [again] = overview(terminals.toReversed()).nodes
    assert.equal(first.questions.length, 2)
    assert.deepEqual(again.questions, first.questions)
    assert.equal(again.progress, first.progress)
    assert.equal(again.revision, first.revision)
  })
})

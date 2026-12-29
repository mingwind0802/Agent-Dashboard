import test from 'node:test'
import assert from 'node:assert/strict'
import { Dispatch, fresh } from '../lib/dispatch.mjs'
import { buildTaskView, saveTaskGroup } from '../lib/task-view.mjs'
import { matchingTerminals, taskGroupQuery, taskTerminals } from '../lib/fleet.mjs'

function fixture() {
  const db = fresh()
  db.settings.managerHostId = 'local'
  const rows = [1, 2, 3].map((n) => ({
    id: 'ext-' + n,
    hostId: 'local',
    pid: 100 + n,
    tty: 'pts/' + n,
    tool: 'codex',
    source: 'vscode',
    status: 'running',
    historyRef: 'H' + n,
    historyTitle: '自动标题' + n,
    path: '/projects/proj' + n,
    binding: 'codex-rollout',
    conversationId: '00000000-0000-0000-0000-00000000000' + n,
    command: 'codex',
    bridgeReady: true,
  }))
  const members = buildTaskView({ db, terminals: rows })
    .slice(0, 2)
    .map((n) => n.terminals[0].memberKey)
  saveTaskGroup({ db, terminals: rows, title: '菜单联调', members })
  return { db, rows }
}
test('a group progress question scopes manager evidence to verified members and cannot dispatch', async () => {
  const { db, rows } = fixture()
  db.messages.push({ role: 'manager', text: '上次 H3' })
  db.lastThread = 'H3'
  db.tasks.push({ id: 'T4', title: '无关工作', hostId: 'local', status: 'queued', stages: [] })
  let observed
  const engine = new Dispatch({
    db,
    manager: {
      decide(_, data) {
        observed = data
        return { intent: 'dispatch', target: 'H1', reply: '' }
      },
    },
    history: {
      get(ref) {
        return { ref }
      },
      context(ref) {
        return { ref, title: ref, excerpts: [{ role: 'assistant', text: '结果 ' + ref }] }
      },
    },
    bridge: { rows: () => rows },
  })
  await engine.chat({ text: '那菜单联调的进度如何？' })
  assert.deepEqual(
    observed.terminals.map((t) => t.groupTitle),
    ['菜单联调', '菜单联调'],
  )
  assert.deepEqual(
    observed.historyEvidence.map((t) => t.ref),
    ['H1', 'H2'],
  )
  assert.doesNotMatch(JSON.stringify(observed), /H3|无关工作/)
  assert.equal(observed.destinations, undefined)
  assert.equal(db.tasks.length, 1)
  assert.match(db.messages.at(-1).text, /H1[\s\S]*H2/)
  assert.doesNotMatch(db.messages.at(-1).text, /H3/)
  assert.equal(rows[0].groupTitle, undefined)
})

test('automatic titles and explicit addresses cannot be reinterpreted as group commands', () => {
  const { db, rows } = fixture()
  const ctx = { hosts: db.hosts, terminals: taskTerminals(db, rows) }
  assert.equal(ctx.terminals[2].groupTitle, undefined)
  for (const text of [
    '自动标题3的进度',
    '菜单联调 pts/3 进度',
    '菜单联调 PID 103 状态',
    '菜单联调 H3 进度',
    '菜单联调 T4 进度',
    '菜单联调继续实现',
  ])
    assert.equal(taskGroupQuery(text, ctx, {}), undefined)
  assert.equal(taskGroupQuery('菜单联调进度', ctx, { historyRef: 'H3' }), undefined)
  assert.deepEqual(
    matchingTerminals('菜单联调 pts/3 进度', ctx).map((t) => t.pid),
    [103],
  )
})

test('normal summaries skip stale, nested and ordinary terminals while explicit identity stays available', () => {
  const { rows } = fixture()
  const ctx = {
    terminals: [
      ...rows,
      { ...rows[0], pid: 201, tty: 'pts/8', tool: 'shell', status: 'idle' },
      { ...rows[0], pid: 202, tty: 'pts/9', stale: true },
      { ...rows[0], pid: 203, tty: 'pts/10', parentAgent: 'codex' },
    ],
  }
  const pids = (text) => matchingTerminals(text, ctx).map((t) => t.pid)
  assert.deepEqual(pids('汇总所有终端进度'), [101, 102, 103])
  assert.deepEqual(pids('查看 pts/8'), [201])
  assert.deepEqual(pids('查看 PID 202'), [202])
  assert.deepEqual(pids('列出空闲 shell'), [201])
  assert.deepEqual(pids('列出所有终端，包括普通终端'), [101, 102, 103, 201])
})

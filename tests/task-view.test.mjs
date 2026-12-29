import test from 'node:test'
import assert from 'node:assert/strict'
import { buildTaskView, removeTaskGroup, saveTaskGroup } from '../lib/task-view.mjs'

const hosts = [
  { id: 'a', alias: 'server', kind: 'ssh' },
  { id: 'b', alias: 'server', kind: 'ssh' },
  { id: 'c', alias: 'other', kind: 'ssh' },
]
const dbOf = (...tasks) => ({ hosts, tasks })
const source = (n, fields = {}) => ({
  id: 'ext-' + n + '-123',
  hostId: 'a',
  tool: 'codex',
  source: 'vscode',
  status: 'running',
  path: '/work/demo',
  tty: 'pts/' + n,
  historyRef: 'H' + n,
  historyTitle: '处理登录',
  startedAt: '2026-01-01T00:00:00Z',
  binding: 'codex-rollout',
  conversationId: '11111111-1111-1111-1111-' + String(n).padStart(12, '0'),
  ...fields,
})
const task = (fields = {}) => ({
  id: 'T001',
  title: '同步用户',
  status: 'executing',
  hostId: 'a',
  tool: 'codex',
  path: '/work/demo',
  updated: '2026-01-01T00:00:00Z',
  stages: [],
  ...fields,
})
const view = (db, ...terminals) => buildTaskView({ db, terminals })
const keys = (db, ...terminals) =>
  view(db, ...terminals).flatMap((n) => n.terminals.map((t) => t.memberKey))

test('one tracked task has separate native plan and work terminals identified by exact tmux names', () => {
  const db = dbOf(
    task({
      stages: [
        { id: 'p', role: 'plan', tool: 'codex', tmuxName: 'agentdeck_plan_abc', finished: 'yesterday' },
        { id: 'x', role: 'watch', tool: 'codex', detached: true },
        { id: 's', role: 'work', tool: 'codex', tmuxName: 'agentdeck_work_def', output: 'private output' },
        { id: 's', role: 'work', tool: 'codex' },
      ],
      evidence: 'private handoff',
    }),
  )
  const terminals = [
    source(1, { hostId: 'b', source: 'tmux', tmuxName: 'agentdeck_plan_abc' }),
    source(2, { source: 'tmux', tmuxName: 'agentdeck_work_def' }),
    source(3, { source: 'tmux', tmuxName: 'agentdeck_work_different' }),
  ]
  const unchanged = structuredClone({ db, terminals })
  const result = buildTaskView({ db, terminals })
  assert.deepEqual({ db, terminals }, unchanged)
  assert.equal(result.length, 1)
  assert.equal(result[0].taskId, 'T001')
  assert.deepEqual(
    result[0].terminals.map((t) => [t.role, t.hostId, t.id, t.tty, t.external, t.status]),
    [
      ['plan', 'a', 'p', 'pts/1', false, 'connected'],
      ['work', 'a', 's', 'pts/2', false, 'connected'],
    ],
  )
  assert.doesNotMatch(JSON.stringify(result), /private/)
})

test('only an actual resumed thread matches its task, never a copied reference, title or directory', () => {
  const live = source(4, { source: 'ssh', tool: 'antigravity', binding: 'agy-presence' })
  const db = dbOf(
    task({
      id: 'T1',
      tool: 'antigravity',
      resumedRef: 'H4',
      title: 'AGY · H4',
      stages: [{ id: 'native', role: 'watch', tool: 'antigravity', conversationId: live.conversationId }],
    }),
    task({ id: 'T2', historyRef: 'H5', title: '处理登录' }),
  )
  const unrelated = source(5)
  const otherHost = { ...live, hostId: 'c' }
  const result = view(db, live, unrelated, otherHost)
  assert.equal(result.length, 4)
  assert.equal(result[0].title, '处理登录')
  assert.equal(result[0].terminals[0].id, live.id)
  assert.equal(result[0].terminals[0].memberKey, undefined)
  assert.equal(result[1].terminals.length, 0)
  assert.deepEqual(
    result.slice(2).map((r) => r.hostId),
    ['a', 'c'],
  )
  const conflict = { ...live, conversationId: unrelated.conversationId }
  const independent = view(db, conflict)
  assert.equal(independent.length, 3)
  assert.equal(independent[0].terminals[0].status, 'unknown')
})

test('external AI nodes use notes, real history titles, or project names and never infer model activity', () => {
  const one = source(1, { note: '  数据检查  ', historyUpdated: '2026-02-01T00:00:00Z' })
  const two = source(2, { source: 'ssh' })
  const three = source(3, { historyTitle: 'Codex · abc12345' })
  const open = source(4, { tool: 'opencode', historyTitle: '', binding: '', conversationId: '' })
  const nodes = view(dbOf(), two, one, three, open, one)
  assert.deepEqual(
    nodes.map((n) => n.title),
    ['数据检查', '处理登录', 'demo', 'demo'],
  )
  assert.ok(nodes.every((n) => n.status === 'connected' && n.terminals[0].status === 'connected'))
  assert.equal(nodes[0].terminals[0].id, one.id)
  assert.equal(nodes[0].terminals[0].hostId, one.hostId)
  assert.equal(nodes.at(-1).terminals[0].memberKey, undefined)
})

test('hidden sessions include shells, old records, stale connections, managers, and subprocesses', () => {
  const hidden = [
    { tool: 'shell' },
    { status: 'idle' },
    { status: 'done' },
    { stale: true },
    { parentAgent: 'codex' },
    { historySource: 'subagent' },
    { historySource: 'manager' },
    { managerSession: true },
    { path: '/home/demo/.local/share/agent-deck-dispatch/manager' },
    { source: 'tmux', tmuxName: 'agentdeck_old_abcd' },
    { source: 'tmux', binding: null },
  ].map((fields, i) => source(i + 1, fields))
  const db = dbOf(
    ...['done', 'stopped', 'error'].map((status) => task({ status })),
    task({
      status: 'observing',
      stages: [{ id: 'unbound', role: 'watch', tool: 'codex', status: 'stopped' }],
    }),
    task({ id: 'T2', status: 'review' }),
    task({ id: 'T3', status: 'queued' }),
    task({ id: 'T4', status: 'error', held: true }),
  )
  assert.deepEqual(
    view(db, ...hidden).map((n) => n.taskId),
    ['T2', 'T3', 'T4'],
  )
})

test('a standalone tmux session needs an unambiguous binding and no unresolved Deck ownership', () => {
  const pane = source(1, { source: 'tmux', tmuxName: 'research' })
  assert.ok(view(dbOf(), pane)[0].terminals[0].memberKey)
  assert.deepEqual(view(dbOf(), pane, { ...pane, id: 'ext-77-123' }), [])
  const db = dbOf(task({ stages: [{ id: 'a1', role: 'work', tool: 'codex' }] }))
  const [node] = view(db, pane)
  assert.equal(view(db, pane).length, 1)
  assert.equal(node.terminals[0].id, 'a1')
  assert.equal(node.terminals[0].status, 'unknown')
})

test('manual groups span hosts and survive new TTY, PID, project registration or history numbering', () => {
  const db = dbOf()
  const a = source(1),
    c = source(2, { hostId: 'c', path: '/other', tool: 'antigravity', binding: 'agy-presence' })
  const members = keys(db, a, c)
  assert.ok(members.every((key) => /^[a-f0-9]{64}$/.test(key)))
  assert.deepEqual(saveTaskGroup({ db, terminals: [a, c], title: ' 联调 ', members }), { ok: true })
  const id = db.taskGroups[0].id
  const changed = { ...a, hostId: 'b', id: 'ext-300-999', historyRef: 'H800', tty: 'pts/300' }
  const result = view(db, changed, c)
  assert.equal(result.length, 1)
  const group = result[0]
  assert.equal(group.groupId, id)
  assert.equal(group.title, '联调')
  assert.equal(group.tool, '')
  assert.equal(group.hostId, '')
  assert.equal(group.path, '')
  assert.deepEqual(
    group.terminals.map((t) => t.memberKey),
    members,
  )
  assert.equal(group.terminals[0].id, changed.id)
  assert.deepEqual(view(db), [])
  assert.equal(view(db, c)[0].terminals.length, 1)
  assert.deepEqual(removeTaskGroup({ db, id }), { ok: true })
  assert.deepEqual(keys(db, changed, c), members)
  assert.equal(view(db, changed, c).length, 2)
})

test('editing a group retains offline members, including those who reconnect after the editor opens', () => {
  const a = source(1),
    b = source(2),
    c = source(3)
  const db = dbOf()
  const [ka, kb, kc] = keys(db, a, b, c)
  saveTaskGroup({ db, terminals: [a, b], title: 'AB', members: [ka, kb] })
  const id = db.taskGroups[0].id
  saveTaskGroup({ db, terminals: [a, b, c], id, title: 'BC', members: [kc], visible: [ka] })
  assert.deepEqual(new Set(db.taskGroups[0].members), new Set([kb, kc]))
  saveTaskGroup({ db, terminals: [b], id, title: 'renamed', members: [kb], visible: [kb, kc] })
  assert.equal(view(db, b, c)[0].terminals.length, 2)
  saveTaskGroup({ db, terminals: [b], id, title: 'kept', members: [kb, kc] })
  assert.equal(db.taskGroups[0].members.length, 2)
  saveTaskGroup({ db, terminals: [b, c], id, title: 'B', members: [kb], visible: [kb, kc] })
  assert.deepEqual(db.taskGroups[0].members, [kb])
})

test('manual groups cannot take members from other groups or claim ambiguous or unbound terminals', () => {
  const db = dbOf(),
    a = source(1),
    b = source(2)
  const [ka, kb] = keys(db, a, b)
  const save = (opts = {}) =>
    saveTaskGroup({ db, title: 'group', terminals: [a, b], members: [ka], ...opts })
  save()
  const before = structuredClone(db)
  for (const options of [
    {},
    { members: [ka, kb] },
    { members: ['H2'] },
    { members: [] },
    { members: [kb, kb] },
    { members: [kb], title: '\n' },
    { members: [kb], id: 'deleted' },
    { visible: 'not a list' },
    { terminals: [{ ...b, binding: undefined }], members: [kb] },
    { terminals: [b, { ...b, id: 'ext-9-111' }], members: [kb] },
  ])
    assert.throws(() => save(options))
  assert.throws(() => removeTaskGroup({ db, id: 'other' }))
  assert.deepEqual(db, before)
})

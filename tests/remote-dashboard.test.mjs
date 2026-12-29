import test from 'node:test'
import assert from 'node:assert/strict'
import { fresh } from '../lib/dispatch.mjs'
import { buildTaskView } from '../lib/task-view.mjs'
import { decorateOverview } from '../lib/task-progress.mjs'
import { remoteAction, remoteSend, remoteState } from '../lib/remote-dashboard.mjs'

function example() {
  const db = fresh()
  db.hosts[0].alias = 'private-alias'
  db.settings.manager = { model: 'sample', key: 'private-manager' }
  db.messages = Array.from({ length: 101 }, (_, i) => ({
    id: 'm' + i,
    role: 'manager',
    text: i ? 'password=test-only' : 'private-prior',
  }))
  const t = {
    id: 'T001',
    hostId: 'local',
    title: '示例',
    goal: '测试',
    tool: 'codex',
    status: 'review',
    path: '/example',
    plan: '仅测试',
    events: [],
    evidence: 'private-context',
    direct: { target: { pid: 77 } },
    stages: [{ key: 'private-stage-key', id: 'mock', tool: 'codex', role: 'plan', output: 'private-pane' }],
  }
  db.tasks.push(t)
  const calls = []
  const engine = {
    task: () => t,
    host: () => db.hosts[0],
    approve: () => calls.push('approve'),
    answer: (_t, _key, text, remote) => calls.push([text, remote]),
    acceptDelivery: () => calls.push('acceptDelivery'),
  }
  const snapshot = () => {
    const terminals = [{ id: 'unused', hostId: 'local', command: 'private-command' }]
    const taskView = buildTaskView({ db, terminals })
    const outcomes = decorateOverview({ db, terminals, nodes: taskView })
    return remoteState({
      db,
      terminals,
      taskView,
      outcomes,
      manager: { status: { ok: true, detail: 'private-state' } },
      chatBusy: false,
      sideCounts: { m0: 5, m1: 2 },
      quotas: { accounts: [{ provider: 'agy', name: 'private-email', remaining: null }] },
    })
  }
  return { db, t, snapshot, engine, calls }
}

test('remote state only exposes the selected overview fields and bounded recent work', () => {
  const { db, t, snapshot } = example()
  for (let i = 0; i < 15; i++) {
    db.tasks.push({
      ...t,
      id: 'done' + i,
      status: 'stopped',
      updated: new Date(2026, 0, i + 1).toISOString(),
    })
  }
  const state = snapshot()
  assert.equal(state.messages.length, 100)
  assert.deepEqual(state.sideCounts, { m1: 2 })
  assert.equal(state.quotas.accounts[0].remaining, null)
  assert.deepEqual(state.terminals, [])
  assert.equal(state.outcomes.length, 12)
  assert.equal(state.tasks.length, 13)
  assert.equal(state.tasks[0].stages[0].result, t.plan)
  assert.doesNotMatch(JSON.stringify(state), /private-|test-only/)
  assert.equal(db.tasks[0].stages[0].output, 'private-pane')
})

test('remote plan approval binds to the plan contents and defers all changes to explicit confirmation', () => {
  const { t, snapshot, engine, calls } = example()
  const params = { id: t.id, planKey: snapshot().tasks[0].stages[0].key }
  const stop = (target) => {
    assert.equal(target.kind, 'approve')
    throw Error('preview')
  }
  assert.throws(() => remoteAction(engine, 'approve', params, stop), /preview/)
  t.plan = '另一份规划'
  assert.throws(() => remoteAction(engine, 'approve', params, () => {}), /版本/)
  assert.deepEqual(calls, [])
  remoteAction(engine, 'approve', { id: t.id, planKey: snapshot().tasks[0].stages[0].key }, () => {})
  assert.deepEqual(calls, ['approve'])
})

test('remote answer and acceptance carry the current version and require a fresh check', () => {
  const { t, snapshot, engine, calls } = example()
  const s = t.stages[0]
  t.status = 'waiting'
  s.status = 'idle'
  s.output = 'ASK-' + s.key + '\n允许继续吗？\nENDASK-' + s.key
  const key = snapshot().taskView[0].decisionKey
  const p = { id: t.id, key, text: '请先补齐用例' }
  remoteAction(engine, 'answerDecision', p, (target) => assert.equal(target.kind, 'answerDecision'))
  s.output = s.output.replace('继续', '提交')
  assert.throws(() => remoteAction(engine, 'answerDecision', p, () => {}), /版本/)
  Object.assign(s, { role: 'work', finished: '2026-01-01', result: '交付' })
  Object.assign(t, { status: 'done', summary: '交付', deliveryPending: true })
  const accept = { id: t.id, key: snapshot().outcomes[0].deliveryKey }
  remoteAction(engine, 'acceptDelivery', accept, () => {})
  s.result = '变更'
  assert.throws(() => remoteAction(engine, 'acceptDelivery', accept, () => {}), /版本/)
  assert.deepEqual(calls, [[p.text, true], 'acceptDelivery'])
})

test('remote messages cannot set execution mode, offline credentials, routing overrides or nested attachments', () => {
  const p = { text: '检查进度', taskId: 'T001' }
  assert.deepEqual(remoteSend(p), p)
  for (const extra of [
    { mode: 'plan' },
    { manager: {} },
    { remoteGuard: true },
    { taskId: {} },
    { text: '' },
    { historyAction: 'handoff' },
  ])
    assert.throws(() => remoteSend({ ...p, ...extra }))
})

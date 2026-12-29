import test from 'node:test'
import assert from 'node:assert/strict'
import { Dispatch, fresh } from '../lib/dispatch.mjs'
import { deliveryKey } from '../lib/delivery.mjs'

// Real scheduler, isolated in-memory storage and a simulated work session.
function fixture(workRole, role = 'work') {
  const db = fresh()
  const calls = []
  const snapshots = []
  const stage = { id: 's1', role, key: 'turn1', tool: 'codex' }
  const task = {
    id: 'T001',
    hostId: 'local',
    path: '/example',
    title: '整理检查结果',
    workRole,
    approval: true,
    tool: stage.tool,
    status: role === 'work' ? 'executing' : 'planning',
    events: [],
    stages: [stage],
  }
  db.tasks.push(task)
  const deck = {
    async show() {
      calls.push('show')
      return { id: stage.id, tool: stage.tool, path: task.path, status: 'idle' }
    },
    async output() {
      calls.push('output')
      const marker = role === 'work' ? 'DONE-' : 'PLAN-'
      return marker + stage.key + '\n同一份完整报告\nEND-' + stage.key
    },
    async send() {
      calls.push('send')
      return { send_id: 's1-1', state: 'landed' }
    },
  }
  const dispatch = new Dispatch({ db, deck, save: () => snapshots.push(structuredClone(db)) })
  return { db, task, stage, dispatch, calls, snapshots }
}

test('new work, advice and review reports require an explicit local acceptance', async () => {
  for (const role of [undefined, 'consult', 'reviewer']) {
    const { db, task, dispatch, calls, snapshots } = fixture(role)
    await dispatch.tick()
    assert.equal(task.status, 'done')
    assert.equal(task.deliveryPending, true)
    assert.equal(task.acceptedAt, undefined)
    const key = deliveryKey(task)
    assert.ok(key)
    const before = structuredClone(db)
    const result = await dispatch.acceptDelivery(task, key)
    assert.equal(result.ok, true)
    assert.ok(Date.parse(result.acceptedAt))
    Object.assign(before.tasks[0], { acceptedAt: result.acceptedAt, deliveryPending: false })
    assert.deepEqual(db, before)
    assert.deepEqual(snapshots.at(-1), before)
    assert.deepEqual(calls, ['show', 'output'])
    assert.equal(deliveryKey(task), '')
    await assert.rejects(dispatch.acceptDelivery(task, key))
    const restored = new Dispatch({ db: structuredClone(snapshots.at(-1)) })
    await assert.rejects(restored.acceptDelivery(restored.task(task.id), key))
  }
})

test('no historical backfill, no incomplete or detached identities, and no plan acceptance', async () => {
  const { task, stage, dispatch, db } = fixture()
  await dispatch.tick()
  for (const change of [
    { deliveryPending: undefined },
    { deliveryPending: 'true' },
    { acceptedAt: 'old' },
    { status: 'executing' },
    { status: 'stopped' },
    { status: 'review' },
    { linked: true },
    { held: true },
    { id: '' },
    { hostId: '' },
    { path: '' },
    { summary: '另一份报告' },
  ])
    assert.equal(deliveryKey({ ...task, ...change }), '')
  for (const change of [
    { id: '' },
    { key: '' },
    { finished: '' },
    { result: '' },
    { detached: true },
    { sendPending: true },
    { tool: 'another' },
    { role: 'plan' },
  ])
    assert.equal(deliveryKey({ ...task, stages: [{ ...stage, ...change }] }), '')
  delete task.deliveryPending
  const history = structuredClone(db)
  await new Dispatch({ db: history }).tick()
  assert.deepEqual(history, db)
  assert.equal(deliveryKey(history.tasks[0]), '')
  const planning = fixture(undefined, 'plan')
  await planning.dispatch.tick()
  assert.equal(planning.task.status, 'review')
  assert.equal(planning.task.deliveryPending, undefined)
  assert.equal(deliveryKey(planning.task), '')
})

test('a delivery version binds one task, session, turn and full report, independent of display names', async () => {
  const { dispatch, task, stage } = fixture()
  await dispatch.tick()
  const key = deliveryKey(task)
  assert.equal(deliveryKey({ ...task, title: '新标题' }), key)
  assert.notEqual(deliveryKey({ ...task, id: 'T002' }), key)
  for (const change of [{ id: 's2' }, { key: 'turn2' }, { finished: 'another-time' }])
    assert.notEqual(deliveryKey({ ...task, stages: [{ ...stage, ...change }] }), key)
  await assert.rejects(dispatch.acceptDelivery(structuredClone(task), key))
  await assert.rejects(dispatch.acceptDelivery(task, ''))
  task.summary = stage.result = '字'.repeat(200) + '甲'
  const previous = deliveryKey(task)
  task.summary = stage.result = '字'.repeat(200) + '乙'
  await assert.rejects(dispatch.acceptDelivery(task, previous))
  assert.equal(task.deliveryPending, true)
})

test('acceptance rolls back failed persistence and cannot race an active follow-up or another click', async () => {
  const { db, dispatch, task, calls } = fixture()
  await dispatch.tick()
  const key = deliveryKey(task)
  const before = structuredClone(db)
  dispatch.locks.add(task.id)
  await assert.rejects(dispatch.acceptDelivery(task, key))
  dispatch.locks.delete(task.id)
  dispatch.save = () => {
    throw Error('storage unavailable')
  }
  await assert.rejects(dispatch.acceptDelivery(task, key), /保存验收记录失败/)
  assert.deepEqual(db, before)
  assert.equal(dispatch.locks.size, 0)
  const gate = Promise.withResolvers()
  dispatch.save = () => gate.promise
  const pending = dispatch.acceptDelivery(task, key)
  await assert.rejects(dispatch.acceptDelivery(task, key))
  await assert.rejects(dispatch.follow(task, '继续'))
  gate.resolve()
  await pending
  assert.equal(dispatch.locks.size, 0)
  assert.deepEqual(calls, ['show', 'output'])
})

test('a new turn needs fresh acceptance even if it returns an identical report', async () => {
  const { dispatch, task } = fixture()
  await dispatch.tick()
  const key = deliveryKey(task)
  await dispatch.acceptDelivery(task, key)
  await dispatch.follow(task, '请复查一次')
  assert.equal(deliveryKey(task), '')
  await dispatch.tick()
  assert.equal(task.deliveryPending, true)
  assert.equal(task.acceptedAt, undefined)
  assert.ok(deliveryKey(task))
  assert.notEqual(deliveryKey(task), key)
  await assert.rejects(dispatch.acceptDelivery(task, key))
  await dispatch.acceptDelivery(task, deliveryKey(task))
})

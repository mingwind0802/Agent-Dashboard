import assert from 'node:assert/strict'
import test from 'node:test'
import { Dispatch, fresh } from '../lib/dispatch.mjs'
import { decisionKey } from '../lib/attention.mjs'

// In-memory manager, history, terminal and worker. No sessions or external I/O.
function setup() {
  const db = fresh()
  db.settings.managerHostId = 'local'
  const host = db.hosts[0]
  Object.assign(host, { path: '/project', tools: ['codex'], health: 'online' })
  const calls = []
  const deck = {
    async launch(h, args) {
      calls.push(['launch', args])
      return { id: 'session-' + calls.length }
    },
    async show(h, id) {
      return { id, tool: 'codex', path: h.path, status: 'idle' }
    },
    async send(h, id, message) {
      calls.push(['send', id, message])
      return { send_id: 'receipt', state: 'landed', session_id: id }
    },
  }
  const manager = {
    config: { provider: 'agy' },
    async decide(h, data) {
      return { intent: data.intent, complex: false, reply: '模拟结果', target: data.destinations?.[0]?.id }
    },
    async change() {
      calls.push(['change'])
    },
  }
  const history = {
    get: (ref) => ({ ref, origin: 'wsl:Ubuntu', count: 1, uuid: 'thread-1', path: host.path }),
    context: (ref) => ({ ref, excerpts: [{ role: 'user', text: '保密摘录' }] }),
  }
  const rows = []
  const bridge = {
    rows: () => rows,
    pin: (row) => ({ id: row.id, pid: row.pid, windowId: 'window-a', conversationId: row.conversationId }),
    enqueue: async (target) => calls.push(['enqueue', target]),
  }
  const engine = new Dispatch({ db, deck, bridge, manager, history })
  return { engine, db, host, calls, deck, manager, history, rows, bridge }
}

async function preview(engine, text) {
  const request = { text }
  const before = structuredClone(engine.db)
  const interrupted = Object.assign(Error('等待本人核对'), { remoteGuard: true })
  let target
  await assert.rejects(
    engine.chat(request, (actual) => {
      target = actual
      throw interrupted
    }),
    (err) => err === interrupted,
  )
  assert.deepEqual(engine.db, before)
  assert.doesNotMatch(JSON.stringify(target), /保密摘录|私密需求/)
  assert.match(target.binding, /^[a-f0-9]{64}$/)
  const confirm = () =>
    engine.chat(request, (actual) => {
      if (actual.binding !== target.binding) throw Error('目标已变化')
      assert.deepEqual(target, actual)
    })
  return { target, confirm }
}

test('remote complex work waits for target confirmation, then for a separate plan approval', async () => {
  const { engine, db, calls, host, deck } = setup()
  const text = '本机新开一个 Codex 会话，先规划再实现私密需求'
  const { target, confirm } = await preview(engine, text)
  assert.equal(target.kind, 'new')
  assert.equal(target.complex, true)
  assert.equal(target.tool, 'codex')
  assert.equal(target.planTool, 'codex')
  assert.equal(target.path, host.path)
  host.path = '/other'
  await assert.rejects(confirm(), /目标已变化/)
  host.path = '/project'
  assert.equal(db.messages.length + db.tasks.length + calls.length, 0)
  await confirm()
  const [t] = db.tasks
  assert.equal(db.messages.filter((m) => m.role === 'user').length, 1)
  assert.equal(t.goal, text)
  assert.equal(t.approval, true)
  assert.equal(db.settings.approval, false)
  assert.equal(t.status, 'planning')
  const key = t.stages[0].key
  deck.output = async () => 'PLAN-' + key + '\n计划内容\nEND-' + key
  await engine.tick()
  assert.equal(t.status, 'review')
  for (const msg of ['批准 T001 计划', '取消 T001'])
    await engine.chat({ text: msg }, () => calls.push(['unexpected']))
  assert.equal(t.status, 'review')
  assert.equal(calls.length, 1)
})

test('remote follow-up compares the stage and session before sending the original message once', async () => {
  const { engine, db, calls } = setup()
  await engine.chat({ text: '本机新开一个 Codex 会话修复样式' })
  const t = db.tasks[0]
  const stage = t.stages[0]
  const { target, confirm } = await preview(engine, '追问 T001，调整私密需求')
  assert.equal(target.kind, 'follow')
  assert.equal(target.sessionId, stage.id)
  assert.equal(target.taskId, t.id)
  const key = stage.key
  stage.key = 'other-turn'
  await assert.rejects(confirm(), /目标已变化/)
  stage.key = key
  assert.equal(calls.length, 1)
  await confirm()
  assert.equal(calls[1][0], 'send')
  assert.match(calls[1][2], /追问 T001，调整私密需求/)
  assert.equal(calls.length, 2)
})

test('remote answers to an existing planner prevent automatic handoff', async () => {
  const { engine, db, deck, calls } = setup()
  await engine.chat({ text: '本机新开一个 Codex 会话，先规划再实现调整' })
  const t = db.tasks[0]
  const stage = t.stages[0]
  t.status = 'waiting'
  stage.status = 'idle'
  stage.output = 'ASK-' + stage.key + '\n用第二种布局吗？\nENDASK-' + stage.key
  deck.output = async () => stage.output
  assert.equal(t.approval, false)
  await engine.chat({ text: '追问 T001，用第二种' }, () => calls.push(['unexpected']))
  assert.match(db.messages.at(-1).text, /任务详情/)
  assert.equal(calls.length, 1)
  await engine.answer(t, decisionKey(t), '用第二种', true)
  assert.equal(t.approval, true)
  assert.equal(calls[1][0], 'send')
})

test('a changed VS Code window or handoff excerpt invalidates the remote preview', async () => {
  const { engine, calls, history, rows, bridge } = setup()
  rows.push({
    id: 'ext-1',
    tty: 'pts/2',
    pid: 56,
    tool: 'codex',
    source: 'vscode',
    hostId: 'local',
    historyRef: 'H1',
    conversationId: 'thread-1',
    path: '/project',
    bridgeReady: true,
  })
  const original = await preview(engine, '让 H1 继续修正私密需求')
  assert.equal(original.target.kind, 'original')
  assert.equal(original.target.historyRef, 'H1')
  const pin = bridge.pin
  bridge.pin = (row) => ({ ...pin(row), windowId: 'window-b' })
  await assert.rejects(original.confirm(), /目标已变化/)
  bridge.pin = pin
  assert.equal(calls.length, 0)
  await original.confirm()
  assert.equal(calls[0][0], 'enqueue')
  const handoff = await preview(engine, '把 H1 交给 Codex，处理私密需求')
  assert.equal(handoff.target.kind, 'new')
  assert.equal(handoff.target.historyRef, 'H1')
  history.context = (ref) => ({ ref, excerpts: [{ role: 'assistant', text: '新内容' }] })
  await assert.rejects(handoff.confirm(), /目标已变化/)
  engine.flow = { requestedModel: () => undefined }
  const [row] = rows
  const t = engine.add({
    hostId: row.hostId,
    path: row.path,
    tool: row.tool,
    historyRef: row.historyRef,
    status: 'waiting',
    vscodeDirect: true,
    direct: { target: pin(row), version: 'turn-1' },
    stages: [{ id: row.id, tool: row.tool, key: 'stage-a', role: 'work' }],
  })
  const follow = await preview(engine, '让 H1 继续修正私密需求')
  assert.equal(follow.target.kind, 'follow')
  assert.equal(follow.target.taskId, t.id)
  t.direct.version = 'turn-2'
  await assert.rejects(follow.confirm(), /目标已变化/)
  assert.equal(calls.length, 1)
})

test('remote reads, account commands and quota failures cannot dispatch or seed local retries', async () => {
  const { engine, manager, db, calls } = setup()
  manager.decide = async () => ({ intent: 'dispatch', target: 'N1', complex: false, reply: '错误决定' })
  const guard = () => calls.push(['unexpected'])
  await engine.chat({ text: '查看所有项目的进度' }, guard)
  assert.equal(db.messages.length, 2)
  for (const text of ['经理换号', 'H1 换到备用号', '重试上一条']) {
    await engine.chat({ text }, guard)
    assert.match(db.messages.at(-1).text, /远程对话不能/)
  }
  engine.router = async () => ({ intent: 'clarify', quota: true, reply: '额度不足' })
  await engine.chat({ text: '本机新开一个 Codex 会话处理需求' }, guard)
  assert.equal(engine.quotaRetry, null)
  await engine.chat({ text: '重试上一条' })
  assert.equal(calls.length + db.tasks.length, 0)
})

test('a failed, missing or asynchronous guard never creates a remote job', async () => {
  const { engine, db, calls } = setup()
  for (const guard of [null, () => false, async () => true])
    await assert.rejects(engine.chat({ text: '本机新开一个 Codex 会话处理需求' }, guard), /远程派单/)
  assert.equal(calls.length + db.tasks.length + db.messages.length, 0)
})

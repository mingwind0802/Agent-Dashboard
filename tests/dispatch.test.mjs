import test from 'node:test'
import assert from 'node:assert/strict'
import { Dispatch, fresh, instruction, extract } from '../lib/dispatch.mjs'
import { decisionKey, decisionQuestion } from '../lib/attention.mjs'
import { deliveryKey } from '../lib/delivery.mjs'

// In-memory Deck boundary. No SSH, process launch, filesystem, model or timer.
// Host ID forms part of a session's identity (two hosts can both have s1).
const agents = ['codex', 'antigravity', 'opencode']
function setup({ approval = false, router } = {}) {
  const db = fresh()
  db.settings.approval = approval
  Object.assign(db.hosts[0], { path: '/srv/demo', health: 'online', tools: agents })
  const server = {
    id: 'remote1',
    name: '远程开发机',
    kind: 'ssh',
    alias: 'dev-2',
    path: '/srv/demo',
    tools: agents,
    health: 'online',
  }
  db.hosts.push(server)
  const rows = new Map(),
    calls = [],
    launches = [],
    sends = [],
    snapshots = []
  const save = () => snapshots.push(structuredClone(db))
  const key = (host, id) => host.id + '/' + id
  function put(host, row) {
    const record = {
      path: host.path,
      status: 'running',
      tool: 'codex',
      title: '工作会话',
      output: '',
      ...row,
    }
    rows.set(key(host, record.id), record)
    return record
  }
  function row(host, id) {
    const record = rows.get(key(host, id))
    if (!record) throw new Error('Unexpected session ' + key(host, id))
    return record
  }
  const deck = {
    async probe(host) {
      calls.push('probe')
      return { version: '1.16.48', tools: host.tools }
    },
    async launch(host, args) {
      calls.push('launch')
      const id = 's' + (launches.filter((x) => x.host === host.id).length + 1)
      launches.push({ host: host.id, id, ...args })
      return { ...put(host, { id, title: args.title, tool: args.tool, path: args.path }) }
    },
    async show(host, id) {
      calls.push('show')
      return { ...row(host, id) }
    },
    async output(host, id, { pane } = {}) {
      calls.push(pane ? 'pane' : 'output')
      const s = row(host, id)
      return (pane ? s.pane : undefined) ?? s.output
    },
    async send(host, id, message, options) {
      calls.push('send')
      row(host, id)
      sends.push({ host: host.id, id, message, options })
      return { send_id: 'request-' + sends.length, state: 'queued', session_id: id }
    },
    async sendStatus(host, id) {
      calls.push('sendStatus')
      return { send_id: id, state: 'landed' }
    },
  }
  const dispatch = new Dispatch({ db, deck, save, router })
  function chat(text, p = {}) {
    return dispatch.chat({ text, hostId: server.id, tool: 'codex', ...p })
  }
  function current(t = db.tasks[0]) {
    const s = t.stages.at(-1)
    return row(dispatch.host(t.hostId), s.id)
  }
  function deliver(t, body) {
    const s = t.stages.at(-1)
    Object.assign(current(t), { status: 'idle', output: frame(s, body) })
  }
  return {
    db,
    deck,
    dispatch,
    server,
    chat,
    rows,
    put,
    current,
    deliver,
    launches,
    sends,
    calls,
    snapshots,
  }
}

const frame = (s, body) =>
  [(s.role === 'plan' ? 'PLAN' : 'DONE') + '-' + s.key, body, 'END-' + s.key].join('\n')

test('explicit independent jobs keep the user goal and the read-only role on follow-up', async () => {
  for (const [msg, role, expected] of [
    ['新开一个 Codex 军师，分析订单的重试策略', 'consult', /反例与备选方案/],
    ['新开一个只读代码审查员，核对订单模块', 'reviewer', /审查版本.*未审/],
  ]) {
    const f = setup()
    await f.chat(msg)
    const [t] = f.db.tasks
    assert.equal(t.goal, msg)
    assert.equal(t.workRole, role)
    assert.match(f.launches[0].prompt, /本次只读，禁止修改文件/)
    assert.match(f.launches[0].prompt, expected)
    f.deliver(t, '交付报告')
    await f.dispatch.tick()
    await f.dispatch.follow(t, '继续查找边界情况')
    assert.match(f.sends[0].message, expected)
    assert.match(f.sends[0].message, /本次只读/)
  }
})

test('explicit read-only roles skip implementation planning even for a complex goal', async () => {
  for (const [text, role] of [
    ['新开一个 Codex 的代码审查员，评估重构方案', 'reviewer'],
    ['新开一个 Codex 会话给我做代码审查，核对迁移风险', 'reviewer'],
    ['开个 Codex 军师，分析迁移方案', 'consult'],
  ]) {
    const f = setup({
      approval: true,
      router: async () => ({
        intent: 'dispatch',
        hostId: 'remote1',
        tool: 'codex',
        complex: true,
        plannerTool: 'codex',
      }),
    })
    await f.chat(text, { mode: 'plan' })
    const [task] = f.db.tasks
    assert.equal(task?.workRole, role, text)
    assert.equal(task.complex, false)
    assert.equal(task.stages[0].role, 'work')
    assert.match(f.launches[0].prompt, /本次只读，禁止修改文件/)
    f.deliver(task, '已核对')
    await f.dispatch.tick()
    assert.equal(task.status, 'done')
    assert.equal(f.launches.length, 1)
  }
})

test('review a delivered task independently in its own directory, with no write to the original worker', async () => {
  const f = setup()
  await f.chat('用 AGY 修复订单列表')
  const [first] = f.db.tasks
  assert.match(f.launches[0].prompt, /不要自行合并/)
  f.deliver(first, '已修复翻页')
  await f.dispatch.tick()
  f.dispatch.manager = { decide: async () => ({ intent: 'dispatch', reply: '', complex: false }) }
  f.dispatch.history = {}
  f.db.settings.managerHostId = 'local'
  f.db.settings.preferCodex = true
  await f.chat(first.id + ' 另开一个 Codex 代码审查会话，核对本次交付的实际差异、验收条件和测试缺口。', {
    taskId: first.id,
  })
  assert.equal(f.sends.length, 0)
  assert.equal(f.launches.length, 2, f.db.messages.at(-1).text)
  assert.equal(f.launches[1].tool, 'codex')
  assert.equal(f.launches[1].path, first.path)
  assert.match(f.launches[1].prompt, /本次只读.*审查版本/)
  assert.match(f.launches[1].prompt, /已修复翻页/)
  assert.equal(first.deliveryPending, true)
  const review = f.db.tasks.find((t) => t !== first)
  assert.equal(review.workRole, 'reviewer')
  f.deliver(review, '还缺边界检查')
  await f.dispatch.tick()
  f.dispatch.router = async () => ({ intent: 'followup', taskId: review.id, complex: true })
  await f.chat('追问 ' + review.id + '，继续分析迁移影响')
  const latest = f.db.tasks.find((t) => t !== review && t !== first)
  assert.equal(latest.workRole, 'reviewer')
  assert.equal(latest.status, 'planning')
  f.deliver(latest, '先调查兼容性')
  await f.dispatch.tick()
  assert.match(f.launches.at(-1).prompt, /本次只读.*审查版本/)
  assert.equal(f.sends.length, 0)
})

test('no silent fallback for an unavailable specific model or a negated role request', async () => {
  for (const msg of [
    '把代码审查交给 DeepSeek',
    '让 Astra 当军师，分析订单设计',
    '不要新开审查会话，只说说建议',
  ]) {
    const f = setup()
    await f.chat(msg)
    assert.equal(f.launches.length, 0)
    assert.equal(f.sends.length, 0)
    assert.equal(f.db.tasks.length, 0)
  }
})

test('receipt queries are local, cannot change or bury the current delivery, and never write to a worker', async () => {
  const f = setup()
  await f.chat('修复登录提示')
  const [first] = f.db.tasks
  f.deliver(first, '已核对提示')
  await f.dispatch.tick()
  f.dispatch.manager = {
    decide: async () => {
      throw Error('receipt queries must not call the manager')
    },
  }
  f.dispatch.history = {}
  f.db.settings.managerHostId = 'local'
  const before = structuredClone(first)
  for (let i = 0; i < 12; ++i)
    f.db.tasks.push({ ...before, status: 'review', id: 'T1' + i, plan: '其他方案' })
  for (const msg of [
    'T001 已验收了吗？',
    'T001 还需要验收吗？',
    '有几项待验收',
    '列出待验收的交付',
    '哪些交付待验收？',
  ]) {
    await f.chat(msg)
    const answer = f.db.messages.at(-1).text
    assert.match(answer, /T001.*已交付，待验收/)
    assert.doesNotMatch(answer, /其他方案|must not call/)
  }
  await f.chat('T001 确认验收')
  assert.match(f.db.messages.at(-1).text, /打开交付报告/)
  assert.deepEqual(first, before)
  assert.equal(f.sends.length, 0)
  assert.equal(f.launches.length, 1)
})

test('an edited review draft stays pinned to the selected task and version or stops before any delivery', async () => {
  const f = setup()
  await f.chat('修复订单列表')
  const [first] = f.db.tasks
  f.deliver(first, '交付前一版')
  await f.dispatch.tick()
  const p = { taskId: first.id, reviewKey: deliveryKey(first) }
  const review = '另开一个 Codex 代码审查会话，核对本次交付'
  f.dispatch.manager = { decide: async () => ({ intent: 'followup', reply: '', complex: false }) }
  f.dispatch.history = {}
  f.db.settings.managerHostId = 'local'
  f.server.path = '/different'
  await f.chat(review, { ...p, reviewKey: 'old' })
  await f.chat('改为执行', p)
  await f.chat('T001 另开一个 Codex 会话，对本次交付做代码审查。')
  await f.chat('T001 请独立审查这次交付，不要写回原会话')
  assert.equal(f.sends.length, 0)
  assert.equal(f.launches.length, 1)
  await f.chat(review, p)
  assert.equal(f.launches.length, 2, f.db.messages.at(-1).text)
  assert.equal(f.launches[1].path, first.path)
  assert.match(f.launches[1].prompt, /交付前一版/)
  assert.equal(f.sends.length, 0)
})
const ask = (s, body) => ['ASK-' + s.key, body, 'ENDASK-' + s.key].join('\n')
async function awaitingAnswer(goal = '核对导出格式') {
  const f = setup()
  await f.chat(goal)
  const [t] = f.db.tasks
  const s = t.stages[0]
  s.at = new Date(Date.now() - 60000).toISOString()
  Object.assign(f.current(), { status: 'idle', output: ask(s, '是否保留旧版本？') })
  await f.dispatch.tick()
  await f.dispatch.tick()
  assert.equal(t.status, 'waiting')
  assert.ok(decisionKey(t))
  return { ...f, t, s, key: decisionKey(t) }
}
const gate = () => {
  let release
  const wait = new Promise((resolve) => {
    release = resolve
  })
  return { wait, release }
}

test('marker parser rejects echoed prompts, foreign deliveries and partial or blank replies', () => {
  const s = { key: 'abc123', role: 'plan' }
  assert.equal(extract(instruction({ id: 'T001', goal: '分解登录需求' }, s), s), '')
  assert.equal(extract(frame({ ...s, key: 'other' }, '旧任务'), s), '')
  assert.equal(extract(frame({ ...s, role: 'work' }, '错角色'), s), '')
  assert.equal(extract('PLAN-abc123\n尚未写完', s), '')
  assert.equal(extract(frame(s, ' \n   '), s), '')
  assert.equal(
    extract('提示\r\n• \x1b[32mPLAN-abc123\x1b[0m\r\n│ 核对登录流程 │\n┃ END-abc123 ┃', s),
    '核对登录流程',
  )
})

test('a single conversation delegates simple work, queries it without interrupting it, and reports delivery', async () => {
  const f = setup()
  const text = '在 dev-2 上用 agy 修复按钮文案'
  await f.chat(text, { hostId: 'local' })
  const [t] = f.db.tasks
  assert.equal(t.status, 'executing')
  assert.equal(t.stages[0].role, 'work')
  assert.equal(f.launches.length, 1)
  assert.equal(f.launches[0].host, 'remote1')
  assert.equal(f.launches[0].tool, 'antigravity')
  assert.equal(f.launches[0].path, '/srv/demo')
  assert.ok(f.launches[0].prompt.includes(text))
  assert.match(f.launches[0].prompt, /不要自行合并、推送、发布或部署.*实际测试、未覆盖项和复核入口/)
  assert.equal(
    f.snapshots.some((db) => db.tasks[0]?.status === 'starting'),
    true,
  )
  f.current().output = '已定位按钮文案'
  const before = structuredClone(t)
  await f.chat('查看 T001 的最新输出')
  assert.match(f.db.messages.at(-1).text, /已定位按钮文案/)
  assert.deepEqual(t, before)
  assert.equal(f.sends.length, 0)
  f.deliver(t, '文案已修复，按钮测试通过。')
  await f.dispatch.tick()
  assert.equal(t.status, 'done')
  assert.equal(t.summary, '文案已修复，按钮测试通过。')
  assert.ok(f.db.messages.at(-1).text.includes(t.summary))
  assert.equal(f.launches.length, 1)
  assert.ok(f.calls.every((x) => ['show', 'output', 'pane', 'launch', 'probe'].includes(x)))
})

test('reading a completed plan never performs the automatic handoff or touches the task', async () => {
  const f = setup()
  await f.chat('用 agy 重构登录模块')
  const [t] = f.db.tasks
  assert.match(f.db.messages.at(-1).text, /Codex 独立规划.*AGY 会话执行/)
  f.deliver(t, '最新方案已就绪')
  const before = structuredClone(t)
  const notifications = f.db.messages.length
  const calls = f.calls.length
  await f.chat('汇总任务进度')
  assert.equal(f.calls.length, calls)
  await f.chat('查看 T001 的最新输出')
  assert.match(f.db.messages.at(-1).text, /方案待调度器接收.*最新方案已就绪/s)
  assert.doesNotMatch(f.db.messages.at(-1).text, /PLAN-|END-/)
  assert.equal(f.db.messages.length, notifications + 4)
  const snapshot = await f.dispatch.readTask(t)
  assert.match(snapshot.stages[0].output, /最新方案已就绪/)
  assert.equal(snapshot.stages[0].status, 'idle')
  assert.deepEqual(t, before)
  assert.equal(f.launches.length, 1)
  assert.equal(f.sends.length, 0)
  assert.equal(f.dispatch.locks.size, 0)
  await f.dispatch.tick()
  assert.equal(f.launches.length, 2)
  assert.equal(t.status, 'executing')
  assert.equal(t.plan, '最新方案已就绪')
})

test('manual reads do not consume delivery receipts, increment idle counters or disturb a lock', async () => {
  const f = setup()
  await f.chat('检查输入框')
  const [t] = f.db.tasks
  const s = t.stages[0]
  s.at = new Date(Date.now() - 60000).toISOString()
  Object.assign(f.current(), { status: 'idle', output: '没有交付标记' })
  await f.dispatch.tick()
  assert.equal(s.quiet, 1)
  const before = structuredClone(t)
  await f.chat('T001 的进度如何？')
  assert.deepEqual(t, before)
  f.dispatch.locks.add(t.id)
  const calls = f.calls.length
  await f.dispatch.readTask(t)
  assert.equal(f.calls.length, calls)
  assert.ok(f.dispatch.locks.has(t.id))
  f.dispatch.locks.delete(t.id)
  await f.chat('T001 继续检查输入框的颜色')
  assert.equal(s.sendPending, true)
  const next = structuredClone(t)
  await f.chat('查看 T001 的最新输出')
  assert.equal(f.calls.includes('sendStatus'), false)
  assert.deepEqual(t, next)
  assert.match(f.db.messages.at(-1).text, /尚未确认送达/)
})

test('manual reads reject an identity mismatch and drop results from a replaced stage', async () => {
  const f = setup()
  await f.chat('核对标题')
  const [t] = f.db.tasks
  const before = structuredClone(t)
  const show = f.deck.show
  f.deck.show = async () => ({ ...f.current(), path: '/another' })
  const mismatch = await f.dispatch.readTask(t)
  assert.match(mismatch.connectionError, /不一致/)
  assert.deepEqual(t, before)
  assert.equal(f.calls.includes('output'), false)
  f.deck.show = show
  const delay = gate(),
    reading = gate()
  f.deck.output = async () => {
    reading.release()
    await delay.wait
    return '不应带入下一轮'
  }
  const pending = f.dispatch.readTask(t)
  await reading.wait
  t.stages.at(-1).key = 'new-turn'
  delay.release()
  const result = await pending
  assert.deepEqual(result, t)
  assert.notEqual(result.stages[0], t.stages[0])
})

test('only the current question can block a task and it cannot complete a partial plan', async () => {
  const f = setup()
  await f.chat('重构搜索接口')
  const [t] = f.db.tasks
  const s = t.stages[0]
  const oldKey = s.key
  assert.ok(f.launches[0].prompt.includes('ASK-' + oldKey))
  const question = 'ASK-' + oldKey + '\n要保留旧版接口吗？\nENDASK-' + oldKey
  assert.equal(extract('PLAN-' + oldKey + '\n未完\n' + question, s), '')
  s.at = new Date(Date.now() - 60000).toISOString()
  Object.assign(f.current(), { status: 'idle', output: question })
  await f.dispatch.tick()
  await f.dispatch.tick()
  assert.equal(t.status, 'waiting')
  assert.match(f.db.messages.at(-1).text, /等你决定.*\n要保留旧版接口吗？/)
  const linked = f.put(f.server, { id: 'linked', status: 'waiting', output: '需要检查' })
  await f.dispatch.track(f.server, linked.id)
  await f.chat('现在哪些任务需要我处理？')
  assert.match(f.db.messages.at(-1).text, /1 项等你决定，1 项待核实。.*T001.*要保留旧版接口吗？.*T002/s)
  await f.chat('T001 继续保留旧版接口')
  assert.notEqual(s.key, oldKey)
  assert.ok(f.sends[0].message.includes('ASK-' + s.key))
  s.at = new Date(Date.now() - 60000).toISOString()
  await f.dispatch.tick()
  await f.dispatch.tick()
  await f.chat('现在哪些任务需要我处理？')
  assert.match(f.db.messages.at(-1).text, /0 项等你决定，2 项待核实/)
  assert.doesNotMatch(f.db.messages.at(-1).text, /要保留旧版接口吗/)
  assert.equal(f.launches.length, 1)
  assert.equal(f.sends.length, 1)
})

test('only the literal enabled preference is passed into the router', async () => {
  const preferences = []
  const f = setup({
    router: async (_, ctx) => {
      preferences.push(ctx.preferCodex)
      return { intent: 'status' }
    },
  })
  for (const value of [undefined, false, 'true', true]) {
    f.db.settings.preferCodex = value
    await f.chat('任务进度')
  }
  assert.deepEqual(preferences, [false, false, false, true])
})

test('a newer ASK supersedes the same-key plan or report even when the other source has an old delivery', async () => {
  for (const goal of ['重构导航模块', '核对搜索入口']) {
    const f = setup()
    await f.chat(goal)
    const [t] = f.db.tasks
    const [s] = t.stages
    s.at = new Date(Date.now() - 60000).toISOString()
    const old = frame(s, '已过时的交付')
    const request = ask(s, '保留旧导航吗？')
    assert.equal(extract(old + '\n' + request, s), '')
    assert.equal(extract(request + '\n' + old, s), '已过时的交付')
    Object.assign(f.current(), { status: 'waiting', output: old + '\nASK-' + s.key, pane: old })
    await f.dispatch.tick()
    f.current().output = old + '\n' + request
    await f.dispatch.tick()
    assert.equal(t.status, 'waiting')
    assert.equal(decisionQuestion(t), '保留旧导航吗？')
    assert.equal(f.launches.length, 1)
    assert.ok(!f.calls.includes('pane'))
  }
})

test('an explicit answer targets the exact open turn once and preserves the goal and manager context', async () => {
  const f = await awaitingAnswer()
  const { t, s, key } = f
  const goal = t.goal
  f.db.lastThread = 'H42'
  const text = '  保留旧版本。\n先核实是否兼容，再导出。  '
  const pending = f.dispatch.answer(t, key, text)
  await assert.rejects(f.dispatch.answer(t, key, text))
  assert.deepEqual(await pending, { ok: true, pending: true })
  assert.equal(f.sends.length, 1)
  assert.equal(f.sends[0].host, f.server.id)
  assert.equal(f.sends[0].id, s.id)
  assert.ok(f.sends[0].message.includes('\n' + text + '\n'))
  assert.ok(f.sends[0].message.includes('DONE-' + s.key))
  assert.equal(f.db.lastThread, 'H42')
  assert.equal(f.db.tasks.length, 1)
  assert.equal(t.status, 'executing')
  assert.equal(t.goal, goal)
  assert.equal(decisionKey(t), '')
  await assert.rejects(f.dispatch.answer(t, key, text))
  assert.equal(f.sends.length, 1)
  f.deliver(t, '检查完毕')
  await f.dispatch.tick()
  assert.equal(t.status, 'done')
})

test('version binds the original full question, task and current stage, including masked parts', async () => {
  const f = await awaitingAnswer()
  const { t, s, key } = f
  const copy = (change) => ({ ...t, stages: [{ ...s, ...change }] })
  const a = copy({ output: ask(s, '是否保留 password=alpha123 这一配置？') })
  const b = copy({ output: ask(s, '是否保留 password=bravo123 这一配置？') })
  assert.equal(decisionQuestion(a), decisionQuestion(b))
  assert.notEqual(decisionKey(a), decisionKey(b))
  for (const other of [{ ...t, id: 'T002' }, copy({ id: 's2' }), copy({ key: 'replaced' }), a]) {
    assert.notEqual(decisionKey(other), key)
    await assert.rejects(f.dispatch.answer(t, decisionKey(other), '继续'))
  }
  await assert.rejects(f.dispatch.answer(structuredClone(t), key, '继续'))
  for (const text of ['', '  \n', null, 123, 'x\x00', '中'.repeat(1001)])
    await assert.rejects(f.dispatch.answer(t, key, text))
  assert.equal(f.sends.length, 0)
  assert.equal(decisionKey(t), key)
})

test('check the live question and identity under the task lock; stale panes are not a fallback', async () => {
  for (const change of ['reworded', 'answered', 'empty', 'busy', 'moved', 'stop']) {
    const f = await awaitingAnswer()
    const { t, s, key } = f
    const row = f.current()
    row.pane = row.output
    f.deck.output = async (_, id, { pane }) => {
      assert.equal(id, s.id)
      assert.ok(f.dispatch.locks.has(t.id))
      if (pane) return row.pane
      if (change === 'reworded') return ask(s, '是否启用新版本？')
      if (change === 'answered') return row.output + '\n用户已答复'
      if (change === 'empty') return ''
      if (change === 'busy') row.status = 'running'
      if (change === 'moved') row.path = '/another'
      if (change === 'stop') f.dispatch.stop(t)
      return row.output
    }
    await assert.rejects(f.dispatch.answer(t, key, '可以'))
    assert.equal(f.dispatch.locks.size, 0)
    assert.equal(t.status, change === 'stop' ? 'stopped' : 'waiting')
    assert.equal(f.sends.length, 0)
  }
})

test('unknown, failed or interrupted answer submissions are reported and cannot be replayed', async () => {
  for (const failure of ['missing', 'unknown', 'failed', 'stopped', 'timeout']) {
    const f = await awaitingAnswer()
    const { t, key } = f
    let attempts = 0
    f.deck.send = async () => {
      attempts++
      if (failure === 'timeout') throw Error('no receipt')
      if (failure === 'stopped') f.dispatch.stop(t)
      if (failure === 'missing') return {}
      return { send_id: 'r1', state: failure === 'stopped' ? 'landed' : failure }
    }
    await assert.rejects(f.dispatch.answer(t, key, '保留'), /勿重复提交/)
    assert.equal(t.status, failure === 'stopped' ? 'stopped' : 'error')
    assert.equal(t.held, true)
    await assert.rejects(f.dispatch.answer(t, key, '保留'))
    await f.dispatch.tick()
    assert.equal(attempts, 1)
  }
})

test('a failed pre-send checkpoint cannot report an answer as submitted', async () => {
  const f = await awaitingAnswer()
  const original = f.dispatch.save
  f.dispatch.save = () => {
    if (f.t.status === 'sending') throw Error('保存状态失败')
    original()
  }
  await assert.rejects(f.dispatch.answer(f.t, f.key, '保留'), /保存状态失败/)
  assert.equal(f.t.status, 'waiting')
  assert.equal(decisionKey(f.t), f.key)
  assert.equal(f.sends.length, 0)
})

test('a complex reply cannot enqueue or redirect an open question; an explicit planner answer stays with it', async () => {
  for (const goal of ['核对导出格式', '重构导航模块']) {
    const f = await awaitingAnswer(goal)
    const { t, key } = f
    f.dispatch.manager = {}
    f.dispatch.history = {}
    f.db.settings.managerHostId = 'local'
    f.dispatch.router = async () => ({ intent: 'followup', taskId: t.id, complex: true })
    await f.chat(t.id + ' 继续重构整个模块')
    assert.match(f.db.messages.at(-1).text, /任务详情.*答复/)
    assert.equal(f.db.tasks.length, 1)
    assert.equal(f.sends.length, 0)
    assert.equal(f.launches.length, 1)
    f.deck.send = async () => ({ send_id: 'r1', state: 'landed' })
    assert.deepEqual(await f.dispatch.answer(t, key, '可'.repeat(1000)), { ok: true, pending: false })
    assert.equal(t.status, t.complex ? 'planning' : 'executing')
  }
})

test('old tasks inherit the approval setting only if their own approval flag is absent', async () => {
  for (const [saved, current, review] of [
    [undefined, true, true],
    [undefined, false, false],
    [true, false, true],
    [false, true, false],
  ]) {
    const f = setup({ approval: saved })
    await f.chat('重构日志模块')
    const [t] = f.db.tasks
    if (saved === undefined) delete t.approval
    f.db.settings.approval = current
    f.deliver(t, '计划已交付')
    await f.dispatch.tick()
    assert.equal(t.status, review ? 'review' : 'executing')
    assert.equal(f.launches.length, review ? 1 : 2)
    if (review) {
      delete t.stages[0].key
      await assert.rejects(f.dispatch.approve(t), /缺少方案版本/)
    }
  }
})

test('automatic handoff retries a busy directory once free and does not block background ticks', async () => {
  const f = setup()
  await f.chat('重构导航模块')
  const [task] = f.db.tasks
  const gate = { hostId: task.hostId, path: task.path }
  f.dispatch.swaps.set('temporary', { ...gate, busy: true })
  f.deliver(task, '隔离样式')
  await f.dispatch.tick()
  assert.equal(f.launches.length, 1)
  assert.equal(task.autoHandoff, task.stages[0].key)
  assert.equal(task.status, 'queued')
  f.dispatch.swaps.clear()
  const launch = f.deck.launch
  const ready = Promise.withResolvers()
  f.deck.launch = async (...args) => {
    await ready.promise
    return launch(...args)
  }
  f.dispatch.background = true
  await f.dispatch.tick()
  assert.equal(task.status, 'starting')
  assert.equal(task.autoHandoff, undefined)
  await f.dispatch.tick()
  ready.resolve()
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(f.launches.length, 2)
  assert.equal(task.status, 'executing')
})

test('planner and worker are separate sessions; parallel polls never replay a handoff', async () => {
  const f = setup()
  await f.chat('用 agy 重构登录模块')
  const [t] = f.db.tasks
  assert.equal(t.status, 'planning')
  const [planner] = t.stages
  assert.equal(planner.tool, 'codex')
  assert.equal(planner.role, 'plan')
  assert.match(f.launches[0].prompt, /只读|禁止修改/)
  f.current().output = f.launches[0].prompt
  await f.dispatch.tick()
  assert.equal(f.launches.length, 1, 'echo is not a completed plan')
  const body = '1. 解耦会话存储\n2. 补充认证回归测试'
  f.deliver(t, body)
  await Promise.all([f.dispatch.tick(), f.dispatch.refreshTask(t), f.dispatch.tick()])
  assert.equal(t.status, 'executing')
  assert.equal(t.plan, body)
  assert.equal(t.stages.length, 2)
  const worker = t.stages[1]
  assert.equal(worker.role, 'work')
  assert.equal(worker.tool, 'antigravity')
  assert.notEqual(worker.key, planner.key)
  assert.notEqual(worker.id, planner.id)
  assert.equal(f.launches.length, 2)
  assert.ok(f.launches[1].prompt.includes(body))
  assert.ok(f.launches[1].prompt.includes(t.goal))
  assert.equal(f.sends.length, 0, 'planner must never receive implementation work')
  f.current().output = frame(planner, body)
  await f.dispatch.tick()
  assert.equal(t.status, 'executing', 'prior-stage output is not a worker delivery')
  f.deliver(t, '已按计划完成，回归用例通过')
  await f.dispatch.tick()
  const count = f.db.messages.length
  await f.dispatch.tick()
  const restore = new Dispatch({ db: structuredClone(f.db), deck: f.deck })
  await restore.tick()
  assert.equal(restore.db.tasks[0].status, 'done')
  assert.equal(restore.db.messages.length, count)
  assert.equal(f.launches.length, 2)
})

test('explicit planner and executor pair is respected across the authorization gate', async () => {
  const f = setup({ approval: true })
  await f.chat('用 OpenCode 先做规划，再让 agy 执行登录改造')
  const [t] = f.db.tasks
  assert.equal(t.status, 'planning')
  assert.equal(f.launches[0].tool, 'opencode')
  f.deliver(t, '检查现状，然后调整登录接口')
  await f.dispatch.tick()
  assert.equal(t.status, 'review')
  for (const text of ['T001 的计划是什么？', '先不要批准 T001 的计划', '现在进度如何？']) await f.chat(text)
  await f.dispatch.tick()
  assert.equal(f.launches.length, 1)
  assert.equal(f.sends.length, 0)
  await Promise.all([f.chat('批准 T001 的计划'), f.chat('批准 T001 的计划')])
  assert.equal(f.launches.length, 2)
  assert.equal(f.launches[1].tool, 'antigravity')
  assert.equal(t.status, 'executing')
})

test('refuses to start work without an actual planner handoff', async () => {
  const f = setup()
  await f.chat('重构组件')
  const [t] = f.db.tasks
  await assert.rejects(f.dispatch.start(t, 'work'))
  await assert.rejects(f.dispatch.approve(t))
  assert.equal(t.status, 'planning')
  assert.equal(f.launches.length, 1)
})

test('approval is durable through a restart and cannot be replayed by the same user request', async () => {
  const f = setup({ approval: true })
  await f.chat('优化搜索体验', { mode: 'plan' })
  f.deliver(f.db.tasks[0], '根据关键词和错误类型分类显示。')
  await f.dispatch.tick()
  const db = structuredClone(f.db)
  const afterRestart = new Dispatch({ db, deck: f.deck })
  await afterRestart.tick()
  assert.equal(db.tasks[0].status, 'review')
  assert.equal(f.launches.length, 1)
  await afterRestart.chat({ text: '批准 T001 的计划' })
  await afterRestart.chat({ text: '批准 T001 的计划' })
  assert.equal(db.tasks[0].status, 'executing')
  assert.equal(f.launches.length, 2)
  assert.equal(db.tasks[0].stages[0].result, db.tasks[0].plan)
})

test('the worker cannot reuse the planner ID and a failed handoff is not replayed', async () => {
  const f = setup()
  await f.chat('重构订单流程')
  const [t] = f.db.tasks
  f.deliver(t, '逐步优化订单校验。')
  let attempts = 0
  f.deck.launch = async () => {
    attempts++
    return { id: t.stages[0].id, status: 'idle' }
  }
  await f.dispatch.tick()
  await f.dispatch.tick()
  assert.equal(attempts, 1)
  assert.equal(t.status, 'error')
  assert.equal(f.sends.length, 0)
})

test('a stale session identity blocks both output collection and follow-up', async () => {
  const f = setup()
  await f.chat('更新文档')
  const [t] = f.db.tasks
  f.deck.show = async () => ({ ...f.current(), id: 'different', status: 'idle' })
  await f.dispatch.tick()
  await assert.rejects(f.dispatch.follow(t, '继续更新'))
  assert.equal(f.sends.length, 0)
  assert.ok(!f.calls.includes('output') && !f.calls.includes('pane'))
  assert.ok(t.connectionError || t.error)
})

test('an idle Codex task can complete via the terminal when transcript output lags', async () => {
  const f = setup()
  await f.chat('检查测试入口位置')
  const [t] = f.db.tasks
  Object.assign(f.current(), {
    status: 'idle',
    output: '上一轮的回复',
    pane: frame(t.stages[0], '测试入口为 tests/'),
  })
  await f.dispatch.tick()
  assert.equal(t.status, 'done')
  assert.equal(t.summary, '测试入口为 tests/')
  assert.ok(f.calls.includes('pane'))
})

test('alternate questions remain answerable over a noisy pane but a newer question cancels delivery', async () => {
  for (const scenario of ['noise', 'footer', 'caught-up', 'changed']) {
    const changed = scenario === 'changed'
    const f = setup()
    await f.chat('用 AGY 检查入口')
    const [task] = f.db.tasks
    const [stage] = task.stages
    stage.at = new Date(Date.now() - 60000).toISOString()
    const row = f.current()
    Object.assign(row, { status: 'waiting', pane: '┃ AGY', output: ask(stage, '继续验证吗？') })
    if (scenario === 'footer') row.pane = row.output + '\n╰─────╯'
    await f.dispatch.tick()
    await f.dispatch.tick()
    assert.equal(decisionQuestion(task), '继续验证吗？')
    const key = decisionKey(task)
    if (changed) row.pane = ask(stage, '改用另一个方案吗？')
    if (scenario === 'caught-up') row.pane = row.output
    const attempt = f.dispatch.answer(task, key, '继续')
    if (changed) await assert.rejects(attempt, /变化/)
    else await attempt
    assert.equal(f.sends.length, changed ? 0 : 1)
  }
})

test('audited TUI reports use a final transcript for both collection and live repair checks', async () => {
  for (const tool of ['antigravity', 'opencode']) {
    for (const changed of [false, true]) {
      const f = setup()
      await f.chat('检查入口', { tool })
      const [t] = f.db.tasks
      const [s] = t.stages
      assert.equal(s.tool, tool)
      t.audit = { rounds: [], repairs: 0, base: {}, limit: 3 }
      f.dispatch.flow = {
        evidence: async () => ({ files: ['app.js'], version: 'r1' }),
        inspect: async () => ({ verdict: 'fail', findings: [] }),
        verify: async () => {
          if (changed) f.current().output += '\n新的输入'
        },
      }
      f.deliver(t, '已修改')
      f.current().pane = f.current().output + '\n┃ Build · Local\n╹▀▀▀▀\nctrl+p commands'
      await f.dispatch.tick()
      assert.equal(t.status, changed ? 'reviewBlocked' : 'executing', tool)
      assert.equal(f.sends.length, changed ? 0 : 1)
      if (!changed) assert.equal(f.sends[0].id, s.id)
    }
  }
})

test('a planner clarification invalidates the prior handoff until a new complete response arrives', async () => {
  const f = setup({ approval: true })
  await f.chat('重构数据库接口')
  const [t] = f.db.tasks
  f.deliver(t, '第一版计划')
  await f.dispatch.tick()
  await f.chat('T001 补充回滚说明')
  assert.equal(t.status, 'planning')
  assert.equal(f.sends.length, 1)
  await f.dispatch.tick()
  assert.equal(t.status, 'planning')
  await assert.rejects(f.dispatch.approve(t))
  f.deliver(t, '第二版计划，包含回滚说明')
  await f.dispatch.tick()
  await f.dispatch.approve(t)
  assert.equal(f.launches.length, 2)
  assert.ok(f.launches[1].prompt.includes('第二版计划'))
  assert.ok(!f.launches[1].prompt.includes('第一版计划'))
})

test('idle is not completion; only a fresh response to the follow-up can complete a task', async () => {
  const f = setup()
  await f.chat('排查回归错误')
  const [t] = f.db.tasks
  const s = t.stages[0]
  const oldKey = s.key
  s.at = new Date(Date.now() - 60000).toISOString()
  Object.assign(f.current(), { status: 'idle', output: '需要补充日志路径' })
  await f.dispatch.tick()
  await f.dispatch.tick()
  assert.equal(t.status, 'waiting')
  await f.chat('T001 继续检查现有日志')
  assert.equal(f.sends.length, 1)
  assert.equal(f.sends[0].id, s.id)
  assert.equal(f.sends[0].host, 'remote1')
  assert.notEqual(s.key, oldKey)
  f.current().output = frame({ ...s, key: oldKey }, '之前的答复')
  await f.dispatch.tick()
  assert.notEqual(t.status, 'done')
  f.deliver(t, '查到失效缓存，已补证据')
  await f.dispatch.tick()
  assert.equal(t.status, 'done')
  assert.equal(f.launches.length, 1)
  assert.equal(f.sends.length, 1)
})

test('tracking an existing session is read-only, including when output resembles a valid result', async () => {
  const f = setup()
  const record = f.put(f.server, {
    id: 'foreign',
    status: 'waiting',
    tool: 'antigravity',
    output: '历史消息',
  })
  const t = await f.dispatch.track(f.server, record.id)
  assert.equal(t.linked, true)
  assert.equal(t.summary, '历史消息')
  await assert.rejects(f.dispatch.track(f.server, record.id))
  await assert.rejects(f.dispatch.follow(t, '继续'))
  await assert.rejects(f.dispatch.start(t, 'work'))
  record.output = 'DONE-undefined\n任务已结束\nEND-undefined'
  await f.dispatch.tick()
  await f.chat('追问 T001 的进度')
  assert.equal(t.status, 'observing')
  assert.equal(f.launches.length, 0)
  assert.equal(f.sends.length, 0)
})

test('no shell dispatch, direct project actions or untrusted tool selection', async () => {
  const f = setup()
  await f.chat('主会话直接执行命令，不要委派')
  assert.equal(f.db.tasks.length, 0)
  f.dispatch.router = async () => ({ intent: 'dispatch', tool: 'shell', hostId: 'remote1', complex: false })
  await f.chat('测试无效工具')
  f.dispatch.router = async () => ({ intent: 'run', command: 'any' })
  await f.chat('测试无效操作')
  assert.equal(f.calls.length, 0)
  assert.equal(f.db.tasks.length, 0)
})

test('busy and non-agent sessions cannot be interrupted by a followup', async () => {
  const f = setup()
  await f.chat('排查缓存异常')
  const [t] = f.db.tasks
  await assert.rejects(f.dispatch.follow(t, '继续'))
  Object.assign(f.current(), { tool: 'shell', status: 'waiting' })
  await assert.rejects(f.dispatch.follow(t, '继续'))
  assert.equal(f.sends.length, 0)
})

test('stopped scheduling never launches a worker even if a late plan is received', async () => {
  const f = setup()
  await f.chat('重构通知模块')
  const [t] = f.db.tasks
  f.deliver(t, '检查队列，添加测试')
  const gate1 = gate(),
    gate2 = gate(),
    output = f.deck.output
  f.deck.output = async (...a) => {
    gate1.release()
    await gate2.wait
    return output(...a)
  }
  const pending = f.dispatch.tick()
  await gate1.wait
  await f.chat('取消 T001')
  gate2.release()
  await pending
  await f.dispatch.tick()
  assert.equal(t.status, 'stopped')
  assert.equal(f.launches.length, 1)
  assert.equal(f.sends.length, 0)
})

test('cancelling while checking an idle session aborts the pending follow-up before send', async () => {
  const f = setup()
  await f.chat('排查通知模块')
  const [t] = f.db.tasks
  f.current().status = 'idle'
  const gate1 = gate(),
    gate2 = gate(),
    show = f.deck.show
  f.deck.show = async (...a) => {
    gate1.release()
    await gate2.wait
    return show(...a)
  }
  const pending = f.chat('追问 T001 的进展')
  await gate1.wait
  f.dispatch.stop(t)
  gate2.release()
  await pending
  assert.equal(t.status, 'stopped')
  assert.equal(f.sends.length, 0)
})

test('disconnects report unknown state, reconnect polls the same remote ID without relaunch', async () => {
  const f = setup()
  await f.chat('排查缓存异常')
  const [t] = f.db.tasks
  const show = f.deck.show
  f.deck.show = async () => {
    throw Error('SSH disconnected')
  }
  await f.dispatch.tick()
  assert.match(t.connectionError, /SSH disconnected/)
  await f.chat('T001 进展如何？')
  assert.match(f.db.messages.at(-1).text, /无法|断开|失联|未知/)
  const restore = new Dispatch({ db: structuredClone(f.db), deck: f.deck })
  f.deck.show = show
  f.deliver(t, '已核对缓存')
  await restore.tick()
  assert.equal(restore.db.tasks[0].status, 'done')
  assert.ok(!restore.db.tasks[0].connectionError)
  assert.equal(f.launches.length, 1)
})

test('unreachable hosts do not implicitly redirect work to the local machine', async () => {
  const f = setup()
  f.server.health = 'unknown'
  f.deck.probe = async () => {
    throw Error('offline')
  }
  await f.chat('在 dev-2 上排查缓存异常', { hostId: 'local' })
  assert.equal(f.server.health, 'offline')
  assert.equal(f.launches.length, 0)
  assert.equal(f.db.tasks.length, 0)
})

test('uncertain launch and interrupted state are not retried on poll or restart', async () => {
  const f = setup()
  let attempts = 0
  f.deck.launch = async () => {
    attempts++
    throw Error('timed out after submit')
  }
  await f.chat('增加一项测试')
  assert.equal(f.db.tasks[0].status, 'error')
  assert.match(f.db.tasks[0].error, /timed out/)
  await f.dispatch.tick()
  await f.dispatch.tick()
  for (const status of ['starting', 'sending', 'error']) {
    const db = structuredClone(f.db)
    db.tasks[0].status = status
    const restore = new Dispatch({ db, deck: f.deck })
    await restore.tick()
    assert.equal(db.tasks[0].status, 'error')
  }
  assert.equal(attempts, 1)
})

test('same host + path queues work FIFO, equal paths and IDs across different hosts are independent', async () => {
  const f = setup()
  await f.chat('补充文档')
  const [one] = f.db.tasks
  await f.chat('补充测试')
  const [two] = f.db.tasks
  await f.chat('修复缓存')
  const [three] = f.db.tasks
  await f.chat('调查浏览器报错', { hostId: 'local' })
  const [local] = f.db.tasks
  assert.equal(two.status, 'queued')
  assert.equal(three.status, 'queued')
  assert.equal(local.status, 'executing')
  assert.equal(local.stages[0].id, one.stages[0].id)
  assert.equal(f.launches.length, 2)
  f.deliver(one, '文档已补充')
  await f.dispatch.tick()
  assert.equal(one.status, 'done')
  assert.equal(two.status, 'executing')
  assert.equal(three.status, 'queued')
  assert.equal(local.status, 'executing')
  assert.equal(f.launches.length, 3)
})

test('stopping leaves the directory held until manually released, including across restarts', async () => {
  const f = setup()
  await f.chat('增加异常日志')
  const [one] = f.db.tasks
  await f.chat('修改样式')
  const [two] = f.db.tasks
  assert.throws(() => f.dispatch.release(one))
  f.dispatch.stop(one)
  assert.equal(one.held, true)
  await f.dispatch.tick()
  const db = structuredClone(f.db)
  const restarted = new Dispatch({ db, deck: f.deck })
  await restarted.tick()
  assert.equal(restarted.task(two.id).status, 'queued')
  restarted.release(restarted.task(one.id))
  await restarted.tick()
  assert.equal(restarted.task(one.id).status, 'stopped')
  assert.equal(restarted.task(one.id).held, false)
  assert.equal(restarted.task(two.id).status, 'executing')
  assert.equal(f.launches.length, 2)
  assert.throws(() => restarted.release(restarted.task(one.id)))
})

test('uncertain launches keep the queue blocked until manual acknowledgement', async () => {
  const f = setup()
  const launch = f.deck.launch
  f.deck.launch = async (...a) => ({
    ...(await launch(...a)),
    messageConfirmed: false,
    messageDelivery: 'typed_not_submitted',
  })
  await f.chat('补充测试入口')
  const [t] = f.db.tasks
  assert.equal(t.status, 'error')
  assert.equal(t.held, true)
  f.deck.launch = launch
  await f.chat('调整标题颜色')
  await f.dispatch.tick()
  assert.equal(f.launches.length, 1)
  f.dispatch.release(t)
  await f.dispatch.tick()
  assert.equal(f.launches.length, 2)
})

test('stopping during a launch holds the path even if an ID arrives later', async () => {
  const f = setup()
  const first = gate(),
    last = gate(),
    launch = f.deck.launch
  f.deck.launch = async (...a) => {
    first.release()
    await last.wait
    return launch(...a)
  }
  const p = f.chat('检查服务版本')
  await first.wait
  const [t] = f.db.tasks
  f.dispatch.stop(t)
  assert.throws(() => f.dispatch.release(t))
  last.release()
  await p
  assert.equal(t.held, true)
  assert.equal(t.status, 'stopped')
  assert.equal(t.stages[0].id, f.launches[0].id)
  f.dispatch.release(t)
})

test('queued follow-ups are not replayed; failures cannot become successful from stale output', async () => {
  const f = setup()
  await f.chat('调查错误')
  const [t] = f.db.tasks
  f.current().status = 'idle'
  await f.chat('追问 T001 结果')
  const [s] = t.stages
  assert.equal(s.sendPending, true)
  assert.ok(f.sends[0].options.idempotencyKey)
  await f.chat('追问 T001 结果')
  assert.equal(f.sends.length, 1)
  f.deck.sendStatus = async (host, id) => ({
    send_id: id,
    session_id: s.id,
    state: 'failed',
    reason: '目标忙',
  })
  f.deliver(t, '回执不符')
  await f.dispatch.tick()
  await f.dispatch.tick()
  assert.equal(t.status, 'error')
  assert.equal(t.held, true)
  assert.match(t.error, /投递失败/)
  assert.equal(f.sends.length, 1)
})

test('receipt and session identity mismatches block the handoff on the same host', async () => {
  for (const change of [
    { tool: 'shell' },
    { tool: 'opencode' },
    { path: '/srv/another' },
    { conductor: true },
    { archived: true },
  ]) {
    const f = setup()
    await f.chat('重构测试')
    const [t] = f.db.tasks
    f.deliver(t, '不得交接')
    Object.assign(f.current(), change)
    await f.dispatch.tick()
    await assert.rejects(f.dispatch.follow(t, '继续'))
    assert.equal(f.launches.length, 1)
    assert.equal(f.sends.length, 0)
    assert.ok(t.connectionError || t.error)
  }
  const f = setup()
  await f.chat('检查应用')
  const [t] = f.db.tasks
  f.current().status = 'idle'
  f.deck.send = async () => ({ send_id: 'request-x', session_id: 'somebody-else', state: 'queued' })
  await f.chat('追问 T001 的进展')
  assert.equal(t.status, 'error')
  assert.equal(t.held, true)
})

test('changes that require a new plan cannot be slipped to an existing executor', async () => {
  const f = setup()
  await f.chat('检查搜索入口')
  f.current().status = 'idle'
  await f.chat('T001 继续重构整个模块')
  assert.equal(f.sends.length, 0)
  assert.equal(f.launches.length, 1)
  assert.match(f.db.messages.at(-1).text, /独立规划/)
})

test('a concurrent approval cannot overtake a planner revision', async () => {
  const f = setup({ approval: true })
  await f.chat('重构消息模块')
  const [t] = f.db.tasks
  f.deliver(t, '第一版方案')
  await f.dispatch.tick()
  const first = gate(),
    last = gate(),
    show = f.deck.show
  f.deck.show = async (...a) => {
    first.release()
    await last.wait
    return show(...a)
  }
  const p = f.chat('T001 补充回滚说明')
  await first.wait
  await assert.rejects(f.dispatch.approve(t))
  last.release()
  await p
  assert.equal(t.status, 'planning')
  assert.equal(f.launches.length, 1)
  assert.equal(f.sends.length, 1)
})

test('an explicit opt-in lets the manager follow up in one existing AI session only', async () => {
  const f = setup()
  const row = f.put(f.server, { id: 'old-agent', tool: 'opencode', status: 'waiting' })
  const t = await f.dispatch.track(f.server, row.id)
  await f.dispatch.allowFollow(t)
  assert.equal(f.sends.length, 0)
  assert.equal(t.status, 'observing')
  await f.chat('追问 T001，补充说明测试结论')
  assert.equal(f.sends.length, 1)
  assert.equal(f.sends[0].id, row.id)
  assert.equal(f.launches.length, 0)
  assert.equal(t.status, 'executing')
  f.deliver(t, '已核对测试结论')
  await f.dispatch.tick()
  assert.equal(t.status, 'done')
  assert.equal(t.summary, '已核对测试结论')
})

test('sessions cannot gain or retain write access after an identity change', async () => {
  for (const change of [
    { tool: 'shell' },
    { conductor: true },
    { archived: true },
    { path: '/other' },
    { title: 'conductor-123' },
  ]) {
    const f = setup()
    const row = f.put(f.server, { id: 'old-agent', status: 'idle' })
    const t = await f.dispatch.track(f.server, row.id)
    await f.dispatch.allowFollow(t)
    Object.assign(row, change)
    await assert.rejects(f.dispatch.allowFollow(t))
    await assert.rejects(f.dispatch.follow(t, '继续'))
    assert.equal(f.sends.length, 0)
    assert.equal(t.status, 'observing')
  }
})

test('two project settings on the same SSH alias cannot duplicate control of a session', async () => {
  const f = setup()
  const h = { ...f.server, id: 'remote2', name: '另一个项目', path: '/srv/demo-2' }
  f.db.hosts.push(h)
  f.put(h, { id: 'shared', path: f.server.path })
  f.put(f.server, { id: 'shared' })
  await f.dispatch.track(h, 'shared')
  await assert.rejects(f.dispatch.track(f.server, 'shared'))
})

test('hard tasks cannot skip planning, and attention queries filter out running jobs', async () => {
  const f = setup({ approval: true })
  await f.chat('重构账户模块', { mode: 'direct' })
  const t = f.db.tasks[0]
  assert.equal(t.status, 'planning')
  f.deliver(t, '分离账号和持久化层')
  await f.dispatch.tick()
  await f.chat('修复页脚显示', { hostId: 'local' })
  await f.chat('现在哪些任务需要我处理？')
  assert.match(f.db.messages.at(-1).text, /T001/)
  assert.doesNotMatch(f.db.messages.at(-1).text, /T002/)
  assert.equal(f.launches.length, 2)
  assert.equal(f.sends.length, 0)
})

test('a slow launch does not block the next request to another SSH host', async () => {
  const f = setup()
  f.dispatch.background = true
  const second = { ...f.server, id: 'remote2', alias: 'dev-3', name: '第三台' }
  f.db.hosts.push(second)
  const delay = gate(),
    base = f.deck.launch
  f.deck.launch = async (h, args) => {
    if (h === f.server) await delay.wait
    return base(h, args)
  }
  await f.chat('在 dev-2 上修复侧栏')
  await f.chat('在 dev-3 上检查数据库日志')
  await f.chat('在 dev-2 上核查页脚')
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(
    f.db.tasks.map((t) => t.status),
    ['queued', 'executing', 'starting'],
  )
  assert.equal(f.launches[0].host, 'remote2')
  delay.release()
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(
    f.db.tasks.map((t) => t.status),
    ['queued', 'executing', 'executing'],
  )
  assert.equal(f.launches[1].host, 'remote1')
})

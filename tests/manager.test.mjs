import test from 'node:test'
import assert from 'node:assert/strict'
import { route } from '../lib/manager.mjs'

const ctx = {
  hosts: [
    { id: 'a', alias: 'dev', name: '主机 A', path: '/home/a/private' },
    { id: 'b', alias: 'dev-2', name: '主机 B' },
  ],
  tasks: [
    {
      id: 'T001',
      title: '登录页',
      hostId: 'a',
      tool: 'codex',
      status: 'review',
      summary: '已定位登录重试问题',
    },
    { id: 'T002', title: '订单页', hostId: 'b', tool: 'antigravity', status: 'running', summary: '开发中' },
  ],
  selectedHostId: 'a',
  selectedTool: 'codex',
  history: [{ role: 'manager', text: 'T002 执行中' }],
}
const selected = { ...ctx, selectedTaskId: 'T001' }
const llm = { baseUrl: 'http://localhost:9080/v1/', model: 'local-test', apiKey: 'test-key' }

test('host and tool progress inquiries preserve the requested scope', async (t) => {
  for (const query of ['dev-2 的进度', 'agy 在干啥？', '主机 B 上的任务怎么样？']) {
    const result = await route(query, ctx)
    assert.equal(result.intent, 'status')
    assert.deepEqual(result.scopeIds, ['T002'])
  }
  for (const msg of ['好的', '明白了', '你是谁？']) assert.equal((await route(msg, ctx)).intent, 'clarify')
  model(t, { intent: 'status', complex: false, reply: '状态汇总' }, (url, init) => {
    assert.ok(!init.body.includes('登录页'))
  })
  assert.deepEqual((await route('dev-2 的进度', ctx, llm)).scopeIds, ['T002'])
})

test('dispatch preserves the goal and resolves a specific server and CLI', async () => {
  const text = '在 dev-2 上用 agy 修复首页按钮错位'
  assert.deepEqual(await route(text, ctx), {
    intent: 'dispatch',
    goal: text,
    tool: 'antigravity',
    hostId: 'b',
    complex: false,
  })
  assert.equal((await route('请用 OpenCode 增加参数 --json', ctx)).tool, 'opencode')
  assert.equal((await route('为产品增加取消按钮', selected)).intent, 'dispatch')
  assert.equal((await route('设计新的工作状态页', selected)).intent, 'dispatch')
  assert.equal((await route('查询一下数据库并优化索引', selected)).intent, 'dispatch')
  assert.equal((await route('更新配置', ctx)).tool, 'codex')
})
test('report dates and common task titles cannot turn unrelated work into a follow-up', async () => {
  const tasks = [
    ...ctx.tasks,
    { ...ctx.tasks[1], id: 'T003', title: '测试', status: 'done' },
    { ...ctx.tasks[1], id: 'T004', title: '部署' },
  ]
  for (const msg of [
    '报表增加 T-1 日期计算',
    '增加 T4 显卡支持',
    '修复登录页按钮',
    '修复订单页部署问题并添加测试',
    '部署预览环境',
    '增加测试覆盖',
  ]) {
    const result = await route(msg, { ...ctx, tasks })
    assert.equal(result.intent, 'dispatch', msg)
    assert.equal(result.taskId, undefined, msg)
  }
  assert.equal((await route('查询测试进度', { ...ctx, tasks })).taskId, 'T003')
})
test('local clarifications stay local and model status downgrades retain their task scope', async () => {
  const calls = []
  const opts = {
    neon: (data) => {
      calls.push(data)
      return { intent: 'status', reply: '仅核对进展' }
    },
  }
  for (const msg of ['你好', '取消 T00099', '好的']) assert.equal((await route(msg, ctx, opts)).intent, 'clarify')
  assert.equal(calls.length, 0)
  for (const [msg, noWrite] of [['追问 T002 处理进度', false], ['查看 T002 进度', true]]) {
    const decision = await route(msg, { ...ctx, noWrite }, opts)
    assert.equal(decision.intent, 'status')
    assert.equal(decision.taskId, 'T002')
    assert.deepEqual(calls.at(-1).tasks.map((t) => t.id), ['T002'])
  }
})
test('an independent reviewer or consultant never becomes a two-phase plan', async () => {
  for (const text of [
    '新开一个 Codex 的代码审查员，审查重构方案',
    '启动一个 Codex 会话，请让它做代码评审',
    'T001 新开一个军师，分析迁移风险',
  ]) {
    for (const opts of [{}, { neon: () => ({ intent: 'dispatch', reply: '', complex: true }) }]) {
      const decision = await route(text, ctx, opts)
      assert.equal(decision.intent, text.startsWith('T001') ? 'followup' : 'dispatch')
      assert.equal(decision.complex, false)
    }
  }
})
test('escalate complex work to a planner, even with a shortcut request', async () => {
  for (const text of [
    '直接重构登录模块',
    '先调查问题，然后写测试，最后修复',
    '迁移整个数据库',
    '开发前后端',
    '设计新的功能并添加验收测试',
    'Refactor two packages',
    'Check the service, then write tests',
  ]) {
    const r = await route(text, ctx)
    assert.equal(r.intent, 'dispatch', text)
    assert.equal(r.complex, true, text)
  }
})
test('recognize a named planner followed by one executor and reject mixed hosts', async () => {
  const goal = '在 dev-2 上重构登录模块，先让 Codex 制定计划，再让 agy 执行。'
  assert.deepEqual(await route(goal, ctx), {
    intent: 'dispatch',
    complex: true,
    plannerTool: 'codex',
    tool: 'antigravity',
    hostId: 'b',
    goal,
  })
  assert.equal((await route('用 agy 做规划，再让 OpenCode 实施登录优化', ctx)).plannerTool, 'antigravity')
  for (const text of [
    '在 dev 上用 Codex 做规划，再让 dev-2 上的 agy 执行',
    '在 dev 上让 Codex 规划，然后在 unknown 上让 agy 执行',
    '让 Codex 查日志，agy 修复前端',
    '让 agy 做计划，Codex 写代码，OpenCode 验证',
  ]) {
    assert.equal((await route(text, ctx)).intent, 'clarify', text)
  }
})
test('status never starts a worker or sends a followup', async () => {
  for (const text of [
    '现在各个任务进展如何？有没有需要我处理的？',
    '有哪些任务需要我处理',
    '汇报进度',
    '查看所有任务',
    '进度',
    '任务列表',
    '任务进展如何',
    '当前有什么进展？',
    'What is running?',
    'show all tasks',
    'status',
  ]) {
    const r = await route(text, selected)
    assert.equal(r.intent, 'status', text)
    assert.equal(r.taskId, undefined, text)
  }
  for (const text of [
    'T002 呢？',
    'T2 进展如何',
    'T002 执行情况？',
    '查询订单页进度',
    'T002',
    'check T002 progress',
    'T002 还有多久完成？',
    '现在 T002 在干什么',
    'T002 当前进行到哪一步',
    'T002 的计划是什么',
    '查看 T002 的最新输出',
    'T002 已经处理好了么',
    'T002 取消了吗？',
  ]) {
    const r = await route(text, selected)
    assert.equal(r.intent, 'status', text)
    assert.equal(r.taskId, 'T002', text)
  }
})
test('followups target the requested task and keep its host', async () => {
  for (const text of [
    'T002 继续完善',
    '问问 T002 的进展如何',
    '订单页 再补一套测试',
    'tell T002 to write a test',
  ]) {
    const r = await route(text, selected)
    assert.equal(r.intent, 'followup', text)
    assert.equal(r.taskId, 'T002', text)
    assert.equal(r.hostId, 'b')
  }
  assert.equal((await route('追问它完成了吗', selected)).taskId, 'T001')
  assert.equal((await route('再问问它', ctx)).intent, 'clarify')
})
test('confirmation and cancellation require a positive whole request and a clear target', async () => {
  for (const text of [
    '批准 T001 的计划',
    '确认 T001',
    '按 T001 的计划执行',
    'T001 批准方案，开始执行',
    'approve T001',
  ]) {
    const r = await route(text, ctx)
    assert.equal(r.intent, 'confirm', text)
    assert.equal(r.taskId, 'T001')
  }
  for (const text of ['取消 T002', '停止任务 T002', 'cancel task T002']) {
    const r = await route(text, ctx)
    assert.equal(r.intent, 'cancel', text)
    assert.equal(r.taskId, 'T002')
  }
  for (const text of [
    '确认',
    '取消这个任务',
    '批准计划',
    '取消 T001 和 T002',
    '暂时不取消 T001',
    'Should we cancel T001?',
    'T001 能取消吗？',
    'T001 不要取消',
    '如果批准 T001 的计划会如何？',
  ]) {
    const r = await route(text, ctx)
    assert.ok(['clarify', 'status'].includes(r.intent), text)
  }
  assert.equal((await route('同意计划', selected)).taskId, 'T001')
  assert.equal((await route('取消', selected)).intent, 'cancel')
})
test('fail closed on ambiguous destinations and manager role changes', async () => {
  for (const text of [
    '',
    '关闭 T008',
    '同时让 agy 和 Codex 修复',
    '让主会话直接执行 rm',
    '你自己编辑配置',
    '在 dev 和 dev-2 上改东西',
    '在 unknown 上部署',
    'T001 和 T002 一起继续',
  ]) {
    assert.equal((await route(text, ctx)).intent, 'clarify', text)
  }
  assert.equal((await route('实现一个列表', { ...ctx, selectedHostId: '' })).intent, 'clarify')
})

function model(t, decision, callback = () => {}) {
  return t.mock.method(globalThis, 'fetch', async (url, init) => {
    callback(url, init)
    return Response.json({ choices: [{ message: { content: JSON.stringify(decision) } }] })
  })
}
test('local mode and control operations never invoke the classifier', async (t) => {
  const fetchMock = model(t, { intent: 'confirm' })
  await route('实现一个表格', ctx)
  await route('T001 确认', ctx, llm)
  await route('取消 T001', ctx, llm)
  await route('实现一个表格', ctx, { ...llm, baseUrl: 'http://others.invalid' })
  assert.equal(fetchMock.mock.callCount(), 0)
})
test('classifier is tools-free, receives limited text, can escalate to planning', async (t) => {
  let request
  model(t, { intent: 'dispatch', complex: true }, (url, init) => {
    request = { url, init }
  })
  const r = await route('增加搜索功能，token=should_be_hidden', ctx, llm)
  assert.equal(r.complex, true)
  assert.equal(r.goal, '增加搜索功能，token=should_be_hidden')
  assert.equal(request.url.href, 'http://localhost:9080/v1/chat/completions')
  assert.equal(request.init.headers.authorization, 'Bearer test-key')
  assert.equal(request.init.redirect, 'error')
  assert.ok(!request.init.body.includes('/home/a/private'))
  assert.ok(!request.init.body.includes('should_be_hidden'))
  assert.ok(!JSON.parse(request.init.body).tools)
})
test('no model response may create work from a status request or authorize a control', async (t) => {
  model(t, { intent: 'dispatch', complex: false })
  assert.equal((await route('进度', ctx, llm)).intent, 'status')
  assert.equal((await route('重构表格', ctx, llm)).complex, true)
})
test('classifiers cannot alter the goal, target, or control state', async (t) => {
  model(t, { intent: 'cancel', taskId: 'T002', hostId: 'b', complex: false, goal: 'foo' })
  const r = await route('修复显示问题', ctx, llm)
  assert.deepEqual(r, await route('修复显示问题', ctx))
})
test('valid status reply is scoped to the task and malformed output falls back to local rules', async (t) => {
  const m = model(t, { intent: 'status', complex: false, reply: 'T001 已定位登录重试问题。' })
  assert.equal((await route('查询 T001 进展', ctx, llm)).reply, 'T001 已定位登录重试问题。')
  m.mock.mockImplementation(async () =>
    Response.json({ choices: [{ message: { content: 'unstructured' } }] }),
  )
  assert.equal((await route('查询 T001 进展', ctx, llm)).taskId, 'T001')
  m.mock.mockImplementation(async () => {
    throw new Error('offline')
  })
  assert.deepEqual(await route('修复图标', ctx, llm), await route('修复图标', ctx))
})

import test from 'node:test'
import assert from 'node:assert/strict'
import { optionsFor, pinContext } from '../lib/assignment.mjs'
import { route } from '../lib/manager.mjs'

const history = { context: () => ({ excerpts: [{ role: 'user', text: '核对订单页' }] }) }
const tools = ['codex', 'antigravity', 'opencode']
const host = (id, path, tools) => ({
  id,
  alias: id,
  name: id,
  kind: 'ssh',
  path,
  tools,
  health: 'online',
  agyAlternate: true,
})
const original = {
  id: 'ext-7',
  hostId: 'east',
  path: '/apps/orders',
  tool: 'antigravity',
  source: 'vscode',
  historyRef: 'H7',
  bridgeReady: true,
  tty: 'pts/7',
}
function choices(msg, overrides = {}, payload = {}, prior = {}) {
  const ctx = {
    hosts: [host('east', '/apps/orders', tools), host('west', '/apps/profile', tools.slice(1))],
    terminals: [original],
    preferCodex: true,
    ...overrides,
  }
  pinContext(msg, payload, ctx, history)
  optionsFor(msg, ctx, history, payload, prior)
  return ctx
}

test('Codex preference filters new sessions per project, preserving fallback tools and manager context', async () => {
  const msg = '新开任务，核对页面'
  const ctx = choices(msg)
  assert.deepEqual(
    ctx.choices.map((c) => [c.hostId, c.tool]),
    [
      ['east', 'codex'],
      ['west', 'antigravity'],
      ['west', 'opencode'],
    ],
  )
  const named = '新开任务，核对 profile 页面'
  const scoped = choices(named)
  let prompt
  const result = await route(named, scoped, {
    neon(data) {
      prompt = data
      return { intent: 'dispatch', reply: '', target: data.destinations[0].id }
    },
  })
  assert.deepEqual(
    prompt.destinations.map((c) => [c.project, c.environment, c.tool]),
    [
      ['profile', 'west', 'antigravity'],
      ['profile', 'west', 'opencode'],
    ],
  )
  assert.match(prompt.operation, /不要为了使用 Codex 改换项目或环境/)
  assert.equal(result.hostId, 'west')
  assert.equal(result.tool, 'antigravity')
  for (const preferCodex of [false, undefined, 'true']) {
    const all = choices('新开任务，核对 orders 页面', { preferCodex })
    assert.deepEqual(
      all.choices.map((c) => c.tool),
      tools,
    )
  }
})

test('an existing AGY session and a pinned terminal keep their original identity', () => {
  const both = choices('请核对 orders 页面')
  assert.deepEqual(
    both.choices.map((c) => [c.id, c.tool]),
    [
      ['H7', 'antigravity'],
      ['N1', 'codex'],
    ],
  )
  const follow = choices('让它继续核对页面', { previousRef: 'H7' })
  assert.deepEqual(
    follow.choices.map((c) => c.original),
    [original],
  )
  const pinned = choices(
    '核对页面',
    {},
    {
      terminalId: original.id,
      terminalPath: original.path,
      hostId: original.hostId,
    },
  )
  assert.deepEqual(
    pinned.choices.map((c) => [c.terminalId, c.path, c.tool]),
    [['ext-7', '/apps/orders', 'codex']],
  )
  for (const action of ['original', 'handoff', 'ask']) {
    const handoff = choices('核对页面', { selectedTool: 'antigravity' }, {}, { action })
    assert.equal(handoff.choices, undefined)
    assert.equal(handoff.selectedTool, 'antigravity')
  }
})
test('note substrings cannot displace another project, and new read-only roles only see fresh candidates', () => {
  const terminals = [{ ...original, note: 'api' }]
  assert.ok(choices('修复 rapid 项目', { terminals }).choices.some((c) => c.hostId === 'west'))
  assert.ok(choices('增加测试覆盖', { terminals: [{ ...original, note: '测试' }] }).choices.some((c) => c.hostId === 'west'))
  assert.deepEqual(choices('让 api 继续核对', { terminals }).choices.map((c) => c.id), ['H7'])
  for (const msg of [
    '启动一个 AGY 军师，分析迁移方案',
    '创建一个 AGY 的代码审查员',
    '开个 AGY 会话，请它做代码评审',
  ]) {
    const { choices: list } = choices(msg)
    assert.ok(list.length > 0 && list.every((c) => !c.original), msg)
  }
})

test('explicit tools, alternate AGY accounts and named planner/executor override the preference', async () => {
  for (const name of ['agy -a', 'AGY 备用号', 'ＡＧＹ －ａ']) {
    const ctx = choices('用 ' + name + ' 新开任务，核对 orders 页面')
    assert.equal(ctx.alternate, true)
    assert.deepEqual(
      ctx.choices.map((c) => c.tool),
      ['antigravity'],
    )
  }
  const selected = choices('用 OpenCode 新开任务，核对 orders 页面')
  assert.deepEqual(
    selected.choices.map((c) => c.tool),
    ['opencode'],
  )
  const unavailable = choices('用 Codex 新开任务，核对 profile 页面')
  assert.deepEqual(unavailable.choices, [])
  const msg = '新开任务，先让 Codex 规划，再让 AGY 执行 orders 页面改造'
  const ctx = choices(msg)
  const decide = (tool) =>
    route(msg, ctx, {
      neon: async (data) => ({
        intent: 'dispatch',
        reply: '',
        target: data.destinations.find((c) => c.tool === tool).id,
      }),
    })
  const plan = await decide('antigravity')
  assert.equal(plan.plannerTool, 'codex')
  assert.equal(plan.tool, 'antigravity')
  assert.equal((await decide('codex')).intent, 'clarify')
})

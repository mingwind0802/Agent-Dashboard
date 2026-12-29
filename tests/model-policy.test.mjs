import test from 'node:test'
import assert from 'node:assert/strict'
import { ASTRA, SOL, requestedModel, selectModel } from '../lib/model-policy.mjs'

const quota = (week, fiveHour) => ({
  status: 'ok',
  week: { remaining: week },
  fiveHour: { remaining: fiveHour },
})
const small = { goal: '修正单文件中的一处文案' }
const medium = { goal: '补全跨文件功能' }

test('the execution policy follows the existing risk tiers, independently of planning', () => {
  for (const [options, model, effort, difficulty] of [
    [small, SOL, 'medium', 'simple'],
    [medium, ASTRA, 'medium', 'medium'],
    [{ ...medium, complex: true }, ASTRA, 'medium', 'medium'],
    [{ goal: '改版订单统计，验收条件已明确' }, SOL, 'medium', 'medium'],
    [{ goal: '只改一行权限判断' }, ASTRA, 'high', 'hard'],
    [{ goal: '排查并发下的实时音频丢帧' }, ASTRA, 'high', 'hard'],
    [{ goal: '极难系统诊断' }, ASTRA, 'xhigh', 'extreme'],
    [{ ...small, role: 'plan' }, ASTRA, 'medium', 'simple'],
    [{ ...small, role: 'consult' }, ASTRA, 'medium', 'simple'],
  ]) {
    const pick = selectModel(options)
    assert.deepEqual([pick.model, pick.effort, pick.difficulty], [model, effort, difficulty])
    assert.equal(pick.explicit, false)
    assert.match(pick.reason, /额度未知/)
    assert.ok(!pick.blocked)
  }
})

test('explicit model and reasoning levels, ambiguous commands and obsolete versions', () => {
  for (const [goal, model, effort] of [
    ['请用 Sol high 完成改动', SOL, 'high'],
    ['交给 GPT-6.2-Sol low 检查格式', SOL, 'low'],
    ['使用 ＧＰＴ－６．３－ＡＳＴＲＡ xhigh 实现功能', ASTRA, 'xhigh'],
    ['用 Codex 的 Astra 高推理做军师', ASTRA, 'high'],
    ['不要用 Sol，改用 Astra medium 检查', ASTRA, 'medium'],
    ['用 Astra max 审查', ASTRA, 'max'],
    ['用 Sol ultra 实现功能', SOL, 'ultra'],
  ]) {
    const pick = selectModel({ goal })
    assert.deepEqual(
      [pick.model, pick.effort, pick.explicit, !!pick.blocked],
      [model, effort, true, false],
      goal,
    )
  }
  for (const goal of [
    '用 GPT-6.2-Astra',
    '使用 Astra 和 Sol',
    '用 Sol 后改用 Astra',
    '用 Astra，交给 DeepSeek 复核',
  ])
    assert.equal(selectModel({ goal }).blocked, true, goal)
  for (const goal of ['修复调用 Astra 模型的接口错误', '用 Solidity 修复 demo.sol', '交给 DeepSeek 审查'])
    assert.equal(requestedModel(goal), null)
  assert.equal(selectModel({ goal: '交给 Sol', model: ASTRA }).blocked, true)
  assert.equal(selectModel({ model: 'another' }).blocked, true)
  assert.equal(selectModel({ effort: 'invalid' }).blocked, true)
})

test('a separate reasoning instruction preserves the model policy and never adds a personal model vote', () => {
  for (const goal of [
    '推理强度设为 high，修正文案',
    '修正文案，请将推理强度调为高',
    '修正文案，effort=high',
  ]) {
    const pick = selectModel({ goal, quota: quota(8) })
    assert.deepEqual([pick.model, pick.effort, pick.explicit], [SOL, 'high', false])
    assert.match(pick.reason, /指定推理强度 high/)
  }
  for (const goal of [
    '给我的 manager 页面增加推理强度设置',
    '开发推理强度设为 high 的功能',
    '不要把推理强度设为低',
  ])
    assert.equal(requestedModel(goal), null)
  for (const goal of [
    '用 Sol high，推理强度设为低',
    '用 Astra persistent',
    '交给 DeepSeek 审查，effort=high',
  ])
    assert.equal(requestedModel(goal)?.blocked, true, goal)
  assert.equal(selectModel({ goal: '推理强度设为 high', model: SOL }).model, SOL)
})

test('only an unpinned simple work task uses low reasoning at 15% or less', () => {
  for (const [request, model, effort] of [
    [{ ...small, quota: quota(52, 15) }, SOL, 'low'],
    [{ ...small, quota: quota(12) }, SOL, 'low'],
    [{ ...small, quota: quota(15.1) }, SOL, 'medium'],
    [{ ...small, model: SOL, quota: quota(5) }, SOL, 'medium'],
    [{ ...small, effort: 'high', quota: quota(2) }, SOL, 'high'],
    [{ ...medium, quota: quota(9) }, SOL, 'medium'],
    [{ ...small, role: 'consult', quota: quota(2) }, ASTRA, 'medium'],
    [{ goal: '用 Astra 修正文案', quota: quota(1) }, ASTRA, 'medium'],
  ]) {
    const pick = selectModel(request)
    assert.deepEqual([pick.model, pick.effort, !!pick.blocked], [model, effort, false])
  }
  for (const limit of [quota(0, 10), quota(4, 0), { status: 'signed_out' }])
    assert.equal(selectModel({ ...small, quota: limit, model: ASTRA }).blocked, true)
  for (const limit of [
    { status: 'unknown', week: { remaining: 0 } },
    quota(-1),
    quota('0'),
    { status: 'ok', week: { remaining: 0, resetAt: '2001-01-01T00:00:00Z' } },
  ]) {
    const pick = selectModel({ ...medium, quota: limit })
    assert.ok(!pick.blocked)
    assert.equal(pick.model, ASTRA)
    assert.match(pick.reason, /额度未知/)
  }
})

test('independent high-risk review cannot inherit a Sol request or be downgraded by quota', () => {
  const review = { role: 'reviewer', riskContext: '用 Sol 修改权限检查', quota: quota(7) }
  const pick = selectModel(review)
  assert.deepEqual([pick.model, pick.effort, pick.risk, pick.explicit], [ASTRA, 'high', 'high', false])
  assert.equal(selectModel({ ...review, goal: '使用 Sol 审查' }).blocked, true)
  assert.equal(selectModel({ ...review, goal: '请用 Astra medium 审查' }).blocked, true)
  assert.equal(selectModel({ ...review, quota: quota(0) }).blocked, true)
  assert.equal(selectModel({ ...small, highRisk: true, role: 'reviewer' }).effort, 'high')
})

test('automatic runs are not counted as personal choices, and explicit choices remain scoped', () => {
  const entry = { role: 'work', difficulty: 'medium', model: SOL, count: 42, explicit: 3 }
  const withHistory = (...rows) => selectModel({ ...medium, history: rows })
  assert.equal(withHistory({ ...entry, explicit: 0 }).model, ASTRA)
  assert.equal(withHistory({ ...entry, explicit: 2 }).model, ASTRA)
  assert.equal(withHistory({ ...entry, role: 'plan' }).model, ASTRA)
  assert.equal(withHistory({ ...entry, difficulty: 'hard' }).model, ASTRA)
  assert.equal(withHistory(entry, { ...entry, model: ASTRA, explicit: 2 }).model, ASTRA)
  assert.equal(withHistory(entry).model, SOL)
  assert.match(withHistory(entry).reason, /同类 42 次，明确选型 3 次/)
  assert.equal(selectModel({ ...medium, history: [entry], model: ASTRA }).model, ASTRA)
})

test('verified automatic choices are a fallback only for ordinary work at sufficient quota', () => {
  const sol = { role: 'work', difficulty: 'medium', model: SOL, count: 50, explicit: 0, verifiedAuto: 4 }
  const astra = { ...sol, model: ASTRA, verifiedAuto: 1 }
  const pick = (history, options = {}) => selectModel({ ...medium, quota: quota(40), history, ...options })
  const usual = pick([sol, astra])
  assert.equal(usual.model, SOL)
  assert.equal(usual.explicit, false)
  assert.match(usual.reason, /5 次已验证自动派发/)
  assert.equal(pick([sol]).model, ASTRA)
  assert.equal(pick([sol, { ...astra, verifiedAuto: 2 }]).model, ASTRA)
  assert.equal(pick([sol, { ...astra, role: 'reviewer' }]).model, ASTRA)
  assert.equal(pick([sol, { ...astra, difficulty: 'simple' }]).model, ASTRA)
  assert.equal(pick([sol, astra], { quota: undefined }).model, ASTRA)
  assert.equal(pick([sol, astra], { model: ASTRA }).model, ASTRA)
  assert.equal(pick([sol, { ...astra, explicit: 3 }]).model, ASTRA)
  assert.equal(pick([{ ...sol, difficulty: 'hard', verifiedAuto: 5 }], { highRisk: true }).model, ASTRA)
  const astraCommon = [{ ...astra, verifiedAuto: 15 }]
  assert.equal(pick(astraCommon, { goal: '验收条件已明确' }).model, SOL)
  assert.equal(pick(astraCommon, { quota: quota(15) }).model, SOL)
})

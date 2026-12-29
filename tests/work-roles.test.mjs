import assert from 'node:assert/strict'
import test from 'node:test'
import { ambiguousRole, requestedRole, specifiesModel } from '../lib/work-roles.mjs'
import { requestedModel, ASTRA } from '../lib/model-policy.mjs'

test('only explicit new sessions select read-only consultant or reviewer roles', () => {
  for (const text of [
    '新开一个 Codex 军师，分析这个困难',
    '另开一个军师帮我分析问题',
    '开一个独立的只读军师会话',
    'T001 新开一个军师，分析问题',
    '单独开一名军师评估发布风险',
  ]) {
    assert.equal(requestedRole(text), 'consult', text)
    assert.equal(ambiguousRole(text), false, text)
  }
  for (const text of [
    '新开一个只读代码审查员，核对这次变化',
    '新开 AGY 审查会话，核对这次改动',
    '另开 agy -a 代码审查任务',
    '新建一个Ｃｏｄｅｘ只读审查会话',
    'T001 另开只读代码审查会话，核对改动',
    '新开一个独立会话，做代码审查',
    '新开任务，用 AGY 做代码审查',
    '单独开一个 OpenCode reviewer',
    '新开一个 Codex 的代码审查员',
    '新开一个 Codex 会话给我做代码审查',
    '启动一个 AGY 会话，请让它做代码评审',
    '开个 Codex 的代码审阅会话',
    '新开一个 Codex，做一次代码审查',
    '创建一个 Astra 审查会话',
    '新开一个 Codex 的 GPT-6.3-Astra 高推理代码审查员',
  ]) {
    assert.equal(requestedRole(text), 'reviewer', text)
    assert.equal(ambiguousRole(text), false, text)
  }
})

test('implementation tasks that mention roles or products do not change the worker', () => {
  for (const text of [
    '新开任务，开发代码审查功能',
    '新建代码审查页面',
    '新开任务，做代码审查功能',
    '新开一个军师设置面板',
    '用 Codex 开发一个代码审查员插件',
    '新建一个军师功能的单元测试',
    '新建任务，修复审查页面的按钮',
    '修复审查任务的加载状态',
    '开发 DeepSeek 相关功能',
    '查询代码审查的进度',
    '修复只读任务的状态',
  ]) {
    assert.equal(requestedRole(text), undefined, text)
    assert.equal(ambiguousRole(text), false, text)
  }
})

test('a negative, mixed or unclear role request is never a writable fallback', () => {
  for (const text of [
    '不要新开审查会话，只说说建议',
    '先别另开军师',
    '如果新开一个军师，会做什么？',
    '新开一个军师，另开一个代码审查员',
    '新开军师和代码审查员',
    '请让军师分析现状',
    '交给审查员核对改动',
    '请让 Codex 做代码审查',
    '让它进行代码评审',
    '新开一个会话，对这次改动做代码审查',
    '让 Astra 审查代码',
    '请新开一个会话做只读检查',
  ]) {
    assert.equal(requestedRole(text), undefined, text)
    assert.equal(ambiguousRole(text), true, text)
  }
})

test('a named model cannot erase a read-only role or silence a conflicting model request', () => {
  const msg = '启动一个 Astra 高推理军师会话'
  assert.equal(requestedRole(msg), 'consult')
  assert.deepEqual(requestedModel(msg), { model: ASTRA, effort: 'high' })
  for (const conflict of ['用 Astra 或 DeepSeek 审查', '用 DeepSeek 和 Sol 核对代码'])
    assert.equal(requestedModel(conflict)?.blocked, true)
})

test('explicit model requests remain detectable across wording, versions and role order', () => {
  for (const text of [
    '让 DeepSeek 审查代码',
    '让 DeepSeek 审查接口设计',
    '让 DeepSeek 检查代码',
    '让 DeepSeek 帮我做代码审查',
    '把代码审查交给 DeepSeek',
    '新开 DeepSeek 审查会话，核对改动',
    '用 DeepSeek V4 Pro 审查代码',
    '用 ＤｅｅｐＳｅｅｋ－Ｒ１ 复核',
    '代码审查由 deepseek-flash 负责',
    '请用 gpt-6.3-astra 做军师',
    '用 Codex 的 Astra 分析这次改动',
    '让 Astra 当军师，评估这个设计',
    '让 Astra 修复按钮宽度',
    '把 T001 转给 Sol',
    '追问 T001，换成 Astra 来当军师',
    'T001 让 DeepSeek 检查代码',
    '用 6.2 Sol 来实现',
    '把这个任务交给 GPT-6.1 Terra',
    '用 gpt-6-luna 来修改',
    'DeepSeek 来做代码审查',
  ])
    assert.equal(specifiesModel(text), true, text)
})

test('a model mentioned as a development target does not pin the worker model', () => {
  for (const text of [
    '开发 DeepSeek 相关功能',
    '用 Codex 开发 DeepSeek 代码审查功能',
    '新建 DeepSeek 代码审查功能',
    '新建 DeepSeek 接口',
    '把代码审查交给 Codex，实现 DeepSeek API 适配',
    '新增 DeepSeek 模型选择器',
    '修复调用 DeepSeek API 的报错',
    '新增调用 DeepSeek API 的功能',
    '支持使用 DeepSeek 做代码审查',
    '修复使用 Astra 模型的配置错误',
    '接入 DeepSeek 代码审查功能',
    '让 Codex 检查 DeepSeek 的接口',
    '给 Solana 加一个测试，检查 demo.sol',
    '用 Solidity 实现这个功能',
    '不要使用 DeepSeek 审查，直接用 Codex 修复按钮颜色',
  ])
    assert.equal(specifiesModel(text), false, text)
})

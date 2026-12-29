import test from 'node:test'
import assert from 'node:assert/strict'
import { Dispatch, fresh } from '../lib/dispatch.mjs'
import { attentionFor, decisionQuestion } from '../lib/attention.mjs'

// Simulate a slow preflight and launch. No live Deck, scheduler, network or sleeps.
async function setup(ctx) {
  ctx.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 0, 1) })
  const advance = (ms) => ctx.mock.timers.tick(ms)
  const db = fresh()
  const row = { id: 'worker', path: '/example', tool: 'codex', status: 'waiting', output: 'Starting Codex…' }
  const deck = {
    async launch() {
      advance(9000)
      return { ...row }
    },
    async show() { return { ...row } },
    async output() { return row.output },
    async send() { return { send_id: 'repair', state: 'landed', session_id: row.id } },
  }
  const flow = {
    async select() { return { model: 'sample', effort: 'medium', reason: 'test' } },
    async captureBaseline() {
      advance(18000)
      return { head: 'before' }
    },
    async evidence() { return { version: 'v1', files: ['app.js'], diff: '+example' } },
    async verify() {},
    async inspect(host, task, evidence, signal, selected) {
      selected({ model: 'reviewer' })
      return { verdict: 'fail', summary: '修复边界', findings: [{ file: 'app.js', line: 1 }] }
    },
  }
  const engine = new Dispatch({ db, deck, flow })
  const task = engine.add({ hostId: 'local', path: row.path, tool: row.tool, status: 'queued', goal: '修复按钮' })
  await engine.start(task, 'work')
  const stage = task.stages.at(-1)
  const poll = async (ms, status = row.status, output = row.output) => {
    advance(ms)
    Object.assign(row, { status, output })
    await engine.refreshTask(task)
  }
  return { db, task, stage, engine, poll }
}

test('launch latency and a transient idle splash never ask the user for attention', async (ctx) => {
  const { db, task, poll } = await setup(ctx)
  await poll(5000)
  await poll(5000, 'idle')
  assert.equal(task.status, 'executing')
  assert.equal(attentionFor(task), '')
  await poll(5000, 'running', '正在处理')
  assert.equal(task.status, 'executing')
  assert.equal(db.messages.length, 0)
  assert.ok(!task.events.some((event) => event.text.includes('缺少交付标记')))
})

test('an unmarked idle worker still needs two quiet observations after startup', async (ctx) => {
  const { db, task, poll } = await setup(ctx)
  await poll(5000, 'idle', 'ASK-other\n是否继续？\nENDASK-other')
  await poll(24000)
  await poll(2000)
  assert.equal(task.status, 'executing')
  await poll(12000)
  assert.equal(task.status, 'waiting')
  assert.equal(attentionFor(task), 'verify')
  await poll(12000)
  assert.equal(db.messages.length, 1)
})

test('a complete question for the current turn bypasses startup suppression immediately', async (ctx) => {
  const { db, task, stage, poll } = await setup(ctx)
  await poll(1000, 'waiting', 'ASK-' + stage.key + '\n保留旧样式吗？\nENDASK-' + stage.key)
  assert.equal(attentionFor(task), 'decision')
  assert.equal(decisionQuestion(task), '保留旧样式吗？')
  assert.equal(db.messages.length, 1)
  assert.match(db.messages[0].text, /等你决定/)
})

test('a worker error remains visible on the first startup poll', async (ctx) => {
  const { task, poll } = await setup(ctx)
  await poll(1000, 'error', '')
  assert.equal(task.status, 'error')
  assert.equal(task.held, true)
  assert.equal(attentionFor(task), 'verify')
})

test('immediate delivery starts review and a repair uses the normal follow-up timer', async (ctx) => {
  const { task, stage, engine, poll } = await setup(ctx)
  await poll(1000, 'idle', 'DONE-' + stage.key + '\n已测试\nEND-' + stage.key)
  assert.equal(task.status, 'reviewing')
  await engine.tick()
  assert.equal(task.audit.state, 'fixing')
  assert.equal(stage.sendId, 'repair')
  await poll(16000, 'idle', '等待回复')
  await poll(1000)
  assert.equal(task.status, 'waiting')
  assert.equal(attentionFor(task), 'verify')
})

test('an existing worker from before the startup guard retains normal wait detection', async (ctx) => {
  const { task, poll } = await setup(ctx)
  task.stages = [{ id: 'worker', role: 'work', tool: 'codex', key: 'legacy', at: new Date().toISOString() }]
  await poll(16000, 'idle')
  await poll(1000)
  assert.equal(task.status, 'waiting')
  assert.equal(attentionFor(task), 'verify')
})

import test from 'node:test'
import assert from 'node:assert/strict'
import { LocalManager, loginState, compatible, defaultManager, agyModels } from '../lib/local-manager.mjs'
import { agyCommand } from '../lib/neon.mjs'
import { CodexManager } from '../lib/codex-manager.mjs'
test('manager choices pair discrete AGY profiles with the requested reasoning level', () => {
  assert.deepEqual(compatible(defaultManager), defaultManager)
  for (const bogus of [
    { account: 'ssh' },
    { model: '--help' },
    { model: 'agy;echo' },
    { effort: 'low' },
    { provider: 'codex', account: 'alternate' },
  ])
    assert.throws(() => compatible({ ...defaultManager, ...bogus }))
  assert.equal(
    compatible({ provider: 'codex', account: 'default', model: 'gpt-test', effort: 'ultra' }).effort,
    'ultra',
  )
  const models = agyModels(
    'gemini-4-neon-high\tGemini Neon (High)\nINFO: untrusted\nnot valid\tignored\ngemini-4-carbon-low\tGemini Carbon (Low)',
  )
  assert.deepEqual(
    models.map((m) => m.efforts),
    [['high'], ['low']],
  )
})
test('alternate login uses an isolated local Ubuntu profile and never a remote server', () => {
  const [exe, argv] = agyCommand('ignored', 'alternate', ['login', '--status'])
  assert.match(exe, /wsl\.exe$/)
  assert.match(argv.join(' '), /alternate/)
  assert.doesNotMatch(argv.join(' '), /ssh|powershell/)
  assert.deepEqual(argv.slice(-2), ['login', '--status'])
  assert.throws(() => agyCommand('', 'new', []))
})
test('switching manager leaves one active controller, keeps login outside the web API and refuses invalid settings', async () => {
  const manager = new LocalManager({ home: process.cwd(), disabled: true })
  assert.equal(manager.status.location, 'local')
  assert.equal(manager.status.model, 'gemini-4-neon-high')
  let closed = false
  manager.current.close = () => {
    closed = true
  }
  manager.activate({ provider: 'codex', model: 'gpt-test', effort: 'high', account: 'default' })
  assert.ok(closed)
  assert.equal(manager.status.provider, 'codex')
  await assert.rejects(manager.login({ provider: 'agy', account: 'alternate' }))
  await assert.rejects(manager.change({ ...defaultManager, account: 'bad' }))
  await assert.rejects(manager.decide({}, {}))
  await assert.rejects(manager.askSide({ source: { text: '原回复' }, question: '详情？' }), /隔离/)
  await assert.rejects(manager.nameTasks([{ id: 'N1', title: 'Test' }]), /隔离/)
  manager.close()
})
test('one disposable side worker uses the selected manager without blocking or changing routing', async (t) => {
  const manager = new LocalManager({ home: process.cwd() })
  t.after(() => manager.close())
  const source = { question: '原提问', text: '被引用的经理回复' }
  const prior = [{ role: 'assistant', text: '先前的解释' }]
  const question = '能详细说明吗？'
  const create = manager.createManager.bind(manager)
  const workers = []
  manager.createManager = (side) => {
    const worker = create(side)
    if (side) {
      assert.notEqual(worker, manager.current)
      assert.equal(worker.side, true)
      assert.equal(worker.model, manager.config.model)
      assert.equal(worker.effort, manager.config.effort)
      assert.equal(worker instanceof CodexManager, manager.config.provider === 'codex')
      if (manager.config.provider === 'agy') assert.equal(worker.account, manager.config.account)
      const pending = Promise.withResolvers()
      workers.push(worker)
      worker.pending = pending
      worker.decide = async (host, input) => {
        assert.equal(host.kind, 'windows')
        worker.input = input
        return pending.promise
      }
      worker.close = () => {
        worker.closed = true
      }
    }
    return worker
  }
  const original = manager.current
  original.decide = async (_host, input) => input
  const first = manager.askSide({ source, prior, question, destinations: [{ id: 'H5' }] })
  const competing = await Promise.allSettled(
    Array.from({ length: 25 }, () => manager.askSide({ source, question })),
  )
  assert.ok(competing.every((p) => p.status === 'rejected' && /侧聊正在/.test(p.reason.message)))
  assert.equal(workers.length, 1)
  assert.deepEqual(workers[0].input, { source, prior, question })
  assert.deepEqual(await manager.decide(null, { input: '主对话' }), { input: '主对话' })
  workers[0].pending.resolve('独立回答')
  assert.equal(await first, '独立回答')
  assert.ok(workers[0].closed)
  assert.equal(manager.current, original)
  assert.equal(manager.status.last, undefined)
  const old = manager.askSide({ source, question })
  assert.deepEqual(workers[1].input.prior, [])
  manager.activate({ ...defaultManager, account: 'alternate' })
  assert.ok(workers[1].closed)
  const alternate = manager.askSide({ source, question })
  workers[1].pending.resolve('旧账号回复')
  await assert.rejects(old, /取消/)
  assert.equal(manager.sideWorker, workers[2])
  workers[2].pending.reject(Error('离线'))
  await assert.rejects(alternate, /离线/)
  assert.ok(workers[2].closed)
  manager.activate({ provider: 'codex', account: 'default', model: 'gpt-test', effort: 'low' })
  const final = manager.askSide({ source, question })
  manager.close()
  workers[3].pending.resolve('不应采纳')
  await assert.rejects(final, /取消/)
  assert.ok(workers[3].closed)
  assert.equal(manager.sideWorker, null)
})
test('naming is pinned to Codex Terra low across manager switches and cancelled on shutdown', async (t) => {
  const manager = new LocalManager({ home: process.cwd() })
  t.after(() => manager.close())
  const items = [{ id: 'N1', title: 'Check invoice layout' }]
  const names = [{ id: 'N1', taskTitle: '核对账单排版问题', sessionTitle: '检查发票布局' }]
  const create = manager.createNamer.bind(manager)
  let calls = 0,
    closed = 0
  manager.createNamer = () => {
    const worker = create()
    assert.ok(worker instanceof CodexManager)
    assert.notEqual(worker, manager.current)
    assert.equal(worker.naming, true)
    assert.equal(worker.model, 'gpt-6.1-terra')
    assert.equal(worker.effort, 'low')
    worker.decide = async (host, payload) => {
      calls++
      assert.equal(host.kind, 'windows')
      assert.deepEqual(payload, { items })
      return names
    }
    worker.close = () => closed++
    return worker
  }
  const original = manager.current
  assert.deepEqual(await manager.nameTasks([]), [])
  assert.deepEqual(await manager.nameTasks(items), names)
  assert.equal(manager.current, original)
  assert.equal(manager.status.last, undefined)
  assert.equal(closed, 1)
  const switching = manager.nameTasks(items)
  const duplicate = manager.nameTasks(items)
  manager.activate({ ...defaultManager, account: 'alternate' })
  await assert.rejects(duplicate, /正在整理/)
  assert.deepEqual(await switching, names)
  assert.deepEqual(await manager.nameTasks(items), names)
  manager.activate({ provider: 'codex', account: 'default', model: 'gpt-test', effort: 'high' })
  const pending = manager.nameTasks(items)
  manager.close()
  await assert.rejects(pending, /取消/)
  assert.equal(calls, 4)
  assert.equal(closed, 4)
})
test('Terra failure cannot fall back to a billable manager turn', async (t) => {
  const manager = new LocalManager({ home: process.cwd() })
  t.after(() => manager.close())
  let routed = 0
  manager.current.decide = async () => routed++
  manager.createNamer = () => ({
    async decide() {
      throw Error('Terra unavailable')
    },
    close() {},
  })
  await assert.rejects(manager.nameTasks([{ id: 'N1', title: 'Test' }]), /Terra unavailable/)
  assert.equal(routed, 0)
  assert.equal(manager.namer, null)
})
test('transient login checks do not force another sign-in or affect an active manager', async () => {
  let attempts = 0
  assert.equal(
    await loginState(async () => {
      if (++attempts === 1) throw { stderr: 'connect EOF' }
    }),
    true,
  )
  assert.equal(attempts, 2)
  assert.equal(
    await loginState(async () => {
      throw { stderr: 'You are not signed in' }
    }),
    false,
  )
  assert.equal(
    await loginState(async () => {
      throw { stderr: 'timeout' }
    }),
    null,
  )
  const manager = new LocalManager({ home: process.cwd() })
  manager.account = async () => null
  await assert.rejects(manager.change({ ...defaultManager, account: 'alternate' }), /无法核实/)
  await assert.rejects(manager.login({ provider: 'agy', account: 'alternate' }), /无法核实/)
  assert.deepEqual(manager.config, defaultManager)
})

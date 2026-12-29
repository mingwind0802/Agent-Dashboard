import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { Readable } from 'node:stream'
import { mkdtempSync, readFileSync, rmSync, realpathSync, mkdirSync } from 'node:fs'
import { dirname, join, resolve, basename } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Bridge } from '../lib/vscode.mjs'
import { Dispatch } from '../lib/dispatch.mjs'
import { ReviewFlow } from '../lib/review-flow.mjs'
import { requestedModel, selectModel } from '../lib/model-policy.mjs'
import { deliveryKey } from '../lib/delivery.mjs'
import { DeepSeek } from '../lib/deepseek.mjs'
import { buildTaskView } from '../lib/task-view.mjs'
import { HistoryStore } from '../lib/history.mjs'
import { Inventory } from '../lib/inventory.mjs'
import transport from '../vscode/transport.cjs'
import C from '../vscode/core.cjs'

const app = fileURLToPath(new URL('../', import.meta.url))
const work = basename(dirname(app)) === 'outputs' ? resolve(app, '../../work') : resolve('work')

function fixture(t, { wsl = false, tool = 'codex', auto = true, source = 'cli', path = '/work/test' } = {}) {
  mkdirSync(work, { recursive: true })
  const parent = realpathSync(work)
  const home = mkdtempSync(join(parent, 'deck-bridge-test-'))
  const host = { id: 'project', kind: wsl ? 'wsl' : 'ssh', alias: wsl ? 'Ubuntu' : 'dev' }
  const db = { hosts: [host] }
  const history = new HistoryStore(home, db)
  const origin = host.kind + ':' + host.alias
  const conversationId = randomUUID()
  const thread = {
    tool: tool === 'antigravity' ? 'agy' : tool,
    id: conversationId,
    path,
    source,
    revision: '1',
    title: 'Private title',
    messages: [{ role: 'user', text: 'Private body' }],
  }
  history.ingest('ssh:elsewhere', thread)
  const historyRef = history.ingest(origin, thread)
  const row = {
    id: 'ext-56-7825',
    source: 'vscode',
    hostId: host.id,
    leaderPid: 56,
    pid: 99,
    tty: 'pts/2',
    tool,
    status: 'running',
    path: '/work/test',
    foregroundVerified: true,
    ...(auto ? { conversationId, binding: tool === 'codex' ? 'codex-rollout' : 'agy-presence' } : {}),
  }
  const live = { ...row }
  let probes = 0
  const fleet = {
    rows: [row],
    inventory: {
      list: async (h, opts) => {
        assert.equal(h, host)
        assert.equal(opts.fresh, true)
        probes++
        return [{ ...live }]
      },
    },
  }
  const notices = []
  const bridge = new Bridge({ home, db, fleet, history, notify: (msg) => notices.push(msg) })
  t.after(() => {
    clearTimeout(bridge.timer)
    history.close()
    if (
      dirname(home) === parent &&
      basename(home).startsWith('deck-bridge-test-') &&
      realpathSync(home) === home
    )
      rmSync(home, { recursive: true, force: true, maxRetries: 3 })
  })
  const windowId = C.id(),
    terminalId = C.id(),
    alias = host.alias
  const term = { terminalId, leaderPid: row.leaderPid, title: 'bash', blocked: false }
  const poll = { windowId, alias, terminals: [term], protocol: C.protocol, hostKind: host.kind }
  const payload = { hostId: row.hostId, id: row.id, pid: row.pid, historyRef, text: '核对完成度\n请先回复' }
  const target = {
    protocol: C.protocol,
    hostKind: host.kind,
    verified: auto,
    binding: row.binding,
    historyRef,
    windowId,
    alias,
    terminalId,
    leaderPid: row.leaderPid,
    activePid: row.pid,
    tool,
    conversationId,
  }
  const key = readFileSync(join(home, 'vscode.key'), 'utf8')
  const diagnostics = () => readFileSync(join(home, 'bridge-status.json'), 'utf8')
  let tick = Date.now()
  async function request(
    op,
    data,
    { stamp = String(++tick), secret = key, scope = op, headers = {}, code = 200 } = {},
  ) {
    const raw = JSON.stringify(data)
    const signature = transport.sign(secret, scope + '\n' + stamp + '\n' + raw)
    const req = Readable.from([Buffer.from(raw)])
    req.method = 'POST'
    req.headers = {
      'content-type': 'application/json',
      'x-deck-time': stamp,
      authorization: 'Bearer ' + signature,
      ...headers,
    }
    const res = {
      setHeader(k, v) {
        this[k.toLowerCase()] = v
      },
      writeHead(n) {
        this.status = n
      },
      end(body) {
        this.body = body
      },
    }
    await bridge.handle(req, res, op)
    assert.equal(res.status, code)
    if (code === 200) assert.equal(transport.verify(key, signature, res.body, res['x-deck-proof']), true)
    return JSON.parse(res.body)
  }
  return {
    home,
    bridge,
    history,
    historyRef,
    thread,
    origin,
    row,
    live,
    poll,
    target,
    payload,
    term,
    request,
    diagnostics,
    notices,
    key,
    probes: () => probes,
  }
}

test('launching a second instance leaves the listening bridge diagnostics intact', async (t) => {
  const { home, bridge, request, poll, diagnostics } = fixture(t)
  await request('poll', poll)
  const before = diagnostics()
  assert.equal(JSON.parse(before).ready, 1)
  const { db, history, fleet } = bridge
  const second = new Bridge({ home, db, history, fleet })
  assert.equal(second.status().ready, 0)
  assert.equal(diagnostics(), before)
})

test('the browser cannot authenticate as a VS Code client and signed requests cannot be replayed', async (t) => {
  const { bridge, request, poll, key } = fixture(t)
  assert.match(key, /^[a-f0-9]{64}$/)
  for (const extra of [
    { headers: { origin: 'http://127.0.0.1:8765' } },
    { secret: 'other' },
    { scope: 'ack' },
    { stamp: String(Date.now() - 30000) },
  ])
    await request('poll', poll, { ...extra, code: 403 })
  assert.equal((await request('poll', { ...poll, protocol: 3 })).ok, false)
  assert.equal(bridge.status().windows, 0)
  const stamp = String(Date.now() + 100)
  assert.equal((await request('poll', poll, { stamp })).ok, true)
  await request('poll', poll, { stamp, code: 403 })
})
test('history resolves by exact origin, tool and UUID before any extension connects', (t) => {
  for (const opts of [{}, { wsl: true, tool: 'antigravity' }]) {
    const f = fixture(t, opts)
    const [row] = f.bridge.rows()
    assert.equal(row.historyRef, f.historyRef)
    assert.equal(row.historyTitle, 'Private title')
    assert.equal(row.historyCount, 1)
    assert.equal(row.bridgeReady, false)
    f.history.ingest(f.origin, { ...f.thread, profile: 'duplicate' })
    assert.equal(f.bridge.rows()[0].historyRef, undefined)
  }
})
test('one task reaches one verified terminal, fresh checks gate queue and receipt, diagnostics contain counts only', async (t) => {
  const f = fixture(t)
  const { bridge, request, poll, payload, target } = f
  const result = await request('poll', poll)
  assert.deepEqual(result.targets, [target])
  assert.deepEqual(bridge.status(), { windows: 1, connected: 1, ready: 1, pending: 0 })
  for (const dif of [
    { id: 'ext-56-99' },
    { pid: 42 },
    { hostId: 'wrong' },
    { historyRef: 'H1' },
    { text: 'x\x1b[3' },
  ])
    await assert.rejects(bridge.enqueue({ ...payload, ...dif }))
  const { jobId } = await bridge.enqueue(payload)
  assert.equal(f.probes(), 1)
  assert.deepEqual(JSON.parse(f.diagnostics()), {
    windows: 1,
    connected: 1,
    ready: 1,
    pending: 1,
    hosts: [{ alias: 'dev', terminals: 1, matched: 1 }],
  })
  const receipt = { ...target, jobId }
  assert.deepEqual((await request('poll', poll)).jobs, [{ ...receipt, text: '核对完成度 请先回复' }])
  assert.equal((await request('ack', { ...receipt, state: 'submitted' })).ok, false)
  assert.equal((await request('check', { ...receipt, phase: 'write', activePid: 800 })).ok, false)
  const write = { ...receipt, phase: 'write' },
    commit = { ...receipt, phase: 'commit' }
  assert.equal((await request('check', commit)).ok, false)
  assert.equal((await request('check', write)).ok, true)
  assert.equal((await request('check', write)).ok, false)
  assert.equal((await request('ack', { ...receipt, state: 'submitted' })).ok, false)
  assert.equal((await request('check', commit)).ok, true)
  assert.equal((await request('check', commit)).ok, false)
  assert.equal(f.probes(), 3)
  assert.equal((await request('ack', { ...receipt, state: 'pasted' })).ok, false)
  assert.equal((await request('ack', { ...receipt, state: 'submitted' })).ok, true)
  await assert.rejects(bridge.enqueue(payload), /重复提交/)
  assert.equal(bridge.status().pending, 0)
  assert.match(f.notices[0], /等待原会话/)
  const append = (...more) =>
    f.history.ingest(f.origin, { ...f.thread, messages: [...f.thread.messages, ...more] })
  const msg = { role: 'user', text: '# 项目经理转交 核对完成度 请先回复' }
  append({ role: 'assistant', text: 'Previous answer' })
  bridge.checkReplies()
  assert.equal(f.notices.length, 1)
  append(msg)
  bridge.checkReplies()
  assert.equal(f.notices.length, 1)
  append(msg, { role: 'assistant', text: 'Fresh response' })
  bridge.checkReplies()
  bridge.checkReplies()
  assert.equal(f.notices.length, 2)
  assert.match(f.notices[1], /Fresh response/)
  assert.equal((await request('poll', poll)).jobs.length, 0)
})
test('the original VS Code window can explicitly bind a same-directory history row until the process changes', async (t) => {
  const f = fixture(t, { auto: false, wsl: true, tool: 'antigravity' })
  const { request, poll, bridge, target } = f
  assert.equal((await request('poll', poll)).targets.length, 1)
  assert.equal(bridge.status().ready, 0)
  await assert.rejects(bridge.enqueue(f.payload))
  assert.equal((await request('bind', { ...target, windowId: C.id() })).ok, false)
  assert.equal((await request('bind', { ...target, conversationId: randomUUID() })).ok, false)
  assert.equal((await request('bind', target)).ok, true)
  assert.equal((await request('poll', poll)).targets[0].verified, false)
  assert.equal(bridge.rows()[0].historyRef, f.historyRef)
  await assert.rejects(bridge.enqueue(f.payload))
  f.row.pid++
  assert.equal((await request('poll', poll)).jobs.length, 0)
  assert.equal(bridge.rows()[0].historyRef, undefined)
  assert.equal(bridge.status().ready, 0)
})
test('refuse wrong-path manual associations, managers, child processes and conflicting conversation IDs', async (t) => {
  for (const opts of [{ source: 'manager' }, { source: 'subagent' }, { path: '/other' }]) {
    const { request, poll, target, bridge, payload } = fixture(t, { ...opts, auto: false })
    await request('poll', poll)
    assert.equal((await request('bind', target)).ok, false)
    await assert.rejects(bridge.enqueue(payload))
  }
  const { request, poll, term, bridge, row, payload } = fixture(t)
  term.tool = 'codex'
  term.conversationId = randomUUID()
  assert.equal((await request('poll', poll)).targets.length, 0)
  delete term.conversationId
  await request('poll', poll)
  for (const diff of [
    { parentAgent: 'codex' },
    { stale: true },
    { tool: 'shell' },
    { status: 'idle' },
    { source: 'tmux' },
  ]) {
    const old = { ...row }
    Object.assign(row, diff)
    await assert.rejects(bridge.enqueue(payload))
    for (const k of Object.keys(diff)) delete row[k]
    Object.assign(row, old)
  }
})
test('reject changes between queue and every input, reject ambiguous and expired windows', async (t) => {
  const { request, poll, target, bridge, payload, live } = fixture(t)
  await request('poll', poll)
  const { jobId } = await bridge.enqueue(payload)
  for (const diff of [
    { binding: 'agy-presence' },
    { binding: undefined },
    { foregroundVerified: false },
    { pid: 300 },
    { leaderPid: 10 },
    { id: 'ext-56-7826' },
    { hostId: 'elsewhere' },
    { tool: 'shell' },
    { tty: 'pts/3' },
    { parentAgent: 'codex' },
    { conversationId: randomUUID() },
    { conversationId: undefined },
    { path: '/changed' },
    { stale: true },
  ]) {
    const old = { ...live }
    Object.assign(live, diff)
    assert.equal((await request('check', { ...target, jobId, phase: 'write' })).ok, false)
    for (const k of Object.keys(diff)) delete live[k]
    Object.assign(live, old)
  }
  await request('poll', { ...poll, windowId: C.id() })
  assert.equal(bridge.status().ready, 0)
  for (const win of bridge.windows.values()) win.expires = 0
  assert.deepEqual(bridge.status(), { windows: 0, connected: 0, ready: 0, pending: 0 })
})
test('direct delivery always bypasses the inventory cache', async () => {
  let probes = 0
  const inventory = new Inventory({
    run: async () => {
      probes++
      return '__AD_TERMINALS__[]'
    },
  })
  const host = { kind: 'ssh', alias: 'fixture' }
  await inventory.list(host)
  await inventory.list(host)
  assert.equal(probes, 1)
  await inventory.list(host, { fresh: true })
  assert.equal(probes, 2)
})

test('the packaged extension protocol completes a background submission through the signed bridge', async (t) => {
  const f = fixture(t, { tool: 'antigravity' })
  const extension = (await import('../vscode/extension.cjs')).default
  const { setImmediate } = await import('node:timers/promises')
  const sent = []
  const term = {
    name: 'bash',
    processId: Promise.resolve(f.row.leaderPid),
    show() {
      assert.fail('no focus')
    },
    sendText: (text, submit) => sent.push({ text, submit }),
  }
  const win = {
    activeTerminal: term,
    state: { focused: false },
    terminals: [term],
    createStatusBarItem: () => ({ show() {}, hide() {}, dispose() {} }),
    showInformationMessage: () => assert.fail('no prompt'),
    showWarningMessage: () => assert.fail('no prompt'),
  }
  const client = extension.bridge(
    {
      window: win,
      StatusBarAlignment: { Right: 2 },
      env: { remoteName: 'ssh-remote' },
      workspace: {
        isTrusted: true,
        workspaceFolders: [
          { uri: { scheme: 'vscode-remote', authority: 'ssh-remote+dev', path: '/work/test' } },
        ],
      },
    },
    f.request,
    async (ms) => assert.ok(ms >= 250),
  )
  t.after(() => client.dispose())
  await client.sync()
  assert.equal(f.bridge.status().ready, 1)
  await f.bridge.enqueue(f.payload)
  await client.sync()
  await setImmediate()
  assert.deepEqual(sent, [
    { text: '# 项目经理转交 核对完成度 请先回复', submit: false },
    { text: '', submit: true },
  ])
  assert.equal(f.probes(), 3)
  assert.equal(f.bridge.status().pending, 0)
  assert.equal(f.notices.length, 1)
})

test('polling cannot reissue or abort an in-flight grant, even when one terminal heartbeat is missed', async (t) => {
  const { bridge, request, poll, target, payload } = fixture(t)
  await request('poll', poll)
  const { jobId } = await bridge.enqueue(payload)
  const receipt = { ...target, jobId }
  const probe = bridge.fleet.inventory.list
  const entered = Promise.withResolvers()
  const resume = Promise.withResolvers()
  bridge.fleet.inventory.list = async (...args) => {
    entered.resolve()
    await resume.promise
    return probe(...args)
  }
  const write = { ...receipt, phase: 'write' }
  const grant = request('check', write)
  await entered.promise
  try {
    assert.equal((await request('poll', poll)).jobs.length, 0)
    assert.equal((await request('check', write)).ok, false)
  } finally {
    resume.resolve()
  }
  assert.ok((await grant).ok)
  for (const phase of ['write', 'commit']) {
    if (phase === 'commit') assert.ok((await request('check', { ...receipt, phase })).ok)
    assert.equal((await request('poll', poll)).jobs.length, 0)
    assert.equal((await request('poll', { ...poll, terminals: [] })).jobs.length, 0)
    assert.equal(bridge.status().pending, 1)
    assert.equal((await request('poll', poll)).jobs.length, 0)
  }
  assert.ok((await request('ack', { ...receipt, state: 'submitted' })).ok)
  assert.equal(bridge.status().ready, 1)
  assert.equal(bridge.status().pending, 0)
})

test('slow foreground probes have their own budget but a late commit request is refused', async (t) => {
  const { bridge, poll, target, payload } = fixture(t)
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  bridge.poll(poll)
  const { jobId } = await bridge.enqueue(payload)
  const receipt = { ...target, jobId }
  const probe = bridge.fleet.inventory.list
  bridge.fleet.inventory.list = async (...args) => {
    t.mock.timers.tick(16_000)
    bridge.poll(poll)
    return probe(...args)
  }
  for (const phase of ['write', 'commit']) assert.ok((await bridge.receipt('check', { ...receipt, phase })).ok)
  assert.ok(transport.checkTimeout > 52_000)
  await bridge.receipt('ack', { ...receipt, state: 'submitted' })
  const next = { ...target, ...(await bridge.enqueue({ ...payload, text: '核对下一步' })) }
  await bridge.receipt('check', { ...next, phase: 'write' })
  t.mock.timers.tick(16_000)
  await assert.rejects(bridge.receipt('check', { ...next, phase: 'commit' }))
})

test('interrupted input halts the submit phase and pauses this process without repeating text', async (t) => {
  const f = fixture(t)
  await f.request('poll', f.poll)
  const job = await f.bridge.enqueue(f.payload)
  const receipt = { ...f.target, jobId: job.jobId }
  assert.equal((await f.request('check', { ...receipt, phase: 'write' })).ok, true)
  f.live.foregroundVerified = false
  assert.equal((await f.request('check', { ...receipt, phase: 'commit' })).ok, false)
  assert.equal((await f.request('ack', { ...receipt, state: 'partial' })).ok, true)
  f.live.foregroundVerified = true
  assert.equal(f.bridge.status().ready, 0)
  assert.match(f.notices[0], /可能留有文字/)
  await assert.rejects(f.bridge.enqueue(f.payload))
})
test('history updates during a pending submission prevent committing unrelated user input', async (t) => {
  const f = fixture(t)
  await f.request('poll', f.poll)
  const { jobId } = await f.bridge.enqueue(f.payload)
  assert.equal((await f.request('check', { ...f.target, jobId, phase: 'write' })).ok, true)
  f.history.ingest(f.origin, {
    ...f.thread,
    messages: [...f.thread.messages, { role: 'user', text: 'other work' }],
  })
  assert.equal((await f.request('check', { ...f.target, jobId, phase: 'commit' })).ok, false)
})

test('local compatible gateway receives only scoped review payloads and returns a two-round direct audit', async (t) => {
  const f = await managed(t)
  const calls = []
  const gateway = createServer(async (req, res) => {
    let raw = ''
    req.setEncoding('utf8')
    for await (const part of req) raw += part
    const payload = JSON.parse(raw)
    const input = JSON.parse(payload.messages.at(-1).content.split('\n').at(-1))
    calls.push({ url: req.url, auth: req.headers.authorization, model: payload.model, raw, input })
    const first = calls.length === 1
    const content = JSON.stringify({
      version: input.version,
      verdict: first ? 'fail' : 'pass',
      summary: '核对完成',
      findings: first ? [{ file: 'app.js', line: 1, issue: '没有处理空值', fix: '增加空值测试' }] : [],
    })
    res.setHeader('Content-Type', 'application/json')
    res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content } }] }))
  })
  gateway.listen(0, '127.0.0.1')
  await once(gateway, 'listening')
  t.after(() => gateway.close())
  const endpoint = 'http://127.0.0.1:' + gateway.address().port + '/gateway/v1'
  const deepseek = new DeepSeek(f.home, { crypt: async (value) => value })
  f.engine.flow.deepseek = deepseek
  const task = await f.start()
  const first = await f.deliver()
  f.done(first, 'private-worker-summary')
  await f.engine.tick()
  assert.equal(task.audit.code, 'CONFIG')
  assert.equal(calls.length, 0)
  await deepseek.configure({
    endpoint,
    model: 'my-provider/my-review',
    key: 'fixture-key-only',
    enabled: true,
  })
  await f.engine.retryTask(task, task.audit.key)
  const second = await f.deliver()
  f.state.version = 'v2'
  f.done(second)
  await f.engine.tick()
  assert.equal(task.audit.state, 'passed')
  assert.equal(task.audit.selection.model, 'my-provider/my-review')
  assert.deepEqual(
    calls.map((c) => c.input.version),
    ['v1', 'v2'],
  )
  for (const call of calls) {
    assert.equal(call.url, '/gateway/v1/chat/completions')
    assert.equal(call.auth, 'Bearer fixture-key-only')
    assert.equal(call.model, 'my-provider/my-review')
    assert.doesNotMatch(call.raw, /Private body|private-worker-summary|完成标记|fixture-key-only/)
  }
  assert.ok(deliveryKey(task))
})

test('manager-selected VS Code tasks are tracked once and read-only progress never sends or reviews', async (t) => {
  const f = await managed(t)
  f.db.settings.managerHostId = 'local'
  f.db.hosts.unshift({
    id: 'local',
    name: '本机',
    kind: 'wsl',
    alias: 'Ubuntu',
    path: '/local',
    tools: ['codex'],
  })
  Object.assign(f.db.hosts.at(-1), { name: 'dev', path: f.row.path, tools: ['codex'], health: 'online' })
  f.engine.manager = {
    decide: async () => ({ intent: 'dispatch', target: f.historyRef, complex: false, reply: '' }),
  }
  await f.request('poll', f.poll)
  for (const text of [
    '让 ' + f.historyRef + ' 继续会怎样？',
    '先不发，让 ' + f.historyRef + ' 继续前先确认',
    '不要修改，帮忙看看进度',
  ]) {
    await f.engine.chat({ text })
    assert.equal(f.db.tasks.length, 0)
    assert.equal(f.state.baselines, 0)
  }
  await f.engine.chat({ text: '让 ' + f.historyRef + ' 继续修复按钮文案' })
  assert.equal(f.db.tasks.length, 1, f.db.messages.at(-1).text)
  const job = await f.deliver()
  f.done(job)
  f.state.verdict = 'pass'
  await f.engine.tick()
  assert.equal(f.state.reviews.length, 1)
  assert.ok(deliveryKey(f.db.tasks[0]))
})

async function managed(t, opts = {}) {
  const f = fixture(t, opts)
  const { bridge, history, row, request, poll, historyRef } = f
  const db = Object.assign(bridge.db, { messages: [], tasks: [], settings: {}, serial: 0 })
  const state = { version: 'v1', verdict: 'fail', baselines: 0, syncs: 0, reviews: [] }
  history.syncTurn = async (origin, tool, id) => {
    assert.deepEqual([origin, tool, id], [f.origin, row.tool, row.conversationId])
    state.syncs++
    if (state.offline) throw Error('offline')
  }
  const review = async (payload, provider) => {
    state.reviews.push({ provider, ...payload })
    if (state.reviewHook) state.reviewHook()
    return JSON.stringify({
      version: state.version,
      verdict: state.verdict,
      summary: '已核对',
      findings:
        state.verdict === 'fail'
          ? [
              {
                file: 'app.js',
                line: 1,
                issue: '未处理空值',
                fix: '增加检查与测试，边界 x <= 0 应改为 x < 0',
              },
            ]
          : [],
    })
  }
  const deck = { review: (host, args) => review(args, 'astra') }
  const flow = new ReviewFlow({
    deck,
    tasks: db.tasks,
    selectModel,
    requestedModel,
    workerQuota: async () => ({ status: 'ok', week: { remaining: 39 } }),
    captureBaseline: async (h, path) => {
      assert.equal(path, row.path)
      state.baselines++
      assert.equal(bridge.jobs.size, 0)
      if (state.noBase) throw Error('unverified')
      return { root: path }
    },
    collectEvidence: async (h, path, base) => {
      assert.equal(base.root, row.path)
      return {
        version: state.version,
        files: ['app.js'],
        diff: 'diff --git a/app.js b/app.js\n@@ -1 +1 @@\n-a\n+b',
      }
    },
    deepseek: { status: () => ({ model: 'custom-review' }), review: (args) => review(args, 'deepseek') },
  })
  const engine = new Dispatch({ db, bridge, history, deck, flow })
  const start = async (text = '修改按钮文案') => {
    await request('poll', poll)
    await engine.chat({
      hostId: row.hostId,
      tool: row.tool,
      text,
      historyAction: 'original',
      historyRef,
      originalTerminal: row.id,
      originalPid: row.pid,
    })
    assert.ok(db.tasks[0]?.vscodeDirect, db.messages.at(-1)?.text)
    return db.tasks[0]
  }
  const input = (...messages) => {
    f.thread.messages.push(...messages)
    f.thread.revision = String(Number(f.thread.revision) + 1)
    history.ingest(f.origin, f.thread)
  }
  input({ role: 'assistant', text: '上一轮已完成', ...(row.tool === 'codex' && { phase: 'final_answer' }) })
  const pending = async () => (await request('poll', poll)).jobs
  const deliver = async () => {
    const jobs = await pending()
    assert.equal(jobs.length, 1, JSON.stringify(db.tasks[0]?.events))
    const [job] = jobs
    assert.equal(job.conversationId, row.conversationId)
    assert.equal(job.terminalId, f.target.terminalId)
    assert.equal(job.windowId, f.target.windowId)
    assert.equal(job.text, C.safeText(job.text))
    const target = { ...f.target, jobId: job.jobId }
    for (const phase of ['write', 'commit'])
      assert.equal((await request('check', { ...target, phase })).ok, true, phase)
    assert.equal((await request('ack', { ...target, state: 'submitted' })).ok, true)
    input({ role: 'user', text: '# 项目经理转交 ' + job.text })
    return job
  }
  const done = (job, body = '已完成并复测') =>
    input({ role: 'assistant', text: body + '\n' + job.text.match(/完成标记[\da-f]+$/)[0] })
  return { ...f, engine, db, state, start, input, deliver, done, pending }
}

for (const last of ['user', 'commentary']) {
  test('first VS Code send waits for a reply after ' + last + ' and retries only on request', async (t) => {
    const f = await managed(t)
    f.input({ role: 'user', text: '另一个任务' })
    if (last === 'commentary') f.input({ role: 'assistant', text: '正在核对', phase: last })
    const task = await f.start()
    assert.equal(task.status, 'dispatchBlocked')
    assert.match(task.dispatchIssue.reason, /上一轮.*重试/)
    assert.equal(f.state.baselines, 0)
    assert.equal((await f.pending()).length, 0)
    const key = task.dispatchIssue.key
    f.input({ role: 'assistant', text: '处理完成', phase: 'final_answer' })
    await f.engine.tick()
    assert.equal((await f.pending()).length, 0)
    await f.engine.retryTask(task, key)
    await f.deliver()
    assert.equal(f.state.baselines, 1)
    assert.equal(f.db.tasks.length, 1)
  })
}

test('a phase-only change to commentary invalidates queued VS Code input', async (t) => {
  const f = await managed(t)
  await f.start()
  const [job] = await f.pending()
  f.thread.messages.at(-1).phase = 'commentary'
  f.input()
  const grant = await f.request('check', { ...f.target, jobId: job.jobId, phase: 'write' })
  assert.equal(grant.ok, false)
  assert.equal((await f.pending()).length, 0)
})

test('verified VS Code delivery rejects progress, repairs on the exact original terminal and rechecks cumulative changes', async (t) => {
  for (const tool of ['codex', 'antigravity']) {
    const f = await managed(t, { tool })
    const task = await f.start()
    assert.equal(task.status, 'sending')
    const tree = () => buildTaskView({ db: f.db, terminals: f.bridge.rows() })
    assert.equal(tree().length, 1)
    assert.equal(tree()[0].terminals[0].historyRef, f.historyRef)
    const first = await f.deliver()
    assert.equal(tree().length, 1)
    assert.match(first.text, /修改按钮文案/)
    assert.equal(f.bridge.replies.size, 0)
    assert.equal(task.status, 'executing')
    const saved = structuredClone(task)
    f.input({ role: 'assistant', phase: 'commentary', text: '正在核对' })
    await f.engine.readTask(task)
    assert.deepEqual(task, saved)
    await f.engine.tick()
    assert.equal(f.state.reviews.length, 0)
    assert.equal(f.engine.occupied({ hostId: task.hostId, path: task.path }), true)
    f.done(first)
    await f.engine.tick()
    assert.equal(task.status, 'sending', JSON.stringify(task.events))
    assert.equal(f.state.reviews[0].provider, 'deepseek')
    assert.equal(task.audit.selection.model, 'custom-review')
    assert.doesNotMatch(f.state.reviews[0].prompt, /Private|完成标记/)
    const repair = await f.deliver()
    assert.match(repair.text, /app.js.*未处理空值.*增加检查/)
    assert.match(repair.text, /小于等于.*小于】/)
    assert.equal(task.audit.repairs, 1)
    assert.equal(task.audit.state, 'fixing')
    f.state.version = 'v2'
    f.state.verdict = 'pass'
    f.done(repair, '已修改并复测')
    await f.engine.tick()
    assert.equal(task.status, 'done')
    assert.equal(f.state.baselines, 1)
    assert.equal(task.audit.rounds.length, 2)
    assert.equal(f.db.tasks.length, 1)
    assert.ok(deliveryKey(task))
    await f.engine.acceptDelivery(task, deliveryKey(task))
    assert.ok(task.acceptedAt)
    await f.engine.follow(task, '补充边界测试')
    await f.deliver()
    assert.equal(f.state.baselines, 2)
    assert.deepEqual(task.audit.requirements, ['补充边界测试'])
  }
})

test('long direct repair messages retain all locations and reserve space for the exact completion marker', async (t) => {
  const f = await managed(t)
  const task = await f.start()
  const first = await f.deliver()
  f.done(first)
  const findings = Array.from({ length: 4 }, (_, n) => ({
    file: 'app.js', line: n + 1, issue: '问题' + n + '需核查 x <= 0' + '字'.repeat(280), fix: '复测'.repeat(260),
  }))
  f.engine.flow.inspect = async () => ({ verdict: 'fail', findings, summary: '需要返工' })
  await f.engine.tick()
  const job = await f.deliver()
  assert.ok(job.text.length <= 2000)
  assert.match(job.text, /省略.*完成标记[0-9a-f]{24}$/)
  for (const [i, finding] of findings.entries()) {
    assert.ok(job.text.includes('app.js 第' + finding.line + '行'))
    assert.ok(job.text.includes('问题' + i + '需核查 x 【小于等于】 0'))
  }
  assert.deepEqual(task.audit.rounds.at(-1).findings, findings)
})

test('direct turn checks reject a later user, lost window, unverified history and changed code before typing', async (t) => {
  for (const edge of ['later', 'window', 'offline', 'change', 'interleaved', 'stop', 'path']) {
    const f = await managed(t)
    const task = await f.start()
    const first = await f.deliver()
    f.done(first)
    if (edge === 'later') f.input({ role: 'user', text: '其他事情' })
    if (edge === 'path') {
      f.thread.path = '/other'
      f.input()
    }
    if (edge === 'window') f.term.terminalId = C.id()
    if (edge === 'offline') f.state.offline = true
    if (edge === 'interleaved') f.state.reviewHook = () => f.input({ role: 'user', text: '新的问题' })
    if (edge === 'window') await f.pending()
    await f.engine.tick()
    if (edge === 'change' || edge === 'stop') {
      const [job] = await f.pending()
      assert.ok(job)
      if (edge === 'stop') f.engine.stop(task)
      else f.state.version = 'v2'
      assert.equal((await f.request('check', { ...f.target, jobId: job.jobId, phase: 'write' })).ok, false)
    }
    assert.ok(['reviewBlocked', 'error', 'stopped'].includes(task.status), edge + ' ' + task.status)
    assert.equal(deliveryKey(task), '')
    assert.equal((await f.pending()).length, 0)
    if (edge === 'later' || edge === 'offline' || edge === 'path') assert.equal(f.state.reviews.length, 0)
  }
})

test('managed paste must pass a second live check on Enter, including repairs', async (t) => {
  for (const mode of ['history', 'version', 'uncertain']) {
    const f = await managed(t)
    const task = await f.start()
    if (mode === 'version') {
      const first = await f.deliver()
      f.done(first)
      await f.engine.tick()
    }
    const [job] = await f.pending()
    const req = { ...f.target, jobId: job.jobId }
    assert.ok((await f.request('check', { ...req, phase: 'write' })).ok)
    if (mode === 'version') f.state.version = 'v2'
    if (mode === 'history') f.history.syncTurn = async () => f.input({ role: 'user', text: '手动输入' })
    if (mode === 'uncertain') f.state.offline = true
    assert.equal((await f.request('check', { ...req, phase: 'commit' })).ok, false)
    if (f.bridge.jobs.size) await f.request('ack', { ...req, state: 'partial' })
    assert.equal(task.status, 'error')
    assert.ok(task.held)
    await f.engine.tick()
    assert.equal((await f.pending()).length, 0)
    assert.equal(f.bridge.rows()[0].bridgeReady, false)
  }
})

test('only explicit terminal acknowledgement clears a held direct pause, without replay', async (t) => {
  for (const checked of [false, true]) {
    const f = await managed(t)
    const task = await f.start()
    const [job] = await f.pending()
    const req = { ...f.target, jobId: job.jobId }
    assert.ok((await f.request('check', { ...req, phase: 'write' })).ok)
    assert.ok((await f.request('ack', { ...req, state: 'partial' })).ok)
    assert.equal(f.bridge.rows()[0].bridgeReady, false)
    f.engine.release(task, checked)
    await f.engine.tick()
    assert.equal(f.bridge.rows()[0].bridgeReady, checked)
    assert.equal((await f.pending()).length, 0)
    assert.throws(() => f.engine.release(task, true))
  }
})

test('on restart a submitted turn can finish, but an unresolved VS Code send never replays', async (t) => {
  for (const submitted of [false, true]) {
    const f = await managed(t)
    const task = await f.start()
    f.state.verdict = 'pass'
    if (submitted) f.done(await f.deliver())
    const clone = structuredClone(f.db)
    const engine = new Dispatch({
      db: clone,
      flow: f.engine.flow,
      history: f.history,
      bridge: { enqueue: () => assert.fail() },
    })
    await engine.tick()
    assert.equal(clone.tasks[0].status, submitted ? 'done' : 'error')
    assert.equal(!!deliveryKey(clone.tasks[0]), submitted)
    assert.equal(f.state.reviews.length, submitted ? 1 : 0)
  }
})

test('direct work blocks without a baseline, retries only on request, and escalates high-risk delivery to Astra', async (t) => {
  const f = await managed(t)
  f.state.noBase = true
  f.state.verdict = 'pass'
  const task = await f.start('修复权限检查')
  assert.equal(task.status, 'dispatchBlocked')
  assert.equal((await f.pending()).length, 0)
  f.state.noBase = false
  await f.engine.retryTask(task, task.dispatchIssue.key)
  const first = await f.deliver()
  f.input({ role: 'assistant', text: '请核对预期结果' })
  await f.engine.tick()
  assert.equal(task.status, 'waiting')
  assert.equal(f.state.reviews.length, 0)
  await f.engine.follow(task, '继续修复并给出最终结果')
  const next = await f.deliver()
  assert.notEqual(first.text, next.text)
  f.done(next)
  await f.engine.tick()
  assert.equal(f.state.reviews[0].provider, 'astra')
  assert.equal(task.status, 'done')
  assert.equal(f.state.baselines, 2)
})

import test from 'node:test'
import assert from 'node:assert/strict'
import { Dispatch, fresh } from '../lib/dispatch.mjs'
import { deliveryKey } from '../lib/delivery.mjs'
import { ReviewFlow, parseReview, reviewPrompt, requiresDeepReview } from '../lib/review-flow.mjs'
import { selectModel, requestedModel, ASTRA, SOL } from '../lib/model-policy.mjs'
import { attentionFor } from '../lib/attention.mjs'
import { reviewError } from '../lib/deepseek.mjs'

function fixture() {
  const db = fresh()
  const host = db.hosts[0]
  Object.assign(host, { path: '/project', health: 'online', tools: ['codex'] })
  const launches = [],
    sends = [],
    reviews = [],
    sessions = new Map()
  const state = { percent: 72, version: 'r1', verdict: 'pass', file: 'app.js', diff: '+let offset = 1' }
  const compare = async (host, args) => {
    reviews.push({ host, ...args })
    if (state.respond) return state.respond()
    return JSON.stringify({
      version: state.version,
      verdict: state.verdict,
      summary: '已核对索引边界',
      findings:
        state.verdict === 'fail'
          ? [{ file: state.file, line: 2, issue: '空数组越界', fix: '加空值判断并补测试' }]
          : [],
    })
  }
  const deck = {
    async launch(host, args) {
      const id = 's' + (launches.length + 1)
      launches.push(args)
      sessions.set(id, { id, tool: args.tool, path: args.path, status: 'running', tmuxName: id, output: '' })
      return { ...sessions.get(id) }
    },
    async show(host, id) {
      return { ...sessions.get(id) }
    },
    async output(host, id) {
      return sessions.get(id).output
    },
    async send(host, id, text, opts) {
      sends.push({ id, text, opts })
      if (state.uncertain) throw Error('timeout')
      return { send_id: 'a', state: 'landed', session_id: id }
    },
    async review(host, args) {
      return compare(host.id, args)
    },
  }
  const flow = new ReviewFlow({
    deck,
    selectModel,
    requestedModel,
    tasks: db.tasks,
    workerQuota: async () => ({ status: 'ok', week: { remaining: state.percent } }),
    deepseek: { review: (args) => compare('deepseek', args) },
    captureBaseline: async () => ({ head: 'base' }),
    collectEvidence: async (h, path, base) => {
      assert.equal(base.head, 'base')
      return {
        version: state.version,
        files: state.diff ? [state.file] : [],
        diff: state.diff
          ? 'diff --git a/' +
            state.file +
            ' b/' +
            state.file +
            '\n@@ -1 +1,2 @@\n let base = 0\n' +
            state.diff
          : '',
      }
    },
  })
  const engine = new Dispatch({ deck, db, flow })
  const start = async (goal = '修复页面按钮文案') => {
    await engine.chat({ hostId: 'local', text: goal, tool: 'codex' })
    return db.tasks[0]
  }
  const complete = async (t) => {
    const s = t.stages.at(-1)
    const pane = sessions.get(s.id)
    assert.ok(pane)
    pane.output =
      (s.role === 'plan' ? 'PLAN-' : 'DONE-') +
      s.key +
      '\n' +
      (s.role === 'plan' ? '核对边界后修改' : '已执行测试') +
      '\nEND-' +
      s.key
    pane.status = 'idle'
    await engine.tick()
  }
  return { start, complete, db, engine, flow, deck, launches, sends, reviews, state, sessions }
}

test('a normal review rejects, repairs only in the originating worker and verifies the cumulative revision', async () => {
  const f = fixture(),
    t = await f.start()
  assert.equal(f.launches[0].model, SOL)
  assert.equal(f.launches[0].effort, 'medium')
  f.state.verdict = 'fail'
  await f.complete(t)
  assert.equal(t.status, 'executing', t.audit.reason)
  assert.equal(t.audit.state, 'fixing')
  assert.equal(f.reviews[0].host, 'deepseek')
  assert.equal(t.audit.rounds.length, 1)
  assert.equal(t.audit.repairs, 1)
  assert.equal(deliveryKey(t), '')
  assert.equal(f.sends.length, 1)
  assert.equal(f.sends[0].id, 's1')
  assert.match(f.sends[0].text, /空数组越界/)
  assert.match(f.sends[0].text, new RegExp('DONE-' + t.stages.at(-1).key))
  await f.engine.tick()
  assert.equal(f.reviews.length, 1)
  f.state.version = 'r2'
  f.state.verdict = 'pass'
  await f.complete(t)
  assert.equal(t.status, 'done')
  assert.ok(deliveryKey(t))
  assert.equal(f.reviews.length, 2)
  assert.equal(f.launches.length, 1)
  assert.deepEqual(
    t.audit.rounds.map((r) => r.verdict),
    ['fail', 'pass'],
  )
  await f.engine.acceptDelivery(t, deliveryKey(t))
  assert.ok(t.acceptedAt)
  assert.equal(f.sends.length, 1)
})

test('risky calls and atomic operations trigger deeper review on added and removed lines', () => {
  const deep = (diff) => requiresDeepReview({ stages: [] }, { files: ['app.js'], diff })
  for (const row of [
    '+eval("value")',
    "-execFile('/bin/sh', args)",
    '+eval ( value )',
    '-atomic_load(ptr)',
    '+atomic_store_explicit(ptr)',
    '+obj.execFile( arg )',
  ])
    assert.ok(deep(row), row)
  for (const row of ['+evaluate(value)', '+function myexecFile() {}', ' atomic_store(ptr)'])
    assert.equal(deep(row), false, row)
})

test('file-level findings require a real mode-only or empty-file diff, never a line in a content patch', () => {
  const header = 'diff --git a/app.js b/app.js\n'
  const find = (body, line = 0) =>
    parseReview(
      JSON.stringify({
        verdict: 'fail',
        version: 'v',
        summary: '检查文件',
        findings: [{ file: 'app.js', line, issue: '文件不符合预期', fix: '检查变更' }],
      }),
      { files: ['app.js'], version: 'v', diff: header + body },
    )
  for (const body of [
    'old mode 100644\nnew mode 100755\n',
    'new file mode 100644\n',
    'deleted file mode 100755\n',
  ]) {
    assert.equal(find(body).findings[0].line, 0)
    assert.throws(() => find(body, 1))
  }
  assert.throws(() => find('new file mode 100644\n@@ -0,0 +1 @@\n+content\n'))
  assert.throws(() => find(''))
})

test('high risk code is reviewed by an independent target Astra process, no DeepSeek fallback', async () => {
  for (const goal of ['调整并发控制', '修复按钮颜色']) {
    const f = fixture(),
      t = await f.start(goal)
    if (t.status === 'planning') await f.complete(t)
    f.state.file = 'src/auth/session.ts'
    await f.complete(t)
    assert.equal(f.reviews[0].model, ASTRA)
    assert.equal(f.reviews[0].effort, 'high')
    assert.equal(f.reviews[0].host, 'local')
    assert.equal(f.sends.length, 0)
    assert.ok(deliveryKey(t))
  }
})

test('planning and consultation select separately and never recursively review read-only results', async () => {
  const f = fixture(),
    t = await f.start('重构导出流程')
  assert.equal(t.status, 'planning')
  assert.equal(f.launches[0].model, ASTRA)
  await f.complete(t)
  assert.equal(t.status, 'executing')
  assert.equal(f.reviews.length, 0)
  await f.complete(t)
  assert.equal(f.reviews[0].model, ASTRA)
  const g = fixture(),
    u = await g.start('新开一个 Codex 军师，分析按钮样式')
  assert.equal(g.launches[0].model, ASTRA)
  await g.complete(u)
  assert.equal(g.reviews.length, 0)
  assert.ok(deliveryKey(u))
})

test('exhaustion pauses before launch, new quota is read on a deliberate retry and pinned models survive', async () => {
  const f = fixture()
  f.state.percent = 0
  const t = await f.start('用 Astra high 修复按钮文案')
  assert.equal(t.status, 'dispatchBlocked')
  assert.equal(f.launches.length, 0)
  assert.equal(attentionFor(t), 'verify')
  await f.engine.tick()
  const key = t.dispatchIssue.key
  f.state.percent = 8
  await f.engine.retryTask(t, key)
  assert.equal(t.status, 'executing')
  assert.equal(f.launches[0].model, ASTRA)
  assert.equal(f.launches[0].effort, 'high')
  await assert.rejects(f.engine.retryTask(t, key))
  assert.equal(f.launches.length, 1)
})

test('missing configuration, invalid JSON and review errors never pass or send repairs, retry is explicit', async () => {
  for (const respond of [
    () => {
      throw reviewError('CONFIG', '缺少配置')
    },
    () => 'not json',
    () => {
      throw Error('secret-from-provider')
    },
    () => JSON.stringify({ version: 'r0', verdict: 'pass', summary: 'OK', findings: [] }),
  ]) {
    const f = fixture(),
      t = await f.start()
    f.state.respond = respond
    await f.complete(t)
    assert.equal(t.status, 'reviewBlocked')
    assert.doesNotMatch(t.audit.reason, /secret-from-provider/)
    assert.equal(attentionFor(t), 'verify')
    assert.equal(deliveryKey(t), '')
    await f.engine.tick()
    await f.engine.readTask(t)
    assert.equal(f.reviews.length, 1)
    assert.equal(f.sends.length, 0)
    f.state.respond = null
    await f.engine.retryTask(t, t.audit.key)
    assert.equal(f.reviews.length, 2)
    assert.equal(t.audit.code, undefined)
    assert.equal(t.audit.reason, undefined)
    assert.ok(deliveryKey(t))
  }
})

test('code changed during or after review invalidates the result before acceptance or repair', async () => {
  const f = fixture(),
    t = await f.start()
  f.state.respond = () => {
    f.state.version = 'r2'
    return JSON.stringify({ version: 'r1', verdict: 'pass', summary: '通过', findings: [] })
  }
  await f.complete(t)
  assert.equal(t.audit.code, 'STALE')
  assert.equal(deliveryKey(t), '')
  await assert.rejects(f.engine.retryTask(t, t.audit.key))
  f.state.respond = null
  await f.engine.retryTask(t, t.audit.key, true)
  const key = deliveryKey(t)
  assert.ok(key)
  f.state.version = 'r3'
  await assert.rejects(f.engine.acceptDelivery(t, key), /版本已变化/)
  assert.equal(t.deliveryPending, undefined)
  assert.equal(t.status, 'reviewBlocked')
  assert.equal(deliveryKey(t), '')
  assert.equal(f.sends.length, 0)
})

test('a new session, changed transcript, or active worker cannot receive automated fixes', async () => {
  for (const change of [
    { tmuxName: 'another' },
    { output: 'user unrelated' },
    { status: 'running' },
    { path: '/other' },
  ]) {
    const f = fixture(),
      t = await f.start()
    f.state.respond = () => {
      Object.assign(f.sessions.get('s1'), change)
      return JSON.stringify({
        version: 'r1',
        verdict: 'fail',
        summary: '检查',
        findings: [{ file: 'app.js', line: 1, issue: '问题', fix: '修复' }],
      })
    }
    await f.complete(t)
    assert.equal(f.sends.length, 0)
    assert.equal(t.status, 'reviewBlocked')
  }
})

test('ambiguous receipt holds the directory across restarts and never resubmits', async () => {
  const f = fixture(),
    t = await f.start()
  Object.assign(f.state, { verdict: 'fail', uncertain: true })
  await f.complete(t)
  assert.equal(t.status, 'error')
  assert.equal(t.held, true)
  const next = new Dispatch({ deck: f.deck, db: structuredClone(f.db), flow: f.flow })
  await next.tick()
  assert.equal(f.sends.length, 1)
  assert.equal(f.reviews.length, 1)
})

test('review cycles stop at three repairs or an unchanged rejected diff', async () => {
  for (const unchanged of [false, true]) {
    const f = fixture(),
      t = await f.start()
    f.state.verdict = 'fail'
    for (let i = 0; i < (unchanged ? 2 : 4); i++) {
      if (!unchanged) f.state.version = 'r' + i
      await f.complete(t)
    }
    assert.equal(t.status, 'reviewBlocked')
    assert.equal(t.audit.code, unchanged ? 'UNCHANGED' : 'LIMIT')
    assert.equal(f.sends.length, unchanged ? 1 : 3)
    await f.engine.tick()
    assert.equal(f.sends.length, unchanged ? 1 : 3)
  }
})

test('retrying a blocked repair rechecks the version and session without buying a second verdict', async () => {
  for (const code of ['LIMIT', 'QUOTA', 'SESSION', 'STALE']) {
    const f = fixture()
    const t = await f.start()
    f.state.verdict = 'fail'
    if (code === 'LIMIT' || code === 'STALE') t.audit.limit = 0
    if (code === 'QUOTA') f.state.percent = 0
    if (code === 'SESSION') {
      const compare = f.flow.inspect.bind(f.flow)
      f.flow.inspect = async (...args) => {
        const result = await compare(...args)
        f.sessions.get('s1').status = 'running'
        return result
      }
    }
    await f.complete(t)
    assert.equal(t.audit.code, code === 'STALE' ? 'LIMIT' : code)
    assert.equal(f.sends.length, 0)
    f.state.percent = 90
    f.sessions.get('s1').status = 'idle'
    if (code === 'STALE') f.state.version = 'r2'
    await f.engine.retryTask(t, t.audit.key, true)
    assert.equal(f.reviews.length, 1, code)
    assert.equal(t.audit.rounds.length, 1, code)
    assert.equal(f.sends.length, code === 'STALE' ? 0 : 1, code)
    if (code === 'STALE') assert.equal(t.audit.code, 'STALE')
  }
})

test('in-flight review supports stopping and restart recovery without replay', async () => {
  const f = fixture(),
    t = await f.start()
  let resolve, signal
  const started = new Promise((r) => {
    signal = r
  })
  f.state.respond = () =>
    new Promise((r) => {
      resolve = r
      signal()
    })
  const job = f.complete(t)
  await started
  const restart = new Dispatch({ deck: f.deck, db: structuredClone(f.db), flow: f.flow })
  await restart.tick()
  assert.equal(restart.db.tasks[0].status, 'reviewBlocked')
  assert.equal(f.reviews.length, 1)
  f.engine.stop(t)
  resolve(JSON.stringify({ version: 'r1', verdict: 'pass', summary: 'OK', findings: [] }))
  await job
  assert.equal(t.status, 'stopped')
  assert.equal(f.sends.length, 0)
})

test('sensitive data, invented file names and contradictory verdicts block dispatch', () => {
  const e = { version: 'v1', files: ['app.js'], diff: '+let value = 1' }
  assert.throws(() => reviewPrompt({ goal: 'api_key=sk-' + 'a'.repeat(25) }, e))
  const item = { file: 'other', line: 1, issue: 'a', fix: 'b' }
  for (const [verdict, findings] of [
    ['pass', [item]],
    ['fail', [item]],
    ['fail', []],
    ['uncertain', []],
  ]) {
    assert.throws(() =>
      parseReview(JSON.stringify({ version: e.version, summary: 'check', verdict, findings }), e),
    )
  }
})

test('invalid hunk positions and later conversation text cannot authorize an automatic repair', async () => {
  for (const mode of ['line', 'transcript', 'secondRead']) {
    const f = fixture(),
      t = await f.start()
    f.state.respond = () => {
      const s = f.sessions.get('s1')
      if (mode === 'transcript') s.output += '\n新的对话\n已手动处理'
      if (mode === 'secondRead') {
        let reads = 0
        f.deck.output = async () => s.output + (reads++ ? '\n已手动处理' : '')
      }
      return JSON.stringify({
        version: 'r1',
        verdict: 'fail',
        summary: '检查',
        findings: [{ file: 'app.js', line: mode === 'line' ? 9999 : 1, issue: '边界', fix: '核对' }],
      })
    }
    await f.complete(t)
    assert.equal(t.status, 'reviewBlocked')
    assert.equal(f.sends.length, 0)
  }
})

test('same directory subsequent work cannot be mistaken for the old version', async () => {
  const f = fixture(),
    first = await f.start()
  await f.complete(first)
  const key = deliveryKey(first)
  const second = await f.start('调整字体')
  await assert.rejects(f.engine.acceptDelivery(first, key), /同一目录/)
  assert.equal(first.status, 'done')
  f.state.version = 'r2'
  await f.complete(second)
  await assert.rejects(f.engine.acceptDelivery(first, key), /后续任务/)
  assert.equal(first.audit.state, 'outdated')
  assert.equal(deliveryKey(first), '')
  assert.ok(deliveryKey(second))
  assert.equal(f.sends.length, 0)
})

test('nested directories share the audit lock and a failed acceptance read cannot retarget the old task', async () => {
  const f = fixture(),
    first = await f.start()
  const probe = (path) => f.engine.occupied({ hostId: first.hostId, path })
  assert.equal(probe('/project/a/../child'), true)
  assert.equal(probe('/'), true)
  assert.equal(probe('/project2/child'), false)
  await f.complete(first)
  const key = deliveryKey(first)
  f.engine.host(first.hostId).path = '/project/child'
  const second = await f.start('调整字号')
  assert.equal(second.path, '/project/child')
  assert.equal(first.audit.nextTask, second.id)
  f.state.version = 'r2'
  await f.complete(second)
  const original = f.flow.collectEvidence
  f.flow.collectEvidence = async () => {
    throw Error('offline')
  }
  await assert.rejects(f.engine.acceptDelivery(first, key), /保留待验收/)
  assert.equal(deliveryKey(first), key)
  assert.equal(first.audit.version, 'r1')
  await assert.rejects(f.engine.retryTask(first, first.audit.key, true))
  f.flow.collectEvidence = original
  await assert.rejects(f.engine.acceptDelivery(first, key), /后续任务/)
  assert.equal(first.audit.state, 'outdated')
  assert.equal(f.sends.length, 0)
})

test('a manual follow-up starts a fresh baseline, preserves the new requirement, and does not forward previous audit text', async () => {
  const f = fixture(),
    t = await f.start()
  await f.complete(t)
  await f.engine.follow(t, '调整行间距')
  f.state.version = 'followup'
  await f.complete(t)
  assert.match(f.reviews.at(-1).prompt, /调整行间距/)
  assert.doesNotMatch(f.reviews.at(-1).prompt, /已核对索引边界/)
  assert.equal(t.previousAudit.rounds.length, 1)
  assert.ok(deliveryKey(t))
})

test('only a final report from a resting worker can start independent review', async () => {
  for (const status of ['running', 'error', 'stopped', 'idle']) {
    const f = fixture(),
      t = await f.start(),
      s = t.stages.at(-1)
    Object.assign(f.sessions.get(s.id), {
      status,
      output: 'DONE-' + s.key + '\n交付\nEND-' + s.key + (status === 'idle' ? '\n用户新的问题' : ''),
    })
    await f.engine.tick()
    assert.equal(f.reviews.length, 0)
    assert.equal(deliveryKey(t), '')
    if (status === 'running') {
      await f.complete(t)
      assert.equal(f.reviews.length, 1)
    }
  }
})

test('review retains full acceptance conditions and declines oversized instructions', () => {
  const evidence = { version: 'v1', files: ['app.js'], diff: '+x' }
  const task = {
    goal: '目'.repeat(2000) + '末尾不可删',
    audit: { requirements: ['要求一', '要求二', '要求三', '复'.repeat(1300) + '长要求末尾'] },
  }
  const prompt = reviewPrompt(task, evidence)
  assert.match(prompt, /末尾不可删.*要求一.*长要求末尾/s)
  task.audit.requirements.push('字'.repeat(14000))
  assert.throws(() => reviewPrompt(task, evidence), /无法完整核对/)
})

test('only work without an implementation request can finish with no changes', async () => {
  for (const [goal, status] of [
    ['请修复代码', 'reviewBlocked'],
    ['优化按钮提示并测试', 'reviewBlocked'],
    ['调整字体后运行测试', 'reviewBlocked'],
    ['检查测试结果', 'done'],
    ['让 H1 报告目前进度', 'done'],
    ['追问 H1 你现在卡在哪里？', 'done'],
    ['让 H1 修改按钮并汇报进度', 'reviewBlocked'],
  ]) {
    const f = fixture(),
      t = await f.start()
    // Check post-delivery intent independently of the read-only status router.
    t.goal = goal
    f.state.diff = ''
    await f.complete(t)
    if (t.status === 'executing') await f.complete(t)
    assert.equal(t.status, status)
    assert.equal(f.reviews.length, 0)
  }
})

test('independent projects can review concurrently while a second writer on the first project waits', async () => {
  const f = fixture()
  const one = await f.start('修改第一项按钮')
  const queued = await f.start('修改同目录按钮')
  assert.equal(queued.status, 'queued')
  f.db.hosts[0].path = '/project-b'
  const two = await f.start('修改另一项目按钮')
  assert.equal(two.status, 'executing')
  const release = []
  f.state.respond = () =>
    new Promise((resolve) =>
      release.push(() =>
        resolve(
          JSON.stringify({
            version: 'r1',
            verdict: 'pass',
            summary: '已核对',
            findings: [],
          }),
        ),
      ),
    )
  for (const t of [one, two]) {
    const s = t.stages.at(-1)
    Object.assign(f.sessions.get(s.id), { status: 'idle', output: 'DONE-' + s.key + '\n交付\nEND-' + s.key })
  }
  const job = f.engine.tick()
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(release.length, 2)
  assert.equal(queued.status, 'queued')
  release.forEach((done) => done())
  await job
  assert.ok(deliveryKey(one) && deliveryKey(two))
  await f.engine.tick()
  assert.equal(queued.status, 'executing')
  assert.equal(f.launches.at(-1).path, '/project')
})

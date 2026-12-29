import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, mkdirSync } from 'node:fs'
import { resolve, join, dirname, basename } from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import { Dispatch, fresh } from '../lib/dispatch.mjs'
import { HistoryStore } from '../lib/history.mjs'
import { workPath } from '../lib/recall.mjs'
const app = fileURLToPath(new URL('../', import.meta.url))
const work = basename(dirname(app)) === 'outputs' ? resolve(app, '../../work') : resolve('work')
function fixture(t) {
  // All routing fixtures use synthetic turns and mocked transports.
  mkdirSync(work, { recursive: true })
  const dir = mkdtempSync(join(work, 'recall-test-'))
  const db = fresh()
  db.settings.managerHostId = 'pm'
  for (const alias of ['pm', 'dev', 'dev2'])
    db.hosts.push({ id: alias, kind: 'ssh', name: alias, alias, path: '/project' })
  for (const h of db.hosts) Object.assign(h, { health: 'online', tools: ['codex', 'antigravity'] })
  const history = new HistoryStore(dir, db)
  t.after(() => {
    history.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const thread = {
    id: randomUUID(),
    tool: 'agy',
    title: 'sample',
    revision: 'a',
    path: '/work/old',
    messages: [
      { role: 'user', text: '复核橙色提示框，password=hidden1234' },
      { role: 'system', text: 'never reveal' },
      { role: 'assistant', text: '发现一处界面问题' },
    ],
  }
  const ref = history.ingest('ssh:dev', thread)
  const local = history.ingest('windows', {
    ...thread,
    tool: 'codex',
    title: 'office',
    path: 'C:\\work\\src',
    messages: [{ role: 'user', text: '另一个工作区' }],
  })
  const dest = {
    id: 'ext-34-29',
    tty: 'pts/8',
    pid: 731,
    tool: 'antigravity',
    source: 'vscode',
    hostId: 'dev',
    historyRef: ref,
    path: thread.path,
    bridgeReady: true,
  }
  const rows = [dest]
  const sent = [],
    launches = [],
    inputs = []
  const bridge = { rows: () => rows, enqueue: async (p) => sent.push(p) }
  const manager = {
    decide: async (h, data) => {
      inputs.push({ h, data })
      return { intent: data.intent, complex: false, reply: '经理汇总' }
    },
  }
  const deck = {
    launch: async (h, p) => {
      launches.push({ h, p })
      return { id: randomUUID() }
    },
  }
  const dispatch = new Dispatch({ db, history, deck, manager, bridge })
  const chat = (text, opts = {}) => dispatch.chat({ text, hostId: 'dev', tool: 'codex', ...opts })
  return { db, history, ref, thread, local, rows, dest, sent, launches, inputs, dispatch, manager, chat }
}
function auto(t, choose) {
  const f = fixture(t)
  f.db.settings.managerHostId = 'local'
  f.db.hosts[0].path = '/local'
  f.db.hosts.find((h) => h.id === 'dev').agyAlternate = true
  f.manager.decide = async (host, data) => {
    f.inputs.push({ host, data })
    return { intent: data.intent, complex: false, reply: '合成经理', target: choose?.(data) || '' }
  }
  f.say = (text) => f.dispatch.chat({ text })
  return f
}
test('chat alone routes to one original window based on project context, then follows it', async (t) => {
  const f = auto(t, (d) => d.destinations?.find((c) => c.recentUserGoal?.includes('橙色提示框'))?.id)
  await f.say('让负责橙色提示框的助手继续核对边距')
  assert.equal(f.inputs[0].host.kind, 'windows')
  assert.equal(f.sent[0].historyRef, f.ref)
  assert.doesNotMatch(JSON.stringify(f.inputs), /hidden1234|never reveal/)
  assert.doesNotMatch(f.db.messages.at(-1).text, /切换|确认|回车/)
  await f.say('让它继续检查')
  assert.equal(f.sent.length, 2)
  assert.equal(f.launches.length, 0)
  await f.say('它的进展怎么样？')
  assert.equal(f.inputs.at(-1).data.historyEvidence[0].ref, f.ref)
  assert.equal(f.sent.length, 2)
})
test('a single local manager works across Windows and remote directories and agy -a is explicit', async (t) => {
  const f = auto(t, (d) => d.destinations?.[0]?.id)
  await f.say('本机新开任务，检查菜单')
  await f.say('在 dev 上用 agy -a 新开一个任务，检查样式')
  assert.equal(f.launches[0].h.id, 'local')
  assert.equal(f.launches[1].h.id, 'dev')
  assert.equal(f.launches[1].p.agyAccount, 'alternate')
  await f.say('在 dev2 上用 agy -a 新建一个任务，检查样式')
  assert.equal(f.launches.length, 2)
  assert.equal(f.sent.length, 0)
})
test('unknown IDs, stale terminals, manager disagreement and negative instructions cannot send', async (t) => {
  const f = auto(t, () => 'H99999')
  await f.say('请检查登录页')
  await f.say('请不要派发任何任务，只要问问目前情况')
  f.dest.bridgeReady = false
  await f.say('让 ' + f.ref + ' 继续检查样式')
  assert.equal(f.sent.length + f.launches.length, 0)
})
test('HTML headings, mobile web, codec and GPU names do not pin a live or missing history', async (t) => {
  const f = auto(t, () => 'N1')
  for (const text of [
    '帮我修复 h1 和 h2 标题的间距',
    '修复 H5 页面按钮',
    '让 H5 页面按钮切换颜色',
    '帮我修复 H264 解码',
    '增加 H100 设备检测',
  ]) {
    await f.say(text)
    const request = f.inputs.at(-1)?.data
    assert.equal(request?.input, text)
    assert.equal(request.intent, 'dispatch', text)
    assert.ok(request.destinations, text)
    assert.equal(request.historyEvidence, undefined)
    assert.equal(f.sent.length, 0)
  }
  await f.say('让 ' + f.ref + ' 继续核对 H5 页面')
  assert.equal(f.sent.length, 1)
  assert.equal(f.sent[0].historyRef, f.ref)
  await f.say('让 ' + f.ref + ' 给我解释 h1 标签')
  assert.equal(f.sent.length, 2)
  await f.say('让 ' + f.ref + ' 和 T001 一起继续')
  assert.equal(f.sent.length, 2)
})
test('hypothetical, deferred and progress requests stay local even when the manager insists on dispatch', async (t) => {
  const f = auto(t)
  const decisions = []
  f.manager.decide = async (_, data) => {
    decisions.push(data)
    return { intent: 'dispatch', target: f.ref, complex: false, reply: '' }
  }
  for (const text of [
    '让 ' + f.ref + ' 继续会怎样？',
    '让 dev pts/8 继续会有什么风险？',
    '先不发，让 ' + f.ref + ' 继续前先确认',
    '等我确认后再让它继续',
    '先别发，等一下再让它继续',
    '不要修改，帮忙看看进度',
    '帮我看看这个项目最新进展',
    '能不能让它继续？',
  ]) {
    await f.say(text)
    assert.equal(f.sent.length + f.launches.length, 0, text)
  }
  assert.equal(decisions[0].historyEvidence[0].ref, f.ref)
  assert.ok(decisions.every((d) => d.intent === 'status' && !d.destinations))
  f.dest.bridgeReady = false
  await f.say('让 ' + f.ref + ' 继续会发生什么？')
  assert.equal(decisions.at(-1).historyEvidence[0].ref, f.ref)
})
test('explicit questions are delivered verbatim and ordinary implementation requests remain routable', async (t) => {
  const f = auto(t, (data) => data.destinations?.find((item) => item.id === f.ref)?.id)
  for (const text of [
    '追问 ' + f.ref + '，你现在卡在哪里？',
    '问问 ' + f.ref + '，继续会怎样？',
    '转告 dev pts/8，能否解释之前的决定？',
    '让 ' + f.ref + ' 报告目前进度',
    '让 ' + f.ref + ' 继续修复进度查询按钮',
    '让 ' + f.ref + ' 修复按钮，改完等我确认',
    '让 ' + f.ref + ' 实现发送前先确认',
    '让它继续核对页面',
  ]) {
    const before = f.sent.length
    await f.say(text)
    assert.equal(f.sent.length, before + 1, text)
    assert.equal(f.sent.at(-1).text, text)
    assert.equal(f.sent.at(-1).historyRef, f.ref)
  }
  const attached = {
    historyRef: f.ref,
    historyAction: 'original',
    originalTerminal: f.dest.id,
    originalPid: f.dest.pid,
  }
  await f.chat('能否解释当前进展？', attached)
  assert.equal(f.sent.at(-1).text, '能否解释当前进展？')
  const count = f.sent.length
  await f.chat('先不发，等我确认', attached)
  assert.equal(f.sent.length, count)
  assert.equal(f.launches.length, 0)
})
test('explicit historical handoff works without host picker and cannot change the pinned tool', async (t) => {
  const f = auto(t)
  await f.dispatch.chat({
    text: '继续核对页面',
    historyRef: f.ref,
    historyAction: 'handoff',
    tool: 'codex',
  })
  assert.equal(f.launches[0].h.id, 'dev')
  assert.equal(f.launches[0].p.path, '/work/old')
  assert.equal(f.launches[0].p.tool, 'codex')
})
test('a natural-language complex change opens a planner first even for an existing terminal', async (t) => {
  const f = auto(t, (d) => d.destinations?.find((c) => c.id === f.ref)?.id)
  await f.say('让负责橙色提示框的助手重构整个页面')
  assert.equal(f.sent.length, 0)
  assert.equal(f.db.tasks[0].status, 'planning')
  assert.equal(f.db.tasks[0].path, f.dest.path)
})
test('the same manager reads selected conversation evidence on different hosts, without dispatching', async (t) => {
  const f = fixture(t)
  await f.chat('dev pts/8 现在在做什么？')
  await f.chat(f.local + ' 的情况如何？', { hostId: 'local' })
  assert.deepEqual(
    f.inputs.map((v) => v.h.alias),
    ['Windows', 'Windows'],
  )
  const first = f.inputs[0].data.historyEvidence
  assert.equal(first.length, 1)
  assert.equal(first[0].messageCount, 2)
  assert.equal(first[0].terminal.tty, 'pts/8')
  assert.match(JSON.stringify(first), /橙色提示框/)
  assert.doesNotMatch(JSON.stringify(first), /另一个工作区|hidden1234|never reveal/)
  assert.equal(f.inputs[1].data.historyEvidence[0].origin, 'windows')
  assert.equal(f.sent.length + f.launches.length, 0)
  assert.match(f.db.messages.at(-1).text, /经理汇总/)
})
test('history lookup searches full conversations, can compare references and has an offline fallback', async (t) => {
  const f = fixture(t)
  await f.chat('搜索历史 橙色提示框')
  assert.equal(f.inputs[0].data.historyEvidence[0].ref, f.ref)
  f.manager.decide = async () => {
    throw Error('offline')
  }
  await f.chat('对比 ' + f.ref + ' 和 ' + f.local)
  assert.match(f.db.messages.at(-1).text, /另一个工作区/)
  assert.match(f.db.messages.at(-1).text, /界面问题/)
  await f.chat('新建任务', { historyRef: f.ref, historyAction: 'ask' })
  assert.equal(f.sent.length + f.launches.length, 0)
})
test('a stable reference survives incremental imports and pagination with filtering', (t) => {
  const f = fixture(t)
  const turns = Array.from({ length: 47 }, (_, i) => ({
    role: i % 2 ? 'assistant' : 'user',
    text: 'line ' + i,
  }))
  assert.equal(f.history.ingest('ssh:dev', { ...f.thread, revision: 'b', messages: turns }), f.ref)
  const page = f.history.read({ ref: f.ref, limit: 4 })
  assert.deepEqual(
    page.messages.map((x) => x.seq),
    [44, 45, 46, 47],
  )
  assert.equal(page.more, true)
  assert.equal(f.history.read({ ref: f.ref, before: 44, q: 'line 42' }).messages[0].seq, 43)
  assert.equal(f.history.search({ q: 'line 17', deep: true }).rows.length, 1)
  assert.equal(f.history.status().records, 2)
  assert.throws(() => f.history.read({ ref: 'H1 OR TRUE' }))
})
test('an AGY conversation can be handed to a separate Codex task and vice versa across hosts', async (t) => {
  const f = fixture(t)
  await f.chat('继续核对页面', { historyRef: f.ref, historyAction: 'handoff' })
  await f.chat('检查工作区', {
    historyRef: f.local,
    historyAction: 'handoff',
    hostId: 'dev2',
    tool: 'antigravity',
  })
  const [a, b] = f.launches
  assert.equal(a.h.id, 'dev')
  assert.equal(a.p.path, '/work/old')
  assert.equal(a.p.tool, 'codex')
  assert.match(a.p.prompt, /橙色提示框/)
  assert.doesNotMatch(a.p.prompt, /hidden1234|另一个工作区/)
  assert.equal(b.h.id, 'dev2')
  assert.equal(b.p.path, '/project')
  assert.equal(b.p.tool, 'antigravity')
  assert.match(b.p.prompt, /另一个工作区/)
  assert.equal(workPath(f.history.get(f.local), f.db.hosts[0]), '/mnt/c/work/src')
  assert.throws(() => workPath({ origin: 'windows', path: 'C:\\a\\..\\b' }, f.db.hosts[0]))
})
test('explicit original dispatch pins the exact foreground process, ordinary questions are read only', async (t) => {
  const f = fixture(t)
  await f.chat('派给 dev pts/8，请报告复核结论')
  assert.equal(f.sent.length, 1)
  assert.equal(f.sent[0].pid, 731)
  assert.equal(f.sent[0].historyRef, f.ref)
  await f.chat('pts/8 还在忙吗？')
  await f.chat('派给 unknown pts/8，继续检查')
  await f.chat('派给 dev2 ' + f.ref + '，继续检查')
  await f.chat('再核对一次', {
    historyRef: f.ref,
    historyAction: 'original',
    originalTerminal: f.dest.id,
    originalPid: 799,
  })
  f.rows.push({ ...f.dest, hostId: 'dev2' })
  await f.chat('追问 pts/8 当前进度')
  assert.equal(f.sent.length, 1)
  assert.equal(f.launches.length, 0)
})
test('complex changes use an independent planner with scoped evidence and never type in an old terminal', async (t) => {
  const f = fixture(t)
  await f.chat('重构页面', {
    historyRef: f.ref,
    historyAction: 'original',
    originalTerminal: f.dest.id,
    originalPid: f.dest.pid,
  })
  assert.equal(f.sent.length, 0)
  assert.equal(f.launches.length, 1)
  assert.equal(f.db.tasks[0].status, 'planning')
  assert.match(f.launches[0].p.prompt, /橙色提示框/)
})
test('unreadable histories and manager conversations cannot become handoffs', async (t) => {
  const f = fixture(t)
  for (const change of [{ messages: [] }, { source: 'manager' }]) {
    const ref = f.history.ingest('ssh:dev', { ...f.thread, ...change, id: randomUUID() })
    await f.chat('交接', { historyRef: ref, historyAction: 'handoff' })
  }
  assert.equal(f.sent.length + f.launches.length, 0)
})

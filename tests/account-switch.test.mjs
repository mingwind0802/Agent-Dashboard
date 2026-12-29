import test from 'node:test'
import assert from 'node:assert/strict'
import { parseAccountSwitch } from '../lib/account-switch.mjs'
import { LocalManager, defaultManager } from '../lib/local-manager.mjs'
import { Dispatch, fresh } from '../lib/dispatch.mjs'

function setup() {
  const db = fresh()
  const host = {
    id: 'a',
    alias: 'dev',
    kind: 'ssh',
    name: 'dev',
    tools: ['antigravity'],
    health: 'online',
    agyAlternate: true,
    path: '/repo',
  }
  db.hosts = [host]
  db.settings = {
    managerHostId: 'local',
    manager: { ...defaultManager },
    approval: true,
    planTool: 'codex',
  }
  const row = {
    ref: 'H34',
    origin: 'ssh:dev',
    tool: 'agy',
    profile: 'antigravity-cli',
    uuid: '1915312a-0032-4444-bf43-091313315126',
    count: 5,
    path: '/repo',
  }
  let locked = true,
    rejectQuota = false,
    last
  const sends = [],
    starts = [],
    resumes = [],
    inputs = []
  const manager = new LocalManager({ home: process.cwd() })
  manager.account = async () => true
  manager.refreshModels = () => {}
  manager.decide = async (_, data) => {
    inputs.push(data)
    if (rejectQuota) throw Error('本机 AGY 当前额度不足或请求受限。')
    return { intent: data.intent, reply: '已核对', complex: false, target: data.destinations?.[0]?.id }
  }
  const deck = {
    async resumeAgy(h, p) {
      resumes.push(p)
      if (locked) throw Object.assign(Error(), { code: 'AGY_ACTIVE' })
      last = {
        ...p,
        pinnedConversationId: p.conversationId,
        id: 'ad-' + resumes.length,
        tool: 'antigravity',
        status: 'idle',
      }
      return last
    },
    async show() {
      return last
    },
    async output() {
      return 'ok'
    },
    async send(h, id, message) {
      sends.push({ id, message })
      return { send_id: 'test', session_id: id, state: 'landed' }
    },
    async launch(h, p) {
      starts.push(p)
      return { ...p, id: 'new' }
    },
  }
  const history = { get: () => row, context: () => ({ ref: row.ref, messageCount: 5, excerpts: [] }) }
  const engine = new Dispatch({ db, deck, manager, history })
  return {
    db,
    manager,
    deck,
    engine,
    row,
    host,
    sends,
    resumes,
    inputs,
    starts,
    say: (text) => engine.chat({ text }),
    unlock: () => (locked = false),
    quota: (v) => (rejectQuota = v),
    last: () => last,
  }
}
test('only complete, affirmative account commands are controls', () => {
  for (const text of [
    '经理换号吗？',
    '不要换号',
    '假如H34切到备用号',
    '“H34 换到备用号”',
    'H34 切换备用号并执行测试',
    'H34 H56 换到备用号',
  ])
    assert.ok(!['manager', 'worker'].includes(parseAccountSwitch(text)?.kind))
  assert.deepEqual(parseAccountSwitch('把 H34 切到 agy -a'), {
    kind: 'worker',
    ref: 'H34',
    account: 'alternate',
  })
  assert.deepEqual(parseAccountSwitch('让它换回主号', 'H34'), {
    kind: 'worker',
    ref: 'H34',
    account: 'default',
  })
})
test('local change bypasses exhausted model and preserves conversation, choices and work', async () => {
  const f = setup()
  f.db.lastThread = 'H34'
  f.db.messages.push({ role: 'user', text: '记住页面间距' })
  await f.say('经理换号')
  assert.equal(f.db.settings.manager.account, 'alternate')
  assert.equal(f.db.settings.manager.model, defaultManager.model)
  assert.equal(f.db.settings.approval, true)
  assert.equal(f.inputs.length + f.resumes.length + f.starts.length, 0)
  assert.equal(f.db.lastThread, 'H34')
  await f.say('现在谁需要我处理？')
  assert.equal(f.inputs[0].lastConversation, 'H34')
  assert.equal(f.inputs[0].previous[0].text, '记住页面间距')
  await assert.rejects(f.manager.change({ ...defaultManager }, defaultManager), /刷新/)
  f.manager.account = async () => false
  await f.say('经理换号')
  assert.equal(f.manager.config.account, 'alternate')
  assert.match(f.db.messages.at(-1).text, /登录/)
})
test('quota retry is explicit, limited to unassigned decisions and consumed once', async () => {
  const f = setup()
  f.quota(true)
  await f.say('新建一个任务检查主页')
  assert.match(f.db.messages.at(-1).text, /换号重试/)
  assert.equal(f.starts.length, 0)
  f.quota(false)
  await f.say('经理换号重试')
  assert.equal(f.manager.config.account, 'alternate')
  assert.equal(f.starts.length, 1)
  assert.equal(f.inputs[1].input, f.inputs[0].input)
  await f.say('经理换号重试')
  assert.equal(f.starts.length, 1)
  assert.equal(f.manager.config.account, 'alternate')
})
test('worker waits for release, then binds to the same AGY conversation, not a repeated task', async () => {
  const f = setup()
  await f.say('H34 换到备用号')
  assert.equal(f.engine.swaps.size, 1)
  assert.equal(f.db.tasks.length, 0)
  assert.match(f.db.messages.at(-1).text, /exit/)
  f.unlock()
  await f.engine.tick()
  assert.equal(f.engine.swaps.size, 0)
  assert.equal(f.db.tasks.length, 1)
  assert.equal(f.db.lastThread, 'H34')
  assert.equal(f.manager.config.account, 'default')
  assert.equal(f.resumes[1].conversationId, f.row.uuid)
  assert.equal(f.resumes[1].agyAccount, 'alternate')
  assert.equal(f.resumes[1].prompt, undefined)
  assert.equal(f.sends.length + f.starts.length, 0)
  await f.say('让它继续核对结果')
  assert.equal(f.sends.length, 1, f.db.messages.at(-1).text)
  assert.equal(f.sends[0].id, 'ad-2')
  assert.equal(f.starts.length, 0)
})
test('implicit recovery targets the prior conversation or asks for one, never switches the manager', async () => {
  const f = setup()
  await f.say('用备用号恢复原会话')
  assert.match(f.db.messages.at(-1).text, /会话编号/)
  f.db.lastThread = 'H34'
  f.row.path = '/repo/client/src'
  f.db.hosts.push({ ...f.host, id: 'nested', path: '/repo/client' })
  f.unlock()
  await f.say('用备用号恢复原会话')
  assert.equal(f.db.tasks[0].hostId, 'nested')
  assert.equal(f.db.tasks[0].agyAccount, 'alternate')
  assert.equal(f.manager.config.account, 'default')
})

test('resuming after delivery preserves prior acceptance and captures a new baseline on followup', async () => {
  const f = setup()
  f.unlock()
  await f.say('H34 换到备用号')
  const [first] = f.db.tasks
  Object.assign(first, { status: 'done', linked: false, acceptedAt: 'before', audit: { base: 'old' } })
  await f.say('H34 换回主号')
  const [next] = f.db.tasks
  assert.notEqual(next, first)
  assert.equal(first.acceptedAt, 'before')
  assert.equal(next.acceptedAt, undefined)
  f.engine.flow = { captureBaseline: async () => 'new' }
  await f.engine.follow(next, '核对新改动')
  assert.equal(next.audit.base, 'new')
  assert.equal(first.audit.base, 'old')
})

test('a mismatched process cannot receive a followup', async () => {
  const f = setup()
  f.unlock()
  await f.say('H34 换到备用号')
  f.last().conversationId = 'unrelated'
  await f.say('让 H34 继续核对结果')
  assert.equal(f.sends.length + f.starts.length, 0)
})
test('cancel, stale ids, unsupported hosts and uncertain post-launch results stop without replay', async () => {
  for (const reason of ['cancel', 'uuid', 'offline', 'error', 'expired']) {
    const f = setup()
    await f.say('H34 换到备用号')
    f.unlock()
    if (reason === 'cancel') await f.say('取消 H34 换号')
    if (reason === 'uuid') f.row.uuid = '22222222-3333-4455-a113-071710312312'
    if (reason === 'expired') f.engine.swaps.get('H34').expires = 0
    if (reason === 'offline') f.host.health = 'offline'
    let attempts = 0
    if (reason === 'error')
      f.deck.resumeAgy = async () => {
        attempts++
        throw Object.assign(Error(), { code: 'AGY_RESUME_UNVERIFIED' })
      }
    await f.engine.tick()
    await f.engine.tick()
    assert.equal(f.engine.swaps.size, 0)
    assert.equal(f.db.tasks.length + f.starts.length + f.sends.length, 0)
    assert.equal(attempts, reason === 'error' ? 1 : 0)
  }
})
test('a delayed resume cannot take over a newer conversation', async () => {
  const f = setup()
  await f.say('H34 换到备用号')
  f.engine.notify('查看 H22 的进展', null, 'user')
  f.db.lastThread = 'H22'
  f.unlock()
  await f.engine.tick()
  assert.equal(f.db.lastThread, 'H22')
  await f.say('追问 H34：进度如何？')
  assert.equal(f.sends.length, 1, f.db.messages.at(-1).text)
  assert.equal(f.db.lastThread, 'H34')
})
test('conflicting addresses and dropped account wrappers cannot reach the recovered AGY', async () => {
  for (const msg of ['让 H34 继续核对 PID 222', '继续让 pts/8 修复首页', '让它继续核查']) {
    const f = setup()
    f.unlock()
    await f.say('H34 换到备用号')
    if (msg.startsWith('让它')) delete f.last().pinnedConversationId
    await f.say(msg)
    assert.equal(f.sends.length + f.starts.length, 0)
  }
})
test('planning for a resumed task retains the explicitly chosen secondary worker', async () => {
  const f = setup()
  f.unlock()
  await f.say('H34 换到备用号')
  await f.say('让它继续重构登录页')
  assert.equal(f.starts.length, 1, f.db.messages.at(-1).text)
  assert.equal(f.starts[0].agyAccount, 'alternate')
  assert.match(f.starts[0].prompt, /H34/)
  assert.equal(f.sends.length, 0)
})

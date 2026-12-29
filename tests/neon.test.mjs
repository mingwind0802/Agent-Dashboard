import test from 'node:test'
import assert from 'node:assert/strict'
import { PassThrough } from 'node:stream'
import { EventEmitter } from 'node:events'
import { NeonManager, parseDecision, model } from '../lib/neon.mjs'
import { Dispatch, fresh } from '../lib/dispatch.mjs'
import { Fleet, matchingTerminals } from '../lib/fleet.mjs'
import { route } from '../lib/manager.mjs'

const h = {
  kind: 'ssh',
  alias: 'dev-a',
  id: 'remote',
  name: '开发机',
  path: '/srv/project',
  tools: ['codex', 'antigravity'],
  health: 'online',
}
const one = {
  id: 'ext-2-92',
  pid: 12,
  tool: 'codex',
  command: 'codex',
  tty: 'pts/0',
  source: 'vscode',
  path: '/srv/demo',
  hostId: h.id,
  status: 'running',
}
const two = { ...one, id: 'ext-3-345', pid: 13, tool: 'antigravity', command: 'agy', path: '/srv/other' }
const onlyStatus = { intent: 'status', reply: '没看到已完成的证据', complex: false }
function stream(change = {}, bad = false, sideResponse) {
  const sent = [],
    calls = []
  const manager = new NeonManager({
    side: sideResponse !== undefined,
    launch: (exe, args, opts) => {
      const child = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(),
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        kill() {},
      })
      calls.push({ exe, args, opts })
      const push = (ev) => child.stdout.write(JSON.stringify(ev) + '\n')
      queueMicrotask(() =>
        push({
          event: 'init',
          conversation_id: 'manager-1',
          init: {
            model,
            agent: 'dispatch-manager',
            permission_mode: 'strict',
            cwd: opts.cwd,
            ...change,
          },
        }),
      )
      child.stdin.on('data', (body) => {
        sent.push(JSON.parse(body))
        if (bad)
          return push({
            event: 'step_update',
            step_update: { conversation_id: 'manager-1', step_type: 'tool', tool_name: 'run_command' },
          })
        push({
          event: 'result',
          result: {
            conversation_id: 'manager-1',
            status: 'SUCCESS',
            num_turns: sent.length,
            response: JSON.stringify(sideResponse ?? onlyStatus),
          },
        })
      })
      return child
    },
  })
  return { sent, calls, manager }
}
test('the AGY router cannot interpret naming output as a dispatch', () => {
  assert.throws(() => parseDecision(JSON.stringify({ items: [] })))
})
function failingHandshake(stderr) {
  const children = []
  const manager = new NeonManager({
    launch() {
      const child = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(),
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        kill() {},
      })
      children.push(child)
      queueMicrotask(() => {
        child.stdin.emit('error', Error('EPIPE'))
        child.stderr.write(stderr)
        child.emit('close', 1)
      })
      return child
    },
  })
  return { manager, children }
}
test('AGY reports quota trouble even when the input pipe closes before the CLI diagnostic', async () => {
  for (const message of ['capacity unavailable', 'exhausted', 'login required']) {
    const { manager, children } = failingHandshake(message)
    const decision = await route('修复按钮', { hosts: [h] }, { neon: (data) => manager.decide(h, data) })
    assert.equal(decision.intent, 'clarify')
    assert.equal(decision.quota, message !== 'login required')
    assert.match(decision.reply, decision.quota ? /额度不足/ : /登录/)
    assert.equal(children.length, 1)
  }
})
test('closing AGY during handshake backoff cancels the retry before another process can start', async () => {
  const { manager, children } = failingHandshake('network timeout')
  const pending = manager.decide(h, {})
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(manager.session, null)
  manager.close()
  await assert.rejects(pending, /关闭/)
  assert.equal(children.length, 1)
})
test('AGY side chat has a separate read-only policy and returns only plain answers', async () => {
  const data = {
    source: { text: '等待授权', question: '检查了吗？' },
    prior: [{ role: 'user', text: '为什么？' }],
    question: '你刚才看到了哪些证据？',
  }
  const answer = '原回复只说等待授权。\n它没有给出检查结果。'
  const { manager, sent, calls } = stream({}, false, { answer })
  try {
    assert.equal(await manager.decide(h, data), answer)
    const { args, opts } = calls[0]
    assert.match(opts.cwd, /manager-side-v1$/)
    assert.ok(args.includes('dispatch-manager') && args.includes('--no-server'))
    assert.match(args.at(-1), /"toolPermission":"strict"/)
    assert.doesNotMatch(args.join(' '), /等待授权|哪些证据/)
    assert.ok(sent[0].message.content.startsWith('{"contextType":"dashboard-reply-v1",'))
    const { contextType, responseFormat, ...payload } = JSON.parse(sent[0].message.content)
    assert.equal(contextType, 'dashboard-reply-v1')
    assert.deepEqual(Object.keys(responseFormat), ['answer'])
    assert.deepEqual(payload, data)
    assert.throws(() => parseDecision(JSON.stringify({ answer })))
  } finally {
    manager.close()
  }
})
test('AGY side chat rejects tool calls, commands, decisions, and malformed answers', async () => {
  const answer = '只读说明'
  for (const response of [
    onlyStatus,
    { answer, command: 'echo' },
    { answer, intent: 'dispatch' },
    { answer: JSON.stringify(onlyStatus) },
    { answer: JSON.stringify([{ command: '命令' }]) },
    { answer: 'echo hello' },
    { answer: '   ' },
    { answer: { text: answer } },
    { answer: '字'.repeat(6001) },
  ]) {
    const { manager } = stream({}, false, response)
    await assert.rejects(manager.decide(h, {}), /侧聊/)
    assert.equal(manager.session, null)
  }
  const tool = stream({}, true, { answer })
  await assert.rejects(tool.manager.decide(h, {}), /异常步骤/)
  const mismatch = stream({ permission_mode: 'permissive' }, false, { answer })
  await assert.rejects(mismatch.manager.decide(h, {}), /权限/)
  assert.equal(mismatch.sent.length, 0)
})
test('Neon uses a single stream, never places user input in the command and requires pinned High', async () => {
  const { manager, sent, calls } = stream()
  try {
    for (const input of ['临时测试1', '临时测试2'])
      assert.deepEqual(await manager.decide(h, { input }), onlyStatus)
    assert.equal(calls.length, 1)
    assert.equal(sent.length, 2)
    assert.ok(calls[0].args.join(' ').includes('--model gemini-4-neon-high --effort high'))
    assert.ok(calls[0].exe.endsWith('agy.exe'))
    assert.ok(!calls[0].args.join(' ').includes('ssh.exe'))
    assert.ok(!calls[0].args.at(-1).includes('临时测试'))
    assert.equal(manager.status.ok, true)
  } finally {
    manager.close()
  }
})
test('Neon rejects role, model and permission mismatch before sending data', async () => {
  for (const change of [{ model: 'other' }, { agent: 'other' }, { permission_mode: 'always-proceed' }]) {
    const { manager, sent } = stream(change)
    await assert.rejects(manager.decide(h, { input: '请汇报' }))
    assert.equal(sent.length, 0)
    assert.equal(manager.status.ok, false)
  }
})
test('manager cannot supply commands, choose a host, approve a plan or run tool steps', async () => {
  for (const change of [{ intent: 'confirm' }, { hostId: 'other' }, { command: 'echo' }, { complex: 'no' }])
    assert.throws(() => parseDecision(JSON.stringify({ ...onlyStatus, ...change })))
  const { manager, sent } = stream({}, true)
  await assert.rejects(manager.decide(h, { input: '测试' }), /异常步骤/)
  assert.equal(sent.length, 1)
})
test('remote project identity is verified at dispatch, stale terminals cannot become work targets', async () => {
  let connected = true
  const fleet = new Fleet(
    { hosts: [h], terminalNotes: { 'dev-a/ext-2-92': '训练监控' } },
    {
      list: async () => {
        if (!connected) throw Error('offline')
        return [one, two]
      },
    },
  )
  await fleet.poll()
  assert.equal(fleet.rows.length, 2)
  const ctx = { hosts: [h], terminals: fleet.rows }
  assert.equal(matchingTerminals('查看训练监控的终端', ctx)[0].pid, 12)
  assert.equal(matchingTerminals('dev-a 的 codex 和 agy 终端', ctx).length, 2)
  assert.equal(matchingTerminals('查看 dev-a pts/0（PID 13） 的进展', ctx).length, 1)
  assert.equal(await fleet.directory(h, one.id, one.path), one.path)
  await assert.rejects(fleet.directory(h, one.id, two.path))
  connected = false
  await assert.rejects(fleet.directory(h, one.id, one.path))
  assert.ok(fleet.rows.every((r) => r.stale))
})
test('manager only answers for the selected terminal and does not create a task', async () => {
  const db = fresh(),
    requests = []
  db.hosts.push(h)
  db.settings.managerHostId = h.id
  const manager = {
    decide: async (host, data) => {
      requests.push({ host, data })
      return onlyStatus
    },
  }
  const app = new Dispatch({ db, fleet: { rows: [one, two] }, manager, deck: {} })
  await app.chat({ text: '查看 dev-a pts/0（PID 13） 的进展', hostId: h.id })
  assert.equal(requests[0].host.kind, 'windows')
  assert.equal(requests[0].data.terminals.length, 1)
  assert.equal(requests[0].data.terminals[0].pid, 13)
  assert.ok(!JSON.stringify(requests).includes('/srv/other'))
  assert.equal(db.tasks.length, 0)
  assert.match(db.messages.at(-1).text, /没看到已完成的证据/)
  assert.match(db.messages.at(-1).text, /PID 13/)
  assert.doesNotMatch(db.messages.at(-1).text, /PID 12/)
})
test('failed Neon cannot silently dispatch, and successful work uses a new session in the selected directory', async () => {
  const db = fresh(),
    calls = []
  db.hosts.push(h)
  db.settings.managerHostId = h.id
  const manager = {
    decide: async () => {
      throw Error('测试离线')
    },
  }
  const deck = {
    launch: async (host, p) => {
      calls.push(p)
      return { id: 'fresh-session', path: p.path, tool: p.tool }
    },
  }
  const app = new Dispatch({ db, manager, deck, fleet: new Fleet(db, { list: async () => [one] }) })
  const p = {
    hostId: h.id,
    text: '修复页面显示',
    terminalId: one.id,
    terminalPath: one.path,
    tool: 'codex',
  }
  await app.chat(p)
  assert.equal(calls.length, 0)
  assert.equal(db.tasks.length, 0)
  manager.decide = async () => ({ intent: 'dispatch', complex: true, reply: '' })
  await app.chat(p)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].path, one.path)
  assert.equal(db.tasks[0].status, 'planning')
  assert.equal(db.tasks[0].stages[0].id, 'fresh-session')
})

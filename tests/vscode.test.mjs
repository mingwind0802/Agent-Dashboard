import test from 'node:test'
import assert from 'node:assert/strict'
import C from '../vscode/core.cjs'
import { bridge } from '../vscode/extension.cjs'
import { sign, verify } from '../vscode/transport.cjs'
import { setImmediate } from 'node:timers/promises'

const cid = '00000000-1111-2222-3333-444444444444'
const other = '50000000-1111-2222-3333-444444444444'
const uri = { scheme: 'vscode-remote', authority: 'ssh-remote+dev-a', path: '/work/test' }
const execution = (value) => ({ commandLine: { isTrusted: true, confidence: 2, value } })
test('official remote authority, encoded aliases, local workspaces and trust boundaries', () => {
  assert.equal(C.authority(uri), 'dev-a')
  const hex = Buffer.from(JSON.stringify({ hostName: 'dev-a' })).toString('hex')
  assert.equal(C.authority({ ...uri, authority: 'ssh-remote%2B' + hex }), 'dev-a')
  assert.equal(C.authority({ ...uri, authority: 'ssh-remote+dev;echo' }), '')
  assert.equal(C.authority({ ...uri, authority: 'wsl+Ubuntu' }), 'Ubuntu')
  assert.equal(C.authority({ ...uri, scheme: 'file' }), 'local')
  const env = { remoteName: 'ssh-remote' },
    workspace = { isTrusted: true, workspaceFolders: [{ uri }] }
  assert.equal(C.environment({ env, workspace }).alias, 'dev-a')
  workspace.workspaceFolders.push({ uri: { ...uri, authority: 'ssh-remote+dev-b' } })
  assert.equal(C.environment({ env, workspace }), undefined)
  workspace.isTrusted = false
  assert.equal(C.environment({ env: {}, workspace }), undefined)
})
test('no shell credentials, command text, or unlabelled output are captured', () => {
  const parse = (value) => C.invocation(execution(value).commandLine)
  assert.equal(parse('agy -a').tool, 'antigravity')
  assert.equal(parse('agy -a --resume ' + cid).conversationId, cid)
  assert.equal(parse('agy -a login'), undefined)
  assert.equal(parse('agy -a; echo'), undefined)
  for (const cmd of [
    'echo private',
    'codex login',
    'agy --print sensitive',
    'agy -r ' + cid + ';echo hi',
    'opencode auth login',
  ])
    assert.equal(parse(cmd), undefined)
  assert.equal(C.invocation({ value: 'codex resume ' + cid, isTrusted: false, confidence: 2 }), undefined)
  assert.equal(parse('codex resume ' + cid).conversationId, cid)
  assert.equal(parse('agy --conversation=' + cid).conversationId, cid)
  assert.equal(parse('opencode -s ses_abc123456').resumed, true)
  assert.equal(C.evidence('random text ' + cid, 'codex'), '')
  assert.equal(C.evidence('Session ID: ' + cid, 'codex'), cid)
  assert.equal(C.evidence('Session ID: abc', 'codex'), '')
  assert.equal(
    C.terminalInfo({ term: { name: 'bash — unrelated details' } }, true, '/work').title,
    undefined,
  )
  assert.equal(C.safeText('test\n\nmessage'), 'test  message'.replace('  ', ' '))
  assert.equal(C.safeText('\x1b[2Jtext'), '')
})
test('only a verified response signed for the exact request can authorize delivery', () => {
  const key = '1'.repeat(64)
  const signature = sign(key, 'poll\n1111111111111\n{}')
  const body = '{"ok":true}',
    proof = sign(key, signature + '\n' + body)
  assert.ok(verify(key, signature, body, proof))
  assert.equal(verify(key, signature, body + ' ', proof), false)
  assert.equal(verify(key, 'wrong request', body, proof), false)
  assert.equal(verify(key, signature, body, undefined), false)
})

function setup(t, opts = {}) {
  const events = [],
    sent = [],
    dialogs = []
  const term = {
    name: 'bash',
    processId: Promise.resolve(42),
    creationOptions: opts.pty ? { pty: {} } : {},
    show: () => dialogs.push('show'),
    sendText: (text, submit) => sent.push({ text, submit }),
  }
  const win = {
    activeTerminal: term,
    state: { focused: !!opts.focused },
    terminals: [term],
    createStatusBarItem: () => ({ show() {}, hide() {}, dispose() {} }),
    showInformationMessage: async () => dialogs.push('info'),
    showInputBox: async () => (dialogs.push('input'), cid),
    showWarningMessage: async () => (dialogs.push('warn'), '确认关联'),
  }
  const vscode = {
    window: win,
    StatusBarAlignment: { Right: 2 },
    env: { remoteName: 'ssh-remote' },
    workspace: { isTrusted: true, workspaceFolders: [{ uri }] },
  }
  const jobId = C.id()
  const fake = async (op, payload) => {
    events.push({ op, payload })
    if (op === 'poll') {
      if (opts.failPoll) throw Error('heartbeat lost')
      const slot = payload.terminals[0]
      const result = { ok: true, protocol: opts.protocol ?? C.protocol, targets: [], jobs: [] }
      if (!slot) return result
      const target = {
        protocol: C.protocol,
        hostKind: 'ssh',
        alias: payload.alias,
        windowId: payload.windowId,
        leaderPid: 42,
        terminalId: slot.terminalId,
        tool: 'codex',
        activePid: 222,
        conversationId: cid,
        verified: true,
        binding: 'codex-rollout',
        historyRef: 'H1',
        ...opts.target,
      }
      const job = { ...target, jobId, text: '核对页面状态', ...opts.job }
      return { ...result, targets: [target], jobs: opts.noJob ? [] : [job] }
    }
    if (op === 'check') {
      await opts.onCheck?.({ win, term, instance, phase: payload.phase })
      return { ...payload, ok: true, issued: Date.now(), ...opts.check }
    }
    return { ok: true }
  }
  const instance = bridge(vscode, fake, async (ms) => {
    assert.ok(ms >= 250)
    opts.onSettle?.({ win, term, instance })
  })
  t.after(() => instance.dispose())
  return {
    events,
    sent,
    dialogs,
    term,
    instance,
    win,
    async sync() {
      await instance.sync()
      await setImmediate()
    },
  }
}
test('an existing bash-labelled CLI receives one background submission, without focus or dialogs', async (t) => {
  const f = setup(t)
  await f.sync()
  await f.sync()
  assert.equal(f.events[0].payload.terminals[0].leaderPid, 42)
  assert.equal(f.events[0].payload.protocol, C.protocol)
  assert.equal(f.events[0].payload.hostKind, 'ssh')
  assert.deepEqual(f.sent, [
    { text: '# 项目经理转交 核对页面状态', submit: false },
    { text: '', submit: true },
  ])
  assert.deepEqual(f.dialogs, [])
  assert.deepEqual(
    f.events.filter((e) => e.op === 'check').map((e) => e.payload.phase),
    ['write', 'commit'],
  )
  assert.equal(f.events.at(-1).payload.state, 'submitted')
})
test('another active terminal is never focused or sent anything', async (t) => {
  const f = setup(t, { focused: true })
  f.win.activeTerminal = {}
  f.instance.begin({ terminal: f.term, execution: execution('codex resume ' + cid) })
  await f.sync()
  assert.equal(f.events[0].payload.terminals[0].conversationId, cid)
  assert.equal(f.sent.length, 2)
  assert.deepEqual(f.dialogs, [])
})
test('old protocol, stale approvals, invalid process, manual association and user activity are rejected', async (t) => {
  for (const opts of [
    { focused: true },
    { protocol: 3 },
    { pty: true },
    { job: { leaderPid: 999 } },
    { target: { tool: 'shell' } },
    { job: { conversationId: other } },
    { target: { verified: false } },
    { target: { binding: 'agy-presence' } },
    { target: { historyRef: undefined } },
    { target: { alias: 'elsewhere' } },
    { job: { hostKind: 'wsl' } },
    { job: { text: '危险\x1b[B文字' } },
    { job: { text: 'a\nb' } },
    { job: { text: 'x;echo test' } },
    { check: { activePid: 333 } },
    { check: { conversationId: other } },
    { check: { issued: Date.now() - 3000 } },
    { check: { ok: false } },
    { check: { phase: 'commit' } },
    {
      onCheck: ({ win }) => {
        win.state.focused = true
      },
    },
    { onCheck: ({ term, instance }) => instance.retire(term) },
  ]) {
    const f = setup(t, opts)
    await f.sync()
    assert.deepEqual(f.sent, [])
    assert.deepEqual(f.dialogs, [])
    f.instance.dispose()
  }
})
test('changes after text prevent an unverified Enter, even when focus was only transient', async (t) => {
  for (const opts of [
    { onSettle: ({ instance, term }) => instance.end({ terminal: term }) },
    {
      onSettle: ({ win, instance }) => {
        win.state.focused = true
        instance.interaction()
        win.state.focused = false
      },
    },
    {
      onSettle: ({ term }) => {
        term.processId = Promise.resolve(45)
      },
    },
    {
      onCheck: ({ win, phase }) => {
        if (phase === 'commit') win.state.focused = true
      },
    },
  ]) {
    const f = setup(t, opts)
    await f.sync()
    assert.deepEqual(f.sent, [{ text: '# 项目经理转交 核对页面状态', submit: false }])
    assert.equal(f.events.at(-1).payload.state, 'partial')
    f.instance.dispose()
  }
})
test('a missed heartbeat cannot cancel a fresh grant or override conflicting terminal evidence', async (t) => {
  for (const change of ['offline', 'missingPid', 'newPid', 'newTarget']) {
    const pending = Promise.withResolvers()
    const opts = { onCheck: ({ phase }) => phase === 'commit' ? pending.promise : undefined }
    const f = setup(t, opts)
    await f.sync()
    assert.equal(f.sent.length, 1)
    if (change === 'offline') opts.failPoll = true
    if (change === 'missingPid') f.term.processId = Promise.resolve(undefined)
    if (change === 'newTarget') opts.target = { conversationId: other }
    await f.sync()
    if (change === 'missingPid') f.term.processId = Promise.resolve(42)
    if (change === 'newPid') f.term.processId = Promise.resolve(99)
    pending.resolve()
    await setImmediate()
    const interrupted = change.startsWith('new')
    assert.equal(f.sent.length, interrupted ? 1 : 2, change)
    assert.deepEqual(f.events.filter((e) => e.op === 'ack').map((e) => e.payload.state),
      [interrupted ? 'partial' : 'submitted'])
    f.instance.dispose()
  }
})

test('explicit read-only binding never inserts a message', async (t) => {
  const f = setup(t, { noJob: true, target: { conversationId: undefined, verified: false } })
  await f.instance.bind()
  const bind = f.events.find((e) => e.op === 'bind')
  assert.equal(bind.payload.conversationId, cid)
  assert.equal(bind.payload.activePid, 222)
  assert.equal(bind.payload.protocol, C.protocol)
  assert.equal(f.sent.length, 0)
})

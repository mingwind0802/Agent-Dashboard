import test from 'node:test'
import assert from 'node:assert/strict'
import { Deck, sshAliases } from '../lib/deck.mjs'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const wsl = { kind: 'wsl' }
const ssh = { kind: 'ssh', alias: 'dev-cluster' }
const record = { id: '8ab5c3e1', path: '/srv/demo', title: '调试', tool: 'codex', status: 'waiting' }
const binary = 'C:\\Program Files\\Deck\\agent-deck'

function fixture(...replies) {
  const calls = []
  const run = async (file, argv, options) => {
    calls.push({ file, argv, ...options })
    const value = replies.shift()
    if (value instanceof Error) throw value
    const stdout = typeof value === 'string' ? value : JSON.stringify(value)
    return { stdout: 'login banner\r\n__DECK_DISPATCH_RESULT__\r\n' + stdout }
  }
  return { calls, deck: new Deck({ binary, run }) }
}

test('WSL: Ubuntu login, bundled Linux binary, version and installed CLIs', async () => {
  const { calls, deck } = fixture('tool:codex\ntool:agy\ntool:opencode\n{"version":"1.16.48"}')
  assert.deepEqual(await deck.probe(wsl), {
    version: '1.16.48',
    tools: ['codex', 'antigravity', 'opencode'],
  })
  const { file, argv } = calls[0]
  assert.match(file, /wsl\.exe$/)
  assert.deepEqual(argv.slice(0, 5), ['-d', 'Ubuntu', '--exec', 'bash', '-lc'])
  assert.match(argv[5], /wslpath -u/)
  assert.match(argv[5], /AGENTDECK_SKIP_UPDATE_CHECK=1/)
  assert.deepEqual(argv.slice(-3), [binary, 'version', '--json'])
})

test('SSH list excludes archives; shows and output must match full ID', async () => {
  const { deck, calls } = fixture(
    [record, { ...record, archived: true }],
    record,
    { session_id: record.id, content: '\x1b[32m已完成\x1b[0m\r\n' },
    { ...record, id: '8ab5' },
    { session_id: 'unrelated', content: 'other' },
  )
  assert.deepEqual(await deck.list(ssh), [record])
  assert.deepEqual(await deck.show(ssh, record.id), record)
  assert.equal(await deck.output(ssh, record.id, { pane: true }), '已完成\n')
  await assert.rejects(deck.show(ssh, record.id), /ID 不匹配/)
  await assert.rejects(deck.output(ssh, record.id), /核对/)
  assert.match(calls[0].file, /ssh\.exe$/)
  assert.ok(calls[0].argv.includes('BatchMode=yes'))
  assert.ok(calls[0].argv.includes('StrictHostKeyChecking=yes'))
  assert.equal(calls[0].argv.at(-2), ssh.alias)
  assert.match(calls[2].argv.at(-1), /'--pane'/)
})

test('messages go over stdin; titles and paths are separate shell arguments', async () => {
  const { deck, calls } = fixture(
    { id: 'job1', status: 'starting', message_delivery: 'unverified' },
    record,
  )
  const prompt = '请只分析，先给计划\n$HOME ; --yolo'
  const title = "前端's preview"
  const path = "/opt/A B/it's/$HOME"
  const result = await deck.launch(ssh, { path, title, tool: 'agy', prompt })
  assert.equal(result.tool, 'antigravity')
  assert.equal(result.messageConfirmed, false)
  const command = calls[0].argv.at(-1)
  assert.ok(command.includes("'--title=前端'\\''s preview'"))
  assert.ok(command.includes("'/opt/A B/it'\\''s/$HOME'"))
  assert.ok(command.includes("'--message-file' '-'"))
  assert.equal(calls[0].input, prompt)
  assert.ok(!command.includes(prompt))
  await deck.launch(wsl, { path, title, tool: 'codex', prompt })
  assert.ok(calls[1].argv.includes(path))
  assert.ok(calls[1].argv.includes('--title=' + title))
  assert.equal(calls[1].input, prompt)
})

test('alternate AGY capability requires the launcher, native tool and verified Deck release', async () => {
  const marker = 'capability:agy-alternate\n'
  const { deck } = fixture(
    'tool:agy\n' + marker + '{"version":"1.16.48"}',
    'tool:agy\n' + marker + '{"version":"1.16.20"}',
    marker + '{"version":"1.16.48"}',
    'tool:agy\n{"version":"1.16.48"}',
  )
  assert.deepEqual(await deck.probe(ssh), {
    version: '1.16.48',
    tools: ['antigravity'],
    agyAlternate: true,
  })
  for (let i = 0; i < 3; i++) assert.equal((await deck.probe(ssh)).agyAlternate, undefined)
})

test('alternate AGY pins the wrapper and its first flag, default tasks keep their native argv', async () => {
  const wrapper = 'unset ANTIGRAVITY_DATA_DIR AGY_LAUNCHER_HOME; exec "$HOME/.local/bin/agy" -a --no-server'
  const { deck, calls } = fixture(
    { ...record, tool: 'antigravity', wrapper },
    { ...record, tool: 'agy', wrapper },
    { ...record, tool: 'antigravity' },
  )
  const request = {
    tool: 'agy',
    title: "a' $(untrusted)",
    path: "/example/it's here",
    prompt: 'do not execute $(echo PROMPT_SECRET)\n--wrapper',
    agyAccount: 'alternate',
  }
  const launch = await deck.launch(ssh, request)
  assert.equal(launch.agyAccount, 'alternate')
  assert.equal(launch.tool, 'antigravity')
  const command = calls[0].argv.at(-1)
  assert.ok(command.includes("'-c' 'antigravity' '--wrapper' '" + wrapper + "'"))
  assert.ok(command.includes("'--title=a'\\'' $(untrusted)'"))
  assert.ok(!command.includes('PROMPT_SECRET'))
  assert.equal(calls[0].input, request.prompt)
  await deck.launch(wsl, { ...request, tool: 'antigravity' })
  const index = calls[1].argv.indexOf('launch')
  assert.deepEqual(calls[1].argv.slice(index, index + 6), [
    'launch',
    request.path,
    '-c',
    'antigravity',
    '--wrapper',
    wrapper,
  ])
  await deck.launch(wsl, { ...request, agyAccount: 'default' })
  assert.deepEqual(calls[2].argv.slice(index), [
    'launch',
    request.path,
    '-c',
    'antigravity',
    '--title=' + request.title,
    '--no-parent',
    '--message-file',
    '-',
    '--json',
  ])
})

test('alternate account errors never retry the default launch or accept a mismatched receipt', async () => {
  const error = Object.assign(new Error('refused'), { stderr: '未派发副账号任务' })
  const { deck, calls } = fixture(error, { ...record, tool: 'agy' }, { ...record, wrapper: 'agy' })
  const body = { ...record, tool: 'agy', prompt: 'task', agyAccount: 'alternate' }
  await assert.rejects(deck.launch(ssh, { ...body, agyAccount: 'alternate; echo' }), /账号/)
  await assert.rejects(deck.launch(ssh, { ...body, tool: 'codex' }), /AGY/)
  assert.equal(calls.length, 0)
  await assert.rejects(deck.launch(ssh, body), /未派发/)
  assert.equal(calls.length, 1)
  await assert.rejects(deck.launch(ssh, body), /未确认/)
  await assert.rejects(deck.launch(ssh, body), /未确认/)
  assert.equal(calls.length, 3)
})

const resume = {
  title: "Resume '$(example)'",
  path: '/srv/demo',
  agyAccount: 'alternate',
  conversationId: '11111111-1111-1111-1111-111111111111',
}

test('AGY handoff pins the exact UUID, never submits a prompt, and checks the live owner on follow-up', async () => {
  for (const agyAccount of ['default', 'alternate']) {
    let wrapper
    const calls = []
    const deck = new Deck({
      binary,
      run: async (_, argv, { input }) => {
        calls.push({ argv, input })
        const raw = { ...record, tool: 'antigravity', antigravity_session_id: resume.conversationId }
        if (argv.includes('launch')) {
          wrapper = argv[argv.indexOf('--wrapper') + 1]
          return JSON.stringify({ ...raw, wrapper, verified: true })
        }
        if (argv.includes('show')) return JSON.stringify({ ...raw, wrapper })
        return JSON.stringify({ send_id: 'guarded-1', state: 'queued' })
      },
    })
    const expected = { ...resume, agyAccount }
    const row = await deck.resumeAgy(wsl, expected)
    assert.equal(row.conversationId, resume.conversationId)
    assert.equal(row.pinnedConversationId, row.conversationId)
    assert.equal(row.agyAccount, agyAccount)
    assert.equal(row.path, resume.path)
    assert.equal(calls[0].input, '')
    assert.equal(calls[0].argv.includes('--message-file'), false)
    assert.equal(calls[0].argv.includes('--resume'), false)
    assert.ok(calls[0].argv.includes('--title=' + resume.title))
    assert.ok(!wrapper.includes(resume.title))
    assert.ok(
      wrapper.endsWith(
        '"$HOME/.local/bin/agy"' +
          (agyAccount === 'alternate' ? ' -a' : '') +
          ' --no-server --conversation ' +
          resume.conversationId,
      ),
    )
    assert.match(wrapper, /flock -xn/)
    assert.equal((await deck.show(wsl, row.id)).conversationId, row.conversationId)
    const token = 'SYNTHETIC_MESSAGE_$(sample)'
    const receipt = await deck.send(wsl, row.id, token, { ...expected, idempotencyKey: 'one.2' })
    assert.equal(receipt.send_id, 'guarded-1')
    const sent = calls.at(-1)
    assert.equal(sent.input, token)
    assert.ok(!sent.argv.join(' ').includes(token))
    assert.ok(sent.argv.includes('--require-input-prompt'))
    assert.ok(sent.argv.includes('one.2'))
    assert.deepEqual(sent.argv.slice(-3), [resume.path, wrapper, row.conversationId])
    assert.match(sent.argv[5], /\/proc\/locks/)
    for (const changed of [
      { path: '/different' },
      { agyAccount: agyAccount === 'default' ? 'alternate' : 'default' },
      { conversationId: '21111111-1111-1111-1111-111111111111' },
    ]) {
      await assert.rejects(deck.send(wsl, row.id, token, { ...expected, ...changed }), {
        code: 'AGY_RESUME_UNVERIFIED',
      })
      assert.ok(calls.at(-1).argv.includes('show'))
    }
    wrapper = ''
    await assert.rejects(deck.send(wsl, row.id, token, expected), { code: 'AGY_RESUME_UNVERIFIED' })
    assert.equal(calls.filter((c) => c.argv.includes('send')).length, 1)
  }
})

test('AGY handoff refuses an active lock, unshared history or an unverified launch without fallback', async () => {
  const { deck, calls } = fixture(
    { success: false, code: 'AGY_ACTIVE' },
    { success: false, code: 'AGY_NOT_SHARED' },
    { success: false, code: 'AGY_RESUME_UNVERIFIED' },
    { ...record, tool: 'antigravity', antigravity_session_id: resume.conversationId },
  )
  for (const code of ['AGY_ACTIVE', 'AGY_NOT_SHARED', 'AGY_RESUME_UNVERIFIED', 'AGY_RESUME_UNVERIFIED']) {
    await assert.rejects(deck.resumeAgy(ssh, resume), { code })
  }
  assert.equal(calls.length, 4)
  for (const { argv, input } of calls) {
    assert.equal(input, '')
    assert.doesNotMatch(argv.at(-1), /send-keys|kill-session|kill-server|session restart/)
  }
})

test('AGY handoff requires a literal UUID, explicit account and absolute path before any connection', async () => {
  const { deck, calls } = fixture()
  for (const changed of [
    { conversationId: resume.conversationId + ';echo' },
    { conversationId: [resume.conversationId] },
    { conversationId: undefined },
    { agyAccount: undefined },
    { agyAccount: '--new' },
    { path: '/srv/../path' },
    { title: '\n' },
  ])
    await assert.rejects(deck.resumeAgy(ssh, { ...resume, ...changed }))
  assert.equal(calls.length, 0)
})

test('queued sends are guarded, idempotent on request, checked via send-status', async () => {
  const send = { send_id: '01JJR64', state: 'queued', message: 'private' }
  const { deck, calls } = fixture(record, send, { ...send, state: 'landed' })
  assert.deepEqual(await deck.send(wsl, record.id, 'private', { idempotencyKey: 'task1.2' }), {
    send_id: '01JJR64',
    state: 'queued',
  })
  assert.equal(calls[1].input, 'private')
  assert.ok(calls[1].argv.includes('--require-input-prompt'))
  assert.ok(calls[1].argv.includes('task1.2'))
  assert.equal((await deck.sendStatus(wsl, send.send_id)).state, 'landed')
})

test('refuses non-agent, conductor and archived targets before sending', async () => {
  for (const changes of [{ tool: 'shell' }, { title: 'conductor-pm' }, { archived: true }]) {
    const { deck, calls } = fixture({ ...record, ...changes })
    await assert.rejects(deck.send(ssh, record.id, 'new work'), /工作 Agent/)
    assert.equal(calls.length, 1)
    assert.match(calls[0].argv.at(-1), /'show'/)
  }
})

test('invalid aliases, tools, IDs and control characters never start a process', async () => {
  const { deck, calls } = fixture()
  for (const alias of ['--unsafe', 'bad\nname', 'a b', 'a;echo', '*', '']) {
    await assert.rejects(deck.probe({ kind: 'ssh', alias }))
  }
  for (const fields of [
    { path: '../bad' },
    { tool: 'bash' },
    { tool: 'codex --yolo' },
    { prompt: '\x1b' },
    { title: 'x\ny' },
  ]) {
    await assert.rejects(deck.launch(wsl, { ...record, prompt: 'task', ...fields }))
  }
  await assert.rejects(deck.output(ssh, '--help'))
  await assert.rejects(deck.send(ssh, record.id, 'text', { idempotencyKey: 'bad/argument' }))
  assert.equal(calls.length, 0)
})

test('failed probes and malformed responses are never empty session lists', async () => {
  const err = Object.assign(new Error('remote command'), { stderr: 'Host key verification failed.' })
  const { deck } = fixture(err, 'not-json', { success: false, error: 'missing session' })
  await assert.rejects(deck.probe(ssh), /主机指纹/)
  await assert.rejects(deck.list(ssh), /JSON/)
  await assert.rejects(deck.output(ssh, record.id), /missing session/)
})

test('only explicit Host labels are listed; unknown files yield an empty list', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-deck-ssh-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const config = join(dir, 'config')
  assert.deepEqual(await sshAliases(config), [])
  await writeFile(
    config,
    '\ufeffHost dev-1 "Lab" # comment\n  Hostname ignored\nHOST=LAB prod* !other\nHost *\nInclude ignored\n',
  )
  assert.deepEqual(await sshAliases(config), ['dev-1', 'Lab'])
})

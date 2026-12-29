import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdtempSync, mkdirSync, realpathSync, rmSync, statSync, writeFileSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { PassThrough } from 'node:stream'
import { HistoryStore, submissionHash } from '../lib/history.mjs'
import { turnInstruction, readTurn } from '../lib/vscode-turn.mjs'
import core from '../vscode/core.cjs'

const origin = 'ssh:example'
const key = '23af'.repeat(6)
const close = '完成标记' + key
const message = '核对按钮的显示' + turnInstruction(key)
const text = '# 项目经理转交 ' + message
const user = (text) => ({ role: 'user', text })
const assistant = (text, phase) => ({ role: 'assistant', text, phase })

function fixture(t, { legacy = false } = {}) {
  const parent = realpathSync.native(tmpdir())
  const home = mkdtempSync(join(parent, 'ad-vscode-turn-'))
  const db = { hosts: [{ id: 'sample', kind: 'ssh', alias: 'example' }] }
  const conversationId = randomUUID()
  const trap = randomUUID()
  const python = process.platform === 'win32' ? 'python' : 'python3'
  // Redirect every reader, including nominal SSH ones, to a synthetic HOME.
  // Also fail the read if another conversation body is opened.
  const local = (exe, args, options) =>
    spawn(
      python,
      [
        '-I',
        '-S',
        '-u',
        '-c',
        [
          'import sys, os, pathlib',
          'assert pathlib.Path.home() == pathlib.Path(os.environ["HOME"])',
          'def audit(name, args):',
          '    if name == "open" and os.environ["TRAP"] in str(args[0]):',
          '        raise RuntimeError("unrelated conversation")',
          'sys.addaudithook(audit)',
          'exec(compile(sys.stdin.buffer.read(), "<isolated>", "exec"))',
        ].join('\n'),
      ],
      {
        ...options,
        env: { ...process.env, HOME: home, USERPROFILE: home, CODEX_HOME: join(home, '.codex'), TRAP: trap },
      },
    )
  if (legacy) {
    const old = new DatabaseSync(join(home, 'dialogues.sqlite'))
    old.exec(
      'CREATE TABLE turn(chat INTEGER,seq INTEGER,role TEXT,at TEXT,body TEXT,PRIMARY KEY(chat,seq)) WITHOUT ROWID',
    )
    old.exec("INSERT INTO turn VALUES(77,1,'assistant','','old')")
    old.close()
  }
  const history = new HistoryStore(home, db, local)
  t.after(() => {
    history.close()
    assert.equal(dirname(realpathSync.native(home)), parent)
    assert.match(basename(home), /^ad-vscode-turn-/)
    rmSync(home, { recursive: true, force: true, maxRetries: 3 })
  })
  const raw = { id: conversationId, profile: '.codex', path: '/test', tool: 'codex', revision: '1' }
  const update = (...turns) => history.ingest(origin, { ...raw, messages: [user('此前的任务'), ...turns] })
  const watch = { ref: update(), origin, conversationId, tool: 'codex', baseline: 1, text, key }
  const read = (extra) => readTurn(history, { ...watch, ...extra })
  return { home, history, raw, watch, read, update, trap, db }
}

test('only an exact manager input and a marked final answer from the current turn qualify', (t) => {
  assert.equal(core.safeText(message), message)
  assert.match(message, /不要合并或发布/)
  assert.throws(() => turnInstruction('bad input'))
  const { read, update, history, watch } = fixture(t, { legacy: true })
  assert.equal(history.sql.prepare('SELECT body FROM turn WHERE chat=77').get().body, 'old')
  assert.deepEqual(read(), { state: 'waiting' })
  update(user(text))
  assert.deepEqual(read(), { state: 'working' })
  update(user(text), assistant('还在处理\n' + close, 'commentary'))
  assert.deepEqual(read(), { state: 'working' })
  assert.equal(history.read({ ref: watch.ref }).messages.at(-1).phase, undefined)
  const progress = Array.from({ length: 110 }, () => assistant('进展', 'commentary'))
  const done = assistant('已核查按钮\r\n未运行浏览器\r\n' + close, 'final_answer')
  update(user(text), ...progress, done)
  const final = read()
  assert.equal(final.state, 'final')
  assert.equal(final.seq, 113)
  assert.equal(final.result, '已核查按钮\n未运行浏览器')
  assert.match(final.version, /^[0-9a-f]{64}$/)
  assert.deepEqual(read(), final)
  update(user(text), ...progress, assistant('新报告\n' + close, 'final'))
  assert.notEqual(read().version, final.version)
  update(user(text), ...progress, done, assistant('重新检查', 'commentary'))
  assert.deepEqual(read(), { state: 'working' })
  update(user(text), done, user('另一个任务'), done)
  assert.deepEqual(read(), { state: 'changed' })
  update(user('与目标不符'), user(text), done)
  assert.deepEqual(read(), { state: 'changed' })
})

test('unmarked answers remain visible, and mismatched, duplicate or rolled-back histories fail closed', (t) => {
  const { read, update, history, raw } = fixture(t)
  for (const value of [
    '已完成',
    '不是独立行 ' + close,
    '结果\n' + close + '\n后文',
    '回显' + close + '\n' + close,
  ]) {
    update(user(text), assistant(value))
    const current = read()
    assert.equal(current.state, 'working')
    assert.equal(current.result, value)
    assert.ok(current.version)
  }
  update(user(text), assistant(close))
  assert.deepEqual(read(), { state: 'working' })
  update(user(text), assistant('核查完毕\n' + close))
  assert.equal(read().state, 'final')
  for (const change of [
    { ref: 'H404' },
    { origin: 'ssh:other' },
    { tool: 'antigravity' },
    { conversationId: randomUUID() },
    { baseline: 0 },
    { baseline: 7 },
    { text: text + '额外内容' },
    { key: 'b'.repeat(24) },
  ])
    assert.deepEqual(read(change), { state: 'changed' })
  history.ingest(origin, { ...raw, profile: 'duplicate', messages: [user('其他')] })
  assert.deepEqual(read(), { state: 'changed' })
})

function writeLines(path, lines) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, lines.map((x) => JSON.stringify(x)).join('\n') + '\n')
}

test('a fresh Codex read checks only this rollout, keeps phases, and rejects stale or missing sources', async (t) => {
  const { home, history, watch, read, trap, db } = fixture(t)
  const path = (id) => join(home, '.codex', 'sessions', '2026', 'rollout-sample-' + id + '.jsonl')
  const file = path(watch.conversationId)
  const refresh = () => history.syncTurn(origin, 'codex', watch.conversationId)
  const encode = ({ role, text, phase }) => ({
    type: 'response_item',
    payload: { type: 'message', role, content: [{ type: 'text', text }], phase },
  })
  const seed = [user('此前的任务'), user(text), assistant('处理中\n' + close, 'commentary')]
  writeLines(file, seed.map(encode))
  const bulk = await history.sync(origin, ['codex'])
  assert.equal(bulk[0].updated, 1)
  assert.deepEqual(read(), { state: 'working' })
  writeLines(path(trap), [encode(user('不相关'))])
  writeLines(file, [...seed, assistant('结束\n' + close, 'final_answer')].map(encode))
  await refresh()
  assert.equal(read().state, 'final')
  assert.equal(history.find(origin, 'codex', trap), null)
  writeLines(file, [
    ...[...seed, assistant('结束\n' + close, 'final_answer')].map(encode),
    { type: 'event_msg', payload: { type: 'user_message', message: '下一轮还未写入完成' } },
  ])
  await assert.rejects(refresh())
  writeLines(file, [...seed, assistant('结束\n' + close, 'final_answer'), user('下一轮')].map(encode))
  await refresh()
  assert.equal(read().state, 'changed')
  writeFileSync(file, '{"type":"response_item"')
  await assert.rejects(refresh())
  unlinkSync(file)
  await assert.rejects(refresh())
  await assert.rejects(history.syncTurn(origin, 'antigravity', watch.conversationId))
  db.hosts.length = 0
  await assert.rejects(refresh(), /来源/)
})

test('Codex can match a redacted transfer without accepting different values behind the same masks', async (t) => {
  const { home, history, watch, read } = fixture(t, { legacy: true })
  const file = join(home, '.codex', 'sessions', watch.conversationId + '.jsonl')
  const event = (type, message) => ({ type: 'event_msg', payload: { type, message } })
  const input = '# 项目经理转交 检查 api_key: test1234 password: empty Bearer abc' + turnInstruction(key)
  const load = async (line) => {
    writeLines(file, [
      event('user_message', '此前的任务'),
      event('user_message', line),
      event('agent_message', '完成\n' + close),
    ])
    await history.syncTurn(origin, 'codex', watch.conversationId)
    return read({ text: undefined, submission: submissionHash(input) })
  }
  assert.equal((await load(input)).state, 'final')
  const masked = history.read({ ref: watch.ref }).messages[1]
  assert.match(masked.text, /\[redacted\]/)
  assert.doesNotMatch(JSON.stringify(masked), /test1234|empty|abc|submission/)
  assert.equal((await load(input.replace('test1234', 'test4321'))).state, 'changed')
  assert.equal(history.read({ ref: watch.ref }).messages[1].text, masked.text)
})

test('bulk refresh keeps rollout numbering for active direct turns even with an aligned projection', async (t) => {
  const { home, history, watch, read, db } = fixture(t)
  const file = join(home, '.codex', 'sessions', watch.conversationId + '.jsonl')
  const event = (type, message) => ({ type: 'event_msg', payload: { type, message } })
  const first = event('user_message', '此前的任务')
  writeLines(file, [first])
  await history.syncTurn(origin, 'codex', watch.conversationId)
  db.tasks = [{
    vscodeDirect: true,
    status: 'executing',
    direct: { target: { hostKind: 'ssh', alias: 'example', tool: 'codex', conversationId: watch.conversationId } },
  }]
  writeLines(file, [first, event('user_message', text), event('agent_message', '完成\n' + close)])
  const projected = new DatabaseSync(join(home, '.codex', 'thread_history_1.sqlite'))
  try {
    projected.exec('CREATE TABLE thread_history_projection_state(thread_id,next_rollout_byte_offset)')
    projected.exec('CREATE TABLE thread_items(thread_id,item_type,item_json,created_at_ms,rollout_ordinal)')
    projected.prepare('INSERT INTO thread_history_projection_state VALUES (?,?)')
      .run(watch.conversationId, statSync(file).size)
    projected.prepare('INSERT INTO thread_items VALUES (?,?,?,?,?)').run(
      watch.conversationId, 'userMessage', JSON.stringify({ type: 'userMessage', content: '不同的分组' }), 0, 1,
    )
  } finally {
    projected.close()
  }
  assert.equal((await history.sync(origin, ['codex']))[0].updated, 1)
  assert.equal(read().state, 'final')
})

test('a bulk snapshot delayed in transit cannot undo a later direct check', async (t) => {
  const { home, history, watch, read } = fixture(t)
  const file = join(home, '.codex', 'sessions', watch.conversationId + '.jsonl')
  const event = (type, message) => ({ type: 'event_msg', payload: { type, message } })
  const seed = [event('user_message', '此前的任务'), event('user_message', text)]
  writeLines(file, seed)
  const original = history.spawnReader
  const ready = Promise.withResolvers()
  history.spawnReader = (...args) => {
    history.spawnReader = original
    const py = original(...args)
    const proxy = Object.assign(new EventEmitter(), {
      stdin: py.stdin,
      stderr: py.stderr,
      stdout: new PassThrough(),
      kill: () => py.kill(),
    })
    const old = []
    py.stdout.on('data', (part) => old.push(part))
    py.on('close', (status) =>
      ready.resolve(() => {
        proxy.stdout.end(Buffer.concat(old))
        proxy.emit('close', status)
      }),
    )
    return proxy
  }
  const bulk = history.sync(origin, ['codex'])
  const release = await ready.promise
  try {
    writeLines(file, [...seed, event('agent_message', '完成\n' + close)])
    await history.syncTurn(origin, 'codex', watch.conversationId)
    assert.equal(read().state, 'final')
  } finally {
    release()
    await bulk
  }
  assert.equal(read().state, 'final')
})

test('AGY needs a completed step without tool calls, and a new or incomplete turn invalidates the old result', async (t) => {
  const { home, history, raw, read, trap } = fixture(t)
  const profile = 'antigravity-cli'
  const root = join(home, '.gemini', profile)
  const path = (id) => join(root, 'brain', id, '.system_generated', 'logs', 'transcript_full.jsonl')
  mkdirSync(join(root, 'conversations'), { recursive: true })
  for (const id of [raw.id, trap]) writeFileSync(join(root, 'conversations', id + '.db'), 'opaque')
  writeLines(path(trap), [{ unrelated: true }])
  const ref = history.ingest(origin, { ...raw, tool: 'agy', profile, messages: [user('此前的任务')] })
  const load = async () => {
    await history.syncTurn(origin, 'antigravity', raw.id)
    return read({ ref, tool: 'antigravity' })
  }
  const request = (content) => ({
    source: 'USER_EXPLICIT',
    type: 'USER_INPUT',
    status: 'DONE',
    content: '<USER_REQUEST>' + content + '</USER_REQUEST>',
  })
  const reply = { source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: '核查完毕\n' + close }
  const seed = [request('此前的任务'), request(text)]
  writeLines(path(raw.id), [...seed, { ...reply, tool_calls: ['synthetic'] }])
  assert.deepEqual(await load(), { state: 'working' })
  writeLines(path(raw.id), [...seed, { ...reply, status: 'RUNNING' }])
  await assert.rejects(load())
  writeLines(path(raw.id), [...seed, { ...request('新一轮'), status: 'RUNNING' }, reply])
  await assert.rejects(load())
  writeLines(path(raw.id), [...seed, { ...reply, content: '处理中' }, reply])
  assert.equal((await load()).result, '核查完毕')
  assert.equal((await load()).state, 'final')
  writeLines(path(raw.id), [...seed, reply, request('另一个任务')])
  assert.equal((await load()).state, 'changed')
  unlinkSync(path(raw.id))
  await assert.rejects(load())
})

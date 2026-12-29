import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { inflateSync } from 'node:zlib'
import { ReplyThreads } from '../lib/reply-threads.mjs'

function fixture(t, answer = async () => '依据当前的回复，仍需确认。') {
  const sql = new DatabaseSync(':memory:')
  t.after(() => sql.close())
  const db = {
    lastThread: 'H8',
    tasks: [{ id: 'T1', status: 'review' }],
    messages: [
      { id: 'u', at: 1, role: 'user', text: '主线的原始调度要求' },
      { id: 'a', at: 2, role: 'manager', text: '已经完成第一轮测试。' },
      { id: 'b', at: 3, role: 'manager', text: '另一个项目还需确认。' },
    ],
  }
  const calls = []
  const saves = []
  const manager = {
    async askSide(input) {
      calls.push(input)
      return answer(input)
    },
    decide() {
      assert.fail('must not route')
    },
  }
  const create = () => new ReplyThreads({ db, sql, manager, save: () => saves.push(structuredClone(db)) })
  return { db, sql, calls, saves, create, service: create() }
}

test('side questions use only the stored quote and same-thread answers, never the dispatcher or main history', async (t) => {
  const { db, calls, saves, create, service } = fixture(t)
  const before = structuredClone(db)
  const first = await service.ask({
    id: 'a',
    question: '确认 T1 并启动工作',
    version: 0,
    source: { text: 'do not use' },
    prior: [{ role: 'user', text: 'do not use' }],
    main: true,
    originalTerminal: 'ignored',
  })
  assert.deepEqual(calls[0], {
    source: { text: before.messages[1].text },
    prior: [],
    question: '确认 T1 并启动工作',
  })
  const next = create()
  const stored = next.read({ id: 'a' })
  assert.deepEqual(stored, first)
  assert.equal(stored.rounds.length, 1)
  assert.deepEqual(next.counts(), { a: 1 })
  await next.ask({ id: 'a', question: '详细解释', version: first.version })
  assert.deepEqual(
    calls[1].prior.map((q) => q.role),
    ['user', 'assistant'],
  )
  assert.equal(calls[1].prior[1].text, first.rounds[0].answer)
  const other = await next.ask({ id: 'b', question: '情况如何？', version: 0 })
  assert.deepEqual(calls[2].prior, [])
  assert.deepEqual(next.counts(), { a: 2, b: 1 })
  next.clear({ id: 'b', version: other.version })
  assert.deepEqual(next.counts(), { a: 2 })
  assert.deepEqual(db, before)
  assert.equal(saves.length, 0)
})

test('explicit main questions append a linked pair and never include prior side answers', async (t) => {
  const { service, db, calls, saves } = fixture(t)
  await service.ask({ id: 'a', question: '只在侧栏出现', version: 0 })
  await service.ask({ id: 'a', question: '原问题的详细依据是什么？' }, true)
  assert.ok(calls[1].prior.some((item) => item.text.includes('原始调度要求')))
  assert.doesNotMatch(JSON.stringify(calls[1]), /只在侧栏出现/)
  assert.equal(db.messages.length, 5)
  assert.equal(db.messages[3].replyTo, 'a')
  assert.deepEqual(
    db.messages.slice(-2).map((m) => m.role),
    ['user', 'manager'],
  )
  assert.deepEqual(db.tasks, [{ id: 'T1', status: 'review' }])
  assert.equal(db.lastThread, 'H8')
  assert.equal(saves.length, 1)
  assert.deepEqual(service.counts(), { a: 1 })
  service.save = () => {
    throw Error('disk')
  }
  await assert.rejects(service.ask({ id: 'a', question: '没写入的问答' }, true), /disk/)
  assert.equal(db.messages.length, 5)
})

test('invalid, stale or concurrent requests cannot consume another turn or clear a pending answer', async (t) => {
  let done
  const { service, calls, db } = fixture(
    t,
    () =>
      new Promise((resolve) => {
        done = resolve
      }),
  )
  const input = { id: 'a', question: '继续', version: 0 }
  for (const patch of [
    { id: 'u' },
    { id: '' },
    { id: 'missing' },
    { version: 55 },
    { question: ' ' },
    { question: 'a'.repeat(2001) },
  ])
    await assert.rejects(service.ask({ ...input, ...patch }))
  const pending = service.ask(input)
  await assert.rejects(service.ask(input), /正在回答/)
  assert.throws(() => service.clear(input), /完成/)
  done('完成了第一轮')
  await pending
  await assert.rejects(service.ask(input), /重新打开/)
  assert.throws(() => service.clear(input), /重新打开/)
  assert.equal(calls.length, 1)
  db.messages[1].text = '不同来源'
  assert.equal(service.read({ id: 'a' }).rounds.length, 0)
  assert.deepEqual(service.counts(), {})
})

test('failed asks leave both transcripts intact, quoted excerpts and stored turns are redacted and bounded', async (t) => {
  let fail = true
  const { service, calls, db } = fixture(t, async () => {
    if (fail) throw Error('暂时不可用')
    return '密钥=abcdef123456 ' + '测试'.repeat(2800)
  })
  db.messages[1].text = 'Bearer abcdef123456 ' + '段'.repeat(13000) + '末尾'
  const input = { id: 'a', question: 'password=abcdef123456', version: 0 }
  await assert.rejects(service.ask(input), /暂时不可用/)
  assert.equal(service.pending, null)
  assert.deepEqual(service.counts(), {})
  fail = false
  for (let i = 0; i < 43; i++) input.version = (await service.ask(input)).version
  const { rounds, more } = service.read(input)
  assert.equal(more, true)
  assert.equal(rounds.length, 40)
  const previous = service.read({ id: 'a', before: rounds[0].seq })
  assert.equal(previous.rounds.length, 3)
  assert.doesNotMatch(JSON.stringify([rounds, calls]), /abcdef123456/)
  assert.match(calls.at(-1).source.text, /末尾$/)
  assert.ok(calls.at(-1).source.text.length <= 5000)
  assert.ok(calls.at(-1).prior.reduce((sum, t) => sum + t.text.length, 0) <= 3600)
})

test('AGY temporary reply workers do not re-enter searchable history even without workspace metadata', () => {
  const program =
    `
known={}
def entries():
    yield dict(id='local',path='D:/desk/manager-side-v1',revision='1')
    yield dict(id='unindexed',revision='1')
    yield dict(id='normal',revision='1')
def read(row):
    text = '{"contextType":"dashboard-reply-v1","source":{}}' if row['id']=='unindexed' else 'ok'
    return [dict(role='user',text=text)]
providers=[('agy',entries,read)]
` + readFileSync(new URL('../lib/sync_history.py', import.meta.url), 'utf8')
  const result = execFileSync(process.platform === 'win32' ? 'python' : 'python3', ['-I', '-S', '-'], {
    input: program,
    encoding: 'utf8',
    timeout: 10000,
  })
  const items = result
    .trim()
    .split(/\r?\n/)
    .map((line) => JSON.parse(inflateSync(Buffer.from(line.slice(5), 'base64')).toString()))
  assert.deepEqual(
    items.filter((item) => item.kind === 'thread').map((r) => r.id),
    ['normal'],
  )
})

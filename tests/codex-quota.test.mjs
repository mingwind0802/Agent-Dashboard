import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import dashboard from '../package.json' with { type: 'json' }
import { readCodexQuota } from '../lib/codex-quota.mjs'
import { QuotaBoard } from '../lib/quotas.mjs'

const user = { type: 'chatgpt', email: 'tester+tag@example.invalid', planType: 'plus' }
const reset = Math.floor(Date.now() / 1000) + 86400
const week = { windowDurationMins: 10080, usedPercent: 21, resetsAt: reset }
const short = { windowDurationMins: 300, usedPercent: 91, resetsAt: reset }
const bucket = (primary = week, secondary = short) => ({
  limitId: 'codex',
  planType: user.planType,
  primary,
  secondary,
})

// Each assertion uses a synthetic stdio transport. No CLI, HTTP or files.
function fixture({ account = user, last = account, limits, emit, timeout = 1500 } = {}) {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    kill() {
      child.killed = true
    },
  })
  const requests = []
  let call
  const launch = (file, args, opts) => {
    call = { file, args, opts }
    return child
  }
  child.stdin.on('data', (chunk) => {
    const rpc = JSON.parse(chunk.toString())
    requests.push(rpc)
    if (!rpc.id) return
    const result = {
      1: { userAgent: 'synthetic' },
      2: { account },
      3: limits ?? { rateLimitsByLimitId: { codex: bucket() } },
      4: { account: last },
    }[rpc.id]
    queueMicrotask(() => {
      if (emit?.(rpc, child)) return
      const line = JSON.stringify({ id: rpc.id, result })
      child.stdout.write(line.slice(0, 5))
      child.stdout.write(line.slice(5) + '\r\n')
    })
  })
  child.stdin.on('finish', () => child.emit('close', 0))
  const pending = readCodexQuota({ exe: 'test-cli', root: '/fake-home', launch, timeout })
  return { pending, requests, call, child }
}

test('Codex quota uses only stdio and four read-only RPCs, preferring the Codex weekly bucket', async () => {
  const { pending, requests, call, child } = fixture({
    limits: {
      rateLimitsByLimitId: { codex: bucket(), review: bucket({ ...week, usedPercent: 70 }) },
      rateLimits: bucket({ ...week, usedPercent: 58 }),
    },
  })
  assert.deepEqual(await pending, {
    name: 'tester',
    remaining: 79,
    resetAt: new Date(reset * 1000).toISOString(),
    status: 'ok',
  })
  assert.equal(call.file, 'test-cli')
  assert.deepEqual(call.args.slice(0, 3), ['app-server', '--listen', 'stdio://'])
  assert.equal(call.opts.env.CODEX_HOME, '/fake-home')
  assert.equal(call.opts.env.OPENAI_API_KEY, undefined)
  assert.equal(call.opts.env.CODEX_API_KEY, undefined)
  assert.equal(call.opts.env.NODE_OPTIONS, undefined)
  assert.equal(call.opts.shell, false)
  assert.equal(call.opts.windowsHide, true)
  assert.deepEqual(call.opts.stdio, ['pipe', 'pipe', 'ignore'])
  assert.deepEqual(
    requests.map((r) => r.method),
    ['initialize', 'initialized', 'account/read', 'account/rateLimits/read', 'account/read'],
  )
  assert.equal(requests[0].params.clientInfo.version, dashboard.version)
  for (const rpc of requests.filter((r) => r.method === 'account/read')) {
    assert.deepEqual(rpc.params, { refreshToken: false })
  }
  assert.ok(child.stdin.writableEnded)
})

test('weekly quota can be secondary or legacy, including exact zero and a missing reset time', async () => {
  for (const usedPercent of [0, 22.5, 100]) {
    const limits = { rateLimits: bucket(short, { ...week, usedPercent, resetsAt: null }) }
    const result = await fixture({ limits }).pending
    assert.equal(result.status, 'ok')
    assert.equal(result.remaining, 100 - usedPercent)
    assert.equal(result.resetAt, null)
  }
})

test('verified 5h and weekly windows are independent, the display stays weekly only', async () => {
  const resetAt = new Date(reset * 1000).toISOString()
  const fiveHour = { remaining: 9, resetAt }
  for (const [primary, secondary, remaining] of [
    [short, week, 79],
    [week, short, 79],
    [short, null, null],
    [{ ...week, resetsAt: 1 }, short, null],
  ]) {
    const limits = { rateLimitsByLimitId: { codex: bucket(primary, secondary) } }
    const raw = await fixture({ limits }).pending
    assert.deepEqual(raw.fiveHour, fiveHour)
    assert.equal(raw.remaining, remaining)
    assert.equal(raw.status, remaining == null ? 'unavailable' : 'ok')
    assert.doesNotMatch(JSON.stringify(raw), /fiveHour|accountKey/)
    const board = new QuotaBoard({ config: {}, db: { settings: {} }, readCodex: async () => raw })
    assert.deepEqual(await board.sharedCodex(), {
      status: 'ok', fiveHour, week: remaining == null ? null : { remaining, resetAt },
    })
    const row = board.snapshot().accounts[2]
    assert.equal(row.period, 'week')
    assert.equal(row.remaining, remaining)
    assert.equal(row.fiveHour, undefined)
  }
})

test('invalid short windows, changed accounts and other buckets supply no 5h balance', async () => {
  for (const limits of [
    { rateLimits: bucket(short, short) },
    { rateLimits: { ...bucket(), planType: 'different' } },
    { rateLimitsByLimitId: { review: bucket() }, rateLimits: bucket() },
    ...[{ usedPercent: -1 }, { usedPercent: '55' }, { resetsAt: 1 }, { resetsAt: null },
      { resetsAt: reset * 1000 }, { windowDurationMins: 299 }]
      .map((data) => ({ rateLimits: bucket(week, { ...short, ...data }) })),
  ]) assert.equal((await fixture({ limits }).pending).fiveHour, undefined)
  const changed = await fixture({ last: { ...user, accountId: 'other' } }).pending
  assert.equal(changed.fiveHour, undefined)
  const zero = await fixture({ limits: { rateLimits: bucket({ ...short, usedPercent: 100 }, null) } }).pending
  assert.equal(zero.fiveHour.remaining, 0)
})

test('a five-hour, unrelated, ambiguous, expired or malformed bucket is never a weekly quota', async () => {
  for (const limits of [
    { rateLimits: bucket(short, null) },
    { rateLimits: { ...bucket(), limitId: 'code_review' } },
    { rateLimitsByLimitId: { review: bucket() }, rateLimits: bucket() },
    { rateLimitsByLimitId: { codex: { ...bucket(), limitId: 'other' } } },
    { rateLimits: bucket(week, week) },
    { rateLimits: { ...bucket(), planType: 'unrelated' } },
    { rateLimits: bucket({ ...week, resetsAt: 1 }) },
    { rateLimits: bucket({ ...week, resetsAt: reset * 1000 }) },
    ...[-1, 101, null, '99'].map((usedPercent) => ({ rateLimits: bucket({ ...week, usedPercent }) })),
  ]) {
    const result = await fixture({ limits }).pending
    assert.equal(result.status, 'unavailable')
    assert.equal(result.remaining, null)
    assert.equal(result.resetAt, null)
  }
})

test('sign-out and non-ChatGPT accounts do not query any rate limits', async () => {
  for (const account of [null, { type: 'apiKey' }, { type: 'amazonBedrock' }]) {
    const { pending, requests } = fixture({ account })
    const result = await pending
    assert.equal(result.status, account == null ? 'signed_out' : 'unavailable')
    assert.equal(result.remaining, null)
    assert.equal(requests.length, 3)
  }
  assert.equal((await readCodexQuota({ exe: '' })).status, 'unavailable')
})

test('no quota survives a login or workspace change, and no domain or provider error is returned', async () => {
  const changed = { ...user, email: 'another@example.invalid' }
  for (const options of [
    { last: changed },
    { last: { ...user, accountId: 'other-workspace' } },
    { last: null },
    {
      emit: ({ id }, child) => {
        if (id === 3) child.stdout.write('{"method":"account/updated","params":{}}\n')
      },
    },
    {
      emit: ({ id }, child) => {
        if (id !== 3) return false
        child.stdout.write('{"id":3,"error":{"message":"sensitive error contents"}}\n')
        return true
      },
    },
  ]) {
    const result = await fixture(options).pending
    assert.equal(result.status, 'unavailable')
    assert.equal(result.name, 'Codex')
    assert.equal(result.remaining, null)
    assert.doesNotMatch(JSON.stringify(result), /another|tester|@|workspace|sensitive/)
  }
  assert.equal((await fixture({ account: changed }).pending).name, 'another')
  assert.equal(
    (await fixture({ account: { ...user, email: 'sk-test@example.invalid' } }).pending).name,
    'Codex',
  )
})

test('network failures preserve only a reverified, process-local account key', async () => {
  const failure =
    (message) =>
    ({ id }, child) => {
      if (id !== 3) return false
      child.stdout.write(JSON.stringify({ id, error: { message } }) + '\n')
      return true
    }
  const emit = failure('error sending request for url (private text)')
  const live = await fixture().pending
  const { requests, pending } = fixture({ emit })
  const error = await pending
  assert.equal(requests.at(-1).id, 4)
  assert.equal(error.status, 'unavailable')
  assert.equal(error.name, 'tester')
  assert.equal(error.remaining, null)
  assert.ok(live.accountKey)
  assert.equal(live.accountKey, error.accountKey)
  assert.equal({ ...error }.accountKey, undefined)
  assert.doesNotMatch(JSON.stringify(error), /@|accountKey|private text/)
  const other = { ...user, email: 'tester@other.invalid' }
  assert.notEqual((await fixture({ account: other, emit }).pending).accountKey, live.accountKey)
  for (const options of [
    { emit, last: other },
    { emit, last: null },
    { emit: failure('401 network authentication error') },
    { emit: failure('unknown') },
    { limits: { rateLimits: bucket(short, null) } },
  ]) {
    const result = await fixture(options).pending
    assert.equal(result.accountKey, undefined)
    assert.equal(result.remaining, null)
  }
})

test('timeouts, unexpected messages and stream errors close the local process and fail privately', async () => {
  for (const action of [
    () => {},
    (c) => c.stdout.write('malformed\n'),
    (c) => c.stdout.write('{"id":99,"result":{}}\n'),
    (c) => c.stdout.write('x'.repeat(550000)),
    (c) => c.emit('error', Error('private text')),
  ]) {
    const { pending, child } = fixture({
      timeout: 50,
      emit: (_, c) => {
        action(c)
        return true
      },
    })
    const result = await pending
    assert.equal(result.status, 'unavailable')
    assert.equal(result.remaining, null)
    assert.equal(child.killed, true)
    assert.doesNotMatch(JSON.stringify(result), /private text|malformed/)
  }
})

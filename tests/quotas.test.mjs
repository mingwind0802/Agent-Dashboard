import test from 'node:test'
import assert from 'node:assert/strict'
import { remoteAgyUsage } from '../lib/deck.mjs'
import { parseAgyUsage, readAgyQuota } from '../lib/agy-quota.mjs'
import { decodePowerline, Powerline } from '../lib/powerline.mjs'
import { QuotaBoard } from '../lib/quotas.mjs'
const now = Date.parse('2026-12-29T10:00:00Z')
const iso = (mins) => new Date(now + mins * 60000).toISOString()
const week = { window: 'weekly', remaining_fraction: 0.724, reset_time: iso(7000) }
const short = { window: '5h', remaining_fraction: 0.1654, reset_time: iso(75) }
const usage = (buckets = [week, short]) =>
  JSON.stringify({
    status: 'SUCCESS',
    command: {
      name: 'usage',
      data: {
        groups: [
          { name: 'Gemini Models', buckets },
          {
            name: 'Claude and GPT models',
            buckets: [
              { window: '5h', remaining_fraction: 1 },
              { window: 'weekly', remaining_fraction: 0 },
            ],
          },
        ],
      },
    },
    usage: { input_tokens: 901 },
  })
const groups = parseAgyUsage(usage())
const host = { kind: 'ssh', alias: 'devbox', agyAlternate: true, health: 'online' }
const config = {
  agy: { default: 'userB', alternate: 'userA' },
  quotaSource: host.alias,
  remoteAccounts: { default: 'userA', alternate: 'userB' },
  shortNames: { userB: 'other' },
}
const db = () => ({
  hosts: [host],
  settings: { manager: { provider: 'agy', account: 'default', model: 'gemini-4-neon-high' } },
})
function deps() {
  return {
    db: db(),
    config,
    clock: () => now,
    readLogin: async (_, id) =>
      id === 'default' ? { status: 'ok', name: 'userB' } : { status: 'signed_out' },
    readAgy: async ({ expected, account }) => ({
      status: 'ok',
      name: expected,
      groups,
      localSignedIn: account === 'default',
    }),
    readCodex: async () => ({ status: 'ok', name: 'coder', remaining: 54, resetAt: iso(1000) }),
  }
}
test('AGY groups parse remaining fractions independently, including 0% and 100% without reset dates', () => {
  assert.deepEqual(groups, [
    { name: 'Gemini', remaining: 16.54, resetAt: iso(75), weeklyRemaining: 72.4, weeklyResetAt: iso(7000) },
    { name: 'Claude / GPT', remaining: 100, resetAt: null, weeklyRemaining: 0, weeklyResetAt: null },
  ])
  for (const bad of ['broken', usage().replace('SUCCESS', 'ERROR'), usage().replace('"usage"', '"login"')])
    assert.deepEqual(parseAgyUsage(bad), [])
  for (const bad of [null, -1, 1.01, '0.25', true])
    assert.equal(parseAgyUsage(usage([{ ...short, remaining_fraction: bad }, week]))[0].remaining, null)
  assert.equal(parseAgyUsage(usage([short, short, week]))[0].remaining, null)
  assert.equal(parseAgyUsage(usage([short]))[0].weeklyRemaining, null)
})
test('only fixed login/usage commands are available over SSH; -a must be the first flag', () => {
  const [exe, args] = remoteAgyUsage(host, 'alternate', 'usage')
  assert.match(exe, /ssh\.exe$/)
  assert.match(args.at(-1), /agy" -a --no-server usage --json/)
  assert.match(args.join(' '), /StrictHostKeyChecking=yes/)
  assert.doesNotMatch(remoteAgyUsage(host, 'default', 'login')[1].at(-1), / -a /)
  assert.throws(() => remoteAgyUsage({ ...host, alias: 'a; ls' }, 'default', 'login'))
  assert.throws(() => remoteAgyUsage(host, 'alternate', 'logout'))
})
test('remote fallback matches login independent of launcher order and never changes local identity', async () => {
  const calls = []
  const options = { account: 'alternate', expected: 'userA', remote: host, remoteAccount: 'default' }
  const provider = async ({ host, account }, op) => {
    calls.push([!!host, account, op])
    if (!host) return { status: 'signed_out' }
    return op === 'login' ? { status: 'ok', name: 'userA' } : { status: 'ok', groups }
  }
  const result = await readAgyQuota(options, provider)
  assert.equal(result.name, 'userA')
  assert.equal(result.localSignedIn, false)
  assert.match(result.detail, /服务器额度/)
  assert.deepEqual(calls, [
    [false, 'alternate', 'login'],
    [true, 'default', 'login'],
    [true, 'default', 'usage'],
  ])
  calls.length = 0
  const mismatch = await readAgyQuota({ ...options, expected: 'userOther' }, provider)
  assert.equal(mismatch.status, 'mismatch')
  assert.equal(mismatch.groups, undefined)
  assert.equal(calls.length, 2)
  assert.equal((await readAgyQuota({ ...options, expected: '' }, provider)).status, 'signed_out')
})
test('a successful local login overrides a stale profile name and never uses another user’s data', async () => {
  const local = await readAgyQuota(
    { account: 'default', expected: 'userB', remote: host, remoteAccount: 'alternate' },
    async (opts, op) => {
      assert.equal(opts.host, undefined)
      return op === 'login' ? { status: 'ok', name: 'new-user' } : { status: 'ok', groups }
    },
  )
  assert.equal(local.name, 'new-user')
  assert.equal(local.localSignedIn, true)
  assert.equal(local.status, 'ok')
})
test('board deduplicates in-flight requests, limits automatic polling and selects the active AGY model group', async () => {
  let count = 0,
    t = now
  const d = deps(),
    board = new QuotaBoard({
      ...d,
      clock: () => t,
      readAgy: async (options) => {
        count++
        assert.equal(options.remoteAccount, options.account === 'default' ? 'alternate' : 'default')
        return d.readAgy(options)
      },
    })
  const req = board.refresh()
  assert.equal(board.refresh(true), req)
  assert.equal(board.snapshot().refreshing, true)
  await req
  assert.equal(board.snapshot().refreshing, false)
  assert.equal(count, 2)
  const [one, two, three] = board.snapshot().accounts
  assert.deepEqual([one.period, two.period, three.period], ['5h', '5h', 'week'])
  assert.equal(one.remaining, 16.54)
  assert.match(one.detail, /other/)
  assert.equal(two.name, 'userA')
  assert.equal(three.weeklyRemaining, undefined)
  assert.equal(three.remaining, 54)
  d.db.settings.manager.model = 'claude-opus-5-high'
  assert.equal(board.snapshot().accounts[0].remaining, 100)
  t += 10000
  await board.refresh()
  assert.equal(count, 2)
  await board.refresh(true)
  assert.equal(count, 4)
  t += 181000
  await board.refresh()
  assert.equal(count, 6)
})
test('expired short windows do not substitute a weekly number or assume a full balance', async () => {
  let t = now
  const board = new QuotaBoard({ ...deps(), clock: () => t })
  await board.refresh()
  t += 76 * 60000
  const r = board.snapshot().accounts[0]
  assert.equal(r.status, 'unavailable')
  assert.equal(r.remaining, null)
  assert.equal(r.weeklyRemaining, 72.4)
  t += 7100 * 60000
  assert.equal(board.snapshot().accounts[0].weeklyRemaining, null)
  assert.equal(board.snapshot().accounts[2].remaining, null)
})
test('signed-out and mismatched identities clear previous numbers, only a verified same user may see stale data', async () => {
  let t = now
  const board = new QuotaBoard({ ...deps(), clock: () => t })
  await board.refresh()
  for (const [state, wanted] of [
    ['unavailable', 'stale'],
    ['signed_out', 'signed_out'],
    ['mismatch', 'mismatch'],
  ]) {
    board.readAgy = async () => ({ status: state, name: 'userB', localSignedIn: state === 'unavailable' })
    t += 6000
    await board.refresh(true)
    const row = board.snapshot().accounts[0]
    assert.equal(row.status, wanted)
    assert.equal(row.remaining, wanted === 'stale' ? 16.54 : null)
  }
})
test('a changed or unreachable account cannot cause an extra SSH lookup for an unregistered host', async () => {
  const d = deps()
  d.db.hosts = []
  const board = new QuotaBoard({
    ...d,
    readLogin: async (_, slot) =>
      slot === 'default' ? { name: 'userA', status: 'ok' } : { status: 'signed_out' },
    readAgy: async (opt) => {
      if (opt.remote) throw Error('unexpected remote')
      return d.readAgy(opt)
    },
    readCodex: async () => {
      throw Error('sensitive diagnostic')
    },
  })
  await board.refresh()
  const result = board.snapshot()
  assert.deepEqual(
    result.accounts.map((x) => x.name),
    ['userA', 'userB', 'Codex'],
  )
  assert.doesNotMatch(JSON.stringify(result), /sensitive diagnostic/)
})
test('only unavailable slots are retried in the background and the Codex identity stays private', async () => {
  let t = now,
    agys = 0,
    codex = 0,
    fail = false
  const d = deps()
  const readCodex = async () => {
    codex++
    const result = fail ? { status: 'unavailable', name: 'coder' } : await d.readCodex()
    return Object.defineProperty(result, 'accountKey', { value: 'session-comparison-only' })
  }
  const board = new QuotaBoard({
    ...d,
    clock: () => t,
    readCodex,
    readAgy: async (opt) => {
      agys++
      return d.readAgy(opt)
    },
  })
  await board.refresh()
  t += 7000
  fail = true
  await board.refresh(true)
  assert.equal(board.snapshot().accounts[2].status, 'stale')
  assert.equal(board.snapshot().accounts[2].remaining, 54)
  assert.doesNotMatch(JSON.stringify(board.snapshot()), /comparison-only|accountKey/)
  t += 15000
  fail = false
  await board.refresh()
  assert.deepEqual([agys, codex], [4, 3])
  assert.equal(board.snapshot().accounts[2].status, 'ok')
  board.apply(2, { status: 'unavailable', name: 'coder', accountKey: 'other' })
  assert.equal(board.snapshot().accounts[2].remaining, null)
})
test('new statusline data uses the verified remote account, even when the two launchers are reversed', async () => {
  let t = now,
    reads = 0
  const sample = {
    age: 500,
    buckets: {
      'gemini-5h': { remaining_fraction: 0.82, reset_time: iso(71) },
      'gemini-weekly': week,
      '3p-5h': { remaining_fraction: 0.12 },
    },
  }
  const p = new Powerline({
    clock: () => t,
    readSamples: async () => {
      reads++
      return { default: sample, alternate: sample }
    },
    login: async ({ account }) => ({ status: 'ok', name: account === 'default' ? 'userA' : 'not-userB' }),
  })
  const d = deps(),
    board = new QuotaBoard({ ...d, powerline: p, clock: () => t })
  await board.refresh()
  await p.pending
  t += 15000
  await board.refresh()
  await p.pending
  const [one, two] = board.snapshot().accounts
  assert.equal(reads, 2)
  assert.equal(one.remaining, 16.54)
  assert.equal(two.remaining, 82)
  assert.match(two.detail, /状态栏/)
  assert.equal(two.localSignedIn, false)
  assert.equal(p.get(host, 'alternate', 'userB'), undefined)
  t += 181000
  assert.equal(p.get(host, 'default', 'userA'), undefined)
  assert.doesNotMatch(board.snapshot().accounts[1].detail || '', /状态栏/)
  assert.equal(decodePowerline({ ...sample, age: 600000 }, t), undefined)
  assert.equal(decodePowerline({ ...sample, age: -50 }, t), undefined)
})
test('new 5h-only samples overlay the original weekly window without extending its lifetime', async () => {
  let t = now,
    sample,
    reads = 0
  const d = deps()
  const board = new QuotaBoard({
    ...d,
    clock: () => t,
    readAgy: async (opt) => {
      reads++
      return d.readAgy(opt)
    },
    powerline: { poll() {}, get: () => sample },
  })
  await board.refresh()
  t += 9000
  sample = { at: t, groups: parseAgyUsage(usage([{ ...short, remaining_fraction: 0.32 }])) }
  await board.refresh(true)
  const row = board.snapshot().accounts[0]
  assert.equal(row.remaining, 32)
  assert.equal(row.weeklyRemaining, 72.4)
  assert.equal(reads, 2)
  t += 172000
  sample.at = t
  await board.refresh(true)
  assert.equal(reads, 4)
})

test('statusline snapshots only include whitelisted windows and validated fields', async () => {
  const sample = {
    age: 0,
    buckets: {
      'gemini-5h': { remaining_fraction: 0.9, reset_time: iso(12), note: 'should-not-transfer' },
      unknown: { remaining_fraction: 0.2 },
    },
  }
  const data = decodePowerline(sample, now)
  assert.equal(data.groups.length, 1)
  assert.equal(data.groups[0].remaining, 90)
  assert.doesNotMatch(JSON.stringify(data), /should-not-transfer/)
  assert.equal(
    decodePowerline({ age: 1, buckets: { 'gemini-5h': { remaining_fraction: 5 } } }, now),
    undefined,
  )
})

test('dispatch joins the board Codex read and never waits for AGY login', async () => {
  const login = Promise.withResolvers()
  const result = Promise.withResolvers()
  let reads = 0
  const board = new QuotaBoard({
    ...deps(),
    readLogin: () => login.promise,
    readCodex: () => {
      reads++
      return result.promise
    },
  })
  const panel = board.refresh()
  const requests = [board.sharedCodex(), board.sharedCodex()]
  result.resolve({
    status: 'ok',
    name: 'coder',
    remaining: 54,
    resetAt: iso(1000),
    accountKey: 'private',
    fiveHour: { remaining: 0, resetAt: iso(45), note: 'private' },
  })
  try {
    const expected = {
      status: 'ok',
      week: { remaining: 54, resetAt: iso(1000) },
      fiveHour: { remaining: 0, resetAt: iso(45) },
    }
    const answers = await Promise.all(requests)
    assert.deepEqual(answers, [expected, expected])
    answers[0].week.remaining = 0
    assert.deepEqual(await board.sharedCodex(), expected)
    assert.equal(reads, 1)
    assert.equal(board.snapshot().refreshing, true)
  } finally {
    login.resolve({ status: 'signed_out' })
    await panel
  }
})

test('dispatch-only reads deduplicate, never start AGY and expire at 180s or window reset', async () => {
  let t = now,
    reads = 0,
    logins = 0
  const board = new QuotaBoard({
    ...deps(),
    clock: () => t,
    readLogin: () => {
      logins++
    },
    readCodex: async () => ({
      status: 'ok',
      name: 'coder',
      remaining: ++reads,
      resetAt: iso(reads === 1 ? 4 : 3.5),
      fiveHour: { remaining: 6, resetAt: iso(1) },
    }),
  })
  const [one, two] = await Promise.all([board.sharedCodex(), board.sharedCodex()])
  assert.equal(one.fiveHour.remaining, 6)
  assert.deepEqual(one, two)
  t += 59999
  assert.equal((await board.sharedCodex()).week.remaining, 1)
  t++
  assert.deepEqual(await board.sharedCodex(), {
    status: 'ok',
    week: { remaining: 2, resetAt: iso(3.5) },
    fiveHour: null,
  })
  t += 149999
  assert.equal((await board.sharedCodex()).week.remaining, 2)
  t++
  assert.equal(await board.sharedCodex(), null)
  assert.equal(await board.sharedCodex(), null)
  assert.equal(reads, 3)
  assert.equal(logins, 0)
})

test('short-window reset refreshes both counters before dispatch, with 180s cache expiry otherwise', async () => {
  let t = now,
    reads = 0
  const board = new QuotaBoard({
    ...deps(),
    clock: () => t,
    readCodex: async () => ({
      status: 'ok',
      remaining: 80,
      resetAt: iso(100),
      fiveHour: ++reads === 1 ? { remaining: 2, resetAt: iso(1) } : { remaining: 0, resetAt: iso(90) },
    }),
  })
  assert.equal((await board.sharedCodex()).fiveHour.remaining, 2)
  t += 60000
  const results = await Promise.all([board.sharedCodex(), board.sharedCodex()])
  assert.ok(results.every((window) => window.fiveHour.remaining === 0))
  assert.equal(reads, 2)
  t += 180000
  await board.sharedCodex()
  assert.equal(reads, 3)
})

test('stale display, sign-out and failed or malformed reads do not inform dispatch', async () => {
  let t = now
  const board = new QuotaBoard({ ...deps(), clock: () => t })
  board.readCodex = async () => ({ ...(await deps().readCodex()), accountKey: 'private' })
  await board.refresh()
  assert.equal((await board.sharedCodex()).week.remaining, 54)
  for (const [reply, status] of [
    [{ status: 'unavailable', accountKey: 'private' }, 'stale'],
    [{ status: 'signed_out', remaining: 20, resetAt: iso(1) }, 'signed_out'],
    [
      () => {
        throw Error('private error')
      },
      'unavailable',
    ],
    [null, 'unavailable'],
    [{ status: 'ok', remaining: '0', resetAt: iso(100) }, 'ok'],
    [{ status: 'ok', remaining: 0, resetAt: null }, 'ok'],
    [{ status: 'ok', remaining: 101, resetAt: iso(100) }, 'ok'],
  ]) {
    board.readCodex = typeof reply === 'function' ? reply : async () => reply
    t += 6000
    await board.refresh(true)
    assert.equal(board.snapshot().accounts[2].status, status)
    assert.equal(await board.sharedCodex(), null)
  }
  const disabled = new QuotaBoard({ ...deps(), disabled: true })
  assert.equal(await disabled.sharedCodex(), null)
})

test('the 10s dispatch timeout leaves the one shared CLI read available to the panel', async (t) => {
  const result = Promise.withResolvers()
  let reads = 0
  const board = new QuotaBoard({
    ...deps(),
    readCodex: () => {
      reads++
      return result.promise
    },
  })
  const timer = t.mock.method(globalThis, 'setTimeout', (resolve, ms) => {
    assert.equal(ms, 10000)
    queueMicrotask(resolve)
  })
  const request = board.sharedCodex()
  const panel = board.refresh()
  assert.equal(await request, null)
  timer.mock.restore()
  result.resolve(await deps().readCodex())
  await panel
  assert.equal((await board.sharedCodex()).week.remaining, 54)
  assert.equal(reads, 1)
})

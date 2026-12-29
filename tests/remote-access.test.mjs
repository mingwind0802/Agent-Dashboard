import assert from 'node:assert/strict'
import test from 'node:test'
import { request } from 'node:http'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import worker from '../cloudflare/worker.mjs'
import { RemoteAccess } from '../lib/remote-access.mjs'

// Only the Worker-to-VPC binding and Access identity are simulated. All HTTP
// requests terminate on the isolated loopback server's OS-assigned test port.
const origin = 'https://demo.home-test.workers.dev'
const config = { enabled: true, origin, team: 'demo', aud: 'a'.repeat(64), email: 'me@example.org' }
const jwt = 'test.owner.signature'
const day = 86400000
const api = '/dispatch/api/'
const assets = fileURLToPath(new URL('../public/', import.meta.url))

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'ad-test-remote-'))
  const f = {
    now: Date.UTC(2026, 0, 1),
    writes: [],
    calls: [],
    target: { kind: 'new', hostId: 'local', path: '/demo', tool: 'codex', binding: 'private-version' },
    file: join(home, 'remote-access.json'),
  }
  const options = {
    home,
    assets,
    port: 0,
    now: () => f.now,
    verifier: (fields) => async (token) => {
      if (![jwt, 'test.other.signature'].includes(token)) throw Error('unknown test identity')
      return { email: fields.email, sub: token.split('.')[1], exp: f.now / 1000 + 60 }
    },
    perform: async (op, params, guard) => {
      f.calls.push(op)
      if (['state', 'sync', 'sideRead'].includes(op)) return { ok: true }
      if (f.beforeGuard) await f.beforeGuard()
      guard(f.target)
      f.writes.push({ op, params })
      return { ok: true }
    },
  }
  f.service = new RemoteAccess(options)
  t.after(() => {
    f.service.close()
    rmSync(home, { recursive: true, force: true, maxRetries: 3 })
  })
  f.restart = async () => {
    f.service.close()
    f.service = new RemoteAccess(options)
    await f.service.start()
  }
  f.enable = () => f.service.configure(config)
  const loopback = (path, method, headers, body) =>
    new Promise((resolve, reject) => {
      const endpoint = f.service.server.address()
      assert.equal(endpoint.address, '127.0.0.1')
      const req = request(
        {
          host: '127.0.0.1',
          port: endpoint.port,
          agent: false,
          path,
          method,
          headers,
        },
        (res) => {
          const chunks = []
          res.on('data', (chunk) => chunks.push(chunk))
          res.on('error', reject)
          res.on('end', () => {
            const outgoing = new Headers()
            for (let i = 0; i < res.rawHeaders.length; i += 2)
              outgoing.append(res.rawHeaders[i], res.rawHeaders[i + 1])
            resolve(new Response(Buffer.concat(chunks), { status: res.statusCode, headers: outgoing }))
          })
        },
      )
      req.on('error', reject)
      req.end(body)
    })
  const env = {
    PUBLIC_ORIGIN: origin,
    DASHBOARD: {
      async fetch(url, { method, headers, body }) {
        const u = new URL(url)
        assert.equal(u.origin, 'http://dashboard.internal')
        return loopback(u.pathname, method, { ...Object.fromEntries(headers), host: u.host }, body)
      },
    },
  }
  f.edge = (path, payload, cookie = '', token = jwt) => {
    const headers = { 'Cf-Access-Jwt-Assertion': token, Cookie: cookie }
    const init =
      payload === undefined
        ? { headers }
        : {
            method: 'POST',
            headers: { ...headers, 'Content-Type': 'application/json', Origin: origin },
            body: JSON.stringify(payload),
          }
    return worker.fetch(new Request(origin + path, init), env, { access: { aud: config.aud } })
  }
  f.post = (op, p = {}, cookie, token) => f.edge(api + op, p, cookie, token)
  f.direct = (path, overrides = {}, raw = '{}') =>
    loopback(
      path,
      'POST',
      {
        host: 'dashboard.internal',
        'x-dashboard-origin': origin,
        'cf-access-jwt-assertion': jwt,
        origin,
        'content-type': 'application/json',
        ...overrides,
      },
      raw,
    )
  f.pair = async (write = false, name = '演示电脑') => {
    const { code } = f.service.invite({ name, write })
    const reply = await f.post('pair', { code })
    assert.equal(reply.status, 200)
    const header = reply.headers.get('Set-Cookie')
    assert.match(header, /^__Host-ad_device=[A-Za-z0-9_-]{43};/)
    for (const attr of ['Path=/', 'Secure', 'HttpOnly', 'SameSite=Strict', 'Max-Age=2592000'])
      assert.ok(header.includes(attr))
    const id = f.service.status().devices.at(-1).id
    return { code, cookie: header.split(';')[0], id }
  }
  return f
}

test('remote access is opt-in, fails closed on damaged configuration, and never opens local APIs', async (t) => {
  const f = fixture(t)
  await f.service.start()
  assert.equal(f.service.status().enabled, false)
  assert.equal(f.service.server, undefined)
  assert.throws(() => f.service.invite({ name: '演示' }))
  writeFileSync(f.file, '{"enabled":true}')
  await f.restart()
  assert.ok(f.service.status().issue)
  assert.equal(f.service.server, undefined)
  assert.equal((await f.enable()).enabled, true)
  const { cookie } = await f.pair(true)
  for (const path of [
    '/',
    '/dispatch/vscode/poll',
    '/dispatch/vscode/bind',
    '/dispatch/api/state?x',
    ...[
      'auth',
      'reopen',
      'shutdown',
      'settings',
      'reviewSettings',
      'managerLogin',
      'hostSave',
      'aliases',
      'historyRead',
      'output',
      'allowFollow',
      'track',
      'remoteInvite',
      'remoteConfigure',
      'stop',
      'release',
      'retryTask',
      'constructor',
    ].map((k) => api + k),
  ])
    assert.equal((await f.direct(path, { cookie })).status, 403, path)
  for (const override of [
    { host: '127.0.0.1:8765' },
    { origin: 'https://other.example.org' },
    { origin: '' },
    { 'x-dashboard-origin': 'https://other.example.org' },
    { 'content-type': 'text/plain' },
    { 'content-encoding': 'gzip' },
    { 'cf-access-jwt-assertion': 'invalid.jwt.signature' },
  ])
    assert.equal((await f.direct(api + 'send', { cookie, ...override })).status, 403)
  for (const raw of ['null', '[]', '"x"', '{'])
    assert.notEqual((await f.direct(api + 'send', { cookie }, raw)).status, 200)
  const large = JSON.stringify({ text: '示'.repeat(11000) })
  assert.equal((await f.direct(api + 'send', { cookie }, large)).status, 413)
  assert.equal(f.calls.length, 0)
})

test('the Worker reaches the dedicated service with both a valid assertion and a single-use device code', async (t) => {
  const f = fixture(t)
  await f.enable()
  const page = await f.edge('/dispatch/')
  assert.equal(page.status, 200)
  assert.match(await page.text(), /Agent Dashboard/)
  assert.match(page.headers.get('Cache-Control'), /no-store/)
  assert.match(page.headers.get('Content-Security-Policy'), /frame-ancestors 'none'/)
  assert.equal((await f.edge('/dispatch/', undefined, '', 'test.invalid.token')).status, 403)
  const unauth = await f.post('state', {}, 'ad_dispatch_sid=pretend-local')
  assert.equal(unauth.status, 401)
  assert.equal((await unauth.json()).pair, true)
  const { code, cookie, id } = await f.pair()
  assert.equal((await f.post('pair', { code })).status, 400)
  assert.equal((await f.post('state', {}, cookie, 'test.other.signature')).status, 401)
  assert.equal((await f.post('state', {}, cookie, 'test.invalid.signature')).status, 403)
  const state = await f.post('state', {}, 'CF_Authorization=fake; ' + cookie + '; ad_dispatch_sid=fake')
  assert.equal(state.status, 200)
  const { remote } = await state.json()
  assert.equal(remote.write, false)
  assert.equal(remote.name, '演示电脑')
  assert.equal((await f.post('checkpoint', { reason: 'read', rows: {} }, cookie)).status, 403)
  for (const op of ['send', 'approve', 'answerDecision', 'acceptDelivery', 'askReply', 'sideAsk'])
    assert.equal((await f.post(op, { write: true }, cookie)).status, 403)
  assert.deepEqual(f.calls, ['state'])
  const status = f.service.status()
  assert.equal(status.devices[0].last, f.now)
  assert.equal(status.devices[0].id, id)
  assert.deepEqual(
    status.events.map((e) => e.action),
    ['pair', 'invite', 'enable'],
  )
  for (const secret of [code, cookie.split('=')[1], jwt]) {
    assert.ok(!readFileSync(f.file, 'utf8').includes(secret))
    assert.ok(!JSON.stringify(status).includes(secret))
  }
  const logout = await f.post('logout', {}, cookie)
  assert.equal(logout.status, 200)
  assert.match(logout.headers.get('Set-Cookie'), /Max-Age=0/)
  assert.equal((await f.post('state', {}, cookie)).status, 401)
})

test('unchanged remote polling skips duplicate content but rechecks the session and shared progress', async (t) => {
  const f = fixture(t)
  await f.enable()
  const a = await f.pair(true)
  const b = await f.pair()
  const { remote } = await (await f.post('state', {}, a.cookie)).json()
  const poll = (cookie) => f.post('state', { revision: remote.revision }, cookie)
  assert.deepEqual(await (await poll(a.cookie)).json(), { unchanged: true })
  assert.equal((await (await poll(b.cookie)).json()).remote.write, false)
  await f.post('checkpoint', { rows: {}, reason: 'read' }, a.cookie)
  assert.equal((await (await poll(a.cookie)).json()).remote.checkpoint.reason, 'read')
  f.service.revoke(a)
  assert.equal((await poll(a.cookie)).status, 401)
})
test('device and code limits, guessing limit, expiry and explicit revocation', async (t) => {
  const f = fixture(t)
  await f.enable()
  const { code, invites } = f.service.invite({ name: '临时' })
  const second = f.service.invite({ name: '未用' })
  assert.throws(() => f.service.invite({ name: '第三台' }))
  f.service.revoke(invites[0])
  assert.equal((await f.post('pair', { code })).status, 400)
  for (let i = 0; i < 5; i++) assert.equal((await f.post('pair', { code: 'wrong' })).status, 400)
  assert.equal((await f.post('pair', { code: second.code })).status, 429)
  f.now += day
  assert.equal((await f.post('pair', { code: second.code })).status, 400)
  const first = await f.pair(true)
  const reader = await f.pair()
  assert.throws(() => f.service.invite({ name: '第三台' }))
  f.service.revoke(first)
  assert.equal((await f.post('state', {}, first.cookie)).status, 401)
  assert.equal((await f.post('state', {}, reader.cookie)).status, 200)
  f.now += 30 * day
  assert.equal((await f.post('state', {}, reader.cookie)).status, 401)
  assert.deepEqual(f.service.status().devices, [])
})

test('confirmation is bound to device, action, payload, resolved identity and deadline, even on concurrent retry', async (t) => {
  const f = fixture(t)
  await f.enable()
  const a = await f.pair(true)
  const b = await f.pair(true, '另一个浏览器')
  const msg = { text: '只允许这条模拟消息' }
  const preview = async () => {
    const response = await f.post('send', msg, a.cookie)
    assert.equal(response.status, 200)
    const { confirmation, target } = await response.json()
    assert.ok(confirmation)
    assert.equal(target.path, f.target.path)
    assert.equal('binding' in target, false)
    return { ...msg, confirmation }
  }
  let ticket = await preview()
  assert.equal((await f.post('send', ticket, b.cookie)).status, 409)
  assert.equal((await f.post('approve', ticket, a.cookie)).status, 409)
  assert.equal((await f.post('send', ticket, a.cookie)).status, 409)
  ticket = await preview()
  assert.equal((await f.post('send', { ...ticket, text: '不同目标' }, a.cookie)).status, 409)
  ticket = await preview()
  f.target.binding = 'different-stage'
  assert.equal((await f.post('send', ticket, a.cookie)).status, 409)
  ticket = await preview()
  f.now += 90000
  assert.equal((await f.post('send', ticket, a.cookie)).status, 409)
  ticket = await preview()
  assert.deepEqual(f.writes, [])
  const replies = await Promise.all([f.post('send', ticket, a.cookie), f.post('send', ticket, a.cookie)])
  assert.deepEqual(replies.map((r) => r.status).sort(), [200, 409])
  assert.deepEqual(f.writes, [{ op: 'send', params: msg }])
  const events = f.service.status().events.filter((e) => e.action === 'send')
  assert.equal(events.length, 1)
  assert.equal(events[0].id, a.id)
  const disk = readFileSync(f.file, 'utf8')
  for (const value of [ticket.confirmation, msg.text, f.target.binding]) assert.ok(!disk.includes(value))
})

test('a delayed manager cannot dispatch after revocation or Access expiry', async (t) => {
  const f = fixture(t)
  await f.enable()
  const device = await f.pair(true)
  const msg = { text: '模拟延迟' }
  for (const action of [
    () => {
      f.now += 61000
    },
    () => f.service.revoke(device),
  ]) {
    const { confirmation } = await (await f.post('send', msg, device.cookie)).json()
    assert.ok(confirmation)
    f.beforeGuard = async () => {
      action()
      delete f.beforeGuard
    }
    const response = await f.post('send', { ...msg, confirmation }, device.cookie)
    assert.equal(response.status, 403)
  }
  assert.deepEqual(f.writes, [])
})

test('restart keeps enrolled devices and progress, drops pending actions, and disable invalidates all access', async (t) => {
  const f = fixture(t)
  await f.enable()
  const { cookie } = await f.pair(true)
  const pending = f.service.invite({ name: '待授权' })
  const checkpoint = { reason: 'read', rows: { ['a'.repeat(24)]: ['b'.repeat(24), 'waiting'] } }
  assert.equal((await f.post('checkpoint', checkpoint, cookie)).status, 200)
  assert.equal((await f.post('checkpoint', { reason: 'read', rows: { raw: '对话' } }, cookie)).status, 403)
  const { confirmation } = await (await f.post('approve', { id: 'T1' }, cookie)).json()
  assert.ok(confirmation)
  await f.restart()
  const { remote } = await (await f.post('state', {}, cookie)).json()
  assert.deepEqual(remote.checkpoint.rows, checkpoint.rows)
  assert.equal((await f.post('approve', { id: 'T1', confirmation }, cookie)).status, 409)
  const disabled = await f.service.configure({ enabled: false })
  assert.equal(disabled.enabled, false)
  assert.deepEqual(disabled.invites, [])
  assert.deepEqual(disabled.devices, [])
  await f.restart()
  assert.equal(f.service.server, undefined)
  assert.equal(f.service.status().events[0].action, 'disable')
  await f.enable()
  assert.equal((await f.post('state', {}, cookie)).status, 401)
  assert.equal((await f.post('pair', { code: pending.code })).status, 400)
  assert.deepEqual(f.writes, [])
})

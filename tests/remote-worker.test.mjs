import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import worker from '../cloudflare/worker.mjs'

const origin = 'https://dashboard.qa-test.workers.dev'
const jwt = 'test.jwt.placeholder'
const token = 'a'.repeat(43)
const credential = '__Host-ad_device=' + token
const headers = { 'Cf-Access-Jwt-Assertion': jwt }
const context = { access: { aud: 'test-only' } }
const post = {
  method: 'POST',
  headers: { ...headers, Origin: origin, 'Content-Type': 'application/json' },
  body: '{}',
}
const get = { headers }
const path = '/dispatch/api/state'
function stub(respond) {
  const calls = []
  const env = {
    PUBLIC_ORIGIN: origin,
    DASHBOARD: {
      async fetch(url, options) {
        calls.push({ url, ...options })
        return respond ? respond(url, options) : Response.json({ ok: true })
      },
    },
  }
  const send = (route = path, options = post, ctx = context) =>
    worker.fetch(new Request(new URL(route, origin), options), env, ctx)
  return { env, send, calls }
}

test('Worker setup is closed before Access and before VPC binding', async () => {
  const { env, send, calls } = stub()
  assert.equal((await send('/', get, {})).status, 403)
  assert.equal((await send('/', {})).status, 403)
  assert.equal(
    (await send('/', { headers: { ...headers, 'Cf-Access-Jwt-Assertion': 'invalid' } })).status,
    403,
  )
  delete env.DASHBOARD
  const response = await send('/', get)
  assert.equal(response.status, 302)
  assert.equal(response.headers.get('Location'), '/dispatch/')
  const probe = await send('/dispatch/', get)
  assert.equal(probe.status, 503)
  assert.match(await probe.text(), /尚未绑定/)
  assert.match(probe.headers.get('Cache-Control'), /no-store/)
  assert.equal(calls.length, 0)
  const example = readFileSync(new URL('../cloudflare/wrangler.example.jsonc', import.meta.url), 'utf8')
  const conf = JSON.parse(example.replace(/^\s*\/\/.*$/gm, ''))
  assert.equal(conf.preview_urls, false)
  assert.equal(conf.vpc_services, undefined)
  assert.equal(conf.observability.enabled, false)
})

test('Worker rejects other origins, lookalike domains, query strings, local operations and unsupported methods', async () => {
  const { env, send, calls } = stub()
  for (const [route, request] of [
    ['https://dashboard.qa-test.workers.dev.example.org/dispatch/', get],
    ['https://preview-dashboard.qa-test.workers.dev/dispatch/', get],
    ['http://dashboard.qa-test.workers.dev/dispatch/', get],
    ['/dispatch/?', get],
    ['/dispatch/app.js?v=1', get],
    ['/dispatch/%61pp.js', get],
    ['/dispatch/api/hostSave', post],
    ['/dispatch/api/auth', post],
    ['/dispatch/api/reopen', post],
    ['/dispatch/api/settings', post],
    ['/dispatch/api/shutdown', post],
    ['/dispatch/api/state/extra', post],
    ['/dispatch/api/state?', post],
    ['/dispatch/vscode/poll', post],
    ['/dispatch/remote.js', get],
    [path, get],
    [path, { method: 'OPTIONS', headers }],
    ['/dispatch/', post],
    [path, { ...post, headers: { ...headers, 'Content-Type': 'application/json' } }],
    [path, { ...post, headers: { ...post.headers, Origin: 'null' } }],
    [path, { ...post, headers: { ...post.headers, Origin: 'https://test.invalid' } }],
    [path, { ...post, headers: { ...post.headers, 'Sec-Fetch-Site': 'same-site' } }],
    [path, { ...post, headers: { ...post.headers, 'Content-Type': 'text/plain' } }],
    [path, { ...post, headers: { ...post.headers, 'Content-Encoding': 'gzip' } }],
    [path, { ...post, headers: { ...post.headers, Cookie: credential + '; ' + credential } }],
    [path, { ...post, headers: { ...post.headers, Cookie: credential + ',x' } }],
    ['/dispatch/', { headers: { ...headers, Upgrade: 'websocket' } }],
  ]) {
    assert.ok([403, 404, 415].includes((await send(route, request)).status), route)
  }
  env.PUBLIC_ORIGIN = 'https://demo.invalid'
  assert.equal((await send('https://demo.invalid/dispatch/', get)).status, 403)
  assert.equal(calls.length, 0)
})

test('Worker forwards only the signed identity, origin and one device cookie to its fixed Service', async () => {
  const { send, calls } = stub(() =>
    Response.json(
      { visible: true },
      {
        headers: {
          'Set-Cookie': 'ad_dispatch_sid=ignored',
          'Access-Control-Allow-Origin': '*',
          Server: 'hidden',
        },
      },
    ),
  )
  const body = JSON.stringify({ text: '只读检查，保留原请求' })
  const response = await send('/dispatch/api/send', {
    ...post,
    body,
    headers: {
      ...post.headers,
      'X-Dashboard-Origin': 'https://test.invalid',
      Authorization: 'unused',
      Cookie: 'CF_Authorization=ignored; ' + credential + '; ad_dispatch_sid=ignored',
      'X-Forwarded-For': 'ignored',
      'Cf-Access-Authenticated-User-Email': 'ignored',
    },
  })
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), { visible: true })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, 'http://dashboard.internal/dispatch/api/send')
  assert.equal(calls[0].method, 'POST')
  assert.equal(calls[0].redirect, 'manual')
  assert.ok(calls[0].signal instanceof AbortSignal)
  assert.deepEqual(Object.fromEntries(calls[0].headers), {
    'cf-access-jwt-assertion': jwt,
    'content-type': 'application/json',
    cookie: credential,
    origin,
    'x-dashboard-origin': origin,
  })
  assert.equal(new TextDecoder().decode(calls[0].body), body)
  for (const name of ['Set-Cookie', 'Access-Control-Allow-Origin', 'Server'])
    assert.ok(!response.headers.has(name))
  assert.match(response.headers.get('Cache-Control'), /no-store/)
  assert.equal(response.headers.get('X-Frame-Options'), 'DENY')
})

test('Worker caps JSON inputs in bytes, including streamed requests without Content-Length', async () => {
  const { send, calls } = stub()
  assert.equal((await send(path, { ...post, body: 'a'.repeat(32000) })).status, 200)
  assert.equal((await send(path, { ...post, body: '测'.repeat(10667) })).status, 413)
  const body = new ReadableStream({
    start(stream) {
      stream.enqueue(new Uint8Array(31999))
      stream.enqueue(new Uint8Array(2))
      stream.close()
    },
  })
  assert.equal((await send(path, { ...post, body, duplex: 'half' })).status, 413)
  assert.equal(calls.length, 1)
})

test('Worker only handles host-only device cookies for pairing and logout', async () => {
  for (const [op, value, age] of [
    ['pair', token, 600],
    ['logout', '', 0],
  ]) {
    const pair = '__Host-ad_device=' + value
    const { send } = stub(() =>
      Response.json(
        {},
        {
          headers: {
            'Set-Cookie': pair + '; Max-Age=' + age + '; Domain=invalid.test; Path=/unexpected',
          },
        },
      ),
    )
    const response = await send('/dispatch/api/' + op)
    assert.equal(
      response.headers.get('Set-Cookie'),
      pair + '; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=' + age,
    )
  }
  const { send } = stub(() => Response.json({}, { headers: { 'Set-Cookie': 'other=ignored; Max-Age=9999' } }))
  const response = await send('/dispatch/api/pair')
  assert.equal(response.status, 502)
  assert.ok(!response.headers.has('Set-Cookie'))
})

test('Worker sends only expected file types and preserves application CSP and denied responses', async () => {
  const csp = "default-src 'none'; frame-ancestors 'none'"
  for (const [file, mime] of [
    ['', 'text/html'],
    ['app.js', 'text/javascript'],
    ['ui.css', 'text/css'],
    ['brand.svg', 'image/svg+xml'],
    ['dispatch.svg', 'image/svg+xml'],
  ]) {
    const { send, calls } = stub(
      () =>
        new Response('file', {
          headers: { 'Content-Type': mime + '; charset=utf-8', 'Content-Security-Policy': csp },
        }),
    )
    const result = await send('/dispatch/' + file, get)
    assert.equal(result.status, 200)
    assert.equal(result.headers.get('Content-Security-Policy'), csp)
    assert.equal(calls[0].headers.has('Origin'), false)
    assert.equal(await result.text(), 'file')
  }
  const { send } = stub(() => Response.json({ error: 'denied' }, { status: 401 }))
  const denied = await send()
  assert.equal(denied.status, 401)
  assert.deepEqual(await denied.json(), { error: 'denied' })
})

test('Worker never retries or exposes upstream details on timeout, redirect or wrong content type', async () => {
  for (const result of [
    () => {
      throw Error('private diagnostic')
    },
    () => Response.redirect('https://redirect.invalid/', 307),
    () => new Response('<h1>private diagnostic</h1>', { headers: { 'Content-Type': 'text/html' } }),
  ]) {
    const { send, calls } = stub(result)
    const response = await send('/dispatch/api/send')
    assert.equal(response.status, 502)
    assert.ok(!response.headers.has('Location'))
    assert.doesNotMatch(await response.text(), /diagnostic|redirect\.invalid/)
    assert.equal(calls.length, 1)
  }
})

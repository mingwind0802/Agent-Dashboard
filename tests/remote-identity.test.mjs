import test from 'node:test'
import assert from 'node:assert/strict'
import { generateKeyPairSync, sign } from 'node:crypto'
import { createAccessVerifier, normalizeRemoteConfig } from '../lib/remote-identity.mjs'

const config = {
  origin: 'https://agent-board.private-team.workers.dev',
  team: 'example-team',
  aud: 'ad'.repeat(32),
  email: 'user+dashboard@example.org',
}
const seconds = 1_900_000_000
const claims = {
  type: 'app',
  iss: 'https://example-team.cloudflareaccess.com',
  aud: [config.aud],
  sub: '00112233-4455-6677-8899-000000000000',
  email: config.email,
  iat: seconds - 30,
  nbf: seconds - 30,
  exp: seconds + 3600,
}
const b64 = (value) => Buffer.from(JSON.stringify(value)).toString('base64url')
function fixture(kid) {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid, alg: 'RS256', use: 'sig' }
  function issue(changes = {}, header = {}) {
    const data = b64({ alg: 'RS256', typ: 'JWT', kid, ...header }) + '.' + b64({ ...claims, ...changes })
    return data + '.' + sign('sha256', Buffer.from(data), privateKey).toString('base64url')
  }
  return { jwk, issue }
}
const first = fixture('first')
const second = fixture('second')
const jwt = first.issue()
function service() {
  const server = {
    time: seconds * 1000,
    requests: [],
    keys: [first.jwk],
    response: () => Response.json({ keys: server.keys }),
  }
  server.verify = createAccessVerifier(config, {
    now: () => server.time,
    fetcher: async (url, options) => {
      server.requests.push({ url, ...options })
      return server.response()
    },
  })
  return server
}
const denied = /Cloudflare Access 身份验证失败。/

test('remote identity accepts one explicit workers.dev origin, team, application and personal email', () => {
  assert.deepEqual(
    normalizeRemoteConfig({
      ...config,
      origin: ' ' + config.origin.toUpperCase() + '/ ',
      email: config.email.toUpperCase(),
      team: ' Example-Team ',
      ignored: 'not copied',
    }),
    config,
  )
  for (const [name, values] of Object.entries({
    origin: [
      'http://app.owner.workers.dev',
      'https://owner.workers.dev',
      'https://*.owner.workers.dev',
      config.origin + '/dispatch/',
      config.origin + '.example.org',
      config.origin + ':443',
      'https://someone@app.owner.workers.dev',
      'https://app.-owner.workers.dev',
    ],
    team: ['https://example.invalid', 'a.b', 'x/../y', '-test', 'x'.repeat(64)],
    aud: ['abc', 'z'.repeat(64), [config.aud]],
    email: ['*@example.org', 'user@*.example.org', 'user@@example.org', 'a@x.com,b@y.com', 'user@localhost'],
  })) {
    for (const value of [...values, null, undefined, '', false])
      assert.throws(() => normalizeRemoteConfig({ ...config, [name]: value }))
  }
})

test('signed personal Access JWT yields only the verified subject, email and expiry', async () => {
  const { verify, requests } = service()
  const tokens = [
    jwt,
    jwt,
    first.issue({ aud: ['b'.repeat(64), config.aud], email: config.email.toUpperCase() }),
  ]
  const results = await Promise.all(tokens.map(verify))
  for (const result of results)
    assert.deepEqual(result, { sub: claims.sub, email: config.email, exp: claims.exp })
  assert.equal(requests.length, 1)
  assert.equal(requests[0].url, 'https://example-team.cloudflareaccess.com/cdn-cgi/access/certs')
  assert.equal(requests[0].redirect, 'error')
  assert.ok(requests[0].signal instanceof AbortSignal)
  assert.equal(requests[0].headers, undefined)
})

test('malformed JWTs and unexpected headers cannot select a key source', async () => {
  const { verify, requests } = service()
  const invalid = [
    '',
    undefined,
    [jwt],
    jwt + '=',
    jwt + '.extra',
    'x'.repeat(16_385),
    'xx.yy.zz',
    ...[
      { alg: 'none' },
      { typ: 'other' },
      { kid: '' },
      { crit: ['test'] },
      { jku: 'https://example.org' },
    ].map((header) => first.issue({}, header)),
  ]
  for (const token of invalid) await assert.rejects(verify(token), denied)
  assert.equal(requests.length, 0)
  await assert.rejects(verify(second.issue({}, { kid: first.jwk.kid })), denied)
})

test('signature alone does not authorize the wrong team, app, person, token class or time', async () => {
  const s = service()
  for (const patch of [
    { iss: claims.iss + '.example.org' },
    { aud: ['x'.repeat(64)] },
    { aud: config.aud },
    { type: 'org' },
    { email: 'somebody@example.org' },
    { sub: '' },
    { common_name: 'test' },
    { service_token_status: true },
    { service_token_id: 'test' },
    { exp: seconds },
    { exp: String(claims.exp) },
    { nbf: seconds + 1 },
    { iat: seconds + 1 },
    ...Object.keys(claims).map((key) => ({ [key]: undefined })),
  ])
    await assert.rejects(s.verify(first.issue(patch)), denied)
  assert.equal(s.requests.length, 1)
  s.time = claims.exp * 1000
  await assert.rejects(s.verify(jwt), denied)
})

test('rotation coalesces key refresh, rate limits unknown key IDs and expires keys on error', async () => {
  const s = service()
  await s.verify(jwt)
  for (let i = 0; i < 8; i++) await assert.rejects(s.verify(second.issue({}, { kid: 'unknown' + i })), denied)
  assert.equal(s.requests.length, 1)
  s.time += 31_000
  s.keys.push(second.jwk)
  await Promise.all([s.verify(second.issue()), s.verify(second.issue()), s.verify(jwt)])
  assert.equal(s.requests.length, 2)
  s.time += 301_000
  s.response = () => {
    throw Error('private connectivity detail')
  }
  await assert.rejects(s.verify(jwt), denied)
  await assert.rejects(s.verify(jwt), denied)
  assert.equal(s.requests.length, 3)
  s.time += 31_000
  s.response = () => Response.json({ keys: [second.jwk] })
  await assert.rejects(s.verify(jwt), denied)
  await s.verify(second.issue())
  assert.equal(s.requests.length, 4)
})

test('invalid, ambiguous, redirected and oversized key documents fail closed', async () => {
  for (const response of [
    Response.redirect('https://example.org/'),
    new Response('not json'),
    Response.json({ keys: [first.jwk], junk: 'x'.repeat(65_536) }),
    Response.json({ keys: [first.jwk, first.jwk] }),
    Response.json({ keys: [{ ...first.jwk, use: 'enc' }] }),
    Response.json({ keys: [{ ...first.jwk, alg: 'different' }] }),
    Response.json({ keys: [] }),
  ]) {
    const s = service()
    s.response = () => response
    await assert.rejects(s.verify(jwt), denied)
  }
})

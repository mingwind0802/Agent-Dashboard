import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer, request } from 'node:http'
import { randomBytes } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { existsSync } from 'node:fs'
import { Native } from '../lib/native.mjs'

const binary = fileURLToPath(new URL('../bin/agent-deck', import.meta.url))
test('native upgrades reject non-session targets before starting the backend', async () => {
  const native = new Native({})
  const host = '127.0.0.1:1234'
  for (const path of ['', '..', 'a/b', 'a\\b', 'a%2Fb', '%2E', 'a#fragment']) {
    let response
    await native.upgrade(
      { url: '/ws/session/' + path, headers: { host, origin: 'http://' + host } },
      {
        end: (result) => {
          response = result
        },
      },
    )
    assert.match(response, /^HTTP\/1\.1 403/, path)
  }
})

const skip = process.platform !== 'win32' || !existsSync(binary) || process.env.AD_NATIVE_TEST !== '1'
test(
  'WSL isolated native Deck UI, dispatch patches, SSE, WebSocket and CSRF',
  { skip, timeout: 60000 },
  async (t) => {
    // isolated always uses a fresh HOME, XDG directories and tmux socket root.
    // Register one disposable shell session in that profile, no AI credentials.
    const native = new Native({ binary, isolated: true })
    const server = createServer((req, res) => native.forward(req, res))
    server.on('upgrade', (req, sock, head) => native.upgrade(req, sock, head))
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    const origin = 'http://127.0.0.1:' + server.address().port
    const post = (path, body) =>
      fetch(origin + path, {
        method: 'POST',
        headers: { origin, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
    t.after(() => {
      native.close()
      server.closeAllConnections()
      server.close()
    })
    const urls = ['/', '/api/profiles', '/static/app/paneRegistry.js', '/sw.js', '/api/menu']
    const [shell, profiles, pane, worker, menu] = await Promise.all(
      urls.map(async (path) => {
        const response = await fetch(origin + path)
        assert.equal(response.status, 200, path)
        assert.equal(response.headers.has('set-cookie'), false)
        return response.text()
      }),
    )
    assert.match(shell, /src="\/static\/app\/main.js"/)
    assert.doesNotMatch(shell, /\?token=[0-9a-f]{64}/)
    assert.match(pane, /function DispatchPane/)
    assert.match(worker, /\/dispatch\//)
    assert.equal(JSON.parse(profiles).current, 'default')
    assert.equal(JSON.parse(menu).totalSessions, 0)
    const bad = await fetch(origin + '/api/sessions', {
      method: 'POST',
      headers: { origin: 'https://example.org' },
    })
    assert.equal(bad.status, 403)

    const abort = new AbortController()
    const feed = await fetch(origin + '/events/menu', { signal: abort.signal })
    assert.match(feed.headers.get('content-type'), /text\/event-stream/)
    assert.equal((await feed.body.getReader().read()).done, false)
    abort.abort()

    const reg = await post('/api/sessions', {
      title: 'isolated-proxy-test',
      projectPath: '~',
      tool: 'shell',
    })
    assert.equal(reg.status, 201)
    const { sessionId } = await reg.json()
    assert.ok(sessionId)
    try {
      const key = randomBytes(16).toString('base64')
      const code = await new Promise((resolve, reject) => {
        const req = request(origin + '/ws/session/' + sessionId, {
          headers: {
            origin,
            connection: 'Upgrade',
            upgrade: 'websocket',
            'sec-websocket-key': key,
            'sec-websocket-version': '13',
          },
        })
        req.once('upgrade', (res, socket) => {
          resolve(res.statusCode)
          socket.destroy()
        })
        req.once('response', (res) => {
          resolve(res.statusCode)
          res.resume()
        })
        req.once('error', reject)
        req.end()
      })
      assert.equal(code, 101)
    } finally {
      await post('/api/sessions/' + sessionId + '/stop', {})
    }
  },
)

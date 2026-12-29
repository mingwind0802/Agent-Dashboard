import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DeepSeek } from '../lib/deepseek.mjs'
import { probeReview } from '../lib/review-probe.mjs'
import { directReviewRequest } from '../lib/review-transport.mjs'
async function listen(t, fn) {
  const server = createServer(fn)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  return 'http://127.0.0.1:' + server.address().port
}
test('review goes straight to the saved gateway even when Node global environment proxying is on', async (t) => {
  let proxy = 0,
    hits = 0
  const via = await listen(t, (_req, res) => {
    proxy++
    res.writeHead(502).end()
  })
  const direct = await listen(t, (req, res) => {
    hits++
    assert.equal(req.url, '/v1/chat/completions')
    res.writeHead(200).end('connected')
  })
  const lib = JSON.stringify(new URL('../lib/review-transport.mjs', import.meta.url).href)
  const { stdout } = await promisify(execFile)(
    process.execPath,
    [
      '--use-env-proxy',
      '--input-type=module',
      '-e',
      'import {directReviewRequest} from ' +
        lib +
        ';const r=await directReviewRequest(' +
        JSON.stringify(direct + '/v1/chat/completions') +
        ',{method:"POST",body:"{}"}); for await(const c of r.body) process.stdout.write(c)',
    ],
    {
      env: {
        ...process.env,
        HTTP_PROXY: via,
        http_proxy: via,
        HTTPS_PROXY: via,
        https_proxy: via,
        NO_PROXY: '',
        no_proxy: '',
        NODE_USE_ENV_PROXY: '1',
      },
      windowsHide: true,
      timeout: 8000,
    },
  )
  assert.equal(stdout, 'connected')
  assert.equal(proxy, 0)
  assert.equal(hits, 1)
})
test('no redirect is followed and credentials cannot be forwarded', async (t) => {
  let calls = 0
  const to = await listen(t, (_req, res) => {
    calls++
    res.end('oops')
  })
  const url = await listen(t, (_req, res) => res.writeHead(307, { location: to }).end())
  const r = await directReviewRequest(url, {
    method: 'POST',
    headers: { Authorization: 'Bearer only-for-first' },
    body: '{}',
  })
  assert.equal(r.status, 307)
  assert.equal(calls, 0)
  assert.throws(() => directReviewRequest('http://offsite.invalid/', { method: 'POST', body: '' }))
})
test('a tool restriction gives an actionable 403 without reflecting the gateway response', async (t) => {
  let message = '不支持当前工具，请切换其他工具。PRIVATE-ERROR'
  const base = await listen(t, (req, res) => {
    res.writeHead(403).end(JSON.stringify({ error: { code: 'abuse_rule_rejected', message } }))
  })
  const home = mkdtempSync(join(tmpdir(), 'ad-tool-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const provider = new DeepSeek(home, {
    crypt: async (_, decrypt) => (decrypt ? 'local-sample-key' : 'sealed'),
  })
  await provider.configure({ endpoint: base, protocol: 'openai', key: 'local-sample-key', enabled: false })
  await assert.rejects(
    probeReview(provider),
    (e) => /当前工具.*403.*OpenCode/.test(e.message) && !e.message.includes('PRIVATE-ERROR'),
  )
  message = 'PRIVATE-ERROR'
  await assert.rejects(
    probeReview(provider),
    (e) => /403.*权限/.test(e.message) && !e.message.includes('PRIVATE-ERROR'),
  )
  message = '不支持当前工具' + 'x'.repeat(9000)
  await assert.rejects(probeReview(provider), /403.*权限/)
})

test('probe matches a unique response without echoing provider details or accepting stale output', async () => {
  const state = {
    configured: true,
    enabled: false,
    model: 'gateway/review',
    protocol: 'openai',
    client: 'opencode',
  }
  const provider = {
    status: () => state,
    review: async () => assert.fail('unexpected production review'),
    probe: async ({ prompt, signal }) => {
      assert.equal(signal.aborted, false)
      assert.match(prompt, /^连接测试。.*\{"probe":"[a-f0-9]{16}"\}$/)
      return prompt.slice(prompt.indexOf('{'))
    },
  }
  const first = probeReview(provider)
  await assert.rejects(probeReview(provider), /正在测试/)
  const report = await first
  assert.equal(report.ok, true)
  assert.equal(report.protocol, 'openai')
  assert.equal(report.client, 'opencode')
  assert.equal(report.model, state.model)
  assert.equal('probe' in report, false)
  assert.equal(state.enabled, false)
  provider.probe = async () => '{"probe":"stale"}'
  await assert.rejects(probeReview(provider), /JSON/)
  provider.probe = async () => {
    throw Error('interrupted')
  }
  await assert.rejects(probeReview(provider), /interrupted/)
  state.configured = false
  await assert.rejects(probeReview(provider), /请先填写密钥/)
})

test('a disabled saved gateway can be probed over loopback and through an injected CLI without enabling reviews', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ad-probe-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const fixtureKey = 'probe-local-only'
  const prompts = []
  const answer = (prompt) => {
    prompts.push(prompt)
    return prompt.slice(prompt.indexOf('{'))
  }
  const base = await listen(t, async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    assert.equal(req.url, '/gateway/v1/chat/completions')
    assert.equal(req.headers.authorization, 'Bearer ' + fixtureKey)
    const content = answer(body.messages.at(-1).content)
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(
      JSON.stringify({
        choices: [{ finish_reason: 'stop', message: { content } }],
      }),
    )
  })
  const model = 'vendor/test'
  const provider = new DeepSeek(home, {
    crypt: async (_, decrypt) => (decrypt ? fixtureKey : 'sealed'),
    runOpenCode: async ({ endpoint, prompt, key }) => {
      assert.equal(endpoint, base + '/gateway/v1/chat/completions')
      assert.equal(key, fixtureKey)
      assert.match(prompt, /^独立审查代码/)
      return answer(prompt.slice(prompt.indexOf('连接测试。')))
    },
  })
  await provider.configure({
    key: fixtureKey,
    enabled: false,
    protocol: 'openai',
    endpoint: base + '/gateway',
    model,
  })
  for (const client of ['direct', 'opencode']) {
    const saved = await provider.configure({ enabled: false, client })
    const result = await probeReview(provider)
    assert.deepEqual(result, { ok: true, client, model, protocol: 'openai', elapsedMs: result.elapsedMs })
    assert.deepEqual(provider.status(), saved)
    await assert.rejects(provider.review({ prompt: 'project content' }), /启用/)
  }
  assert.equal(prompts.length, 2)
  assert.notEqual(prompts[0], prompts[1])
  for (const prompt of prompts) assert.match(prompt, /^连接测试。.*\{"probe":"[a-f0-9]{16}"\}$/)
})

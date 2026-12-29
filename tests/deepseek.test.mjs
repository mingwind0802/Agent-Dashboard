import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { DeepSeek } from '../lib/deepseek.mjs'

const dummy = 'simulated-credential-123'
function fixture(t, options) {
  const home = mkdtempSync(join(tmpdir(), 'review-provider-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  return new DeepSeek(home, options)
}
const crypt = async (value, decrypt) => (decrypt ? dummy : 'protected')
const response = (content, finish_reason = 'stop') =>
  Response.json({ choices: [{ finish_reason, message: { content } }] })
test('DeepSeek only sends a constrained review request after enabling local settings', async (t) => {
  let calls = 0
  const d = fixture(t, {
    crypt,
    request: async (url, cfg) => {
      calls++
      assert.equal(url, 'https://api.deepseek.com/chat/completions')
      assert.equal(cfg.redirect, 'error')
      assert.equal(cfg.headers.Authorization, 'Bearer ' + dummy)
      const json = JSON.parse(cfg.body)
      assert.equal(json.model, 'deepseek-flash')
      assert.equal(json.response_format.type, 'json_object')
      assert.equal(json.messages[1].content, '仅本次差异')
      assert.equal(json.tools, undefined)
      return response('{"中文":"内容"}')
    },
  })
  await assert.rejects(d.review({ prompt: 'test' }), /配置/)
  await assert.rejects(d.configure({ enabled: true }), /配置/)
  await d.configure({ enabled: false, key: dummy })
  await assert.rejects(d.review({ prompt: 'test' }), /配置/)
  assert.equal(calls, 0)
  const pub = await d.configure({ enabled: true })
  assert.ok(!JSON.stringify(pub).includes(dummy))
  assert.ok(!readFileSync(d.file, 'utf8').includes(dummy))
  assert.equal(await d.review({ prompt: '仅本次差异' }), '{"中文":"内容"}')
  await d.configure({ enabled: false, clear: true })
  assert.equal(d.status().configured, false)
  assert.equal(calls, 1)
})
test('empty, truncated, oversized, invalid and provider errors do not expose secrets or approve changes', async (t) => {
  for (const request of [
    async () => response(' '),
    async () => response('{}', 'length'),
    async () => response(dummy),
    async () => response('{"summary":"\\u0073' + dummy.slice(1) + '"}'),
    async () => response('x'.repeat(300000)),
    async () => new Response(dummy, { status: 401 }),
    async () => Response.redirect('https://other.invalid/endpoint'),
    async () => ({ redirected: true, ok: true, body: response('{}').body }),
    async () => {
      throw Object.assign(Error(dummy), { code: 'PROVIDER' })
    },
    async () => {
      throw Error(dummy)
    },
  ]) {
    const d = fixture(t, { crypt, request })
    await d.configure({ key: dummy, enabled: true })
    await assert.rejects(
      d.review({ prompt: 'sample' }),
      (e) => e.code === 'PROVIDER' && !e.message.includes(dummy),
    )
  }
})

test('custom bases and complete chat endpoints resolve to the exact displayed target and model', async (t) => {
  const sent = []
  const request = async (url, options) => {
    sent.push([url, options.redirect, JSON.parse(options.body).model])
    return response('{}')
  }
  const d = fixture(t, { crypt, request })
  const model = 'vendor/task-review:14b'
  for (const [endpoint, base] of [
    ['https://GATEWAY.invalid:443/', 'https://gateway.invalid'],
    ['https://gateway.invalid/v1', 'https://gateway.invalid/v1'],
    ['https://gateway.invalid/team/a-1/v1/chat/completions/', 'https://gateway.invalid/team/a-1/v1'],
    ['http://127.0.0.1:8001/custom/v1/', 'http://127.0.0.1:8001/custom/v1'],
    ['http://localhost:8001/chat/completions', 'http://localhost:8001'],
    ['http://[::1]:8080/v1/', 'http://[::1]:8080/v1'],
  ]) {
    const settings = await d.configure({ key: dummy, enabled: true, endpoint, model })
    const target = base + '/chat/completions'
    assert.deepEqual(settings, {
      enabled: true,
      configured: true,
      endpoint: target,
      model,
      protocol: 'openai',
      client: 'direct',
    })
    const restored = new DeepSeek(join(d.file, '..'), { crypt, request })
    assert.deepEqual(restored.status(), settings)
    await restored.review({ prompt: 'fixture' })
    assert.deepEqual(sent.pop(), [target, 'error', model])
  }
})

test('explicit protocols add /v1 only to bases, preserve complete routes and replace a previous method', async (t) => {
  const d = fixture(t, { crypt, request: async () => assert.fail('unexpected request') })
  for (const [protocol, suffix] of [
    ['openai', '/chat/completions'],
    ['responses', '/responses'],
    ['anthropic', '/messages'],
  ]) {
    for (const [input, prefix] of [
      ['', '/v1'],
      ['/v1/', '/v1'],
      ['/tenant/', '/tenant/v1'],
      ['/team/gateway/v1', '/team/gateway/v1'],
      ['/tenant/v1/chat/completions/', '/tenant/v1'],
      ['/team/v1/responses', '/team/v1'],
      ['/org/v1/messages/', '/org/v1'],
      ['/tenant' + suffix, '/tenant'],
    ]) {
      const origin = 'https://gateway.invalid'
      const opts = { enabled: false, protocol, endpoint: origin + input }
      const result = await d.configure(opts)
      assert.deepEqual(result, {
        configured: false,
        enabled: false,
        model: 'deepseek-flash',
        protocol,
        client: 'direct',
        endpoint: origin + prefix + suffix,
      })
      const reloaded = new DeepSeek(join(d.file, '..'), { crypt })
      assert.deepEqual(reloaded.status(), result)
    }
  }
  const initial = d.status()
  for (const protocol of ['unknown', null, 1, 'constructor', '__proto__', ['openai']]) {
    await assert.rejects(d.configure({ enabled: false, protocol }), /协议/)
    assert.deepEqual(d.status(), initial)
  }
})

const reviewJson = '{"verdict":"pass"}'
test('a saved disabled credential can probe, but review inputs cannot bypass the enable switch', async (t) => {
  let calls = 0
  const d = fixture(t, {
    crypt,
    request: async (url, options) => {
      calls++
      assert.equal(url, 'https://gateway.invalid/v1/chat/completions')
      assert.equal(options.headers.Authorization, 'Bearer ' + dummy)
      assert.equal(JSON.parse(options.body).messages[1].content, 'fixed check')
      return response(reviewJson)
    },
  })
  await assert.rejects(d.probe({ prompt: 'fixture' }), /保存审查密钥/)
  const initial = await d.configure({
    key: dummy,
    enabled: false,
    protocol: 'openai',
    endpoint: 'https://gateway.invalid',
  })
  await assert.rejects(
    d.review({ prompt: 'fixture', probe: true, enabled: true, allowDisabled: true }),
    /启用/,
  )
  assert.equal(await d.probe({ prompt: 'fixed check', endpoint: 'https://untrusted.invalid' }), reviewJson)
  assert.deepEqual(d.status(), initial)
  await assert.rejects(d.review({ prompt: 'fixture' }), /启用/)
  await d.configure({ enabled: false, clear: true })
  await assert.rejects(d.probe({ prompt: 'fixture' }), /保存审查密钥/)
  assert.equal(calls, 1)
})

test('OpenCode receives only the saved target, bound credential, instructions and current prompt', async (t) => {
  const calls = [],
    bindings = []
  const options = {
    crypt: async (value, decrypt, endpoint, protocol) => {
      if (!decrypt) bindings.push([endpoint, protocol])
      return crypt(value, decrypt)
    },
    request: async () => assert.fail('unexpected direct fallback'),
    runOpenCode: async (args) => {
      calls.push(args)
      return '```json\n' + reviewJson + '\n```'
    },
  }
  const d = fixture(t, options)
  const endpoint = 'https://gateway.invalid/team/v1/chat/completions'
  const model = 'org/fixture:fast'
  const initial = await d.configure({ endpoint, model, protocol: 'openai', key: dummy, enabled: false })
  const updated = await d.configure({ client: 'opencode', enabled: false })
  assert.deepEqual(updated, { ...initial, client: 'opencode' })
  const saved = new DeepSeek(join(d.file, '..'), options)
  assert.deepEqual(saved.status(), updated)
  const signal = new AbortController().signal
  await assert.rejects(saved.review({ prompt: 'blocked' }), /启用/)
  assert.equal(await saved.probe({ prompt: 'probe', signal }), reviewJson)
  assert.equal(saved.status().enabled, false)
  await saved.configure({ enabled: true })
  assert.equal(await saved.review({ prompt: 'review', signal }), reviewJson)
  assert.equal(calls.length, 2)
  for (const [i, { prompt, ...args }] of calls.entries()) {
    assert.deepEqual(args, { endpoint, model, key: dummy, signal })
    assert.match(prompt, /独立审查代码.*JSON/)
    assert.ok(prompt.endsWith('\n\n' + (i ? 'review' : 'probe')))
    assert.ok(!prompt.includes(dummy))
  }
  assert.deepEqual(await saved.configure({ client: 'direct', enabled: false }), initial)
  assert.deepEqual(bindings, [[endpoint, 'openai']])
  assert.ok(!readFileSync(saved.file, 'utf8').includes(dummy))
})

test('invalid OpenCode settings cannot reach the CLI or silently fall back to direct', async (t) => {
  let requests = 0
  const options = {
    crypt,
    request: async () => {
      requests++
    },
    runOpenCode: async () => {
      requests++
    },
  }
  const d = fixture(t, options)
  const valid = { client: 'opencode', enabled: true, key: dummy, protocol: 'openai' }
  for (const change of [
    { client: 'invalid' },
    { client: null },
    { protocol: 'responses' },
    { protocol: 'anthropic' },
    ...[
      'org/../review',
      'org/./review',
      'org//review',
      'org/--flag',
      'c:/model',
      'a\\b',
      'name arg',
      '-option',
      'org/%2e%2e/key',
      'a..b',
    ].map((model) => ({ model })),
  ]) {
    await assert.rejects(d.configure({ ...valid, ...change }))
  }
  await d.configure(valid)
  await assert.rejects(d.configure({ enabled: true, endpoint: 'https://new.invalid' }), /重新输入密钥/)
  await assert.rejects(d.probe({ prompt: 'cancelled', signal: AbortSignal.abort() }))
  const raw = JSON.parse(readFileSync(d.file, 'utf8'))
  writeFileSync(d.file, JSON.stringify({ ...raw, model: 'org/../other' }))
  const restored = new DeepSeek(join(d.file, '..'), options)
  assert.equal(restored.status().configured, false)
  await assert.rejects(restored.probe({ prompt: 'bad' }))
  assert.equal(requests, 0)
})

test('CLI results receive strict JSON and disclosure checks, and only safe typed failures are surfaced', async (t) => {
  let answer
  const d = fixture(t, {
    crypt,
    request: async () => assert.fail('unexpected direct fallback'),
    runOpenCode: async () => {
      if (answer instanceof Error) throw answer
      return answer
    },
  })
  await d.configure({ enabled: true, client: 'opencode', key: dummy })
  for (answer of [
    '{}{}',
    'not JSON',
    '{"missing":',
    '{"summary":"' + dummy + '"}',
    '{"summary":"\\u0073' + dummy.slice(1) + '"}',
    JSON.stringify({ summary: 'a'.repeat(300000) }),
    Object.assign(Error(dummy), { code: 'PROVIDER' }),
    Error('sensitive diagnostic'),
  ]) {
    await assert.rejects(
      d.review({ prompt: 'fixture' }),
      (e) =>
        e.code === 'PROVIDER' && !e.message.includes(dummy) && !e.message.includes('sensitive diagnostic'),
    )
  }
  for (const code of ['CONFIG', 'PROVIDER']) {
    answer = Object.assign(Error('OpenCode 测试错误'), { code })
    await assert.rejects(
      d.probe({ prompt: 'fixture' }),
      (e) => e.code === code && e.message === answer.message,
    )
  }
})

test('only one complete JSON object is accepted inside an optional outer Markdown fence', async (t) => {
  let content
  const d = fixture(t, { crypt, request: async () => response(content) })
  await d.configure({ key: dummy, enabled: true })
  for (const fence of ['```json', '```', '```JSON']) {
    content = '  ' + fence + '\r\n' + reviewJson + '\r\n```\n'
    assert.equal(await d.review({ prompt: 'test' }), reviewJson)
  }
  const valid = '```json\n' + reviewJson + '\n```'
  for (content of [
    '说明\n' + valid,
    valid + '\n说明',
    valid + '\n' + valid,
    valid.slice(0, -1),
    '```js\n{}\n```',
    '```json\n{} {}\n```',
    '```\n[]\n```',
    '```json\n{"verdict":"pass"\n```',
    '```json\n{"summary":"\\u0073' + dummy.slice(1) + '"}\n```',
  ]) {
    await assert.rejects(
      d.review({ prompt: 'test' }),
      (e) => e.code === 'PROVIDER' && !e.message.includes(dummy),
    )
  }
})

test('401 and 403 diagnostics distinguish authentication from permissions without quoting provider data', async (t) => {
  let status = 401
  const d = fixture(t, { crypt, request: async () => new Response(dummy, { status }) })
  for (const protocol of ['openai', 'responses', 'anthropic']) {
    await d.configure({ key: dummy, enabled: true, protocol, endpoint: 'https://gateway.invalid/v1' })
    await assert.rejects(d.review({ prompt: 'test' }), (e) => {
      assert.equal(e.code, 'PROVIDER')
      assert.match(e.message, /401.*API Key.*鉴权方式/)
      assert.ok(e.message.includes(protocol === 'anthropic' ? 'x-api-key' : 'Authorization Bearer'))
      return !e.message.includes(dummy)
    })
  }
  status = 403
  await assert.rejects(
    d.review({ prompt: 'test' }),
    (e) => e.code === 'PROVIDER' && /403.*权限.*访问限制/.test(e.message) && !e.message.includes(dummy),
  )
})

const completed = (text) => ({
  status: 'completed',
  output: [
    { type: 'reasoning', summary: [] },
    { type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text }] },
  ],
})
const endTurn = (text) => ({
  role: 'assistant',
  type: 'message',
  stop_reason: 'end_turn',
  content: [
    { type: 'thinking', thinking: 'ignored' },
    { type: 'text', text },
  ],
})

test('Chat Completions, Responses and Messages use distinct headers, payloads and final text', async (t) => {
  const sent = []
  const prompt = '核对变更，返回 JSON'
  const endpoint = 'http://127.0.0.1:9988/gateway'
  const model = 'provider/fixture-review'
  for (const [protocol, route, reply] of [
    ['openai', 'chat/completions', response(reviewJson)],
    ['responses', 'responses', Response.json(completed(reviewJson))],
    ['responses', 'responses', Response.json({ status: 'completed', output_text: reviewJson })],
    ['anthropic', 'messages', Response.json(endTurn(reviewJson))],
  ]) {
    const d = fixture(t, {
      crypt,
      request: async (url, options) => {
        sent.push({ url, ...options })
        return reply
      },
    })
    const settings = await d.configure({ enabled: true, key: dummy, endpoint, protocol, model })
    assert.equal(await d.review({ prompt }), reviewJson)
    const request = sent.pop()
    assert.equal(request.url, endpoint + '/v1/' + route)
    assert.equal(settings.endpoint, request.url)
    assert.equal(request.redirect, 'error')
    assert.equal(request.method, 'POST')
    const { headers } = request
    assert.equal(headers['Content-Type'], 'application/json')
    const body = JSON.parse(request.body)
    assert.ok(!request.body.includes(dummy))
    assert.equal(body.model, model)
    assert.equal(body.stream, false)
    assert.equal(body.tools, undefined)
    if (protocol === 'anthropic') {
      assert.equal(headers.Authorization, undefined)
      assert.equal(headers['x-api-key'], dummy)
      assert.equal(headers['anthropic-version'], '2023-06-01')
      assert.match(body.system, /JSON/)
      assert.deepEqual(body.messages, [{ role: 'user', content: prompt }])
      assert.equal(body.max_tokens, 4096)
      assert.equal(body.response_format, undefined)
      continue
    }
    assert.equal(headers.Authorization, 'Bearer ' + dummy)
    assert.equal(headers['x-api-key'], undefined)
    assert.equal(headers['anthropic-version'], undefined)
    if (protocol === 'responses') {
      assert.equal(body.input, prompt)
      assert.match(body.instructions, /JSON/)
      assert.equal(body.store, false)
      assert.equal(body.messages, undefined)
      assert.equal(body.max_output_tokens, 4096)
      assert.equal(body.text.format.type, 'json_object')
    } else {
      assert.equal(body.messages[1].content, prompt)
      assert.equal(body.response_format.type, 'json_object')
    }
  }
})

test('reject partial, refused, tool-using, credential-echoing and cross-protocol review results', async (t) => {
  const done = completed(reviewJson)
  const msg = endTurn(reviewJson)
  for (const [protocol, data] of [
    ['responses', { ...done, status: 'incomplete' }],
    ['responses', { ...done, incomplete_details: { reason: 'max_output_tokens' } }],
    ['responses', { ...done, output: [...done.output, { type: 'function_call' }] }],
    ['responses', { ...done, output: [{ ...done.output[1], status: 'incomplete' }] }],
    [
      'responses',
      { ...done, output: [{ ...done.output[1], content: [{ type: 'refusal', text: reviewJson }] }] },
    ],
    ['responses', { ...done, output_text: 'different' }],
    ['responses', completed(dummy)],
    ['responses', msg],
    ['anthropic', { ...msg, stop_reason: 'max_tokens' }],
    ['anthropic', { ...msg, stop_reason: 'tool_use' }],
    ['anthropic', { ...msg, content: [...msg.content, { type: 'tool_use' }] }],
    ['anthropic', endTurn(dummy)],
    ['anthropic', done],
    ['openai', { choices: [{ finish_reason: 'stop', message: { content: reviewJson, refusal: 'no' } }] }],
    ['openai', msg],
  ]) {
    const d = fixture(t, { crypt, request: async () => Response.json(data) })
    await d.configure({ key: dummy, enabled: true, protocol, endpoint: 'https://gateway.invalid' })
    await assert.rejects(
      d.review({ prompt: 'fixture' }),
      (e) => e.code === 'PROVIDER' && !e.message.includes(dummy),
    )
  }
})

test('protocol changes require a key, while re-enabling a saved non-chat service preserves its route', async (t) => {
  const d = fixture(t, { crypt })
  const endpoint = 'https://gateway.invalid/custom/v1'
  const status = await d.configure({ enabled: true, endpoint, key: dummy, protocol: 'responses' })
  await assert.rejects(d.configure({ enabled: false, protocol: 'anthropic' }), /重新输入密钥/)
  await assert.rejects(d.configure({ enabled: true, endpoint, protocol: 'openai' }), /重新输入密钥/)
  assert.deepEqual(d.status(), status)
  await d.configure({ enabled: false })
  const restored = new DeepSeek(join(d.file, '..'), { crypt })
  assert.deepEqual(await restored.configure({ enabled: true }), status)
  const changed = await restored.configure({ enabled: true, protocol: 'anthropic', key: dummy })
  assert.equal(changed.endpoint, endpoint + '/messages')
  assert.equal(changed.protocol, 'anthropic')
})

test('changing even the path requires a new credential, changing only the model may reuse it', async (t) => {
  const keys = new Map()
  const requests = []
  const d = fixture(t, {
    crypt: async (value, decrypt) => {
      if (decrypt) return keys.get(value)
      const ref = 'sealed-' + keys.size
      keys.set(ref, value)
      return ref
    },
    request: async (url, options) => {
      requests.push([url, options.headers.Authorization, JSON.parse(options.body).model])
      return response('{}')
    },
  })
  const initial = await d.configure({ key: dummy, enabled: true, endpoint: 'https://proxy.invalid/v1' })
  const endpoint = 'https://proxy.invalid/other/v1'
  await assert.rejects(d.configure({ enabled: true, model: dummy }))
  for (const enabled of [false, true]) {
    await assert.rejects(d.configure({ endpoint, enabled }), /重新输入/)
    assert.deepEqual(d.status(), initial)
  }
  await d.configure({ endpoint: 'https://proxy.invalid/v1/', enabled: true, model: 'reviewer' })
  await d.review({ prompt: 'fixture' })
  const other = 'new-credential-only'
  await d.configure({ endpoint, enabled: true, key: other })
  await d.review({ prompt: 'fixture' })
  assert.deepEqual(requests, [
    [initial.endpoint, 'Bearer ' + dummy, 'reviewer'],
    [endpoint + '/chat/completions', 'Bearer ' + other, 'reviewer'],
  ])
  for (const key of [dummy, other]) {
    assert.ok(!JSON.stringify(d.status()).includes(key))
    assert.ok(!readFileSync(d.file, 'utf8').includes(key))
  }
})

test('unsafe addresses, misplaced keys and invalid model names are rejected without disclosure', async (t) => {
  const d = fixture(t, { crypt, request: async () => assert.fail('unexpected request') })
  const defaults = d.status()
  const addresses = [
    '',
    null,
    42,
    'file:///tmp/key',
    'http://example.invalid',
    'http://127.0.0.1.example.invalid',
    'http://localhost.example.invalid',
    'http://[::2]:1010',
    'https://example.invalid/?',
    'https://user:' + dummy + '@example.invalid',
    'https://@example.invalid/',
    'https://gateway.invalid/?key=' + dummy,
    'https://gateway.invalid/#' + dummy,
    'https://gateway.invalid/' + dummy,
    'https://gateway.invalid/sk-should-not-be-in-path',
    'https://gateway.invalid/invalid%0aheader',
    'https://gateway.invalid\\other',
  ]
  for (const setting of [
    ...addresses.map((endpoint) => ({ endpoint })),
    ...['', null, '<img>', dummy, 'sk-should-not-be-in-body', 'a\nb'].map((model) => ({ model })),
  ]) {
    await assert.rejects(
      d.configure({ key: dummy, enabled: true, ...setting }),
      (e) => !e.message.includes(dummy),
    )
    assert.deepEqual(d.status(), defaults)
  }
})

test('legacy settings resolve to the official address and invalid persisted targets fail closed', async (t) => {
  const d = fixture(t, { crypt })
  const old = { enabled: true, protectedKey: 'sealed' }
  const load = (fields) => {
    writeFileSync(d.file, JSON.stringify({ ...old, ...fields }))
    return new DeepSeek(join(d.file, '..'), { crypt, request: async () => assert.fail('unexpected request') })
  }
  assert.deepEqual(load({}).status(), {
    enabled: true,
    configured: true,
    model: 'deepseek-flash',
    protocol: 'openai',
    client: 'direct',
    endpoint: 'https://api.deepseek.com/chat/completions',
  })
  const legacy = load({ endpoint: 'https://gateway.invalid/custom/chat/completions' })
  assert.equal(legacy.status().protocol, 'openai')
  const same = await legacy.configure({ enabled: true, protocol: 'openai' })
  assert.equal(same.endpoint, 'https://gateway.invalid/custom/chat/completions')
  assert.equal(load({ protocol: 'unknown' }).status().enabled, false)
  const invalid = load({ endpoint: 'https://host.invalid/?secret=' + dummy })
  assert.equal(invalid.status().enabled, false)
  assert.ok(!JSON.stringify(invalid.status()).includes(dummy))
  await assert.rejects(invalid.review({ prompt: 'fixture' }), (e) => e.code === 'CONFIG')
})

test('config changes while unlocking or reviewing invalidate the in-flight operation', async (t) => {
  for (const afterSend of [false, true]) {
    const gate = Promise.withResolvers()
    const started = Promise.withResolvers()
    let count = 0
    const d = fixture(t, {
      crypt: async (_, decrypt) => {
        if (!decrypt) return 'sealed'
        if (!afterSend) {
          started.resolve()
          await gate.promise
        }
        return dummy
      },
      request: async () => {
        count++
        started.resolve()
        await gate.promise
        return response('{}')
      },
    })
    await d.configure({ key: dummy, enabled: true })
    const pending = d.review({ prompt: 'fixture' })
    await started.promise
    await d.configure({ enabled: false })
    gate.resolve()
    await assert.rejects(pending, (e) => e.code === 'CONFIG')
    assert.equal(count, afterSend ? 1 : 0)
  }
})

test(
  'local Windows protected credential survives a reload without entering state or plaintext storage',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const d = fixture(t, {
      request: async () => {
        throw Error('unexpected')
      },
    })
    await d.configure({ enabled: true, key: dummy })
    assert.ok(!readFileSync(d.file, 'utf8').includes(dummy))
    const restored = new DeepSeek(join(d.file, '..'), {
      request: async (_, opts) => {
        assert.equal(opts.headers.Authorization, 'Bearer ' + dummy)
        return response('{}')
      },
      runOpenCode: async ({ key }) => {
        assert.equal(key, dummy)
        return reviewJson
      },
    })
    assert.equal(await restored.review({ prompt: 'sample' }), '{}')
    const saved = JSON.parse(readFileSync(d.file, 'utf8'))
    await restored.configure({ client: 'opencode', enabled: false })
    assert.equal(JSON.parse(readFileSync(d.file, 'utf8')).protectedKey, saved.protectedKey)
    assert.equal(await restored.probe({ prompt: 'fixture' }), reviewJson)
    saved.endpoint = 'https://other.invalid/v1'
    writeFileSync(d.file, JSON.stringify(saved))
    let calls = 0
    const altered = new DeepSeek(join(d.file, '..'), {
      request: async () => {
        calls++
        return response('{}')
      },
    })
    await assert.rejects(altered.review({ prompt: 'fixture' }), (e) => e.code === 'CONFIG')
    assert.equal(calls, 0)
  },
)

import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { delimiter, dirname, isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'
import { readOpenCodeResult } from '../lib/opencode-review.mjs'

const events = (...items) => items.map((item) => JSON.stringify(item)).join('\r\n')
const start = { type: 'step_start' }
const text = (value) => ({ type: 'text', part: { text: value } })
const finish = (reason) => ({ type: 'step_finish', part: { reason } })
const complete = finish('stop')
const result = text('{"verdict":"pass"}')
const privateData = 'fixture-private-detail'

test('OpenCode extracts only the completed answer and ignores reasoning events', () => {
  const raw = events(
    start,
    { type: 'reasoning', part: { text: privateData } },
    text('  {"summary":"检查'),
    text('完成"} '),
    complete,
  )
  assert.equal(readOpenCodeResult('\n' + raw + '\n'), '{"summary":"检查完成"}')
})

test('OpenCode rejects empty, malformed, truncated and interrupted event streams', () => {
  for (const raw of [
    '',
    events(start),
    events(start, result),
    events(start, complete),
    events(start, text('  '), complete),
    events(start, result, finish('length')),
    events(start, result, finish('tool-calls')),
    events(start, result, finish('error')),
    events(start, result, finish(undefined)),
    events(start, result, complete) + '\n' + privateData,
  ]) {
    assert.throws(
      () => readOpenCodeResult(raw),
      (e) => e.code === 'PROVIDER' && !e.message.includes(privateData),
    )
  }
})

test('OpenCode rejects tools, errors and unknown events even alongside a complete answer', () => {
  for (const type of ['tool_use', 'tool_call', 'tool_result', 'error', 'permission', 'unknown']) {
    const item = { type, part: { text: privateData }, error: { message: privateData } }
    for (const raw of [events(start, item, result, complete), events(start, result, complete, item)]) {
      assert.throws(
        () => readOpenCodeResult(raw),
        (e) => e.code === 'PROVIDER' && !e.message.includes(privateData),
      )
    }
  }
})

test('OpenCode requires exactly one started step, text inside that step and a final stop', () => {
  const reasoning = { type: 'reasoning', part: { text: privateData } }
  for (const sequence of [
    [result, complete],
    [result, start, result, complete],
    [reasoning, start, result, complete],
    [start, start, result, complete],
    [start, result, complete, start],
    [start, result, complete, result],
    [start, result, complete, reasoning],
    [start, result, complete, complete],
    [start, result, complete, start, result, complete],
    [start, result, finish('length'), complete],
    [start, finish('tool-calls'), start, result, complete],
    [start, complete, result],
  ]) {
    assert.throws(
      () => readOpenCodeResult(events(...sequence)),
      (e) => e.code === 'PROVIDER',
    )
  }
})

test('malformed OpenCode events cannot become answer text through implicit conversion', () => {
  for (const item of [
    null,
    { type: 'text' },
    text(undefined),
    text(null),
    text(42),
    text(true),
    text([privateData]),
    text({}),
  ]) {
    assert.throws(
      () => readOpenCodeResult(events(start, result, item, complete)),
      (e) => e.code === 'PROVIDER' && !e.message.includes(privateData),
    )
  }
})

function cliDirectory() {
  for (const dir of (process.env.PATH || '').split(delimiter)) {
    if (!isAbsolute(dir)) continue
    for (const candidate of [dir, join(dir, 'node_modules/opencode-ai/bin')]) {
      if (existsSync(join(candidate, 'opencode.exe'))) return candidate
    }
  }
}

async function loopback(t, handler, connect) {
  const server = createServer(handler)
  if (connect) server.on('connect', connect)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  return 'http://127.0.0.1:' + server.address().port
}

function sendCompletion(res, model, answer) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-store',
    Connection: 'close',
  })
  const chunk = (delta, finish_reason = null) => {
    const payload = {
      id: 'chatcmpl-fixture',
      object: 'chat.completion.chunk',
      created: Math.floor(Date.now() / 1000),
      model,
      choices: [{ index: 0, delta, finish_reason }],
    }
    res.write('data: ' + JSON.stringify(payload) + '\n\n')
  }
  chunk({ role: 'assistant' })
  chunk({ content: answer.slice(0, 12) })
  chunk({ content: answer.slice(12) })
  chunk({}, 'stop')
  res.end('data: [DONE]\n\n')
}

test(
  'isolated Windows OpenCode CLI posts directly to a loopback Chat Completions gateway without tools',
  {
    skip: process.platform !== 'win32' || process.env.AD_NATIVE_TEST !== '1',
    timeout: 60000,
  },
  async (t) => {
    const cli = cliDirectory()
    if (!cli) return t.skip('OpenCode CLI is not installed')
    const key = 'fixture-' + randomUUID()
    const model = 'local-review-fixture'
    const prompt = 'Return only the JSON review for fixture ' + randomUUID()
    const answer = JSON.stringify({ verdict: 'pass', summary: '本地模拟', marker: randomUUID() })
    let proxied = 0
    const proxy = await loopback(
      t,
      (_, res) => {
        proxied++
        res.writeHead(502).end()
      },
      (_, socket) => {
        proxied++
        socket.destroy()
      },
    )
    const calls = []
    const path = '/gateway/team/v1/chat/completions'
    const gateway = await loopback(t, async (req, res) => {
      const chunks = []
      for await (const data of req) chunks.push(data)
      const raw = Buffer.concat(chunks).toString('utf8')
      let body
      try {
        body = JSON.parse(raw)
      } catch {
        body = {}
      }
      // Keep diagnostics independent of HTTP bodies, headers and CLI output.
      calls.push({
        destination: req.method === 'POST' && req.url === path,
        authenticated: req.headers.authorization === 'Bearer ' + key && !req.headers['proxy-authorization'],
        model: body.model === model,
        streamed: body.stream === true,
        noTools: body.tools === undefined,
        noToolRequest: body.tool_choice == null || body.tool_choice === 'none',
        prompt: body.messages?.some((m) => m.role === 'user' && JSON.stringify(m.content).includes(prompt)),
        secretAbsent: !raw.includes(key),
      })
      sendCompletion(res, model, answer)
    })

    // The production adapter creates a disposable HOME, cwd and XDG profile.
    // Also isolate the test process from the user's CLI/API and proxy settings.
    const module = new URL('../lib/opencode-review.mjs', import.meta.url).href
    const source = [
      'import {runOpenCodeReview} from ' + JSON.stringify(module),
      'const options = ' + JSON.stringify({ endpoint: gateway + path, model, prompt }),
      'const result = await runOpenCodeReview({...options,key:process.env.FIXTURE_KEY,signal:AbortSignal.timeout(35000)})',
      'process.stdout.write(result)',
    ].join('\n')
    const system = process.env.SystemRoot || 'C:\\Windows'
    const env = {
      SystemRoot: system,
      WINDIR: system,
      SystemDrive: process.env.SystemDrive,
      ComSpec: join(system, 'System32', 'cmd.exe'),
      PATHEXT: '.EXE;.CMD;.BAT',
      PATH: [cli, dirname(process.execPath), join(system, 'System32')].join(delimiter),
      TEMP: tmpdir(),
      TMP: tmpdir(),
      FIXTURE_KEY: key,
      HTTP_PROXY: proxy,
      HTTPS_PROXY: proxy,
      ALL_PROXY: proxy,
      NO_PROXY: '',
      NODE_USE_ENV_PROXY: '1',
    }
    const { stdout } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', source], {
      env,
      cwd: tmpdir(),
      windowsHide: true,
      shell: false,
      timeout: 50000,
      maxBuffer: 65536,
    })
    assert.equal(proxied, 0)
    assert.deepEqual(calls, [
      {
        destination: true,
        authenticated: true,
        model: true,
        streamed: true,
        noTools: true,
        noToolRequest: true,
        prompt: true,
        secretAbsent: true,
      },
    ])
    assert.equal(stdout, answer)
  },
)

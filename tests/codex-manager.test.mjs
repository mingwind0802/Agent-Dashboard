import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { PassThrough } from 'node:stream'
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { basename, dirname, resolve, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  mkdirSync,
  realpathSync,
  rmSync,
  mkdtempSync,
  writeFileSync,
  readFileSync,
  readdirSync,
} from 'node:fs'
import { CodexManager, codexBinary, codexCatalog } from '../lib/codex-manager.mjs'

const app = fileURLToPath(new URL('../', import.meta.url))
const work = basename(dirname(app)) === 'outputs' ? resolve(app, '../../work') : resolve('work')
const id = 'gpt-test'
const decision = { intent: 'status', complex: false, reply: '正在分析当前状态。', target: 'H12' }
const data = { input: '查看模拟进度', destinations: [{ id: 'H12' }] }
function fixture(t) {
  mkdirSync(work, { recursive: true })
  const parent = realpathSync(work)
  const temp = mkdtempSync(join(parent, 'codex-manager-test-'))
  const home = join(temp, 'manager'),
    root = join(temp, 'cli')
  mkdirSync(root)
  const model = {
    slug: id,
    display_name: 'GPT test',
    visibility: 'list',
    supported_in_api: true,
    supported_reasoning_levels: [{ effort: 'low' }, { effort: 'high' }, { effort: 'unsafe' }],
    default_reasoning_level: 'low',
  }
  writeFileSync(
    join(root, 'models_cache.json'),
    JSON.stringify({
      models: [
        model,
        { ...model, slug: 'hidden', visibility: 'hide' },
        { ...model, slug: '-c unknown' },
        { ...model, slug: 'missing', supported_in_api: false },
      ],
    }),
  )
  writeFileSync(join(root, 'auth.json'), '{}')
  const child = new EventEmitter()
  Object.assign(child, {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill: () => {
      child.killed = true
      queueMicrotask(() => child.emit('close', null))
    },
  })
  const calls = []
  const opts = {
    home,
    root,
    model: id,
    effort: 'low',
    exe: 'test.exe',
    launch: (file, args, options) => {
      calls.push({ file, args, options })
      return child
    },
  }
  t.after(() => {
    if (
      dirname(temp) === parent &&
      basename(temp).startsWith('codex-manager-test-') &&
      realpathSync(temp) === temp
    )
      rmSync(temp, { recursive: true, force: true, maxRetries: 4 })
  })
  const manager = new CodexManager(opts)
  t.after(() => manager.close())
  const emit = (...entries) => child.stdout.write(entries.map((v) => JSON.stringify(v)).join('\r\n') + '\n')
  const start = () => emit({ type: 'thread.started', thread_id: 'thread1' }, { type: 'turn.started' })
  const complete = (d) => {
    emit(
      { type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify(d) } },
      { type: 'turn.completed' },
    )
    child.emit('close', 0)
  }
  return { manager, opts, calls, child, emit, start, complete }
}

test('catalog exposes only choices from the local visible model cache', async (t) => {
  const { opts } = fixture(t)
  const c = await codexCatalog(opts)
  assert.equal(c.id, 'codex')
  assert.deepEqual(
    c.accounts.map((v) => [v.id, v.configured]),
    [['default', true]],
  )
  assert.deepEqual(c.models, [{ id, name: 'GPT test', efforts: ['low', 'high'], defaultEffort: 'low' }])
})
test('Codex receives only a structured request via stdin and has no shell, MCP, tools, hooks, plugins or session output', async (t) => {
  const { manager, opts, calls, child, start, complete } = fixture(t)
  const p = manager.decide({ kind: 'ssh', alias: 'remote' }, data)
  const { file, args, options } = calls[0]
  assert.equal(file, 'test.exe')
  assert.equal(options.shell, false)
  assert.equal(options.windowsHide, true)
  assert.equal(options.env.CODEX_HOME, opts.root)
  assert.equal(options.env.OPENAI_BASE_URL, undefined)
  assert.equal(options.env.CODEX_API_KEY, undefined)
  assert.equal(options.env.NODE_OPTIONS, undefined)
  assert.equal(dirname(options.cwd), opts.home)
  assert.deepEqual(JSON.parse(child.stdin.read().toString()), data)
  assert.equal(args.join(' ').includes(data.input), false)
  for (const s of [
    'exec',
    '--ignore-user-config',
    '--ignore-rules',
    '--ephemeral',
    '--strict-config',
    '--output-schema',
    '--json',
    'read-only',
    'mcp_servers={}',
    'approval_policy="never"',
    'web_search="disabled"',
    'features.plugins=false',
    'features.apps=false',
    'features.shell_tool=false',
    'features.hooks=false',
    'features.unified_exec=false',
    'features.multi_agent=false',
    'features.code_mode=false',
    'model_reasoning_effort="low"',
  ])
    assert.ok(args.includes(s), s)
  assert.equal(args.at(-1), '-')
  const model = JSON.parse(readFileSync(join(options.cwd, 'models.json'))).models[0]
  assert.equal(model.shell_type, 'disabled')
  assert.equal(model.apply_patch_tool_type, null)
  assert.deepEqual(model.experimental_supported_tools, [])
  assert.match(model.base_instructions, /项目经理/)
  assert.ok(!model.base_instructions.includes(data.input))
  await assert.rejects(manager.decide(null, data), /上一条/)
  start()
  complete(decision)
  assert.deepEqual(await p, decision)
  assert.deepEqual(readdirSync(opts.home), [])
  assert.equal(manager.status.ok, true)
})
test('Terra naming checks both local catalogs and never substitutes a different model or effort', async (t) => {
  const { opts, calls, start, complete } = fixture(t)
  const model = 'gpt-6.1-terra'
  const worker = new CodexManager({ ...opts, model, naming: true })
  const items = [{ id: 'N1', title: 'Check invoice' }]
  const file = join(opts.root, 'models_cache.codex_work_desktop.json')
  const catalog = (effort) => writeFileSync(file, JSON.stringify({
    models: [{
      slug: model,
      visibility: 'list',
      supported_reasoning_levels: [{ effort }],
      use_responses_lite: true,
    }],
  }))
  await assert.rejects(worker.decide(null, { items }), /目录/)
  catalog('high')
  await assert.rejects(worker.decide(null, { items }), /目录/)
  assert.equal(calls.length, 0)
  catalog('low')
  assert.deepEqual((await codexCatalog(opts)).models.map((m) => m.id), [id])
  const pending = worker.decide(null, { items })
  const { args, options } = calls[0]
  assert.equal(args[args.indexOf('--model') + 1], model)
  assert.ok(args.includes('model_reasoning_effort="low"'))
  assert.equal(JSON.parse(readFileSync(join(options.cwd, 'models.json'))).models[0].use_responses_lite, true)
  start()
  complete({ items: [] })
  assert.deepEqual(await pending, [])
})
test('Codex naming uses an isolated schema, with the same ephemeral read-only environment', async (t) => {
  const items = [{ id: 'N1', title: 'Check invoice layout' }]
  const names = [{ id: 'N1', taskTitle: '核对账单排版问题', sessionTitle: '检查发票布局' }]
  for (const response of [
    { items: names },
    decision,
    { items: names, intent: 'dispatch' },
    { items: [{ ...names[0], command: 'echo' }] },
    { items: [{ ...names[0], taskTitle: 3 }] },
  ]) {
    const { opts, calls, child, start, complete } = fixture(t)
    const worker = new CodexManager({ ...opts, naming: true })
    t.after(() => worker.close())
    const p = worker.decide(null, { items })
    const { args, options } = calls[0]
    assert.deepEqual(JSON.parse(child.stdin.read().toString()), { items })
    assert.ok(args.includes('read-only') && args.includes('--ephemeral'))
    const schema = JSON.parse(readFileSync(join(options.cwd, 'schema.json')))
    assert.deepEqual(schema.required, ['items'])
    assert.deepEqual(schema.properties.items.items.required, ['id', 'taskTitle', 'sessionTitle'])
    const role = readFileSync(join(options.cwd, 'role.md'), 'utf8')
    assert.match(role, /中文名称/)
    assert.doesNotMatch(role, /dispatch|target/)
    assert.equal(
      JSON.parse(readFileSync(join(options.cwd, 'models.json'))).models[0].base_instructions,
      role,
    )
    start()
    complete(response)
    if (response.items === names && !response.intent) assert.deepEqual(await p, names)
    else await assert.rejects(p, /协议/)
    assert.deepEqual(readdirSync(opts.home), [])
  }
})
test('Codex side chat pins the answer-only role and rejects actions, tools and naming replies', async (t) => {
  const question = { source: { text: '还在确认登录情况' }, prior: [], question: '这个意思是？' }
  const answer = '目前没有证据表明已完成登录。'
  for (const output of [{ answer }, decision, { answer, command: 'noop' }, { items: [] }, null]) {
    const { opts, calls, start, child, complete, emit } = fixture(t)
    const worker = new CodexManager({ ...opts, side: true })
    t.after(() => worker.close())
    const p = worker.decide(null, question)
    const { args, options } = calls[0]
    assert.ok(args.includes('--ephemeral') && args.includes('read-only'))
    assert.deepEqual(JSON.parse(child.stdin.read().toString()), question)
    const schema = JSON.parse(readFileSync(join(options.cwd, 'schema.json')))
    assert.equal(schema.additionalProperties, false)
    assert.deepEqual(schema.required, ['answer'])
    assert.deepEqual(schema.properties, { answer: { type: 'string' } })
    const role = readFileSync(join(options.cwd, 'role.md'), 'utf8')
    assert.match(role, /只读问答/)
    assert.doesNotMatch(role, /taskTitle|intent|确认登录情况/)
    const descriptor = JSON.parse(readFileSync(join(options.cwd, 'models.json'))).models[0]
    assert.equal(descriptor.base_instructions, role)
    assert.equal(descriptor.shell_type, 'disabled')
    start()
    if (output) complete(output)
    else emit({ type: 'item.started', item: { type: 'tool_call' } })
    if (output?.answer && !output.command) assert.equal(await p, answer)
    else await assert.rejects(p, /协议/)
    assert.deepEqual(readdirSync(opts.home), [])
  }
})
test('invalid settings never launch, tool attempts and invented targets never produce a dispatch', async (t) => {
  for (const override of [{ model: 'unknown' }, { effort: 'max' }]) {
    const { opts, calls } = fixture(t)
    await assert.rejects(new CodexManager({ ...opts, ...override }).decide(null, data))
    assert.equal(calls.length, 0)
  }
  for (const type of [
    'command_execution',
    'tool_call',
    'file_change',
    'mcp_tool_call',
    'web_search',
    'collab_tool_call',
  ]) {
    const { manager, emit, start, child } = fixture(t)
    const p = manager.decide(null, data)
    start()
    emit({ type: 'item.started', item: { type } })
    await assert.rejects(p, /协议/)
    assert.equal(child.killed, true)
    assert.equal(manager.status.ok, false)
  }
  for (const invalid of [
    { ...decision, target: 'H666' },
    { ...decision, extra: 'x' },
  ]) {
    const { manager, start, complete } = fixture(t)
    const p = manager.decide(null, data)
    start()
    complete(invalid)
    await assert.rejects(p, /协议/)
  }
})
test('close aborts the manager child only, with no replay or raw error output', async (t) => {
  const { manager, child, calls } = fixture(t)
  const p = manager.decide(null, data)
  child.stderr.write('sensitive sample')
  manager.close()
  await assert.rejects(p, /关闭/)
  assert.equal(child.killed, true)
  assert.equal(calls.length, 1)
  assert.equal(JSON.stringify(manager.status).includes('sensitive'), false)
})
test('cancellation and timeout wait for a child to release its working directory', async (t) => {
  for (const cancel of [true, false]) {
    const { manager, child, calls, opts } = fixture(t)
    const killed = once(child, 'killed')
    child.kill = () => child.emit('killed')
    if (!cancel) manager.timeout = 10
    const pending = manager.decide(null, data)
    if (cancel) manager.close()
    await killed
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(readdirSync(calls[0].options.cwd).length, 3)
    child.emit('close', null)
    await assert.rejects(pending, cancel ? /关闭/ : /超时/)
    assert.deepEqual(readdirSync(opts.home), [])
  }
})
test('a broken Codex input pipe preserves login and quota diagnostics, never a success', async (t) => {
  for (const [stderr, expected] of [['401 authentication', /登录/], ['429', /额度/], ['', /失败/]]) {
    const { manager, child, start, complete } = fixture(t)
    const pending = manager.decide(null, data)
    child.stdin.emit('error', Error('EPIPE'))
    child.stderr.write(stderr)
    start()
    complete(decision)
    await assert.rejects(pending, expected)
  }
})
test('nonempty global instructions block launch without changing the user profile', async (t) => {
  for (const name of ['AGENTS.md', 'AGENTS.override.md']) {
    const { opts, manager, calls } = fixture(t)
    const path = join(opts.root, name)
    writeFileSync(path, 'must-not-inherit-this-instruction')
    await assert.rejects(manager.decide(null, data), /全局指令/)
    assert.equal(calls.length, 0)
    assert.equal(readFileSync(path, 'utf8'), 'must-not-inherit-this-instruction')
    assert.equal(readFileSync(join(opts.root, 'auth.json'), 'utf8'), '{}')
  }
})
const exe = await codexBinary()
test(
  'real Windows CLI with synthetic home sends a structured request with an empty tools list to a mock provider',
  {
    skip: !exe,
    timeout: 20000,
  },
  async (t) => {
    const { opts } = fixture(t)
    writeFileSync(join(opts.root, 'AGENTS.md'), '')
    mkdirSync(opts.home, { recursive: true })
    mkdirSync(join(opts.home, '.git'))
    writeFileSync(join(opts.home, 'AGENTS.md'), 'must-not-inherit-this-instruction')
    writeFileSync(join(opts.root, 'config.toml'), 'model = "must-not-inherit-this-model"\n')
    const calls = []
    const server = createServer((req, res) => {
      let raw = ''
      req.setEncoding('utf8')
      req.on('data', (part) => (raw += part))
      req.on('end', () => {
        calls.push(JSON.parse(raw))
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        const message = {
          id: 'msg_1',
          type: 'message',
          role: 'assistant',
          status: 'completed',
          content: [{ type: 'output_text', text: JSON.stringify(decision), annotations: [] }],
        }
        const emit = (e) => res.write('event: ' + e.type + '\ndata: ' + JSON.stringify(e) + '\n\n')
        emit({ type: 'response.created', response: { id: 'resp_1', status: 'in_progress' } })
        emit({
          type: 'response.output_item.added',
          output_index: 0,
          item: { ...message, status: 'in_progress', content: [] },
        })
        emit({ type: 'response.output_item.done', output_index: 0, item: message })
        emit({
          type: 'response.completed',
          response: { id: 'resp_1', status: 'completed', output: [message] },
        })
        res.end()
      })
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    t.after(() => server.close())
    const launch = (file, args, options) => {
      const flags = [
        'model_provider="mock"',
        'model_providers.mock.name="mock"',
        'model_providers.mock.base_url="http://127.0.0.1:' + server.address().port + '/v1"',
        'model_providers.mock.wire_api="responses"',
      ]
      const env = { ...options.env, USERPROFILE: opts.root, APPDATA: opts.root, LOCALAPPDATA: opts.root }
      return spawn(file, [...args.slice(0, -1), ...flags.flatMap((f) => ['-c', f]), '-'], {
        ...options,
        env,
        timeout: 10000,
      })
    }
    const manager = new CodexManager({ ...opts, exe, launch })
    t.after(() => manager.close())
    const out = await manager.decide(null, data)
    assert.deepEqual(out, decision)
    assert.equal(calls.length, 1)
    const body = calls[0]
    assert.deepEqual(body.tools || [], [])
    assert.doesNotMatch(JSON.stringify(body), /must-not-inherit/)
    assert.equal(body.store, false)
    assert.equal(body.model, id)
    assert.equal(body.reasoning.effort, 'low')
    assert.equal(body.text.format.type, 'json_schema')
    assert.match(
      body.instructions || JSON.stringify(body.input.filter((v) => v.role === 'developer')),
      /项目经理/,
    )
  },
)

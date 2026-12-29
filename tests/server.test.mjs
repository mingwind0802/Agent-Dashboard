import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createServer, request } from 'node:http'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { fresh } from '../lib/dispatch.mjs'
import { saveState } from '../lib/state-file.mjs'
import { readdirSync, renameSync } from 'node:fs'
import { tmpdir } from 'node:os'

const app = fileURLToPath(new URL('../', import.meta.url))
const work = basename(dirname(app)) === 'outputs' ? resolve(app, '../../work') : resolve('work')
const address = '127.0.0.1'

test('state writes retry sharing failures and preserve the last good file on failure', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'ad-state-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const file = join(root, 'state.json')
  saveState(file, { n: 1 })
  let attempts = 0
  saveState(file, { n: 2 }, (temp, target) => {
    if (++attempts < 3) throw Object.assign(Error('locked'), { code: attempts === 1 ? 'EPERM' : 'EBUSY' })
    renameSync(temp, target)
  })
  assert.equal(attempts, 3)
  assert.throws(
    () =>
      saveState(file, { n: 3 }, () => {
        throw Error('failed')
      }),
    /failed/,
  )
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), { n: 2 })
  assert.deepEqual(readdirSync(root), ['state.json'])
})

async function freePort() {
  const probe = createServer()
  probe.listen(0, address)
  await once(probe, 'listening')
  const { port } = probe.address()
  await new Promise((resolve) => probe.close(resolve))
  return port
}

test(
  'real dispatch HTTP server isolates credentials, rejects cross-origin requests and answers status without dispatching',
  {
    skip: process.env.AD_NATIVE_TEST !== '1',
    timeout: 30000,
  },
  async (t) => {
    await mkdir(work, { recursive: true })
    const parent = await realpath(work)
    const data = await mkdtemp(join(parent, 'ad-server-test-'))
    const store = join(data, 'state.json')
    const port = await freePort()
    const origin = 'http://' + address + ':' + port
    let child, closed
    async function stop() {
      if (!child) return
      if (child.exitCode === null && child.signalCode === null) child.kill()
      await closed
      child = null
    }
    t.after(async () => {
      await stop()
      if (
        dirname(data) === parent &&
        basename(data).startsWith('ad-server-test-') &&
        (await realpath(data)) === data
      ) {
        await rm(data, { recursive: true, force: true, maxRetries: 3 })
      }
    })

    // A fresh plan is visible to the HTTP reader before the scheduler's next
    // poll. Stub only the Deck transport inside this isolated child process.
    const pending = { id: 'isolated-pending', tool: 'codex', path: '/preview', status: 'idle' }
    const delivery = 'PLAN-live123\n先核对预览状态\nEND-live123'
    const transport = `
      import { Deck } from ${JSON.stringify(new URL('../lib/deck.mjs', import.meta.url).href)}
      import { DeepSeek } from ${JSON.stringify(new URL('../lib/deepseek.mjs', import.meta.url).href)}
      // Child processes are forbidden by the isolated HTTP test. The real
      // Windows credential round trip has its own test in deepseek.test.mjs.
      const configure = DeepSeek.prototype.configure
      const check = (prompt) => {
        if(!prompt.startsWith('连接测试。')) throw Error('Unexpected probe')
        const data=JSON.parse(prompt.slice(prompt.indexOf('{')))
        if(Object.keys(data).length!==1 || !/^[0-9a-f]{16}$/.test(data.probe))throw Error('Unexpected payload')
        return JSON.stringify({probe:data.probe})
      }
      DeepSeek.prototype.review = async () => { throw Error('Unexpected production review') }
      DeepSeek.prototype.configure = function (p) {
        this.crypt=async()=> 'opaque-test-value'
        this.request=async (url, options) => {
          if(this.status().client !== 'direct' || url!==this.status().endpoint) throw Error('Unexpected endpoint')
          const payload = JSON.parse(options.body)
          const content = check(payload.messages.at(-1).content)
          const result = {choices:[{finish_reason:'stop',message:{content}}]}
          return {status:200,ok:true,body:[Buffer.from(JSON.stringify(result))]}
        }
        this.runOpenCode=async ({prompt,endpoint,key,model}) => {
          const saved = this.status()
          if(saved.client!=='opencode' || endpoint!==saved.endpoint || model!==saved.model ||
              key!=='opaque-test-value' || !prompt.startsWith('独立审查代码')) throw Error('Unexpected CLI request')
          return check(prompt.slice(prompt.indexOf('连接测试。')))
        }
        return configure.call(this,p)
      }
      const pending = ${JSON.stringify(pending)}
      Deck.prototype.show = async (host, id) => {
        if (host.id !== 'local' || id !== pending.id) throw Error('Unexpected test session')
        return pending
      }
      Deck.prototype.output = async (host, id) => {
        if (host.id !== 'local' || id !== pending.id) throw Error('Unexpected test output')
        return ${JSON.stringify(delivery)}
      }
      Deck.prototype.launch = async () => { throw Error('Unexpected worker launch') }
    `
    // Start the production entry point. Even a regression in the QA gate cannot
    // launch WSL, SSH, a model CLI or the user's browser in this child.
    const launch = async () => {
      child = spawn(
        process.execPath,
        [
          '--permission',
          '--allow-fs-read=' + app,
          '--allow-fs-read=' + data,
          '--allow-fs-write=' + data,
          '--import=data:text/javascript,' + encodeURIComponent(transport),
          join(app, 'server.mjs'),
        ],
        {
          cwd: app,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'ignore'],
          env: {
            ...process.env,
            NODE_OPTIONS: '',
            AD_DISPATCH_QA: '1',
            AD_DISPATCH_DATA: data,
            AD_DISPATCH_TEST_PORT: String(port),
          },
        },
      )
      closed = once(child, 'close')
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(Error('Test HTTP server did not bind its isolated port')), 8000)
        let seen = ''
        child.stdout.on('data', (chunk) => {
          seen = (seen + chunk).slice(-1024)
          if (seen.includes(origin + '/dispatch/')) {
            clearTimeout(timer)
            resolve()
          }
        })
        closed.then(() => {
          clearTimeout(timer)
          reject(Error('Test HTTP server exited before startup'))
        }, reject)
      })
    }

    function api(op, body = {}, options = {}) {
      const headers = { 'content-type': options.type || 'application/json' }
      if (!options.omitOrigin) headers.origin = options.origin || origin
      if (options.cookie) headers.cookie = options.cookie
      if (options.host) headers.host = options.host
      return new Promise((resolve, reject) => {
        const req = request(
          { hostname: address, port, path: '/dispatch/api/' + op, method: 'POST', headers, agent: false },
          (res) => {
            let text = ''
            res.setEncoding('utf8')
            res.on('data', (chunk) => {
              text += chunk
            })
            res.once('error', reject)
            res.once('end', () => resolve({ status: res.statusCode, headers: res.headers, text }))
          },
        )
        req.once('error', reject)
        req.setTimeout(5000, () => req.destroy(Error('Dispatch HTTP timeout')))
        req.end(JSON.stringify(body))
      })
    }

    // A real review checkpoint is stronger than an empty list. Asking about the
    // plan must not approve it, mutate the stage, probe a host or start a worker.
    const initial = fresh()
    initial.taskNames = { private: { taskTitle: '离线缓存', sessionTitle: '其他会话' } }
    initial.serial = 4
    initial.tasks.push({
      id: 'T001',
      title: '测试登录流程',
      goal: '梳理登录流程',
      hostId: 'local',
      tool: 'codex',
      path: '/example',
      status: 'review',
      complex: true,
      approval: true,
      plan: '先核对回调路径',
      events: [],
      stages: [
        {
          id: 'isolated-checkpoint',
          key: 'current123',
          role: 'plan',
          tool: 'codex',
          finished: '2026-01-01T00:00:00Z',
        },
      ],
    })
    const base = { hostId: 'local', tool: 'codex', events: [] }
    const report = '历史记录检查完毕。\npassword=private-example'
    initial.tasks.push(
      {
        ...base,
        id: 'T002',
        title: '核对收件箱',
        path: '/inbox',
        status: 'waiting',
        stages: [{ id: 'isolated-idle', role: 'work', tool: 'codex', status: 'idle' }],
      },
      {
        ...base,
        id: 'T003',
        title: '核对历史记录',
        path: '/history',
        status: 'done',
        summary: report,
        deliveryPending: true,
        updated: '2026-01-01T00:01:00Z',
        stages: [
          {
            id: 'isolated-work',
            role: 'work',
            tool: 'codex',
            key: 'work123',
            finished: '2026-01-01T00:01:00Z',
            result: report,
          },
        ],
      },
      {
        ...base,
        id: 'T004',
        title: '重构预览模块',
        goal: '重构预览模块',
        path: pending.path,
        status: 'planning',
        complex: true,
        approval: false,
        stages: [{ id: pending.id, role: 'plan', tool: pending.tool, key: 'live123', output: '' }],
      },
    )
    await writeFile(store, JSON.stringify(initial))
    await launch()
    const key = (await readFile(join(data, 'local.key'), 'utf8')).trim()
    // A secondary process must be able to reopen using only the same key.
    const secondary = join(data, 'second')
    await mkdir(secondary)
    await writeFile(join(secondary, 'local.key'), key)
    await writeFile(join(secondary, 'state.json'), 'unreadable as JSON')
    const duplicate = spawn(
      process.execPath,
      [
        '--permission',
        '--allow-fs-read=' + app,
        '--allow-fs-read=' + secondary,
        '--allow-fs-write=' + secondary,
        join(app, 'server.mjs'),
        '--open',
      ],
      {
        windowsHide: true,
        timeout: 8000,
        env: {
          ...process.env,
          NODE_OPTIONS: '',
          AD_DISPATCH_QA: '1',
          AD_DISPATCH_DATA: secondary,
          AD_DISPATCH_TEST_PORT: String(port),
        },
      },
    )
    assert.equal((await once(duplicate, 'close'))[0], 0)
    assert.deepEqual(readdirSync(secondary).sort(), ['local.key', 'state.json'])
    assert.ok(/^[a-f0-9]{64}$/.test(key))
    const page = await fetch(origin + '/dispatch/')
    assert.equal(page.status, 200)
    assert.ok(!(await page.text()).includes(key))
    assert.equal((await api('state')).status, 401)
    assert.equal((await api('auth', { key: 'incorrect' })).status, 401)
    assert.equal((await api('auth', { key }, { origin: 'https://example.invalid' })).status, 403)
    const login = await api('auth', { key })
    assert.equal(login.status, 200)
    const setCookie = login.headers['set-cookie']?.[0] || ''
    assert.ok(setCookie.includes('HttpOnly') && setCookie.includes('SameSite=Strict'))
    const cookie = setCookie.split(';')[0]
    assert.ok(cookie.startsWith('ad_dispatch_sid='))
    assert.equal((await api('state', {}, { cookie, omitOrigin: true })).status, 403)
    assert.equal((await api('state', {}, { cookie, type: 'text/plain' })).status, 403)
    assert.equal((await api('state', {}, { cookie, host: 'example.invalid' })).status, 403)
    assert.equal(
      (await api('send', { text: '确认 T001' }, { cookie, origin: 'http://localhost:' + port })).status,
      403,
    )
    assert.equal((await api('unregisteredAction', {}, { cookie })).status, 404)
    const state = async () => {
      const r = await api('state', {}, { cookie })
      assert.equal(r.status, 200)
      assert.equal(r.headers['cache-control'], 'no-store')
      assert.ok(!r.text.includes(key) && !r.text.includes(cookie.split('=')[1]))
      return JSON.parse(r.text)
    }
    const before = await state()
    for (const op of ['retryTask', 'reviewSettings', 'reviewTest'])
      assert.equal((await api(op, {})).status, 401)
    assert.equal((await api('reviewTest', {}, { cookie })).status, 400)
    assert.equal(before.reviewProvider.enabled, false)
    const demoKey = 'test-only-review-key'
    const configured = await api('reviewSettings', { enabled: true, key: demoKey }, { cookie })
    assert.equal(configured.status, 200)
    assert.ok(!configured.text.includes(demoKey))
    assert.equal((await state()).reviewProvider.enabled, true)
    assert.ok(!JSON.stringify(await state()).includes(demoKey))
    assert.ok(!String(await readFile(store)).includes(demoKey))
    const reviewBase = 'https://gateway.invalid/custom/v1/'
    const model = 'vendor/reviewer:v2'
    const custom = { enabled: true, endpoint: reviewBase, model }
    for (const rejected of [
      custom,
      { ...custom, key: demoKey, endpoint: 'http://public.invalid/v1' },
      { ...custom, key: demoKey, endpoint: 'https://name:' + demoKey + '@public.invalid/v1' },
      { ...custom, key: demoKey, endpoint: reviewBase + '?key=' + demoKey },
      { ...custom, key: demoKey, model: '<script>' },
    ]) {
      const reply = await api('reviewSettings', rejected, { cookie })
      assert.equal(reply.status, 400)
      assert.ok(!reply.text.includes(demoKey))
    }
    assert.equal((await state()).reviewProvider.endpoint, 'https://api.deepseek.com/chat/completions')
    const newKey = 'test-only-new-review-key'
    const changed = await api('reviewSettings', { ...custom, key: newKey }, { cookie })
    assert.equal(changed.status, 200)
    assert.ok(!changed.text.includes(newKey))
    const updated = await state()
    assert.deepEqual(updated.reviewProvider, {
      enabled: true,
      configured: true,
      endpoint: reviewBase + 'chat/completions',
      protocol: 'openai',
      client: 'direct',
      model,
    })
    for (const override of [
      { endpoint: reviewBase },
      { client: 'opencode' },
      { model },
      { key: newKey },
      { prompt: 'custom' },
      { taskId: 'T001' },
      [],
    ]) {
      const denied = await api('reviewTest', override, { cookie })
      assert.equal(denied.status, 400)
      assert.ok(!denied.text.includes(newKey))
    }
    const probe = await api('reviewTest', {}, { cookie })
    assert.equal(probe.status, 200)
    assert.equal(JSON.parse(probe.text).protocol, 'openai')
    assert.equal(JSON.parse(probe.text).client, 'direct')
    assert.ok(!probe.text.includes(newKey))
    const cliSettings = { ...custom, enabled: false, protocol: 'openai', client: 'opencode' }
    for (const fields of [
      { client: 'unsupported' },
      { protocol: 'responses' },
      { protocol: 'anthropic' },
      { model: 'bad/../fixture' },
      { allowDisabled: true },
    ]) {
      const failed = await api('reviewSettings', { ...cliSettings, ...fields, key: newKey }, { cookie })
      assert.equal(failed.status, 400)
      assert.ok(!failed.text.includes(newKey))
    }
    const cli = await api('reviewSettings', cliSettings, { cookie })
    assert.equal(cli.status, 200)
    const saved = { ...updated.reviewProvider, client: 'opencode', enabled: false }
    assert.deepEqual(JSON.parse(cli.text), saved)
    assert.equal((await api('reviewSettings', custom, { cookie })).status, 400)
    const check = await api('reviewTest', {}, { cookie })
    assert.equal(check.status, 200)
    const result = JSON.parse(check.text)
    assert.deepEqual(result, {
      ok: true,
      model,
      protocol: 'openai',
      client: 'opencode',
      elapsedMs: result.elapsedMs,
    })
    assert.ok(Number.isInteger(result.elapsedMs))
    assert.deepEqual((await state()).reviewProvider, saved)
    assert.equal(
      (
        await api(
          'reviewSettings',
          { ...custom, client: 'direct', protocol: 'responses', key: newKey },
          { cookie },
        )
      ).status,
      200,
    )
    assert.equal((await state()).reviewProvider.endpoint, reviewBase + 'responses')
    assert.equal((await api('reviewSettings', custom, { cookie })).status, 400)
    assert.ok(!JSON.stringify(updated).includes(newKey))
    assert.deepEqual(updated.settings.manager, before.settings.manager)
    assert.equal((await api('reviewSettings', { enabled: true, key: demoKey }, { cookie })).status, 400)
    assert.equal((await api('reviewSettings', { enabled: false, clear: true }, { cookie })).status, 200)
    assert.equal((await state()).reviewProvider.configured, false)
    assert.equal((await api('reviewTest', {}, { cookie })).status, 400)
    assert.deepEqual(Object.fromEntries(before.taskView.map((n) => [n.taskId, n.attention])), {
      T001: 'decision',
      T002: 'verify',
      T004: '',
    })
    assert.equal(before.outcomes.length, 1)
    const [delivered] = before.outcomes
    assert.equal(delivered.taskId, 'T003')
    assert.equal(delivered.status, 'done')
    assert.equal(delivered.progress, '历史记录检查完毕。')
    assert.ok(delivered.trackKey && delivered.revision)
    assert.ok(delivered.deliveryKey)
    assert.doesNotMatch(JSON.stringify(before.outcomes), /private-example/)

    // An outdated tab must not approve a newer plan under the same task ID.
    for (const planKey of [undefined, 'previous123']) {
      const denied = await api('approve', { id: 'T001', planKey }, { cookie })
      assert.equal(denied.status, 400)
      assert.match(JSON.parse(denied.text).error, /方案已变化/)
    }
    for (const op of ['sync', 'approve']) assert.equal((await api(op, { id: 'T004' })).status, 401)
    const read = await api('sync', { id: 'T004' }, { cookie })
    assert.equal(read.status, 200)
    const snapshot = JSON.parse(read.text)
    assert.equal(snapshot.id, pending.id)
    assert.equal(snapshot.output, delivery)
    assert.ok(Date.parse(snapshot.last))
    const untouched = await state()
    assert.deepEqual(untouched.tasks, initial.tasks)
    assert.deepEqual(untouched.messages, [])
    assert.deepEqual(untouched.taskView, before.taskView)
    assert.deepEqual(untouched.outcomes, before.outcomes)
    assert.deepEqual(JSON.parse(await readFile(store, 'utf8')).tasks, initial.tasks)
    assert.equal(before.taskNames, undefined)
    assert.deepEqual(before.naming, {})
    assert.equal((await api('renameTask', { id: 'T001' })).status, 401)
    assert.equal((await api('renameTask', { id: 'T001' }, { cookie })).status, 400)
    assert.equal(before.history.records, 0)
    assert.equal((await api('quotaRefresh')).status, 401)
    assert.equal((await api('quotaRefresh', {}, { cookie })).status, 200)
    assert.deepEqual(
      before.quotas.accounts.map((a) => a.period),
      ['5h', '5h', 'week'],
    )
    assert.ok(before.quotas.accounts.every((a) => a.remaining === null && a.status === 'unavailable'))
    assert.deepEqual(before.vscode, { windows: 0, connected: 0, ready: 0, pending: 0 })
    assert.equal((await api('historyList')).status, 401)
    assert.equal((await api('historyRead', { ref: 'H1' })).status, 401)
    assert.deepEqual(JSON.parse((await api('historyList', {}, { cookie })).text), { rows: [], more: false })
    assert.equal((await api('historyRead', { ref: 'H1' }, { cookie })).status, 400)
    const endpoint = origin + '/dispatch/vscode/poll'
    for (const headers of [{ cookie }, { cookie, origin }]) {
      const r = await fetch(endpoint, {
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/json' },
        body: '{}',
      })
      assert.equal(r.status, 403)
    }
    assert.equal(before.messages.length, 0)
    assert.deepEqual(before.hosts, initial.hosts)
    const question = 'T001 的计划是什么'
    const sent = await api(
      'send',
      { text: question, hostId: 'local', tool: 'codex', mode: 'auto' },
      { cookie },
    )
    assert.equal(sent.status, 200, sent.text)
    const after = await state()
    assert.equal(after.chatBusy, false)
    assert.deepEqual(
      after.messages.map((m) => m.role),
      ['user', 'manager'],
    )
    assert.equal(after.messages[0].text, question)
    assert.ok(after.messages[1].text.includes(initial.tasks[0].plan))
    const ask = { id: after.messages[1].id, version: 0, question: '确认 T001' }
    for (const op of ['sideRead', 'sideAsk', 'sideClear', 'askReply']) {
      assert.equal((await api(op, ask)).status, 401)
      assert.equal((await api(op, ask, { cookie, origin: 'http://localhost:' + port })).status, 403)
    }
    const side = await api('sideRead', ask, { cookie })
    assert.deepEqual(JSON.parse(side.text), { rounds: [], more: false, version: 0 })
    assert.equal((await api('sideRead', { id: after.messages[0].id }, { cookie })).status, 400)
    assert.equal((await api('sideAsk', ask, { cookie })).status, 400)
    assert.equal((await api('askReply', ask, { cookie })).status, 400)
    assert.deepEqual((await state()).messages, after.messages)
    assert.deepEqual((await state()).sideCounts, {})
    for (const key of ['hosts', 'tasks', 'settings', 'serial']) assert.deepEqual(after[key], initial[key])
    assert.deepEqual(JSON.parse(await readFile(store, 'utf8')).tasks, initial.tasks)

    const acceptance = { id: delivered.taskId, key: delivered.deliveryKey }
    assert.equal((await api('acceptDelivery', acceptance)).status, 401)
    assert.equal((await api('acceptDelivery', { ...acceptance, key: 'expired' }, { cookie })).status, 400)
    assert.equal((await api('acceptDelivery', { ...acceptance, id: 'T001' }, { cookie })).status, 400)
    assert.deepEqual((await state()).tasks, after.tasks)
    const accepted = await api('acceptDelivery', acceptance, { cookie })
    assert.equal(accepted.status, 200)
    const { acceptedAt } = JSON.parse(accepted.text)
    assert.ok(Date.parse(acceptedAt))
    assert.equal((await api('acceptDelivery', acceptance, { cookie })).status, 400)
    const recorded = await state()
    assert.deepEqual(recorded.messages, after.messages)
    assert.deepEqual(recorded.taskView, after.taskView)
    assert.equal(recorded.outcomes[0].deliveryKey, undefined)
    const expected = after.tasks.map((t) =>
      t.id === acceptance.id ? { ...t, acceptedAt, deliveryPending: false } : t,
    )
    assert.deepEqual(recorded.tasks, expected)
    assert.deepEqual(JSON.parse(await readFile(store, 'utf8')).tasks, expected)

    // Conversation data survives startup. A previous browser cookie does not.
    await stop()
    await launch()
    assert.equal((await api('state', {}, { cookie })).status, 401)
    const next = await api('auth', { key })
    assert.equal(next.status, 200)
    const restored = await api('state', {}, { cookie: next.headers['set-cookie'][0].split(';')[0] })
    assert.equal(restored.status, 200)
    assert.deepEqual(JSON.parse(restored.text).messages, after.messages)
    assert.deepEqual(JSON.parse(restored.text).tasks, expected)
  },
)

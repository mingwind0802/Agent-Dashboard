import http from 'node:http'
import { randomBytes, createHmac } from 'node:crypto'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync, realpathSync } from 'node:fs'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { saveState } from './lib/state-file.mjs'
import { join, dirname, posix } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Deck, sshAliases } from './lib/deck.mjs'
import { Dispatch, fresh, extract } from './lib/dispatch.mjs'
import { DeepSeek } from './lib/deepseek.mjs'
import { probeReview } from './lib/review-probe.mjs'
import { ReviewFlow } from './lib/review-flow.mjs'
import { selectModel, requestedModel } from './lib/model-policy.mjs'
import { workerQuota } from './lib/worker-quota.mjs'
import { captureBaseline, collectEvidence } from './lib/review-evidence.mjs'
import { HistoryStore, redact } from './lib/history.mjs'
import { Bridge } from './lib/vscode.mjs'
import { buildTaskView, saveTaskGroup, removeTaskGroup } from './lib/task-view.mjs'
import { TaskNames } from './lib/task-names.mjs'
import { decorateOverview } from './lib/task-progress.mjs'
import { ReplyThreads } from './lib/reply-threads.mjs'
import { Fleet } from './lib/fleet.mjs'
import { LocalManager, defaultManager } from './lib/local-manager.mjs'
import { QuotaBoard } from './lib/quotas.mjs'
import { Native } from './lib/native.mjs'
import { RemoteAccess } from './lib/remote-access.mjs'
import { remoteAction, remoteSend, remoteState } from './lib/remote-dashboard.mjs'
const app = dirname(fileURLToPath(import.meta.url))
const binary = join(app, 'bin', 'agent-deck')
// The VS Code bridge still uses the original per-user location. Resolve its
// junction so WSL and the manager are handed the physical workspace path.
const profile = process.env.AD_DISPATCH_DATA || join(process.env.LOCALAPPDATA || app, 'AgentDeckDispatch')
mkdirSync(profile, { recursive: true })
const home = realpathSync.native(profile)
const qa = process.env.AD_DISPATCH_QA === '1'
const port = qa ? Number(process.env.AD_DISPATCH_TEST_PORT || 8765) : 8765,
  origin = 'http://127.0.0.1:' + port
const bootFile = join(home, 'local.key'),
  store = join(home, 'state.json')
// Acquire the listener before opening state, SQLite or the VS Code bridge.
const server = http.createServer()
try {
  await once(server.listen(port, '127.0.0.1'), 'listening')
} catch (error) {
  if (error.code === 'EADDRINUSE' && process.argv.includes('--open') && (await reopen())) process.exit(0)
  console.error('无法启动，检查端口 ' + port + ' 是否被占用。', error.message)
  process.exit(1)
}
const key = existsSync(bootFile) ? readFileSync(bootFile, 'utf8').trim() : randomBytes(32).toString('hex')
if (!/^[0-9a-f]{64}$/.test(key)) throw Error('本机密钥格式不正确')
if (!existsSync(bootFile)) writeFileSync(bootFile, key, { mode: 0o600, flag: 'wx' })
const cookie = 'ad_dispatch_sid=' + randomBytes(32).toString('hex')
const tickets = new Map()
function proof(nonce, secret = key) {
  return createHmac('sha256', secret)
    .update('dispatch:' + nonce)
    .digest('hex')
}
function openUI() {
  if (qa) return
  const ticket = randomBytes(32).toString('hex')
  tickets.set(ticket, Date.now() + 90000)
  setTimeout(() => tickets.delete(ticket), 90000).unref()
  const url = origin + '/dispatch/#key=' + ticket
  const browser = spawn(
    join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'rundll32.exe'),
    ['url.dll,FileProtocolHandler', url],
    { windowsHide: true, stdio: 'ignore' },
  )
  browser.on('error', () => console.error('无法打开浏览器，请检查默认浏览器设置。'))
  browser.unref()
}
const db = existsSync(store) ? JSON.parse(readFileSync(store, 'utf8')) : fresh()
const save = () => saveState(store, db)
if (!qa) {
  // The single local manager is independent of the selected work environment.
  db.settings = {
    approval: !!db.settings.approval,
    planTool: db.settings.planTool || 'codex',
    preferCodex: db.settings.preferCodex !== false,
    managerHostId: 'local',
    manager: db.settings.manager || defaultManager,
    autoTitles: db.settings.autoTitles !== false,
  }
  const local = db.hosts.find((h) => h.id === 'local' && h.kind === 'wsl')
  if (local && !local.path) {
    const dir = join(home, 'workspace')
    if (/^[a-zA-Z]:[\\/]/.test(dir)) {
      mkdirSync(dir, { recursive: true })
      local.path = '/mnt/' + dir[0].toLowerCase() + dir.slice(2).replaceAll('\\', '/')
      local.autoPath = true
    }
  }
}
const fleet = new Fleet(db),
  manager = new LocalManager({ home, config: db.settings.manager, disabled: qa })
const quotas = new QuotaBoard({ home, db, disabled: qa })
manager.accountName = (id) => quotas.accountName(id)
const history = new HistoryStore(home, db)
const names = new TaskNames({ db, manager, history, save })
const replies = new ReplyThreads({ db, sql: history.sql, manager, save })
const bridge = new Bridge({ home, db, history, fleet, notify: (message) => engine.notify(message) })
const syncHistory = () =>
  history
    .sync()
    .then(() => bridge.checkReplies())
    .catch(() => console.error('历史同步未完成，请查看会话历史中的同步状态。'))
const deck = new Deck({ binary }),
  deepseek = new DeepSeek(home),
  flow = qa
    ? null
    : new ReviewFlow({
        deck,
        deepseek,
        selectModel,
        requestedModel,
        workerQuota: (host, options) =>
          workerQuota(host, { ...options, sharedCodex: () => quotas.sharedCodex() }),
        captureBaseline,
        collectEvidence,
        tasks: db.tasks,
      }),
  engine = new Dispatch({ db, deck, save, background: true, fleet, manager, history, bridge, flow })
const native = new Native({ binary, isolated: qa })
const valid = (p) =>
  typeof p === 'string' &&
  p.length <= 1024 &&
  p.startsWith('/') &&
  !/[\x00-\x1f\x7f]/.test(p) &&
  !p.split('/').includes('..')
const hostValid = (req) => req.headers.host === '127.0.0.1:' + port
const allowed = (req) =>
  String(req.headers.cookie || '')
    .split(/;\s*/)
    .includes(cookie)
let lastQuotaCount
function updateQuotas(force = false) {
  const pending = quotas.pending
  const task = quotas.refresh(force)
  if (pending) return
  task?.then(() => {
    const accounts = quotas.snapshot().accounts
    const count = accounts.filter((q) => q.status === 'ok' && Number.isFinite(q.remaining)).length
    if (lastQuotaCount !== count) {
      const missing = accounts
        .filter((a) => a.status !== 'ok' || !Number.isFinite(a.remaining))
        .map((a) => a.provider + ' ' + a.account)
      console.log(
        '已读取额度的账号数 ' +
          count +
          ' / ' +
          accounts.length +
          (missing.length ? '，等待更新 ' + missing.join('、') : ''),
      )
    }
    lastQuotaCount = count
  })
}
const operations = {
  remoteStatus: () => remote.status(),
  remoteConfigure: (p) => remote.configure(p),
  remoteInvite: (p) => remote.invite(p),
  remoteRevoke: (p) => remote.revoke(p),
  checkpoint: (p) => remote.checkpoint(p),
  shutdown: () => {
    if (
      busy ||
      replies.pending ||
      engine.launching.size ||
      engine.working ||
      engine.locks.size ||
      engine.audits.size ||
      bridge.jobs.size ||
      deepseek.saving
    )
      throw Error('还有同步或派发请求在进行，请稍后重试。')
    setTimeout(closeService, 200)
  },
  quotaRefresh: () => {
    updateQuotas(true)
    return { ok: true }
  },
  refreshTasks: async () => {
    await fleet.poll({ fresh: true })
    return { errors: fleet.errors.size }
  },
  renameTask: ({ id }) => {
    if (typeof id !== 'string' || !id || qa || db.settings.autoTitles === false)
      throw Error('当前无法使用 Codex 命名。')
    const terminals = bridge.rows()
    return names.decorate(buildTaskView({ db, terminals }), terminals, { busy, refresh: id })
  },
  taskGroupSave: ({ id, title, members, visible }) => {
    const result = saveTaskGroup({ db, terminals: bridge.rows(), id, title, members, visible })
    save()
    return result
  },
  taskGroupRemove: ({ id }) => {
    const result = removeTaskGroup({ db, id })
    save()
    return result
  },
  state: () => {
    const terminals = bridge.rows()
    const { taskGroups, taskNames, ...publicState } = db
    const taskView = buildTaskView({ db, terminals })
    const naming = names.decorate(taskView, terminals, { busy })
    const outcomes = decorateOverview({ db, nodes: taskView, terminals, history })
    updateQuotas()
    return {
      ...publicState,
      remoteAvailable: true,
      sharing: remote.enabled ? { checkpoint: remote.data.checkpoint } : undefined,
      tasks: db.tasks.map(({ evidence, direct, audit, ...rest }) => {
        if (!audit) return rest
        const { base, requirements, ...review } = audit
        return { ...rest, audit: review }
      }),
      reviewProvider: deepseek.status(),
      configuredKey: !!engine.modelKey,
      chatBusy: busy,
      sideCounts: replies.counts(),
      terminals,
      taskView,
      outcomes,
      naming,
      history: history.status(),
      vscode: bridge.status(),
      managerStatus: manager.status,
      quotas: quotas.snapshot(),
      terminalErrors: Object.fromEntries(fleet.errors),
    }
  },
  historyList: (p) => history.search(p),
  sideRead: (p) => replies.read(p),
  sideAsk: (p) => replies.ask(p),
  sideClear: (p) => replies.clear(p),
  askReply: async (p) => {
    if (busy) throw Error('正在处理上一条消息，请稍候。')
    busy = true
    try {
      const result = await replies.ask(p, true)
      engine.quotaRetry = null
      return result
    } finally {
      busy = false
    }
  },
  historyRead: (p) => history.read(p),
  historySync: () => {
    if (!qa) syncHistory()
    return { ok: true }
  },
  aliases: () => sshAliases(),
  probe: async (p) => {
    const h = engine.host(p.id)
    await Promise.all([engine.refreshHost(h), fleet.refresh(h)])
    return h
  },
  hostSave: async (p) => {
    const old = p.id ? engine.host(p.id) : null
    const name = String(p.name || '').trim(),
      alias = String(p.alias || '').trim()
    if (
      !name ||
      name.length > 48 ||
      !/^(?:[a-zA-Z0-9_][a-zA-Z0-9_.-]*@)?[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,180}$/.test(alias)
    )
      throw Error('请输入名称及 SSH 配置中的具体别名或 user@host。')
    if (!valid(p.path)) throw Error('项目目录必须是 Linux 绝对路径，例如 /srv/project')
    if (old && old.alias !== alias) throw Error('请新增独立主机，不可更换已有主机的 SSH 身份')
    const path = posix.normalize(p.path).replace(/\/$/, '') || '/'
    if (db.hosts.some((h) => h !== old && (h.name === name || (h.alias === alias && h.path === path))))
      throw Error('名称或这组主机和目录已存在')
    const h = old || {
      id: randomBytes(5).toString('hex'),
      kind: 'ssh',
      alias,
      tools: [],
      health: 'unknown',
    }
    Object.assign(h, { name, path, autoPath: false })
    if (!old) db.hosts.push(h)
    if (!old && !qa) syncHistory()
    save()
    await Promise.all([engine.refreshHost(h), fleet.refresh(h)])
    return h
  },
  hostRemove: (p) => {
    const h = engine.host(p.id)
    if (h.kind === 'wsl' || db.tasks.some((t) => t.hostId === h.id))
      throw Error('本机和含任务历史的主机需保留')
    db.hosts = db.hosts.filter((k) => k !== h)
    fleet.prune()
    save()
  },
  managerCatalog: async () => {
    const catalog = await manager.catalog()
    if (catalog.providers[0]?.accounts?.some((a, i) => a.configured !== quotas.data[i]?.localSignedIn))
      quotas.refresh(true)
    return catalog
  },
  managerLogin: (p) => manager.login(p),
  settings: async (p) => {
    if (busy) throw Error('请等待本轮对话结束再切换本机经理。')
    if (p.managerHostId && p.managerHostId !== 'local') throw Error('经理只能运行在本机。')
    busy = true
    try {
      if (p.manager) await manager.change(p.manager, p.switchFrom)
      if (p.manager) quotas.refresh(true)
      db.settings = {
        managerHostId: 'local',
        manager: manager.config,
        approval: !p.switchFrom && typeof p.approval === 'boolean' ? p.approval : !!db.settings.approval,
        preferCodex:
          !p.switchFrom && typeof p.preferCodex === 'boolean'
            ? p.preferCodex
            : db.settings.preferCodex !== false,
        autoTitles:
          !p.switchFrom && typeof p.autoTitles === 'boolean'
            ? p.autoTitles
            : db.settings.autoTitles !== false,
        planTool: db.settings.planTool || 'codex',
      }
      save()
      return { ok: true }
    } finally {
      busy = false
    }
  },
  sessions: async (p) => {
    const sessions = await fleet.sessions(engine.host(p.id), deck, { fresh: true })
    const rows = bridge.rows()
    return sessions.map((s) =>
      s.external ? rows.find((t) => t.hostId === s.hostId && t.id === s.id) || s : s,
    )
  },
  terminalNote: (p) => {
    const h = engine.host(p.hostId)
    const row = fleet.rows.find((t) => t.hostId === h.id && t.id === p.id)
    if (!row) throw Error('找不到该终端，请刷新后重试。')
    const key = (h.kind === 'wsl' ? 'wsl:' : '') + h.alias + '/' + row.id
    const note = String(p.note || '')
      .trim()
      .replace(/[\u0000-\u001f]/g, ' ')
      .slice(0, 80)
    db.terminalNotes ??= {}
    if (note) db.terminalNotes[key] = note
    else delete db.terminalNotes[key]
    save()
  },
  output: async (p) => ({
    text: String(p.id).startsWith('ext-')
      ? await externalOutput(p)
      : (await deck.output(engine.host(p.hostId), p.id, { pane: true })).slice(-18000),
  }),
  track: (p) => {
    if (String(p.id).startsWith('ext-'))
      throw Error('请通过已绑定的 VS Code 原窗口派发，或在该目录另开任务。')
    return engine.track(engine.host(p.hostId), p.id)
  },
  allowFollow: (p) => engine.allowFollow(engine.task(p.id)),
  sync: async ({ id }) => {
    const snapshot = await engine.readTask(engine.task(id))
    const s = snapshot.stages.at(-1)
    return {
      id: s?.id,
      at: s?.at,
      last: s?.last,
      output: s?.output,
      connectionError: snapshot.connectionError,
    }
  },
  stop: (p) => engine.stop(engine.task(p.id)),
  release: (p) => engine.release(engine.task(p.id), p.checkedTerminal),
  acceptDelivery: ({ id, key }) => engine.acceptDelivery(engine.task(id), key),
  reviewTest: (p) => {
    if (!p || typeof p !== 'object' || Array.isArray(p) || Object.keys(p).length)
      throw Error('连接测试只能使用已保存的配置。')
    return probeReview(deepseek)
  },
  reviewSettings: (p) => {
    if (!p || typeof p !== 'object' || Array.isArray(p)) throw Error('请重新检查审查配置。')
    const { key, enabled, clear, endpoint, model, protocol, client } = p
    const fields = ['key', 'enabled', 'clear', 'endpoint', 'model', 'protocol', 'client']
    if (Object.keys(p).some((k) => !fields.includes(k)))
      throw Error('审查配置字段不受支持，请刷新页面后重试。')
    // Older pages may omit default fields. Never use them to silently enable
    // a destination, protocol or client the user could not see on that page.
    const current = deepseek.status()
    if (
      !clear &&
      ((endpoint === undefined && current.endpoint !== 'https://api.deepseek.com/chat/completions') ||
        (protocol === undefined && current.protocol !== 'openai') ||
        (client === undefined && current.client !== 'direct'))
    )
      throw Error('送审配置已变化，请刷新页面并核对地址、协议和客户端。')
    return deepseek.configure({ key, enabled, clear, endpoint, model, protocol, client })
  },
  retryTask: ({ id, key, confirmCurrent }) => engine.retryTask(engine.task(id), key, confirmCurrent),
  approve: ({ id, planKey }) => {
    const t = engine.task(id)
    if (!planKey || planKey !== t.stages.at(-1)?.key) throw Error('方案已变化，请重新查看后确认。')
    return engine.approve(t)
  },
  answerDecision: async ({ id, key, text }) => {
    if (busy) throw Error('请等待本轮调度结束再答复。')
    busy = true
    try {
      return await engine.answer(engine.task(id), key, text)
    } finally {
      busy = false
    }
  },
  send: async (p) => {
    if (busy) throw Error('正在处理上一条消息，请稍候')
    busy = true
    try {
      const before = manager.config
      await engine.chat(p)
      if (before !== manager.config) quotas.refresh(true)
    } finally {
      busy = false
    }
  },
}
async function externalOutput(p) {
  const host = engine.host(p.hostId)
  await fleet.refresh(host)
  const row = bridge.rows().find((t) => t.id === p.id && t.hostId === host.id)
  if (!row || row.stale) throw Error('终端身份已变化或连接已中断，请刷新后重试。')
  const output = await fleet.inventory.output(host, p.id)
  if (!row.historyRef) return output
  const detail = history.read({ ref: row.historyRef, limit: 6 })
  const turns = detail.messages
    .map((m) => (m.role === 'user' ? '你' : '助手') + ' · #' + m.seq + '\n' + m.text)
    .join('\n\n')
  return (
    output +
    '\n\n' +
    detail.ref +
    ' · ' +
    detail.count +
    ' 条消息 · 同步的对话摘录\n' +
    (turns.slice(-12000) || detail.description)
  )
}
let busy = false
const files = new Map([
  ['', 'index.html'],
  ['index.html', 'index.html'],
  ['app.js', 'app.js'],
  ['ui.css', 'ui.css'],
  ['brand.svg', 'brand.svg'],
  ['dispatch.svg', 'dispatch.svg'],
])
const mime = { html: 'text/html', css: 'text/css', js: 'text/javascript', svg: 'image/svg+xml' }
// The private Worker reaches only this second loopback service. Do not route
// remote method names through the desktop operation table.
const remote = new RemoteAccess({
  home,
  assets: join(app, 'public'),
  port: qa ? 0 : 8766,
  async perform(op, p, guard) {
    if (op === 'state') {
      const terminals = bridge.rows()
      const taskView = buildTaskView({ db, terminals })
      names.decorate(taskView, terminals, { busy: true })
      const outcomes = decorateOverview({ db, nodes: taskView, terminals, history })
      updateQuotas()
      return remoteState({
        db,
        terminals,
        taskView,
        outcomes,
        manager,
        chatBusy: busy,
        quotas: quotas.snapshot(),
        sideCounts: replies.counts(),
      })
    }
    if (op === 'sync') {
      const snapshot = await engine.readTask(engine.task(p.id))
      const s = snapshot.stages.at(-1)
      const text = s?.key && s.output && !snapshot.linked ? extract(s.output, s) : ''
      return {
        id: s?.id,
        at: s?.at,
        last: s?.last,
        output: text ? '刚读取到的报告，等待调度器核对。\n' + redact(text) : '',
        connectionError: snapshot.connectionError ? '连接异常，请核对本机。' : '',
      }
    }
    if (
      ['sideRead', 'sideAsk', 'askReply'].includes(op) &&
      !db.messages.slice(-100).some((m) => m.role === 'manager' && m.id === p.id)
    )
      throw Object.assign(Error('这条回复已超出远程对话范围。'), { status: 409 })
    if (op === 'sideRead') return replies.read({ id: p.id, before: p.before })
    if (op === 'sideAsk') return replies.ask({ id: p.id, version: p.version, question: p.question })
    if (op === 'askReply') return operations.askReply({ id: p.id, question: p.question })
    if (busy) throw Object.assign(Error('正在处理上一条消息，请稍候。'), { status: 409 })
    busy = true
    try {
      if (op === 'send') {
        await engine.chat(remoteSend(p), guard)
        return { ok: true }
      }
      const result = await remoteAction(engine, op, p, guard)
      return { ok: true, pending: !!result?.pending }
    } finally {
      busy = false
    }
  },
})
async function body(req) {
  let s = ''
  req.setEncoding('utf8')
  for await (const piece of req) {
    s += piece
    if (s.length > 32000) throw Error('请求过长')
  }
  return JSON.parse(s || '{}')
}
server.on('request', async (req, res) => {
  const answer = (code, data) => {
    if (res.headersSent) return res.end()
    res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify(data ?? { ok: true }))
  }
  try {
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    if (!hostValid(req) || (req.headers.origin && req.headers.origin !== origin))
      return answer(403, { error: '此入口仅限本机' })
    const path = new URL(req.url, origin).pathname
    if (path === '/dispatch') {
      res.writeHead(302, { location: '/dispatch/' })
      return res.end()
    }
    if (path.startsWith('/dispatch/')) {
      res.setHeader(
        'Content-Security-Policy',
        "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'self' http://127.0.0.1:8420 http://localhost:8420; object-src 'none'; base-uri 'none'; form-action 'self'",
      )
      res.setHeader('Referrer-Policy', 'no-referrer')
      const rel = path.slice(10)
      if (/^vscode\/(poll|check|bind|ack)$/.test(rel)) {
        if (
          req.method !== 'POST' ||
          req.headers.origin !== undefined ||
          !/^application\/json(?:;|$)/i.test(req.headers['content-type'] || '')
        )
          return answer(403, { error: '扩展请求不合法' })
        return await bridge.handle(req, res, rel.slice(7))
      }
      if (files.has(rel) && req.method === 'GET') {
        const name = files.get(rel),
          buf = readFileSync(join(app, 'public', name))
        res.writeHead(200, { 'Content-Type': mime[name.split('.').at(-1)] + '; charset=utf-8' })
        return res.end(buf)
      }
      if (
        req.method !== 'POST' ||
        req.headers.origin !== origin ||
        req.headers['content-type'] !== 'application/json'
      )
        return answer(403, { error: '请求来源无效' })
      const op = rel.slice(4),
        p = await body(req)
      if (
        rel === 'api/reopen' &&
        typeof p.nonce === 'string' &&
        /^\d{13}-[a-f0-9]{32}$/.test(p.nonce) &&
        Math.abs(Date.now() - Number(p.nonce.slice(0, 13))) < 10000 &&
        p.proof === proof(p.nonce)
      ) {
        openUI()
        return answer(200)
      }
      if (rel === 'api/auth' && (tickets.get(p.key) > Date.now() || (qa && p.key === key))) {
        tickets.delete(p.key)
        if (!qa) console.log('本机浏览器已连接到调度台。')
        res.setHeader('Set-Cookie', cookie + '; HttpOnly; SameSite=Strict; Path=/')
        return answer(200)
      }
      if (!allowed(req)) return answer(401, { error: '请双击启动文件重新打开调度台' })
      if (!rel.startsWith('api/') || !Object.hasOwn(operations, op))
        return answer(404, { error: '未找到操作' })
      return answer(200, await operations[op](p))
    }
    if (!allowed(req)) {
      res.writeHead(302, { location: '/dispatch/' })
      return res.end()
    }
    if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method) && req.headers.origin !== origin)
      return answer(403, { error: '来源无效' })
    await native.forward(req, res)
  } catch (e) {
    answer(400, { error: String(e.message).slice(0, 700) })
  }
})
server.on('upgrade', (req, socket, head) => {
  if (!hostValid(req) || req.headers.origin !== origin || !allowed(req) || req.url.startsWith('/dispatch/'))
    return socket.destroy()
  Promise.resolve(native.upgrade(req, socket, head)).catch(() => socket.destroy())
})
async function reopen() {
  // A concurrent first launch may still be creating the local key.
  for (let attempt = 0; attempt < 6; ++attempt) {
    if (attempt) await delay(50)
    let secret
    try {
      secret = readFileSync(bootFile, 'utf8').trim()
    } catch (error) {
      if (error.code === 'ENOENT') continue
      return false
    }
    if (!/^[0-9a-f]{64}$/.test(secret)) continue
    try {
      const nonce = Date.now() + '-' + randomBytes(16).toString('hex')
      const r = await fetch(origin + '/dispatch/api/reopen', {
        method: 'POST',
        headers: { Origin: origin, 'Content-Type': 'application/json' },
        body: JSON.stringify({ nonce, proof: proof(nonce, secret) }),
        redirect: 'error',
        signal: AbortSignal.timeout(2000),
      })
      return r.ok && (await r.json()).ok
    } catch {
      return false
    }
  }
  return false
}
function startService() {
  remote.start().catch(() => console.error('远程入口未启动，请从本机设置核对。'))
  // A second --open process only reopens the existing dashboard. It must
  // never replace the live bridge's connection counts with an empty report.
  bridge.report()
  console.log(
    'Agent Dashboard  ' +
      origin +
      '/dispatch/\n保持此窗口运行。Ctrl+C 退出本机调度，不会终止远端 tmux 会话。',
  )
  if (process.argv.includes('--open')) openUI()
  if (!qa) {
    save()
    manager.refreshModels(manager.config.account)
    syncHistory()
    setInterval(syncHistory, 90000).unref()
    // While awaiting a terminal reply, update only the associated sources.
    setInterval(() => {
      const pending = [...bridge.replies.values()].filter((w) => w.expires > Date.now())
      for (const t of db.tasks)
        if (t.vscodeDirect && ['executing', 'waiting'].includes(t.status) && t.direct?.watch)
          pending.push(t.direct.watch)
      if (!pending.length) {
        if (bridge.replies.size) bridge.checkReplies()
        return
      }
      const origins = new Set(
        pending.flatMap((w) => {
          try {
            return [history.get(w.ref).origin]
          } catch {
            return []
          }
        }),
      )
      for (const origin of origins)
        if (!history.jobs.has(origin))
          history
            .sync(origin)
            .then(() => bridge.checkReplies())
            .catch(() => {})
    }, 15000).unref()
    for (const h of db.hosts) engine.refreshHost(h).catch(console.error)
    fleet
      .poll()
      .then(() => {
        const tree = buildTaskView({ db, terminals: bridge.rows() })
        console.log(
          '当前任务 ' +
            tree.length +
            ' 个，关联终端 ' +
            tree.flatMap((node) => node.terminals).length +
            ' 个，异常主机 ' +
            fleet.errors.size +
            ' 台。',
        )
      })
      .catch(console.error)
    setInterval(() => fleet.poll().catch(console.error), 20000).unref()
  }
  setInterval(() => engine.tick().catch(console.error), 12000).unref()
}
startService()
function closeService() {
  remote.close()
  manager.close()
  native.close()
  history.close()
  process.exit(0)
}
for (const ev of ['SIGINT', 'SIGTERM']) process.on(ev, closeService)

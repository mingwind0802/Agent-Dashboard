import { createServer } from 'node:http'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createAccessVerifier, normalizeRemoteConfig } from './remote-identity.mjs'

const day = 86400000
const hash = (s) => createHash('sha256').update(s).digest('hex')
const random = (size = 32) => randomBytes(size).toString('base64url')
const files = new Map([
  ['/dispatch/', ['index.html', 'text/html']],
  ['/dispatch/app.js', ['app.js', 'text/javascript']],
  ['/dispatch/ui.css', ['ui.css', 'text/css']],
  ['/dispatch/brand.svg', ['brand.svg', 'image/svg+xml']],
  ['/dispatch/dispatch.svg', ['dispatch.svg', 'image/svg+xml']],
])
const allowed = new Set(['state', 'sideRead', 'checkpoint', 'logout', 'sync'])
const control = new Set(['send', 'sideAsk', 'askReply', 'approve', 'answerDecision', 'acceptDelivery'])
const cookie = (token) =>
  '__Host-ad_device=' +
  token +
  '; Max-Age=' +
  (token ? (30 * day) / 1000 : 0) +
  '; Path=/; Secure; HttpOnly; SameSite=Strict'
function deny(message = '无法核实远程访问权限。', status = 403) {
  throw Object.assign(Error(message), { status })
}

async function body(req) {
  let n = 0
  const parts = []
  for await (const chunk of req) {
    if ((n += chunk.length) > 32000) deny('请求过长。', 413)
    parts.push(chunk)
  }
  const v = JSON.parse(Buffer.concat(parts).toString('utf8'))
  if (!v || typeof v !== 'object' || Array.isArray(v)) deny()
  return v
}

// A separate loopback listener, with no fallback to the desktop session, VS Code or native proxy.
// Only the authenticated desktop can configure it and mint one-use enrollment codes.
export class RemoteAccess {
  constructor({ home, assets, perform, port = 8766, verifier = createAccessVerifier, now = Date.now }) {
    Object.assign(this, { assets, perform, port, verifier, now })
    this.path = join(home, 'remote-access.json')
    this.data = { enabled: false, devices: [], invites: [], events: [] }
    this.pending = new Map()
    this.rates = new Map()
    this.seen = new Map()
    this.issue = ''
    if (existsSync(this.path)) {
      try {
        const data = JSON.parse(readFileSync(this.path, 'utf8'))
        if (
          !Array.isArray(data.devices) ||
          !Array.isArray(data.events) ||
          !Array.isArray(data.invites) ||
          data.devices.length + data.invites.length > 2 ||
          [...data.devices, ...data.invites].some(
            (d) =>
              !d ||
              typeof d.write !== 'boolean' ||
              !Number.isSafeInteger(d.expires) ||
              typeof d.name !== 'string' ||
              !/^[a-zA-Z0-9_-]{12}$/.test(d.id) ||
              !/^[a-f0-9]{64}$/.test(d.hash),
          ) ||
          data.devices.some((d) => typeof d.sub !== 'string' || !d.sub)
        )
          throw Error()
        this.data = { ...data, enabled: data.enabled === true, config: normalizeRemoteConfig(data.config) }
      } catch {
        this.issue = '远程配置无法读取，已保持关闭。请在本机重新配置。'
      }
    }
  }
  put(data) {
    const tmp = this.path + '.tmp'
    writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 })
    renameSync(tmp, this.path)
    this.data = data
  }
  log(action, id, data = this.data) {
    const events = [{ action, id, at: this.now() }, ...data.events].slice(0, 100)
    this.put({ ...data, events })
  }
  status() {
    const { config, devices, invites, events } = this.data
    const visible = ({ id, name, write, expires }) => ({
      id,
      name,
      write,
      expires,
      last: this.seen.get(id),
    })
    return {
      config,
      enabled: this.enabled,
      issue: this.issue,
      events: events.slice(0, 20),
      devices: devices.filter((d) => d.expires > this.now()).map(visible),
      invites: invites.filter((d) => d.expires > this.now()).map(visible),
    }
  }
  get enabled() {
    return !!this.server?.listening && this.data.enabled === true
  }
  close() {
    const server = this.server
    this.server = undefined
    this.pending.clear()
    this.rates.clear()
    this.seen.clear()
    server?.close()
    server?.closeAllConnections()
  }
  async start() {
    if (!this.data.enabled || this.server) return
    const { config } = this.data
    const verify = this.verifier(config)
    const server = createServer(
      { requestTimeout: 15000, headersTimeout: 10000, maxHeaderSize: 20000 },
      (req, res) => this.handle(server, verify, req, res),
    )
    this.server = server
    server.maxConnections = 32
    server.on('upgrade', (_req, socket) => socket.destroy())
    server.on('error', () => {
      if (this.server === server) {
        this.close()
        this.issue = '远程端口不可用，请检查 127.0.0.1:' + this.port + ' 是否被占用。'
      }
    })
    await new Promise((resolve) => {
      server.once('error', resolve)
      server.listen(this.port, '127.0.0.1', resolve)
    })
    if (this.enabled) this.issue = ''
  }
  async configure(p) {
    if (this.configuring) throw Error('正在更改远程配置。')
    this.configuring = true
    try {
      if (p.enabled !== true) {
        this.close()
        if (this.data.config)
          this.log('disable', '', {
            ...this.data,
            enabled: false,
            devices: [],
            invites: [],
            checkpoint: null,
          })
        return this.status()
      }
      const config = normalizeRemoteConfig(p)
      this.close()
      this.log('enable', '', {
        ...this.data,
        enabled: true,
        config,
        devices: [],
        invites: [],
        checkpoint: null,
      })
      await this.start()
      if (!this.enabled) this.put({ ...this.data, enabled: false })
      return this.status()
    } finally {
      this.configuring = false
    }
  }
  invite({ name, write }) {
    if (!this.enabled) throw Error('请先启用远程入口。')
    if (typeof name !== 'string' || !name.trim() || name.length > 28 || /[\p{Cc}\p{Cf}]/u.test(name))
      throw Error('请给浏览器起一个不超过 28 字的名称。')
    const devices = this.data.devices.filter((d) => d.expires > this.now())
    const invites = this.data.invites.filter((d) => d.expires > this.now())
    if (devices.length + invites.length >= 2) throw Error('已有两个浏览器或待用配对码，请先撤销一个。')
    const code = random(18)
    const invite = {
      id: random(9),
      name: name.trim(),
      write: write === true,
      hash: hash(code),
      expires: this.now() + day,
    }
    this.log('invite', invite.id, { ...this.data, devices, invites: [...invites, invite] })
    return { ...this.status(), code }
  }
  revoke({ id }) {
    const devices = this.data.devices.filter((d) => d.id !== id)
    const invites = this.data.invites.filter((d) => d.id !== id)
    if (devices.length + invites.length === this.data.devices.length + this.data.invites.length)
      throw Error('找不到此浏览器或配对码。')
    this.log('revoke', id, { ...this.data, devices, invites })
    this.pending.delete(id)
    this.seen.delete(id)
    return this.status()
  }
  checkpoint({ rows, reason }) {
    if (
      !this.enabled ||
      !['away', 'read'].includes(reason) ||
      !rows ||
      typeof rows !== 'object' ||
      Array.isArray(rows) ||
      Object.keys(rows).length > 400
    )
      deny()
    for (const [key, value] of Object.entries(rows)) {
      if (
        !/^[a-f0-9]{24}$/.test(key) ||
        !Array.isArray(value) ||
        value.length !== 2 ||
        !value.every((v) => typeof v === 'string') ||
        !/^[a-f0-9]{24}$/.test(value[0]) ||
        !/^[a-zA-Z]{1,32}$/.test(value[1])
      )
        deny()
    }
    this.put({ ...this.data, checkpoint: { rows, reason, at: this.now() } })
    return { ok: true }
  }
  limit(key, count) {
    const now = this.now()
    if (this.rates.size > 64) for (const [k, v] of this.rates) if (v.until <= now) this.rates.delete(k)
    let r = this.rates.get(key)
    if (!r || now >= r.until) this.rates.set(key, (r = { count: 0, until: now + 60000 }))
    if (++r.count > count) deny('请求过于频繁，请稍后再试。', 429)
  }
  pair(res, p, identity) {
    this.limit('pair', 6)
    const match =
      typeof p.code === 'string' &&
      this.data.invites.find((d) => d.hash === hash(p.code.trim()) && d.expires > this.now())
    if (!match) deny('配对码无效、已被使用或已过期。', 400)
    const token = random()
    const device = { ...match, sub: identity.sub, hash: hash(token), expires: this.now() + 30 * day }
    const devices = [...this.data.devices, device]
    const invites = this.data.invites.filter((d) => d !== match)
    this.log('pair', device.id, { ...this.data, devices, invites })
    res.setHeader('Set-Cookie', cookie(token))
    return { ok: true }
  }
  async handle(server, verify, req, res) {
    res.setHeader('Cache-Control', 'private, no-store')
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'; form-action 'self'",
    )
    res.setHeader('Referrer-Policy', 'no-referrer')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    const answer = (status, value) => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify(value ?? { ok: true }))
    }
    try {
      const h = req.headers,
        origin = this.data.config.origin
      const post = req.method === 'POST'
      const op = post && /^\/dispatch\/api\/([a-zA-Z]+)$/.exec(req.url)?.[1]
      const file = req.method === 'GET' && files.get(req.url)
      if (!file && op !== 'pair' && !allowed.has(op) && !control.has(op)) deny()
      if (
        h.host !== 'dashboard.internal' ||
        h['x-dashboard-origin'] !== origin ||
        (h.origin !== undefined && h.origin !== origin) ||
        h['content-encoding'] ||
        (post && (h.origin !== origin || h['content-type'] !== 'application/json'))
      )
        deny()
      this.limit('all', 240)
      const identity = await verify(h['cf-access-jwt-assertion']).catch(() => deny())
      const p = post && (await body(req))
      const live = () => this.enabled && this.server === server && identity.exp * 1000 > this.now()
      if (!live()) deny()
      if (file) {
        const buf = readFileSync(join(this.assets, file[0]))
        res.writeHead(200, { 'Content-Type': file[1] + '; charset=utf-8' })
        return res.end(buf)
      }
      if (op === 'pair') return answer(200, this.pair(res, p, identity))
      const token = /^__Host-ad_device=([a-zA-Z0-9_-]{43})$/.exec(h.cookie || '')?.[1]
      const d = token && this.data.devices.find((v) => v.sub === identity.sub && v.hash === hash(token))
      const current = () => live() && d && d.expires > this.now() && this.data.devices.includes(d)
      if (!current()) return answer(401, { error: '请使用本机生成的配对码授权此浏览器。', pair: true })
      this.seen.set(d.id, this.now())
      if (op === 'logout') {
        this.revoke(d)
        res.setHeader('Set-Cookie', cookie(''))
        return answer(200)
      }
      if (op === 'checkpoint') {
        if (d.write !== true) deny('只读浏览器不更改其他设备的已读记录。')
        return answer(200, this.checkpoint(p))
      }
      const write = control.has(op)
      if (write && d.write !== true) deny('此浏览器仅可查看进度。')
      if (write || op === 'sync') this.limit(d.id, 20)
      // Each confirmation is bound to one device, one request and one resolved destination.
      const { confirmation, ...params } = p
      const payload = hash(JSON.stringify([op, params]))
      let expected
      if (write) {
        const ticket = this.pending.get(d.id)
        this.pending.delete(d.id)
        if (confirmation !== undefined) {
          if (
            !ticket ||
            ticket.code !== confirmation ||
            ticket.payload !== payload ||
            ticket.until <= this.now()
          )
            deny('操作确认失效，请重新核对。', 409)
          expected = ticket
        }
      }
      let preview
      const guard = (target) => {
        if (!current() || res.destroyed || !d.write || !write)
          throw Object.assign(Error('授权已失效。'), { remoteGuard: true, status: 403 })
        const fingerprint = hash(JSON.stringify(target))
        if (expected?.fingerprint === fingerprint && expected.until > this.now()) {
          expected = null
          this.log(op, d.id)
          return
        }
        if (expected)
          throw Object.assign(Error('执行目标或版本已变化，未派单，请重新确认。'), {
            remoteGuard: true,
            status: 409,
          })
        const code = random(24)
        this.pending.set(d.id, { code, payload, fingerprint, until: this.now() + 90000 })
        const { binding, ...summary } = target
        preview = { confirmation: code, target: summary }
        throw Object.assign(Error('需要本人确认。'), { remoteGuard: true })
      }
      let result
      try {
        result = await this.perform(op, params, guard)
      } catch (error) {
        if (!preview || !error.remoteGuard) throw error
        result = preview
      }
      if (!current()) deny()
      if (expected) deny('未能复核原目标，未派发。请检查经理回复。', 409)
      if (write && !preview && expected !== null) this.log(op + 'Request', d.id)
      if (op === 'state') {
        result.remote = { name: d.name, write: d.write, expires: d.expires, checkpoint: this.data.checkpoint }
        // Compare only after validating this request's identity and browser.
        // A revision cannot authorize the next request or restore cached data.
        const revision = hash(JSON.stringify(result))
        if (params.revision === revision) return answer(200, { unchanged: true })
        result.remote.revision = revision
      }
      answer(200, result)
    } catch (error) {
      if (res.headersSent) return res.end()
      if (Number.isInteger(error.status) && [400, 403, 409, 413, 429].includes(error.status))
        return answer(error.status, { error: error.message })
      answer(400, { error: '请求未完成，请刷新并核对最新进度，避免重复提交。' })
    }
  }
}

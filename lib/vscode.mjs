import { randomBytes, timingSafeEqual } from 'node:crypto'
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join, posix } from 'node:path'
import { submissionHash } from './history.mjs'
import C from '../vscode/core.cjs'
import transport from '../vscode/transport.cjs'

const token = (value) => typeof value === 'string' && /^[a-f0-9]{32}$/.test(value)
const aliasPattern = /^(?:[A-Za-z0-9_][A-Za-z0-9_.-]*@)?[A-Za-z0-9_][A-Za-z0-9_.-]{0,180}$/
const windowTTL = 20000
const jobTTL = 45000
const grantTTL = 15000
const verificationTTL = transport.checkTimeout - 5000
const unique = (rows) => (rows.length === 1 ? rows[0] : null)
const dir = (path) =>
  typeof path === 'string' && path.startsWith('/') && !path.split('/').includes('..')
    ? posix.resolve('/', path)
    : ''
const manager = (item) =>
  item?.source === 'manager' ||
  item?.managerSession ||
  /\/agent-deck-dispatch\/manager(?:\/|$)/.test(item?.path || '')
const eligible = (row) =>
  row &&
  !row.stale &&
  !row.parentAgent &&
  !manager(row) &&
  row.source === 'vscode' &&
  row.status === 'running' &&
  C.tools.includes(row.tool) &&
  C.pid(row.pid) &&
  C.pid(row.leaderPid) &&
  /^pts\/[0-9]+$/.test(row.tty) &&
  /^ext-[1-9][0-9]*-[0-9]+$/.test(row.id) &&
  row.id.split('-')[1] === String(row.leaderPid)
const changed = () => Error('VS Code 终端、进程或历史会话已变化，请刷新后重试。')
const sameProcess = (a, b) => ['id', 'leaderPid', 'pid', 'tty', 'tool', 'path'].every((k) => a[k] === b[k])
const automatic = (row) =>
  row?.foregroundVerified === true &&
  !!C.conversation(row.conversationId, row.tool) &&
  ((row.tool === 'codex' && row.binding === 'codex-rollout') ||
    (row.tool === 'antigravity' && row.binding === 'agy-presence'))
const identity = (alias, row) => [alias, row.id, row.pid, row.conversationId].join('/')
const description = {
  submitted: '已向 VS Code 请求提交，正在等待原会话记录输入及回复。未确认 CLI 已收到。',
  busy: '检测到你正在使用目标终端，已暂停转交，没有输入任务。',
  partial: '转交中断，输入框可能留有文字。没有继续提交，也不会自动重试。',
  uncertain: '未取得可靠回执，无法确认是否送达。为避免重复，已暂停此终端的自动转交。',
  expired: '终端或会话已变化，或已超过转交时限。未提交任务。',
  error: '未能复核后台连接，未提交任务。',
}

// Only short-lived window references and pending drafts are held in memory.
// An extension token cannot authenticate as the UI, or select a new SSH host.
export class Bridge {
  constructor({ home, db, history, fleet, notify = () => {} }) {
    Object.assign(this, { db, history, fleet, notify })
    this.file = join(home, 'bridge-status.json')
    const path = join(home, 'vscode.key')
    if (!existsSync(path)) writeFileSync(path, randomBytes(32).toString('hex'), { mode: 0o600, flag: 'wx' })
    this.key = readFileSync(path, 'utf8').trim()
    if (!/^[a-f0-9]{64}$/.test(this.key)) throw Error('VS Code 配对密钥格式无效。')
    this.windows = new Map()
    this.jobs = new Map()
    this.replies = new Map()
    this.seen = new Map()
    this.paused = new Set()
  }
  finish(job, state) {
    if (!this.jobs.delete(job.jobId)) return
    if (state === 'expired' && job.phase) state = 'uncertain'
    if (state === 'partial' || state === 'uncertain') this.paused.add(identity(job.alias, job))
    // Managed tasks consume the signed receipt themselves. A first assistant
    // message is often a progress note, so do not create a second reply watcher.
    if (job.control) {
      job.control.finish(state, description[state])
      return
    }
    if (state === 'submitted' || state === 'uncertain') {
      this.replies.set(job.jobId, {
        ref: job.historyRef,
        baseline: job.baseline,
        submission: submissionHash('# 项目经理转交 ' + job.text),
        expires: Date.now() + 6 * 3600000,
      })
    }
    this.notify('VS Code · ' + job.historyRef + ' · ' + description[state])
  }
  // VS Code accepting keystrokes is not the same as a CLI recording a turn.
  // Require the exact user message after the baseline, and a subsequent answer
  // before another user turn. Never infer completion from that answer.
  checkReplies() {
    for (const [key, watch] of this.replies) {
      if (watch.expires < Date.now()) {
        this.replies.delete(key)
        this.notify(watch.ref + ' · 等待回执超时，未确认原会话回复。未重新投递。')
        continue
      }
      const { messages } = this.history.read({ ref: watch.ref, limit: 100 })
      const head = messages.findIndex(
        (m) => m.seq > watch.baseline && this.history.matchesSubmission(watch.ref, m, watch.submission),
      )
      if (head < 0) continue
      const next = messages[head + 1]
      if (!next) continue
      this.replies.delete(key)
      if (next.role === 'assistant')
        this.notify(watch.ref + ' · 原会话已记录本次输入，以下是首条回复摘录。\n' + next.text.slice(0, 900))
    }
  }
  sweep() {
    const now = Date.now()
    for (const [id, win] of this.windows) if (win.expires <= now) this.windows.delete(id)
    for (const [key, expires] of this.seen) if (expires <= now) this.seen.delete(key)
    for (const job of this.jobs.values()) {
      if (job.expires <= now || !this.windows.has(job.windowId)) this.finish(job, 'expired')
    }
  }
  historyOf(host, row, id) {
    if (!host || !id) return null
    const origin = host.kind === 'windows' ? 'windows' : host.kind + ':' + host.alias
    const record = this.history.find(origin, row.tool, id)
    if (
      !record ||
      record.origin !== origin ||
      record.uuid !== id ||
      record.tool !== (row.tool === 'antigravity' ? 'agy' : row.tool)
    )
      return null
    return record
  }
  // Alias and leader PID must identify exactly one terminal on one host.
  // Never infer a history connection by project name, title or modification time.
  links() {
    this.sweep()
    const result = this.fleet.rows.map((row) => {
      const host = this.db.hosts.find((h) => h.id === row.hostId)
      const alias = host?.alias
      let peer
      if (
        eligible(row) &&
        alias &&
        alias !== 'local' &&
        new Set(this.db.hosts.filter((h) => h.alias === alias).map((h) => h.kind)).size === 1
      ) {
        const matches = []
        for (const win of this.windows.values()) {
          if (win.alias !== alias || win.hostKind !== host.kind) continue
          for (const term of win.terminals) if (term.leaderPid === row.leaderPid) matches.push({ win, term })
        }
        peer = unique(matches)
      }
      const term = peer?.term
      const manual = term?.bound
      if (manual && (!sameProcess(manual, row) || manual.hostId !== row.hostId)) delete term.bound
      const id = C.conversation(row.conversationId || term?.bound?.conversationId, row.tool)
      const history = this.historyOf(host, row, id)
      if (
        term &&
        (term.blocked ||
          (term.tool && term.tool !== row.tool) ||
          (row.conversationId && !id) ||
          (term.conversationId && id && term.conversationId !== id) ||
          (term.bound && term.bound.conversationId !== id) ||
          manager(history) ||
          history?.source === 'subagent')
      )
        peer = null
      const ready = !!(
        peer &&
        history?.count > 0 &&
        automatic(row) &&
        !term.bound &&
        !this.paused.has(identity(alias, row))
      )
      return { row, host, peer, id, history, ready }
    })
    // An ambiguous match across project registrations is never a destination.
    const seen = new Set(),
      duplicates = new Set()
    for (const r of result)
      if (r.peer) {
        if (seen.has(r.peer.term)) duplicates.add(r.peer.term)
        seen.add(r.peer.term)
      }
    for (const r of result)
      if (duplicates.has(r.peer?.term)) {
        r.peer = null
        r.ready = false
      }
    return result
  }
  rows() {
    return this.links().map(({ row, id, history, ready }) => ({
      ...row,
      conversationId: id || undefined,
      historyRef: history?.ref,
      historyTitle: history?.title,
      historySource: manager(history) ? 'manager' : history?.source,
      historyUpdated: history?.updated,
      historyCount: history?.count || 0,
      bridgeReady: ready,
    }))
  }
  status(links = this.links()) {
    return {
      windows: this.windows.size,
      connected: links.filter((l) => l.peer).length,
      ready: links.filter((l) => l.ready).length,
      pending: this.jobs.size,
    }
  }
  report() {
    const links = this.links()
    const summary = {
      ...this.status(links),
      hosts: [...this.windows.values()].map((win) => ({
        alias: win.alias,
        terminals: win.terminals.length,
        matched: links.filter((l) => l.peer?.win === win).length,
      })),
    }
    try {
      const json = JSON.stringify(summary)
      if (json !== this.previous) {
        writeFileSync(this.file + '.tmp', json, { mode: 0o600 })
        renameSync(this.file + '.tmp', this.file)
        this.previous = json
      }
    } catch {
      /* A read lock on diagnostics must never interrupt a transfer. */
    }
    clearTimeout(this.timer)
    if (this.windows.size) this.timer = setTimeout(() => this.report(), windowTTL + 50).unref()
  }
  requestOf(link) {
    const { row, peer, id } = link
    return {
      windowId: peer.win.windowId,
      protocol: C.protocol,
      hostKind: peer.win.hostKind,
      historyRef: link.history?.ref,
      binding: row.binding,
      verified: link.ready,
      alias: peer.win.alias,
      terminalId: peer.term.terminalId,
      leaderPid: row.leaderPid,
      activePid: row.pid,
      tool: row.tool,
      conversationId: id || undefined,
    }
  }
  sameTarget(link, p, bind = false) {
    if (!link.peer) return false
    const fields = this.requestOf(link)
    if (!bind) return C.sameTarget(fields, p)
    return (
      ['protocol', 'windowId', 'hostKind', 'alias', 'terminalId', 'leaderPid', 'activePid', 'tool'].every(
        (k) => fields[k] === p[k],
      ) &&
      (!fields.conversationId || fields.conversationId === p.conversationId)
    )
  }
  // Check the live foreground process separately for queue, text and submission.
  async verified(p, bind = false) {
    const lookup = () => unique(this.links().filter((link) => this.sameTarget(link, p, bind)))
    const before = lookup()
    if (!before || (!bind && !before.ready)) throw changed()
    const rows = await this.fleet.inventory.list(before.host, { fresh: true })
    const active = unique(rows.filter((r) => r.leaderPid === p.leaderPid))
    const after = lookup()
    if (
      !after ||
      (!bind && !after.ready) ||
      after.host.id !== before.host.id ||
      !eligible(active) ||
      (!bind &&
        (!automatic(active) || active.binding !== p.binding || active.conversationId !== p.conversationId)) ||
      (active.hostId && active.hostId !== after.host.id) ||
      !sameProcess(before.row, active) ||
      !sameProcess(after.row, active) ||
      (active.conversationId && active.conversationId !== p.conversationId) ||
      (before.row.conversationId && active.conversationId !== before.row.conversationId) ||
      (after.row.conversationId && active.conversationId !== after.row.conversationId)
    )
      throw changed()
    return after
  }
  async bind(p) {
    const id = C.conversation(p.conversationId, p.tool)
    if (!id || id !== p.conversationId) throw changed()
    const link = await this.verified(p, true)
    const { row, host, peer } = link
    const history = this.historyOf(host, row, id)
    if (
      !history ||
      manager(history) ||
      history.source === 'subagent' ||
      !dir(row.path) ||
      dir(history.path) !== dir(row.path) ||
      (peer.term.conversationId && peer.term.conversationId !== id)
    )
      throw changed()
    if (row.conversationId) return { ok: true }
    peer.term.bound = {
      id: row.id,
      hostId: row.hostId,
      leaderPid: row.leaderPid,
      pid: row.pid,
      tty: row.tty,
      tool: row.tool,
      path: row.path,
      conversationId: id,
    }
    return { ok: true }
  }
  pin(row) {
    const link = unique(this.links().filter((l) => l.row.hostId === row.hostId && sameProcess(l.row, row)))
    if (
      !link?.ready ||
      !row.historyRef ||
      link.history.ref !== row.historyRef ||
      !dir(row.path) ||
      row.conversationId !== link.id ||
      (link.history.path && dir(link.history.path) !== dir(row.path))
    )
      throw changed()
    return {
      ...this.requestOf(link),
      hostId: row.hostId,
      id: row.id,
      pid: row.pid,
      path: row.path,
      tty: row.tty,
    }
  }
  cancel(jobId) {
    const job = this.jobs.get(jobId)
    if (job?.control) this.finish(job, 'expired')
  }
  acknowledgePause(target) {
    // Local acknowledgement only. Never replay the old job or grant a write.
    // A new request must still pass pin(), history and both process checks.
    return this.paused.delete(identity(target.alias, target))
  }
  async enqueue({ hostId, id, pid, historyRef, text }, control) {
    const message = C.safeText(text)
    if (!message) throw Error('后台转交只支持 2000 字以内的普通文字。请去掉命令符号或控制字符。')
    const link = unique(
      this.links().filter((l) => l.row.hostId === hostId && l.row.id === id && l.row.pid === pid),
    )
    if (!link?.ready || !historyRef || link.history.ref !== historyRef)
      throw Error('原会话暂时无法自动核验或已暂停，未提交任务。手动关联仅供查看。')
    if (
      [...this.replies.values()].some(
        (item) =>
          item.ref === historyRef &&
          item.expires > Date.now() &&
          item.submission === submissionHash('# 项目经理转交 ' + message),
      )
    )
      throw Error('相同任务正在等待原会话回复，未重复提交。')
    const target = this.requestOf(link)
    if (control && !C.sameTarget(control.target, target)) throw changed()
    const live = await this.verified(target)
    if (live.host.id !== hostId || live.history.ref !== historyRef || !sameProcess(link.row, live.row))
      throw changed()
    if (control && (!this.belongs(live, control.target) || !control.valid(live))) throw changed()
    if (
      this.jobs.size >= 16 ||
      [...this.jobs.values()].some((job) => job.alias === target.alias && job.leaderPid === target.leaderPid)
    )
      throw Error('当前仍有后台投递进行中，未重复提交。')
    const jobId = C.id()
    this.jobs.set(jobId, {
      ...target,
      jobId,
      hostId,
      id,
      pid,
      tty: live.row.tty,
      path: live.row.path,
      historyRef,
      text: message,
      baseline: live.history.count,
      ...(control && { control }),
      expires: Date.now() + jobTTL,
    })
    try {
      control?.armed(jobId)
    } catch (error) {
      this.jobs.delete(jobId)
      throw error
    }
    this.report()
    return { ok: true, jobId }
  }
  poll(p) {
    if (
      p.protocol !== C.protocol ||
      !['ssh', 'windows', 'wsl'].includes(p.hostKind) ||
      (p.hostKind === 'windows' && p.alias !== 'local') ||
      (p.hostKind === 'wsl' && p.alias !== 'Ubuntu')
    )
      throw changed()
    if (
      !token(p.windowId) ||
      typeof p.alias !== 'string' ||
      !aliasPattern.test(p.alias) ||
      !Array.isArray(p.terminals) ||
      p.terminals.length > 512
    )
      throw changed()
    const prior = this.windows.get(p.windowId)
    if (prior && (prior.alias !== p.alias || prior.hostKind !== p.hostKind)) throw changed()
    const terminals = p.terminals.map((t) => {
      if (
        !token(t?.terminalId) ||
        !C.pid(t.leaderPid) ||
        typeof t.blocked !== 'boolean' ||
        (t.tool && !C.tools.includes(t.tool)) ||
        (t.conversationId && !C.conversation(t.conversationId, t.tool))
      )
        throw changed()
      const old = prior?.terminals.find((x) => x.terminalId === t.terminalId && x.leaderPid === t.leaderPid)
      return {
        terminalId: t.terminalId,
        leaderPid: t.leaderPid,
        tool: t.tool,
        blocked: t.blocked,
        conversationId: t.conversationId,
        bound: old?.bound,
      }
    })
    if (new Set(terminals.map((t) => t.terminalId)).size !== terminals.length) throw changed()
    const win = {
      windowId: p.windowId,
      alias: p.alias,
      hostKind: p.hostKind,
      terminals,
      expires: Date.now() + windowTTL,
    }
    this.windows.set(p.windowId, win)
    const links = this.links().filter((l) => l.peer?.win === win)
    const targets = links.map((link) => this.requestOf(link))
    const jobs = []
    for (const job of this.jobs.values()) {
      // A heartbeat is not a receipt. Once a check has started only its
      // fresh probes, the matching acknowledgement or expiry can end it.
      if (job.windowId !== win.windowId || job.phase || job.checking) continue
      const live = links.find((l) => l.ready && this.sameTarget(l, job))
      if (!this.belongs(live, job) || (job.control && !job.control.valid(live)))
        this.finish(job, 'expired')
      else jobs.push({ ...this.requestOf(live), jobId: job.jobId, text: job.text })
    }
    return { ok: true, protocol: C.protocol, targets, jobs }
  }
  belongs(link, job) {
    return (
      link && link.host.id === job.hostId && link.history.ref === job.historyRef && sameProcess(link.row, job)
    )
  }
  async receipt(op, p) {
    const job = this.jobs.get(p.jobId)
    if (!job || !C.sameTarget(job, p)) throw changed()
    if (op === 'ack') {
      if (
        !['busy', 'partial', 'expired', 'error', 'submitted'].includes(p.state) ||
        (p.state === 'submitted' && job.phase !== 'commit') ||
        (p.state === 'partial' && !job.phase)
      )
        throw changed()
      this.finish(job, p.state)
      return { ok: true }
    }
    // Grant each write exactly once, in order, even across concurrent requests.
    if (!['write', 'commit'].includes(p.phase)) throw changed()
    const active = () => this.jobs.get(job.jobId) === job && job.expires > Date.now()
    if (
      job.checking ||
      !active() ||
      (p.phase === 'write' ? !!job.phase : job.phase !== 'write' || Date.now() - job.issued >= grantTTL)
    )
      throw changed()
    // The short grant lifetime gates starting the next request. The fresh
    // checks themselves have a separate deadline. Keep inventory last so a
    // slow workspace read cannot authorize input using an old PID snapshot.
    const expires = job.expires
    job.checking = true
    job.expires = Date.now() + verificationTTL
    try {
      if (job.control) {
        try {
          await job.control.check(p.phase)
        } catch {
          this.finish(job, 'expired')
          throw changed()
        }
      }
      if (!active()) throw changed()
      const link = await this.verified(p)
      if (
        !active() ||
        !this.belongs(link, job) ||
        link.history.count !== job.baseline ||
        (job.control && !job.control.valid(link))
      )
        throw changed()
      job.phase = p.phase
      job.issued = Date.now()
      job.expires = job.issued + grantTTL
      return { ok: true, jobId: job.jobId, phase: p.phase, issued: job.issued, ...this.requestOf(link) }
    } finally {
      job.checking = false
      if (job.phase !== p.phase) job.expires = expires
    }
  }
  async handle(req, res, op) {
    const send = (code, data, signature) => {
      const raw = JSON.stringify(data)
      res.setHeader('Content-Type', 'application/json; charset=utf-8')
      res.setHeader('Cache-Control', 'no-store')
      if (signature) res.setHeader('X-Deck-Proof', transport.sign(this.key, signature + '\n' + raw))
      res.writeHead(code)
      res.end(raw)
    }
    const deny = () => send(403, { ok: false })
    const stamp = req.headers['x-deck-time']
    const signature = /^Bearer ([a-f0-9]{64})$/.exec(req.headers.authorization || '')?.[1]
    if (
      !['poll', 'bind', 'check', 'ack'].includes(op) ||
      req.method !== 'POST' ||
      req.headers.origin ||
      req.headers['content-type'] !== 'application/json' ||
      !signature ||
      !/^\d{13}$/.test(stamp)
    )
      return deny()
    let raw = ''
    req.setEncoding('utf8')
    for await (const chunk of req) {
      raw += chunk
      if (raw.length > 512 * 1024) return deny()
    }
    const expected = transport.sign(this.key, op + '\n' + stamp + '\n' + raw)
    if (
      Math.abs(Date.now() - Number(stamp)) > 15000 ||
      this.seen.has(signature) ||
      !timingSafeEqual(Buffer.from(signature), Buffer.from(expected))
    )
      return deny()
    this.seen.set(signature, Number(stamp) + 15001)
    this.sweep()
    try {
      const p = JSON.parse(raw)
      if (p.protocol !== C.protocol) throw changed()
      const result =
        op === 'poll' ? this.poll(p) : op === 'bind' ? await this.bind(p) : await this.receipt(op, p)
      this.report()
      send(200, result, signature)
    } catch {
      send(200, { ok: false }, signature)
    }
  }
}

import { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import { readFileSync, existsSync } from 'node:fs'
import { win32, join } from 'node:path'
import { createInterface } from 'node:readline'
import { deflateSync, inflateSync } from 'node:zlib'
import { once } from 'node:events'

const MAX = 64 * 1024 * 1024
const system = win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32')
const uuid = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i
const alias = /^(?:[A-Za-z0-9_][A-Za-z0-9_.-]*@)?[A-Za-z0-9_][A-Za-z0-9_.-]{0,180}$/
const now = () => new Date().toISOString()
export const submissionHash = (text) => createHash('sha256').update(text.trim()).digest('hex')
const label = (v, n = 128) =>
  String(v || '')
    .replace(/[\x00-\x1f\x7f]/g, ' ')
    .trim()
    .slice(0, n)
export const redact = (s) =>
  String(s ?? '')
    .replace(
      /-----BEGIN [\w ]*PRIVATE KEY-----[\s\S]*?(?:-----END [\w ]*PRIVATE KEY-----|$)/gi,
      '[私钥已隐藏]',
    )
    .replace(
      /\b(?:sk-[\w-]{12,}|gh[pousr]_[\w-]{12,}|github_pat_[\w-]+|AIza[\w-]{32,}|Bearer\s+[\w.\/+=-]{8,}|eyJ[\w-]{5,}\.[\w-]{8,}\.[\w-]{8,})/gi,
      '[密钥已隐藏]',
    )
    .replace(
      /((?:api[_-]?key|access[_-]?token|refresh[_-]?token|secret|password|passphrase|authorization|密码|密钥|令牌)["']?\s*[:=：]\s*["']?)[^\s"',;}\]]{4,}/gi,
      '$1[已隐藏]',
    )
    .replace(/(\w+:\/\/)[^/\s:@]+:[^@/\s]+@/g, '$1[已隐藏]@')
export function sources(db) {
  const out = [{ id: 'windows', kind: 'windows', name: '本机 Windows' }]
  for (const h of db.hosts) {
    const id = h.kind === 'ssh' ? 'ssh:' + h.alias : 'wsl:' + h.alias
    if (!out.some((s) => s.id === id))
      out.push({
        id,
        kind: h.kind,
        name: h.kind === 'ssh' ? h.alias : h.name,
        alias: h.alias,
        hostId: h.id,
      })
  }
  return out
}
const compact = (s, n) =>
  s.length > n ? s.slice(0, Math.floor(n * 0.6)) + ' … ' + s.slice(-Math.floor(n * 0.4)) : s

// Only discard a complete, topic-free follow-up. A short command such as
// “继续优化登录页” still carries a concrete goal.
export function continuationOnly(text) {
  const s = String(text || '')
    .replace(/^# 项目经理转交\s*/, '')
    .replace(/[\s，。！？、,.!?]+/g, '')
  return (
    s.length <= 32 &&
    /^(?:(?:好(?:的)?|那|没错|请|帮我)*(?:继续|接着|下一步)(?:进行|下一步|往下|向下|优化|执行|推进|处理|改进|工作|操作|任务|会话|对话|codex|agy|吧)*|(?:please)?(?:continue|goon|proceed))$/i.test(
      s,
    )
  )
}
const rowInfo =
  "rid, 'H'||rid AS ref, origin, tool, profile, uuid, title, path, updated, source, count, description, preview"

function command(src) {
  if (src.kind === 'windows') return ['python.exe', ['-I', '-S', '-u', '-']]
  if (src.kind === 'wsl')
    return [
      win32.join(system, 'wsl.exe'),
      ['-d', 'Ubuntu', '--exec', '/usr/bin/python3', '-I', '-S', '-u', '-'],
    ]
  if (src.kind !== 'ssh' || !alias.test(src.alias)) throw Error('无效历史数据源')
  return [
    win32.join(system, 'OpenSSH', 'ssh.exe'),
    [
      '-T',
      '-a',
      '-x',
      '-o',
      'BatchMode=yes',
      '-o',
      'StrictHostKeyChecking=yes',
      '-o',
      'ClearAllForwardings=yes',
      '-o',
      'ConnectTimeout=10',
      '-o',
      'RemoteCommand=none',
      '-o',
      'PermitLocalCommand=no',
      '--',
      src.alias,
      'exec python3 -I -S -u -',
    ],
  ]
}
const library = (name) => new URL('./' + name, import.meta.url)

const refId = (ref) => {
  if (!/^H[1-9]\d{0,11}$/i.test(ref)) throw Error('无效的历史编号')
  return Number(ref.slice(1))
}
export class HistoryStore {
  constructor(home, db, spawnReader = spawn) {
    this.db = db
    this.spawnReader = spawnReader
    this.jobs = new Map()
    this.bulkScans = new Set()
    this.reports = {}
    this.children = new Set()
    this.sql = new DatabaseSync(join(home, 'dialogues.sqlite'))
    this.sql.exec(
      'PRAGMA journal_mode=WAL;PRAGMA busy_timeout=8000;PRAGMA synchronous=NORMAL;PRAGMA foreign_keys=ON;' +
        'CREATE TABLE IF NOT EXISTS chat(rid INTEGER PRIMARY KEY AUTOINCREMENT,origin TEXT NOT NULL, tool TEXT NOT NULL,profile TEXT NOT NULL,uuid TEXT NOT NULL,title TEXT,path TEXT,updated TEXT,source TEXT,revision TEXT,count INTEGER,description TEXT,preview TEXT, UNIQUE(origin,tool,profile,uuid));' +
        'CREATE INDEX IF NOT EXISTS chat_latest ON chat(updated DESC);CREATE INDEX IF NOT EXISTS chat_uuid ON chat(origin,tool,uuid);' +
        'CREATE TABLE IF NOT EXISTS turn(chat INTEGER REFERENCES chat(rid) ON DELETE CASCADE, seq INTEGER,role TEXT,at TEXT,body TEXT,phase TEXT,submission TEXT,PRIMARY KEY(chat,seq)) WITHOUT ROWID;',
    )
    // Existing transcripts keep their sequence numbers and nullable phase.
    // New imports can distinguish progress from a terminal handoff.
    const columns = this.sql.prepare('PRAGMA table_info(turn)').all().map((c) => c.name)
    if (!columns.includes('phase')) this.sql.exec('ALTER TABLE turn ADD COLUMN phase TEXT')
    if (!columns.includes('submission')) this.sql.exec('ALTER TABLE turn ADD COLUMN submission TEXT')
    this.put = this.sql.prepare(
      'INSERT INTO chat(origin,tool,profile,uuid,title,path,updated,source,revision,count,description,preview) VALUES(?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(origin,tool,profile,uuid) DO UPDATE SET title=excluded.title,path=excluded.path,updated=excluded.updated,source=excluded.source,revision=excluded.revision,count=excluded.count,description=excluded.description,preview=excluded.preview RETURNING rid',
    )
    this.insert = this.sql.prepare('INSERT INTO turn(chat,seq,role,at,body,phase,submission) VALUES(?,?,?,?,?,?,?)')
    this.submission = this.sql.prepare("SELECT submission FROM turn WHERE chat=? AND seq=? AND role='user'")
    this.lookup = this.sql.prepare(
      'SELECT ' + rowInfo + ' FROM chat WHERE origin=? AND tool=? AND uuid=? ORDER BY count DESC LIMIT 2',
    )
    this.version = 0
  }
  ingest(origin, t) {
    if (!['agy', 'codex'].includes(t.tool) || !uuid.test(t.id) || !Array.isArray(t.messages) || !t.revision)
      throw Error('历史数据格式不正确')
    const messages = t.messages.filter(
      (m) => ['user', 'assistant'].includes(m.role) && typeof m.text === 'string' && m.text.trim(),
    )
    const title = redact(label(t.title || messages.find((x) => x.role === 'user')?.text || t.id, 180))
    const preview = redact(label(messages.at(-1)?.text, 230))
    const stamp = Number.isFinite(Date.parse(t.updated)) ? new Date(t.updated).toISOString() : ''
    this.sql.exec('BEGIN IMMEDIATE')
    try {
      const { rid } = this.put.get(
        origin,
        t.tool,
        label(t.profile),
        t.id.toLowerCase(),
        title,
        label(t.path, 2048),
        stamp,
        label(t.source),
        String(t.revision),
        messages.length,
        messages.length ? '' : label(t.reason || '没有可读的用户或助手消息'),
        preview,
      )
      this.sql.prepare('DELETE FROM turn WHERE chat=?').run(rid)
      let n = 0
      for (const m of messages) {
        const phase =
          m.role === 'assistant' && ['commentary', 'final_answer', 'final'].includes(m.phase) ? m.phase : null
        const body = redact(m.text)
        let submission = null
        if (m.role === 'user' && m.text.startsWith('# 项目经理转交 ')) {
          if (t.tool === 'codex' && /^[a-f0-9]{64}$/.test(m.submission)) submission = m.submission
          else if (body !== m.text) submission = submissionHash(m.text)
        }
        this.insert.run(rid, ++n, m.role, label(m.at, 60), body, phase, submission)
      }
      this.sql.exec('COMMIT')
      this.version++
      return 'H' + rid
    } catch (e) {
      this.sql.exec('ROLLBACK')
      throw e
    }
  }
  status() {
    if (!this.cached || this.cached.version !== this.version || Date.now() - this.cached.at > 5000) {
      const stats = this.sql
        .prepare(
          'SELECT origin,tool,count(*) AS records,sum(count) AS messages,sum(count>0) AS readable FROM chat GROUP BY origin,tool',
        )
        .all()
      this.cached = { version: this.version, at: Date.now(), stats }
    }
    const stats = this.cached.stats
    return {
      sources: sources(this.db),
      running: [...this.jobs.keys()],
      reports: this.reports,
      stats,
      version: this.version,
      records: stats.reduce((n, t) => n + t.records, 0),
      readable: stats.reduce((n, t) => n + t.readable, 0),
      messages: stats.reduce((n, t) => n + t.messages, 0),
    }
  }
  find(origin, tool, id) {
    if (!id || !uuid.test(id)) return null
    const rows = this.lookup.all(origin, tool === 'antigravity' ? 'agy' : tool, id.toLowerCase())
    return rows.length === 1 ? rows[0] : null
  }
  get(ref) {
    const row = this.sql.prepare('SELECT ' + rowInfo + ' FROM chat WHERE rid=?').get(refId(ref))
    if (!row) throw Error('未找到这条会话')
    return row
  }
  // Keep original input digests out of public history pages. Only masked
  // transfers need a stored digest. All other rows still match exactly.
  matchesSubmission(ref, message, expected) {
    if (message.role !== 'user' || !message.text.startsWith('# 项目经理转交 ')) return false
    const row = this.submission.get(refId(ref), message.seq)
    return !!row && (row.submission || submissionHash(message.text)) === expected
  }
  // The latest user request can bind progress to a stage despite clock
  // skew. Return only the match flag, never the body of that request.
  progressTurn(origin, row, marker = '') {
    if (!uuid.test(row.conversationId) || !row.historyCount) return
    this.lastTurn ??= this.sql.prepare(`
      SELECT c.updated, t.at, t.role,
             CASE WHEN ?<>'' THEN (
               SELECT instr(u.body,?)>0 FROM turn u WHERE u.chat=c.rid AND u.role='user'
               ORDER BY u.seq DESC LIMIT 1
             ) END AS currentStage,
             CASE WHEN t.role='assistant' THEN substr(t.body,1,2048) END AS text
      FROM chat c JOIN turn t ON t.chat=c.rid AND t.seq=c.count
      WHERE c.rid=? AND c.origin=? AND c.tool=? AND c.uuid=? AND c.count=? AND c.updated=?
        AND c.source IN ('','agy','codex','cli','exec','vscode','appServer','app_server','api')
        AND (replace(c.path,char(92),'/') || '/') NOT LIKE '%/agent-deck-dispatch/manager/%'
        AND NOT EXISTS (
          SELECT 1 FROM chat x WHERE x.origin=c.origin AND x.tool=c.tool
            AND x.uuid=c.uuid AND x.rid<>c.rid
        )`)
    return this.lastTurn.get(
      marker,
      marker,
      refId(row.historyRef),
      origin,
      row.tool === 'antigravity' ? 'agy' : row.tool,
      row.conversationId.toLowerCase(),
      row.historyCount,
      row.historyUpdated || '',
    )
  }
  // Naming only needs the user's topic. Do not pass assistant replies, relay
  // instructions, or the rest of a transcript through the background job.
  titleContext(ref) {
    const rid = refId(ref)
    const sql = "SELECT seq,substr(body,1,400) AS text FROM turn WHERE chat=? AND role='user' ORDER BY seq "
    const first = this.sql.prepare(sql + 'ASC LIMIT 1').get(rid)
    let latest = this.sql.prepare(sql + 'DESC LIMIT 1').get(rid)
    if (continuationOnly(latest?.text)) {
      latest = this.sql
        .prepare(sql + 'DESC LIMIT 12')
        .all(rid)
        .find(({ text }) => !continuationOnly(text) && !/^任务编号 T\d+，你是|已隐藏/.test(text))
    }
    return {
      first: continuationOnly(first?.text) ? undefined : first?.text,
      latest: latest && latest.seq !== first?.seq ? latest.text : undefined,
    }
  }
  search({ q = '', origin = '', tool = '', offset = 0, limit = 36, show = 'all', deep = false } = {}) {
    const args = [],
      where = []
    if (origin) {
      where.push('origin=?')
      args.push(origin)
    }
    if (tool) {
      where.push('tool=?')
      args.push(tool)
    }
    if (show === 'readable') where.push('count>0')
    if (show === 'meta') where.push('count=0')
    q = label(q, 150).toLowerCase()
    if (q) {
      if (/^h[1-9]\d{0,11}$/.test(q)) {
        where.push('rid=?')
        args.push(refId(q))
      } else {
        where.push(
          "(instr(lower(title||' '||path||' '||uuid||' '||preview),?)" +
            (deep
              ? ' OR EXISTS (SELECT 1 FROM turn WHERE turn.chat=chat.rid AND instr(lower(body),?))'
              : '') +
            ')',
        )
        args.push(q)
        if (deep) args.push(q)
      }
    }
    const sql =
      'SELECT ' +
      rowInfo +
      ' FROM chat ' +
      (where.length ? 'WHERE ' + where.join(' AND ') : '') +
      ' ORDER BY updated DESC,rid DESC LIMIT ? OFFSET ?'
    const size = Math.min(Math.max(1, Number(limit) | 0), 80)
    const rows = this.sql.prepare(sql).all(...args, size + 1, Math.max(0, Number(offset) | 0))
    return { rows: rows.slice(0, size), more: rows.length > size }
  }
  read({ ref, before = 0, limit = 35, q = '', includePhase = false }) {
    const row = this.get(ref),
      size = Math.max(1, Math.min(100, Number(limit) | 0))
    const term = label(q, 200).toLowerCase()
    const found = this.sql
      .prepare(
        `SELECT seq,role,at,body as text${includePhase ? ',phase' : ''}
         FROM turn WHERE chat=? AND seq<? AND (?='' OR instr(lower(body),?)) ORDER BY seq DESC LIMIT ?`,
      )
      .all(row.rid, Number(before) || row.count + 1, term, term, size + 1)
    return { ...row, messages: found.slice(0, size).reverse(), more: found.length > size }
  }
  context(ref, { q = '', budget = 7000 } = {}) {
    const row = this.get(ref)
    if (!row.count)
      return { ref, title: row.title, origin: row.origin, tool: row.tool, missing: row.description }
    const recent = this.read({ ref, limit: 10 }).messages
    const matches = q ? this.read({ ref, q, limit: 6 }).messages : []
    const start = this.sql
      .prepare("SELECT role,body as text,seq FROM turn WHERE chat=? AND role='user' ORDER BY seq LIMIT 1")
      .get(row.rid)
    const latest = this.sql
      .prepare(
        "SELECT role,body as text,seq FROM turn WHERE chat=? AND role='user' ORDER BY seq DESC LIMIT 1",
      )
      .get(row.rid)
    const turns = new Map()
    let free = budget
    for (const m of [start, latest, recent.at(-1), ...matches.reverse(), ...recent.reverse()]) {
      if (!m || turns.has(m.seq) || free < 130) continue
      const text = compact(m.text, Math.min(free, Math.max(300, Math.floor(budget * 0.24))))
      free -= text.length + 20
      turns.set(m.seq, { seq: m.seq, role: m.role, text })
    }
    return {
      ref,
      title: row.title,
      origin: row.origin,
      tool: row.tool,
      updated: row.updated,
      messageCount: row.count,
      excerpts: [...turns.values()].sort((a, b) => a.seq - b.seq),
    }
  }

  // Before using the last reply for an operation, read that conversation
  // directly. A successful general scan does not prove its source still exists.
  async syncTurn(origin, tool, conversationId) {
    const source = sources(this.db).find((s) => s.id === origin)
    const row = source && ['codex', 'antigravity'].includes(tool) && this.find(origin, tool, conversationId)
    if (!row || row.uuid !== conversationId || ['manager', 'subagent', 'internal'].includes(row.source))
      throw Error('无法确认原会话的历史来源。')
    const { revision } = this.sql.prepare('SELECT revision FROM chat WHERE rid=?').get(row.rid)
    await this.scan(source, [row.tool], { ...row, revision })
  }
  async scan(src, tools = ['agy', 'codex'], target = null) {
    const report = { start: now(), tools: {}, failed: 0, updated: 0 }
    const superseded = new Set()
    if (!target) {
      this.reports[src.id] = report
      this.bulkScans.add(superseded)
    }
    let child, reply
    try {
      const known = target
        ? {}
        : Object.fromEntries(
            this.sql
              .prepare("SELECT tool||'/'||profile||'/'||uuid AS key,revision FROM chat WHERE origin=?")
              .all(src.id)
              .map((r) => [r.key, r.revision]),
          )
      const modules = {}
      for (const tool of tools) {
        if (!['agy', 'codex'].includes(tool)) throw Error('Unknown tool')
        const path = library(tool + '_history.py')
        if (!existsSync(path)) throw Error('缺少历史模块')
        modules[tool] = readFileSync(path, 'utf8')
      }
      const [exe, args] = command(src)
      child = this.spawnReader(exe, args, {
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
        timeout: target ? 20000 : 1800000,
      })
      this.children.add(child)
      child.stderr.resume()
      child.stdin.on('error', () => {})
      const closed = once(child, 'close').catch(() => [-1])
      // An active direct task uses rollout sequence numbers. Keep that
      // source on later bulk refreshes as projections can group turns
      // differently even when the projected byte offset is up to date.
      const checked = target ? [] : (this.db.tasks || []).flatMap((task) => {
        const pin = task.vscodeDirect && task.direct?.target
        return pin?.tool === 'codex' &&
          pin.hostKind + ':' + pin.alias === src.id &&
          !['done', 'stopped', 'error'].includes(task.status)
          ? [pin.conversationId]
          : []
      })
      const providers = tools
        .map((t) => `('${t}',lambda:${t}_index(target${t === 'codex' ? ',checked' : ''}),lambda row:${t}_read(row,phases=True))`)
        .join(',')
      const payload = deflateSync(JSON.stringify([known, target?.uuid || null, checked])).toString('base64')
      child.stdin.end(
        Object.values(modules).join('\n') +
          "\nimport json,zlib,base64\nknown,target,checked=json.loads(zlib.decompress(base64.b64decode('" +
          payload +
          "')))\nproviders=[" +
          providers +
          ']\n' +
          readFileSync(library('sync_history.py'), 'utf8'),
      )
      let done = false
      for await (const line of createInterface({ input: child.stdout, crlfDelay: Infinity })) {
        if (!line.startsWith('ADH1:')) continue
        try {
          const entry = JSON.parse(
            inflateSync(Buffer.from(line.slice(5), 'base64'), { maxOutputLength: MAX }),
          )
          const { kind, tool } = entry
          if (kind === 'done') {
            done = true
            continue
          }
          if (!['agy', 'codex'].includes(tool)) continue
          if (kind === 'thread') {
            if (target) {
              if (reply) throw Error('会话来源不唯一')
              reply = entry
            } else if (!superseded.has([src.id, tool, entry.id].join('/'))) {
              this.ingest(src.id, entry)
              report.updated++
            }
          } else if (kind === 'begin') report.tools[tool] = { total: entry.total }
          else if (kind === 'error') {
            report.failed++
            report.tools[tool] = { error: label(entry.issue) }
          } else if (kind === 'issue') {
            report.tools[tool].issue = label(entry.issue)
          } else if (kind === 'end') {
            Object.assign(report.tools[tool], {
              skipped: entry.skipped,
              processed: entry.processed,
              failed: entry.failed,
            })
            report.failed += entry.failed
          }
        } catch (e) {
          report.failed++
          report.issue = label(e.code || e.name)
        }
      }
      const [exit] = await closed
      if (exit !== 0 || !done) throw Error('无法完成同步，请检查连接和 Python 3。')
      if (target) {
        const current = this.find(src.id, target.tool, target.uuid)
        const latest = this.sql.prepare('SELECT revision FROM chat WHERE rid=?').get(target.rid)
        if (
          report.failed ||
          report.tools[target.tool]?.total !== 1 ||
          report.tools[target.tool]?.processed !== 1 ||
          current?.ref !== target.ref ||
          !reply?.messages?.length ||
          reply.tool !== target.tool ||
          reply.id !== target.uuid ||
          reply.profile !== target.profile ||
          ['manager', 'subagent', 'internal'].includes(reply.source) ||
          (latest?.revision !== target.revision && latest?.revision !== reply.revision)
        )
          throw Error('无法复核指定的会话。')
        // The targeted index intentionally omits the Codex title catalog.
        this.ingest(src.id, { ...reply, title: current.title })
        // A slower bulk scan may still have an old snapshot in its pipe.
        for (const scan of this.bulkScans) scan.add([src.id, target.tool, target.uuid].join('/'))
      }
    } catch (e) {
      if (target) throw Error('未能读取原会话的最新记录，请检查连接和会话身份。')
      report.error = '本次同步未完成，请检查连接、权限和 Python 3。'
      report.failed++
    } finally {
      this.bulkScans.delete(superseded)
      if (child) this.children.delete(child)
      report.end = now()
    }
    return report
  }
  sync(origin = '', tools) {
    const list = sources(this.db).filter((s) => !origin || s.id === origin)
    return Promise.all(
      list.map((src) => {
        if (!this.jobs.has(src.id)) {
          const p = this.scan(src, tools).finally(() => this.jobs.delete(src.id))
          this.jobs.set(src.id, p)
        }
        return this.jobs.get(src.id)
      }),
    )
  }
  close() {
    for (const child of this.children) child.kill()
    this.sql.close()
  }
}
